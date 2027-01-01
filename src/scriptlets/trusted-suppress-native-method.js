import { ABORT_MESSAGE, initPattern, patternToRegex } from './shared-utils.js';
import { stackMatches } from './abort-on-stack-trace.js';
import {
  SKIP, hookPath, safeIncludes, safeSplit, safeTest, safeTrim, textOf,
} from './call-hooks.js';

// Taken as the bundle loads: the rule may be about to hook what this file uses.
const jsonParse = JSON.parse;
const objectKeys = Object.keys;
const isArray = Array.isArray;
const ReferenceErrorCtor = ReferenceError;

/**
 * trusted-suppress-native-method.js — do not run a native method when the
 * arguments of the call match a signature. uBO: same name. Trusted: it can
 * switch off any method of the page.
 *
 *   example.com##+js(trusted-suppress-native-method,
 *       Element.prototype.setAttribute, "data-sdk", abort)
 *
 * @param {string} methodPath The method, as a chain from the global object.
 * @param {string} signature  One matcher per argument, separated by `|`:
 *                            `"text"` (or `"/regex/"`) and `/regex/` match the
 *                            argument as text; `true`, `false`, `null` and
 *                            `undefined` match that value; `{…}` matches an
 *                            object whose properties have those values; an
 *                            empty place, or anything else, matches anything.
 * @param {string} how        `prevent` (or nothing): the call evaluates to
 *                            `undefined`. `abort`: it throws a ReferenceError.
 * @param {string} stack      Suppress only when uBO's normalised call stack
 *                            matches this pattern; a leading `!` inverts.
 *
 * The hook comes from call-hooks.js: it traps `new` as well as a call (five
 * shipped rules aim at `Function.prototype.constructor`), and an argument is
 * matched with that module's closed helpers, because one shipped rule sits on
 * `RegExp.prototype.test` itself. Reading an argument as text is the only
 * page code that runs, and no hook is off while it does.
 *
 * Where this is not uBO, on purpose:
 *  - The `{…}` form. The version of uBO this was checked against has no such
 *    matcher and reads it as "anything"; one shipped rule uses it
 *    (`Node.prototype.contains, {"className":"adsbygoogle"}, abort`) and would
 *    then abort every `contains` on its site. The form is AdGuard's, and is
 *    read here as AdGuard reads it (see `holds`).
 *  - With no signature nothing is installed (uBO's form for that only logs),
 *    and `debug` installs nothing (uBO's runs a `debugger` statement and lets
 *    the call through).
 *  - A suppressed `new` gives an inert object of the right kind, a function
 *    with an empty body for `Function`. uBO's trap answers `undefined` there,
 *    which the engine turns into a TypeError that names the Proxy.
 *  - The thrown error carries the bundle's random token, like every abort
 *    here; uBO's has no message.
 */
export function trustedSuppressNativeMethod(...parameters) {
  // Up to four, in the order of the comment above. Each is read at its place
  // and never past the end of what the rule gave: a place the rule left out
  // is `undefined`, not whatever a page has put at that index on
  // Array.prototype.
  const given = parameters.length;
  const methodPath = given > 0 ? parameters[0] : undefined;
  const signature = given > 1 ? parameters[1] : undefined;
  const how = given > 2 ? parameters[2] : undefined;
  const stack = given > 3 ? parameters[3] : undefined;

  if (typeof methodPath !== 'string' || methodPath === '') return;
  if (typeof signature !== 'string' || signature === '') return;
  if (how === 'debug') return;

  // One entry for each argument position the signature has, in order:
  // a predicate, or undefined where anything will do.
  const places = safeSplit(signature, '|');
  const matchers = [];
  for (let i = 0; i < places.length; i++) {
    matchers[i] = parseMatcher(safeTrim(places[i]));
  }
  const stackPattern = initPattern(stack, { canNegate: true });
  const needsStack = stackPattern.matchAll !== true;
  const aborts = how === 'abort';

  hookPath(methodPath, (_thisArg, callArgs) => {
    // Every position has to accept, and the first that does not ends it: the
    // arguments after it are not read, so their `toString` is not called.
    for (let i = 0; i < matchers.length; i++) {
      const accepts = matchers[i];
      if (accepts === undefined) continue;
      if (accepts(i < callArgs.length ? callArgs[i] : undefined) !== true) return undefined;
    }
    // The stack comes last, and only for a rule that has a stack pattern:
    // taking one costs far more than the matching above, and a call the
    // signature has turned away never pays for it. `stackMatches` takes it,
    // so that function's frame is the one left out and this one's is the
    // first a pattern sees, as it is for uBO's.
    if (needsStack) {
      if (stackMatches(stackPattern) !== true) return undefined;
    }
    if (aborts) throw new ReferenceErrorCtor(ABORT_MESSAGE);
    return SKIP;
  });
}

/**
 * @returns {((argument: unknown) => boolean)|undefined} undefined for a place
 *   that matches anything.
 */
function parseMatcher(place) {
  const first = place.charAt(0);
  const last = place.charAt(place.length - 1);
  if (place.length >= 2 && first === '"' && last === '"') {
    const re = patternToRegex(place.slice(1, -1));
    return (argument) => safeTest(re, textOf(argument));
  }
  if (place.length >= 3 && first === '/' && last === '/') {
    const re = patternToRegex(place);
    return (argument) => safeTest(re, textOf(argument));
  }
  switch (place) {
    case 'true': return (argument) => argument === true;
    case 'false': return (argument) => argument === false;
    case 'null': return (argument) => argument === null;
    case 'undefined': return (argument) => argument === undefined;
    default:
  }
  if (first === '{' && last === '}') {
    let expected;
    try {
      expected = jsonParse(place);
    } catch {
      return undefined; // not an object after all: a word like any other
    }
    if (expected === null || typeof expected !== 'object') return undefined;
    return (argument) => {
      try {
        return holds(expected, argument);
      } catch {
        return false; // a getter of the page's that throws
      }
    };
  }
  return undefined;
}

/**
 * Does `actual` have what `expected` lists? The `{…}` form is AdGuard's, and
 * this is AdGuard's reading of it: text is found as part of the value (an
 * empty text only in an empty value); a number, a boolean or null is matched
 * exactly; an object part by part; and an array when each thing listed is
 * found somewhere in it. Reading `actual` can run the page's getters.
 */
function holds(expected, actual) {
  if (typeof expected === 'string') {
    if (typeof actual !== 'string') return false;
    return expected === '' ? actual === '' : safeIncludes(actual, expected);
  }
  if (expected === null || typeof expected !== 'object') return actual === expected;
  if (actual === null || (typeof actual !== 'object' && typeof actual !== 'function')) return false;
  if (isArray(expected)) {
    if (isArray(actual) === false) return false;
    for (let i = 0; i < expected.length; i++) {
      let found = false;
      for (let j = 0; j < actual.length && found === false; j++) found = holds(expected[i], actual[j]);
      if (found === false) return false;
    }
    return true;
  }
  const keys = objectKeys(expected);
  for (let i = 0; i < keys.length; i++) {
    if (holds(expected[keys[i]], actual[keys[i]]) === false) return false;
  }
  return true;
}
