import { ABORT_MESSAGE, patternToRegex } from './shared-utils.js';
import { acceptsHooks } from './call-hooks.js';

/**
 * abort-current-inline-script.js
 *
 * Aborts the currently executing inline script when it tries to read a
 * specific property that matches an optional search string.
 *
 * uBlock Origin equivalent: acis / abort-current-inline-script
 *
 * @param {string} prop    - Property to intercept (e.g. "Math.random")
 * @param {string} search  - Optional text to match in the calling script source
 * @param {string} context - Optional pattern the calling script's `src` must match
 */
export function abortCurrentInlineScript(prop, search, context) {
  if (!prop) return;

  // §4.9: this used to be `new RegExp(search)`. uBO escapes a plain-string
  // needle and treats only `/…/flags` as a regex. Raw construction killed 28
  // corpus rules outright — `l.parentNode.insertBefore(s` is not a valid
  // regex, so the SyntaxError propagated out and the trap was never installed
  // — and silently widened 115 more, where `.` in a literal needle became
  // "any character" and aborted page scripts the filter never targeted.
  const re = search ? patternToRegex(search) : null;
  const reContext = context ? patternToRegex(context) : null;

  const parts = prop.split('.');
  const lastProp = parts[parts.length - 1];

  let obj = window;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    const parent = obj[p];
    if (parent === undefined || parent === null) {
      // §4.9: `if (!obj) return` gave up on any chain whose parent had not
      // loaded yet (`Swal.fire`, `ips.controller.register`), so every rule
      // aimed at a late-loading library was a no-op. Defer exactly as
      // abort-on-property-read.js and set-constant.js do: trap the parent and
      // re-arm once the page assigns it.
      deferUntilParentExists(obj, p, () => abortCurrentInlineScript(prop, search, context));
      return;
    }
    obj = parent;
  }

  // The value is handed back exactly as the page stored it (REVIEW-2026-12
  // S4). This used to return `original.bind(obj)`:
  //   - a bound function has none of the original's own properties and no
  //     `prototype`, so `acs, $, …` on a page that had already loaded jQuery
  //     left `$.ajax`, `$.fn` and `$.extend` undefined — the whole site broke;
  //   - for `X.prototype.method` targets the method was bound to the
  //     *prototype*, so every `el.addEventListener(…)` ran with the wrong
  //     `this` ("Illegal invocation", page-wide).
  // The caller supplies `this` at the call site, as it always did.
  //
  // An existing accessor keeps being consulted, as uBO does, rather than
  // being frozen at whatever it returned at install time.
  let accessor = null;
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, lastProp);
    if (desc && typeof desc.get === 'function') {
      if (desc.configurable === false) return;
      accessor = desc;
    } else if (desc && desc.configurable === false) {
      return; // cannot be trapped; leave the page's property alone
    }
  } catch {
    return;
  }
  let value = accessor ? undefined : obj[lastProp];

  // uBO's `validate()`: the decision is made from the script element that is
  // executing right now, and nothing else. The previous test also aborted
  // whenever the *stack text* contained `<anonymous>` or `eval` — which a
  // frame like `at Array.forEach (<anonymous>)` does — so a needle-less rule
  // threw inside ordinary callbacks of scripts it never targeted, and a
  // needle was matched against function names in the stack.
  const validate = () => {
    const current = document.currentScript;
    if (!current) return;
    const ScriptElement = globalThis.HTMLScriptElement;
    if (typeof ScriptElement === 'function' && !(current instanceof ScriptElement)) return;
    if (reContext) {
      reContext.lastIndex = 0;
      if (!reContext.test(current.src || '')) return;
    }
    if (re) {
      re.lastIndex = 0;
      if (!re.test(current.textContent || '')) return;
    }
    throw new ReferenceError(ABORT_MESSAGE);
  };

  try {
    Object.defineProperty(obj, lastProp, {
      __proto__: null,
      configurable: true,
      enumerable: true,
      get() {
        validate();
        return accessor ? accessor.get.call(obj) : value;
      },
      set(v) {
        // The trap stays armed across writes: `acs, $, …` injected before
        // jQuery loads has to survive jQuery assigning `$`. (This used to
        // redefine the property as plain data on the first write.) Stored in
        // the closure, so there is no re-entry into this setter.
        validate();
        if (accessor) {
          if (typeof accessor.set === 'function') accessor.set.call(obj, v);
        } else {
          value = v;
        }
      },
    });
    // A rule that hooks this same path afterwards (noeval-if on `eval`, nobab
    // on `setTimeout`) is put underneath the trap. Not when the trap stands
    // in front of an accessor of the page's own: its setter is not handed one.
    if (!accessor) {
      acceptsHooks(Object.getOwnPropertyDescriptor(obj, lastProp).set, {
        read: () => value,
        store: (hook) => { value = hook; },
      });
    }
  } catch { /* sealed object — nothing to trap */ }
}

/**
 * Trap a not-yet-existing link in a property chain and run `rearm` once the
 * page assigns it. The incoming value is always stored, including for the bare
 * `var lib;` shape that produces a data descriptor with no setter.
 */
function deferUntilParentExists(obj, p, rearm) {
  let settled = false;
  const originalDescriptor = Object.getOwnPropertyDescriptor(obj, p);
  try {
    Object.defineProperty(obj, p, {
      __proto__: null,
      configurable: true,
      enumerable: true,
      get() {
        return originalDescriptor?.get?.() ?? originalDescriptor?.value;
      },
      set(value) {
        if (originalDescriptor?.set) originalDescriptor.set(value);
        Object.defineProperty(obj, p, { __proto__: null, configurable: true, writable: true, value });
        if (settled) return;
        settled = true;
        rearm();
      },
    });
  } catch { /* non-configurable — nothing to defer on */ }
}
