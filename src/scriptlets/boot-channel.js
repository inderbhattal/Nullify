/**
 * boot-channel.js — the MAIN-world end of the document-start channel.
 *
 * The protocol is described in src/shared/scriptlet-channel.js. This end runs
 * in the page's own world, so it is written for a hostile one:
 *
 *   - Everything it will ever call is captured while it loads, at
 *     `document_start`, before a page script exists. After that it touches no
 *     prototype and no global: a page that replaces `JSON.parse`,
 *     `EventTarget.prototype.removeEventListener` or the `detail` getter is
 *     neither obeyed nor handed one of our objects.
 *   - It adds no property to the global and no node or attribute to the DOM.
 *   - The fixed-name listener is released the moment the two sides meet. If no
 *     relay comes, it is released at the document's first DOM mutation: a
 *     MutationObserver callback is a microtask, and the parser performs a
 *     microtask checkpoint before it runs a script, so the listener is gone
 *     before the page's first script can dispatch anything at it. With no
 *     MutationObserver to bound the wait, it does not wait.
 *   - Once the channel exists it is an event name made of 128 random bits that
 *     only the relay holds. One delivery is accepted on it, then it is released
 *     as well.
 */

import { GREETING, ROLE_BOOT, ROLE_RELAY, partnerName, randomChannelName } from '../shared/scriptlet-channel.js';

// Language natives, taken from this realm as the bundle loads.
const ReflectApply = Reflect.apply;
const JSONParse = JSON.parse;
const isArray = Array.isArray;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

/**
 * @param {object} env The MAIN world's global. Read once, here; never written.
 * @param {(name: string, args: unknown[]) => void} run The registry's dispatcher.
 */
export function startBoot(env, run) {
  let doc;
  let own;
  let addListener;
  let removeListener;
  let dispatch;
  let readDetail;
  let preventDefault;
  let greetingEvent;
  let Observer;
  let observe;
  let disconnect;
  try {
    doc = env.document;
    if (!doc) return;
    const targetProto = env.EventTarget.prototype;
    addListener = targetProto.addEventListener;
    removeListener = targetProto.removeEventListener;
    dispatch = targetProto.dispatchEvent;
    readDetail = getOwnPropertyDescriptor(env.CustomEvent.prototype, 'detail').get;
    preventDefault = env.Event.prototype.preventDefault;
    own = randomChannelName(env.crypto);
    greetingEvent = new env.CustomEvent(GREETING, { detail: `${ROLE_BOOT}:${own}`, cancelable: true });
    Observer = env.MutationObserver;
    if (typeof Observer === 'function') {
      observe = Observer.prototype.observe;
      disconnect = Observer.prototype.disconnect;
    }
  } catch {
    // A world this cannot be set up in gets no channel; the worker injects
    // this frame's scriptlets the way it always has.
    return;
  }

  let channel = null;
  let greeting = false;
  let observer = null;
  let delivered = false;

  const detailOf = (event) => {
    try {
      return ReflectApply(readDetail, event, []);
    } catch {
      return undefined; // not a CustomEvent
    }
  };

  const runSpecs = (specs) => {
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      if (!isArray(spec) || typeof spec[0] !== 'string' || !isArray(spec[1])) continue;
      run(spec[0], spec[1]);
    }
  };

  // May run long after load, with the page's scripts running: captured natives
  // only, and nothing is acknowledged until it has been read.
  const onDelivery = (event) => {
    if (delivered) return;
    const payload = detailOf(event);
    if (typeof payload !== 'string') return;
    let specs;
    try {
      specs = JSONParse(payload);
    } catch {
      return;
    }
    if (!isArray(specs)) return;
    delivered = true;
    ReflectApply(preventDefault, event, []);
    ReflectApply(removeListener, doc, [channel, onDelivery]);
    runSpecs(specs);
  };

  const stopGreeting = () => {
    if (!greeting) return;
    greeting = false;
    ReflectApply(removeListener, doc, [GREETING, onGreeting]);
    if (observer !== null) {
      ReflectApply(disconnect, observer, []);
      observer = null;
    }
  };

  const openChannel = (name) => {
    stopGreeting();
    channel = name;
    ReflectApply(addListener, doc, [name, onDelivery]);
  };

  function onGreeting(event) {
    const name = partnerName(detailOf(event), ROLE_RELAY);
    if (name === null) return; // our own greeting, or not one at all
    ReflectApply(preventDefault, event, []);
    openChannel(name);
  }

  try {
    greeting = true;
    ReflectApply(addListener, doc, [GREETING, onGreeting]);
    const heard = ReflectApply(dispatch, doc, [greetingEvent]) === false;
    if (heard) {
      // A relay was already listening and took our name.
      openChannel(own);
    } else if (greeting) {
      if (typeof Observer !== 'function') {
        stopGreeting();
      } else {
        observer = new Observer(stopGreeting);
        ReflectApply(observe, observer, [doc, { childList: true, subtree: true }]);
      }
    }
  } catch {
    try { stopGreeting(); } catch { /* nothing more can be released */ }
  }
}
