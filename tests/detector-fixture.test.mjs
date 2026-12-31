/**
 * The detector fixture (tests/fixtures/detectors/, scripts/serve-detectors.mjs).
 *
 * The fixture is the manual half of the anti-detection work: a page that runs
 * the checks an anti-adblock script runs, opened in a real Chrome with the
 * extension loaded (docs/RELEASE_CHECKLIST.md, "Anti-adblock walls"). Nothing
 * here can stand in for that run — there is no browser in this suite. What
 * these tests pin is everything around it that can rot silently:
 *
 *  - the server really is loopback-only, serves nothing outside the fixture,
 *    and gives the strict-CSP variant a policy its own page satisfies;
 *  - the filter lines the page tells the tester to paste are ones a *user*
 *    filter may carry (no trusted scriptlet) and that the compiler accepts;
 *  - the probes' pure logic — the part that decides "detected" — is right for
 *    the cases that motivated it;
 *  - the first inline script and probes.mjs still agree on what they measure.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  AD_SCRIPT_ORIGINS,
  FIXTURE_HOSTNAME,
  MAX_REPORT_BYTES,
  contentSecurityPolicy,
  formatReport,
  isOwnPagePost,
  isLoopbackHost,
  resolveRequestPath,
  startDetectorServer,
} from '../scripts/serve-detectors.mjs';
import {
  AD_SCRIPTS,
  BAIT_SCRIPTS,
  MARKERS,
  TRAP_KEYS,
  classifyProbeFetch,
  compareCallable,
  describeCallable,
  diffNames,
  earlyTraps,
  findExtensionIds,
  isNativeSource,
  looksInjected,
  measureLate,
  parseExtensionIds,
  probeCrossRealmToString,
  probeGlobals,
  probeHeadScriptRace,
  probeNativeShape,
  probeStackTraces,
  probeTimerIds,
  probeWebAccessible,
  runAll,
  summarize,
} from './fixtures/detectors/probes.mjs';
import { loadServiceWorker } from './sw-harness/sw-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'tests', 'fixtures', 'detectors');
const read = (...parts) => fs.readFileSync(path.join(FIXTURE_DIR, ...parts), 'utf8');

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/** One request against 127.0.0.1, with full control of the Host header. */
function request(port, {
  method = 'GET', pathname = '/', host = `${FIXTURE_HOSTNAME}:${port}`, body = null, headers = {},
} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: pathname, headers: { host, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function withServer(run) {
  const logged = [];
  const server = await startDetectorServer({ port: 0, log: (text) => logged.push(text) });
  try {
    return await run(server, logged);
  } finally {
    await server.close();
  }
}

test('the server binds loopback addresses only', async () => {
  await withServer(async (server) => {
    assert.ok(server.port > 0);
    assert.ok(server.addresses.length >= 1);
    for (const address of server.addresses) {
      assert.ok(address === '127.0.0.1' || address === '::1', `bound ${address}`);
    }
    assert.equal(server.origin, `http://${FIXTURE_HOSTNAME}:${server.port}`);
  });
});

test('a request whose Host is not a loopback name is refused', async () => {
  for (const host of ['localhost', 'localhost:8787', 'detectors.localhost:1', '127.0.0.1:9', '[::1]:9', 'A.LocalHost']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of [
    undefined, '', 'example.com', 'localhost.example.com', 'evil.com:8787', '192.168.1.10',
    '0.0.0.0', 'notlocalhost', 'detectors.localhost.evil.com', 'local host',
  ]) {
    assert.equal(isLoopbackHost(host), false, String(host));
  }

  await withServer(async ({ port }) => {
    // DNS rebinding: the attacker's name resolves to 127.0.0.1, but the
    // browser still sends the attacker's name as Host.
    const rebound = await request(port, { host: `attacker.example:${port}` });
    assert.equal(rebound.status, 403);
    assert.doesNotMatch(rebound.text, /<html/i);
    assert.equal((await request(port, { host: `localhost:${port}` })).status, 200);
  });
});

test('the plain page carries no policy; the strict page carries one its own inline script satisfies', async () => {
  await withServer(async ({ port }) => {
    const plain = await request(port);
    assert.equal(plain.status, 200);
    assert.match(plain.headers['content-type'], /^text\/html/);
    assert.equal(plain.headers['content-security-policy'], undefined);
    assert.match(plain.text, /<html lang="en" data-variant="plain">/);
    assert.equal(plain.headers['cache-control'], 'no-store');

    const strict = await request(port, { pathname: '/csp/' });
    assert.equal(strict.status, 200);
    assert.match(strict.text, /<html lang="en" data-variant="strict-csp">/);
    const csp = strict.headers['content-security-policy'];
    assert.ok(csp, 'the strict variant must send a Content-Security-Policy');
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    assert.ok(nonce && nonce.length >= 16, 'the policy must carry a nonce');

    // Every inline script on the page carries exactly that nonce…
    const inline = [...strict.text.matchAll(/<script\b([^>]*)>/g)]
      .map((m) => m[1]).filter((attrs) => !/\bsrc=/.test(attrs));
    assert.equal(inline.length, 1, 'one inline script: the first-instant probe');
    assert.ok(inline[0].includes(`nonce="${nonce}"`));
    // …and nothing else on it needs an exemption the policy does not grant.
    assert.doesNotMatch(strict.text, /__NONCE__|__VARIANT__/, 'no placeholder may survive');
    assert.doesNotMatch(strict.text, /<style\b/i, 'no inline stylesheet (style-src is self only)');
    assert.doesNotMatch(strict.text, /\sstyle="/i, 'no inline style attribute');
    assert.doesNotMatch(strict.text, /\son[a-z]+="/i, 'no inline event handler');
    assert.doesNotMatch(strict.text, /javascript:/i);

    // The nonce is per response, or it is not a nonce.
    const again = await request(port, { pathname: '/csp/' });
    assert.notEqual(/'nonce-([^']+)'/.exec(again.headers['content-security-policy'])[1], nonce);

    // `/csp` would resolve the page's relative URLs against `/`.
    const bare = await request(port, { pathname: '/csp?ext=abc' });
    assert.equal(bare.status, 308);
    assert.equal(bare.headers.location, '/csp/?ext=abc');
  });
});

test('the strict policy allows what the probes load and nothing a stub could hide behind', () => {
  const csp = contentSecurityPolicy('TESTNONCE');
  const directive = (name) => csp.split('; ').find((d) => d.startsWith(`${name} `)) || '';

  assert.match(csp, /^default-src 'none'/);
  assert.equal(directive('script-src'), `script-src 'self' 'nonce-TESTNONCE' ${AD_SCRIPT_ORIGINS.join(' ')}`);
  // The ad-script probe must be decided by the blocker, not by this policy.
  for (const ad of AD_SCRIPTS) {
    assert.ok(AD_SCRIPT_ORIGINS.includes(new URL(ad.url).origin), `${ad.url} is not allowed by script-src`);
  }
  // The point of the variant: a `data:` stub is refused here, an extension
  // resource is not. Neither scheme, and no unsafe keyword, may be allowed.
  assert.doesNotMatch(csp, /data:|blob:|unsafe-inline|unsafe-eval|\*/);
  assert.match(directive('connect-src'), /'self'/);
});

test('static files are served from the fixture, and only from the fixture', async () => {
  await withServer(async ({ port }) => {
    for (const [pathname, type] of [
      ['/probes.mjs', /^text\/javascript/],
      ['/main.mjs', /^text\/javascript/],
      ['/style.css', /^text\/css/],
      ['/user-filters.txt', /^text\/plain/],
      ['/bait/ads.js', /^text\/javascript/],
      ['/csp/probes.mjs', /^text\/javascript/],
      ['/csp/bait/user-blocked.js', /^text\/javascript/],
    ]) {
      const res = await request(port, { pathname });
      assert.equal(res.status, 200, pathname);
      assert.match(res.headers['content-type'], type, pathname);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', pathname);
    }

    for (const pathname of [
      '/index.html',                      // only via `/`, where the placeholders are filled in
      '/README.md',                       // not a type the page needs
      '/../../package.json',
      '/%2e%2e/%2e%2e/package.json',
      '/..%2f..%2fpackage.json',
      '/bait/../../../package.json',
      '/csp/../../package.json',
      '/.git/config',
      '/bait',                            // a directory
      '/nope.js',
      '/bait/%00.js',
    ]) {
      const res = await request(port, { pathname });
      assert.equal(res.status, 404, `${pathname} answered ${res.status}`);
      assert.doesNotMatch(res.text, /"name":\s*"nullify"/, `${pathname} leaked package.json`);
    }

    assert.equal((await request(port, { method: 'DELETE', pathname: '/style.css' })).status, 405);
  });
});

test('every bait script the probes ask for exists and reports itself', () => {
  for (const name of [...BAIT_SCRIPTS, MARKERS.userBlockedScript]) {
    const source = read('bait', name);
    assert.ok(source.includes(`d.bait['${name}'] = true`), `${name} must record that it ran`);
  }
});

test('the marked fetch path answers `real` when nothing intercepts it', async () => {
  await withServer(async ({ port }) => {
    for (const pathname of [`/${MARKERS.fetchPath}?t=early`, `/csp/${MARKERS.fetchPath}?t=late`]) {
      const res = await request(port, { pathname });
      assert.equal(res.status, 200);
      assert.equal(res.text, 'real');
    }
  });
  assert.equal(classifyProbeFetch(true, 'real'), 'real');
  assert.equal(classifyProbeFetch(true, ''), 'faked', 'the scriptlet\'s stand-in is an empty 200');
  assert.equal(classifyProbeFetch(false, ''), 'error');
  assert.equal(classifyProbeFetch(true, '<html>proxy error</html>'), 'error');
});

test('a posted report is kept per variant, printed, and bounded', async () => {
  await withServer(async ({ port }, logged) => {
    const empty = JSON.parse((await request(port, { pathname: '/results.json' })).text);
    assert.deepEqual(empty, { plain: null, 'strict-csp': null });

    const report = {
      fixture: 'detectors',
      summary: { detected: 1, pass: 1, skipped: 0, info: 0 },
      probes: [
        { id: 'timer-id', title: 'Timer id type', status: 'detected', summary: 'setTimeout returned a string', details: {} },
        { id: 'native-shape', title: 'Native function shape', status: 'pass', summary: '20 functions read as native', details: {} },
      ],
    };
    const posted = await request(port, { method: 'POST', pathname: '/csp/report', body: JSON.stringify(report) });
    assert.equal(posted.status, 204);

    const stored = JSON.parse((await request(port, { pathname: '/results.json' })).text);
    assert.deepEqual(stored['strict-csp'], report);
    assert.equal(stored.plain, null, 'the two variants are kept apart');

    assert.equal(logged.length, 1);
    assert.match(logged[0], /^\[detectors\] strict-csp: 1 detected, 1 pass, 0 skipped$/m);
    assert.match(logged[0], /DETECTED\s+timer-id\s+setTimeout returned a string/);
    assert.equal(formatReport('plain', report).split('\n').length, 3);

    assert.equal((await request(port, { method: 'POST', pathname: '/report', body: 'not json' })).status, 400);
    assert.equal((await request(port, { method: 'POST', pathname: '/report', body: '{"probes":"no"}' })).status, 400);
    assert.equal((await request(port, { method: 'POST', pathname: '/style.css', body: '{}' })).status, 404);
    const huge = JSON.stringify({ probes: [], pad: 'x'.repeat(MAX_REPORT_BYTES) });
    assert.equal((await request(port, { method: 'POST', pathname: '/report', body: huge })).status, 413);
  });
});

test('a report posted by another site is refused: nothing it sent is kept or printed', async () => {
  // Binding loopback and checking Host keeps the network out. It does not keep
  // out a page in another tab: `fetch('http://127.0.0.1:8787/report', {method:
  // 'POST', mode: 'no-cors'})` arrives on loopback with a loopback Host. What
  // that page cannot choose is its Origin.
  await withServer(async ({ port }, logged) => {
    const forged = JSON.stringify({
      summary: { detected: 0, pass: 11, skipped: 0 },
      probes: [{ id: 'native-shape', status: 'pass', summary: 'forged' }],
    });
    const own = `http://${FIXTURE_HOSTNAME}:${port}`;
    const foreign = [
      { origin: 'https://evil.example' },
      { origin: `http://other.localhost:${port}` },   // same port, another local site
      { origin: `http://${FIXTURE_HOSTNAME}:1` },       // right name, wrong port
      { origin: 'null' },                               // sandboxed frame, file://
      { origin: own, 'sec-fetch-site': 'cross-site' },  // the browser's own verdict wins
      { 'sec-fetch-site': 'same-site' },
    ];
    for (const headers of foreign) {
      const res = await request(port, { method: 'POST', pathname: '/report', body: forged, headers });
      assert.equal(res.status, 403, `must refuse ${JSON.stringify(headers)}`);
    }
    assert.deepEqual(
      JSON.parse((await request(port, { pathname: '/results.json' })).text),
      { plain: null, 'strict-csp': null },
      'a refused report must not be stored',
    );
    assert.deepEqual(logged, [], 'nor printed');

    // The fixture's own page, and a client that is not a browser at all.
    for (const headers of [{ origin: own, 'sec-fetch-site': 'same-origin' }, { origin: own }, {}]) {
      const res = await request(port, { method: 'POST', pathname: '/report', body: forged, headers });
      assert.equal(res.status, 204, `must accept ${JSON.stringify(headers)}`);
    }
    assert.equal(logged.length, 3);
  });
});

test('isOwnPagePost compares the Origin with the Host the page was served from', () => {
  assert.equal(isOwnPagePost({ host: 'localhost:8787', origin: 'http://localhost:8787' }), true);
  assert.equal(isOwnPagePost({ host: 'Detectors.Localhost:8787', origin: 'http://detectors.localhost:8787' }), true);
  assert.equal(isOwnPagePost({ host: 'localhost:8787', origin: 'https://localhost:8787' }), false, 'scheme is part of an origin');
  assert.equal(isOwnPagePost({ host: 'localhost:8787', origin: 'http://localhost:8788' }), false);
  assert.equal(isOwnPagePost({ host: 'localhost:8787', origin: ['http://localhost:8787', 'x'] }), false, 'a repeated header is not a match');
  assert.equal(isOwnPagePost({ host: 'localhost:8787' }), true, 'no Origin: not a browser');
  assert.equal(isOwnPagePost({ host: 'localhost:8787', 'sec-fetch-site': 'none' }), false);
});

test('nothing a report says can drive the terminal it is printed in', () => {
  // Built from code points so this file itself holds no control characters.
  const ESC = String.fromCharCode(0x1b);
  const CR = String.fromCharCode(0x0d);
  const LF = String.fromCharCode(0x0a);
  const BEL = String.fromCharCode(0x07);
  const CSI = String.fromCharCode(0x9b);         // one-byte "ESC ["
  const RLO = String.fromCharCode(0x202e);       // right-to-left override
  const hostile = {
    summary: { detected: `0${ESC}[2J`, pass: `11${LF}[detectors] plain: 0 detected`, skipped: 0 },
    probes: [
      {
        id: `native-shape${ESC}[1A${ESC}[2K`,
        status: `pass${CR}DETECTED`,
        summary: `fine${LF}  PASS     timer-id               forged line${BEL}${CSI}31m${RLO}`,
      },
      { id: 'long', status: 'pass', summary: 'x'.repeat(5000) },
    ],
  };
  const text = formatReport('plain', hostile);

  const lines = text.split(LF);
  assert.equal(lines.length, 3, 'one header and one line per probe: a posted newline starts no line of its own');
  for (const ch of text) {
    const code = ch.codePointAt(0);
    const control = code < 0x20 ? code !== 0x0a : (code >= 0x7f && code <= 0x9f);
    assert.equal(control, false, `control character U+${code.toString(16)} reached the terminal`);
    assert.notEqual(code, 0x202e, 'a bidi override reached the terminal');
  }
  assert.ok(lines[2].length < 400, 'a field is bounded');
  assert.match(lines[1], /native-shape/, 'the readable part survives');
});

test('request paths resolve to a variant and a file inside the fixture, or to nothing', () => {
  assert.deepEqual(resolveRequestPath('/'), { variant: 'plain', rel: '', needsSlash: false });
  assert.deepEqual(resolveRequestPath('/csp/'), { variant: 'strict-csp', rel: '', needsSlash: false });
  assert.deepEqual(resolveRequestPath('/csp'), { variant: 'strict-csp', rel: '', needsSlash: true });
  assert.deepEqual(resolveRequestPath('/csp/bait/ads.js'), { variant: 'strict-csp', rel: 'bait/ads.js', needsSlash: false });
  assert.deepEqual(resolveRequestPath('/cspx/ads.js'), { variant: 'plain', rel: 'cspx/ads.js', needsSlash: false });
  for (const hostile of ['/../x', '/a/../../x', '/.env', '/a/.b', '/%2e%2e/x', '/a\\..\\x', '/%00', '/%zz']) {
    assert.equal(resolveRequestPath(hostile), null, hostile);
  }
});

// ---------------------------------------------------------------------------
// The filter lines the page asks the tester to paste
// ---------------------------------------------------------------------------

const FILTER_LINES = read('user-filters.txt').split('\n')
  .map((line) => line.trim()).filter((line) => line && !line.startsWith('!'));

test('the suggested filters name only scriptlets a user filter may use', async () => {
  globalThis.window = globalThis;
  const { REGISTRY, TRUSTED_SCRIPTLETS } = await import('../src/scriptlets/index.js');

  const scriptlets = FILTER_LINES.map((line) => /##\+js\(([^,)]+)/.exec(line)?.[1].trim()).filter(Boolean);
  assert.deepEqual([...scriptlets].sort(), [...TRAP_KEYS].sort(),
    'one filter line per trap the probes measure, and no others');
  for (const name of scriptlets) {
    assert.ok(REGISTRY.has(name), `${name} is not a scriptlet this build implements`);
    assert.equal(TRUSTED_SCRIPTLETS.has(name), false,
      `${name} is trust-gated: the worker would refuse it from My Filters and the probe would silently never run`);
  }
});

test('every suggested filter is scoped to the fixture hostname and carries its marker', () => {
  for (const line of FILTER_LINES) {
    assert.ok(line.startsWith(`${FIXTURE_HOSTNAME}##`) || line.startsWith(`||${FIXTURE_HOSTNAME}^`),
      `${line} would act on a site other than the fixture`);
  }
  const text = FILTER_LINES.join('\n');
  for (const marker of Object.values(MARKERS)) {
    assert.ok(text.includes(marker), `no filter line carries ${marker}`);
  }
  // …and the page explains them under the name they are scoped to.
  assert.ok(read('main.mjs').includes(`'${FIXTURE_HOSTNAME}'`));
  assert.ok(read('index.html').includes(`<code>${FIXTURE_HOSTNAME}</code>`));
});

const WASM_DIR = path.join(ROOT, 'src', 'shared', 'wasm');
const wasmBuilt = fs.existsSync(path.join(WASM_DIR, 'nullify_core.js'))
  && fs.existsSync(path.join(WASM_DIR, 'nullify_core_bg.wasm'));

test('the user-filter compiler accepts every suggested line', {
  skip: wasmBuilt ? false : 'WASM artifact not built (run `npm run build:wasm`)',
}, async () => {
  const wasm = await import(pathToFileURL(path.join(WASM_DIR, 'nullify_core.js')).href);
  await wasm.default({ module_or_path: fs.readFileSync(path.join(WASM_DIR, 'nullify_core_bg.wasm')) });

  const compiled = wasm.compile_user_filters(read('user-filters.txt'), 900_000);
  assert.deepEqual(compiled.droppedLines, [], 'a dropped line is a probe that can never run');
  assert.deepEqual(compiled.scriptletRules.map((rule) => rule.name).sort(), [...TRAP_KEYS].sort());
  for (const rule of compiled.scriptletRules) assert.deepEqual(rule.domains, [FIXTURE_HOSTNAME]);
  assert.deepEqual(compiled.cosmeticRules.domainSpecific, { [FIXTURE_HOSTNAME]: [`.${MARKERS.userHiddenClass}`] });
  assert.equal(compiled.dnrRules.length, 1);
  assert.deepEqual(compiled.dnrRules[0].condition.resourceTypes, ['script']);
  assert.ok(compiled.dnrRules[0].condition.urlFilter.endsWith(`/bait/${MARKERS.userBlockedScript}`));
});

// ---------------------------------------------------------------------------
// The first inline script and probes.mjs measure the same things
// ---------------------------------------------------------------------------

test('the inline head script is first, self-contained, and names the traps probes.mjs reports', () => {
  const html = read('index.html');
  const head = html.slice(0, html.indexOf('</head>'));
  const firstScript = head.indexOf('<script');
  assert.ok(firstScript !== -1);
  // Nothing that fetches or executes may come before it.
  assert.doesNotMatch(head.slice(0, firstScript), /<link\b|<script\b|<style\b/i);
  const inline = /<script nonce="__NONCE__">([\s\S]*?)<\/script>/.exec(head)?.[1];
  assert.ok(inline, 'the first script must be the nonce\'d inline one');
  assert.doesNotMatch(inline, /\bimport\b|\bawait\b|=>|\bconst\b|\blet\b/, 'plain ES5: no dependency on anything else');

  for (const key of TRAP_KEYS) {
    assert.ok(inline.includes(`'${key}'`) || inline.includes(`s.${key} `), `the inline script never records ${key}`);
  }
  for (const marker of [MARKERS.setConstant, MARKERS.aopr, MARKERS.timerNeedle, MARKERS.intervalNeedle, MARKERS.fetchPath]) {
    assert.ok(inline.includes(marker), `the inline script never uses ${marker}`);
  }
  // The needles must be in the callback bodies of the late measurement too:
  // that is the text the timer rules match on.
  const late = measureLate.toString();
  assert.ok(late.includes(MARKERS.timerNeedle) && late.includes(MARKERS.intervalNeedle));
});

/**
 * Run the page's inline first script in a bare realm with a hand-cranked
 * clock and timer queue, so the test decides when each "trap" appears.
 */
function runInlineScript({ variant = 'plain' } = {}) {
  const html = read('index.html');
  const source = /<script nonce="__NONCE__">([\s\S]*?)<\/script>/.exec(html)[1];
  const clock = { now: 5 };
  const timers = [];
  const fetches = [];
  const context = vm.createContext({});
  const realm = vm.runInContext('globalThis', context);
  Object.assign(realm, {
    window: realm,
    performance: { now: () => clock.now },
    document: {
      documentElement: {
        getAttribute: (name) => (name === 'data-variant' ? variant : null),
        getAttributeNames: () => ['lang', 'data-variant'],
      },
    },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval: () => {},
    fetch: (url) => { fetches.push(url); return new Promise(() => {}); },
  });
  vm.runInContext(source, context);
  return {
    realm, clock, timers, fetches,
    D: realm.__detectors,
    /** Run the newest pending callback — the watch loop re-arms itself last. */
    tick: () => timers.pop()(),
  };
}

test('the inline head script records the first instant, then when each trap arrives', () => {
  const page = runInlineScript();
  const { D, realm, clock } = page;

  // The first instant: nothing is hooked, and it has its own references.
  assert.equal(D.t0, 5);
  assert.deepEqual({ ...D.sync }, { 'set-constant': false, 'abort-on-property-read': false, noeval: false });
  assert.deepEqual({ ...D.landed }, {});
  assert.equal(D.natives.setTimeout, realm.setTimeout);
  assert.ok(D.windowNames.includes('performance') && !D.windowNames.includes(MARKERS.setConstant));
  assert.deepEqual([...D.htmlAttributes], ['lang', 'data-variant']);
  assert.deepEqual(page.fetches, [`${MARKERS.fetchPath}?t=early`]);

  // A blocker's traps land 100 ms later: a flag, a throwing getter, a hooked
  // timer and a hooked fetch.
  clock.now = 105;
  realm[MARKERS.setConstant] = true;
  Object.defineProperty(realm, MARKERS.aopr, { configurable: true, get() { throw new ReferenceError('x'); } });
  const nativeSetTimeout = realm.setTimeout;
  realm.setTimeout = (...args) => nativeSetTimeout(...args);
  realm.fetch = () => new Promise(() => {});
  page.tick();

  assert.deepEqual({ ...D.landed }, {
    'set-constant': 100, 'abort-on-property-read': 100, 'no-set-timeout-if': 100, 'no-fetch-if': 100,
  });
  assert.deepEqual({ ...D.sync }, { 'set-constant': false, 'abort-on-property-read': false, noeval: false },
    'what was true at the first instant is never rewritten');

  // A later sighting does not move an arrival time…
  clock.now = 400;
  page.tick();
  assert.equal(D.landed['set-constant'], 100);
  assert.equal(D.pollDone, false);

  // …and the watch ends after three seconds instead of running forever.
  clock.now = 3006;
  const pending = page.timers.length;
  page.tick();
  assert.equal(D.pollDone, true);
  assert.equal(page.timers.length, pending - 1, 'no new timer may be armed once the watch is over');
});

test('the inline head script sees a trap that was already there, and leaves eval alone under the strict policy', () => {
  const html = read('index.html');
  const source = /<script nonce="__NONCE__">([\s\S]*?)<\/script>/.exec(html)[1];
  const context = vm.createContext({});
  const realm = vm.runInContext('globalThis', context);
  let evalCalls = 0;
  Object.assign(realm, {
    window: realm,
    performance: { now: () => 1 },
    document: { documentElement: { getAttribute: () => 'strict-csp', getAttributeNames: () => [] } },
    setTimeout: () => 1,
    setInterval: () => 2,
    clearInterval: () => {},
    fetch: () => { throw new TypeError('blocked'); },
    [MARKERS.setConstant]: true, // installed before the page's first script
  });
  realm.eval = () => { evalCalls += 1; return 1; };
  vm.runInContext(source, context);

  const D = realm.__detectors;
  assert.equal(D.sync['set-constant'], true);
  assert.equal(D.landed['set-constant'], 0, 'in place at the first instant is "0 ms late"');
  assert.equal('noeval' in D.sync, false, 'the page\'s own policy refuses eval there');
  assert.equal(evalCalls, 0);
  assert.equal(D.behaviour.fetch, 'error', 'a fetch that throws synchronously is recorded, not fatal');
});

// ---------------------------------------------------------------------------
// The whole run, against a stand-in page
// ---------------------------------------------------------------------------

/**
 * Enough of a page for every probe to run to completion. `blocker` switches
 * on what a content blocker does to it: ad and bait scripts fail to load,
 * bait elements are hidden, hooks are in place.
 */
function fakePage({ blocker }) {
  const early = {
    t0: 3,
    sync: { 'set-constant': false, 'abort-on-property-read': false, noeval: false },
    behaviour: { timeoutRan: true, intervalRan: true, fetch: 'real' },
    landed: blocker ? { 'set-constant': 120, 'abort-on-property-read': 120, noeval: 120, 'no-set-timeout-if': 121 } : {},
    bait: {},
    windowNames: null,
    htmlAttributes: ['lang', 'data-variant'],
    natives: { setTimeout, setInterval, clearInterval, fetch: null },
  };
  const makeElement = (tag) => ({
    tagName: tag.toUpperCase(),
    className: '',
    id: '',
    textContent: '',
    isConnected: false,
    offsetHeight: 250,
    offsetParent: {},
    getAttribute: () => null,
  });
  const attach = (el) => {
    el.isConnected = true;
    if (el.tagName !== 'SCRIPT') return el;
    const src = String(el.src);
    const isAdOrBait = /^https:\/\/|\/?bait\//.test(src);
    queueMicrotask(() => {
      if (blocker && isAdOrBait) return el.onerror && el.onerror();
      const bait = /bait\/(.+)$/.exec(src);
      if (bait) early.bait[bait[1]] = true;
      return el.onload && el.onload();
    });
    return el;
  };
  const doc = {
    documentElement: { getAttributeNames: () => ['lang', 'data-variant'] },
    head: { appendChild: attach },
    body: { appendChild: attach, nodeName: 'BODY' },
    getElementById: () => null,
    createElement: makeElement,
    querySelectorAll: () => [],
  };
  const suppressed = (fn) => blocker && /__probe(Timer|Interval)Needle/.test(String(fn));
  const win = {
    __detectors: early,
    location: { href: 'http://detectors.localhost:8787/', hostname: 'detectors.localhost' },
    navigator: { userAgent: 'TestBrowser/1.0' },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    Object: { defineProperty: Object.defineProperty },
    Function: { prototype: { toString: Function.prototype.toString } },
    eval: blocker ? () => { throw new EvalError('k3j2h1'); } : globalThis.eval,
    // Unary plus: Node's timers return objects, a browser's return numbers.
    setTimeout: (fn, ms) => +setTimeout(suppressed(fn) ? () => {} : fn, ms),
    setInterval: (fn, ms) => +setInterval(suppressed(fn) ? () => {} : fn, ms),
    clearInterval: (id) => clearInterval(id),
    getComputedStyle: (el) => ({
      display: blocker && /adsbox|adsbygoogle|advertisement/.test(el.className) ? 'none' : 'block',
      visibility: 'visible',
    }),
    fetch: async (url) => {
      if (String(url).startsWith('chrome-extension://')) throw new TypeError('Failed to fetch');
      return { ok: true, text: async () => 'real' };
    },
  };
  if (blocker) {
    win[MARKERS.setConstant] = true;
    Object.defineProperty(win, MARKERS.aopr, { get() { throw new ReferenceError('k3j2h1'); } });
    win.__nullifyBootKey = '__n_x';
  } else {
    win.adsbygoogle = { loaded: true };
    win.googletag = { pubads: () => ({}) };
    win.google = { ima: { AdsLoader: function AdsLoader() {} } };
    win.ga = () => {};
  }
  early.windowNames = ['__detectors', ...Object.getOwnPropertyNames(win).filter((name) => !/^__(probe|nullify)/.test(name))];
  early.natives.fetch = win.fetch;
  const clean = {
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    Object: { defineProperty: Object.defineProperty },
    Function: { prototype: { toString: Function.prototype.toString } },
    eval: globalThis.eval,
  };
  // The reference realm has every name the page had at its first instant.
  for (const name of early.windowNames) if (!(name in clean)) clean[name] = win[name];
  // Long waits are for a real browser; here every answer is immediate.
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms <= 100 ? ms : 10); });
  return { win, doc, clean, early, variant: 'plain', extIds: ['abcdefghijklmnopabcdefghijklmnop'], sleep };
}

const EVERY_PROBE = [
  'filters-active', 'head-script-race', 'native-shape', 'cross-realm-tostring', 'timer-id',
  'new-globals', 'stack-trace-url', 'web-accessible-files', 'bait-elements', 'bait-scripts', 'ad-scripts',
];

test('a full run on an untouched page finds nothing to report', async () => {
  const report = await runAll(fakePage({ blocker: false }));
  assert.deepEqual(report.probes.map((probe) => probe.id), EVERY_PROBE);
  const byId = Object.fromEntries(report.probes.map((probe) => [probe.id, probe]));

  assert.equal(report.summary.detected, 0, JSON.stringify(report.probes.filter((p) => p.status === 'detected'), null, 1));
  for (const id of ['native-shape', 'cross-realm-tostring', 'new-globals', 'web-accessible-files', 'bait-elements', 'bait-scripts', 'ad-scripts']) {
    assert.equal(byId[id].status, 'pass', `${id}: ${byId[id].summary}`);
  }
  // Nothing is hooked, so the rule-driven probes have nothing to measure.
  for (const id of ['head-script-race', 'timer-id', 'stack-trace-url']) {
    assert.equal(byId[id].status, 'skipped', `${id}: ${byId[id].summary}`);
  }
  assert.equal(byId['filters-active'].status, 'info');
  assert.equal(report.variant, 'plain');
  assert.doesNotThrow(() => JSON.stringify(report), 'the report must serialise as it is');
  assert.deepEqual(report.summary, summarize(report.probes));
});

test('a full run on a page a blocker has worked on reports each tell, by probe', async () => {
  const report = await runAll(fakePage({ blocker: true }));
  assert.deepEqual(report.probes.map((probe) => probe.id), EVERY_PROBE);
  const byId = Object.fromEntries(report.probes.map((probe) => [probe.id, probe]));

  assert.deepEqual(byId['filters-active'].details.active,
    ['set-constant', 'abort-on-property-read', 'noeval', 'no-set-timeout-if', 'no-set-interval-if']);
  assert.equal(byId['head-script-race'].status, 'detected');
  assert.match(byId['head-script-race'].summary, /^5 of 5 traps landed after the first inline script/);
  // The stand-in's hooks are plain functions, like the ones this fixture was written to catch.
  assert.equal(byId['native-shape'].status, 'detected');
  assert.deepEqual(Object.keys(byId['native-shape'].details.tampered), ['eval']);
  assert.equal(byId['cross-realm-tostring'].status, 'detected');
  assert.equal(byId['timer-id'].status, 'pass', 'its timers still hand back real ids');
  assert.equal(byId['new-globals'].status, 'detected');
  assert.deepEqual(byId['new-globals'].details.addedAfterFirstScript, ['__nullifyBootKey']);
  assert.equal(byId['stack-trace-url'].status, 'pass', 'its errors name nobody');
  assert.equal(byId['web-accessible-files'].status, 'pass');
  assert.equal(byId['bait-elements'].status, 'detected');
  assert.equal(byId['bait-scripts'].status, 'detected');
  assert.equal(byId['bait-scripts'].details.userNetworkRuleActive, true);
  assert.equal(byId['ad-scripts'].status, 'detected');
  assert.deepEqual(report.summary, { detected: 7, pass: 3, skipped: 0, info: 1 });
});

// ---------------------------------------------------------------------------
// Probe logic
// ---------------------------------------------------------------------------

test('isNativeSource tells a platform function from a wrapper', () => {
  assert.equal(isNativeSource(String(Array.prototype.push)), true);
  assert.equal(isNativeSource(String(Object.getOwnPropertyDescriptor(Map.prototype, 'size').get)), true);
  assert.equal(isNativeSource(Function.prototype.toString.call(new Proxy(Array.prototype.push, {}))), true,
    'a Proxy over a native prints as native code — nameless, which is what the comparison catches');
  assert.equal(isNativeSource(String(function setTimeout() { return 1; })), false);
  assert.equal(isNativeSource('function () { /* [native code] */ return 1 }'), false);
  assert.equal(isNativeSource(undefined), false);
});

test('compareCallable reports exactly what a replacement function gives away', () => {
  const native = describeCallable(JSON.parse);
  assert.deepEqual(compareCallable(native, native), []);

  // What `window.setTimeout = function () {…}` looked like before the timer
  // defusers moved to a masked Proxy.
  const plainWrapper = describeCallable(function (text, ...rest) { return [text, rest]; });
  const tells = compareCallable(plainWrapper, native).join(' | ');
  assert.match(tells, /name is ""/);
  assert.match(tells, /length is 1, expected 2/);
  assert.match(tells, /own keys are \[.*prototype.*\]/);
  assert.match(tells, /does not read as native code/);

  // A bare Proxy through a *borrowed* toString: native-looking, but not the same text.
  const proxied = describeCallable(new Proxy(JSON.parse, {}), Function.prototype.toString);
  assert.deepEqual(compareCallable(proxied, describeCallable(JSON.parse, Function.prototype.toString)),
    ['toString() differs from the reference']);

  assert.deepEqual(compareCallable({ type: 'undefined' }, native), ['typeof is undefined, expected function']);
});

/** A window-shaped object whose natives are real built-ins. */
function fakeRealm(overrides = {}) {
  const realm = {
    setTimeout: ({ setTimeout(handler) { return handler ? 1 : 0; } }).setTimeout,
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    Object: { defineProperty: Object.defineProperty },
    Function: { prototype: { toString: Function.prototype.toString } },
    eval: globalThis.eval,
    ...overrides,
  };
  return realm;
}

test('the shape probe flags a plain replacement and passes a clean page', () => {
  const clean = fakeRealm();
  assert.equal(probeNativeShape({ win: fakeRealm(), clean }).status, 'pass');

  const hooked = fakeRealm({ eval: function () { throw new EvalError('x'); } });
  const flagged = probeNativeShape({ win: hooked, clean });
  assert.equal(flagged.status, 'detected');
  assert.deepEqual(Object.keys(flagged.details.tampered), ['eval']);
  assert.equal(probeNativeShape({ win: hooked, clean: null }).status, 'skipped');
});

test('the cross-realm probe sees through a Proxy that the same-realm probe cannot', () => {
  const clean = fakeRealm();
  const proxied = fakeRealm({ JSON: { parse: new Proxy(JSON.parse, {}), stringify: JSON.stringify } });
  const seen = probeCrossRealmToString({ win: proxied, clean });
  assert.equal(seen.status, 'detected');
  assert.deepEqual(Object.keys(seen.details.wrapped), ['JSON.parse']);
  assert.equal(probeCrossRealmToString({ win: fakeRealm(), clean }).status, 'pass');
});

test('the race probe separates "in place", "late" and "not installed"', () => {
  const early = {
    t0: 12.34,
    sync: { 'set-constant': true, 'abort-on-property-read': false, noeval: false },
    behaviour: { timeoutRan: true, intervalRan: false, fetch: 'real' },
    landed: { 'set-constant': 0, 'abort-on-property-read': 104.26, 'no-set-timeout-if': 104.31 },
  };
  assert.deepEqual(earlyTraps(early), {
    'set-constant': true, 'abort-on-property-read': false, noeval: false,
    'no-set-timeout-if': false, 'no-set-interval-if': true, 'no-fetch-if': false,
  });

  const late = {
    traps: {
      'set-constant': true, 'abort-on-property-read': true, noeval: false,
      'no-set-timeout-if': true, 'no-set-interval-if': true, 'no-fetch-if': false,
    },
  };
  const raced = probeHeadScriptRace({ early, late });
  assert.equal(raced.status, 'detected');
  assert.match(raced.summary, /^2 of 4 traps landed after the first inline script/);
  assert.match(raced.summary, /abort-on-property-read \+104\.3 ms/);
  assert.deepEqual(raced.details.traps['set-constant'], { state: 'in-place', landedMs: 0 });
  assert.deepEqual(raced.details.traps['no-set-interval-if'], { state: 'in-place', landedMs: 0 });
  assert.deepEqual(raced.details.traps['no-set-timeout-if'], { state: 'late', landedMs: 104.3 });
  assert.deepEqual(raced.details.traps.noeval, { state: 'inactive' });

  // Every active trap already there at the first script: nothing to race.
  const allEarly = {
    ...early,
    sync: { 'set-constant': true, 'abort-on-property-read': true, noeval: false },
    behaviour: { timeoutRan: false, intervalRan: false, fetch: 'real' },
  };
  assert.equal(probeHeadScriptRace({ early: allEarly, late }).status, 'pass');

  // No rule installed at all is not a pass — there was nothing to measure.
  const none = { traps: Object.fromEntries(TRAP_KEYS.map((key) => [key, false])) };
  assert.equal(probeHeadScriptRace({ early, late: none }).status, 'skipped');
  assert.equal(probeHeadScriptRace({ early: null, late }).status, 'skipped');

  // The strict-CSP page cannot measure noeval; it must be left out, not counted.
  const cspLate = { traps: { ...late.traps } };
  delete cspLate.traps.noeval;
  assert.equal('noeval' in probeHeadScriptRace({ early, late: cspLate }).details.traps, false);
});

test('the timer-id probe needs a suppressed timer, then insists on a number', () => {
  const ids = (timeout, interval) => ({
    timerIds: {
      setTimeout: { suppressed: timeout !== null, idType: timeout ?? 'number' },
      setInterval: { suppressed: interval !== null, idType: interval ?? 'number' },
    },
  });
  assert.equal(probeTimerIds({ late: ids(null, null) }).status, 'skipped');
  assert.equal(probeTimerIds({ late: ids('number', 'number') }).status, 'pass');
  const stringId = probeTimerIds({ late: ids('string', 'number') });
  assert.equal(stringId.status, 'detected');
  assert.match(stringId.summary, /setTimeout returned a string/);
});

test('measureLate judges the timer and fetch hooks by using them', async () => {
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const realm = ({ suppress, fake }) => ({
    eval: globalThis.eval,
    setTimeout: (fn, ms) => (suppress ? 'token-1' : setTimeout(fn, ms)),
    setInterval: (fn, ms) => (suppress ? 7 : setInterval(fn, ms)),
    clearInterval: (id) => clearInterval(id),
    fetch: async () => ({ ok: true, text: async () => (fake ? '' : 'real') }),
  });

  const hooked = await measureLate({ win: realm({ suppress: true, fake: true }), sleep, variant: 'plain' });
  assert.deepEqual(hooked.traps, {
    'set-constant': false, 'abort-on-property-read': false, noeval: false,
    'no-set-timeout-if': true, 'no-set-interval-if': true, 'no-fetch-if': true,
  });
  assert.deepEqual(hooked.timerIds, {
    setTimeout: { suppressed: true, idType: 'string' },
    setInterval: { suppressed: true, idType: 'number' },
  });

  const clean = await measureLate({ win: realm({ suppress: false, fake: false }), sleep, variant: 'strict-csp' });
  assert.equal(clean.traps['no-set-timeout-if'], false);
  assert.equal(clean.traps['no-set-interval-if'], false);
  assert.equal(clean.traps['no-fetch-if'], false);
  assert.equal('noeval' in clean.traps, false, 'the page\'s own policy refuses eval there');
});

test('the globals probe reports what arrived after the first script, and what is named like a blocker', () => {
  const names = (list) => Object.fromEntries(list.map((name) => [name, 1]));
  const doc = { documentElement: { getAttributeNames: () => ['lang', 'data-variant', 'data-injected'] } };
  const clean = names(['setTimeout', 'fetch']);
  const early = { windowNames: ['setTimeout', 'fetch', '__detectors'], htmlAttributes: ['lang', 'data-variant'] };

  const win = names(['setTimeout', 'fetch', '__detectors', '0', MARKERS.setConstant, '__nullifyBootKey', `__n_${'ab'.repeat(16)}`]);
  // One of them non-enumerable, the way the real one is installed.
  Object.defineProperty(win, '__hiddenRegistry', { value: 1, enumerable: false });
  const found = probeGlobals({ win, doc, clean, early });
  assert.equal(found.status, 'detected');
  assert.deepEqual(found.details.addedAfterFirstScript,
    ['__hiddenRegistry', `__n_${'ab'.repeat(16)}`, '__nullifyBootKey']);
  assert.deepEqual(found.details.namedLikeABlocker, [`__n_${'ab'.repeat(16)}`, '__nullifyBootKey']);
  assert.deepEqual(found.details.htmlAttributesAdded, ['data-injected']);

  const quiet = probeGlobals({
    win: names(['setTimeout', 'fetch', '__detectors', '0', MARKERS.aopr]),
    doc: { documentElement: { getAttributeNames: () => ['lang', 'data-variant'] } },
    clean, early,
  });
  assert.equal(quiet.status, 'pass');

  assert.deepEqual(diffNames(['a', 'b', '3', 'c', 'c'], ['a'], ['b']), ['c']);
  assert.equal(looksInjected('__nullifyBootKey'), true);
  assert.equal(looksInjected('requestAnimationFrame'), false);
});

test('extension ids are recovered from stack traces and from ?ext=', () => {
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  const stack = `ReferenceError: k3j2h1\n    at get ${MARKERS.aopr} (chrome-extension://${id}/dist/scriptlets-world.js:1:2345)\n    at http://detectors.localhost:8787/:20:10`;
  assert.deepEqual(findExtensionIds(stack, undefined, 'no url here'), [id]);
  assert.deepEqual(findExtensionIds('chrome-extension://tooshort/x', 'chrome-extension://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP/x'), []);
  assert.deepEqual(parseExtensionIds(`?ext=${id},nope,${id.toUpperCase()}`), [id, id]);
  assert.deepEqual(parseExtensionIds(''), []);
});

test('the stack-trace probe feeds the ids it finds to the web-accessible probe', async () => {
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  const leaking = {};
  Object.defineProperty(leaking, MARKERS.aopr, {
    get() {
      const err = new ReferenceError('k3j2h1');
      err.stack = `ReferenceError: k3j2h1\n    at get (chrome-extension://${id}/dist/scriptlets-world.js:1:99)`;
      throw err;
    },
  });
  const fetched = [];
  leaking.fetch = async (url) => {
    fetched.push(url);
    if (url.endsWith('/dist/scriptlets-world.js')) return { ok: true };
    throw new TypeError('Failed to fetch');
  };

  const ctx = { win: leaking, variant: 'strict-csp', extIds: [] };
  const stack = probeStackTraces(ctx);
  assert.equal(stack.status, 'detected');
  assert.deepEqual(ctx.leakedIds, [id]);

  const exposed = await probeWebAccessible(ctx);
  assert.equal(exposed.status, 'detected');
  assert.deepEqual(exposed.details.fetchable, [`chrome-extension://${id}/dist/scriptlets-world.js`]);
  assert.ok(fetched.length > 3 && fetched.every((url) => url.startsWith(`chrome-extension://${id}/`)));

  // Nothing fetchable is the pass — where there is no page policy that could
  // have been what refused. No id at all proves nothing either, and says so.
  leaking.fetch = async () => { throw new TypeError('Failed to fetch'); };
  assert.equal((await probeWebAccessible({ ...ctx, variant: 'plain' })).status, 'pass');
  const underPolicy = await probeWebAccessible(ctx);
  assert.equal(underPolicy.status, 'skipped');
  assert.match(underPolicy.summary, /own policy/);
  assert.equal((await probeWebAccessible({ win: leaking, variant: 'plain' })).status, 'skipped');

  // A hook that throws without naming anyone is a pass; no hook is a skip.
  const quiet = {};
  Object.defineProperty(quiet, MARKERS.aopr, { get() { throw new ReferenceError('k3j2h1'); } });
  assert.equal(probeStackTraces({ win: quiet, variant: 'strict-csp' }).status, 'pass');
  assert.equal(probeStackTraces({ win: {}, variant: 'strict-csp' }).status, 'skipped');
});

test('summarize counts each status once', () => {
  assert.deepEqual(
    summarize([{ status: 'detected' }, { status: 'pass' }, { status: 'pass' }, { status: 'skipped' }, { status: 'info' }]),
    { detected: 1, pass: 2, skipped: 1, info: 1 },
  );
});

// ---------------------------------------------------------------------------
// The release checklist points at the fixture
// ---------------------------------------------------------------------------

test('the release checklist runs the fixture instead of probing for a global that no longer exists', () => {
  const checklist = fs.readFileSync(path.join(ROOT, 'docs', 'RELEASE_CHECKLIST.md'), 'utf8');
  const section = checklist.split(/^## /m).find((s) => s.startsWith('Anti-adblock walls'));
  assert.ok(section, 'the checklist must keep its "Anti-adblock walls" section');

  assert.doesNotMatch(checklist, /__adblockScriptlets/,
    'that global was replaced by a per-session key long ago; the step could only ever fail');
  assert.match(section, /scripts\/serve-detectors\.mjs/);
  assert.match(section, /tests\/fixtures\/detectors\/user-filters\.txt/);
  assert.ok(section.includes(`http://${FIXTURE_HOSTNAME}:8787/`), 'the step must name the address to open');
  assert.match(section, /\/csp\//, 'and the strict-CSP variant');
  // The probe ids are the checklist's vocabulary: every probe is given an
  // expectation, and every expectation names a probe that exists.
  const probes = read('probes.mjs');
  assert.ok(probes.includes("'filters-active', 'User filters in force'"));
  const known = new Set([
    'filters-active',
    ...[...probes.matchAll(/^ {2}const id = '([a-z-]+)';$/gm)].map((m) => m[1]),
  ]);
  assert.ok(known.size >= 11, `expected the full probe set, found ${[...known].join(', ')}`);
  for (const id of known) {
    assert.ok(section.includes(`\`${id}\``), `the checklist says nothing about the ${id} probe`);
  }
  const expectations = section.split('\n')
    .filter((line) => /^\s+- `/.test(line))
    .flatMap((line) => [...line.split('—')[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  assert.ok(expectations.length >= 9, 'the checklist must list its per-probe expectations');
  for (const id of expectations) {
    assert.ok(known.has(id), `the checklist names a probe (${id}) that probes.mjs does not have`);
  }
});

// ---------------------------------------------------------------------------
// The suggested filters, through the real service worker
// ---------------------------------------------------------------------------

// Last in the file: this initialises the real WASM core for the process.
test('pasted into My Filters, the lines reach the fixture page and no other', {
  skip: wasmBuilt ? false : 'WASM artifact not built (run `npm run build:wasm`)',
}, async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, wasm: 'real' });
  assert.equal(hooks.isWasmReady(), true);

  const saved = await chrome.runtime.sendMessage({
    type: 'SET_USER_FILTERS',
    payload: { filters: read('user-filters.txt') },
  });
  assert.equal(saved.error, undefined, JSON.stringify(saved));

  // Every scriptlet line survives the trust gate that user filters go through.
  const names = (hostname) => hooks.getScriptletRulesForPage(hostname)
    .then((rules) => rules.map((rule) => rule.name).sort());
  assert.deepEqual(await names(FIXTURE_HOSTNAME), [...TRAP_KEYS].sort());
  assert.deepEqual(await names('localhost'), [], 'a developer\'s other localhost pages are left alone');
  assert.deepEqual(await names('example.com'), []);

  const pageUrl = `http://${FIXTURE_HOSTNAME}:8787/csp/`;
  const init = await chrome.runtime.sendMessage(
    { type: 'GET_INIT_DATA', payload: { hostname: FIXTURE_HOSTNAME } },
    { url: pageUrl, tab: { id: 7, url: pageUrl }, frameId: 0 },
  );
  assert.equal(init.error, undefined);
  assert.equal(init.isAllowed, false);
  assert.ok(init.cssText.includes(`.${MARKERS.userHiddenClass}`), 'the cosmetic line reaches the page');

  const userRules = [...chrome.declarativeNetRequest._dynamic.values()]
    .filter((rule) => String(rule.condition?.urlFilter || '').includes(MARKERS.userBlockedScript));
  assert.equal(userRules.length, 1, 'the network line became one dynamic rule');
  assert.equal(userRules[0].action.type, 'block');

  hooks.cancelPendingStatsPersistForTest();
});
