import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

// ---------------------------------------------------------------------------
// manifest.json — extension_pages CSP (§4.13)
// ---------------------------------------------------------------------------

test('extension_pages CSP includes default-src self', () => {
  const manifest = readJson('manifest.json');
  const csp = manifest.content_security_policy?.extension_pages || '';
  // Without default-src, img-src/style-src/frame-src are unrestricted: an
  // injected <style> with attribute selectors can exfiltrate options-page
  // data to a remote host even though script-src blocks script execution.
  assert.match(csp, /(^|;)\s*default-src 'self'/, csp);
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
});

test('connect-src explicitly allows every remote filter-list origin', () => {
  const manifest = readJson('manifest.json');
  const csp = manifest.content_security_policy?.extension_pages || '';

  // With default-src 'self' present (§4.13), connect-src falls back to
  // 'self' unless set explicitly — which blocks the service worker's own
  // filter-list refresh. connect-src must therefore be spelled out.
  const connectSrc = csp.split(';')
    .map((d) => d.trim())
    .find((d) => d.startsWith('connect-src '));
  assert.ok(connectSrc, `connect-src must be explicit, got CSP: ${csp}`);
  const allowedOrigins = new Set(
    connectSrc.split(/\s+/).slice(1).filter((t) => t !== "'self'"));

  // Runtime source of truth: REMOTE_FILTER_LISTS in the service worker.
  const swSource = fs.readFileSync(
    path.join(ROOT, 'src/background/service-worker.js'), 'utf8');
  const listBlock = swSource.match(
    /const REMOTE_FILTER_LISTS = \[([\s\S]*?)\];/);
  assert.ok(listBlock, 'REMOTE_FILTER_LISTS not found in service-worker.js');
  // Network-only lists (URLhaus) ship as static DNR and are never fetched by
  // the extension, so the policy must NOT carry their origin.
  const networkOnlyBlock = swSource.match(
    /const NETWORK_ONLY_LIST_IDS = new Set\(\[([^\]]*)\]\)/);
  assert.ok(networkOnlyBlock, 'NETWORK_ONLY_LIST_IDS not found in service-worker.js');
  const networkOnly = new Set(
    [...networkOnlyBlock[1].matchAll(/'([\w-]+)'/g)].map((m) => m[1]));
  const swEntries = [...listBlock[1].matchAll(/id:\s*'([\w-]+)',\s*url:\s*'(https:\/\/[^']+)'/g)]
    .map((m) => ({ id: m[1], url: m[2] }));
  assert.ok(swEntries.length > 0, 'REMOTE_FILTER_LISTS has no URLs');
  const swUrls = swEntries.filter((e) => !networkOnly.has(e.id)).map((e) => e.url);

  // Build-time source of truth: the SRI lock over the same lists.
  const lock = readJson('scripts/filter-lists.lock.json');
  const lockUrls = Object.entries(lock)
    .filter(([id]) => !networkOnly.has(id)).map(([, e]) => e.url);

  for (const e of swEntries.filter((entry) => networkOnly.has(entry.id))) {
    const origin = new URL(e.url).origin;
    if ([...swUrls, ...lockUrls].some((u) => new URL(u).origin === origin)) continue;
    assert.equal(allowedOrigins.has(origin), false,
      `connect-src admits ${origin}, which only the never-fetched ${e.id} list uses`);
  }

  for (const url of [...swUrls, ...lockUrls]) {
    const origin = new URL(url).origin;
    assert.ok(
      allowedOrigins.has(origin),
      `connect-src is missing ${origin} (needed for ${url})`);
  }
});

test('extension pages carry no inline styles', () => {
  // style-src falls back to default-src 'self' (§4.13), which blocks
  // style="" attributes and injected <style> elements on extension pages.
  // Styling must live in the page stylesheets — do not "fix" a blocked
  // style by adding 'unsafe-inline', which reopens the §4.13 exfil channel.
  const offenders = [];
  for (const dir of ['src/popup', 'src/options']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir))) {
      if (!/\.(html|js)$/.test(f)) continue;
      const lines = fs.readFileSync(path.join(ROOT, dir, f), 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (/style\s*=\s*["']|setAttribute\(\s*['"]style['"]|cssText|createElement\(\s*['"]style['"]/.test(line)) {
          offenders.push(`${dir}/${f}:${i + 1}: ${line.trim()}`);
        }
      });
    }
  }
  assert.deepEqual(offenders, []);
});

// ---------------------------------------------------------------------------
// rules/system-unbreak.json — gstatic scoping (§5.49)
// ---------------------------------------------------------------------------

test('the gstatic allow is scoped, not a blanket domain allow', () => {
  const rules = readJson('rules/system-unbreak.json');
  const gstaticRules = rules.filter((r) =>
    (r.condition?.urlFilter || '').includes('gstatic.com'));
  assert.ok(gstaticRules.length > 0, 'gstatic unbreak rules must exist');

  for (const rule of gstaticRules) {
    const uf = rule.condition.urlFilter;
    if (uf === '||gstatic.com^') {
      // The blanket form is only acceptable when limited to the resource
      // types sites break without. An unscoped allow at priority 1000
      // permanently defeated EasyPrivacy's gstatic telemetry blocks
      // (csi.gstatic.com, /gen_204).
      const types = rule.condition.resourceTypes || [];
      assert.ok(types.length > 0, '||gstatic.com^ must declare resourceTypes');
      const allowed = new Set(['font', 'stylesheet', 'script']);
      for (const t of types) {
        assert.ok(allowed.has(t), `||gstatic.com^ must not allow resource type ${t}`);
      }
    } else {
      assert.ok(
        uf.includes('/recaptcha/'),
        `unexpected gstatic rule shape: ${uf}`,
      );
    }
  }
});

test('system-unbreak rule ids are unique', () => {
  const rules = readJson('rules/system-unbreak.json');
  const ids = rules.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
});

// ---------------------------------------------------------------------------
// webpack.config.js — splitChunks must exclude content scripts (§5.51)
// ---------------------------------------------------------------------------

// The config is a function of `--mode` (REVIEW-2026-12 W2), so every test
// below asks for the mode it means; anything structural must hold in both.
async function webpackConfigs() {
  const { default: makeConfig } = await import('../webpack.config.js');
  assert.equal(typeof makeConfig, 'function', 'webpack.config.js exports (env, argv) => config');
  return ['production', 'development'].map((mode) => [mode, makeConfig({}, { mode })]);
}

test('W2: a development build is not eval-wrapped', async () => {
  // webpack's development default devtool is `eval`. The extension CSP
  // (`script-src 'self' 'wasm-unsafe-eval'`) forbids eval, so `npm run dev`
  // produced a service worker that registered no listeners and content
  // scripts that did nothing.
  for (const [mode, config] of await webpackConfigs()) {
    assert.ok(config.devtool === false || typeof config.devtool === 'string',
      `${mode}: devtool must be set explicitly, never left to webpack's default`);
    assert.doesNotMatch(String(config.devtool), /eval/, `${mode}: devtool must not use eval`);
  }
  const manifest = readJson('manifest.json');
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /'unsafe-eval'/,
    'precondition: the extension CSP still forbids eval');
});

test('splitChunks is off: no bundle here can load a shared chunk', async () => {
  for (const [mode, config] of await webpackConfigs()) assert.equal(
    config.optimization?.splitChunks, false, `${mode}: ` +
    'no entry can load a shared chunk — the SW, the content scripts and the '
    + 'MAIN-world bundle have no chunk-loading runtime, and popup.html and '
    + 'options.html each load exactly one script by name (§9.15)');
});

test('9.15: every HTML page loads exactly one script, so nothing can need a chunk', () => {
  // This is the reason splitChunks must stay off, asserted against the pages
  // themselves rather than against the config that serves them.
  for (const page of ['src/popup/popup.html', 'src/options/options.html']) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    const srcs = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(
      srcs.length, 1,
      `${page} loads ${srcs.length} scripts (${srcs.join(', ')}); splitChunks may be re-enabled `
      + 'for these pages only if their HTML learns to load what webpack emits');
  }
});

// ---------------------------------------------------------------------------
// Workflows — every action pinned to a commit SHA (§5.40)
// ---------------------------------------------------------------------------

test('all workflow actions are pinned to full commit SHAs', () => {
  const workflowDir = path.join(ROOT, '.github', 'workflows');
  for (const file of fs.readdirSync(workflowDir)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const text = fs.readFileSync(path.join(workflowDir, file), 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(?:-\s+)?uses:\s*(\S+)/);
      if (!m) continue;
      assert.match(
        m[1],
        /@[0-9a-f]{40}$/,
        `${file}: "${m[1]}" must be pinned to a 40-char commit SHA`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// Priority bands: the user allowlist must outrank every shipped rule (§4.5)
// ---------------------------------------------------------------------------

test('no static rule outranks the runtime allowlist unless it is an allow', async () => {
  // The runtime `allowAllRequests` sits at 100000. A static BLOCK at or above
  // that silently overrides "trust this site" — which is how four
  // system-unbreak blocks at 1100 beat the old 500 allowlist and kept
  // datadome.co blocked on allowlisted sites, with no user-level escape.
  const { assertStaticRulePriorityBands } = await import('../scripts/build-rules.mjs');
  assertStaticRulePriorityBands();
});

test('the band assertion rejects a static block that would outrank the allowlist', async () => {
  const {
    assertStaticRulePriorityBands,
    RUNTIME_ALLOWLIST_PRIORITY,
  } = await import('../scripts/build-rules.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-bands-'));
  try {
    fs.writeFileSync(path.join(dir, 'system-unbreak.json'), JSON.stringify([
      {
        id: 1,
        priority: RUNTIME_ALLOWLIST_PRIORITY,
        condition: { urlFilter: '||tracker.example^' },
        action: { type: 'block' },
      },
    ]));
    assert.throws(() => assertStaticRulePriorityBands(dir), /would override the user allowlist/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the band assertion rejects a header rule that an exception could not switch off', async () => {
  // Chrome applies a `modifyHeaders` rule only above every matching allow. In
  // the allow band or over it, a `$csp=` rule would add its policy to a page
  // that `@@…$document` was written to leave alone; at the allowlist's
  // priority, to a site the user trusts.
  const { assertStaticRulePriorityBands, DNR_PRIORITY, HEADER_RULE_ID_START } = await import('../scripts/build-rules.mjs');
  const header = (overrides) => ({
    id: HEADER_RULE_ID_START,
    priority: DNR_PRIORITY.BLOCK,
    condition: { urlFilter: '||site.example^', resourceTypes: ['main_frame', 'sub_frame'] },
    action: { type: 'modifyHeaders', responseHeaders: [{ header: 'content-security-policy', operation: 'append', value: "script-src 'self'" }] },
    ...overrides,
  });
  const check = (rules) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-bands-'));
    try {
      fs.writeFileSync(path.join(dir, 'easylist.json'), JSON.stringify(rules));
      return assertStaticRulePriorityBands(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  // The shape the build writes passes, in both block bands.
  check([header({}), header({ id: HEADER_RULE_ID_START + 1, priority: DNR_PRIORITY.IMPORTANT_BLOCK })]);
  assert.throws(() => check([header({ priority: DNR_PRIORITY.ALLOW })]), /belongs in a block band/);
  assert.throws(() => check([header({ priority: DNR_PRIORITY.REDIRECT })]), /belongs in a block band/);
  // The id is how the service worker's statistics know it blocked nothing…
  assert.throws(() => check([header({ id: 41 })]), /are for modifyHeaders rules and for nothing else/);
  // …and nothing else may be numbered as one.
  assert.throws(() => check([{ id: HEADER_RULE_ID_START + 5, priority: 3, condition: { urlFilter: '||x.example^' }, action: { type: 'allow' } }]),
    /are for modifyHeaders rules and for nothing else/);
  // A policy is added to documents.
  assert.throws(() => check([header({ condition: { urlFilter: '||site.example^', resourceTypes: ['script'] } })]), /must name main_frame, sub_frame or both/);
  assert.throws(() => check([header({ condition: { urlFilter: '||site.example^' } })]), /must name main_frame, sub_frame or both/);
});

test('system-unbreak priorities stay inside the documented band', async () => {
  const {
    SYSTEM_UNBREAK_PRIORITY,
    SYSTEM_UNBREAK_OVERRIDE_PRIORITY,
  } = await import('../scripts/build-rules.mjs');
  const rules = readJson('rules/system-unbreak.json');
  const baseAllows = rules.filter((r) =>
    r.priority === SYSTEM_UNBREAK_PRIORITY && r.action?.type === 'allow');

  for (const rule of rules) {
    assert.ok(
      rule.priority === SYSTEM_UNBREAK_PRIORITY || rule.priority === SYSTEM_UNBREAK_OVERRIDE_PRIORITY,
      `rule ${rule.id}: priority ${rule.priority} is outside the documented band`,
    );
    if (rule.priority !== SYSTEM_UNBREAK_OVERRIDE_PRIORITY) continue;
    // The override slot exists for exactly one shape: a block that has to beat
    // a co-matching allow in this same file (youtubei/v1/ad_break inside the
    // youtubei/v1/* allow). Anything else there is an unexplained magic number.
    const covered = baseAllows.some((allow) =>
      rule.condition.urlFilter.startsWith((allow.condition.urlFilter || '').replace(/\*+$/, '')));
    assert.ok(
      covered,
      `rule ${rule.id} (${rule.condition.urlFilter}) sits at ${SYSTEM_UNBREAK_OVERRIDE_PRIORITY} but overrides no allow`,
    );
  }
});

// ---------------------------------------------------------------------------
// Any job that runs the JS suite must build the WASM artifact first.
// src/shared/wasm/ is gitignored and service-worker.js imports its glue
// statically, so without it the whole sw-harness suite dies at pretest. This
// was fixed in test.yml and missed in build.yml's verify job, which failed the
// same way on the next release run — artifacts do not carry between jobs, so
// every such job needs its own build step, in the right order.
test('every workflow job that runs the tests builds the WASM artifact first', () => {
  const workflowDir = path.join(ROOT, '.github', 'workflows');
  let jobsChecked = 0;

  for (const file of fs.readdirSync(workflowDir)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const text = fs.readFileSync(path.join(workflowDir, file), 'utf8');

    // Split on two-space-indented job keys; enough structure for this check
    // without taking on a YAML parser.
    for (const job of text.split(/\n {2}(?=[A-Za-z0-9_-]+:\n)/)) {
      const name = (job.match(/^\s*([A-Za-z0-9_-]+):/) || [])[1] ?? '?';
      const testIdx = job.search(/run:\s*npm (?:test|run check)\b/);
      if (testIdx === -1) continue;

      jobsChecked++;
      const wasmIdx = job.search(/run:\s*npm run build:wasm\b/);
      assert.notEqual(wasmIdx, -1,
        `${file} job "${name}" runs the tests without building the WASM artifact`);
      assert.ok(wasmIdx < testIdx,
        `${file} job "${name}" builds the WASM artifact after running the tests`);
    }
  }

  assert.ok(jobsChecked >= 2, `expected to find the test jobs, checked ${jobsChecked}`);
});

// The workflow header states that only the publishing job gets a write token.
// That is a real constraint, not a comment: `build` runs on every push to main
// now, so if it still carried `contents: write`, every merge would run a
// release-capable token through the whole packaging pipeline.
test('only a tag-gated job may hold a write token', () => {
  const workflowDir = path.join(ROOT, '.github', 'workflows');

  for (const file of fs.readdirSync(workflowDir)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const text = fs.readFileSync(path.join(workflowDir, file), 'utf8');

    for (const job of text.split(/\n {2}(?=[A-Za-z0-9_-]+:\n)/)) {
      const name = (job.match(/^\s*([A-Za-z0-9_-]+):/) || [])[1] ?? '?';
      const header = job.split('steps:')[0] ?? '';
      if (!/permissions:\s*\n\s*contents:\s*write/.test(header)) continue;

      assert.match(header, /if:\s*startsWith\(github\.ref, 'refs\/tags\/v'\)/,
        `${file} job "${name}" holds contents: write without being gated to a tag`);
    }
  }
});

// package.json declares the supported runtime; the workflows decide what is
// actually exercised. When those disagree, the version users are told to run
// is not the version anything was tested on — and `verify` really did test on
// one major while `build` packaged the release on another.
test('every workflow runs the Node major that package.json declares', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const declared = /(\d+)/.exec(pkg.engines?.node ?? '')?.[1];
  assert.ok(declared, 'package.json must declare engines.node');

  const workflowDir = path.join(ROOT, '.github', 'workflows');
  let seen = 0;

  for (const file of fs.readdirSync(workflowDir)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const text = fs.readFileSync(path.join(workflowDir, file), 'utf8');
    for (const [, version] of text.matchAll(/node-version:\s*'?(\d+)/g)) {
      seen++;
      assert.equal(version, declared,
        `${file} pins node-version ${version} while package.json declares >=${declared}`);
    }
  }

  assert.ok(seen >= 2, `expected to find the setup-node steps, saw ${seen}`);
});

// Release workflow: tag names are data, not shell (§5.28)
// ---------------------------------------------------------------------------

test('no workflow interpolates attacker-controllable context into a run: block', () => {
  // `git check-ref-format 'refs/tags/v4.3.0$(id)'` exits 0, so a tag name can
  // carry `$(…)` or `${IFS}` and would execute inside the contents:write job.
  // The fix is an `env:` entry plus a quoted "$TAG".
  const injectable = /\$\{\{\s*(github\.(ref_name|ref|head_ref|event\b)|inputs\.)/;
  const workflowDir = path.join(ROOT, '.github', 'workflows');
  for (const file of fs.readdirSync(workflowDir)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const lines = fs.readFileSync(path.join(workflowDir, file), 'utf8').split('\n');
    let runIndent = null;
    for (const line of lines) {
      if (runIndent !== null) {
        const indent = line.search(/\S/);
        if (line.trim() !== '' && indent <= runIndent) runIndent = null;
      }
      const runMatch = line.match(/^(\s*)(?:-\s+)?run:\s*(.*)$/);
      if (runMatch) {
        assert.doesNotMatch(runMatch[2], injectable, `${file}: run: interpolates a tag/ref — pass it via env:`);
        runIndent = runMatch[1].length;
        continue;
      }
      if (runIndent === null) continue;
      assert.doesNotMatch(
        line,
        injectable,
        `${file}: run: block interpolates a tag/ref — pass it via env: and quote "$TAG"`,
      );
    }
  }
});

test('the release build compiles rules offline from committed snapshots', () => {
  // Every tag build used to recompile from eight live upstreams, so the
  // release window was however long it took the first list to rotate.
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build.yml'), 'utf8');
  assert.match(workflow, /npm run build:rules/);
  assert.doesNotMatch(
    workflow,
    /^\s*run:.*refresh:lists/m,
    'fetching upstream during a release re-introduces the rotation race',
  );
});

// ---------------------------------------------------------------------------
// WASM web-accessible resource carries a per-session URL (§4.13)
// ---------------------------------------------------------------------------

test('W3: the WASM blob is not web-accessible, and no page-side bundle asks for it', () => {
  // The YouTube shield used to fetch the core from inside the page, which
  // needed the binary exposed to <all_urls> and its URL written into the
  // page's DOM. The shield carries no WASM now, so neither exists: only the
  // service worker (same origin) loads the binary.
  const manifest = readJson('manifest.json');
  const entries = manifest.web_accessible_resources || [];
  const wasmEntries = entries.filter((e) =>
    (e.resources || []).some((r) => r.endsWith('.wasm')));
  assert.deepEqual(wasmEntries, [], 'no .wasm may be web-accessible');

  for (const file of ['src/content/youtube-shield.js', 'src/content/content-main.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(source, /^import\b[^;]*\bwasm\b/m, `${file} must not import the WASM glue or loader`);
    assert.doesNotMatch(source, /data-nullify-wasm|nullify_core_bg/, `${file} must not hand a WASM URL to the page`);
  }
});

// ---------------------------------------------------------------------------
// No webpack bundle is web-accessible
// ---------------------------------------------------------------------------

/**
 * A `web_accessible_resources[].resources` entry as a RegExp: a path relative
 * to the extension root (a leading `/` is allowed) in which `*` matches any
 * run of characters, `/` included.
 */
function webAccessiblePatternToRegExp(pattern) {
  const source = String(pattern).replace(/^\/+/, '')
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`);
}

test('no bundle under dist/ is web-accessible', async () => {
  // A web-accessible file answers `fetch('chrome-extension://<id>/<path>')`
  // from any page the entry matches: a yes/no probe for the extension, and for
  // `scriptlets-world.js` a copy of every trap it can set. The entry that
  // exposed that bundle to <all_urls> dated from when it was loaded with a
  // <script src> tag; `chrome.scripting.executeScript({files})` reads the
  // package directly and needs no such grant.
  const bundles = new Set();
  for (const [, config] of await webpackConfigs()) {
    for (const name of Object.keys(config.entry)) bundles.add(`dist/${name}.js`);
  }
  const distDir = path.join(ROOT, 'dist');
  if (fs.existsSync(distDir)) {
    for (const file of fs.readdirSync(distDir)) bundles.add(`dist/${file}`);
  }
  assert.ok(bundles.has('dist/scriptlets-world.js'),
    'precondition: the MAIN-world bundle is still a webpack entry under that name');

  const manifest = readJson('manifest.json');
  for (const entry of manifest.web_accessible_resources || []) {
    for (const pattern of entry.resources || []) {
      const re = webAccessiblePatternToRegExp(pattern);
      const exposed = [...bundles].filter((file) => re.test(file));
      assert.deepEqual(exposed, [],
        `web_accessible_resources "${pattern}" exposes ${exposed.join(', ')} to ${entry.matches}`);
    }
  }
});

test('the MAIN-world bundle is injected from the package, never fetched by URL', () => {
  // The other half of the claim above: dropping the web-accessible entry is
  // only safe while nothing asks for the bundle by its chrome-extension:// URL.
  const sw = fs.readFileSync(path.join(ROOT, 'src/background/service-worker.js'), 'utf8');
  assert.match(sw, /files:\s*\[runtimeAssetPath\('scriptlets-world\.js'\)\]/,
    'the service worker must inject the bundle with executeScript({files})');

  const sources = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'wasm') walk(full);
      } else if (/\.(js|html)$/.test(entry.name) && !entry.name.endsWith('.test.mjs')) {
        sources.push(full);
      }
    }
  };
  walk(path.join(ROOT, 'src'));
  assert.ok(sources.length > 20, 'the walk found the source tree');
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    assert.doesNotMatch(text, /getURL\([^)]*scriptlets-world/,
      `${rel} resolves the bundle to a URL, which needs it web-accessible again`);
    assert.doesNotMatch(text, /<script[^>]*scriptlets-world|\.src\s*=[^;\n]*scriptlets-world/,
      `${rel} loads the bundle with a script element, which needs it web-accessible again`);
  }
});

// ---------------------------------------------------------------------------
// The redirect resources are web-accessible — those files, and nothing else
// ---------------------------------------------------------------------------

test('redirect resources are exposed file by file, behind a per-session URL', async () => {
  // A DNR `redirect.extensionPath` only works for a web-accessible file, so
  // this folder has to be exposed; how is what matters. `use_dynamic_url`
  // makes the URL a per-session id, so a page cannot probe the extension by
  // its own id. Files are listed one by one — a `folder/*` grant would also
  // expose whatever else is put there, starting with its README.
  const { redirectResourceFiles, REDIRECT_RESOURCE_DIR } = await import('../src/shared/redirect-resources.js');
  const manifest = readJson('manifest.json');
  const entries = manifest.web_accessible_resources || [];
  assert.equal(entries.length, 1, 'one web-accessible entry: the redirect resources');
  const [entry] = entries;
  assert.equal(entry.use_dynamic_url, true, 'without use_dynamic_url the files answer at the extension\'s own id');
  assert.deepEqual(entry.matches, ['<all_urls>'], 'a redirect can stand in on any site');
  assert.ok(entry.resources.length >= 20, `resources listed: ${entry.resources.length}`);

  const known = new Set(redirectResourceFiles());
  for (const resource of entry.resources) {
    assert.doesNotMatch(resource, /[*?]/, `${resource}: name the file, not a pattern`);
    assert.ok(resource.startsWith(`${REDIRECT_RESOURCE_DIR}/`), `${resource} is outside ${REDIRECT_RESOURCE_DIR}/`);
    const file = resource.slice(REDIRECT_RESOURCE_DIR.length + 1);
    assert.ok(known.has(file), `${resource} is not in src/shared/redirect-resources.js`);
    assert.ok(fs.statSync(path.join(ROOT, resource)).isFile(), `${resource} does not exist`);
  }
  assert.equal(new Set(entry.resources).size, entry.resources.length, 'no file listed twice');
  assert.deepEqual([...entry.resources].sort(), entry.resources, 'kept sorted, so a diff shows what changed');
  assert.ok(!entry.resources.some((r) => /readme/i.test(r)), 'the folder\'s README is not a resource');
});

test('the release ZIP carries the redirect resources', () => {
  // The rulesets point at these files by path. A ZIP without the folder
  // installs cleanly and then fails every redirect — the request errors, which
  // is exactly what a blocked request does and what the stand-in is there to
  // avoid.
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build.yml'), 'utf8');
  const zip = /zip -r "release\/nullify-\$TAG\.zip"([\s\S]*?)-x /.exec(workflow);
  assert.ok(zip, 'build.yml must package the release with zip -r … -x …');
  const packaged = zip[1].split(/[\s\\]+/).filter(Boolean);
  assert.ok(packaged.includes('web_accessible_resources/'), `the ZIP lists ${packaged.join(' ')}`);
  for (const still of ['manifest.json', 'rules/', 'dist/']) {
    assert.ok(packaged.includes(still), `${still} must still be packaged`);
  }
});

test('all three engines agree on the runtime allowlist band', async () => {
  // Three files have to agree for §4.5 to stay fixed: both allowlist rule
  // builders pick the priority they write on `allowAllRequests`, and the build
  // refuses to ship any static rule at or above it. Nothing else compares
  // them — the last time a band was documented in one file and implemented in
  // another, four system-unbreak blocks quietly outranked the user allowlist
  // and `datadome.co` stayed blocked on sites the user had explicitly trusted.
  const { RUNTIME_ALLOWLIST_PRIORITY } = await import('../scripts/build-rules.mjs');

  const seams = [
    ['src/background/service-worker.js', /const DNR_ALLOWLIST_PRIORITY\s*=\s*([\d_]+)/],
    ['wasm-core/src/lib.rs', /const DNR_ALLOWLIST_PRIORITY:\s*u32\s*=\s*([\d_]+)/],
  ];
  for (const [file, pattern] of seams) {
    const match = fs.readFileSync(path.join(ROOT, file), 'utf8').match(pattern);
    assert.ok(match, `${file} must define DNR_ALLOWLIST_PRIORITY`);
    assert.equal(
      Number(match[1].replace(/_/g, '')),
      RUNTIME_ALLOWLIST_PRIORITY,
      `${file} and scripts/build-rules.mjs RUNTIME_ALLOWLIST_PRIORITY must be the same number`,
    );
  }
});

// ---------------------------------------------------------------------------
// CI clippy must deny warnings (§5.15)
// ---------------------------------------------------------------------------

test('5.15: CI clippy runs with -D warnings', () => {
  // The docs claim "clippy -D warnings clean", and it is — but a bare
  // `cargo clippy` exits 0 on warnings, so CI would not notice the day it
  // stopped being true. Any clippy invocation in any workflow must deny them.
  const workflowDir = path.join(ROOT, '.github', 'workflows');
  let seen = 0;
  for (const file of fs.readdirSync(workflowDir)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const lines = fs.readFileSync(path.join(workflowDir, file), 'utf8').split('\n');
    for (const line of lines) {
      const m = line.match(/^\s*(?:-\s+)?run:\s*(cargo clippy\b.*)$/);
      if (!m) continue;
      seen++;
      assert.match(m[1], /--all-targets/, `${file}: clippy must cover tests too: ${m[1]}`);
      assert.match(m[1], /\s--\s+-D\s+warnings\b/, `${file}: clippy must run with -D warnings: ${m[1]}`);
    }
  }
  assert.ok(seen >= 1, `expected at least one clippy step in the workflows, saw ${seen}`);
});

// ---------------------------------------------------------------------------
// WASM artifact freshness (§5.16)
// ---------------------------------------------------------------------------
//
// check-test-prereqs used to check that the artifact *exists*, not that it is
// *current*. A stale src/shared/wasm/ then passes pretest and produces parity
// failures that look like product bugs. The check records the source hash the
// artifact was built from; a hash-file mismatch means the source changed,
// while a rebase — which rewrites .rs mtimes without changing content — must
// not demand a multi-minute rebuild.

async function freshnessFixture() {
  const { checkWasmFreshness } = await import('../scripts/check-test-prereqs.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-wasm-fresh-'));
  const src = path.join(dir, 'lib.rs');
  const lock = path.join(dir, 'Cargo.lock');
  const artifact = path.join(dir, 'nullify_core_bg.wasm');
  const hashFile = path.join(dir, '.source-hash');
  fs.writeFileSync(src, 'fn a() {}\n');
  fs.writeFileSync(lock, '[[package]]\nname = "a"\n');
  fs.writeFileSync(artifact, 'wasm-bytes');
  const touch = (file, secondsAgo) => {
    const t = new Date(Date.now() - secondsAgo * 1000);
    fs.utimesSync(file, t, t);
  };
  const run = (env = {}) => checkWasmFreshness({
    sourceFiles: [src, lock], artifact, hashFile, env,
  });
  return { dir, src, lock, artifact, hashFile, touch, run, checkWasmFreshness };
}

test('5.16: a changed source hash is reported stale', async () => {
  const f = await freshnessFixture();
  try {
    // First green run: no hash file yet, artifact newer than the sources →
    // fresh by mtime, and the content hash gets recorded for later runs.
    f.touch(f.src, 60); f.touch(f.lock, 60); f.touch(f.artifact, 30);
    const first = f.run();
    assert.equal(first.fresh, true, first.reason);
    assert.ok(fs.existsSync(f.hashFile), 'the first fresh run must write .source-hash');
    const recorded = fs.readFileSync(f.hashFile, 'utf8').trim();
    assert.match(recorded, /^[0-9a-f]{64}$/);

    // Edit the source after the build → stale, and the hash file is untouched
    // (it still describes what the artifact was built from).
    fs.writeFileSync(f.src, 'fn a() {}\nfn b() {}\n');
    const stale = f.run();
    assert.equal(stale.fresh, false);
    assert.match(stale.message, /STALE \(wasm-core source changed since it was built\)/);
    assert.match(stale.message, /npm run build:wasm/);
    assert.match(stale.message, /rebase/, 'the message must explain the rewritten-mtimes case');
    assert.match(stale.message, /NULLIFY_ALLOW_STALE_WASM=1/);
    assert.equal(fs.readFileSync(f.hashFile, 'utf8').trim(), recorded);

    // The override reports the same state but is not an excuse to record the
    // new hash — that would launder a stale artifact into a fresh one.
    const overridden = f.run({ NULLIFY_ALLOW_STALE_WASM: '1' });
    assert.equal(overridden.fresh, false);
    assert.equal(overridden.allowed, true);
    assert.equal(fs.readFileSync(f.hashFile, 'utf8').trim(), recorded);

    // Rebuilding (artifact now newer than the edited source) makes it fresh
    // again and refreshes the recorded hash. `npm run build:wasm` does not
    // write the hash itself, so this path is how the file ever catches up.
    fs.writeFileSync(f.artifact, 'wasm-bytes-v2');
    const rebuilt = f.run();
    assert.equal(rebuilt.fresh, true, rebuilt.reason);
    const updated = fs.readFileSync(f.hashFile, 'utf8').trim();
    assert.notEqual(updated, recorded);
    assert.equal(updated, f.checkWasmFreshness.hashSources([f.src, f.lock]));
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('5.16: an mtime-only skew with an unchanged hash is not', async () => {
  const f = await freshnessFixture();
  try {
    f.touch(f.src, 60); f.touch(f.lock, 60); f.touch(f.artifact, 30);
    assert.equal(f.run().fresh, true);
    const recorded = fs.readFileSync(f.hashFile, 'utf8').trim();

    // `git checkout` / rebase: every .rs file gets a new mtime, content is
    // byte-identical. An mtime-only check would say stale here.
    f.touch(f.src, 0); f.touch(f.lock, 0);
    const after = f.run();
    assert.equal(after.fresh, true, after.reason);
    assert.equal(fs.readFileSync(f.hashFile, 'utf8').trim(), recorded);

    // Control: without the hash file, the same skew *is* stale — that is the
    // fallback the hash file exists to avoid, and its message says so.
    fs.rmSync(f.hashFile);
    const fallback = f.run();
    assert.equal(fallback.fresh, false);
    assert.match(fallback.message, /STALE/);
    assert.match(fallback.message, /rebase/);
    assert.ok(!fs.existsSync(f.hashFile), 'a stale run must not write the hash file');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('5.16: the release build validates the compiled rulesets after compiling them', () => {
  // rules/*.json are gitignored build products; the release job is the only
  // place they exist, so it is the only place the schema test can run.
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build.yml'), 'utf8');
  const compileIdx = workflow.search(/run:\s*npm run build:rules\b/);
  const validateIdx = workflow.search(/run:\s*node --test tests\/compiled-rulesets\.test\.mjs\b/);
  assert.notEqual(compileIdx, -1, 'build.yml must compile the rules');
  assert.notEqual(validateIdx, -1, 'build.yml must run tests/compiled-rulesets.test.mjs');
  assert.ok(validateIdx > compileIdx, 'the compiled-ruleset test must run after build:rules');
});

test('the release build checks the scriptlet tables against the worker on the shipped index', () => {
  // The parity test over the real index is the main guard of the scriptlet
  // tables, and it needs rules/, which only this job has: in test.yml it is
  // skipped. It must run after the rules are compiled and before the ZIP.
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build.yml'), 'utf8');
  const compileIdx = workflow.search(/run:\s*npm run build:rules\b/);
  const parityIdx = workflow.search(/run:\s*node --test tests\/sw-harness\/sw-scriptlet-table-parity\.test\.mjs\b/);
  const zipIdx = workflow.search(/name:\s*Package extension ZIP/);
  assert.notEqual(parityIdx, -1, 'build.yml must run tests/sw-harness/sw-scriptlet-table-parity.test.mjs');
  assert.ok(parityIdx > compileIdx, 'after build:rules: the test reads rules/filter-sources.json');
  assert.ok(zipIdx > parityIdx, 'and before anything is packaged');
  assert.ok(fs.existsSync(path.join(ROOT, 'tests', 'sw-harness', 'sw-scriptlet-table-parity.test.mjs')));
});

// ---------------------------------------------------------------------------
// §5.17 — docs drift. Every number the README states about the code is
// measured here from the code that backs it, so the next drift fails the
// suite instead of surviving another release in prose.
// ---------------------------------------------------------------------------

test('5.17: the README scriptlet counts match the registry', async () => {
  // The registry is the source of truth for both numbers: `REGISTRY.size`
  // counts every dispatchable name (uBO aliases included) and the distinct
  // values count the implementations behind them — several names share one
  // (`no-fetch-if` is `prevent-fetch`, `trusted-rpnt` is `replace-node-text`).
  globalThis.window = globalThis;
  const { REGISTRY } = await import('../src/scriptlets/index.js');
  const names = REGISTRY.size;
  const implementations = new Set(REGISTRY.values()).size;

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const claim = readme.match(
    /(\d+)\s+registry names \(uBO aliases included\) over (\d+)\s+implementations/);
  assert.ok(claim, 'README must state the scriptlet registry counts');
  assert.equal(Number(claim[1]), names, 'README registry-name count');
  assert.equal(Number(claim[2]), implementations, 'README implementation count');
  assert.ok(
    !/30\+ scriptlets|30\+ uBO-compatible scriptlets|✅ 30\+/.test(readme),
    'README still carries the stale "30+ scriptlets" claim');
});

test('5.17: the README ruleset counts match the manifest and the SW defaults', () => {
  const manifest = readJson('manifest.json');
  const resources = manifest.declarative_net_request?.rule_resources || [];
  const declared = resources.length;
  const manifestEnabled = resources.filter((r) => r.enabled === true).length;

  // The runtime default is not the manifest's: `getDefaultEnabledRulesets`
  // turns lists on by LIST id, and `RULESET_GROUPS` expands a sharded list
  // into its shard ruleset ids.
  const swSource = fs.readFileSync(
    path.join(ROOT, 'src/background/service-worker.js'), 'utf8');
  const defaultsBlock = swSource.match(
    /function getDefaultEnabledRulesets\(\) \{\s*return \{([\s\S]*?)\};/);
  assert.ok(defaultsBlock, 'getDefaultEnabledRulesets not found in service-worker.js');
  const defaultOnListIds = [...defaultsBlock[1].matchAll(/'?([\w-]+)'?\s*:\s*true/g)]
    .map((m) => m[1]);
  assert.ok(defaultOnListIds.length > 0, 'getDefaultEnabledRulesets has no enabled lists');

  const groupsBlock = swSource.match(/const RULESET_GROUPS = \{([\s\S]*?)\};/);
  assert.ok(groupsBlock, 'RULESET_GROUPS not found in service-worker.js');
  const groups = new Map(
    [...groupsBlock[1].matchAll(/'([\w-]+)':\s*\[([^\]]*)\]/g)].map((m) => [
      m[1],
      [...m[2].matchAll(/'([\w-]+)'/g)].map((s) => s[1]),
    ]));
  const runtimeEnabled = new Set(
    defaultOnListIds.flatMap((listId) => groups.get(listId) || [listId]));

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const claim = readme.match(
    /(\d+) declared \/ (\d+) enabled in the manifest \/ (\d+) requested at runtime/);
  assert.ok(claim, 'README must state the declared/enabled ruleset counts');
  assert.equal(Number(claim[1]), declared, 'README declared-ruleset count');
  assert.equal(Number(claim[2]), manifestEnabled, 'README manifest-enabled count');
  assert.equal(Number(claim[3]), runtimeEnabled.size, 'README runtime-enabled count');
});

test('5.17: the release checklist points at the current review and the persona floor', () => {
  const checklist = fs.readFileSync(
    path.join(ROOT, 'docs/RELEASE_CHECKLIST.md'), 'utf8');

  // docs/REVIEW.md is two review cycles behind; its P0s are closed and its
  // numbering no longer matches anything a releaser can act on.
  assert.ok(
    !/docs\/REVIEW\.md/.test(checklist),
    'the checklist still sends releasers to the superseded docs/REVIEW.md');
  assert.match(checklist, /docs\/REVIEW-2026-09\.md/);
  assert.match(checklist, /docs\/REMEDIATION-2026-09\.md/);

  // The persona floor is a per-release manual bump; name the symbol that
  // actually holds it so the line cannot rot into a stale path.
  assert.match(checklist, /CHROME_MAJOR_FALLBACK/);
  assert.match(checklist, /src\/shared\/personas\.js/);
  const personas = fs.readFileSync(path.join(ROOT, 'src/shared/personas.js'), 'utf8');
  assert.match(
    personas, /export const CHROME_MAJOR_FALLBACK\b/,
    'the checklist names a constant personas.js does not export');

  // The PSL snapshot is the one vendored input with no SRI lock behind it.
  assert.match(checklist, /scripts\/psl-source\/public_suffix_list\.dat/);
});

test('5.17: the release checklist smoke-tests the lists that block navigations', () => {
  // A list blocks navigations when its rules carry `main_frame`. Two things in
  // the build put it there: `SECURITY_LIST_IDS`, which gives the full type set
  // to rules that name no type, and `$all`, which does the same on any list.
  const buildSource = fs.readFileSync(path.join(ROOT, 'scripts/build-rules.mjs'), 'utf8');
  const securityBlock = /const SECURITY_LIST_IDS = new Set\(\[([^\]]*)\]\)/.exec(buildSource);
  assert.ok(securityBlock, 'SECURITY_LIST_IDS not found in build-rules.mjs');
  const required = new Set([...securityBlock[1].matchAll(/'([\w-]+)'/g)].map((m) => m[1]));

  // `$all` rules per snapshot, measured: anti-adblock 1,385 and malware 7,748,
  // then a 14x gap down to ubo-filters at 94. A list in the thousands is one a
  // user can walk into by typing a URL; the threshold sits inside that gap so a
  // list that starts carrying `$all` in bulk after a refresh fails here.
  const NAVIGATION_BLOCK_THRESHOLD = 1000;
  const listsDir = path.join(ROOT, 'scripts/filter-lists');
  for (const file of fs.readdirSync(listsDir).filter((f) => f.endsWith('.txt'))) {
    let count = 0;
    for (const raw of fs.readFileSync(path.join(listsDir, file), 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('!') || line.startsWith('[') || line.startsWith('@@')) continue;
      if (/#[@?$%^]?#/.test(line)) continue;      // cosmetic/scriptlet, no DNR type
      const optionsAt = line.lastIndexOf('$');
      if (optionsAt < 0) continue;
      if (line.slice(optionsAt + 1).split(',').some((o) => o.trim() === 'all')) count += 1;
    }
    if (count >= NAVIGATION_BLOCK_THRESHOLD) required.add(path.basename(file, '.txt'));
  }
  assert.ok(required.size > 0, 'no navigation-blocking list was identified — the scan found nothing');

  const checklist = fs.readFileSync(path.join(ROOT, 'docs/RELEASE_CHECKLIST.md'), 'utf8');
  const sections = checklist.split(/^## /m);
  const navigationSection = sections.find((s) => /navigation/i.test(s.split('\n')[0]));
  assert.ok(
    navigationSection,
    'no "## …navigation…" section: blocking the navigation to a listed host is the one filter-list '
    + 'behaviour that changes what typing a URL does, and nothing automated exercises it in a real Chrome');

  for (const id of required) {
    assert.ok(
      navigationSection.includes(id),
      `${id} compiles rules that block main_frame but the checklist's navigation step never names it`);
  }

  // The step cites the README for the measured host counts rather than
  // carrying its own copy; a cross-doc reference that rots is the §5.17 bug
  // again, one document further out.
  const cited = /README, "([^"]+)"/.exec(navigationSection);
  assert.ok(cited, 'the navigation step must cite where the measured counts live');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(
    new RegExp(`^#+ ${cited[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm').test(readme),
    `the checklist cites a README heading "${cited[1]}" that README.md does not have`);
});

test('9.14: every CopyWebpackPlugin target is relative to output.path', async () => {
  // An absolute `to:` is rewritten relative to output.path by
  // copy-webpack-plugin, so `webpack --output-path <elsewhere>` still emitted
  // into the repo's own dist/ — overwriting the WASM file a loaded unpacked
  // extension is running, while dist/service-worker.js kept the old glue. It
  // was invisible for as long as the two copies happened to be byte-identical.
  const [[, config]] = await webpackConfigs();
  const copyPlugins = (config.plugins || []).filter(
    (p) => p?.constructor?.name === 'CopyPlugin' || p?.constructor?.name === 'CopyWebpackPlugin');
  assert.ok(copyPlugins.length > 0, 'precondition: the config still copies files');

  const patterns = copyPlugins.flatMap((p) => p.patterns || p.options?.patterns || []);
  assert.ok(patterns.length > 0, 'precondition: the copy plugin still declares patterns');

  for (const pattern of patterns) {
    assert.equal(typeof pattern.to, 'string', 'a copy target must be a plain path');
    assert.equal(
      path.isAbsolute(pattern.to), false,
      `copy target "${pattern.to}" is absolute — it will be resolved against output.path anyway, `
      + 'so an out-of-tree build writes the repo dist/ instead');
    assert.ok(
      !pattern.to.split(path.sep).includes('..'),
      `copy target "${pattern.to}" escapes output.path`);
  }
});

// ---------------------------------------------------------------------------
// The document-start scriptlet bundle (flag `docStartScriptlets`)
// ---------------------------------------------------------------------------
// dist/scriptlets-main.js is evaluated in every top-level document of every
// filtered site, in the page's own world. What it is built from is checked here from source,
// so it holds without a build: its entry, that the boot-key boot is not part
// of it, and that nothing a minifier keeps (string and template literals,
// regex sources, property names) names the blocker.

/** Every module `entry` pulls in, as `{ file, ast }`, following static imports. */
async function importGraph(entry) {
  const espree = await import('espree');
  const seen = new Map();
  const queue = [path.join(ROOT, entry)];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    const ast = espree.parse(fs.readFileSync(file, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
    seen.set(file, ast);
    for (const node of ast.body) {
      const source = node.source?.value;
      if (typeof source !== 'string') continue;
      assert.ok(source.startsWith('.'), `${path.relative(ROOT, file)} imports "${source}": only relative imports are followed here`);
      queue.push(path.resolve(path.dirname(file), source));
    }
  }
  return [...seen].map(([file, ast]) => ({ file: path.relative(ROOT, file), ast }));
}

/** The text of `ast` that survives minification, as `[kind, text]` pairs. */
function survivingText(ast) {
  const out = [];
  const visit = (node, parent, key) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'Literal') {
      if (typeof node.value === 'string') out.push(['string', node.value]);
      else if (node.regex) out.push(['regex', node.regex.pattern]);
    } else if (node.type === 'TemplateElement') {
      out.push(['template', node.value.raw]);
    } else if (node.type === 'Identifier' && parent) {
      const isPropertyName =
        (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) ||
        (['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent.type) && key === 'key' && !parent.computed);
      if (isPropertyName) out.push(['property', node.name]);
    }
    for (const [childKey, child] of Object.entries(node)) {
      if (childKey === 'type' || childKey === 'loc' || childKey === 'range') continue;
      if (Array.isArray(child)) child.forEach((item) => visit(item, node, childKey));
      else if (child && typeof child === 'object') visit(child, node, childKey);
    }
  };
  visit(ast, null, null);
  return out;
}

test('the document-start boot is its own webpack entry, beside the boot-key one', async () => {
  for (const [mode, config] of await webpackConfigs()) {
    assert.equal(config.entry['scriptlets-main'], './src/scriptlets/main-boot.js', mode);
    assert.equal(config.entry['scriptlets-world'], './src/scriptlets/index.js',
      `${mode}: the boot-key bundle keeps its entry while the flag is off`);
  }
});

test('the document-start bundle starts with a gate that imports the question and nothing else', async () => {
  for (const [mode, config] of await webpackConfigs()) {
    assert.equal(config.entry['scriptlets-gate'], './src/scriptlets/main-gate.js', mode);
    const joins = config.plugins.filter((plugin) => plugin.constructor.name === 'GateFirstPlugin');
    assert.equal(joins.length, 1, `${mode}: the gate is put in front of the boot by the build`);
    assert.deepEqual({ ...joins[0] }, { gate: 'scriptlets-gate.js', boot: 'scriptlets-main.js', flag: 'leftToWorkerHere' }, mode);
  }
  // What a module imports is evaluated before its own first line, so the gate
  // may import nothing that does anything.
  const files = (await importGraph('src/scriptlets/main-gate.js')).map(({ file }) => file).sort();
  assert.deepEqual(files, ['src/scriptlets/main-gate.js', 'src/shared/left-to-worker.js']);
});

test('the document-start bundle is built without the boot-key boot', async () => {
  const graph = await importGraph('src/scriptlets/main-boot.js');
  const files = graph.map(({ file }) => file);
  assert.ok(files.includes('src/scriptlets/registry.js'), 'it dispatches through the shared registry');
  assert.ok(files.includes('src/scriptlets/boot-channel.js'));
  assert.ok(!files.includes('src/scriptlets/index.js'),
    'index.js is the boot-key boot: importing it would publish a dispatcher on the global');
  assert.ok(files.length > 40, `expected every scriptlet module in the graph, found ${files.length}`);
});

test('nothing the document-start bundle keeps names the blocker', async () => {
  const BRAND = /nullify|adblock|ublock|\bubo\b/i;
  // The one exception, held to these exact literals in this one file: the
  // markers prevent-bab.js looks for in a page's own script to recognise
  // BlockAdBlock. They name what is being defused, not the blocker, and the
  // function that holds them is never handed to a page.
  const DEFUSED = { 'src/scriptlets/prevent-bab.js': new Set(['blockadblock', 'AdBlock']) };
  const found = [];
  for (const { file, ast } of await importGraph('src/scriptlets/main-boot.js')) {
    for (const [kind, text] of survivingText(ast)) {
      if (DEFUSED[file]?.has(text)) continue;
      if (BRAND.test(text)) found.push(`${file}: ${kind} ${JSON.stringify(text.slice(0, 80))}`);
    }
  }
  assert.deepEqual(found, [],
    'this bundle runs in the page\'s world on every site; a literal that names the blocker is readable from any function it exposes');
});

test('the boot-key bundle is the only one that still names the boot key', async () => {
  // The other half: the legacy boot is unchanged, and it is where that name lives.
  const legacy = await importGraph('src/scriptlets/index.js');
  const names = legacy.flatMap(({ ast }) => survivingText(ast)).map(([, text]) => text);
  assert.ok(names.includes('__nullifyBootKey'), 'precondition: the boot-key boot still reads its key');
});

test('the relay is a bundle of its own, four small modules and no scriptlet', async () => {
  for (const [mode, config] of await webpackConfigs()) {
    assert.equal(config.entry['scriptlet-relay'], './src/content/scriptlet-relay.js', mode);
  }
  const files = (await importGraph('src/content/scriptlet-relay.js')).map(({ file }) => file).sort();
  assert.deepEqual(files, [
    'src/content/relay-channel.js',
    'src/content/scriptlet-relay.js',
    'src/shared/left-to-worker.js',
    'src/shared/scriptlet-channel.js',
  ], 'it is evaluated in every top-level document: nothing else belongs in it');
});

test('the worker registers the pair and the table runtime under the file names webpack emits', async () => {
  const [[, config]] = await webpackConfigs();
  const registration = fs.readFileSync(path.join(ROOT, 'src/background/scriptlet-registration.js'), 'utf8');
  for (const entry of ['scriptlets-main', 'scriptlet-relay', 'scriptlet-table']) {
    assert.ok(entry in config.entry, `webpack must emit ${entry}.js`);
    assert.ok(registration.includes(`'${entry}.js'`),
      `scriptlet-registration.js must register ${entry}.js by that name`);
  }
});

test('the worker and the content script know scriptlets by name only', async () => {
  // Importing the registry would put every scriptlet implementation into a
  // bundle that never runs one — the worker's, or the one every frame loads.
  for (const entry of ['src/background/service-worker.js', 'src/content/content-main.js']) {
    const files = (await importGraph(entry)).map(({ file }) => file);
    assert.deepEqual(files.filter((file) => file.startsWith('src/scriptlets/')), [], entry);
  }
  const worker = (await importGraph('src/background/service-worker.js')).map(({ file }) => file);
  assert.ok(worker.includes('src/shared/scriptlet-names.js'), 'the names-only mirror is what the worker reads');
});

test('the release checklist can switch docStartScriptlets on and off, and says what to look for', async () => {
  const checklist = fs.readFileSync(path.join(ROOT, 'docs', 'RELEASE_CHECKLIST.md'), 'utf8');
  const { StorageKeys } = await import('../src/shared/storage.js');
  const { SCRIPTLET_BOOT_SCRIPT_ID, SCRIPTLET_RELAY_SCRIPT_ID } =
    await import('../src/background/scriptlet-registration.js');

  // No UI writes the flag: the console lines are the only way in, so they
  // have to name the real storage key and the real flag.
  assert.ok(checklist.includes(`chrome.storage.local.get('${StorageKeys.FEATURE_FLAGS}')`));
  assert.match(checklist, /docStartScriptlets: true/);
  assert.match(checklist, /docStartScriptlets: false/,
    'switching off must store false: a removed key is "never set", and the registration would stay');
  assert.match(checklist, /chrome\.runtime\.reload\(\)/, 'the flag is read at worker start');
  for (const id of [SCRIPTLET_BOOT_SCRIPT_ID, SCRIPTLET_RELAY_SCRIPT_ID]) {
    assert.ok(checklist.includes(id), `the checklist must say what getRegisteredContentScripts() shows: ${id}`);
  }
});

test('the table runtime is a bundle of its own: the lookup, the channel, and no scriptlet', async () => {
  for (const [mode, config] of await webpackConfigs()) {
    assert.equal(config.entry['scriptlet-table'], './src/scriptlets/table-entry.js', mode);
  }
  const graph = await importGraph('src/scriptlets/table-entry.js');
  assert.deepEqual(graph.map(({ file }) => file).sort(), [
    'src/scriptlets/table-entry.js',
    'src/scriptlets/table-runtime.js',
    'src/shared/left-to-worker.js',
    'src/shared/scriptlet-channel.js',
  ], 'it is evaluated in every top-level document of a host that has a rule: nothing else belongs in it');

  const BRAND = /nullify|adblock|ublock|\bubo\b/i;
  const found = [];
  for (const { file, ast } of graph) {
    for (const [kind, text] of survivingText(ast)) {
      if (BRAND.test(text)) found.push(`${file}: ${kind} ${JSON.stringify(text.slice(0, 80))}`);
    }
  }
  assert.deepEqual(found, [], 'this bundle runs in the page\'s world; nothing it keeps may name the blocker');
});

test('the table compiler is part of the worker, and brings no scriptlet with it', async () => {
  const files = (await importGraph('src/background/scriptlet-tables.js')).map(({ file }) => file).sort();
  assert.deepEqual(files, [
    'src/background/scriptlet-tables.js',
    // Through scriptlet-channel.js, for the relay and the content script; the
    // worker calls nothing of it, and none of it survives in its bundle.
    'src/shared/left-to-worker.js',
    'src/shared/psl.js',
    'src/shared/scriptlet-channel.js',
    'src/shared/scriptlet-names.js',
  ]);
});

test('the release checklist runs docStartScriptlets with and without user scripts', async () => {
  const checklist = fs.readFileSync(path.join(ROOT, 'docs', 'RELEASE_CHECKLIST.md'), 'utf8');
  const { SCRIPTLET_TABLE_STAMP_ID } = await import('../src/background/scriptlet-registration.js');
  const { TABLE_HANDOFF } = await import('../src/shared/scriptlet-channel.js');
  assert.match(checklist, /Allow User Scripts/, 'the per-extension toggle, Chrome 138 and later');
  assert.match(checklist, /Developer\s+mode/, 'and what stands in for it before');
  assert.ok(checklist.includes(SCRIPTLET_TABLE_STAMP_ID), 'how to read what is registered');
  assert.ok(checklist.includes(TABLE_HANDOFF), 'the name new-globals would show if the cleanup failed');
  assert.match(checklist, /\*\*Not allowed\.\*\*[\s\S]*\*\*Allowed\.\*\*/, 'both halves, in that order');
});
