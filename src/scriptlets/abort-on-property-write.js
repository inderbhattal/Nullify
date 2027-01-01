import { ABORT_MESSAGE } from './shared-utils.js';
import { acceptsHooks } from './call-hooks.js';

/**
 * abort-on-property-write.js
 *
 * Throws when a script attempts to WRITE the specified property.
 * Useful for stopping ad-network initialization.
 *
 * uBlock Origin equivalent: aopw / abort-on-property-write
 */
export function abortOnPropertyWrite(prop) {
  if (!prop) return;

  const parts = prop.split('.');
  const lastProp = parts[parts.length - 1];

  let obj = window;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (obj[p] === undefined || obj[p] === null) return;
    obj = obj[p];
  }

  const descriptor = Object.getOwnPropertyDescriptor(obj, lastProp);
  // Read from the descriptor's own fields only: one it does not have would be
  // found on Object.prototype.
  const own = (field) => (descriptor !== undefined && Object.prototype.hasOwnProperty.call(descriptor, field)
    ? descriptor[field] : undefined);
  const pageGetter = own('get');
  // What a plain property held. Kept here, so that a rule which hooks this
  // same path afterwards can be put underneath the trap: the page's writes
  // abort, and a hook is not one of them.
  let held = own('value');

  const trap = {
    __proto__: null,
    configurable: true,
    enumerable: own('enumerable') ?? true,
    get: pageGetter ?? (() => held),
    set() {
      throw new ReferenceError(ABORT_MESSAGE);
    },
  };
  Object.defineProperty(obj, lastProp, trap);
  if (pageGetter === undefined) {
    acceptsHooks(trap.set, { read: () => held, store: (hook) => { held = hook; } });
  }
}
