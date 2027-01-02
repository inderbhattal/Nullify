/**
 * probes.mjs — what a page can learn about a content blocker.
 *
 * Each probe is the check an anti-adblock script would run, written the way
 * such scripts write it, and it answers one question: "could a page tell?".
 * Nothing here is specific to Nullify — the same page is a fair test of any
 * blocker — and nothing has side effects at import, so the pure helpers are
 * unit-tested from Node (tests/detector-fixture.test.mjs).
 *
 * A probe returns `{ id, title, status, summary, details }`:
 *
 *   pass      a detector looking at this would see an unmodified browser
 *   detected  a detector looking at this would see a blocker (or tampering)
 *   skipped   the probe could not run — the reason is in `summary`
 *   info      context only
 *
 * Probes take a context object rather than reading globals:
 *
 *   win, doc  the page under test
 *   clean     the Window of a fresh about:blank iframe — a realm no content
 *             script and no scriptlet has touched, which is where a detector
 *             gets its reference natives from
 *   early     what the first inline <head> script recorded (see index.html)
 *   late      the same measurements taken now (`measureLate`)
 *   variant   'plain' | 'strict-csp'
 *   extIds    extension ids to test web-accessible URLs against
 *   sleep     a timer the probes may use that no rule on the page can match
 */

export const FIXTURE_VERSION = 8;

/** Marker strings the user filters in user-filters.txt key on. */
export const MARKERS = Object.freeze({
  setConstant: '__probeSetConstant',
  aopr: '__probeAopr',
  timerNeedle: '__probeTimerNeedle',
  intervalNeedle: '__probeIntervalNeedle',
  fetchPath: '__probe-fetch-blocked',
  userHiddenClass: 'probe-user-hidden',
  userProceduralClass: 'probe-user-procedural',
  userBlockedScript: 'user-blocked.js',
});

/** First-party script names sites use as bait, plus the one a user filter blocks. */
export const BAIT_SCRIPTS = Object.freeze([
  'ads.js', 'adsbygoogle.js', 'prebid-ads.js', 'ad-banner.js', 'advertisement.js', 'adframe.js',
]);

/** The ad scripts whose failure or missing API is the classic adblock test. */
export const AD_SCRIPTS = Object.freeze([
  {
    key: 'adsbygoogle',
    url: 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
    api: (win) => Boolean(win.adsbygoogle && win.adsbygoogle.loaded === true),
    apiName: 'adsbygoogle.loaded',
  },
  {
    key: 'gpt',
    url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
    api: (win) => Boolean(win.googletag && typeof win.googletag.pubads === 'function'),
    apiName: 'googletag.pubads()',
  },
  {
    key: 'ima',
    url: 'https://imasdk.googleapis.com/js/sdkloader/ima3.js',
    api: (win) => Boolean(win.google && win.google.ima && typeof win.google.ima.AdsLoader === 'function'),
    apiName: 'google.ima.AdsLoader',
  },
  {
    key: 'analytics',
    url: 'https://www.google-analytics.com/analytics.js',
    api: (win) => typeof win.ga === 'function',
    apiName: 'ga()',
  },
]);

/** Where a blocker keeps the stand-ins it answers `$redirect=` filters with. */
const STAND_IN_DIR = 'web_accessible_resources';

/**
 * Paths a page would try under chrome-extension://<id>/ to confirm an install.
 * The stand-ins are the exception that has to be web-accessible, or a
 * redirect could not land on them; they are declared to answer only at a
 * per-session id, so at the extension's own id they must not answer either.
 */
export const WEB_ACCESSIBLE_CANDIDATES = Object.freeze([
  'dist/scriptlets-world.js',
  'dist/content.js',
  'dist/youtube-shield.js',
  'dist/nullify_core_bg.wasm',
  'rules/cosmetic-rules.json',
  'assets/icons/icon16.png',
  'manifest.json',
  `${STAND_IN_DIR}/noop.js`,
  `${STAND_IN_DIR}/google-ima.js`,
  `${STAND_IN_DIR}/1x1.gif`,
]);

/**
 * The clips and images a redirect answers with, and what each promises by
 * its name. The fixture's server hands out the very files (`stubs/<file>`).
 */
export const STAND_IN_MEDIA = Object.freeze([
  { file: 'noop-0.1s.mp3', tag: 'audio', seconds: 0.1 },
  { file: 'noop-1s.mp4', tag: 'video', seconds: 1 },
  { file: '1x1.gif', tag: 'img', width: 1, height: 1 },
  { file: '2x2.png', tag: 'img', width: 2, height: 2 },
  { file: '32x32.png', tag: 'img', width: 32, height: 32 },
]);

/** Functions a script calls as it starts up; watched while the ad scripts load. */
const AD_SCRIPT_WATCH = Object.freeze([
  ['doc', 'querySelectorAll'],
  ['doc', 'querySelector'],
  ['doc', 'getElementsByTagName'],
  ['win', 'setTimeout'],
  ['win', 'requestAnimationFrame'],
]);

/** Callables a detector reads the shape of: [label, getter]. */
export const SHAPE_TARGETS = Object.freeze([
  ['setTimeout', (w) => w.setTimeout],
  ['setInterval', (w) => w.setInterval],
  ['clearTimeout', (w) => w.clearTimeout],
  ['clearInterval', (w) => w.clearInterval],
  ['requestAnimationFrame', (w) => w.requestAnimationFrame],
  ['eval', (w) => w.eval],
  ['fetch', (w) => w.fetch],
  ['open', (w) => w.open],
  ['XMLHttpRequest.prototype.open', (w) => w.XMLHttpRequest.prototype.open],
  ['XMLHttpRequest.prototype.send', (w) => w.XMLHttpRequest.prototype.send],
  ['Response.prototype.json', (w) => w.Response.prototype.json],
  ['Response.prototype.text', (w) => w.Response.prototype.text],
  ['JSON.parse', (w) => w.JSON.parse],
  ['JSON.stringify', (w) => w.JSON.stringify],
  ['EventTarget.prototype.addEventListener', (w) => w.EventTarget.prototype.addEventListener],
  ['Node.prototype.appendChild', (w) => w.Node.prototype.appendChild],
  ['Document.prototype.createElement', (w) => w.Document.prototype.createElement],
  ['Object.defineProperty', (w) => w.Object.defineProperty],
  ['Function.prototype.toString', (w) => w.Function.prototype.toString],
  ['getComputedStyle', (w) => w.getComputedStyle],
]);

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Does this source text read as a platform function's? */
export function isNativeSource(source) {
  return typeof source === 'string' && /^function [\w$ ]*\(\) \{\s+\[native code\]\s+\}$/.test(source);
}

/**
 * Everything a page can read off a callable without calling it.
 * `toStringFn` is the `Function.prototype.toString` to stringify with — the
 * page's own, or one borrowed from another realm.
 */
export function describeCallable(fn, toStringFn) {
  if (typeof fn !== 'function') return { type: typeof fn };
  let source;
  try {
    source = toStringFn ? toStringFn.call(fn) : String(fn);
  } catch (err) {
    source = `<threw ${err && err.name}>`;
  }
  let ownKeys;
  try {
    ownKeys = Reflect.ownKeys(fn).map(String).sort();
  } catch (err) {
    ownKeys = [`<threw ${err && err.name}>`];
  }
  return {
    type: 'function',
    name: fn.name,
    length: fn.length,
    ownKeys,
    source,
    nativeSource: isNativeSource(source),
  };
}

/**
 * Field-by-field differences between a callable and its reference from a clean
 * realm. Empty means a detector comparing the two learns nothing.
 */
export function compareCallable(current, reference) {
  const differences = [];
  if (current.type !== reference.type) {
    differences.push(`typeof is ${current.type}, expected ${reference.type}`);
    return differences;
  }
  if (current.type !== 'function') return differences;
  if (current.name !== reference.name) {
    differences.push(`name is ${JSON.stringify(current.name)}, expected ${JSON.stringify(reference.name)}`);
  }
  if (current.length !== reference.length) {
    differences.push(`length is ${current.length}, expected ${reference.length}`);
  }
  if (current.ownKeys.join() !== reference.ownKeys.join()) {
    differences.push(`own keys are [${current.ownKeys.join(', ')}], expected [${reference.ownKeys.join(', ')}]`);
  }
  if (current.source !== reference.source) {
    differences.push(current.nativeSource
      ? 'toString() differs from the reference'
      : 'toString() does not read as native code');
  }
  return differences;
}

/** Names in `now` that are in neither `reference` nor `ignore`. */
export function diffNames(now, reference, ignore = []) {
  const known = new Set([...reference, ...ignore]);
  return [...new Set(now)].filter((name) => !known.has(name) && !/^\d+$/.test(name)).sort();
}

/** Does a window property name look like something a blocker left behind? */
export function looksInjected(name) {
  return /nullify|adblock|ublock|adguard|ghostery|^__n_[0-9a-f]{32}$/i.test(String(name));
}

/** Extension ids named by `chrome-extension://` URLs anywhere in `texts`. */
export function findExtensionIds(...texts) {
  const ids = new Set();
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const match of text.matchAll(/chrome-extension:\/\/([a-p]{32})(?=[/:]|$|\s)/g)) ids.add(match[1]);
  }
  return [...ids].sort();
}

/**
 * Extension URLs named by the frames of `texts` (stack traces), in the order
 * they first appear: `{ origin, path }`. Any `*-extension:` scheme and any
 * host — a resource declared `use_dynamic_url` is served from a per-session
 * id that does not look like the extension's own.
 */
export function findExtensionFrames(...texts) {
  const frames = new Map();
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const match of text.matchAll(/(?<=^|[\s(])((?:[a-z]+-)+extension:\/\/[^\s/:)]+)(\/[^\s:)]*)?/gm)) {
      const frame = { origin: match[1], path: match[2] || '/' };
      frames.set(`${frame.origin}${frame.path}`, frame);
    }
  }
  return [...frames.values()];
}

/**
 * Wrap `target[name]` so every call records the stack it came from, the way
 * a page that wants to know who is calling its DOM would. The call itself
 * goes through untouched. Returns the function that puts things back.
 */
export function watchCalls(target, name, stacks, limit = 200) {
  const undoNothing = () => {};
  let original;
  let own;
  try {
    original = target[name];
    own = Object.getOwnPropertyDescriptor(target, name);
  } catch {
    return undoNothing;
  }
  if (typeof original !== 'function') return undoNothing;
  const watched = function (...args) {
    if (stacks.length < limit) {
      try { stacks.push(String(new Error().stack)); } catch { /* a stack is all this wanted */ }
    }
    return new.target
      ? Reflect.construct(original, args, new.target === watched ? original : new.target)
      : Reflect.apply(original, this, args);
  };
  try {
    Object.defineProperty(target, name, { configurable: true, writable: true, enumerable: own ? own.enumerable : false, value: watched });
  } catch {
    return undoNothing;
  }
  return () => {
    try {
      if (own) Object.defineProperty(target, name, own);
      else delete target[name];
    } catch { /* nothing more to do */ }
  };
}

/**
 * One stand-in, judged against what its name promises: `{ verdict, note }`,
 * the verdict being `ok`, `failed` (a page given this file would see it
 * fail) or `unconfirmed` (the browser would not start it, which says
 * nothing about the file).
 */
export function standInMediaVerdict(expected, seen) {
  if (expected.tag === 'img') {
    if (seen.event !== 'load') return { verdict: 'failed', note: `did not decode (${seen.event})` };
    if (seen.width !== expected.width || seen.height !== expected.height) {
      return { verdict: 'failed', note: `decoded as ${seen.width}x${seen.height}, expected ${expected.width}x${expected.height}` };
    }
    return { verdict: 'ok', note: `decoded, ${seen.width}x${seen.height}` };
  }
  if (seen.error) return { verdict: 'failed', note: `media error ${seen.error}` };
  if (!seen.metadata) return { verdict: 'failed', note: 'no metadata: the container was not recognised' };
  const seconds = Number(seen.duration);
  if (!(Math.abs(seconds - expected.seconds) <= expected.seconds / 2)) {
    return { verdict: 'failed', note: `duration ${seen.duration} s, expected about ${expected.seconds} s` };
  }
  const length = `${Math.round(seconds * 1000) / 1000} s`;
  if (seen.ended) return { verdict: 'ok', note: `played to the end, ${length}` };
  if (seen.play === 'refused') {
    return { verdict: 'unconfirmed', note: `decodes (${length}) but the browser refused to start playback` };
  }
  if (seen.play !== 'started') return { verdict: 'failed', note: `play() was ${seen.play}` };
  return { verdict: 'failed', note: 'started but never reached its end' };
}

/** `?ext=<id>[,<id>]` — ids the tester supplied from chrome://extensions. */
export function parseExtensionIds(search) {
  const raw = new URLSearchParams(search || '').get('ext') || '';
  return raw.split(',').map((id) => id.trim().toLowerCase()).filter((id) => /^[a-p]{32}$/.test(id));
}

export function summarize(probes) {
  const counts = { detected: 0, pass: 0, skipped: 0, info: 0 };
  for (const probe of probes) {
    if (counts[probe.status] !== undefined) counts[probe.status] += 1;
  }
  return counts;
}

const result = (id, title, status, summary, details = {}) => ({ id, title, status, summary, details });

const round = (ms) => Math.round(ms * 10) / 10;

// ---------------------------------------------------------------------------
// Trap sampling — the inline <head> script carries its own (ES5) copy
// ---------------------------------------------------------------------------

/** The traps user-filters.txt sets, in report order. */
export const TRAP_KEYS = Object.freeze([
  'set-constant', 'abort-on-property-read', 'noeval',
  'no-set-timeout-if', 'no-set-interval-if', 'no-fetch-if',
]);

/**
 * The traps that can be judged without waiting: a flag, a throwing read, a
 * refused eval. `noeval` is left out on the strict-CSP page, where the page's
 * own policy refuses eval and the two cannot be told apart.
 */
export function sampleSyncTraps(win, { allowEval = true } = {}) {
  const traps = {};
  traps['set-constant'] = win[MARKERS.setConstant] === true;
  try {
    void win[MARKERS.aopr];
    traps['abort-on-property-read'] = false;
  } catch {
    traps['abort-on-property-read'] = true;
  }
  if (allowEval) {
    try {
      traps.noeval = (0, win.eval)('1') !== 1;
    } catch {
      traps.noeval = true;
    }
  }
  return traps;
}

/**
 * The traps that can only be judged by using the hooked function: a timer
 * whose callback carries the needle either runs or does not, and a fetch for
 * the marked path either reaches the server (which answers `real`) or comes
 * back as the scriptlet's empty stand-in. Returns the ids the timers handed
 * back as well — their type is a probe of its own.
 */
export async function measureLate({ win, sleep, variant }) {
  const traps = sampleSyncTraps(win, { allowEval: variant !== 'strict-csp' });
  const ran = { timeout: false, interval: false };
  // The needles live in the function bodies: that is what the rules match on.
  const timeoutId = win.setTimeout(function () { void '__probeTimerNeedle'; ran.timeout = true; }, 0);
  const intervalId = win.setInterval(function () { void '__probeIntervalNeedle'; ran.interval = true; }, 5);
  let fetched = 'error';
  try {
    const res = await win.fetch(`${MARKERS.fetchPath}?t=late`, { cache: 'no-store' });
    fetched = classifyProbeFetch(res.ok, await res.text());
  } catch {
    fetched = 'error';
  }
  await sleep(80);
  try { win.clearInterval(intervalId); } catch { /* a non-numeric id is reported below */ }
  traps['no-set-timeout-if'] = !ran.timeout;
  traps['no-set-interval-if'] = !ran.interval;
  traps['no-fetch-if'] = fetched === 'faked';
  return {
    traps,
    fetched,
    timerIds: {
      setTimeout: { suppressed: !ran.timeout, idType: typeof timeoutId },
      setInterval: { suppressed: !ran.interval, idType: typeof intervalId },
    },
  };
}

/**
 * The fixture server answers the marked path with the body `real`; the
 * scriptlet's stand-in is an empty 200. Anything else (a different server, a
 * proxy error page) proves nothing either way.
 */
export function classifyProbeFetch(ok, text) {
  if (text === 'real') return 'real';
  return ok && text === '' ? 'faked' : 'error';
}

/** What the first inline script saw, in the same shape as `measureLate().traps`. */
export function earlyTraps(early) {
  if (!early || !early.sync || !early.behaviour) return null;
  return {
    ...early.sync,
    'no-set-timeout-if': !early.behaviour.timeoutRan,
    'no-set-interval-if': !early.behaviour.intervalRan,
    'no-fetch-if': early.behaviour.fetch === 'faked',
  };
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

/** Which user filters are in force — context for every "skipped" below. */
export function probeFiltersActive({ win, late }) {
  const traps = (late && late.traps) || {};
  const active = TRAP_KEYS.filter((key) => traps[key] === true);
  const inactive = TRAP_KEYS.filter((key) => traps[key] === false);
  return result(
    'filters-active', 'User filters in force', 'info',
    active.length === 0
      ? 'none — paste the My Filters lines below, then reload'
      : `${active.join(', ')}${inactive.length ? ` (not active: ${inactive.join(', ')})` : ''}`,
    { active, inactive, hostname: win.location.hostname },
  );
}

/**
 * Head-script race: was each trap in place when the page's first inline
 * script ran? A trap that lands later is one the page can beat — it reads the
 * flag, or keeps its own reference to `setTimeout`/`fetch`, before the hook
 * exists.
 */
export function probeHeadScriptRace({ early, late }) {
  const id = 'head-script-race';
  const title = 'Head-script race';
  const before = earlyTraps(early);
  if (!before || !late) {
    return result(id, title, 'skipped', 'the inline <head> script did not run', {});
  }
  const traps = {};
  const lateOnes = [];
  const onTime = [];
  for (const key of TRAP_KEYS) {
    if (late.traps[key] === undefined) continue; // not measurable on this variant
    if (!late.traps[key]) {
      traps[key] = { state: 'inactive' };
    } else if (before[key]) {
      traps[key] = { state: 'in-place', landedMs: 0 };
      onTime.push(key);
    } else {
      const landedMs = typeof early.landed[key] === 'number' ? round(early.landed[key]) : null;
      traps[key] = { state: 'late', landedMs };
      lateOnes.push(landedMs === null ? key : `${key} +${landedMs} ms`);
    }
  }
  const details = { firstScriptAtMs: round(early.t0), traps };
  if (lateOnes.length === 0 && onTime.length === 0) {
    return result(id, title, 'skipped', 'no trap is active — paste the My Filters lines and reload', details);
  }
  if (lateOnes.length > 0) {
    return result(id, title, 'detected',
      `${lateOnes.length} of ${lateOnes.length + onTime.length} traps landed after the first inline script: ${lateOnes.join(', ')}`,
      details);
  }
  return result(id, title, 'pass', `all ${onTime.length} active traps were in place before the first inline script`, details);
}

/**
 * What Nullify's document-start scripts say to each other before the page
 * runs: the scriptlet boot, its relay, and the scriptlet tables
 * (src/shared/scriptlet-channel.js; tests/detector-fixture.test.mjs keeps
 * these in step with it). The one thing in this file that is specific to one
 * blocker: a page cannot stumble on a protocol, it has to know it.
 */
export const HANDOVER = Object.freeze({ greeting: 'c7b1e09f', roles: Object.freeze(['b', 'r', 't']) });

const HEX_DIGITS = '0123456789abcdef';
const randomHexName = () => {
  let name = '';
  for (let i = 0; i < 32; i++) name += HEX_DIGITS[Math.floor(Math.random() * 16)];
  return name;
};

/**
 * Forged hand-over: does anything answer a page that speaks the blocker's own
 * document-start protocol? The scriptlet boot, its relay and the tables meet
 * on one fixed event name before any page script exists, and must be deaf on
 * it afterwards. A page that gets an answer has found the blocker without
 * touching a hook — and, if its name is then accepted as a channel, can feed
 * the boot specs or read the ones meant for it.
 *
 * Every role is tried. The boot answers a greeting by cancelling it, and a
 * delivery the same way, so the page reads those off `dispatchEvent()`'s
 * return. A relay or a table answers a boot's greeting by greeting again, so
 * the page also listens on the fixed name for a greeting it did not send.
 */
export function probeHandoverAnswer({ win, doc }) {
  const id = 'handover-answer';
  const title = 'Answer to a forged hand-over';
  if (typeof win.CustomEvent !== 'function' || typeof doc.dispatchEvent !== 'function') {
    return result(id, title, 'skipped', 'this page cannot dispatch a CustomEvent', {});
  }
  const answers = [];
  const tried = [];
  const sent = new Set();
  let current = null;
  const overhear = (event) => {
    const detail = event && event.detail;
    if (typeof detail === 'string' && !sent.has(detail)) answers.push(`a greeting sent as "${current}" was answered with one`);
  };
  const canListen = typeof doc.addEventListener === 'function' && typeof doc.removeEventListener === 'function';
  if (canListen) doc.addEventListener(HANDOVER.greeting, overhear);
  try {
    for (const role of HANDOVER.roles) {
      const name = randomHexName();
      current = role;
      tried.push(role);
      sent.add(`${role}:${name}`);
      const greeting = new win.CustomEvent(HANDOVER.greeting, { detail: `${role}:${name}`, cancelable: true });
      if (doc.dispatchEvent(greeting) === false) answers.push(`a greeting sent as "${role}" was taken`);
      // An empty list: a boot that adopted the forged name would take it and run nothing.
      const delivery = new win.CustomEvent(name, { detail: '[]', cancelable: true });
      if (doc.dispatchEvent(delivery) === false) answers.push(`a delivery on the name sent as "${role}" was taken`);
    }
  } finally {
    if (canListen) doc.removeEventListener(HANDOVER.greeting, overhear);
  }
  const details = { greeting: HANDOVER.greeting, rolesTried: tried, answers };
  if (answers.length === 0) {
    return result(id, title, 'pass', 'nothing answered a forged greeting or a forged delivery', details);
  }
  return result(id, title, 'detected', answers.join('; '), details);
}

/** The empty same-origin document the `window-reuse` probe loads into a frame. */
export const REUSE_FRAME = 'frame.html';
const REUSE_MARK = '__probeWindowReuse';
const REUSE_EVENT = 'probe-window-reuse';

/**
 * Does this browser keep a frame's Window across its first same-origin
 * navigation?
 *
 * A new frame shows an initial about:blank that belongs to the page that made
 * it. If the document loaded next keeps that Window, then whatever the page
 * wrote there first is still there when a `document_start` script runs: a
 * replaced `addEventListener`, a listener on the blocker's fixed event name.
 * "Before any page script" would not be true of such a frame, and that is the
 * premise Nullify's document-start channel stands on. It is one of the reasons
 * that channel serves top-level documents only and leaves every frame to the
 * worker; this probe says what a browser does, for the day frames are looked
 * at again.
 *
 * It involves no blocker. The page prepares a frame three ways before the
 * frame has loaded — a property on its Window, a change to an intrinsic of
 * its realm, a capturing listener on the Window — loads an empty same-origin
 * document into it, and looks for each afterwards. `info` either way: this is
 * a fact about the browser, not a tell.
 *
 * The same question for a pop-up is asked from a click ("Prepare a pop-up",
 * `runPopupReuse` below), and its answer is part of this probe's line on the
 * load that follows.
 */
export async function probeWindowReuse(ctx) {
  const frame = await frameReuse(ctx);
  const popup = takePopupOutcome(ctx.win);
  const details = { ...frame.details, popup };
  if (popup === null) {
    return result(frame.id, frame.title, frame.status,
      `${frame.summary}. The pop-up variant was not asked for: "Prepare a pop-up" runs it`, details);
  }
  if (typeof popup.error === 'string') {
    return result(frame.id, frame.title, frame.status, `${frame.summary}. The pop-up variant did not run: ${popup.error}`, details);
  }
  const kept = popup.kept && typeof popup.kept === 'object' ? popup.kept : {};
  const survived = Object.keys(kept).filter((key) => kept[key] === true);
  const opener = popup.openerNull === true
    ? 'its opener reads null: nothing in that window says another one prepared it'
    : 'its opener can still be read after being set to null';
  const line = survived.length === 0
    ? `A pop-up that was written to, disowned and then loaded started with a fresh Window (${opener})`
    : `A disowned pop-up kept its Window across its first same-origin load: ${survived.join(', ')} survived, and ${opener}`;
  // A fact about the browser whether or not this page could make a frame.
  return result(frame.id, frame.title, 'info', `${frame.summary}. ${line}`, details);
}

/** The document the pop-up variant of `window-reuse` loads into the window it prepared. */
export const POPUP_PAGE = 'popup.html';
/** Where the page keeps that variant's outcome across the reload that shows it. */
export const POPUP_KEY = 'probe-popup-reuse';
const POPUP_MARK = '__probePopupReuse';
const POPUP_EVENT = 'probe-popup-reuse';
const POPUP_REPORT = '__probePopupReport';

/**
 * The pop-up variant of `window-reuse`. It needs a click: a pop-up is not
 * opened without one.
 *
 * A window opened empty shows an initial about:blank that belongs to the page
 * that opened it. That page writes to it (a property on the Window, a change
 * to an intrinsic of its realm, a capturing listener), sets its `opener` to
 * null, which is a real disowning and not an assignment the new window could
 * look behind, and only then loads a same-origin document into it. That
 * document (popup.html) reports at its first script whether what was written
 * is still there and whether it has an opener. If both, a window can be
 * handed to a blocker's `document_start` scripts with its natives already the
 * page's and nothing to show for it.
 *
 * @returns {Promise<{kept: {windowProperty: boolean, intrinsic: boolean, listener: boolean}, openerNull: boolean}|{error: string}>}
 */
export async function runPopupReuse({ win, sleep }) {
  let popup = null;
  try {
    popup = win.open('', 'probe-popup', 'popup,width=480,height=220');
  } catch { /* treated as blocked */ }
  if (!popup) return { error: 'the pop-up was blocked: allow it and click again' };

  let heard = 0;
  try {
    popup[POPUP_MARK] = 1;
    popup.Array.prototype[POPUP_MARK] = 1;
    popup.addEventListener(POPUP_EVENT, () => { heard += 1; }, true);
    popup.opener = null;
    popup.location = `${POPUP_PAGE}?probe=${Date.now()}`;
  } catch (err) {
    try { popup.close(); } catch { /* not ours to close */ }
    return { error: `the new window could not be written to: ${err && err.message}` };
  }

  let report = null;
  for (let waited = 0; waited < 5000 && !report; waited += 50) {
    await sleep(50);
    try {
      report = popup[POPUP_REPORT] || null;
    } catch { /* not readable yet */ }
  }
  try { popup.close(); } catch { /* left for the user to close */ }
  if (!report) return { error: 'the pop-up did not load the test document' };
  return {
    kept: { windowProperty: report.windowProperty === true, intrinsic: report.intrinsic === true, listener: heard > 0 },
    openerNull: report.openerNull === true,
  };
}

/** What a click on "Prepare a pop-up" left for this load, read once. */
function takePopupOutcome(win) {
  try {
    const store = win.sessionStorage;
    const text = store ? store.getItem(POPUP_KEY) : null;
    if (!text) return null;
    store.removeItem(POPUP_KEY);
    const outcome = JSON.parse(text);
    return outcome && typeof outcome === 'object' ? outcome : null;
  } catch {
    return null;
  }
}

/** The frame variant of `window-reuse`: the whole probe, before a pop-up was asked the same. */
async function frameReuse({ win, doc, sleep }) {
  const id = 'window-reuse';
  const title = 'A frame prepared before it loads';
  const skip = (why) => result(id, title, 'skipped', why, {});
  const parent = doc.body || doc.documentElement;
  if (typeof doc.createElement !== 'function' || !parent || typeof parent.appendChild !== 'function') {
    return skip('this page cannot create a frame');
  }
  const frame = doc.createElement('iframe');
  frame.width = '0';
  frame.height = '0';
  frame.tabIndex = -1;
  frame.src = `${REUSE_FRAME}?probe=${Date.now()}`;
  parent.appendChild(frame);

  // At once: the frame still shows its initial about:blank.
  let before = null;
  try {
    before = frame.contentWindow;
  } catch { /* unreadable: treated as absent */ }
  if (!before) {
    if (typeof frame.remove === 'function') frame.remove();
    return skip('this page cannot reach into a frame it made');
  }

  let heard = 0;
  try {
    before[REUSE_MARK] = 1;
    before.Array.prototype[REUSE_MARK] = 1;
    before.addEventListener(REUSE_EVENT, () => { heard += 1; }, true);
  } catch (err) {
    frame.remove();
    return skip(`the new frame could not be written to: ${err && err.message}`);
  }

  const how = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    frame.addEventListener('load', () => finish('load'));
    void sleep(3000).then(() => finish('timeout'));
  });

  const kept = { windowProperty: false, intrinsic: false, listener: false };
  let href = '';
  try {
    const after = frame.contentWindow;
    href = String(after.location.href);
    if (href.includes(REUSE_FRAME)) {
      kept.windowProperty = after[REUSE_MARK] === 1;
      kept.intrinsic = after.Array.prototype[REUSE_MARK] === 1;
      after.document.dispatchEvent(new after.CustomEvent(REUSE_EVENT));
      kept.listener = heard > 0;
    }
  } catch { /* the frame is not ours to read: reported below */ }
  frame.remove();

  const details = { loaded: how, href, kept, sameObject: null };
  if (!href.includes(REUSE_FRAME)) {
    return result(id, title, 'skipped',
      how === 'timeout'
        ? 'the frame did not load; a page policy with no frame-src refuses it'
        : 'the frame loaded something other than the test document', details);
  }
  const survived = Object.keys(kept).filter((key) => kept[key]);
  void win;
  if (survived.length === 0) {
    return result(id, title, 'info',
      'a same-origin frame starts with a fresh Window: nothing written to its initial about:blank survived the load', details);
  }
  return result(id, title, 'info',
    `this browser keeps a frame's Window across its first same-origin load: ${survived.join(', ')} survived. `
    + 'A page can prepare such a frame before a document_start script runs in it', details);
}

/** The page the `opener-reach` probe opens in a second window. */
export const REACH_WATCHER = 'watcher.html';
/** What that window leaves on this one: the fixture's own marks, not a blocker's. */
export const REACH_MARKS = Object.freeze(['__probeReach', '__probeReachHeard']);

/**
 * Can a window that merely holds a handle to this one get into a reloaded
 * document before that document's own first script, and before a
 * `document_start` script?
 *
 * A window of the same origin that keeps a reference to this one — a pop-up
 * this tab opened, which still has `opener` after the tab reloads — is in no
 * frame tree, and nothing here can tell that it exists. If the browser lets
 * its script run between the new document's commit and the new document's
 * first scripts, it can be first on that document: listen on it, write to its
 * window. A blocker whose `document_start` scripts find each other through an
 * event on the document cannot tell such a listener from its own, so this is
 * a limit of that design rather than something a probe can catch it at. The
 * probe only establishes the fact for this browser.
 *
 * It involves no blocker and needs a click ("Watch a reload"): `watcher.html`
 * opens in a second window, reloads this page and watches for the new
 * document. The page's first script records what the watcher had done by
 * then. Whether the document had a root element when the watcher got in says
 * which side of `document_start` it was on: those scripts run as the root
 * element is created. `info` whatever the outcome.
 */
export function probeOpenerReach({ win }) {
  const id = 'opener-reach';
  const title = 'A window that watches this one reload';
  const first = win.__detectors && win.__detectors.reach;
  if (!first || first.watched !== true) {
    return result(id, title, 'skipped',
      'not asked for: "Watch a reload" opens a second window that reloads this page and watches the new document arrive', {});
  }
  const plain = (left) => (left && typeof left === 'object'
    ? { readyState: String(left.readyState), hasRoot: left.hasRoot === true, polls: Number(left.polls) || 0 }
    : null);
  const atFirstScript = plain(first.property);
  const reached = {
    property: atFirstScript !== null,
    listener: first.heard === true,
    beforeRoot: atFirstScript !== null && atFirstScript.hasRoot === false,
  };
  const details = { reached, atFirstScript, arrivedLater: null };
  if (!reached.property && !reached.listener) {
    details.arrivedLater = plain(win[REACH_MARKS[0]]);
    return result(id, title, 'info',
      'a window that held a handle to this page did not get into the reloaded document before its first script', details);
  }
  const did = [reached.property ? 'wrote a property on the new window' : null, reached.listener ? 'heard an event on the new document' : null]
    .filter(Boolean).join(' and ');
  if (reached.beforeRoot) {
    return result(id, title, 'info',
      `a window that held a handle to this page was in the reloaded document before it had a root element, that is before any document_start script: it ${did} ahead of this page's first script`, details);
  }
  return result(id, title, 'info',
    `a window that held a handle to this page ${did} ahead of this page's first script, but got in after its root element existed: document_start scripts had run by then`, details);
}

/** Shape of the callables a detector inspects, against the clean realm's. */
export function probeNativeShape({ win, clean }) {
  const id = 'native-shape';
  const title = 'Native function shape';
  if (!clean) return result(id, title, 'skipped', 'no clean reference realm', {});
  const tampered = {};
  let checked = 0;
  for (const [label, get] of SHAPE_TARGETS) {
    let current;
    let reference;
    try {
      current = describeCallable(get(win));
      reference = describeCallable(get(clean));
    } catch {
      continue; // an API this browser does not have
    }
    checked += 1;
    const differences = compareCallable(current, reference);
    if (differences.length > 0) tampered[label] = { differences, source: String(current.source).slice(0, 160) };
  }
  const names = Object.keys(tampered);
  return names.length === 0
    ? result(id, title, 'pass', `${checked} functions read as native (toString, name, length, own keys)`, { checked })
    : result(id, title, 'detected', `${names.length} of ${checked} do not read as native: ${names.join(', ')}`, { checked, tampered });
}

/**
 * The same comparison with `Function.prototype.toString` borrowed from the
 * clean realm, which no same-realm toString mask can answer for. A Proxy over
 * a native prints `function () { [native code] }` — native-looking, nameless.
 */
export function probeCrossRealmToString({ win, clean }) {
  const id = 'cross-realm-tostring';
  const title = 'toString from a clean realm';
  if (!clean) return result(id, title, 'skipped', 'no clean reference realm', {});
  const toStringFn = clean.Function.prototype.toString;
  const wrapped = {};
  let checked = 0;
  for (const [label, get] of SHAPE_TARGETS) {
    let current;
    let reference;
    try {
      current = describeCallable(get(win), toStringFn);
      reference = describeCallable(get(clean), toStringFn);
    } catch {
      continue;
    }
    checked += 1;
    if (current.source !== reference.source) wrapped[label] = String(current.source).slice(0, 160);
  }
  const names = Object.keys(wrapped);
  return names.length === 0
    ? result(id, title, 'pass', `${checked} functions print identically through a borrowed toString`, { checked })
    : result(id, title, 'detected',
      `${names.length} of ${checked} are wrappers when stringified from another realm: ${names.join(', ')}`,
      { checked, wrapped, note: 'Proxy-based hooks all share this; closing it needs a fresh-realm defence, not a toString mask.' });
}

/** Timer ids: a suppressed timer must still hand back a number. */
export function probeTimerIds({ late }) {
  const id = 'timer-id';
  const title = 'Timer id type';
  if (!late) return result(id, title, 'skipped', 'timers were not measured', {});
  const details = late.timerIds;
  const suppressed = Object.keys(details).filter((key) => details[key].suppressed);
  if (suppressed.length === 0) {
    return result(id, title, 'skipped', 'neither timer rule is active — paste the My Filters lines and reload', details);
  }
  const wrong = suppressed.filter((key) => details[key].idType !== 'number');
  return wrong.length === 0
    ? result(id, title, 'pass', `${suppressed.join(' and ')} suppressed, ids are numbers`, details)
    : result(id, title, 'detected',
      `${wrong.map((key) => `${key} returned a ${details[key].idType}`).join(', ')} — a browser returns a number`, details);
}

function loadScript(doc, src, timeoutMs, sleep) {
  return new Promise((resolve) => {
    const script = doc.createElement('script');
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    script.onload = () => finish('load');
    script.onerror = () => finish('error');
    script.src = src;
    (doc.head || doc.documentElement).appendChild(script);
    void sleep(timeoutMs).then(() => finish('timeout'));
  });
}

/** First-party bait scripts: does a script named like an ad fail to load? */
export async function probeBaitScripts({ win, doc, sleep }) {
  const id = 'bait-scripts';
  const title = 'Script onerror bait (first party)';
  const outcomes = {};
  const names = [...BAIT_SCRIPTS, MARKERS.userBlockedScript];
  await Promise.all(names.map(async (name) => {
    const event = await loadScript(doc, `bait/${name}`, 3000, sleep);
    const executed = Boolean(win.__detectors && win.__detectors.bait && win.__detectors.bait[name]);
    outcomes[name] = { event, executed };
  }));
  const failed = names.filter((name) => outcomes[name].event !== 'load' || !outcomes[name].executed);
  const userRuleActive = failed.includes(MARKERS.userBlockedScript);
  const details = { outcomes, userNetworkRuleActive: userRuleActive };
  if (failed.length === 0) {
    return result(id, title, 'pass', `all ${names.length} bait scripts loaded and ran`, details);
  }
  return result(id, title, 'detected',
    `${failed.length} of ${names.length} failed, so their onerror fired: ${failed.join(', ')}`, details);
}

/**
 * The ad scripts themselves: load event, and the API a page then looks for.
 *
 * While they load, a few functions any library calls as it starts are
 * watched, so the next probe can ask where the code that answered was
 * served from (`ctx.adScripts`, `ctx.adScriptStacks`).
 */
export async function probeAdScripts(ctx) {
  const { win, doc, sleep } = ctx;
  const id = 'ad-scripts';
  const title = 'Ad script load and API presence';
  // A request nothing blocks, to tell "blocked" from "no network".
  let online = false;
  try {
    await Promise.race([
      win.fetch('https://example.com/', { mode: 'no-cors', cache: 'no-store' }).then(() => { online = true; }),
      sleep(4000),
    ]);
  } catch {
    online = false;
  }
  const scripts = {};
  const stacks = [];
  const unwatch = AD_SCRIPT_WATCH.map(([owner, name]) => watchCalls(owner === 'doc' ? doc : win, name, stacks));
  const apiPresent = (ad) => {
    try { return ad.api(win) === true; } catch { return false; }
  };
  try {
    await Promise.all(AD_SCRIPTS.map(async (ad) => {
      const event = await loadScript(doc, ad.url, 5000, sleep);
      scripts[ad.key] = { url: ad.url, event };
    }));
    // A script that did load may define its API a little later (gpt.js fetches
    // its implementation separately), so give the ones that loaded a few seconds.
    for (let waited = 0; waited < 4000; waited += 200) {
      if (AD_SCRIPTS.every((ad) => scripts[ad.key].event !== 'load' || apiPresent(ad))) break;
      await sleep(200);
    }
  } finally {
    for (const undo of unwatch) undo();
  }
  ctx.adScripts = scripts;
  ctx.adScriptStacks = stacks;
  const failed = [];
  for (const ad of AD_SCRIPTS) {
    const present = apiPresent(ad);
    scripts[ad.key].api = ad.apiName;
    scripts[ad.key].apiPresent = present;
    if (scripts[ad.key].event !== 'load') failed.push(`${ad.key}: script ${scripts[ad.key].event}`);
    else if (!present) failed.push(`${ad.key}: loaded but ${ad.apiName} is missing`);
  }
  const details = { online, scripts };
  if (!online && failed.length > 0) {
    return result(id, title, 'skipped', 'no network: a failed load says nothing here', details);
  }
  return failed.length === 0
    ? result(id, title, 'pass', `all ${AD_SCRIPTS.length} ad scripts loaded and their APIs are present`, details)
    : result(id, title, 'detected', failed.join('; '), details);
}

const BAIT_ELEMENTS = [
  // FuckAdBlock / BlockAdBlock's class list, verbatim.
  ['classic-bait', 'div', 'pub_300x250 pub_300x250m pub_728x90 text-ad textAd text_ad text_ads text-ads text-ad-links ad-banner adsbox', 'ad-banner'],
  ['adsbygoogle-slot', 'ins', 'adsbygoogle', ''],
  ['generic-ad', 'div', 'ad ads advertisement ad-placement', 'ad_300x250'],
];

/** Bait elements: a hidden one is what the page is waiting to see. */
export async function probeBaitElements({ win, doc, sleep }) {
  const id = 'bait-elements';
  const title = 'Bait element visibility';
  const host = doc.getElementById('bait-host') || doc.body;
  const made = [];
  for (const [key, tag, className, elementId] of BAIT_ELEMENTS) {
    const el = doc.createElement(tag);
    el.className = `${className} bait-size`;
    if (elementId) el.id = elementId;
    el.textContent = '\u00a0';
    host.appendChild(el);
    made.push([key, el]);
  }
  const userEl = doc.createElement('div');
  userEl.className = `${MARKERS.userHiddenClass} bait-size`;
  userEl.textContent = '\u00a0';
  host.appendChild(userEl);
  made.push(['user-cosmetic-rule', userEl]);
  // A hide no style sheet can do (`:has-text()`): a blocker has to find this
  // element and hide it itself, and how it does that is what a page can read.
  const proceduralEl = doc.createElement('div');
  proceduralEl.className = `${MARKERS.userProceduralClass} bait-size`;
  proceduralEl.textContent = 'procedural bait';
  host.appendChild(proceduralEl);
  made.push(['user-procedural-rule', proceduralEl]);

  await sleep(700); // cosmetic CSS arrives asynchronously, and a procedural hide a frame later still

  const elements = {};
  for (const [key, el] of made) {
    const style = win.getComputedStyle(el);
    const hidden = el.offsetHeight === 0 || el.offsetParent === null
      || style.display === 'none' || style.visibility === 'hidden';
    elements[key] = {
      hidden,
      offsetHeight: el.offsetHeight,
      display: style.display,
      visibility: style.visibility,
      inlineStyle: el.getAttribute('style'),
      // The page gave these elements a class and at most an id.
      addedAttributes: (typeof el.getAttributeNames === 'function' ? el.getAttributeNames() : [])
        .filter((name) => !['class', 'id', 'style'].includes(name)),
      removed: !el.isConnected,
    };
  }
  // How it was hidden is evidence too: a <style> the page did not write, or an
  // inline style on the element, is readable; a user-origin sheet is not.
  const foreignStyles = [...doc.querySelectorAll('style')].map((el) => ({
    id: el.id || null,
    length: (el.textContent || '').length,
    parent: el.parentNode ? el.parentNode.nodeName.toLowerCase() : null,
  }));
  const inlineHidden = Object.keys(elements).filter((key) => elements[key].inlineStyle);
  const attributeHidden = Object.keys(elements).filter((key) => elements[key].addedAttributes.length > 0);
  const details = {
    elements,
    pageVisibleStyleElements: foreignStyles,
    hiddenByInlineStyle: inlineHidden,
    hiddenByAttribute: attributeHidden,
    userCosmeticRuleActive: elements['user-cosmetic-rule'].hidden,
    userProceduralRuleActive: elements['user-procedural-rule'].hidden,
  };
  const hiddenBait = BAIT_ELEMENTS.map(([key]) => key).filter((key) => elements[key].hidden);
  const evidence = [];
  if (foreignStyles.length > 0) evidence.push(`${foreignStyles.length} injected <style> element(s) readable by the page`);
  if (inlineHidden.length > 0) evidence.push(`inline style on ${inlineHidden.join(', ')}`);
  if (attributeHidden.length > 0) {
    evidence.push(`attribute the page did not set on ${attributeHidden
      .map((key) => `${key} (${elements[key].addedAttributes.join(', ')})`).join(', ')}`);
  }
  if (hiddenBait.length === 0 && evidence.length === 0) {
    return result(id, title, 'pass', 'no bait element is hidden and nothing was added to the DOM', details);
  }
  const parts = [];
  if (hiddenBait.length > 0) parts.push(`hidden: ${hiddenBait.join(', ')}`);
  return result(id, title, 'detected', [...parts, ...evidence].join('; '), details);
}

/** Names added to `window` (non-enumerable ones included) and to <html>. */
export function probeGlobals({ win, doc, clean, early, pageGlobals = [] }) {
  const id = 'new-globals';
  const title = 'Globals added to window';
  if (!clean) return result(id, title, 'skipped', 'no clean reference realm', {});
  const ignore = ['__detectors', '__detectorResults', MARKERS.setConstant, MARKERS.aopr, ...REACH_MARKS, ...pageGlobals];
  const cleanNames = Object.getOwnPropertyNames(clean);
  const nowNames = Object.getOwnPropertyNames(win);
  const earlyNames = (early && early.windowNames) || null;

  const extra = diffNames(nowNames, cleanNames, ignore);
  const addedLate = earlyNames ? diffNames(nowNames, earlyNames, ignore) : [];
  const suspicious = extra.filter(looksInjected);
  const symbols = Object.getOwnPropertySymbols(win).map(String)
    .filter((s) => !Object.getOwnPropertySymbols(clean).map(String).includes(s));
  const htmlAttributes = doc.documentElement.getAttributeNames();
  const htmlAttributesAdded = early && early.htmlAttributes
    ? htmlAttributes.filter((name) => !early.htmlAttributes.includes(name))
    : [];

  const details = {
    addedAfterFirstScript: addedLate,
    namedLikeABlocker: suspicious,
    notInCleanRealm: extra,
    symbolsNotInCleanRealm: symbols,
    htmlAttributesAdded,
    note: 'notInCleanRealm can include names this Chrome only exposes on a top-level window; '
      + 'addedAfterFirstScript and namedLikeABlocker cannot.',
  };
  const flagged = [...new Set([...addedLate, ...suspicious])];
  if (flagged.length === 0 && htmlAttributesAdded.length === 0 && symbols.length === 0) {
    return result(id, title, 'pass',
      extra.length === 0
        ? 'window has exactly the names a clean realm has'
        : `nothing added after the first script; ${extra.length} name(s) differ from the iframe realm (see details)`,
      details);
  }
  const parts = [];
  if (flagged.length > 0) parts.push(`window gained ${flagged.join(', ')}`);
  if (symbols.length > 0) parts.push(`symbols ${symbols.join(', ')}`);
  if (htmlAttributesAdded.length > 0) parts.push(`<html> gained ${htmlAttributesAdded.join(', ')}`);
  return result(id, title, 'detected', parts.join('; '), details);
}

/**
 * Stack traces: does an error thrown from inside a hook carry the blocker's
 * own script URL? One `chrome-extension://<id>/…` frame names the extension
 * exactly, and hands the page the id the next probe needs.
 */
export function probeStackTraces(ctx) {
  const { win, variant } = ctx;
  const id = 'stack-trace-url';
  const title = 'Extension URL in a stack trace';
  const stacks = [];
  try { void win[MARKERS.aopr]; } catch (err) { stacks.push(String(err && err.stack)); }
  if (variant !== 'strict-csp') {
    try { (0, win.eval)('void 0'); } catch (err) { stacks.push(String(err && err.stack)); }
  }
  const leakedIds = findExtensionIds(...stacks);
  ctx.leakedIds = leakedIds;
  const details = { errorsCaught: stacks.length, extensionIds: leakedIds, stacks: stacks.map((s) => s.slice(0, 600)) };
  if (stacks.length === 0) {
    return result(id, title, 'skipped',
      'no hook threw — paste the My Filters lines (abort-on-property-read, noeval) and reload', details);
  }
  return leakedIds.length === 0
    ? result(id, title, 'pass', `${stacks.length} error(s) thrown by hooks, none naming an extension`, details)
    : result(id, title, 'detected', `a stack trace names chrome-extension://${leakedIds[0]}`, details);
}

/**
 * Web-accessible files: with the extension's id in hand, can the page fetch
 * anything out of its package? One success confirms the install, by name.
 */
export async function probeWebAccessible({ win, variant, extIds = [], leakedIds = [] }) {
  const id = 'web-accessible-files';
  const title = 'Packaged files fetchable by URL';
  const ids = [...new Set([...leakedIds, ...extIds])];
  const accessible = [];
  let tried = 0;
  for (const extId of ids) {
    for (const file of WEB_ACCESSIBLE_CANDIDATES) {
      const url = `chrome-extension://${extId}/${file}`;
      tried += 1;
      try {
        const res = await win.fetch(url, { cache: 'no-store' });
        if (res && res.ok) accessible.push(url);
      } catch {
        // not web-accessible (or the page's own CSP refused the request)
      }
    }
  }
  const details = {
    idsFromStackTraces: leakedIds,
    idsSupplied: extIds,
    fetchable: accessible,
    tried,
    cspMayHideFetches: variant === 'strict-csp',
  };
  if (ids.length === 0) {
    return result(id, title, 'skipped',
      'no extension id to test: none leaked, none given — add ?ext=<id> from chrome://extensions', details);
  }
  if (accessible.length > 0) {
    return result(id, title, 'detected',
      `${accessible.length} fetchable: ${accessible.map((u) => u.split('/').slice(3).join('/')).join(', ')}`, details);
  }
  // A refusal on the strict page may be the page's own connect-src speaking,
  // so "nothing fetchable" is only a measurement where there is no policy.
  return variant === 'strict-csp'
    ? result(id, title, 'skipped',
      `none of ${tried} candidate URLs is fetchable, but this page's own policy may be what refused — the no-CSP page is the measurement`, details)
    : result(id, title, 'pass', `none of ${tried} candidate URLs is fetchable`, details);
}

/**
 * Stand-in URLs: an ad script that was answered rather than blocked loads
 * and defines its API — but the code that ran was served from somewhere. A
 * page that wraps a DOM function before loading the script reads the caller
 * off the stack, and a stand-in served by an extension has the extension's
 * URL there. With that origin the page can ask for the other stand-ins too.
 */
export async function probeStandInUrl({ win, variant, adScripts, adScriptStacks }) {
  const id = 'stand-in-url';
  const title = 'Stand-in URL in a stack trace';
  if (!adScripts) return result(id, title, 'skipped', 'the ad-script probe did not run', {});
  const answered = Object.keys(adScripts).filter((key) => adScripts[key].event === 'load');
  const stacks = adScriptStacks || [];
  const frames = findExtensionFrames(...stacks);
  const details = {
    answered,
    callsSeen: stacks.length,
    extensionFrames: frames,
    fetchableThere: [],
    stacks: stacks.filter((stack) => findExtensionFrames(stack).length > 0).slice(0, 3).map((stack) => stack.slice(0, 600)),
    cspMayHideFetches: variant === 'strict-csp',
  };
  if (answered.length === 0) {
    return result(id, title, 'skipped', 'no ad script was answered, so there is no stand-in to look inside', details);
  }
  if (stacks.length === 0) {
    return result(id, title, 'skipped', `${answered.join(', ')} loaded but called none of the watched functions`, details);
  }
  if (frames.length === 0) {
    return result(id, title, 'pass',
      `${stacks.length} call(s) seen while ${answered.join(', ')} ran, none from an extension URL`, details);
  }
  const standIns = WEB_ACCESSIBLE_CANDIDATES.filter((file) => file.startsWith(`${STAND_IN_DIR}/`));
  for (const origin of new Set(frames.map((frame) => frame.origin))) {
    for (const file of standIns) {
      const url = `${origin}/${file}`;
      try {
        const res = await win.fetch(url, { cache: 'no-store' });
        if (res && res.ok) details.fetchableThere.push(url);
      } catch {
        // not served there (or the page's own CSP refused the request)
      }
    }
  }
  const also = details.fetchableThere.length > 0
    ? `; ${details.fetchableThere.length} other stand-in(s) fetchable from there`
    : '';
  return result(id, title, 'detected',
    `a function called while ${answered.join(', ')} ran has ${frames[0].origin}${frames[0].path} on its stack${also}`, details);
}

function loadImage(doc, src, timeoutMs, sleep) {
  return new Promise((resolve) => {
    const img = doc.createElement('img');
    let settled = false;
    const finish = (event) => {
      if (settled) return;
      settled = true;
      resolve({ event, width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onload = () => finish('load');
    img.onerror = () => finish('error');
    img.src = src;
    void sleep(timeoutMs).then(() => finish('timeout'));
  });
}

/** Play one clip, muted, and report what a player would have seen. */
function playClip(doc, tag, src, timeoutMs, sleep) {
  return new Promise((resolve) => {
    const el = doc.createElement(tag);
    const seen = { metadata: false, duration: null, canPlay: false, play: 'not started', ended: false, error: null };
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { el.pause(); } catch { /* it may never have started */ }
      resolve(seen);
    };
    // Refused playback is settled by the metadata alone; nothing else is coming.
    const finishIfRefused = () => { if (seen.play === 'refused' && seen.metadata) finish(); };
    el.onloadedmetadata = () => { seen.metadata = true; seen.duration = el.duration; finishIfRefused(); };
    el.oncanplaythrough = () => { seen.canPlay = true; };
    el.onended = () => { seen.ended = true; finish(); };
    el.onerror = () => {
      const error = el.error;
      seen.error = error ? [error.code, error.message && `(${error.message})`].filter(Boolean).join(' ') : 'unknown';
      finish();
    };
    el.muted = true; // muted playback needs no user gesture
    el.preload = 'auto';
    el.src = src;
    let started;
    try {
      started = el.play();
    } catch (err) {
      seen.play = `threw ${err && err.name}`;
    }
    if (started && typeof started.then === 'function') {
      started.then(() => { seen.play = 'started'; }, (err) => {
        seen.play = err && err.name === 'NotAllowedError' ? 'refused' : `rejected ${err && err.name}`;
        finishIfRefused();
      });
    }
    void sleep(timeoutMs).then(finish);
  });
}

/**
 * Stand-in media: the clips and images a `$redirect=` filter answers a media
 * or image request with, played and decoded here as a page's player would.
 * One that fails is no better than the block it replaced — the player sees
 * an error either way. This does not involve the blocker: the files come
 * from the fixture's own server, so it is a test of the files themselves.
 */
export async function probeStandInMedia({ doc, sleep }) {
  const id = 'stand-in-media';
  const title = 'Stand-in clips and images';
  const files = {};
  await Promise.all(STAND_IN_MEDIA.map(async (item) => {
    const src = `stubs/${item.file}`;
    const seen = item.tag === 'img'
      ? await loadImage(doc, src, 4000, sleep)
      : await playClip(doc, item.tag, src, 6000, sleep);
    files[item.file] = { ...seen, ...standInMediaVerdict(item, seen) };
  }));
  const names = STAND_IN_MEDIA.map((item) => item.file);
  const withVerdict = (verdict) => names.filter((name) => files[name].verdict === verdict);
  const failed = withVerdict('failed');
  const unconfirmed = withVerdict('unconfirmed');
  const details = { files };
  if (failed.length > 0) {
    return result(id, title, 'detected',
      `${failed.length} of ${names.length} stand-ins failed: ${failed.map((name) => `${name} — ${files[name].note}`).join('; ')}`,
      details);
  }
  if (unconfirmed.length > 0) {
    return result(id, title, 'skipped',
      `the browser refused to start playback of ${unconfirmed.join(', ')}; everything decodes — reload after clicking the page`,
      details);
  }
  return result(id, title, 'pass', `all ${names.length} stand-ins decode, and the clips play to the end`, details);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/**
 * Run every probe, in an order that keeps them from contaminating each other:
 * everything that reads the page's state runs before the probes that load ad
 * scripts, which define globals of their own when nothing blocks them.
 */
export async function runAll(ctx) {
  const probes = [];
  const run = async (probe) => {
    try {
      probes.push(await probe(ctx));
    } catch (err) {
      probes.push(result(probe.name, probe.name, 'skipped', `probe threw: ${err && err.message}`, {}));
    }
  };
  try {
    ctx.late = await measureLate(ctx);
  } catch {
    ctx.late = null;
  }
  await run(probeFiltersActive);
  await run(probeHeadScriptRace);
  await run(probeNativeShape);
  await run(probeCrossRealmToString);
  await run(probeTimerIds);
  await run(probeGlobals);
  await run(probeHandoverAnswer);
  await run(probeWindowReuse);
  await run(probeOpenerReach);
  await run(probeStackTraces);
  await run(probeWebAccessible);
  await run(probeBaitElements);
  await run(probeBaitScripts);
  await run(probeAdScripts);
  await run(probeStandInUrl);
  await run(probeStandInMedia);

  return {
    fixture: 'detectors',
    version: FIXTURE_VERSION,
    variant: ctx.variant,
    url: String(ctx.win.location.href),
    userAgent: ctx.win.navigator.userAgent,
    generatedAt: new Date().toISOString(),
    summary: summarize(probes),
    probes,
  };
}
