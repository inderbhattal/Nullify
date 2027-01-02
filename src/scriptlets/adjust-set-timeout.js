import {
  argAt, createCallbackMatcher, parseTimerBoost, parseTimerDelay, patternToRegex, proxyApply,
} from './shared-utils.js';

/**
 * adjust-set-timeout.js — Speed up (or slow down) matching setTimeout calls.
 * uBO: `adjust-setTimeout` / `nano-setTimeout-booster` / `nano-stb` / `ast`.
 *
 * @param {string} needle - Matched against the stringified callback.
 * @param {string} delay  - Delay to match. `*` means any delay; an absent or
 *                          unparseable argument means **1000**, not "any".
 * @param {string} boost  - Delay multiplier, clamped to [0.001, 50]. Default
 *                          0.05 (20x faster).
 */
export function adjustSetTimeout(needle, delay, boost) {
  const re = patternToRegex(needle === undefined ? '' : needle);
  if (re === null) return;
  const targetDelay = parseTimerDelay(delay);
  const mult = parseTimerBoost(boost);

  // The needle's verdict is remembered per callback: a polling loop hands the
  // same function back on every call, and its source never changes.
  const matchesNeedle = createCallbackMatcher(re);
  proxyApply(window, 'setTimeout', (context) => {
    const { callArgs } = context;
    // A call with no delay has none to adjust, and is not read.
    const ms = argAt(callArgs, 1);
    if (callArgs.length > 1 && (targetDelay === -1 || ms === targetDelay) && matchesNeedle(callArgs[0])) {
      callArgs[1] = ms * mult;
    }
    return context.reflect();
  });
}
