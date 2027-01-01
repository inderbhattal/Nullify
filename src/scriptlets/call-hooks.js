/**
 * call-hooks.js — intercept a method or a constructor that a list rule names
 * by path.
 *
 * `proxyApply` in shared-utils.js is enough for a scriptlet that owns its
 * target. The scriptlets built on this module are pointed at whatever a rule
 * says — `RegExp.prototype.test`, `String.prototype.includes`,
 * `Function.prototype.constructor`, `RTCPeerConnection` — and that brings four
 * problems `proxyApply` does not have:
 *
 *   1. Some targets are called with `new`. A Proxy with only an `apply` trap
 *      lets `new Function('debugger')` straight through.
 *   2. A handler decides by matching arguments, and the method it sits on may
 *      be the one it would match with. So a handler never calls a method by
 *      name. What it needs is below: natives taken when the bundle loads,
 *      called through a captured `Reflect.apply`, and chosen so that on
 *      primitives they run nothing but the engine — a captured
 *      `RegExp.prototype.exec` on a regular expression nobody else holds, not
 *      `test`, which looks `exec` up again. A rule on `RegExp.prototype.test`
 *      or `exec` is then never reached by its own matching or by another
 *      rule's, and a page that replaces either after load is shown no needle.
 *   3. No hook is ever switched off. The page's code can run while a hook
 *      decides: in `textOf`, when an argument is read as text (its
 *      `toString`); when a hook is installed, along the rule's path and up a
 *      prototype chain (a getter, a Proxy's traps); when a rule that names a
 *      prototype asks what a receiver inherits from (a Proxy receiver's
 *      `getPrototypeOf`); and in the scriptlets themselves, in the `{…}`
 *      matcher's property reads, nowebrtc's read of `newTarget.prototype`, and
 *      nobab's clean-up of the document. A call the page makes from any of
 *      those is decided like any other. (This file once held a guard over the
 *      whole handler, under which every hook passed its call through; a page
 *      could then make the very call a rule was written to stop from the
 *      `toString` of an argument to any hooked method.)
 *   4. A rule often names a method through an object that does not hold it: an
 *      instance (`document.getElementById`), or a prototype that only inherits
 *      it (`HTMLScriptElement.prototype.setAttribute` is Element.prototype's).
 *      Assigning there would leave an own property no browser has. The hook
 *      goes where the function lives, and decides the calls whose receiver is
 *      the object the rule named or, for a prototype, inherits through it.
 *
 * These are among the hottest calls a page makes. A call the rule does not
 * concern costs the trap, one handler call and the native.
 *
 * Reading a value as text can itself call a hooked method: the engine's
 * conversion of an array calls `join`, of an object `toString`. A rule whose
 * matcher reads the very value being converted would go round until the stack
 * gave out, so reads nest only so deep (`MAX_NESTED_READS`); past that a value
 * has no text, the innermost call is the native one, and every reading above
 * it gets the right text. A string needs no reading and is matched at any
 * depth.
 *
 * Receivers. A rule that names an instance compares receivers by identity. A
 * rule that names a prototype has to ask what a receiver inherits from, and
 * for a Proxy receiver that question calls its `getPrototypeOf` trap once:
 * nothing in the language reads an object's prototype, or tells a Proxy from
 * an object, without going through it (`isPrototypeOf`, `instanceof`,
 * `Reflect.getPrototypeOf` and `__proto__` all do), and the platform's own
 * receiver check reads an internal slot that script cannot. Two shipped rules
 * name such a prototype.
 *
 * Two limits, shared with uBO and not closed here:
 *
 *  - A value that answers differently the second time. A matcher reads an
 *    argument as text, and the native then converts it again; an object whose
 *    `toString` gives one text the first time and another the second is judged
 *    on the first and acts as the second:
 *    `el.setAttribute('onerror', { toString() { return n++ ? wanted : harmless; } })`.
 *    Handing the native the text that was judged would close it, but only for
 *    arguments the platform converts with ToString, in the platform's order,
 *    and not for Trusted Types objects: a mechanism of its own.
 *  - A receiver taken out of the named prototype's chain. A rule on
 *    `HTMLScriptElement.prototype.setAttribute` decides the calls whose
 *    receiver inherits through that prototype; after
 *    `Object.setPrototypeOf(script, Element.prototype)` the element no longer
 *    does, and its `setAttribute` is the native call. The platform goes by
 *    what the object is, which script cannot read.
 *
 * What none of this covers: another scriptlet's own code. A matcher in, say,
 * `no-fetch-if` that calls `url.includes(needle)` on a page where a rule has
 * hooked `String.prototype.includes` is decided like a call from the page.
 * That costs one test and changes nothing unless the rule's condition happens
 * to match the other scriptlet's argument.
 */
import { maskNative } from './shared-utils.js';

// Taken from this realm as the bundle loads, before any hook below exists and
// before any rule runs. None of these is looked up again.
const ProxyCtor = Proxy;
const ObjectCtor = Object;
const FunctionCtor = Function;
const createObject = Object.create;
const ReflectApply = Reflect.apply;
const ReflectConstruct = Reflect.construct;
const getOwnDescriptor = Reflect.getOwnPropertyDescriptor;
const defineProperty = Reflect.defineProperty;
const getPrototype = Reflect.getPrototypeOf;
const setPrototype = Reflect.setPrototypeOf;
const hasOwn = Object.prototype.hasOwnProperty;
const isPrototypeOf = Object.prototype.isPrototypeOf;
const regexpExec = RegExp.prototype.exec;
const stringIncludes = String.prototype.includes;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const stringTrim = String.prototype.trim;
const stringStartsWith = String.prototype.startsWith;
const stringCharCodeAt = String.prototype.charCodeAt;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const symbolToPrimitive = Symbol.toPrimitive;

const isObject = (value) => value !== null && (typeof value === 'object' || typeof value === 'function');

// ---------------------------------------------------------------------------
// Closed helpers — what a handler matches with
// ---------------------------------------------------------------------------
//
// Each takes primitives and runs nothing but the engine: no method is looked
// up on a prototype that a page or another rule can have changed.

/** `re.exec(text)`. `re` must be the caller's own: its `lastIndex` is used. */
export function safeExec(re, text) {
  return ReflectApply(regexpExec, re, [text]);
}

/**
 * Does `re` match `text`? Only text is matched. Anything that is not a string
 * is no match and is not converted: that is `textOf`'s to do, once, where the
 * caller can see it. The pattern keeps no state between calls, whatever its
 * flags.
 */
export function safeTest(re, text) {
  if (typeof text !== 'string') return false;
  re.lastIndex = 0;
  return ReflectApply(regexpExec, re, [text]) !== null;
}

/** `text.includes(needle)`, both strings. */
export function safeIncludes(text, needle) {
  return ReflectApply(stringIncludes, text, [needle]);
}

/** `text.indexOf(needle, from)`. */
export function safeIndexOf(text, needle, from) {
  return ReflectApply(stringIndexOf, text, [needle, from]);
}

/** `text.slice(start, end)`. */
export function safeSlice(text, start, end) {
  return ReflectApply(stringSlice, text, [start, end]);
}

/** `text.trim()`. */
export function safeTrim(text) {
  return ReflectApply(stringTrim, text, []);
}

/** `text.startsWith(prefix)`. */
export function safeStartsWith(text, prefix) {
  return ReflectApply(stringStartsWith, text, [prefix]);
}

/** `text.charCodeAt(index)`. */
export function safeCharCodeAt(text, index) {
  return ReflectApply(stringCharCodeAt, text, [index]);
}

/** `text.split(separator)` for a separator that is a string and not empty. */
export function safeSplit(text, separator) {
  const parts = [];
  if (separator === '') {
    parts[0] = text;
    return parts;
  }
  let from = 0;
  for (;;) {
    const at = ReflectApply(stringIndexOf, text, [separator, from]);
    if (at === -1) break;
    parts[parts.length] = ReflectApply(stringSlice, text, [from, at]);
    from = at + separator.length;
  }
  parts[parts.length] = ReflectApply(stringSlice, text, [from]);
  return parts;
}

/** `testPattern` from shared-utils.js, for a haystack that is already text. */
export function safeTestPattern(details, text) {
  if (details.matchAll === true) return true;
  if (details.re !== undefined) return safeTest(details.re, text) === details.expect;
  return safeIncludes(text, details.pattern) === details.expect;
}

// How deep readings may nest: see the note on reading at the top of the file.
const MAX_NESTED_READS = 3;
let readingDepth = 0;

/**
 * The text of a value, as the engine would make it, or undefined when it has
 * none. For an object this runs the page's code: its own conversion.
 *
 * It is ToPrimitive and ToString written out step for step, so that nothing
 * is read or called that `${value}` would not read or call, in the same order
 * and once. Written out, because the engine's own version says "this has no
 * text" by throwing, and a thrown and caught error costs microseconds on calls
 * a page makes constantly (a Symbol, or an object with no prototype, handed to
 * `Array.prototype.includes`).
 */
export function textOf(value) {
  switch (typeof value) {
    case 'string': return value;
    case 'symbol': return undefined;
    case 'object':
    case 'function':
      if (value === null) return 'null';
      if (readingDepth >= MAX_NESTED_READS) return undefined;
      readingDepth += 1;
      try {
        return textOfObject(value);
      } finally {
        readingDepth -= 1;
      }
    default: return `${value}`; // undefined, a number, a boolean, a bigint: no page code
  }
}

function textOfObject(value) {
  let primitive;
  try {
    const exotic = value[symbolToPrimitive];
    if (exotic !== undefined && exotic !== null) {
      if (typeof exotic !== 'function') return undefined;
      primitive = ReflectApply(exotic, value, ['string']);
      if (isObject(primitive)) return undefined;
    } else {
      let method = value.toString;
      let converted = false;
      if (typeof method === 'function') {
        primitive = ReflectApply(method, value, []);
        converted = isObject(primitive) === false;
      }
      if (converted === false) {
        method = value.valueOf;
        if (typeof method !== 'function') return undefined;
        primitive = ReflectApply(method, value, []);
        if (isObject(primitive)) return undefined;
      }
    }
  } catch {
    return undefined; // the page's own conversion threw
  }
  if (typeof primitive === 'string') return primitive;
  if (typeof primitive === 'symbol') return undefined;
  return `${primitive}`;
}

// ---------------------------------------------------------------------------
// Verdicts — what a handler may answer
// ---------------------------------------------------------------------------
//
//   undefined          call the native, with the arguments as they now are
//   SKIP               do not call it; the call evaluates to `undefined`
//   skipWith(value)    do not call it; the call evaluates to `value`
//   onReceiver(obj)    call it on `obj` instead of the receiver it was given
//
// A handler may also throw, which is how an abort reaches the page.

/** Do not call the native. */
export const SKIP = Object.freeze({ skip: true, value: undefined });

/** Do not call the native; answer `value` in its place. */
export function skipWith(value) {
  return { skip: true, value };
}

/** Call the native on another receiver. Ignored for `new`. */
export function onReceiver(thisArg) {
  return { skip: false, thisArg };
}

/**
 * What a skipped `new` evaluates to when the handler named nothing usable: it
 * has to be an object. For the Function constructor that is a function with
 * an empty body, so `new Function(code)()` does nothing rather than throw; for
 * anything else an ordinary object of the right class that no constructor has
 * run on.
 */
function inertResult(target, newTarget) {
  if (target === FunctionCtor) return ReflectConstruct(target, [], newTarget);
  return ReflectConstruct(ObjectCtor, [], newTarget);
}

/**
 * A Proxy over `fn` that asks `handler` about every call and every `new`,
 * masked to print as `fn`. `concerns`, when given, says which receivers the
 * handler is asked about; any other receiver gets the native call.
 */
function makeHook(fn, handler, concerns) {
  // No prototype: a trap this hook does not have must not be found on
  // Object.prototype, where a page can put one and be handed the native.
  const traps = createObject(null);
  traps.apply = (target, thisArg, callArgs) => {
    if (concerns !== undefined && concerns(thisArg) === false) return ReflectApply(target, thisArg, callArgs);
    const verdict = handler(thisArg, callArgs, undefined);
    if (verdict === undefined) return ReflectApply(target, thisArg, callArgs);
    if (verdict.skip === true) return verdict.value;
    return ReflectApply(target, verdict.thisArg, callArgs);
  };
  // Only ever reached when the native is itself a constructor: a Proxy has
  // [[Construct]] exactly when its target does.
  traps.construct = (target, callArgs, newTarget) => {
    const verdict = handler(undefined, callArgs, newTarget);
    if (verdict !== undefined && verdict.skip === true) {
      return isObject(verdict.value) ? verdict.value : inertResult(target, newTarget);
    }
    return ReflectConstruct(target, callArgs, newTarget);
  };
  const proxied = new ProxyCtor(fn, traps);
  maskNative(proxied, fn); // best effort: an unmasked hook still intercepts
  return proxied;
}

/**
 * `makeHook` for a function that is not in a slot of its own: the getter or
 * the setter of an accessor, which the caller puts back with the accessor.
 */
export function wrapCallable(fn, handler) {
  return makeHook(fn, handler, undefined);
}

// Accessors that other scriptlets of this bundle put on a property a rule can
// name, and that still hold a value for the page: abort-on-stack-trace's trap,
// abort-current-script's, abort-on-property-write's. Keyed by the accessor's
// setter, each gives a way to read what the accessor holds and to put a hook
// there, without the checks the accessor runs on the page's own reads and
// writes. Any setter not listed here is the page's, and is not handed a hook.
const ownAccessors = new WeakMap();

/**
 * Vouch for an accessor of this bundle's own. `setter` is the accessor's
 * setter; `access.read()` gives the value it holds and `access.store(value)`
 * replaces it.
 */
export function acceptsHooks(setter, access) {
  if (typeof setter !== 'function' || access === undefined || access === null) return;
  if (typeof access.read !== 'function' || typeof access.store !== 'function') return;
  ReflectApply(weakMapSet, ownAccessors, [setter, access]);
}

/**
 * The slot as it is, holding `value` instead. Spelled out in full: an owner
 * that is not an ordinary object can take a descriptor with a value alone for
 * a new property and drop the slot's attributes (the global object of a
 * node:vm context does, which is what this bundle is measured in). No
 * prototype, so nothing a page put on Object.prototype is read as part of it.
 */
function slotWith(slot, value) {
  const definition = createObject(null);
  definition.value = value;
  definition.writable = slot.writable;
  definition.enumerable = slot.enumerable;
  definition.configurable = slot.configurable;
  return definition;
}

/** Is `object` the `prototype` of its own `constructor`? Read from the slots: no getter runs. */
function isPrototypeObject(object) {
  try {
    const slot = getOwnDescriptor(object, 'constructor');
    if (slot === undefined || ReflectApply(hasOwn, slot, ['value']) === false) return false;
    if (typeof slot.value !== 'function') return false;
    const link = getOwnDescriptor(slot.value, 'prototype');
    return link !== undefined && ReflectApply(hasOwn, link, ['value']) && link.value === object;
  } catch {
    return false;
  }
}

/**
 * Replace the function reached as `owner[prop]` with a Proxy that asks
 * `handler` about every call and every `new`.
 *
 * The Proxy is put where the function lives, which need not be `owner`. When
 * that is further up `owner`'s prototype chain, the slot there is the one
 * replaced, and a call is put to the handler only when its receiver is
 * `owner` (for the global object a call with no receiver too: that is a bare
 * call) or, when `owner` is a prototype, inherits through it. Any other
 * receiver gets the native call.
 *
 * The slot is defined, never assigned, and only when it is a plain writable
 * one holding a function: a setter is not handed a hook, unless it belongs to
 * an accessor this bundle put there itself (`acceptsHooks`), and then the hook
 * goes in by the way that accessor vouches for.
 *
 * @param {object} owner
 * @param {string} prop
 * @param {(thisArg: unknown, callArgs: unknown[], newTarget: Function|undefined) => unknown} handler
 *   `newTarget` is undefined for a plain call. `callArgs` is the call's own
 *   array: changing it changes what the native receives. A handler matches
 *   with the helpers above and calls no method by name.
 * @returns {Function|null} the function that was replaced, or null when
 *   nothing was installed.
 */
export function hookCallable(owner, prop, handler) {
  if (isObject(owner) === false) return null;
  let holder = owner;
  let slot;
  try {
    slot = getOwnDescriptor(holder, prop);
    while (slot === undefined) {
      holder = getPrototype(holder);
      if (holder === null) return null;
      slot = getOwnDescriptor(holder, prop);
    }
  } catch {
    return null; // an owner that throws when it is looked at
  }

  let fn;
  let access;
  if (ReflectApply(hasOwn, slot, ['value'])) {
    if (slot.writable !== true) return null;
    fn = slot.value;
  } else {
    if (typeof slot.set !== 'function') return null;
    access = ReflectApply(weakMapGet, ownAccessors, [slot.set]);
    if (access === undefined) return null;
    try {
      fn = access.read();
    } catch {
      return null;
    }
  }
  if (typeof fn !== 'function') return null;

  let concerns;
  if (holder !== owner) {
    const bareIsOwner = owner === globalThis;
    const throughOwner = isPrototypeObject(owner);
    concerns = (thisArg) => {
      if (thisArg === owner) return true;
      if (thisArg === undefined || thisArg === null) return bareIsOwner;
      if (throughOwner === false) return false;
      try {
        return ReflectApply(isPrototypeOf, owner, [isObject(thisArg) ? thisArg : ObjectCtor(thisArg)]);
      } catch {
        return false; // a receiver that will not say what it inherits from
      }
    };
  }
  const proxied = makeHook(fn, handler, concerns);

  try {
    if (access === undefined) {
      if (defineProperty(holder, prop, slotWith(slot, proxied)) !== true) return null;
      // Read back: an owner can accept a definition and not keep it, and then
      // nothing was installed.
      const now = getOwnDescriptor(holder, prop);
      if (now === undefined || now.value !== proxied) return null;
    } else {
      access.store(proxied);
      if (access.read() !== proxied) return null;
    }
  } catch {
    return null;
  }
  return fn;
}

const FUNCTION_CONSTRUCTOR_PATH = 'Function.prototype.constructor';

/**
 * The async, generator and async-generator function constructors inherit from
 * `Function`: the native one is a `getPrototypeOf` away from any of them, to
 * call or to compare. Each is made to inherit from the hook instead, when it
 * still inherits from the function the hook replaced. They are reached through
 * a function of their kind, never by a name a page can change.
 */
function relinkFunctionConstructor(sample, original, hook) {
  try {
    const slot = getOwnDescriptor(getPrototype(sample), 'constructor');
    const constructor = slot === undefined ? undefined : slot.value;
    if (typeof constructor === 'function' && getPrototype(constructor) === original) {
      setPrototype(constructor, hook);
    }
  } catch { /* left as it was */ }
}

function adoptFunctionHook(original, hook) {
  // The global: still the same function as the property, to a page that
  // compares them, and `Function(code)` is decided like `fn.constructor(code)`.
  try {
    const slot = getOwnDescriptor(globalThis, 'Function');
    if (slot !== undefined && ReflectApply(hasOwn, slot, ['value'])
        && slot.value === original && slot.writable === true) {
      defineProperty(globalThis, 'Function', slotWith(slot, hook));
    }
  } catch { /* a locked global: the property is hooked, the global is not */ }
  relinkFunctionConstructor(async function () {}, original, hook);
  relinkFunctionConstructor(function* () { yield 0; }, original, hook);
  relinkFunctionConstructor(async function* () { yield 0; }, original, hook);
}

/**
 * `hookCallable` addressed the way a rule names a method: a chain of
 * properties from the global object. A rule aimed at something this page does
 * not have installs nothing.
 *
 * `__proto__` is never followed. `constructor` is followed in exactly one
 * place, as the last step of `Function.prototype.constructor`: that is how
 * lists name "a function built from a string", and no other use of the word
 * in a path is anything but a way to climb out of the object a rule named.
 * For that one target the global `Function` and the three function
 * constructors that inherit from it are pointed at the same hook.
 *
 * @returns {Function|null} the function that was replaced, or null.
 */
export function hookPath(path, handler) {
  if (typeof path !== 'string' || path === '') return null;
  const constructorLeaf = path === FUNCTION_CONSTRUCTOR_PATH;
  let owner = globalThis;
  let from = 0;
  for (;;) {
    const dot = ReflectApply(stringIndexOf, path, ['.', from]);
    const part = dot === -1
      ? ReflectApply(stringSlice, path, [from])
      : ReflectApply(stringSlice, path, [from, dot]);
    if (part === '' || part === '__proto__') return null;
    if (dot === -1) {
      if (part === 'constructor' && !constructorLeaf) return null;
      const original = hookCallable(owner, part, handler);
      if (original !== null && constructorLeaf) {
        const slot = getOwnDescriptor(owner, part);
        if (slot !== undefined && typeof slot.value === 'function') adoptFunctionHook(original, slot.value);
      }
      return original;
    }
    if (part === 'constructor') return null;
    try {
      owner = owner[part];
    } catch {
      return null; // a link of the path that throws when it is read
    }
    if (isObject(owner) === false) return null;
    from = dot + 1;
  }
}
