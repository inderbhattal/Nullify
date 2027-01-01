/**
 * scriptlets/index.js
 *
 * The boot-key boot: the entry of dist/scriptlets-world.js, which the service
 * worker loads into a page's MAIN world with `chrome.scripting.executeScript`.
 * The table and the dispatcher live in registry.js; this file only publishes
 * the dispatcher under the capability key the worker seeded, and re-exports
 * the registry so everything that imported it from here still can.
 */

import {
  createDispatcher,
  REGISTRY,
  TRUSTED_SCRIPTLETS,
  getScriptletTrustRequirement,
} from './registry.js';

// One dispatcher per load of this bundle, as before the split: the
// double-execution guard and the unknown-name counters belong to this load.
const { run, getUnknownScriptlets } = createDispatcher();

// ---------------------------------------------------------------------------
// Public API — capability token handed to the bundle by the service worker.
// ---------------------------------------------------------------------------
// The SW injects a global `__nullifyBootKey` (non-writable, non-configurable,
// non-enumerable — see seedBootKey in the service worker) before loading this
// bundle. We register the dispatcher under that key (non-enumerable +
// non-configurable so page scripts can't enumerate or replace it).
//
// No fixed sentinel. No randomized `__nu*` prefix exposed via Object.keys.
// If the boot key is missing (e.g. direct <script> load) we refuse to
// register — the SW is the only legitimate caller.
//
// §4.24 (REVIEW-2026-07): the key must match the SW generator's exact shape.
// A page that raced the seed→load gap and redefined the boot property to an
// arbitrary string must not get the dispatcher registered under a name it
// chose. `__n_` + 32 lowercase hex chars is the only shape the SW ever seeds.
const BOOT_KEY_SHAPE = /^__n_[0-9a-f]{32}$/;
const bootKey = globalThis.__nullifyBootKey;
if (typeof bootKey === 'string' && BOOT_KEY_SHAPE.test(bootKey)) {
  try {
    // `getUnknownScriptlets` rides along so the SW can read back which
    // scriptlet names this page failed to resolve (§5.22). Without it the
    // registry-miss counter has no consumer and a coverage regression is
    // invisible in production, which is how the rate reached 20%. The SW's
    // `verifyScriptletRegistry` admits exactly these two keys, both callable;
    // widening the shape costs nothing against a forger, who could always
    // satisfy the one-key form.
    Object.defineProperty(window, bootKey, {
      __proto__: null,
      value: Object.freeze({ run, getUnknownScriptlets }),
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    // Attacker pre-claimed the key with a non-configurable descriptor — refuse
    // to register. We cannot remove the page's object, so the SW re-verifies
    // the registry's descriptor shape after this bundle loads and refuses to
    // hand it any scriptlet specs (§4.24 layered fix 2).
  }
  // NOTE (§4.24): the boot key is deliberately NOT deleted anymore. The SW
  // seeds it configurable:false (so a polling page can't redefine it in the
  // seed→load gap), which also makes it undeletable. A frozen, non-enumerable
  // random string left on the global is harmless.
}

export {
  run,
  getUnknownScriptlets,
  REGISTRY,
  TRUSTED_SCRIPTLETS,
  getScriptletTrustRequirement,
};
