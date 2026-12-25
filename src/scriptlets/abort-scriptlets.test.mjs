import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;
globalThis.document = { currentScript: null };

const { abortCurrentInlineScript } = await import('./abort-current-inline-script.js');
const { abortOnPropertyRead } = await import('./abort-on-property-read.js');
const { abortOnPropertyWrite } = await import('./abort-on-property-write.js');
const { abortOnStackTrace } = await import('./abort-on-stack-trace.js');
const { noeval } = await import('./noeval.js');

const BRANDING = /AdBlock|Nullify/;

// §4.26 — acis's setter did `obj[lastProp] = v`, re-entering itself. Any page
// script assigning the trapped property (Math.random = seededRng) blew the
// stack and killed the enclosing script.

test('acis: assigning the trapped property does not recurse and stores the value', () => {
  globalThis.__acisRecurse = 1;
  abortCurrentInlineScript('__acisRecurse', 'zzz_never_matches');

  assert.doesNotThrow(() => {
    globalThis.__acisRecurse = 123; // prior code: RangeError, max call stack
  });
  assert.equal(globalThis.__acisRecurse, 123, 'the page assignment must stick');
});

// §4.26 (related) — binding inside the getter returned a fresh function per
// read, so trapped functions failed identity checks (a detection tell).

test('acis: repeated reads of a trapped function are identical', () => {
  globalThis.__acisIdent = function () { return 7; };
  abortCurrentInlineScript('__acisIdent', 'zzz_never_matches');

  assert.equal(globalThis.__acisIdent, globalThis.__acisIdent, 'no per-read bind allocation');
  assert.equal(globalThis.__acisIdent(), 7);
});

test('acis: still aborts a matching inline read, with an unbranded message', () => {
  globalThis.__acisAbort = 1;
  document.currentScript = { textContent: 'if (__acisAbort) { showAds(); }' };
  try {
    abortCurrentInlineScript('__acisAbort', 'showAds');
    assert.throws(
      () => globalThis.__acisAbort,
      (err) => err instanceof ReferenceError && !BRANDING.test(err.message),
      'must throw, and the message must not fingerprint the extension',
    );
  } finally {
    document.currentScript = null;
  }
});

// §4.27 — with a parent that exists as a plain data property holding undefined
// (`var adconfig;`), neither setter branch stored the page's assignment: the
// page broke AND the abort never armed.

test('aopr: deferred-parent setter stores the assignment and then arms the abort', () => {
  globalThis.__aoprParent = undefined; // same shape as top-level `var adconfig;`
  abortOnPropertyRead('__aoprParent.detected');

  globalThis.__aoprParent = { init: () => 42 };
  assert.equal(typeof globalThis.__aoprParent, 'object', 'assignment must not be discarded');
  assert.equal(globalThis.__aoprParent.init(), 42, 'page code must keep working');
  assert.throws(
    () => globalThis.__aoprParent.detected,
    ReferenceError,
    'the intended abort must arm on the stored object',
  );
});

// §5.34 — thrown messages carried literal branding ("AdBlock: …"), giving
// anti-adblock code a one-line detector. All aborts now throw a random
// per-load token.

test('aopr/aopw: abort messages carry no branding literals', () => {
  abortOnPropertyRead('__aoprPlain');
  assert.throws(
    () => globalThis.__aoprPlain,
    (err) => err instanceof ReferenceError && !BRANDING.test(err.message),
  );

  globalThis.__aopwPlain = 1;
  abortOnPropertyWrite('__aopwPlain');
  assert.throws(
    () => { globalThis.__aopwPlain = 2; },
    (err) => err instanceof ReferenceError && !BRANDING.test(err.message),
  );
});

test('noeval: throws an unbranded EvalError', () => {
  const origEval = globalThis.eval;
  try {
    noeval();
    assert.throws(
      () => window.eval('1 + 1'),
      (err) => err instanceof EvalError && !BRANDING.test(err.message),
    );
  } finally {
    globalThis.eval = origEval;
  }
});

// §5.34 — aost logged "[Nullify] Silently aborted …" through console.log,
// leaking the extension name to any page that wrapped console.log.

test('aost: aborts silently — nothing written to console', () => {
  globalThis.__aostTarget = { fire: () => 'ran' };
  abortOnStackTrace('__aostTarget.fire', 'abort-scriptlets'); // matches this file in the stack

  const origLog = console.log;
  const logged = [];
  console.log = (...args) => { logged.push(args); };
  try {
    // §5.26: a match must *throw* — the old wrapper returned undefined, which
    // is not an abort: the calling script carried on with a bad value.
    assert.throws(() => globalThis.__aostTarget.fire(), ReferenceError);
  } finally {
    console.log = origLog;
  }
  assert.deepEqual(logged, [], 'the abort must not log anything');
});

// §5.34 — the re-application guard sniffed getter source for 'adblock' (dead
// code once the literal was removed). It now recognizes its own getter, so
// re-running the same rule must not stack or throw.

test('aopr: re-applying the same rule is a no-op, and the abort still works', () => {
  abortOnPropertyRead('__aoprTwice');
  const desc = Object.getOwnPropertyDescriptor(globalThis, '__aoprTwice');
  abortOnPropertyRead('__aoprTwice');
  assert.equal(
    Object.getOwnPropertyDescriptor(globalThis, '__aoprTwice').get,
    desc.get,
    'second application must detect the armed getter and bail',
  );
  assert.throws(() => globalThis.__aoprTwice, ReferenceError);
});

// ---------------------------------------------------------------------------
// docs/REVIEW-2026-12.md S4 — acs/acis handed back `original.bind(obj)`,
// dropped its trap on the first write, and sniffed the stack text.
// ---------------------------------------------------------------------------

test('S4: a trapped function keeps its own properties and prototype (jQuery-shaped)', () => {
  function jq() { return 'called'; }
  jq.ajax = () => 'ajax';
  jq.fn = jq.prototype = { jquery: '3' };
  globalThis.__acsJq = jq;
  abortCurrentInlineScript('__acsJq', 'zzz_never_matches');

  // Prior code: a bound copy — `$.ajax`, `$.fn` and `$.prototype` undefined.
  assert.equal(globalThis.__acsJq, jq, 'the page gets its own function back');
  assert.equal(globalThis.__acsJq.ajax(), 'ajax');
  assert.equal(globalThis.__acsJq.fn.jquery, '3');
  assert.equal(globalThis.__acsJq.prototype, jq.prototype);
});

test('S4: a trapped prototype method still runs with the caller\'s `this`', () => {
  class Target { constructor() { this.tag = 'instance'; } who() { return this.tag; } }
  globalThis.__AcsTarget = Target;
  abortCurrentInlineScript('__AcsTarget.prototype.who', 'zzz_never_matches');

  // Prior code bound the method to `Target.prototype`: `this.tag` undefined
  // (on a DOM prototype: "Illegal invocation" for every call on the page).
  assert.equal(new Target().who(), 'instance');
});

test('S4: the trap survives the page assigning the property', () => {
  globalThis.__acsLate = undefined;
  abortCurrentInlineScript('__acsLate', 'showAds');
  globalThis.__acsLate = { loaded: true }; // the library arrives after the rule
  assert.deepEqual(globalThis.__acsLate, { loaded: true });

  document.currentScript = { textContent: 'showAds(__acsLate)' };
  try {
    // Prior code: the first write replaced the accessor with plain data, so
    // a rule injected before its target loaded never fired.
    assert.throws(() => globalThis.__acsLate, ReferenceError);
  } finally {
    document.currentScript = null;
  }
});

test('S4: with no script element executing, nothing aborts — whatever the stack says', () => {
  globalThis.__acsCallback = 5;
  abortCurrentInlineScript('__acsCallback'); // needle-less, like 345 list rules
  document.currentScript = null;

  // `[].forEach` puts `at Array.forEach (<anonymous>)` on the stack. Prior
  // code read that as "inline script" and threw inside ordinary callbacks.
  let seen;
  assert.doesNotThrow(() => { [1].forEach(() => { seen = globalThis.__acsCallback; }); });
  assert.equal(seen, 5);

  // A needle is matched against the script's text, never against the stack.
  globalThis.__acsStack = 6;
  abortCurrentInlineScript('__acsStack', 'namedLikeTheNeedle');
  const namedLikeTheNeedle = () => globalThis.__acsStack;
  assert.equal(namedLikeTheNeedle(), 6);
});

test('S4 (didn\'t re-break): a needle-less rule aborts a read made by a running script element', () => {
  globalThis.__acsBare = 1;
  abortCurrentInlineScript('__acsBare');
  document.currentScript = { textContent: 'anything at all' };
  try {
    assert.throws(() => globalThis.__acsBare, ReferenceError);
  } finally {
    document.currentScript = null;
  }
});

test('S4: the third argument limits the rule to scripts whose src matches', () => {
  globalThis.__acsCtx = 1;
  abortCurrentInlineScript('__acsCtx', '', 'ads.example');
  try {
    document.currentScript = { textContent: '', src: 'https://cdn.example/app.js' };
    assert.equal(globalThis.__acsCtx, 1, 'a script from elsewhere is left alone');
    document.currentScript = { textContent: '', src: 'https://ads.example/x.js' };
    assert.throws(() => globalThis.__acsCtx, ReferenceError);
  } finally {
    document.currentScript = null;
  }
});
