import {
  argAt, RangeParser, createCallbackMatcher, patternToRegex, proxyApply,
} from './shared-utils.js';

// What a suppressed interval is asked to run instead of the page's callback.
// Never handed to the page: it goes into the native and nowhere else.
const noop = () => {};

/**
 * no-set-interval-if.js — Suppress setInterval calls matching a pattern.
 * uBO: `prevent-setInterval` / `nosiif`. Argument semantics match
 * no-set-timeout-if: `!needle` inverts, and the delay accepts uBO ranges.
 *
 * Same shape as no-set-timeout-if, for the same reasons: an `apply`-trapping
 * Proxy over the native rather than a replacement function, and a suppressed
 * call that still reaches the native with a no-op callback — so the id is a
 * real numeric one and `clearInterval` needs no override. The no-op keeps
 * ticking until the page clears it, which costs nothing and is exactly what
 * the page would see had its own callback been empty.
 */
export function noSetInterval(pattern = '', delay = '') {
  const needleNot = String(pattern).charAt(0) === '!';
  const re = patternToRegex(needleNot ? String(pattern).slice(1) : pattern);
  if (re === null) return;
  const range = new RangeParser(delay);
  // Log-only form (no needle, no delay): nothing to suppress, so nothing to
  // install — see no-set-timeout-if.
  if (pattern === '' && range.unbound()) return;

  // Delay first, needle second and remembered per callback — see
  // no-set-timeout-if.
  const matchesNeedle = createCallbackMatcher(re, needleNot);
  proxyApply(window, 'setInterval', (context) => {
    const { callArgs } = context;
    // A call with no callback has nothing to replace, and is not read.
    if (callArgs.length > 0 && range.test(argAt(callArgs, 1)) && matchesNeedle(callArgs[0])) {
      callArgs[0] = noop;
    }
    return context.reflect();
  });
}
