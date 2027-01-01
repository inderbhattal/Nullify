import { argAt, patternToRegex } from './shared-utils.js';
import { SKIP, hookCallable, safeTest } from './call-hooks.js';

// Taken as the bundle loads, like everything a handler in this bundle uses.
const ReflectApply = Reflect.apply;
// Trusted Types: a TrustedScript is the one thing besides a string that `eval`
// evaluates. Its text is read with the platform's own reader, which answers
// only for a real one and runs no code of the page's.
const trustedScriptText = readTrustedScriptReader();

function readTrustedScriptReader() {
  try {
    const reader = globalThis.TrustedScript?.prototype?.toString;
    return typeof reader === 'function' ? reader : null;
  } catch {
    return null;
  }
}

/** The source `eval` would evaluate, or undefined for what it hands straight back. */
function sourceOf(value) {
  if (typeof value === 'string') return value;
  if (trustedScriptText === null || value === null || typeof value !== 'object') return undefined;
  // The reader is asked, and nothing else is: it refuses anything that is not
  // a TrustedScript without looking at the object's prototype or properties,
  // which a Proxy would be told about.
  try {
    return ReflectApply(trustedScriptText, value, []);
  } catch {
    return undefined;
  }
}

/**
 * noeval-if.js — prevent the `eval` calls whose source matches a needle.
 * uBO: `noeval-if`, alias `prevent-eval-if`.
 *
 * Where `noeval` refuses every call by throwing, this one filters: a matching
 * call evaluates nothing and returns `undefined`, and every other call is the
 * native call. The hook is a Proxy over the native from call-hooks.js, so
 * `eval` keeps its source, name, arity and slot, and the needle is matched
 * with nothing a page or another rule can replace.
 *
 * Two things differ from uBO, both on purpose:
 *
 *  - Only what `eval` would evaluate is matched: a string, or with Trusted
 *    Types a TrustedScript, read by its platform reader. The native hands back
 *    anything else without looking at it; uBO turns every argument into text
 *    first, which calls a page object's `toString` where an unhooked `eval`
 *    never would, and that call is something a page can watch for.
 *  - With no needle nothing is installed. uBO's empty-needle form only logs,
 *    and there is no logger here; a wrapper that prevents nothing is only
 *    something to find.
 *
 * One thing is the same, and cannot be otherwise: `eval(x)` is a direct eval,
 * with the caller's scope, only while the name `eval` means the engine's own
 * function. Through a Proxy it is an indirect eval, so code that is let
 * through no longer sees the caller's local variables.
 *
 * @param {string} needle Plain text or `/regex/flags`, matched against the
 *                        source handed to `eval`.
 */
export function noEvalIf(needle = '') {
  if (typeof needle !== 'string' || needle === '') return;
  const re = patternToRegex(needle);
  if (re === null) return;

  hookCallable(window, 'eval', (_thisArg, callArgs) => (
    safeTest(re, sourceOf(argAt(callArgs, 0))) ? SKIP : undefined
  ));
}
