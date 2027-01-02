import { ABORT_MESSAGE, initPattern } from './shared-utils.js';
import {
  acceptsHooks, safeExec, safeIncludes, safeSlice, safeStartsWith, safeTestPattern, safeTrim,
} from './call-hooks.js';

// Taken as the bundle loads, before any rule runs: a page, or a rule, can
// replace every one of these afterwards, and reading a stack must go through
// none of the replacements (call-hooks.js says why at length).
const ReflectApply = Reflect.apply;
const ErrorCtor = Error;
const URLCtor = typeof URL === 'function' ? URL : null;
const urlHash = URLCtor === null ? undefined : Object.getOwnPropertyDescriptor(URLCtor.prototype, 'hash');
const urlHref = URLCtor === null ? undefined : Object.getOwnPropertyDescriptor(URLCtor.prototype, 'href');
const getOwnDescriptor = Reflect.getOwnPropertyDescriptor;
const defineProperty = Reflect.defineProperty;
const deleteProperty = Reflect.deleteProperty;
const createObject = Object.create;
const hasOwn = Object.prototype.hasOwnProperty;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapClear = Map.prototype.clear;

// Private to this file. `LINES` is stateful, and is used from start to end
// inside `normalize`, which runs no code but the engine's.
const LINES = /[^\n\r]+/g;
const FRAME = /(.*?@)?(\S+)(:\d+):\d+\)?$/;

// What a stack normalises to depends on its text and on the document's URL,
// and on nothing else; and a trapped property is touched from the same few
// places over and over. So a reading is kept, by stack text. Bounded: when the
// store is full it is emptied.
const STACK_CACHE_LIMIT = 64;
const stackCache = new Map();
let stackCacheSize = 0;
let stackCacheHits = 0;
let stackCacheMisses = 0;
// The document's URL, and what it is without its fragment: worked out again
// only when the URL has changed.
let seenHref = null;
let seenDocHref = '';

/** For the tests: how the store stands. */
export function stackCacheStats() {
  return { size: stackCacheSize, limit: STACK_CACHE_LIMIT, hits: stackCacheHits, misses: stackCacheMisses };
}

/**
 * abort-on-stack-trace.js — Abort when a property is touched from a call stack
 * matching a needle. uBO: `abort-on-stack-trace` / `aost`.
 *
 * @param {string} chain  - Property path to trap.
 * @param {string} needle - Matched against the **normalised** stack. A leading
 *                          `!` inverts the match.
 */
export function abortOnStackTrace(chain, needle) {
  if (typeof chain !== 'string' || chain === '') return;
  if (!needle) return;
  const needleDetails = initPattern(needle, { canNegate: true });
  makeProxy(window, chain, needleDetails);
}

/**
 * Normalise `Error().stack` into uBO's token stream:
 *
 *   `stackDepth:N\tfn url:row:1\tfn url:row:1…`
 *
 * §5.26: the raw stack was matched before, so the 35 corpus rules written
 * against uBO's synthesized frame names — `inlineScript` for a frame whose URL
 * is the document itself, `injectedScript` for `<anonymous>` — plus the
 * `stackDepth:N` prefix could never match: nothing in a V8 stack string spells
 * either token.
 */
export function normalizeStack(rawStack) {
  let text = rawStack;
  if (typeof text !== 'string') {
    // A page can make `stack` anything (Error.prepareStackTrace). It is read
    // as its text; one that refuses to be text is no stack.
    try {
      text = `${rawStack || ''}`;
    } catch {
      text = '';
    }
  }
  const docHref = documentHref();
  const kept = ReflectApply(mapGet, stackCache, [text]);
  if (kept !== undefined && kept.docHref === docHref) {
    stackCacheHits += 1;
    return kept.value;
  }
  stackCacheMisses += 1;
  const value = normalize(text, docHref);
  if (kept === undefined) {
    if (stackCacheSize >= STACK_CACHE_LIMIT) {
      ReflectApply(mapClear, stackCache, []);
      stackCacheSize = 0;
    }
    stackCacheSize += 1;
  }
  ReflectApply(mapSet, stackCache, [text, { docHref, value }]);
  return value;
}

/** The document's URL without its fragment, or '' where there is none to read. */
function documentHref() {
  let href;
  try {
    const location = globalThis.location;
    href = location === undefined || location === null ? undefined : location.href;
  } catch {
    return '';
  }
  if (typeof href !== 'string') return '';
  if (href === seenHref) return seenDocHref;
  let docHref = '';
  try {
    const url = new URLCtor(href);
    ReflectApply(urlHash.set, url, ['']);
    docHref = ReflectApply(urlHref.get, url, []);
  } catch { /* not a URL this can read: no frame is the document's */ }
  seenHref = href;
  seenDocHref = docHref;
  return docHref;
}

/** The token stream for one stack text: primitives in, a string out, and no code but the engine's in between. */
function normalize(text, docHref) {
  let frames = 0;
  let rest = '';
  LINES.lastIndex = 0;
  for (let found = safeExec(LINES, text); found !== null; found = safeExec(LINES, text)) {
    if (safeIncludes(found[0], ABORT_MESSAGE)) continue;
    const line = safeTrim(found[0]);
    const match = safeExec(FRAME, line);
    if (match === null) continue;
    frames += 1;
    // The first frame is the trap's own; its place is taken by the depth.
    if (frames === 1) continue;
    let url = match[2];
    if (safeStartsWith(url, '(')) url = safeSlice(url, 1);
    if (docHref !== '' && url === docHref) {
      url = 'inlineScript';
    } else if (safeStartsWith(url, '<anonymous>')) {
      url = 'injectedScript';
    }
    let fn = match[1] !== undefined ? safeSlice(match[1], 0, -1) : safeTrim(safeSlice(line, 0, match.index));
    if (safeStartsWith(fn, 'at')) fn = safeTrim(safeSlice(fn, 2));
    rest += `\t ${safeTrim(`${fn} ${url}${match[3]}:1`)}`;
  }
  return `stackDepth:${frames - 1}${rest}`;
}

// What a stack read leaves alone, and what it found nothing of.
const LEFT_ALONE = createObject(null);
const NOTHING_THERE = createObject(null);
// The engine's own limit: what a page that never touched it has.
const FRAMES_WANTED = 10;

/**
 * Take one of the two properties of `Error` that the engine consults for a
 * stack out of the page's hands, for the length of one read.
 *
 * `Error.prepareStackTrace` is the page's to set, and the engine calls it with
 * the error and its frames whenever a stack is read: the page would be told
 * that a rule took a stack, shown the token every abort carries, and could
 * answer with a stack of its own making (one with no inline frame, and the
 * rule written for inline scripts lets the call through) or throw.
 * `Error.stackTraceLimit` set to 0 leaves every rule with no frames at all.
 * The engine reads both off the constructor with an ordinary property read, so
 * an own data property in front of whatever is there, or inherited, decides
 * what it finds.
 *
 * @returns what to put back: the descriptor that was there, NOTHING_THERE, or
 *   LEFT_ALONE for a property that cannot be reconfigured.
 */
function shadowErrorStatic(key, value) {
  try {
    const was = getOwnDescriptor(ErrorCtor, key);
    if (was !== undefined && was.configurable !== true) return LEFT_ALONE;
    const shadow = createObject(null);
    shadow.value = value;
    shadow.writable = true;
    shadow.enumerable = false;
    shadow.configurable = true;
    if (defineProperty(ErrorCtor, key, shadow) !== true) return LEFT_ALONE;
    return was === undefined ? NOTHING_THERE : was;
  } catch {
    return LEFT_ALONE;
  }
}

/** Put back exactly what `shadowErrorStatic` found. */
function restoreErrorStatic(key, was) {
  if (was === LEFT_ALONE) return;
  try {
    if (was === NOTHING_THERE) {
      deleteProperty(ErrorCtor, key);
      return;
    }
    // Field by field into an object with no prototype: the descriptor the
    // engine gave inherits from Object.prototype, and must not pick up a
    // `get` or a `value` a page has put there on its way back.
    const back = createObject(null);
    if (ReflectApply(hasOwn, was, ['value'])) {
      back.value = was.value;
      back.writable = was.writable;
    } else {
      back.get = was.get;
      back.set = was.set;
    }
    back.enumerable = was.enumerable;
    back.configurable = was.configurable;
    defineProperty(ErrorCtor, key, back);
  } catch { /* nothing more can be done for it */ }
}

/** The limit a stack is taken with: the page's when it is a number that leaves room, else the engine's own. */
function framesToTake() {
  try {
    const was = getOwnDescriptor(ErrorCtor, 'stackTraceLimit');
    if (was !== undefined && typeof was.value === 'number' && was.value >= FRAMES_WANTED) return was.value;
  } catch { /* fall through */ }
  return FRAMES_WANTED;
}

/**
 * Does the stack of the call in progress match a rule's stack pattern? False
 * for a rule with no pattern: it never matched, and needs no stack to say so.
 *
 * Shared with trusted-suppress-native-method. The Error is built here, with
 * the constructor taken at load (a trap on `Error` itself must not be read
 * through), so this function's frame is the one the depth replaces and the
 * caller's is the first that counts: the frames uBO's own function counts.
 * The page's `Error.prepareStackTrace` and `Error.stackTraceLimit` are out of
 * the way while it is built and read, and back as they were afterwards.
 */
export function stackMatches(needleDetails) {
  if (needleDetails.matchAll === true) return false;
  const limit = shadowErrorStatic('stackTraceLimit', framesToTake());
  const prepare = shadowErrorStatic('prepareStackTrace', undefined);
  let rawStack;
  try {
    rawStack = new ErrorCtor(ABORT_MESSAGE).stack;
  } finally {
    restoreErrorStatic('prepareStackTrace', prepare);
    restoreErrorStatic('stackTraceLimit', limit);
  }
  return safeTestPattern(needleDetails, normalizeStack(rawStack));
}

/**
 * Trap `chain` on `owner` through an accessor pair.
 *
 * §5.26: the old implementation replaced the property with a wrapper function
 * and bailed out on `typeof original !== 'function'`, so the 17 rules aimed at
 * a non-function property did nothing at all. A getter/setter pair traps every
 * property kind, including one that does not exist yet. It also *returned*
 * `undefined` on a match instead of throwing, which is not an abort: the
 * calling script carried on with a bad value.
 */
function makeProxy(owner, chain, needleDetails) {
  const pos = chain.indexOf('.');
  if (pos === -1) {
    let v = owner[chain];
    const trap = {
      __proto__: null,
      configurable: true,
      get() {
        if (stackMatches(needleDetails)) throw new ReferenceError(ABORT_MESSAGE);
        return v;
      },
      set(a) {
        if (stackMatches(needleDetails)) throw new ReferenceError(ABORT_MESSAGE);
        v = a;
      },
    };
    try {
      Object.defineProperty(owner, chain, trap);
      // A rule that hooks this same path afterwards (trusted-replace-argument,
      // noeval-if) is put underneath the trap: it is not the page reading or
      // writing, and is not judged by the stack it is installed from.
      acceptsHooks(trap.set, { read: () => v, store: (a) => { v = a; } });
    } catch { /* non-configurable — nothing we can do */ }
    return;
  }

  const prop = chain.slice(0, pos);
  const rest = chain.slice(pos + 1);
  let v = owner[prop];
  if (v) {
    makeProxy(v, rest, needleDetails);
    return;
  }
  // Parent not loaded yet: install a setter that re-arms once it appears.
  const desc = Object.getOwnPropertyDescriptor(owner, prop);
  if (desc && desc.set !== undefined) return;
  try {
    Object.defineProperty(owner, prop, {
      __proto__: null,
      configurable: true,
      get() { return v; },
      set(a) {
        v = a;
        if (a instanceof Object) makeProxy(a, rest, needleDetails);
      },
    });
  } catch { /* non-configurable */ }
}
