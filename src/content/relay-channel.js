/**
 * relay-channel.js — the isolated-world end of the document-start channel.
 *
 * The protocol is described in src/shared/scriptlet-channel.js. This end runs
 * in the extension's isolated world, where no page script can reach a
 * prototype or a variable; what a page CAN do is dispatch events at the
 * document, so everything arriving that way is validated:
 *
 *   - it greets when it loads, and once more each time it hears a boot greet,
 *     until a boot has cancelled one of its greetings;
 *   - it listens on the fixed name only until then, or until the first DOM
 *     mutation if no boot comes (before the parser can run a page script), and
 *     in any case no longer than the moment the specs are handed over;
 *   - the delivery is one event on its own 128-bit random name, carrying one
 *     string.
 *
 * `deliver()` reports whether a boot took the specs. When it did not — no
 * boot in this frame, or one that could not read them — the content script
 * asks the worker to inject the way it always has.
 */

import { GREETING, RELAY_HOOK, ROLE_BOOT, ROLE_RELAY, partnerName, randomChannelName } from '../shared/scriptlet-channel.js';

/**
 * Greet the boot and wait for it within `document_start`.
 *
 * @param {object} env This world's global.
 * @returns {{ deliver: (payload: string) => boolean }}
 */
export function startRelay(env) {
  const doc = env.document;
  const own = randomChannelName(env.crypto);
  const CustomEventCtor = env.CustomEvent;

  let heard = false;
  let spent = false;
  let listening = false;
  let observer = null;

  const stopListening = () => {
    if (!listening) return;
    listening = false;
    doc.removeEventListener(GREETING, onGreeting);
    if (observer !== null) {
      observer.disconnect();
      observer = null;
    }
  };

  const greet = () => {
    const cancelled = doc.dispatchEvent(
      new CustomEventCtor(GREETING, { detail: `${ROLE_RELAY}:${own}`, cancelable: true })
    ) === false;
    if (cancelled) {
      // A boot took our name: it will accept the delivery on it.
      heard = true;
      stopListening();
    }
  };

  function onGreeting(event) {
    // Ours, a table's, or not a greeting at all: only a boot is answered.
    if (partnerName(event.detail, ROLE_BOOT) === null) return;
    // A boot has just loaded and is listening now. Say who we are again.
    greet();
  }

  listening = true;
  doc.addEventListener(GREETING, onGreeting);
  greet();
  if (listening) {
    if (typeof env.MutationObserver !== 'function') {
      stopListening(); // a wait that cannot be bounded is not started
    } else {
      observer = new env.MutationObserver(stopListening);
      observer.observe(doc, { childList: true, subtree: true });
    }
  }

  return {
    /**
     * Hand the frame's specs to the boot. One delivery per document.
     * @param {string} payload `encodeScriptletSpecs()` output
     * @returns {boolean} true only when a boot took it
     */
    deliver(payload) {
      // Whatever happens next, nothing can meet us any more.
      stopListening();
      if (typeof payload !== 'string' || payload === '' || !heard || spent) return false;
      spent = true;
      return doc.dispatchEvent(new CustomEventCtor(own, { detail: payload, cancelable: true })) === false;
    },
  };
}

/**
 * Start the relay and leave the content script one way to reach it: a
 * non-enumerable function on this world's global, which removes itself when
 * called. The page's world cannot see it. If the relay cannot start, no hook
 * is left, and the content script reports the specs undelivered.
 *
 * @param {object} env This world's global.
 */
export function installRelayHook(env) {
  let relay;
  try {
    relay = startRelay(env);
  } catch {
    return;
  }
  Object.defineProperty(env, RELAY_HOOK, {
    configurable: true,
    enumerable: false,
    writable: false,
    value: (payload) => {
      delete env[RELAY_HOOK];
      return relay.deliver(payload);
    },
  });
}
