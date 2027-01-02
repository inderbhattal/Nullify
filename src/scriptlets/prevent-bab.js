import { argAt } from './shared-utils.js';
import { SKIP, hookCallable, safeIncludes, safeTest } from './call-hooks.js';

/**
 * prevent-bab.js — stop BlockAdBlock from starting. uBO: `prevent-bab`,
 * aliases `nobab` and `bab-defuser`.
 *
 * BlockAdBlock is a packaged anti-adblock script. It does two things this can
 * catch without knowing which site it is on:
 *
 *  - it hands its own code to `eval`. That code is recognised by what it
 *    always carries, and is then not evaluated: the call returns `undefined`,
 *    the inline `visibility` it may already have put on `<body>` is removed,
 *    and so is the element it inserts for its message;
 *  - it arms its check with a *string* given to `setTimeout`, ending in a
 *    reference to its own element id. That string is swapped for a function
 *    that does nothing. The native still runs, so the timer id stays a number.
 *
 * Both are Proxies over the natives, from call-hooks.js, and share no state
 * with the other eval and timer defusers: a page with a `nostif` rule
 * and this one has two wrappers on `setTimeout`, each deciding for itself.
 */

// What the library carries in the clear, and any one of them settles it: its
// own name; the prefix of the ids and keys it makes up (the message element
// removed below has one); and the call that reads its stored flag back, with
// the quotes it is written with.
const LIBRARY_NAME = 'blockadblock';
const ID_PREFIX = 'babasbm';
const FLAG_READ = "getItem('babn')";

// The packed build spells out none of those. What it cannot pack is the code
// that unpacks it and starts it, and these are what that decoder and loader
// are made of. No one of them says anything, and ordinary code has some (a
// base64 decoder can have five), so they are counted.
//
// The order is the order they are looked for in, which is the only thing it
// means: the ones ordinary code seldom has come first, because the count stops
// as soon as too many are missing (see isBlockAdBlockSource).
const PACKED_MARKERS = [
  '<<2|r>>4',
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  'AdBlock',
  'doScroll',
  'sessionStorage',
  'clientWidth',
  'DOMContentLoaded',
  'String.fromCharCode',
  'fromCharCode',
  'localStorage',
  'charAt',
  'getElementById',
  'addEventListener',
  'random',
  'Math',
];
// Four fifths of them, rounded up: twelve of the fifteen.
const QUORUM = Math.ceil((PACKED_MARKERS.length * 4) / 5);

// The string that arms the check ends with a reference to the library's
// element id and exactly one more character. Nothing before the reference is
// looked at; a reference with nothing after it, or with more, is other code.
const ARMING_CALLBACK = /\.bab_elementid.$/;

// What the arming string is replaced with. It goes into the native timer and
// nowhere else; the page never holds it.
const nothing = () => {};

/** Is this text BlockAdBlock's own code? */
export function isBlockAdBlockSource(source) {
  // Anything that is not a string is not the library's code, and is not read
  // to find out: that would call the page's `toString`, which the native
  // `eval` does not.
  if (typeof source !== 'string') return false;
  if (safeIncludes(source, LIBRARY_NAME)) return true;
  if (safeIncludes(source, ID_PREFIX)) return true;
  if (safeIncludes(source, FLAG_READ)) return true;

  // The packed build, by count. Finding that a marker is absent takes a search
  // of the whole text, and a page can hand `eval` a long one. So the misses are
  // what is counted: the one that puts the quorum out of reach ends the search,
  // which for code that is not the library is the fourth marker or so.
  let mayLack = PACKED_MARKERS.length - QUORUM;
  for (let i = 0; i < PACKED_MARKERS.length; i++) {
    if (safeIncludes(source, PACKED_MARKERS[i])) continue;
    if (mayLack === 0) return false;
    mayLack -= 1;
  }
  return true;
}

export function preventBab() {
  hookCallable(window, 'eval', (_thisArg, callArgs) => {
    if (isBlockAdBlockSource(argAt(callArgs, 0)) === false) return undefined;
    try {
      const doc = globalThis.document;
      doc.body?.style.removeProperty('visibility');
      const message = doc.getElementById('babasbmsgx');
      if (message) message.parentNode.removeChild(message);
    } catch {
      // No document, no body, or a page that has replaced these: the code is
      // still not evaluated, which is the part that matters.
    }
    return SKIP;
  });

  hookCallable(window, 'setTimeout', (_thisArg, callArgs) => {
    const callback = argAt(callArgs, 0);
    if (typeof callback === 'string' && safeTest(ARMING_CALLBACK, callback)) {
      callArgs[0] = nothing;
    }
    return undefined;
  });
}
