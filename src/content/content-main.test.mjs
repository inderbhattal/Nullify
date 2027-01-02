/**
 * Regression suite for the content-script entry point
 * (src/content/content-main.js), covering docs/REVIEW-2026-08.md:
 *
 *   §3.3  — the DOMContentLoaded re-run went straight at `_applyAllProcedural`,
 *           evaluating against a stale (empty) dirty-roots snapshot instead of
 *           swapping it first.
 *   §4.11 — the message bus resolves with `{error: …}` rather than rejecting,
 *           so a failed GET_INIT_DATA looked like a healthy "nothing to do"
 *           reply and the REPORT_CONTENT_ERROR reporter never fired.
 *   §4.13 — `data-nullify-wasm` published the extension ID into every YouTube
 *           page, allowlisted ones included, and was never removed.
 *   §4.24 — ACTIVATE_PICKER is broadcast to every frame.
 *   §5.19 — the engine was a local of `main()`, so `stopObserver()` had no
 *           production caller and the observer plus its 5-minute interval
 *           outlived the document.
 *   §5.20 — `PROC_TOKEN_REGEX` omitted `semantic`, so a string-form
 *           `div:semantic(x)` rule never constructed the engine.
 *
 * The module's top level has side effects (it registers a message listener and
 * kicks off `main()`), so each scenario evaluates the source in a fresh `vm`
 * context with its imports stubbed, rather than sharing one module instance.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

import { PROC_OP_REGEX } from '../shared/proc-ops.js';
import { normalizeHostname } from '../shared/hostname.js';
import { hostnameOf } from '../shared/hostname-core.js';
import { LEFT_MARK, RELAY_HOOK, leftToWorkerOnce } from '../shared/scriptlet-channel.js';

const SOURCE_URL = new URL('./content-main.js', import.meta.url);

let _body = null;
async function moduleBody() {
  if (_body === null) {
    const source = await readFile(SOURCE_URL, 'utf8');
    // Strip the ESM import statements; the bindings are injected as context
    // globals below so each scenario can substitute its own doubles.
    _body = source.replace(/^import\s.*?;$/gm, '');
    assert.ok(!/^import\s/m.test(_body), 'all imports stripped');
  }
  return _body;
}

/** Records every call the engine receives, so ordering can be asserted. */
class FakeEngine {
  static instances = [];
  constructor(options) {
    this.options = options;
    this.calls = [];
    this.rules = null;
    FakeEngine.instances.push(this);
  }
  init(...args) { this.rules = args[0]; this.initArgs = args; this.calls.push('init'); }
  _applyAllProcedural() { this.calls.push('_applyAllProcedural'); }
  _scheduleProceduralRun() { this.calls.push('_scheduleProceduralRun'); }
  stopObserver() { this.calls.push('stopObserver'); }
}

function makeEnv({
  hostname = 'www.youtube.com',
  initRes = {},
  sendMessage,
  readyState = 'complete',
  getURL = (path) => `chrome-extension://abcdefghijklmnop/${path}`,
} = {}) {
  FakeEngine.instances = [];

  const state = {
    sent: [],
    attrs: new Map(),
    styles: [],
    docListeners: new Map(),
    winListeners: new Map(),
    messageListeners: [],
    pickerCalls: [],
    timeouts: [],
  };

  const documentElement = {
    setAttribute: (name, value) => state.attrs.set(name, value),
    removeAttribute: (name) => state.attrs.delete(name),
    getAttribute: (name) => state.attrs.get(name) ?? null,
    // `state.styles` is kept in DOM order, and `getElementById` / `remove()`
    // below see it, so replace-by-id is observable (§5.10, 2026-09).
    prepend: (node) => state.styles.unshift(node),
    appendChild: (node) => state.styles.push(node),
  };

  const context = {
    console,
    Set,
    Promise,
    Error,
    String,
    setTimeout: (fn, ms) => { state.timeouts.push({ fn, ms }); return state.timeouts.length; },
    document: {
      documentElement,
      head: null,
      readyState,
      getElementById: (id) => state.styles.find((node) => node.id === id) ?? null,
      createElement: () => ({
        id: '',
        textContent: '',
        remove() {
          const i = state.styles.indexOf(this);
          if (i !== -1) state.styles.splice(i, 1);
        },
      }),
      addEventListener(type, fn) {
        if (!state.docListeners.has(type)) state.docListeners.set(type, []);
        state.docListeners.get(type).push(fn);
      },
    },
    location: { hostname },
    window: {
      addEventListener(type, fn) {
        if (!state.winListeners.has(type)) state.winListeners.set(type, []);
        state.winListeners.get(type).push(fn);
      },
    },
    chrome: {
      runtime: {
        getURL,
        sendMessage: sendMessage || ((msg) => {
          state.sent.push(msg);
          return msg.type === 'GET_INIT_DATA' ? Promise.resolve(initRes) : Promise.resolve({});
        }),
        onMessage: { addListener: (fn) => state.messageListeners.push(fn) },
      },
    },
    // Injected stand-ins for the stripped imports.
    CosmeticEngine: FakeEngine,
    activatePicker: (options) => state.pickerCalls.push(['activate', options]),
    deactivatePicker: () => state.pickerCalls.push(['deactivate']),
    // The real helper: which hostname this module reports is the point of Y2.
    hostnameOf,
    resolvePageRules: (res) => res?.rules ?? { generic: [], domainSpecific: [], exceptions: [] },
    // The real shared list: the point of §3.2 is that this module reads it.
    PROC_OP_REGEX,
    // The real name: the relay bundle and this one must agree on it.
    RELAY_HOOK,
    // The real question: the relay asks it too, and the two share the answer.
    leftToWorkerOnce,
  };
  context.globalThis = context;
  vm.createContext(context);
  return { context, state };
}

async function run(env) {
  vm.runInContext(await moduleBody(), env.context);
  // Let `main()`'s awaited sendMessage and the catch handler settle.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

/** Fire whatever the module registered for a document/window event. */
function fire(map, type, event) {
  for (const fn of map.get(type) || []) fn(event);
}

// ---------------------------------------------------------------------------
// §3.3 — the DOMContentLoaded re-run must swap the dirty snapshot first.
// ---------------------------------------------------------------------------

test('the DOMContentLoaded re-run goes through the scheduler (§3.3)', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    readyState: 'loading',
    initRes: { isAllowed: false, rules: { generic: ['div:has-text(Ad)'], domainSpecific: [], exceptions: [] } },
  });
  await run(env);

  const engine = FakeEngine.instances[0];
  assert.ok(engine, 'engine constructed');
  fire(env.state.docListeners, 'DOMContentLoaded', {});

  // Prior code called `_applyAllProcedural()` directly, so the re-run
  // evaluated against the snapshot from the *previous* run and cached those
  // verdicts for everything the parser had added since.
  assert.deepEqual(engine.calls, ['init', '_scheduleProceduralRun']);
});

// ---------------------------------------------------------------------------
// §4.11 — `{error: …}` resolves; it does not reject.
// ---------------------------------------------------------------------------

test('an {error} init response is reported, not treated as "no rules" (§4.11)', async () => {
  const env = makeEnv({ hostname: 'example.test', initRes: { error: 'getCosmeticBundleForPage failed' } });
  await run(env);

  // Prior code destructured `{isAllowed, cssText}` off the error envelope,
  // applied nothing, threw nothing, and reported a healthy extension.
  const report = env.state.sent.find((m) => m.type === 'REPORT_CONTENT_ERROR');
  assert.ok(report, 'REPORT_CONTENT_ERROR sent');
  assert.match(report.payload.message, /getCosmeticBundleForPage failed/);
  assert.equal(FakeEngine.instances.length, 0, 'no engine built on a failed init');
});

test('a healthy init response is not mistaken for an error (§4.11 didn\'t re-break)', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    initRes: { isAllowed: false, cssText: '.ad{display:none}', rules: { generic: ['div:has-text(Ad)'], domainSpecific: [] } },
  });
  await run(env);

  assert.equal(env.state.sent.some((m) => m.type === 'REPORT_CONTENT_ERROR'), false);
  assert.equal(FakeEngine.instances.length, 1);
});

// ---------------------------------------------------------------------------
// The error report itself can fail, in two ways.
// ---------------------------------------------------------------------------

/** Run `body` and return every promise rejection nothing handled meanwhile. */
async function unhandledRejectionsDuring(body) {
  const seen = [];
  const onUnhandled = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await body();
    // An unhandled rejection is announced after the microtask queue drains.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  return seen.map((reason) => reason?.message ?? String(reason));
}

test('a report the worker never receives is not left as an unhandled rejection', async () => {
  // `chrome.runtime.sendMessage` returns a promise. The `try` around the
  // report catches only a throw at the call; a worker that cannot be reached
  // rejects after that `try` has returned, and nothing was holding the promise.
  const unhandled = await unhandledRejectionsDuring(async () => {
    const env = makeEnv({
      hostname: 'example.test',
      sendMessage: (msg) => (msg.type === 'GET_INIT_DATA'
        ? Promise.resolve({ error: 'init failed' })
        : Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'))),
    });
    await run(env);
  });
  assert.deepEqual(unhandled, []);
});

test('a report that throws at the call is still swallowed (didn\'t re-break)', async () => {
  // An invalidated extension context throws synchronously.
  let reports = 0;
  const unhandled = await unhandledRejectionsDuring(async () => {
    const env = makeEnv({
      hostname: 'example.test',
      sendMessage: (msg) => {
        if (msg.type === 'GET_INIT_DATA') return Promise.resolve({ error: 'init failed' });
        reports += 1;
        throw new Error('Extension context invalidated.');
      },
    });
    await run(env);
  });
  assert.equal(reports, 1, 'the report was attempted');
  assert.deepEqual(unhandled, []);
});

// ---------------------------------------------------------------------------
// §4.13 — the WASM URL attribute publishes the extension ID.
// ---------------------------------------------------------------------------

test('the WASM URL is not published on an allowlisted YouTube page (§4.13)', async () => {
  const env = makeEnv({ hostname: 'www.youtube.com', initRes: { isAllowed: true } });
  await run(env);

  // Prior code ran at module top level, before `isAllowed` was known, so a tab
  // the user had explicitly allowlisted still announced the extension ID.
  assert.equal(env.state.attrs.has('data-nullify-wasm'), false);
});

test('W3: nothing is written to <html> on a filtered YouTube page', async () => {
  // The shield no longer loads WASM from the page (REVIEW-2026-12 W3/W4), so
  // the hand-off attribute — which published the extension ID to page script,
  // arrived only after this round-trip, and was never written at all when the
  // reply was an error — is gone rather than published-then-withdrawn.
  const env = makeEnv({ hostname: 'www.youtube.com', initRes: { isAllowed: false } });
  await run(env);

  assert.equal(env.state.attrs.size, 0, 'no attribute of any name is set on the root element');
  assert.equal(env.state.timeouts.length, 0, 'and nothing is scheduled to withdraw one');
});

test('Y2: the page hostname is reported with its `www.` label', async () => {
  // Lists key rules on the exact host (`www.youtube.com##+js(…)`) and the
  // worker's lookup walks up from the reported name, so stripping `www.` here
  // started the walk one level too high and skipped the key entirely.
  for (const [host, expected] of [
    ['www.youtube.com', 'www.youtube.com'],
    ['WWW.Example.COM', 'www.example.com'],
    ['example.com', 'example.com'],
  ]) {
    const env = makeEnv({ hostname: host, initRes: { isAllowed: false } });
    await run(env);
    const init = env.state.sent.find((m) => m.type === 'GET_INIT_DATA');
    assert.equal(init.payload.hostname, expected);
  }
});

test('the page hostname is named without the public-suffix table', async () => {
  // This script runs in every frame of every site and asks the table nothing:
  // it reports the host with its `www.` label. Taking `normalizeHostname` from
  // hostname.js for that put psl.js, 84 KB of source, into every frame.
  const source = await readFile(SOURCE_URL, 'utf8');
  const imported = [...source.matchAll(/^import\s.*?from\s+'([^']+)';$/gm)].map((m) => m[1]);
  assert.ok(imported.includes('../shared/hostname-core.js'), 'the table-free half');
  assert.ok(!imported.includes('../shared/hostname.js'), 'hostname.js imports the table');
  assert.ok(!imported.includes('../shared/psl.js'));
});

test('Y2 (didn\'t re-break): the reported hostname is what normalizeHostname gave with its www rule off', async () => {
  for (const host of ['www.youtube.com', 'WWW.Example.COM', 'example.com', 'www.co.uk', 'www.bbc.co.uk', '',
    'localhost', '[::1]', '192.168.1.1', 'xn--bcher-kva.example', 'a.b.example.com.', 'www.www.example.com']) {
    const env = makeEnv({ hostname: host, initRes: { isAllowed: false } });
    await run(env);
    const init = env.state.sent.find((m) => m.type === 'GET_INIT_DATA');
    assert.equal(init.payload.hostname, normalizeHostname(host, { stripWww: false }), JSON.stringify(host));
  }
});

test('the WASM URL is never published off YouTube (§4.13 didn\'t re-break)', async () => {
  const env = makeEnv({ hostname: 'example.test', initRes: { isAllowed: false } });
  await run(env);
  assert.equal(env.state.attrs.has('data-nullify-wasm'), false);
});

// ---------------------------------------------------------------------------
// §4.24 — the picker must not mount in every frame.
// ---------------------------------------------------------------------------

test('ACTIVATE_PICKER is forwarded with the frame opt-in flag (§4.24)', async () => {
  const env = makeEnv({ hostname: 'example.test', initRes: { isAllowed: true } });
  await run(env);

  const listener = env.state.messageListeners[0];
  assert.ok(listener, 'message listener registered');

  // (Objects built inside the vm realm, so compare fields not identity.)
  listener({ type: 'ACTIVATE_PICKER' });
  assert.equal(env.state.pickerCalls.length, 1);
  assert.equal(env.state.pickerCalls[0][0], 'activate');
  assert.equal(env.state.pickerCalls[0][1].allowInFrame, false);

  listener({ type: 'ACTIVATE_PICKER', allowInFrame: true });
  assert.equal(env.state.pickerCalls[1][1].allowInFrame, true);

  listener({ type: 'DEACTIVATE_PICKER' });
  assert.equal(env.state.pickerCalls[2][0], 'deactivate');
});

// ---------------------------------------------------------------------------
// §5.19 — `stopObserver()` had no production caller.
// ---------------------------------------------------------------------------

test('the engine observer is stopped when the document goes away (§5.19)', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    initRes: { isAllowed: false, rules: { generic: ['div:has-text(Ad)'], domainSpecific: [] } },
  });
  await run(env);
  const engine = FakeEngine.instances[0];

  // Prior code kept the engine in a `const` local of `main()`, so nothing
  // could ever reach `stopObserver()` — the MutationObserver and the 5-minute
  // cache-sweep interval outlived the page.
  fire(env.state.winListeners, 'pagehide', { persisted: false });
  assert.ok(engine.calls.includes('stopObserver'));
});

test('a bfcache-persisted pagehide leaves the observer running (§5.19)', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    initRes: { isAllowed: false, rules: { generic: ['div:has-text(Ad)'], domainSpecific: [] } },
  });
  await run(env);
  const engine = FakeEngine.instances[0];

  // The document can come back; tearing down here would leave the restored
  // page with no procedural filtering at all.
  fire(env.state.winListeners, 'pagehide', { persisted: true });
  assert.equal(engine.calls.includes('stopObserver'), false);
});

// ---------------------------------------------------------------------------
// §5.20 — planner parity: `semantic` was missing from the token regex.
// ---------------------------------------------------------------------------

test('a string-form :semantic() rule constructs the engine (§5.20)', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    initRes: { isAllowed: false, rules: { generic: ['div:semantic(ad)'], domainSpecific: [], exceptions: [] } },
  });
  await run(env);

  // Prior code's PROC_TOKEN_REGEX omitted `semantic`, so the rule was
  // classified as non-procedural, `hasProcedural` stayed false and `main()`
  // returned before building the engine.
  assert.equal(FakeEngine.instances.length, 1);
  assert.deepEqual(FakeEngine.instances[0].rules.generic, ['div:semantic(ad)']);
});

test('a page with no procedural rules still short-circuits (§5.20 didn\'t re-break)', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    initRes: { isAllowed: false, rules: { generic: ['.plain-ad'], domainSpecific: [], exceptions: [] } },
  });
  await run(env);
  assert.equal(FakeEngine.instances.length, 0);
});

test('a page with exceptions and nothing procedural constructs no engine', async () => {
  // An engine was constructed for exceptions alone, from the time it injected
  // a sheet of `revert` rules for them. That sheet is gone. All an engine does
  // with an exception is spare an element one of its own rules would hide,
  // and here it has no rule: it sat in the page with its timers for nothing.
  const env = makeEnv({
    hostname: 'example.test',
    initRes: { isAllowed: false, rules: { generic: [], domainSpecific: [], exceptions: ['.keep'] } },
  });
  await run(env);
  // Prior code: one engine.
  assert.equal(FakeEngine.instances.length, 0);
  assert.equal(env.state.docListeners.has('DOMContentLoaded'), false);
  assert.equal(env.state.winListeners.has('pagehide'), false);
});

test('exceptions still reach an engine that has rules to apply them to (didn\'t re-break)', async () => {
  const rules = { generic: [], domainSpecific: ['div:has-text(Ad)'], exceptions: ['.keep'] };
  const env = makeEnv({ hostname: 'example.test', initRes: { isAllowed: false, rules } });
  await run(env);
  assert.equal(FakeEngine.instances.length, 1);
  assert.equal(FakeEngine.instances[0].rules.exceptions.length, 1);
  // The engine is handed the rules and nothing else: it has no second mode.
  assert.equal(FakeEngine.instances[0].initArgs.length, 1);
});

// ---------------------------------------------------------------------------
// `attributeHides` — the engine is told the attribute it hides by when the
// worker's reply names one, which it does only for a document whose token
// rule it has inserted.
// ---------------------------------------------------------------------------

test('attributeHides: the token in a reply that says the sheet is in reaches the engine', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    initRes: {
      isAllowed: false,
      earlyCssApplied: true,
      hideToken: 'k4x9q2m7ab',
      rules: { generic: [], domainSpecific: ['div:has-text(Ad)'], exceptions: [] },
    },
  });
  await run(env);
  assert.equal(FakeEngine.instances.length, 1);
  // Prior code: the engine is constructed with nothing, and hides inline.
  // (The options object is made in the page's realm: compared by its parts.)
  assert.deepEqual(Object.keys(FakeEngine.instances[0].options), ['hideToken']);
  assert.equal(FakeEngine.instances[0].options.hideToken, 'k4x9q2m7ab');
});

test('attributeHides: the engine is given the token the reply names, and none when it names none', async () => {
  const rules = { generic: [], domainSpecific: ['div:has-text(Ad)'], exceptions: [] };
  for (const [reply, expected] of [
    [{ isAllowed: false, rules }, null],                                           // the flag off: no such field
    [{ isAllowed: false, earlyCssApplied: true, rules }, null],                    // nothing was inserted for a token
    // The worker names a token when the insertion of its rule was fulfilled,
    // which is not the same insertion as the sheet's: it is passed on as told.
    [{ isAllowed: false, earlyCssApplied: false, hideToken: 'k4x9q2m7ab', rules }, 'k4x9q2m7ab'],
    [{ isAllowed: false, hideToken: 'k4x9q2m7ab', rules }, 'k4x9q2m7ab'],
  ]) {
    const env = makeEnv({ hostname: 'example.test', initRes: reply });
    await run(env);
    assert.equal(FakeEngine.instances.length, 1);
    assert.equal(FakeEngine.instances[0].options?.hideToken ?? null, expected, JSON.stringify(reply));
  }
});

// ---------------------------------------------------------------------------
// docs/REVIEW-2026-09.md §3.2 — the engine-construction check reads the one
// shared operator list, so an operator the engine tokenizes always reaches it.
// ---------------------------------------------------------------------------

test('3.2: a string-form :others() rule constructs the engine', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    initRes: { isAllowed: false, rules: { generic: [], domainSpecific: ['div:others(.x)'], exceptions: [] } },
  });
  await run(env);

  // Prior code's hand-kept PROC_TOKEN_REGEX omitted `others` (and the other
  // §3.2 operators), so on the WASM-down fallback path a page whose only
  // rule was `div:others(.x)` never constructed the engine at all.
  assert.equal(FakeEngine.instances.length, 1);
  assert.deepEqual(FakeEngine.instances[0].rules.domainSpecific, ['div:others(.x)']);
});

// ---------------------------------------------------------------------------
// docs/REVIEW-2026-09.md §5.10 — the two injected sheets carried the fixed ids
// `__nullify_frame_css__` / `__nullify_exception_css__` on every page.
//
// docs/REVIEW-2026-12.md Y1/C1 — there is one sheet now. The second one was
// `selector { display: revert !important }`, which rolled the property back to
// the browser default and so overrode the SITE's own CSS too. `exceptionCss`
// stays in this fixture as what an older worker would still send: the content
// script must ignore it.
// ---------------------------------------------------------------------------

const STYLED_INIT = {
  isAllowed: false,
  cssText: '.ad{display:none!important}',
  exceptionCss: '.keep{display:revert!important}',
};

test('5.10: injected style ids are not fixed strings', async () => {
  // Two harness instances are two documents.
  const a = makeEnv({ hostname: 'example.test', initRes: STYLED_INIT });
  await run(a);
  const b = makeEnv({ hostname: 'example.test', initRes: STYLED_INIT });
  await run(b);

  const idsA = a.state.styles.map((node) => node.id);
  const idsB = b.state.styles.map((node) => node.id);
  assert.equal(idsA.length, 1);
  assert.equal(idsB.length, 1);

  // Prior code: every document carried the same two names, so
  // `document.getElementById('__nullify_frame_css__')` both detected the
  // blocker and handed the page the sheet to remove.
  for (const id of idsA) {
    assert.equal(idsB.includes(id), false, `"${id}" is the same in every document`);
  }
  for (const id of [...idsA, ...idsB]) {
    assert.doesNotMatch(id, /nullify|adblock/i);
    // Still a usable id: non-empty, and never starting with a digit.
    assert.match(id, /^[a-z][0-9a-z]*$/);
  }
});

test('5.10 (didn\'t re-break): re-injection in the same document still replaces by id', async () => {
  const env = makeEnv({ hostname: 'example.test', initRes: STYLED_INIT });
  await run(env);
  const first = [...env.state.styles];
  assert.equal(first.length, 1);

  // The tokens are rolled once per document and held in module scope, so a
  // second pass finds the first pass's sheet by id and replaces it instead
  // of stacking a duplicate.
  await env.context.main();
  assert.equal(env.state.styles.length, 1);
  assert.deepEqual(env.state.styles.map((node) => node.id), first.map((node) => node.id));
  for (const node of first) assert.equal(env.state.styles.includes(node), false, 'replaced, not kept');
  // Y1/C1: the hide sheet only — a `revert` sheet is never injected.
  assert.deepEqual(env.state.styles.map((node) => node.textContent), [STYLED_INIT.cssText]);
});

test('Y1/C1: no stylesheet the content script adds ever says `revert`', async () => {
  const env = makeEnv({ hostname: 'example.test', initRes: STYLED_INIT });
  await run(env);
  for (const node of env.state.styles) assert.doesNotMatch(node.textContent, /revert/);
});

// ---------------------------------------------------------------------------
// docs/REVIEW-2026-09.md §5.11 — `performEarlyInjection` already inserts this
// CSS as a user-origin sheet, so both copies landed in every frame.
// ---------------------------------------------------------------------------

test('5.11: no <style> is added when the SW reports the CSS was inserted', async () => {
  const env = makeEnv({
    hostname: 'example.test',
    initRes: {
      ...STYLED_INIT,
      earlyCssApplied: true,
      rules: { generic: ['div:has-text(Ad)'], domainSpecific: [], exceptions: [] },
    },
  });
  await run(env);

  // Prior code ignored the field and added both sheets on top of the one the
  // SW had already inserted.
  assert.deepEqual(env.state.styles, []);
  // Only the sheets are skipped — the procedural pipeline still runs.
  assert.equal(FakeEngine.instances.length, 1);
});

test('5.11: a reply that says the CSS was inserted need not carry it', async () => {
  // The worker leaves `cssText` out of such a reply: this script would not
  // use it (tests/sw-harness/sw-init-reply.test.mjs has the worker's half).
  const env = makeEnv({
    hostname: 'example.test',
    initRes: {
      isAllowed: false,
      earlyCssApplied: true,
      rules: { generic: ['div:has-text(Ad)'], domainSpecific: [], exceptions: [] },
    },
  });
  await run(env);

  assert.deepEqual(env.state.styles, []);
  assert.equal(FakeEngine.instances.length, 1, 'the procedural rules are applied all the same');
  assert.deepEqual(env.state.sent.filter((msg) => msg.type === 'REPORT_CONTENT_ERROR'), [], 'and nothing went wrong');
});

test('5.11 (didn\'t re-break): the <style> is added when the field is absent or false', async () => {
  // Anything short of a strict `true` injects: the field is absent until the
  // SW's `singleCssInjection` flag is on, and `'true'`/`1` are not a report.
  for (const earlyCssApplied of [undefined, false, null, 'true', 1]) {
    const env = makeEnv({ hostname: 'example.test', initRes: { ...STYLED_INIT, earlyCssApplied } });
    await run(env);
    assert.deepEqual(
      env.state.styles.map((node) => node.textContent),
      [STYLED_INIT.cssText],
      `earlyCssApplied=${String(earlyCssApplied)}`
    );
  }
});

// ---------------------------------------------------------------------------
// docStartScriptlets — the hand-over to the document-start boot
// ---------------------------------------------------------------------------
// Under the flag the worker's reply carries the frame's scriptlet specs as one
// string and injects nothing itself. The relay (a second isolated-world script,
// registered only with the flag on) leaves a hook; this module passes the
// string through it, and tells the worker when nothing took it.

const SPEC_PAYLOAD = '[["set-constant",["adsEnabled","false"]],["noeval",[]]]';
const sentTypes = (env) => env.state.sent.map((msg) => msg.type);

test('docStart (flag off): a reply without the field changes nothing this script does', async () => {
  const env = makeEnv({ hostname: 'news.example', initRes: { isAllowed: false, cssText: '.ad{display:none}' } });
  const hookCalls = [];
  env.context[RELAY_HOOK] = (payload) => { hookCalls.push(payload); return true; };

  await run(env);

  assert.deepEqual(sentTypes(env), ['GET_INIT_DATA'], 'no second message');
  assert.deepEqual(hookCalls, [], 'a relay left behind by an earlier flag-on run is never called');
  assert.equal(env.state.styles.length, 1, 'and the rest of the start-up is what it was');
});

test('docStart: the specs go through the relay\'s hook, once, before anything else is done', async () => {
  const env = makeEnv({
    hostname: 'news.example',
    initRes: { isAllowed: false, cssText: '.ad{display:none}', scriptlets: SPEC_PAYLOAD },
  });
  const hookCalls = [];
  env.context[RELAY_HOOK] = (payload) => {
    hookCalls.push({ payload, stylesAlreadyInjected: env.state.styles.length });
    return true;
  };

  await run(env);

  assert.deepEqual(hookCalls, [{ payload: SPEC_PAYLOAD, stylesAlreadyInjected: 0 }],
    'the string is passed through untouched, ahead of the cosmetic work');
  assert.deepEqual(sentTypes(env), ['GET_INIT_DATA'], 'taken: the worker is not asked to inject');
});

test('docStart: an empty payload means nothing to run — no hook call, no message', async () => {
  const env = makeEnv({ hostname: 'news.example', initRes: { isAllowed: false, scriptlets: '' } });
  const hookCalls = [];
  env.context[RELAY_HOOK] = (payload) => { hookCalls.push(payload); return true; };
  await run(env);
  assert.deepEqual(hookCalls, []);
  assert.deepEqual(sentTypes(env), ['GET_INIT_DATA']);
});

for (const [label, hook] of [
  ['no relay in this frame', undefined],
  ['a relay that found no boot', () => false],
  ['a relay that throws', () => { throw new Error('relay broke'); }],
  ['something that is not a function', 'not-a-function'],
]) {
  test(`docStart: ${label} — the worker is told, and given nothing but the hostname`, async () => {
    const env = makeEnv({ hostname: 'news.example', initRes: { isAllowed: false, scriptlets: SPEC_PAYLOAD } });
    if (hook !== undefined) env.context[RELAY_HOOK] = hook;

    await run(env);

    assert.deepEqual(sentTypes(env), ['GET_INIT_DATA', 'SCRIPTLETS_UNDELIVERED']);
    // Serialised, as the message bus would: the object belongs to the script's realm.
    assert.equal(JSON.stringify(env.state.sent[1]),
      '{"type":"SCRIPTLETS_UNDELIVERED","payload":{"hostname":"news.example"}}',
      'the specs themselves never travel back: the worker recomputes them');
  });
}

test('docStart: what a boot had already run travels with the report, and nothing else does', async () => {
  const ran = ['[["aopr",["_sp_"]]]', '[["noeval",[]]]'];
  const env = makeEnv({ hostname: 'news.example', initRes: { isAllowed: false, scriptlets: SPEC_PAYLOAD } });
  env.context[RELAY_HOOK] = () => ({ ran });
  await run(env);
  assert.equal(JSON.stringify(env.state.sent[1]),
    `{"type":"SCRIPTLETS_UNDELIVERED","payload":{"hostname":"news.example","ran":${JSON.stringify(ran)}}}`,
    'the worker is told what to leave out of its own injection');
});

test('docStart: a relay that lost count says so, and the report carries no list', async () => {
  const env = makeEnv({ hostname: 'news.example', initRes: { isAllowed: false, scriptlets: SPEC_PAYLOAD } });
  env.context[RELAY_HOOK] = () => ({ ran: null });
  await run(env);
  assert.equal(JSON.stringify(env.state.sent[1]),
    '{"type":"SCRIPTLETS_UNDELIVERED","payload":{"hostname":"news.example","ranUnknown":true}}');
});

test('docStart: a relay with nothing to report leaves the message as it was', async () => {
  const env = makeEnv({ hostname: 'news.example', initRes: { isAllowed: false, scriptlets: SPEC_PAYLOAD } });
  env.context[RELAY_HOOK] = () => ({ ran: [] });
  await run(env);
  assert.equal(JSON.stringify(env.state.sent[1]),
    '{"type":"SCRIPTLETS_UNDELIVERED","payload":{"hostname":"news.example"}}');
});

test('docStart: an allowlisted page hands nothing over, whatever the reply carries', async () => {
  const env = makeEnv({ hostname: 'news.example', initRes: { isAllowed: true, scriptlets: SPEC_PAYLOAD } });
  const hookCalls = [];
  env.context[RELAY_HOOK] = (payload) => { hookCalls.push(payload); return true; };
  await run(env);
  assert.deepEqual(hookCalls, []);
  assert.deepEqual(sentTypes(env), ['GET_INIT_DATA']);
});

test('docStart: a worker that is gone when the fallback is sent does not break the page', async () => {
  const sent = [];
  const env = makeEnv({
    hostname: 'news.example',
    sendMessage: (msg) => {
      sent.push(msg.type);
      if (msg.type === 'GET_INIT_DATA') return Promise.resolve({ isAllowed: false, cssText: '.ad{}', scriptlets: SPEC_PAYLOAD });
      if (msg.type === 'SCRIPTLETS_UNDELIVERED') return Promise.reject(new Error('Extension context invalidated.'));
      return Promise.resolve({});
    },
  });
  await run(env);
  assert.deepEqual(sent, ['GET_INIT_DATA', 'SCRIPTLETS_UNDELIVERED'], 'no error report follows');
  assert.equal(env.state.styles.length, 1, 'the cosmetic start-up still ran');
});

// ---------------------------------------------------------------------------
// docStart: a top-level document the path leaves to the worker says so
// ---------------------------------------------------------------------------

// Through JSON, as the message travels: the object was made in another realm.
const initPayload = (env) => JSON.parse(JSON.stringify(env.state.sent.find((msg) => msg.type === 'GET_INIT_DATA').payload));
const readable = () => ({ length: 0, location: { href: 'https://news.example/opener' } });
const unreadable = () => ({ length: 0, get location() { throw new Error('cross-origin'); } });
/** Make the context a top-level window, as a content script sees one. */
function atTop(env, { opener = null, prerendering = false } = {}) {
  const win = env.context;
  win.top = win;
  win.parent = win;
  win.length = 0;
  win.opener = opener;
  win.document.prerendering = prerendering;
  return env;
}

test('docStart: a top-level document its opener could have prepared says so in its first message', async () => {
  const env = atTop(makeEnv({ hostname: 'news.example', initRes: { isAllowed: false } }), { opener: readable() });
  await run(env);
  assert.deepEqual(initPayload(env), { hostname: 'news.example', declined: true },
    'the worker can inject at once: no relay will take a hand-over here');
  assert.deepEqual(sentTypes(env), ['GET_INIT_DATA']);
});

test('docStart: a document that is being prerendered says so too', async () => {
  const env = atTop(makeEnv({ hostname: 'news.example', initRes: { isAllowed: false } }), { prerendering: true });
  await run(env);
  assert.deepEqual(initPayload(env), { hostname: 'news.example', declined: true });
});

test('docStart: a top-level document the path serves says nothing about it', async () => {
  for (const opener of [null, unreadable()]) {
    const env = atTop(makeEnv({ hostname: 'news.example', initRes: { isAllowed: false } }), { opener });
    await run(env);
    assert.deepEqual(initPayload(env), { hostname: 'news.example' }, 'the message is what it always was');
  }
});

test('docStart: a frame says nothing about itself and looks at no other window', async () => {
  // The worker knows a frame by its id. Its message is byte for byte what it
  // is without the flag, and nothing is read to compose it.
  const env = makeEnv({ hostname: 'news.example', initRes: { isAllowed: false } });
  const win = env.context;
  win.top = new Proxy({}, { get() { throw new Error('the top window was touched'); } });
  for (const key of ['parent', 'opener']) {
    Object.defineProperty(win, key, { get() { throw new Error(`${key} was read`); } });
  }
  await run(env);
  assert.deepEqual(initPayload(env), { hostname: 'news.example' });
});

test('docStart: the content script takes the answer the relay already gave, and gives its own to a relay that comes later', async () => {
  // The relay ran first and greeted; an opener has appeared since (it cannot,
  // but the two must not disagree whatever changes).
  const after = atTop(makeEnv({ hostname: 'news.example', initRes: { isAllowed: false } }), { opener: readable() });
  Object.defineProperty(after.context, LEFT_MARK, { value: false });
  await run(after);
  assert.deepEqual(initPayload(after), { hostname: 'news.example' }, 'the relay is live: the worker must hand over, not inject');

  const first = atTop(makeEnv({ hostname: 'news.example', initRes: { isAllowed: false } }), { prerendering: true });
  await run(first);
  assert.equal(first.context[LEFT_MARK], true, 'the answer is left for the relay');
  assert.equal(Object.keys(first.context).includes(LEFT_MARK), false);
});
