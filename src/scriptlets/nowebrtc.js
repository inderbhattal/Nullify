import { argAt } from './shared-utils.js';
import { SKIP, hookCallable, skipWith, wrapCallable } from './call-hooks.js';

// Taken as the bundle loads; none of these is looked up again.
const WeakSetCtor = WeakSet;
const ReflectApply = Reflect.apply;
const defineProperty = Reflect.defineProperty;
const getOwnDescriptor = Reflect.getOwnPropertyDescriptor;
const ownKeys = Reflect.ownKeys;
const createObject = Object.create;
const hasOwn = Object.prototype.hasOwnProperty;
const weakSetHas = WeakSet.prototype.has;
const weakSetAdd = WeakSet.prototype.add;

const CONSTRUCTOR_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection'];
// What uBO's stand-in has, and what the rules were written against.
const INERT_METHODS = ['close', 'createDataChannel', 'createOffer', 'setRemoteDescription'];

const isObject = (value) => value !== null && (typeof value === 'object' || typeof value === 'function');

/**
 * nowebrtc.js — `new RTCPeerConnection()` gives an object that connects to
 * nothing. uBO: `nowebrtc`.
 *
 * What a page gets is what uBO's stand-in gives it: `close`,
 * `createDataChannel`, `createOffer` and `setRemoteDescription` exist and do
 * nothing (so `createOffer().then` throws, which is what the rules rely on),
 * handlers can be hung on the object, and anything else is absent. A real
 * connection that exists anyway gets a data channel whose `close` and `send`
 * do nothing.
 *
 * How it is built differs, because uBO's is easy to see:
 *
 *  - uBO replaces the global with a bound function, which prints as one and
 *    has no `prototype`. Here the constructor is a Proxy over the native with
 *    a `construct` trap: same source, name, arity, statics and `prototype`.
 *  - uBO's object is an instance of its own function. Here it is a plain
 *    object whose prototype is the platform's: it answers `instanceof`, prints
 *    as `[object RTCPeerConnection]`, has no property of its own until the
 *    page gives it one, and being an ordinary object it can be frozen, sealed,
 *    extended or given another prototype, and refuses what an object refuses
 *    in an object's words. It is not a Proxy: a Proxy cannot fail a write the
 *    way an object does.
 *  - The platform's accessors refuse a receiver that is not a real
 *    connection, and the stand-in is not one. So each accessor of the
 *    prototype gets a hooked getter and setter: for a stand-in a read finds
 *    nothing and a write is kept on the stand-in; for a real connection they
 *    are the platform's own.
 *  - Both names are hooked, and stay the same function if they were. uBO
 *    leaves `webkitRTCPeerConnection` alone when both exist.
 *  - `RTCPeerConnection.prototype.constructor` is pointed at the hook: it is
 *    otherwise the native, one property away.
 *
 * Nothing is installed through a setter: a name or a `constructor` the page
 * has turned into an accessor is left as the page made it.
 */
export function noWebrtc() {
  const inert = new WeakSetCtor();
  const isInert = (value) => ReflectApply(weakSetHas, inert, [value]);
  // The two names are often one function: the native and its hook, for each one hooked.
  const natives = [];
  const hooks = [];

  for (let n = 0; n < CONSTRUCTOR_NAMES.length; n++) {
    const name = CONSTRUCTOR_NAMES[n];
    let native;
    try {
      native = window[name];
    } catch {
      continue;
    }
    if (typeof native !== 'function') continue;

    let known = -1;
    for (let k = 0; k < natives.length; k++) {
      if (natives[k] === native) known = k;
    }
    if (known !== -1) {
      defineOver(window, name, native, hooks[known]);
      continue;
    }

    let proto;
    try {
      proto = native.prototype;
    } catch {
      continue;
    }
    const original = hookCallable(window, name, (_thisArg, _callArgs, newTarget) => {
      // Without `new` the native refuses the call itself; let it.
      if (newTarget === undefined) return undefined;
      const instance = makeInert(newTarget, proto);
      ReflectApply(weakSetAdd, inert, [instance]);
      return skipWith(instance);
    });
    if (original === null) continue;
    const hook = window[name];
    natives[natives.length] = native;
    hooks[hooks.length] = hook;

    if (isObject(proto) === false) continue;
    for (let m = 0; m < INERT_METHODS.length; m++) {
      const method = INERT_METHODS[m];
      hookCallable(proto, method, (thisArg) => {
        if (isInert(thisArg)) return SKIP;
        return method === 'createDataChannel' ? skipWith(inertChannel()) : undefined;
      });
    }
    quietAccessors(proto, isInert);
    defineOver(proto, 'constructor', native, hook);
  }
}

/** A descriptor with no prototype: nothing a page put on Object.prototype is read as part of it. */
function descriptor(fields) {
  const definition = createObject(null);
  const names = ownKeys(fields);
  for (let i = 0; i < names.length; i++) definition[names[i]] = fields[names[i]];
  return definition;
}

/**
 * Put `replacement` in a plain writable slot that holds `expected`. The slot
 * is defined, in full, not assigned: an accessor the page put there is not
 * called, and a value alone is not the same slot to every kind of owner.
 */
function defineOver(owner, prop, expected, replacement) {
  try {
    const slot = getOwnDescriptor(owner, prop);
    if (slot === undefined || ReflectApply(hasOwn, slot, ['value']) === false) return;
    if (slot.value !== expected || slot.writable !== true) return;
    defineProperty(owner, prop, descriptor({
      value: replacement, writable: slot.writable, enumerable: slot.enumerable, configurable: slot.configurable,
    }));
  } catch { /* a locked slot keeps the native */ }
}

/**
 * Give every accessor of the platform prototype a getter and a setter that
 * know a stand-in. For a stand-in a read is "nothing there", which is what it
 * is on uBO's stand-in, and a write keeps the value on the stand-in itself, as
 * a property of its own, so a handler hung on it is read back (and a stand-in
 * that has been locked keeps nothing, without a word, as a setter would). For
 * any other receiver both are the platform's.
 */
function quietAccessors(proto, isInert) {
  let names;
  try {
    names = ownKeys(proto);
  } catch {
    return;
  }
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    try {
      const slot = getOwnDescriptor(proto, name);
      if (slot === undefined || ReflectApply(hasOwn, slot, ['value']) || slot.configurable !== true) continue;
      const getter = typeof slot.get !== 'function' ? slot.get
        : wrapCallable(slot.get, (thisArg) => (isInert(thisArg) ? SKIP : undefined));
      const setter = typeof slot.set !== 'function' ? slot.set
        : wrapCallable(slot.set, (thisArg, callArgs) => {
          if (isInert(thisArg) === false) return undefined;
          defineProperty(thisArg, name, descriptor({
            value: argAt(callArgs, 0), writable: true, enumerable: true, configurable: true,
          }));
          return SKIP;
        });
      defineProperty(proto, name, descriptor({
        get: getter, set: setter, enumerable: slot.enumerable, configurable: slot.configurable,
      }));
    } catch { /* this one stays the platform's */ }
  }
}

/** What `createDataChannel` gives on a real connection. */
function inertChannel() {
  return { close() {}, send() {} };
}

/**
 * The object a hooked `new` evaluates to: a plain object with the prototype
 * `new` would have given it (a subclass's, or the platform's). Reading
 * `newTarget.prototype` can run the page's code; no hook is off while it does.
 */
function makeInert(newTarget, nativeProto) {
  let proto = isObject(nativeProto) ? nativeProto : null;
  try {
    const own = newTarget.prototype;
    if (isObject(own)) proto = own;
  } catch { /* keep the platform prototype */ }
  return createObject(proto);
}
