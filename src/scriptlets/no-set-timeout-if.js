import {
  argAt, RangeParser, createCallbackMatcher, patternToRegex, proxyApply,
} from './shared-utils.js';

// What a suppressed timer is asked to run instead of the page's callback.
// Never handed to the page: it goes into the native and nowhere else.
const noop = () => {};

/**
 * no-set-timeout-if.js — Suppress setTimeout calls whose handler matches a
 * pattern. uBO: `prevent-setTimeout` / `nostif`.
 *
 * Installed as an `apply`-trapping Proxy over the native (`proxyApply`), and a
 * suppressed call still goes through to it with a no-op in place of the
 * page's callback. Both halves are about what a page can observe:
 *
 *  - the previous replacement was a plain function expression, so
 *    `setTimeout.toString()` printed this file where a browser prints
 *    `[native code]`, with an empty `name` and an own `prototype`;
 *  - it returned a string token (`__n_stif_1`) for a suppressed call, where
 *    `typeof setTimeout(fn)` is always `'number'`, and needed a `clearTimeout`
 *    override — a second detectable wrapper — to swallow that token again.
 *
 * Passing the call through keeps the real id, so `clearTimeout` is left
 * untouched and a page that clears the timer it thinks it set clears the
 * no-op. This is how uBO does it.
 *
 * @param {string} pattern - Needle for the stringified callback. A leading `!`
 *                           inverts the match.
 * @param {string} delay   - Exact delay, or a uBO range: `2000-5000`, `3200-`,
 *                           `-500`. A leading `!` inverts. Empty means any.
 */
export function noSetTimeout(pattern = '', delay = '') {
  // §5.26: `!needle` used to be escaped into the literal, and a `2000-5000`
  // range went through `Number()` to NaN, so neither form ever matched.
  const needleNot = String(pattern).charAt(0) === '!';
  const re = patternToRegex(needleNot ? String(pattern).slice(1) : pattern);
  if (re === null) return;
  const range = new RangeParser(delay);
  // uBO's log-only form — no needle and no delay — suppresses nothing. There
  // is no logger behind it here, so there is nothing to intercept either, and
  // a wrapper that does nothing is still a wrapper a page could look for.
  if (pattern === '' && range.unbound()) return;

  // Every setTimeout on the page comes through here, so the order matters:
  // the delay is a number compare, the needle a search of the callback's
  // source. Delay first, and the needle's verdict is remembered per callback.
  const matchesNeedle = createCallbackMatcher(re, needleNot);
  proxyApply(window, 'setTimeout', (context) => {
    const { callArgs } = context;
    // A call with no callback has nothing to replace, and is not read.
    if (callArgs.length > 0 && range.test(argAt(callArgs, 1)) && matchesNeedle(callArgs[0])) {
      callArgs[0] = noop;
    }
    return context.reflect();
  });
}
