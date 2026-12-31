import { ABORT_MESSAGE, proxyApply } from './shared-utils.js';

/**
 * noeval.js — Prevent use of eval().
 *
 * An `apply`-trapping Proxy over the native (`proxyApply`), not a replacement
 * function: `window.eval = function () {…}` printed its own source through
 * `eval.toString()`, had an empty `name`, a `length` of 0 and an own
 * `prototype` — four ways to see the hook without calling it.
 */
export function noeval() {
  proxyApply(window, 'eval', () => {
    throw new EvalError(ABORT_MESSAGE);
  });
}
