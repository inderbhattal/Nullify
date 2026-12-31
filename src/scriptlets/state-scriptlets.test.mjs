import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;

// --- Minimal browser scaffolding -------------------------------------------

class FakeCanvasContext {
  getImageData() { return { data: new Uint8Array(256) }; }
}
class FakeCanvas {
  getContext() { return new FakeCanvasContext(); }
  toDataURL() { return 'data:image/png;base64,'; }
}
globalThis.CanvasRenderingContext2D = FakeCanvasContext;
globalThis.HTMLCanvasElement = FakeCanvas;

globalThis.Navigator = class Navigator {};
// Node ships a getter-only `navigator` global; replace it wholesale.
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: new globalThis.Navigator(),
});

class FakeWebGL {
  getParameter() { return 'real-gpu'; }
}
globalThis.WebGLRenderingContext = FakeWebGL;

let cookieJar = [];
let cookieWritable = true;
globalThis.document = { createElement: () => new FakeCanvas() };
Object.defineProperty(globalThis.document, 'cookie', {
  configurable: true,
  get() { return cookieJar.join('; '); },
  set(v) { if (cookieWritable) cookieJar.push(v.split(';')[0].trim()); },
});

const sessionStore = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
  setItem: (k, v) => sessionStore.set(k, String(v)),
};

const localStore = new Map();
globalThis.localStorage = {
  getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
  setItem: (k, v) => localStore.set(k, String(v)),
  removeItem: (k) => localStore.delete(k),
  // uBO's `$remove$` enumerates the store to find every key matching the
  // (verbatim) pattern, so the stub needs the index API.
  get length() { return localStore.size; },
  key: (i) => [...localStore.keys()][i] ?? null,
};

let reloads = 0;
globalThis.location = { protocol: 'https:', reload: () => { reloads++; } };

const { fingerprintNoise } = await import('./fingerprint-noise.js');
const { botStealth } = await import('./bot-stealth.js');
const { personaSpoof } = await import('./persona-spoof.js');
const { setCookiePath } = await import('./set-cookie-reload.js');
const { setLocalStorageItem } = await import('./set-local-storage-item.js');
const { trustedSetConstant } = await import('./trusted-set-constant.js');
const { noSetTimeout } = await import('./no-set-timeout-if.js');
const { noSetInterval } = await import('./no-set-interval-if.js');

// §4.28 — the "already applied" guards were fixed-name globals: one inline
// page script setting all three flags disabled every anti-fingerprinting
// scriptlet. The guards now live in module scope, unreachable from the page.

test('fingerprint-noise: page-set kill-switch flag is ignored', () => {
  const original = FakeCanvasContext.prototype.getImageData;
  globalThis.__nullifyFingerprintNoiseApplied = true; // hostile inline script

  fingerprintNoise();

  assert.notEqual(
    FakeCanvasContext.prototype.getImageData, original,
    'canvas patch must apply despite the page-set flag',
  );
});

test('bot-stealth: page-set kill-switch flag is ignored; no own marker property', () => {
  globalThis.__nullifyBotStealthApplied = true; // hostile inline script

  botStealth('windows');

  assert.equal(navigator.webdriver, false, 'webdriver spoof must apply despite the flag');
  const getParameter = FakeWebGL.prototype.getParameter;
  assert.equal(getParameter.call({}, 37445), 'Google Inc. (Intel)', 'GPU vendor spoofed');
  // §5.34 — the wrapper was marked with an own enumerable `__nullifyPatched`
  // property, visible to Object.keys. Marking now lives in a WeakSet.
  assert.equal(
    Object.prototype.hasOwnProperty.call(getParameter, '__nullifyPatched'), false,
    'no page-visible marker on the patched function',
  );
});

test('persona-spoof: page-set kill-switch flag is ignored', () => {
  globalThis.__nullifyPersonaSpoof = 'windows'; // hostile inline script

  personaSpoof('windows');

  assert.match(navigator.userAgent, /Windows NT 10\.0/, 'persona must apply despite the flag');
});

// §5.35 — one global reload-guard key, checked before the write: the first
// set-cookie-reload rule on an origin starved every other one in the tab, and
// a failed cookie write still armed the guard permanently.

test('set-cookie-reload: guard is scoped per cookie, so a second rule still works', () => {
  cookieJar = [];
  reloads = 0;

  setCookiePath('cookieA', '1');
  assert.match(document.cookie, /cookieA=1/);
  assert.equal(reloads, 1);

  setCookiePath('cookieB', '2'); // prior code: global guard already set -> silently dropped
  assert.match(document.cookie, /cookieB=2/, 'second rule must not be starved by the first');
  assert.equal(reloads, 2);
});

test('set-cookie-reload: a rejected write neither arms the guard nor reloads', () => {
  cookieJar = [];
  reloads = 0;
  cookieWritable = false;

  setCookiePath('cookieC', '3');
  assert.equal(reloads, 0, 'must not reload without a persisted cookie');
  assert.equal(sessionStorage.getItem('__nullify_reload_guard__cookieC=3'), null);

  cookieWritable = true;
  setCookiePath('cookieC', '3'); // retry once writes work again
  assert.equal(reloads, 1, 'the guard must not have been armed by the failure');
});

// §5.37 — uBO's `$remove$` sentinel deletes the item; 51 shipped rules were
// writing the literal string "$remove$" instead.

test('set-local-storage-item: $remove$ deletes the key and keeps it deleted', () => {
  localStore.set('adFreeUntil', '0');

  setLocalStorageItem('adFreeUntil', '$remove$');
  assert.equal(localStorage.getItem('adFreeUntil'), null, 'item must be removed, not written');

  localStorage.setItem('adFreeUntil', '12345'); // page re-sets it
  assert.equal(localStorage.getItem('adFreeUntil'), null, 'the removal must stick');

  localStorage.setItem('unrelated', 'x');
  assert.equal(localStorage.getItem('unrelated'), 'x', 'other keys pass through');
});

test('set-local-storage-item: normal values still resolve and pin', () => {
  setLocalStorageItem('cmpConsent', 'emptyArr');
  assert.equal(localStorage.getItem('cmpConsent'), '[]');
  localStorage.setItem('cmpConsent', '{"ads":true}');
  assert.equal(localStorage.getItem('cmpConsent'), '[]', 'writes to the key stay pinned');
});

// §5.37 — trusted-set-constant defined the property configurable: false,
// permanently locking the path; any later rule on it threw into a swallow.

test('trusted-set-constant: stays configurable so a later rule can redefine', () => {
  trustedSetConstant('__tscProp', 'true');
  assert.equal(globalThis.__tscProp, true);
  assert.equal(
    Object.getOwnPropertyDescriptor(globalThis, '__tscProp').configurable, true,
    'the property must not be permanently locked',
  );

  trustedSetConstant('__tscProp', '42');
  assert.equal(globalThis.__tscProp, 42, 'a later rule on the same path must win');
});

// §5.38 — uBO's `json:<JSON text>` spelling was unimplemented, so the shipped
// `m.youtube.com##+js(trusted-set, document.visibilityState, json:"visible")`
// pinned the literal 14-character string `json:"visible"`. Page code comparing
// it to 'visible' still concluded the tab was hidden and paused playback.

test('trusted-set-constant: json: prefix is parsed, not pinned verbatim', () => {
  // Verbatim argument strings from scripts/filter-lists/annoyances.txt:1542.
  trustedSetConstant('document.visibilityState', 'json:"visible"');
  assert.equal(document.visibilityState, 'visible');

  trustedSetConstant('__tscJsonObj', 'json:{"ads":[],"n":3}');
  assert.deepEqual(globalThis.__tscJsonObj, { ads: [], n: 3 });

  trustedSetConstant('__tscJsonNum', 'json:1e6');
  assert.equal(globalThis.__tscJsonNum, 1e6, 'json: bypasses the int-range clamp');
});

test('trusted-set-constant: uBO scalar spellings resolve', () => {
  trustedSetConstant('__tscUndef', 'undefined');
  assert.equal('__tscUndef' in globalThis, true);
  assert.equal(globalThis.__tscUndef, undefined);

  trustedSetConstant('__tscFalse', 'false');
  assert.equal(globalThis.__tscFalse, false);

  trustedSetConstant('__tscEmpty', "''");
  assert.equal(globalThis.__tscEmpty, '');

  // uBO's `{"value":…}` envelope unwraps to the inner value.
  trustedSetConstant('__tscEnvelope', '{"value":42}');
  assert.equal(globalThis.__tscEnvelope, 42);

  // Unparsable JSON must not be silently accepted as an object.
  trustedSetConstant('__tscBadJson', 'json:{not json');
  assert.equal('__tscBadJson' in globalThis, false, 'a broken json: value must abort');
});

// §5.36 — the noopTokens Set was written on every suppressed call and never
// read: unbounded growth on polling pages. Its replacement returned a string
// token (`__n_stif_1`) and swallowed it in a `clearTimeout` override — no
// bookkeeping, but two page-visible tells: `typeof setTimeout(fn)` is always
// 'number' in a browser, and both timer functions printed this file's source
// through `toString()`. uBO's shape leaves neither: the native is still called,
// with a no-op in place of the page's callback, so the id is the real one and
// `clearTimeout` needs no help at all.

/**
 * Swap a recording stand-in for one timer global while `run` executes. Method
 * syntax, like the platform's own: no own `prototype`.
 */
function withTimerStub(name, run) {
  const original = globalThis[name];
  const calls = [];
  const stub = ({
    [name](handler, timeout, ...args) {
      calls.push({ handler, timeout, args });
      return 100 + calls.length;
    },
  })[name];
  globalThis[name] = stub;
  try {
    return run(calls, stub);
  } finally {
    globalThis[name] = original;
  }
}

const TIMER_SCRIPTLETS = [
  ['no-set-timeout-if', 'setTimeout', 'clearTimeout', (...args) => noSetTimeout(...args)],
  ['no-set-interval-if', 'setInterval', 'clearInterval', (...args) => noSetInterval(...args)],
];

for (const [label, timer, clearer, install] of TIMER_SCRIPTLETS) {
  test(`${label}: a suppressed call still reaches the native, with a no-op and a real id`, () => {
    const nativeClear = globalThis[clearer];
    withTimerStub(timer, (calls) => {
      install('showAds');

      let ran = false;
      const pageCallback = function showAds() { ran = true; };
      const id = window[timer](pageCallback, 50, 'extra');

      assert.equal(typeof id, 'number', 'a browser timer id is always a number');
      assert.equal(id, 101, 'the id must be the one the native handed back');
      assert.equal(calls.length, 1, 'the native must still be called');
      assert.equal(calls[0].timeout, 50, 'the delay must reach the native untouched');
      assert.deepEqual(calls[0].args, ['extra'], 'extra arguments must reach the native untouched');
      assert.equal(typeof calls[0].handler, 'function');
      assert.notEqual(calls[0].handler, pageCallback, 'the page callback must not be scheduled');
      assert.equal(calls[0].handler(), undefined, 'the substitute must do nothing');
      assert.equal(ran, false, 'the page callback must never run');

      // String handlers (`setTimeout("showAds()", 50)`) are matched on their text.
      assert.equal(typeof window[timer]('showAds();', 60), 'number');
      assert.equal(typeof calls[1].handler, 'function', 'a matching code string is replaced too');
    });
    assert.equal(globalThis[clearer], nativeClear,
      `${clearer} must be left alone: a real id needs no swallowing`);
  });

  test(`${label} (didn't re-break): non-matching calls pass through untouched`, () => {
    withTimerStub(timer, (calls) => {
      install('showAds');

      const pageCallback = () => 'harmless';
      assert.equal(window[timer](pageCallback, 60, 1, 2), 101);
      assert.equal(calls[0].handler, pageCallback, 'the page callback must be scheduled as given');
      assert.equal(calls[0].timeout, 60);
      assert.deepEqual(calls[0].args, [1, 2]);
    });
  });

  test(`${label} (didn't re-break): \`!needle\`, delay ranges and the log-only form keep their meaning`, () => {
    // "Suppressed" stated so that it holds for any mechanism: the page's own
    // handler is not what the native is asked to run.
    const scheduledAsGiven = (calls, handler) => calls.some((call) => call.handler === handler);
    const withAds = function showAds() {};
    const without = function harmless() {};

    withTimerStub(timer, (calls) => {
      install('!showAds'); // suppress everything EXCEPT handlers naming showAds
      window[timer](withAds, 10);
      window[timer](without, 10);
      assert.equal(scheduledAsGiven(calls, withAds), true, '`!needle`: a matching handler is kept');
      assert.equal(scheduledAsGiven(calls, without), false, '`!needle`: the rest is suppressed');
    });

    withTimerStub(timer, (calls) => {
      install('', '2000-5000');
      const inside = () => 'inside';
      const outside = () => 'outside';
      window[timer](inside, 3000);
      window[timer](outside, 9000);
      assert.equal(scheduledAsGiven(calls, inside), false, 'a delay inside the range is suppressed');
      assert.equal(scheduledAsGiven(calls, outside), true, 'a delay outside the range is kept');
    });

    withTimerStub(timer, (calls) => {
      install('showAds', '!100'); // every delay except exactly 100
      window[timer](withAds, 100);
      assert.equal(scheduledAsGiven(calls, withAds), true, 'a negated delay keeps the excluded value');
    });

    withTimerStub(timer, (calls) => {
      install(); // uBO's log-only form: no needle, no delay
      window[timer](withAds, 10);
      window[timer](without, 2000);
      assert.equal(scheduledAsGiven(calls, withAds), true, 'log-only must suppress nothing');
      assert.equal(scheduledAsGiven(calls, without), true, 'log-only must suppress nothing');
    });
  });
}

// docs/REVIEW-2026-12.md S8 — the toDataURL wrapper serialized its scratch
// canvas with `offscreen.toDataURL(…)`, which is the wrapper itself.
test('fingerprint-noise: one toDataURL() makes one scratch canvas, not a stack overflow', () => {
  // Runs after the kill-switch test above, so the prototypes are patched.
  // The scratch-canvas path needs a context that can draw; without these the
  // wrapper falls straight through to the native call and proves nothing.
  FakeCanvasContext.prototype.drawImage = () => {};
  FakeCanvasContext.prototype.putImageData = () => {};
  let created = 0;
  const realCreate = globalThis.document.createElement;
  globalThis.document.createElement = (...args) => { created += 1; return realCreate(...args); };
  try {
    const canvas = new FakeCanvas();
    canvas.width = 4;
    canvas.height = 4;
    canvas.toDataURL('image/png');
    // Prior code: 6,000+ canvases per call before the RangeError was swallowed.
    assert.equal(created, 1);
  } finally {
    globalThis.document.createElement = realCreate;
  }
});
