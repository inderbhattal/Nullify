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
// Every string assigned to `document.cookie`, attributes and all: the jar
// keeps only `name=value`, which is not enough to see what else was asked for.
let cookieWrites = [];
globalThis.document = { createElement: () => new FakeCanvas() };
Object.defineProperty(globalThis.document, 'cookie', {
  configurable: true,
  get() { return cookieJar.join('; '); },
  set(v) {
    cookieWrites.push(v);
    if (cookieWritable) cookieJar.push(v.split(';')[0].trim());
  },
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

// How "this document" was reached, as the page's Performance API reports it.
// `navigationType` is `PerformanceNavigationTiming.type`; `null` models an
// engine with no navigation entry, in which case `legacyNavigationType` (the
// deprecated `performance.navigation.type`: 0 navigate, 1 reload) is all there
// is — and `undefined` there means the page can tell us nothing at all.
let navigationType = 'navigate';
let legacyNavigationType;
const realPerformance = globalThis.performance;
// Node's `performance` global is an accessor; replace it wholesale.
Object.defineProperty(globalThis, 'performance', {
  configurable: true,
  value: {
    now: () => realPerformance.now(),
    getEntriesByType: (type) => (
      type === 'navigation' && navigationType !== null ? [{ type: navigationType }] : []
    ),
    get navigation() {
      return legacyNavigationType === undefined ? undefined : { type: legacyNavigationType };
    },
  },
});

/**
 * A fresh document for the set-cookie-reload tests. By default it is a fresh
 * TAB as well — sessionStorage is per tab — so `keepSession` is what models
 * "the next document in the same tab".
 */
function resetReloadWorld({
  type = 'navigate', legacy, keepCookies = false, keepSession = false,
} = {}) {
  if (!keepCookies) cookieJar = [];
  cookieWrites = [];
  if (!keepSession) sessionStore.clear();
  cookieWritable = true;
  navigationType = type;
  legacyNavigationType = legacy;
}

const { fingerprintNoise } = await import('./fingerprint-noise.js');
const { botStealth } = await import('./bot-stealth.js');
const { personaSpoof } = await import('./persona-spoof.js');
const { setCookiePath } = await import('./set-cookie-reload.js');
const { setLocalStorageItem } = await import('./set-local-storage-item.js');
const { trustedSetConstant } = await import('./trusted-set-constant.js');
const { noSetTimeout } = await import('./no-set-timeout-if.js');
const { noSetInterval } = await import('./no-set-interval-if.js');
const { adjustSetTimeout } = await import('./adjust-set-timeout.js');
const { adjustSetInterval } = await import('./adjust-set-interval.js');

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
//
// The guard that replaced it was scoped per cookie but was stored under
// `__nullify_reload_guard__<name>=<value>`: a key that names the blocker and
// the cookie to any script on the origin. Two bounds hold now, and a reload
// needs both:
//   - the document's own navigation type — a reload is only ever issued from
//     a document that was not itself reached by one, so two can never follow
//     each other even when the page wipes its storage on every load;
//   - a per-tab marker in sessionStorage under a key derived from the cookie
//     but naming neither it nor us — one reload per tab per cookie, which is
//     what stops a cookie that never survives from reloading every page, or
//     a site that redirects when the cookie is missing from ping-ponging.

test('set-cookie-reload: a second rule on the same page still works', () => {
  resetReloadWorld();
  reloads = 0;

  setCookiePath('cookieA', '1');
  assert.match(document.cookie, /cookieA=1/);
  assert.equal(reloads, 1);

  setCookiePath('cookieB', '2'); // §5.35: one global guard starved this one
  assert.match(document.cookie, /cookieB=2/, 'second rule must not be starved by the first');
  assert.equal(reloads, 2);
});

test('set-cookie-reload: a rejected write does not reload, and a later one still can', () => {
  resetReloadWorld();
  reloads = 0;
  cookieWritable = false;

  setCookiePath('cookieC', '3');
  assert.equal(reloads, 0, 'must not reload without a persisted cookie');

  cookieWritable = true;
  setCookiePath('cookieC', '3'); // retry once writes work again
  assert.equal(reloads, 1, 'the failure must not have disarmed the scriptlet');
});

test('set-cookie-reload: a cookie that is already there is left alone, with no reload', () => {
  resetReloadWorld();
  reloads = 0;
  cookieJar = ['consent=no'];

  setCookiePath('consent', 'yes');
  assert.equal(document.cookie, 'consent=no', 'an existing cookie is never overwritten');
  assert.equal(reloads, 0);
});

test('set-cookie-reload: the guard key names neither the blocker nor the cookie', () => {
  resetReloadWorld();
  reloads = 0;
  localStore.clear();

  setCookiePath('consentCookieD', 'accepted');
  assert.equal(reloads, 1, 'the reload must still happen');

  const keys = [...sessionStore.keys()];
  assert.equal(keys.length, 1, 'exactly one marker, for this cookie');
  const visible = `${keys[0]}=${sessionStore.get(keys[0])}`;
  assert.doesNotMatch(visible, /nullify|adblock|guard|reload/i, 'no brand and no purpose in the key');
  assert.doesNotMatch(visible, /consentCookieD|accepted/i, 'nor the cookie it stands for');
  assert.deepEqual([...localStore.keys()], [], 'and nothing in localStorage');

  // Stable across documents: a key that changed per load could never be found
  // again, which is the reload loop this marker exists to prevent.
  resetReloadWorld({ keepSession: true });
  setCookiePath('consentCookieD', 'accepted');
  assert.deepEqual([...sessionStore.keys()], keys, 'the same key on the next load');
  assert.equal(reloads, 1);
});

test('set-cookie-reload: a cookie that never survives costs one reload per tab, not one per page', () => {
  // The case a cookie-readback guard alone cannot stop: the write reads back,
  // the page reloads, and the cookie is gone again (a server that resets it,
  // a browser that partitions it away).
  resetReloadWorld();
  reloads = 0;

  setCookiePath('cookieE', '1');
  assert.equal(reloads, 1, 'first load: write, then reload');

  resetReloadWorld({ type: 'reload', keepSession: true }); // the document our reload produced
  setCookiePath('cookieE', '1');
  assert.match(document.cookie, /cookieE=1/, 'the cookie is still written for the next page');
  assert.equal(reloads, 1, 'a reloaded document must never reload again');

  // Every later page in this tab: written, never reloaded. Without the per-tab
  // marker each of these loaded twice, for as long as the user stayed.
  for (let i = 0; i < 5; i++) {
    resetReloadWorld({ type: 'navigate', keepSession: true });
    setCookiePath('cookieE', '1');
    assert.match(document.cookie, /cookieE=1/);
    assert.equal(reloads, 1, `ordinary navigation ${i + 1} must not reload again`);
  }

  // A new tab starts over, as it did with the guard this replaced.
  resetReloadWorld();
  setCookiePath('cookieE', '1');
  assert.equal(reloads, 2);
});

test('set-cookie-reload: a site that redirects when the cookie is missing cannot ping-pong', () => {
  // /article deletes the cookie and location.replace()s to /consent, which
  // sends the user back: every hop is a fresh "navigate" document, so the
  // navigation type alone would write and reload on each one, without end.
  resetReloadWorld();
  reloads = 0;

  for (let hop = 0; hop < 20; hop++) {
    resetReloadWorld({ type: 'navigate', keepSession: hop > 0 });
    setCookiePath('cookieK', '1');
  }
  assert.equal(reloads, 1, 'one reload for the whole chain');
});

test('set-cookie-reload: a page that wipes its storage still cannot make two reloads follow each other', () => {
  // The marker is the page's to delete. The navigation type is not.
  resetReloadWorld();
  reloads = 0;

  setCookiePath('cookieL', '1');
  assert.equal(reloads, 1);

  resetReloadWorld({ type: 'reload' }); // cookie gone AND sessionStorage wiped
  setCookiePath('cookieL', '1');
  assert.equal(reloads, 1, 'the reloaded document does not reload');
});

test('set-cookie-reload: with storage blocked the cookie is written and nothing reloads', () => {
  // No marker can be armed, so nothing bounds reloads across navigations:
  // fail closed, as the guard this replaced did.
  const realSession = globalThis.sessionStorage;
  const blocked = () => {
    throw Object.assign(new Error('The operation is insecure.'), { name: 'SecurityError' });
  };
  globalThis.sessionStorage = { getItem: blocked, setItem: blocked, removeItem: blocked };
  try {
    resetReloadWorld();
    reloads = 0;

    assert.doesNotThrow(() => setCookiePath('cookieF', '1'));
    assert.match(document.cookie, /cookieF=1/, 'the cookie is there for the next page');
    assert.equal(reloads, 0);
  } finally {
    globalThis.sessionStorage = realSession;
  }
});

test('set-cookie-reload: a marker that does not stick does not count as armed', () => {
  // Quota exhausted, or a storage shim that drops writes: setItem returns
  // normally and the value is not there afterwards.
  const realSession = globalThis.sessionStorage;
  globalThis.sessionStorage = { getItem: () => null, setItem: () => {} };
  try {
    resetReloadWorld();
    reloads = 0;

    setCookiePath('cookieM', '1');
    assert.equal(reloads, 0, 'an unarmed guard must not be trusted to stop the next reload');
  } finally {
    globalThis.sessionStorage = realSession;
  }
});

test('set-cookie-reload: blocked cookies never reload', () => {
  const cookieDesc = Object.getOwnPropertyDescriptor(globalThis.document, 'cookie');
  const blocked = () => {
    throw Object.assign(new Error('The operation is insecure.'), { name: 'SecurityError' });
  };
  Object.defineProperty(globalThis.document, 'cookie', {
    configurable: true, get: blocked, set: blocked,
  });
  try {
    resetReloadWorld();
    reloads = 0;

    assert.doesNotThrow(() => setCookiePath('cookieG', '1'));
    assert.equal(reloads, 0, 'nothing was written, so there is nothing to reload for');
  } finally {
    Object.defineProperty(globalThis.document, 'cookie', cookieDesc);
  }
});

test('set-cookie-reload: an unknown navigation type is treated as "do not reload"', () => {
  // Fail safe: with no way to tell whether this document is already the
  // product of a reload, reloading is the one thing that could loop.
  resetReloadWorld({ type: null });
  reloads = 0;

  setCookiePath('cookieH', '1');
  assert.match(document.cookie, /cookieH=1/, 'the cookie is still written');
  assert.equal(reloads, 0);
});

test('set-cookie-reload: falls back to the legacy navigation type', () => {
  resetReloadWorld({ type: null, legacy: 0 }); // TYPE_NAVIGATE
  reloads = 0;
  setCookiePath('cookieI', '1');
  assert.equal(reloads, 1);

  resetReloadWorld({ type: null, legacy: 1 }); // TYPE_RELOAD
  setCookiePath('cookieI', '1');
  assert.equal(reloads, 1, 'a legacy "reload" must hold the guard too');
});

test('set-cookie-reload (didn\'t re-break): an unsafe value is refused before any write', () => {
  resetReloadWorld();
  reloads = 0;

  setCookiePath('cookieJ', '{"consent":true}'); // §5.23: outside the safe vocabulary
  assert.equal(document.cookie, '', 'nothing may be written');
  assert.equal(reloads, 0);
});

// --- set-cookie-reload writes through the same gate as set-cookie ------------
//
// `set-cookie-reload` is the UNTRUSTED scriptlet: any subscribed list, and any
// line a user is talked into pasting, can name it. The value was gated
// (§5.23) but the write was this scriptlet's own: the name went through the
// value grammar, which allows `=`, and the path was interpolated as given. So
// a "safe" rule could still choose a cookie's real name and value, or append
// attributes. It now goes through `writeCookie`, like `set-cookie`.

test('set-cookie-reload: a name cannot smuggle in another cookie\'s name and value', () => {
  resetReloadWorld();
  reloads = 0;

  setCookiePath('sessionid=attacker', '1'); // was stored as cookie `sessionid`, value `attacker=1`

  assert.equal(cookieWrites.length, 1);
  assert.match(cookieWrites[0], /^sessionid%3Dattacker=1;/, 'the `=` belongs to the name and is encoded with it');
  assert.doesNotMatch(document.cookie, /(^|;\s*)sessionid=/, 'no cookie named `sessionid` may exist');
});

test('set-cookie-reload: a path cannot carry cookie attributes', () => {
  for (const path of [
    '/; domain=.example.co.uk; max-age=1',
    '/account',
    '; SameSite=None',
    '/;',
  ]) {
    resetReloadWorld();
    reloads = 0;

    setCookiePath('consent', 'true', path);

    assert.deepEqual(cookieWrites, [], `nothing may be written for path ${JSON.stringify(path)}`);
    assert.equal(reloads, 0);
  }
});

test('set-cookie-reload: the path is `/`, or omitted on request — exactly as set-cookie', () => {
  for (const [path, expected] of [[undefined, true], ['', true], ['/', true], ['none', false]]) {
    resetReloadWorld();
    reloads = 0;

    setCookiePath('consent', 'true', path);

    assert.equal(cookieWrites.length, 1, `path ${JSON.stringify(path)}`);
    assert.equal(/; path=\/(;|$)/.test(cookieWrites[0]), expected, cookieWrites[0]);
    assert.doesNotMatch(cookieWrites[0], /domain=/i);
    assert.equal(reloads, 1);
  }
});

test('set-cookie-reload (didn\'t re-break): an ordinary rule writes a year-long cookie and reloads once', () => {
  resetReloadWorld();
  reloads = 0;

  setCookiePath('cookie_consent', 'accepted');

  assert.equal(cookieWrites.length, 1);
  const [pair, ...attributes] = cookieWrites[0].split(/;\s*/);
  assert.equal(pair, 'cookie_consent=accepted');
  const expires = attributes.find((a) => a.startsWith('expires='));
  assert.ok(expires, 'the cookie outlives the session');
  const days = (Date.parse(expires.slice('expires='.length)) - Date.now()) / 86_400_000;
  assert.ok(days > 360 && days < 370, `about a year (${days.toFixed(1)} days)`);
  assert.equal(reloads, 1);

  // An already-encoded value is not encoded twice (§5.23).
  resetReloadWorld();
  setCookiePath('prefs', '1');
  assert.match(cookieWrites[0], /^prefs=1;/);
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

/**
 * Count how often a regex with this exact source is run while `run` executes.
 * `RegExp.prototype.test` looks `exec` up on every call, so a counting `exec`
 * sees each one — and nothing else needs to know the scriptlet's regex.
 */
function countNeedleRuns(source, run) {
  const nativeExec = RegExp.prototype.exec;
  let runs = 0;
  RegExp.prototype.exec = function exec(...args) {
    if (this.source === source) runs++;
    return nativeExec.apply(this, args);
  };
  try {
    run();
  } finally {
    RegExp.prototype.exec = nativeExec;
  }
  return runs;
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

// ---------------------------------------------------------------------------
// Timer traps: what one page call costs
// ---------------------------------------------------------------------------
//
// Every `setTimeout`/`setInterval` on a page with one of these rules goes
// through the trap. Two things keep that cheap: the delay — a number compare —
// is checked before the callback is stringified and searched, and a callback's
// verdict is remembered, so a function handed back by a polling loop is
// searched once (~0.5 µs per call for a 1.2 KB callback before, ~0.05 µs now).

const TRAP_COSTS = [
  ['no-set-timeout-if', 'setTimeout', (needle, delay) => noSetTimeout(needle, delay)],
  ['no-set-interval-if', 'setInterval', (needle, delay) => noSetInterval(needle, delay)],
  ['adjust-set-timeout', 'setTimeout', (needle, delay) => adjustSetTimeout(needle, delay, '0.5')],
  ['adjust-set-interval', 'setInterval', (needle, delay) => adjustSetInterval(needle, delay, '0.5')],
];

for (const [label, timer, install] of TRAP_COSTS) {
  test(`${label}: a repeated callback is searched once, and not at all when the delay rules it out`, () => {
    const needle = `needleFor_${label.replaceAll('-', '_')}`;
    withTimerStub(timer, (calls) => {
      install(needle, '2000');
      const poll = new Function(`return function poll() { return "${needle}"; }`)();
      const other = function other() {};

      const wrongDelay = countNeedleRuns(needle, () => {
        for (let i = 0; i < 25; i++) globalThis[timer](poll, 100);
      });
      assert.equal(wrongDelay, 0, 'a delay that cannot match must not cost a search');

      const rightDelay = countNeedleRuns(needle, () => {
        for (let i = 0; i < 25; i++) {
          globalThis[timer](poll, 2000);
          globalThis[timer](other, 2000);
        }
      });
      assert.equal(rightDelay, 2, 'one search per distinct callback, not one per call');

      // …and remembering must not change what happens to each call.
      const matched = calls.filter((c) => c.timeout !== 100 && c.handler !== other);
      const passed = calls.filter((c) => c.handler === other);
      assert.equal(matched.length, 25);
      assert.equal(passed.length, 25, 'the non-matching callback always goes through untouched');
      if (label.startsWith('no-set-')) {
        assert.ok(matched.every((c) => c.handler !== poll), 'every matching call is suppressed, the 25th like the 1st');
        assert.ok(calls.filter((c) => c.timeout === 100).every((c) => c.handler === poll), 'and a wrong-delay call keeps its callback');
      } else {
        assert.ok(matched.every((c) => c.handler === poll && c.timeout === 1000), 'every matching call is boosted, the 25th like the 1st');
        assert.ok(calls.filter((c) => c.handler === poll && c.timeout === 100).length === 25, 'and a wrong-delay call keeps its delay');
      }
    });
  });

  test(`${label}: a string handler is judged by its text on every call`, () => {
    const needle = `textFor_${label.replaceAll('-', '_')}`;
    withTimerStub(timer, (calls) => {
      install(needle, '');
      const runs = countNeedleRuns(needle, () => {
        globalThis[timer](`${needle}()`, 1000);
        globalThis[timer](`${needle}()`, 1000);
        globalThis[timer]('harmless()', 1000);
      });
      assert.equal(runs, 3, 'no identity to remember a string by');
      if (label.startsWith('no-set-')) {
        assert.deepEqual(calls.map((c) => typeof c.handler), ['function', 'function', 'string']);
      } else {
        assert.deepEqual(calls.map((c) => c.timeout), [500, 500, 1000]);
      }
    });
  });
}
