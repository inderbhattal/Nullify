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
  HANDOVER,
  MARKERS,
  STAND_IN_MEDIA,
  TRAP_KEYS,
  WEB_ACCESSIBLE_CANDIDATES,
  classifyProbeFetch,
  compareCallable,
  describeCallable,
  diffNames,
  earlyTraps,
  findExtensionFrames,
  findExtensionIds,
  isNativeSource,
  looksInjected,
  measureLate,
  parseExtensionIds,
  probeCrossRealmToString,
  probeGlobals,
  probeHandoverAnswer,
  probeWindowReuse,
  REUSE_FRAME,
  runPopupReuse,
  POPUP_PAGE,
  POPUP_KEY,
  probeOpenerReach,
  REACH_WATCHER,
  REACH_MARKS,
  probeBaitElements,
  probeHeadScriptRace,
  probeNativeShape,
  probeStackTraces,
  probeStandInMedia,
  probeStandInUrl,
  probeTimerIds,
  probeWebAccessible,
  runAll,
  standInMediaVerdict,
  summarize,
  watchCalls,
} from './fixtures/detectors/probes.mjs';
import { REDIRECT_RESOURCE_DIR, redirectResourceFiles, resolveRedirectResource } from '../src/shared/redirect-resources.js';
import { GREETING, ROLE_BOOT, ROLE_RELAY, ROLE_TABLE } from '../src/shared/scriptlet-channel.js';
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
        body: Buffer.concat(chunks),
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
  // The stand-in clips and images the page plays come from this server.
  assert.equal(directive('media-src'), "media-src 'self'");
  assert.equal(directive('img-src'), "img-src 'self'");
});

test('the stand-in clips and images are served as the files a redirect would answer with', async () => {
  await withServer(async ({ port }) => {
    // Every clip and image in the resource table, byte for byte, under the
    // type the table gives it — on both variants, whose pages ask relatively.
    const media = redirectResourceFiles().filter((file) => /^(audio|video|image)\//.test(resolveRedirectResource(file).mime));
    assert.deepEqual(media.sort(), STAND_IN_MEDIA.map((item) => item.file).sort(),
      'the probe plays every clip and image the table has, and nothing it does not');
    for (const file of media) {
      const onDisk = fs.readFileSync(path.join(ROOT, REDIRECT_RESOURCE_DIR, file));
      for (const prefix of ['', '/csp']) {
        const res = await request(port, { pathname: `${prefix}/stubs/${file}` });
        assert.equal(res.status, 200, `${prefix}/stubs/${file}`);
        assert.equal(res.headers['content-type'], resolveRedirectResource(file).mime, file);
        assert.equal(res.headers['x-content-type-options'], 'nosniff', file);
        assert.ok(res.body.equals(onDisk), `${file} is not the file in ${REDIRECT_RESOURCE_DIR}/`);
      }
    }

    // Nothing else in that folder: a script stand-in has to come from the
    // blocker, or the ad-script probe would be measuring this server.
    for (const pathname of [
      '/stubs/noop.js',
      '/stubs/google-ima.js',
      '/stubs/noop.html',
      '/stubs/README.md',
      '/stubs/',
      '/stubs',
      '/stubs/nope.mp3',
      '/stubs/../manifest.json',
      '/stubs/%2e%2e/manifest.json',
      '/stubs/sub/1x1.gif',
      '/stubs/1x1.gif/extra',
    ]) {
      assert.equal((await request(port, { pathname })).status, 404, pathname);
    }
  });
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
  assert.deepEqual(compiled.cosmeticRules.domainSpecific, {
    [FIXTURE_HOSTNAME]: [`.${MARKERS.userHiddenClass}`, `.${MARKERS.userProceduralClass}:has-text(procedural bait)`],
  });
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
function runInlineScript({ variant = 'plain', prepare = null } = {}) {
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
  if (prepare) prepare(realm);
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
function fakePage({ blocker, brokenClip = null }) {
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
  /** A clip or an image: setting `src` is what starts it, as in a browser. */
  const makeMedia = (tag) => {
    const el = { tagName: tag.toUpperCase(), muted: false, error: null, duration: NaN, naturalWidth: 0, naturalHeight: 0 };
    let played = false;
    el.play = () => {
      played = true;
      return el.error ? Promise.reject(Object.assign(new Error('no'), { name: 'NotSupportedError' })) : Promise.resolve();
    };
    el.pause = () => {};
    el.removeAttribute = () => {};
    Object.defineProperty(el, 'src', {
      set(url) {
        const file = String(url).split('/').pop();
        const expected = STAND_IN_MEDIA.find((item) => item.file === file);
        if (file === brokenClip) el.error = { code: 4, message: 'DEMUXER_ERROR_COULD_NOT_OPEN' };
        queueMicrotask(() => {
          if (el.error) return el.onerror && el.onerror();
          if (tag === 'img') {
            el.naturalWidth = expected.width;
            el.naturalHeight = expected.height;
            return el.onload && el.onload();
          }
          el.duration = expected.seconds * 1.04;
          if (el.onloadedmetadata) el.onloadedmetadata();
          if (el.oncanplaythrough) el.oncanplaythrough();
          return queueMicrotask(() => { if (played && el.onended) el.onended(); });
        });
      },
    });
    return el;
  };
  const makeElement = (tag) => (['audio', 'video', 'img'].includes(tag) ? makeMedia(tag) : {
    tagName: tag.toUpperCase(),
    className: '',
    id: '',
    textContent: '',
    isConnected: false,
    offsetHeight: 250,
    offsetParent: {},
    getAttribute: () => null,
  });
  // The one ad script a list redirects on any site; the rest are only blocked.
  const ADSENSE = AD_SCRIPTS.find((ad) => ad.key === 'adsbygoogle').url;
  const attach = (el) => {
    el.isConnected = true;
    if (el.tagName !== 'SCRIPT') return el;
    const src = String(el.src);
    const isAdOrBait = /^https:\/\/|\/?bait\//.test(src);
    queueMicrotask(() => {
      if (blocker && src === ADSENSE) {
        // The stand-in: it defines the API, and looks for slots as it loads.
        win.adsbygoogle = { loaded: true, push() {} };
        doc.querySelectorAll('ins.adsbygoogle');
        return el.onload && el.onload();
      }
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
    // Nothing on this page listens for a hand-over greeting.
    dispatchEvent: () => true,
  };
  const suppressed = (fn) => blocker && /__probe(Timer|Interval)Needle/.test(String(fn));
  const win = {
    __detectors: early,
    location: { href: 'http://detectors.localhost:8787/', hostname: 'detectors.localhost' },
    navigator: { userAgent: 'TestBrowser/1.0' },
    CustomEvent,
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
  'new-globals', 'handover-answer', 'window-reuse', 'opener-reach', 'stack-trace-url', 'web-accessible-files', 'bait-elements', 'bait-scripts',
  'ad-scripts', 'stand-in-url', 'stand-in-media',
];

// ---------------------------------------------------------------------------
// window-reuse: a fact about the browser, asked without any blocker
// ---------------------------------------------------------------------------

/**
 * A page that can make frames. `keepsWindow`: the browser hands the loaded
 * document the Window the initial about:blank had. `loads`: false models a
 * page policy that refuses the frame.
 */
function framePage({ keepsWindow, loads = true }) {
  const makeWindow = (href) => {
    const capturing = new Map();
    return {
      Array: { prototype: {} },
      location: { href },
      CustomEvent: class { constructor(type) { this.type = type; } },
      addEventListener(type, fn, capture) { if (capture) capturing.set(type, [...(capturing.get(type) || []), fn]); },
      document: { dispatchEvent(event) { for (const fn of capturing.get(event.type) || []) fn(event); return true; } },
    };
  };
  const frames = [];
  const doc = {
    body: {
      appendChild(frame) {
        frame.contentWindow = makeWindow('about:blank');
        frames.push(frame);
        queueMicrotask(() => {
          if (!loads) return;
          const target = 'http://detectors.localhost:8787/' + frame.src;
          if (keepsWindow) frame.contentWindow.location.href = target;
          else frame.contentWindow = makeWindow(target);
          for (const fn of frame.onLoad) fn();
        });
      },
    },
    createElement: () => ({
      onLoad: [],
      removed: false,
      addEventListener(type, fn) { if (type === 'load') this.onLoad.push(fn); },
      remove() { this.removed = true; },
    }),
  };
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms <= 100 ? ms : 10); });
  return { ctx: { win: {}, doc, sleep }, frames };
}

test('window-reuse: a browser that keeps the frame\'s Window is reported, with what survived', async () => {
  const { ctx, frames } = framePage({ keepsWindow: true });
  const probe = await probeWindowReuse(ctx);
  assert.equal(probe.status, 'info', 'a fact about the browser, not a tell');
  assert.deepEqual(probe.details.kept, { windowProperty: true, intrinsic: true, listener: true });
  assert.match(probe.summary, /keeps a frame's Window.*windowProperty, intrinsic, listener survived/);
  assert.ok(frames[0].src.startsWith(REUSE_FRAME + '?probe='), 'a same-origin document of the fixture\'s own');
  assert.equal(frames[0].removed, true, 'the frame is taken out again');
});

test('window-reuse: a browser that gives the document a fresh Window is reported as such', async () => {
  const probe = await probeWindowReuse(framePage({ keepsWindow: false }).ctx);
  assert.equal(probe.status, 'info');
  assert.deepEqual(probe.details.kept, { windowProperty: false, intrinsic: false, listener: false });
  assert.match(probe.summary, /fresh Window/);
});

test('window-reuse: skipped where the page\'s policy refuses the frame, or there are no frames', async () => {
  const refused = await probeWindowReuse(framePage({ keepsWindow: true, loads: false }).ctx);
  assert.equal(refused.status, 'skipped');
  assert.match(refused.summary, /did not load/);

  const none = await probeWindowReuse(fakePage({ blocker: false }));
  assert.equal(none.status, 'skipped', 'the stand-in page of this suite has no frames');
});

// ---------------------------------------------------------------------------
// window-reuse, the pop-up variant: prepared, disowned, then loaded
// ---------------------------------------------------------------------------

/**
 * A window as `window.open('')` hands it to the page that opened it: a handle
 * that stays the same object while the document behind it changes. A browser
 * that `keepsWindow` loads the next document into the same Window; another
 * gives it a fresh one. The loaded document runs popup.html's own script.
 */
function fakePopup({ keepsWindow, loads = true, disowns = true }) {
  const fresh = (opener) => ({ Array: { prototype: {} }, opener, listeners: [], closed: false });
  let inner = fresh({ location: { href: 'http://detectors.localhost:8787/' } });
  const navigations = [];
  const handle = new Proxy({}, {
    get(_, key) {
      if (key === 'addEventListener') return (type, fn) => { inner.listeners.push([type, fn]); };
      if (key === 'close') return () => { inner.closed = true; };
      if (key === 'navigations') return navigations;
      if (key === 'isClosed') return inner.closed;
      return inner[key];
    },
    set(_, key, value) {
      if (key === 'opener') {
        inner.opener = value === null && disowns ? null : inner.opener;
        return true;
      }
      if (key !== 'location') {
        inner[key] = value;
        return true;
      }
      navigations.push(String(value));
      if (!loads) return true;
      if (!keepsWindow) inner = fresh(inner.opener);
      // popup.html, as its first script:
      const report = {
        windowProperty: inner.__probePopupReuse === 1,
        intrinsic: inner.Array.prototype.__probePopupReuse === 1,
        openerNull: inner.opener === null,
      };
      for (const [type, fn] of inner.listeners) if (type === 'probe-popup-reuse') fn();
      inner.__probePopupReport = report;
      return true;
    },
  });
  return handle;
}
const quick = () => Promise.resolve();

test('window-reuse, pop-up: a browser that keeps a disowned pop-up\'s Window is found out', async () => {
  const popup = fakePopup({ keepsWindow: true });
  const opened = [];
  const outcome = await runPopupReuse({ win: { open: (...args) => { opened.push(args); return popup; } }, sleep: quick });
  assert.deepEqual(outcome, { kept: { windowProperty: true, intrinsic: true, listener: true }, openerNull: true });
  assert.equal(opened[0][0], '', 'an empty window: its first document is the opener\'s to write to');
  assert.ok(popup.navigations[0].startsWith(POPUP_PAGE + '?probe='), 'then a same-origin document of the fixture\'s own');
  assert.equal(popup.isClosed, true, 'the window is closed again');
});

test('window-reuse, pop-up: a fresh Window, a disown that did not take, a blocked pop-up and a silent one are each told apart', async () => {
  const fresh = await runPopupReuse({ win: { open: () => fakePopup({ keepsWindow: false }) }, sleep: quick });
  assert.deepEqual(fresh, { kept: { windowProperty: false, intrinsic: false, listener: false }, openerNull: true });

  const stillOwned = await runPopupReuse({ win: { open: () => fakePopup({ keepsWindow: true, disowns: false }) }, sleep: quick });
  assert.equal(stillOwned.openerNull, false);

  assert.match((await runPopupReuse({ win: { open: () => null }, sleep: quick })).error, /blocked/);
  assert.match((await runPopupReuse({ win: { open: () => fakePopup({ keepsWindow: true, loads: false }) }, sleep: quick })).error, /did not load/);
});

/** The frame variant skipped (this stand-in has no frames), and whatever the click left behind. */
async function reuseAfterClick(outcome) {
  const page = fakePage({ blocker: false });
  const removed = [];
  page.win.sessionStorage = {
    getItem: (key) => (key === POPUP_KEY && outcome !== undefined ? JSON.stringify(outcome) : null),
    removeItem: (key) => { removed.push(key); },
  };
  return { probe: await probeWindowReuse(page), removed };
}

test('window-reuse: the pop-up variant\'s outcome is part of the line, once', async () => {
  const kept = await reuseAfterClick({ kept: { windowProperty: true, intrinsic: true, listener: false }, openerNull: true });
  assert.equal(kept.probe.status, 'info', 'a fact about the browser, even where the frame variant could not run');
  assert.match(kept.probe.summary, /disowned pop-up kept its Window.*windowProperty, intrinsic survived/);
  assert.match(kept.probe.summary, /opener reads null/);
  assert.deepEqual(kept.probe.details.popup, { kept: { windowProperty: true, intrinsic: true, listener: false }, openerNull: true });
  assert.deepEqual(kept.removed, [POPUP_KEY], 'shown for the one load after the click');

  const fresh = await reuseAfterClick({ kept: { windowProperty: false, intrinsic: false, listener: false }, openerNull: true });
  assert.equal(fresh.probe.status, 'info');
  assert.match(fresh.probe.summary, /pop-up.*fresh Window/);

  const visible = await reuseAfterClick({ kept: { windowProperty: true, intrinsic: false, listener: false }, openerNull: false });
  assert.match(visible.probe.summary, /opener can still be read/);

  const failed = await reuseAfterClick({ error: 'the pop-up was blocked: allow it and click again' });
  assert.equal(failed.probe.status, 'skipped');
  assert.match(failed.probe.summary, /blocked/);

  const notAsked = await reuseAfterClick(undefined);
  assert.equal(notAsked.probe.status, 'skipped');
  assert.match(notAsked.probe.summary, /Prepare a pop-up/);
  assert.equal(notAsked.probe.details.popup, null);
});

test('window-reuse, pop-up: the document it loads is served, loads nothing, and shares every name with the page', () => {
  const popup = read(POPUP_PAGE);
  assert.deepEqual(resolveRequestPath('/' + POPUP_PAGE), { variant: 'plain', rel: POPUP_PAGE, needsSlash: false });
  assert.doesNotMatch(popup, /\bfetch\(|XMLHttpRequest|\bimport\b|src=|=>|\bconst\b|\blet\b/, 'plain ES5, and nothing but its own script');
  const probes = read('probes.mjs');
  for (const name of ['__probePopupReuse', 'probe-popup-reuse', '__probePopupReport']) {
    assert.ok(popup.includes(name), `the pop-up document never uses ${name}`);
    assert.ok(probes.includes(name), `probes.mjs never uses ${name}`);
  }
  assert.match(popup, /window\.opener === null/, 'it says whether it was disowned, as its own world sees it');
  assert.match(read('index.html'), /<button id="prepare-popup" type="button">/);
  assert.ok(read('main.mjs').includes('runPopupReuse'), 'the button runs the variant');
});

// ---------------------------------------------------------------------------
// opener-reach: a window that holds a handle to this one, watching it reload
// ---------------------------------------------------------------------------

const watchedLoad = (reach, late = undefined) => ({ __detectors: { reach }, __probeReach: late });

test('opener-reach: not asked for, the probe is skipped and says how to ask', () => {
  for (const win of [{}, { __detectors: {} }, watchedLoad({ watched: false, property: null, heard: false })]) {
    const result = probeOpenerReach({ win });
    assert.equal(result.status, 'skipped');
    assert.match(result.summary, /Watch a reload/);
  }
});

test('opener-reach: a watcher that was in the new document before its root element was ahead of document_start', () => {
  const result = probeOpenerReach({
    win: watchedLoad({ watched: true, property: { readyState: 'loading', hasRoot: false, polls: 41 }, heard: true }),
  });
  assert.equal(result.status, 'info', 'a fact about the browser, not a tell');
  assert.match(result.summary, /before it had a root element/);
  assert.match(result.summary, /document_start/);
  assert.deepEqual(result.details.reached, { property: true, listener: true, beforeRoot: true });
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('opener-reach: in after the root element, or not before the first script at all, are told apart', () => {
  const afterRoot = probeOpenerReach({
    win: watchedLoad({ watched: true, property: { readyState: 'loading', hasRoot: true, polls: 7 }, heard: false }),
  });
  assert.equal(afterRoot.status, 'info');
  assert.match(afterRoot.summary, /after its root element/);
  assert.deepEqual(afterRoot.details.reached, { property: true, listener: false, beforeRoot: false });

  const late = probeOpenerReach({
    win: watchedLoad({ watched: true, property: null, heard: false }, { readyState: 'interactive', hasRoot: true, polls: 90 }),
  });
  assert.equal(late.status, 'info');
  assert.match(late.summary, /did not get into the reloaded document before its first script/);
  assert.deepEqual(late.details.reached, { property: false, listener: false, beforeRoot: false });
  assert.equal(late.details.arrivedLater.readyState, 'interactive');

  const never = probeOpenerReach({ win: watchedLoad({ watched: true, property: null, heard: false }) });
  assert.match(never.summary, /did not get into the reloaded document before its first script/);
  assert.equal(never.details.arrivedLater, null);
});

test('opener-reach: the first script records it on a watched reload only, and leaves an ordinary load alone', () => {
  const plain = runInlineScript();
  assert.deepEqual(JSON.parse(JSON.stringify(plain.D.reach)), { watched: false, property: null, heard: false });
  assert.deepEqual([...plain.D.errors], []);

  const removed = [];
  const watched = runInlineScript({
    prepare: (realm) => {
      realm.sessionStorage = {
        getItem: (key) => (key === 'probe-opener-reach' ? 'watching' : null),
        removeItem: (key) => { removed.push(key); },
      };
      // What the watcher left, before this script:
      realm.__probeReach = { readyState: 'loading', hasRoot: false, polls: 12 };
      realm.Event = function Event(type) { this.type = type; };
      realm.document.dispatchEvent = (event) => {
        if (event.type === 'probe-opener-reach') realm.__probeReachHeard = true;
      };
    },
  });
  assert.equal(watched.D.reach.watched, true);
  assert.equal(watched.D.reach.property.hasRoot, false);
  assert.equal(watched.D.reach.heard, true, 'the watcher\'s listener heard an event this script dispatched');
  assert.deepEqual(removed, ['probe-opener-reach'], 'one reload is watched, not the next');
  assert.deepEqual([...watched.D.errors], []);
});

test('opener-reach: what the watcher leaves on the window is not counted as a blocker\'s global', async () => {
  const page = fakePage({ blocker: false });
  for (const mark of REACH_MARKS) page.win[mark] = true; // written after the first script
  const result = probeGlobals(page);
  assert.equal(result.status, 'pass', result.summary);
});

test('opener-reach: the watcher page is served, reloads its opener and nothing else, and shares every name', () => {
  const watcher = read(REACH_WATCHER);
  assert.deepEqual(resolveRequestPath('/' + REACH_WATCHER), { variant: 'plain', rel: REACH_WATCHER, needsSlash: false });
  assert.match(watcher, /location\.reload\(\)/);
  assert.doesNotMatch(watcher, /\bfetch\(|XMLHttpRequest|\bimport\b|src=/, 'it loads nothing, and runs nothing but its own script');
  const inline = /<script nonce="__NONCE__">([\s\S]*?)<\/script>/.exec(read('index.html'))[1];
  assert.deepEqual([...REACH_MARKS], ['__probeReach', '__probeReachHeard']);
  for (const name of ['probe-opener-reach', ...REACH_MARKS]) {
    assert.ok(watcher.includes(name), `the watcher never uses ${name}`);
    assert.ok(inline.includes(name), `the page's first script never uses ${name}`);
  }
  assert.match(read('index.html'), /<button id="watch-reload" type="button">/);
  assert.ok(read('main.mjs').includes('REACH_WATCHER'), 'the button opens the watcher the probe names');
});

test('window-reuse: the frame document exists, is served, and runs nothing', () => {
  const html = fs.readFileSync(new URL('./fixtures/detectors/frame.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<script/i);
  assert.deepEqual(resolveRequestPath('/' + REUSE_FRAME), { variant: 'plain', rel: REUSE_FRAME, needsSlash: false });
});

test('a full run on an untouched page finds nothing to report', async () => {
  const report = await runAll(fakePage({ blocker: false }));
  assert.deepEqual(report.probes.map((probe) => probe.id), EVERY_PROBE);
  const byId = Object.fromEntries(report.probes.map((probe) => [probe.id, probe]));

  assert.equal(report.summary.detected, 0, JSON.stringify(report.probes.filter((p) => p.status === 'detected'), null, 1));
  for (const id of ['native-shape', 'cross-realm-tostring', 'new-globals', 'handover-answer', 'web-accessible-files', 'bait-elements', 'bait-scripts', 'ad-scripts', 'stand-in-media']) {
    assert.equal(byId[id].status, 'pass', `${id}: ${byId[id].summary}`);
  }
  // Nothing is hooked, so the rule-driven probes have nothing to measure —
  // and this stand-in page's ad scripts call nothing the probe watches.
  for (const id of ['head-script-race', 'timer-id', 'stack-trace-url', 'stand-in-url', 'opener-reach']) {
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
  assert.equal(byId['handover-answer'].status, 'pass', 'this stand-in blocker has no channel to answer on');
  assert.equal(byId['stack-trace-url'].status, 'pass', 'its errors name nobody');
  assert.equal(byId['web-accessible-files'].status, 'pass');
  assert.equal(byId['bait-elements'].status, 'detected');
  assert.equal(byId['bait-scripts'].status, 'detected');
  assert.equal(byId['bait-scripts'].details.userNetworkRuleActive, true);
  // AdSense is answered by a stand-in and passes for the library; the other
  // three are blocked outright, which is what still gives the page away.
  assert.equal(byId['ad-scripts'].status, 'detected');
  assert.equal(byId['ad-scripts'].summary, 'gpt: script error; ima: script error; analytics: script error');
  assert.deepEqual(byId['ad-scripts'].details.scripts.adsbygoogle,
    { url: AD_SCRIPTS[0].url, event: 'load', api: 'adsbygoogle.loaded', apiPresent: true });
  // The stand-in called a watched function, from a URL that names nobody here
  // (this is Node; in a browser its frame is the extension's).
  assert.equal(byId['stand-in-url'].status, 'pass', byId['stand-in-url'].summary);
  assert.deepEqual(byId['stand-in-url'].details.answered, ['adsbygoogle']);
  assert.ok(byId['stand-in-url'].details.callsSeen >= 1);
  assert.equal(byId['stand-in-media'].status, 'pass', byId['stand-in-media'].summary);
  // Two skipped: `window-reuse` needs a page that can make frames, and this
  // stand-in cannot; `opener-reach` runs only when it is asked for.
  assert.equal(byId['window-reuse'].status, 'skipped');
  assert.equal(byId['opener-reach'].status, 'skipped');
  assert.deepEqual(report.summary, { detected: 7, pass: 6, skipped: 2, info: 1 });
});

test('a stand-in clip that will not play is reported as a clip a player would see fail', async () => {
  const report = await runAll(fakePage({ blocker: false, brokenClip: 'noop-1s.mp4' }));
  const media = report.probes.find((probe) => probe.id === 'stand-in-media');
  assert.equal(media.status, 'detected');
  assert.match(media.summary, /^1 of 5 stand-ins failed: noop-1s\.mp4 — media error 4 \(DEMUXER_ERROR_COULD_NOT_OPEN\)/);
  assert.equal(media.details.files['noop-1s.mp4'].verdict, 'failed');
  assert.equal(media.details.files['noop-0.1s.mp3'].verdict, 'ok');
  assert.equal(media.details.files['32x32.png'].width, 32);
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

test('the hand-over probe speaks the protocol the extension speaks', () => {
  assert.equal(HANDOVER.greeting, GREETING, 'probes.mjs carries its own copy: it is served to a page, not bundled');
  assert.deepEqual([...HANDOVER.roles].sort(), [ROLE_BOOT, ROLE_RELAY, ROLE_TABLE].sort());
});

test('the hand-over probe: a cancelled greeting or delivery is an answer, silence is a pass', () => {
  const sent = [];
  // A document whose only other listener is `answer`: it may cancel the
  // event, or dispatch one of its own in reply.
  const page = (answer) => {
    const doc = new EventTarget();
    const send = doc.dispatchEvent.bind(doc);
    doc.dispatchEvent = (event) => {
      sent.push(event);
      const cancelled = answer(event, send) === true;
      return send(event) && !cancelled;
    };
    return { win: { CustomEvent }, doc };
  };

  const quiet = probeHandoverAnswer(page(() => false));
  assert.equal(quiet.status, 'pass');
  assert.deepEqual(quiet.details.rolesTried, ['b', 'r', 't']);
  assert.equal(sent.length, 6, 'a greeting and a delivery per role');
  for (const event of sent) assert.equal(event.cancelable, true, 'the answer is read off dispatchEvent\'s return');
  const greetings = sent.filter((event) => event.type === GREETING);
  assert.deepEqual(greetings.map((event) => event.detail.slice(0, 2)), ['b:', 'r:', 't:']);
  for (const event of greetings) assert.match(event.detail, /^[brt]:[0-9a-f]{32}$/, 'well-formed, or a listener would ignore it');
  const deliveries = sent.filter((event) => event.type !== GREETING);
  assert.deepEqual(deliveries.map((event) => event.type), greetings.map((event) => event.detail.slice(2)),
    'each delivery goes to the name its greeting announced');
  assert.deepEqual(deliveries.map((event) => event.detail), ['[]', '[]', '[]'], 'and asks for nothing to be run');

  // A relay or a table still waiting for its boot answers a boot's greeting
  // with a greeting of its own: nothing is cancelled, and the page still knows.
  const greetsBack = probeHandoverAnswer(page((event, send) => {
    if (event.type === GREETING && event.detail.startsWith('b:')) {
      send(new CustomEvent(GREETING, { detail: `r:${'ab'.repeat(16)}`, cancelable: true }));
    }
    return false;
  }));
  assert.equal(greetsBack.status, 'detected');
  assert.deepEqual(greetsBack.details.answers, ['a greeting sent as "b" was answered with one']);

  // A boot still listening takes one sent as a relay or as a table, then
  // accepts a delivery on that name.
  for (const role of ['r', 't']) {
    let adopted = null;
    const listeningBoot = probeHandoverAnswer(page((event) => {
      if (event.type === GREETING && event.detail.startsWith(`${role}:`)) { adopted = event.detail.slice(2); return true; }
      return event.type === adopted;
    }));
    assert.equal(listeningBoot.status, 'detected');
    assert.deepEqual(listeningBoot.details.answers,
      [`a greeting sent as "${role}" was taken`, `a delivery on the name sent as "${role}" was taken`]);
  }

  assert.equal(probeHandoverAnswer({ win: {}, doc: {} }).status, 'skipped');
  // A page that can dispatch but not listen still reads the cancellations.
  assert.equal(probeHandoverAnswer({ win: { CustomEvent }, doc: { dispatchEvent: () => false } }).status, 'detected');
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

test('a stand-in is judged against what its name promises', () => {
  const clip = STAND_IN_MEDIA.find((item) => item.file === 'noop-1s.mp4');
  const short = STAND_IN_MEDIA.find((item) => item.file === 'noop-0.1s.mp3');
  const pixel = STAND_IN_MEDIA.find((item) => item.file === '1x1.gif');
  const played = { metadata: true, duration: 0.9927, canPlay: true, play: 'started', ended: true, error: null };

  assert.deepEqual(standInMediaVerdict(clip, played), { verdict: 'ok', note: 'played to the end, 0.993 s' });
  assert.equal(standInMediaVerdict(short, { ...played, duration: 0.104 }).verdict, 'ok');
  // Each way a player would see it fail.
  assert.deepEqual(standInMediaVerdict(clip, { ...played, ended: false, error: '4 (DEMUXER_ERROR)' }),
    { verdict: 'failed', note: 'media error 4 (DEMUXER_ERROR)' });
  assert.match(standInMediaVerdict(clip, { ...played, metadata: false, duration: null, canPlay: false, ended: false }).note,
    /^no metadata/);
  assert.match(standInMediaVerdict(clip, { ...played, duration: 30 }).note, /^duration 30 s, expected about 1 s/);
  assert.match(standInMediaVerdict(short, { ...played, duration: Infinity }).note, /^duration Infinity s/);
  assert.match(standInMediaVerdict(clip, { ...played, ended: false }).note, /^started but never reached its end/);
  assert.equal(standInMediaVerdict(clip, { ...played, ended: false }).verdict, 'failed');
  assert.match(standInMediaVerdict(clip, { ...played, play: 'rejected AbortError', ended: false }).note, /^play\(\) was rejected AbortError/);
  // The browser refusing to start it says nothing about the file.
  assert.deepEqual(standInMediaVerdict(clip, { ...played, play: 'refused', ended: false }),
    { verdict: 'unconfirmed', note: 'decodes (0.993 s) but the browser refused to start playback' });

  assert.deepEqual(standInMediaVerdict(pixel, { event: 'load', width: 1, height: 1 }), { verdict: 'ok', note: 'decoded, 1x1' });
  assert.equal(standInMediaVerdict(pixel, { event: 'error', width: 0, height: 0 }).verdict, 'failed');
  assert.match(standInMediaVerdict(pixel, { event: 'load', width: 2, height: 1 }).note, /^decoded as 2x1, expected 1x1/);

  // Every entry names a file the resource table has, with the tag that plays it.
  for (const item of STAND_IN_MEDIA) {
    const resource = resolveRedirectResource(item.file);
    assert.ok(resource, item.file);
    assert.equal({ audio: 'audio', video: 'video', image: 'img' }[resource.mime.split('/')[0]], item.tag, item.file);
  }
});

test('the media probe is skipped, not failed, when the browser will not start playback', async () => {
  const page = fakePage({ blocker: false });
  const createElement = page.doc.createElement;
  page.doc.createElement = (tag) => {
    const el = createElement(tag);
    if (tag === 'audio' || tag === 'video') {
      el.play = () => Promise.reject(Object.assign(new Error('gesture'), { name: 'NotAllowedError' }));
    }
    return el;
  };
  const result = await probeStandInMedia(page);
  assert.equal(result.status, 'skipped');
  assert.match(result.summary, /refused to start playback/);
  assert.equal(result.details.files['noop-1s.mp4'].verdict, 'unconfirmed');
  assert.equal(result.details.files['2x2.png'].verdict, 'ok');
});

test('extension frames are read out of a stack, whatever the id looks like', () => {
  const uuid = '3f6b2c1e-8a4d-4f0b-9c57-0d2e6a1b7c93';
  const stack = [
    'Error',
    `    at fillAll (chrome-extension://${uuid}/web_accessible_resources/googlesyndication_adsbygoogle.js:36:26)`,
    `    at chrome-extension://${uuid}/web_accessible_resources/googlesyndication_adsbygoogle.js:52:3`,
    '    at Document.querySelectorAll (http://detectors.localhost:8787/probes.mjs:400:20)',
  ].join('\n');
  assert.deepEqual(findExtensionFrames(stack, undefined, 'at https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js:1:1'), [
    { origin: `chrome-extension://${uuid}`, path: '/web_accessible_resources/googlesyndication_adsbygoogle.js' },
  ]);
  assert.deepEqual(findExtensionFrames('at x (chrome-extension://abcdefghijklmnopabcdefghijklmnop/dist/content.js:1:2)\n at y (moz-extension://0a1b/noop.js:3:4)'), [
    { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', path: '/dist/content.js' },
    { origin: 'moz-extension://0a1b', path: '/noop.js' },
  ]);
  assert.deepEqual(findExtensionFrames('at https://example.com/extension://x/y.js:1:1', ''), []);
});

test('watchCalls records who called, passes the call through, and puts the function back', () => {
  class Doc { querySelectorAll(selector) { return [selector, this]; } }
  const doc = new Doc();
  const stacks = [];
  const undo = watchCalls(doc, 'querySelectorAll', stacks);
  assert.deepEqual(doc.querySelectorAll('ins'), ['ins', doc], 'same result, same receiver');
  assert.equal(stacks.length, 1);
  assert.match(stacks[0], /detector-fixture\.test\.mjs/, 'the caller is on the recorded stack');
  undo();
  assert.equal(Object.hasOwn(doc, 'querySelectorAll'), false, 'the prototype method is what is left');
  doc.querySelectorAll('ins');
  assert.equal(stacks.length, 1);

  // An own property is restored as it was; a constructor still constructs.
  const win = { setTimeout: (fn) => fn(), Thing: class Thing { constructor(x) { this.x = x; } } };
  const before = Object.getOwnPropertyDescriptor(win, 'setTimeout');
  const undoTimer = watchCalls(win, 'setTimeout', stacks);
  const undoThing = watchCalls(win, 'Thing', stacks);
  let ran = false;
  win.setTimeout(() => { ran = true; });
  assert.equal(ran, true);
  assert.equal(new win.Thing(7).x, 7);
  undoTimer();
  undoThing();
  assert.deepEqual(Object.getOwnPropertyDescriptor(win, 'setTimeout'), before);
  // Nothing to watch is not an error, and neither is a frozen target.
  assert.doesNotThrow(() => watchCalls(win, 'missing', stacks)());
  assert.doesNotThrow(() => watchCalls(Object.freeze({ f() {} }), 'f', stacks)());
});

test('the stand-in URL probe: an extension frame under an answered ad script is a tell', async () => {
  const uuid = '3f6b2c1e-8a4d-4f0b-9c57-0d2e6a1b7c93';
  const standInStack = `Error\n    at fillAll (chrome-extension://${uuid}/web_accessible_resources/googlesyndication_adsbygoogle.js:36:26)`;
  const realStack = 'Error\n    at a (https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js:1:100)';
  const scripts = (events) => Object.fromEntries(AD_SCRIPTS.map((ad, i) => [ad.key, { url: ad.url, event: events[i] }]));
  const fetched = [];
  const win = {
    fetch: async (url) => {
      fetched.push(url);
      if (String(url).endsWith('/web_accessible_resources/noop.js')) return { ok: true };
      throw new TypeError('Failed to fetch');
    },
  };

  const leaked = await probeStandInUrl({
    win, variant: 'plain', adScripts: scripts(['load', 'error', 'error', 'error']), adScriptStacks: [standInStack, realStack],
  });
  assert.equal(leaked.status, 'detected');
  assert.match(leaked.summary, new RegExp(`^a function called while adsbygoogle ran has chrome-extension://${uuid}/web_accessible_resources/googlesyndication_adsbygoogle\\.js on its stack`));
  assert.deepEqual(leaked.details.extensionFrames, [
    { origin: `chrome-extension://${uuid}`, path: '/web_accessible_resources/googlesyndication_adsbygoogle.js' },
  ]);
  // With the origin in hand, the page asks it for the other stand-ins by name.
  assert.deepEqual(leaked.details.fetchableThere, [`chrome-extension://${uuid}/web_accessible_resources/noop.js`]);
  assert.ok(fetched.length >= 2 && fetched.every((url) => url.startsWith(`chrome-extension://${uuid}/web_accessible_resources/`)));
  assert.match(leaked.summary, /1 other stand-in\(s\) fetchable from there/);

  // The real library on the stack names nobody.
  const real = await probeStandInUrl({ win, variant: 'plain', adScripts: scripts(['load', 'load', 'load', 'load']), adScriptStacks: [realStack] });
  assert.equal(real.status, 'pass');
  assert.equal(real.details.callsSeen, 1);
  // Nothing answered, or nothing called: nothing measured.
  const blocked = await probeStandInUrl({ win, variant: 'plain', adScripts: scripts(['error', 'error', 'timeout', 'error']), adScriptStacks: [] });
  assert.equal(blocked.status, 'skipped');
  assert.match(blocked.summary, /no ad script was answered/);
  const silent = await probeStandInUrl({ win, variant: 'plain', adScripts: scripts(['load', 'error', 'error', 'error']), adScriptStacks: [] });
  assert.equal(silent.status, 'skipped');
  assert.match(silent.summary, /called none of the watched functions/);
  assert.equal((await probeStandInUrl({ win, variant: 'plain' })).status, 'skipped', 'the ad-script probe did not run');
});

test('the web-accessible probe asks for the stand-ins by the extension\'s own id too', () => {
  // They are web-accessible, but only under a per-session id: at the id a
  // page can learn from chrome://extensions or a stack trace, none may answer.
  const standIns = WEB_ACCESSIBLE_CANDIDATES.filter((file) => file.startsWith(`${REDIRECT_RESOURCE_DIR}/`));
  assert.ok(standIns.length >= 3);
  for (const file of standIns) {
    assert.ok(resolveRedirectResource(file.slice(REDIRECT_RESOURCE_DIR.length + 1)), `${file} is not a stand-in this project ships`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const exposed = manifest.web_accessible_resources.flatMap((entry) => entry.resources);
  for (const file of standIns) assert.ok(exposed.includes(file), `${file} is not web-accessible, so asking for it measures nothing`);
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
  // The procedural line reaches it as a rule for the engine, not as CSS.
  const procedural = `.${MARKERS.userProceduralClass}:has-text(procedural bait)`;
  assert.deepEqual(init.cosmeticRules.domainSpecific.map((rule) => rule.selector), [procedural]);
  assert.equal(init.cssText.includes(MARKERS.userProceduralClass), false);

  const userRules = [...chrome.declarativeNetRequest._dynamic.values()]
    .filter((rule) => String(rule.condition?.urlFilter || '').includes(MARKERS.userBlockedScript));
  assert.equal(userRules.length, 1, 'the network line became one dynamic rule');
  assert.equal(userRules[0].action.type, 'block');

  hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// The bait probe: how an element was hidden
// ---------------------------------------------------------------------------

test('bait-elements tells an inline style from an attribute the page did not set', async () => {
  // A blocker that hides by hand has two ways that a page can read. The probe
  // reports which one it met, on the element only a procedural filter hides.
  async function run(hideProcedural) {
    const made = [];
    const doc = {
      getElementById: () => null,
      body: { appendChild: (el) => { el.isConnected = true; made.push(el); } },
      createElement: (tag) => {
        const attributes = new Map();
        return {
          tagName: tag.toUpperCase(),
          className: '',
          id: '',
          textContent: '',
          isConnected: false,
          offsetHeight: 250,
          offsetParent: {},
          attributes,
          getAttribute: (name) => attributes.get(name) ?? null,
          getAttributeNames: () => ['class', ...attributes.keys()],
        };
      },
      querySelectorAll: () => [],
    };
    const hiddenBy = (el, name) => el.attributes.has(name);
    const win = {
      getComputedStyle: (el) => ({
        display: hiddenBy(el, 'style') || hiddenBy(el, 'k4x9q2m7ab') ? 'none' : 'block',
        visibility: 'visible',
      }),
    };
    const sleep = async () => {
      const target = made.find((el) => el.className.includes(MARKERS.userProceduralClass));
      assert.ok(target, 'the probe makes an element for the procedural filter');
      assert.match(target.textContent, /procedural bait/, 'with the text the filter line looks for');
      hideProcedural(target);
    };
    return probeBaitElements({ win, doc, sleep });
  }

  const inline = await run((el) => el.attributes.set('style', 'display: none !important;'));
  assert.equal(inline.status, 'detected');
  assert.deepEqual(inline.details.hiddenByInlineStyle, ['user-procedural-rule']);
  assert.deepEqual(inline.details.hiddenByAttribute, []);
  assert.equal(inline.details.userProceduralRuleActive, true);

  const byAttribute = await run((el) => el.attributes.set('k4x9q2m7ab', ''));
  assert.equal(byAttribute.status, 'detected', 'an attribute is readable too, and is reported');
  assert.deepEqual(byAttribute.details.hiddenByInlineStyle, []);
  assert.deepEqual(byAttribute.details.hiddenByAttribute, ['user-procedural-rule']);
  assert.deepEqual(byAttribute.details.elements['user-procedural-rule'].addedAttributes, ['k4x9q2m7ab']);
  assert.match(byAttribute.summary, /attribute the page did not set on user-procedural-rule \(k4x9q2m7ab\)/);

  const untouched = await run(() => {});
  assert.equal(untouched.status, 'pass');
  assert.equal(untouched.details.userProceduralRuleActive, false);
});
