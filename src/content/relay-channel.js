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
 * boot in this frame, one that could not read them, or a page that has since
 * erased every listener on the document — the content script asks the worker
 * to inject the way it always has.
 *
 * Before that, a boot may already have run some of the frame's specs from a
 * table. It says which, on a name derived from ours, and `ranEarly()` hands
 * that on so the worker's injection can leave them out.
 */

import {
  EARLY_RUN_MAX_CHARS, EARLY_RUN_MAX_ENTRIES, GREETING, RELAY_HOOK, ROLE_BOOT, ROLE_RELAY,
  earlyNoticeName, leftToWorkerOnce, partnerName, randomChannelName,
} from '../shared/scriptlet-channel.js';

/**
 * Greet the boot and wait for it within `document_start`.
 *
 * @param {object} env This world's global.
 * @returns {{ deliver: (payload: string) => boolean, ranEarly: () => string[]|null }|null}
 *   null: this is not a document the path serves, and there is no relay in it
 */
export function startRelay(env) {
  // Not a document this path serves (left-to-worker.js): a frame, a document
  // that is being prerendered, or a window another same-origin window could
  // have prepared, where whatever answers a greeting may be the page, which
  // could then take the delivery and leave the document with no scriptlet at
  // all. There is no relay here: nothing is said, nothing is listened for and
  // no hook is left. No table reaches a boot here either (they ask the same
  // question), so nothing can have run early, and the worker injects such a
  // document itself. This world is the one to ask: the page cannot redefine
  // `top`, `parent` or `opener` in it. (An opener can disown the window,
  // and then `opener` is null here as everywhere: that is a limit of the
  // design, stated in left-to-worker.js.) It is asked once for the document:
  // the content script, which tells the worker, gets the very same answer.
  if (leftToWorkerOnce(env)) return null;
  const doc = env.document;
  const own = randomChannelName(env.crypto);
  const noticeName = earlyNoticeName(own);
  const CustomEventCtor = env.CustomEvent;

  let heard = false;
  let spent = false;
  let listening = false;
  let observer = null;
  // What a boot says it ran from tables, each as the table delivered it.
  const early = [];
  let earlyChars = 0;
  let earlyUnknown = false;

  function onNotice(event) {
    const payload = event.detail;
    if (typeof payload !== 'string') return;
    if (early.length >= EARLY_RUN_MAX_ENTRIES || earlyChars + payload.length > EARLY_RUN_MAX_CHARS) {
      earlyUnknown = true; // more than this carries: say so rather than guess
      return;
    }
    early.push(payload);
    earlyChars += payload.length;
  }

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
    // A boot that hears this may run what tables left with it, and report it,
    // while the greeting is still being dispatched: listen for that first.
    doc.addEventListener(noticeName, onNotice);
    const cancelled = doc.dispatchEvent(
      new CustomEventCtor(GREETING, { detail: `${ROLE_RELAY}:${own}`, cancelable: true })
    ) === false;
    if (cancelled) {
      // A boot took our name: it will accept the delivery on it, and until
      // then tells us on `noticeName` what it runs.
      heard = true;
      stopListening();
    } else {
      doc.removeEventListener(noticeName, onNotice); // nobody there to tell us anything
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
      // Whatever happens next, nothing can meet us any more. A table runs only
      // inside document_start, so nothing more is reported either.
      stopListening();
      doc.removeEventListener(noticeName, onNotice);
      if (typeof payload !== 'string' || payload === '' || !heard || spent) return false;
      spent = true;
      return doc.dispatchEvent(new CustomEventCtor(own, { detail: payload, cancelable: true })) === false;
    },
    /**
     * What a boot reported running from tables before the hand-over, each
     * entry a JSON list of `[name, args]` pairs.
     * @returns {string[]|null} null when it was more than a relay carries
     */
    ranEarly() {
      return earlyUnknown ? null : early.slice();
    },
  };
}

/**
 * Start the relay and leave the content script one way to reach it: a
 * non-enumerable function on this world's global, which removes itself when
 * called. It answers `true` when a boot took the specs, and otherwise
 * `{ ran }`: what a boot had already run from tables (null if that is not
 * known). The page's world cannot see it. If the relay cannot start, no hook
 * is left, and the content script reports the specs undelivered. In a document
 * the path does not serve there is no relay and no hook either: the worker
 * injects it without being asked twice.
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
  if (relay === null) return;
  Object.defineProperty(env, RELAY_HOOK, {
    configurable: true,
    enumerable: false,
    writable: false,
    value: (payload) => {
      delete env[RELAY_HOOK];
      if (relay.deliver(payload)) return true;
      return { ran: relay.ranEarly() };
    },
  });
}
