/**
 * relay-channel.js — the isolated-world end of the document-start channel.
 *
 * The protocol is described in src/shared/scriptlet-channel.js. This end runs
 * in the extension's isolated world, where no page script can reach a
 * prototype or a variable; what a page CAN do is dispatch events at the
 * document, so everything arriving that way is validated and nothing is ever
 * answered on a name the page could know:
 *
 *   - the greeting is answered by cancelling it, never with an event;
 *   - the fixed-name listener is released the moment the two sides meet, at
 *     the first DOM mutation if no boot comes (before the parser can run a
 *     page script), and in any case when the specs are handed over;
 *   - the delivery is one event on a 128-bit random name, carrying one string.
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

  let channel = null;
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

  function onGreeting(event) {
    const name = partnerName(event.detail, ROLE_BOOT);
    if (name === null) return; // our own greeting, or not one at all
    event.preventDefault(); // the boot reads this as "heard"
    channel = name;
    stopListening();
  }

  listening = true;
  doc.addEventListener(GREETING, onGreeting);
  const heard = doc.dispatchEvent(
    new CustomEventCtor(GREETING, { detail: `${ROLE_RELAY}:${own}`, cancelable: true })
  ) === false;
  if (heard) {
    // A boot was already listening and took our name.
    channel = own;
    stopListening();
  } else if (listening) {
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
      if (typeof payload !== 'string' || payload === '' || channel === null) return false;
      const name = channel;
      channel = null;
      return doc.dispatchEvent(new CustomEventCtor(name, { detail: payload, cancelable: true })) === false;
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
