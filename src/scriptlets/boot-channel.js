/**
 * boot-channel.js — the MAIN-world hub of the document-start channel.
 *
 * The protocol is described in src/shared/scriptlet-channel.js. This end runs
 * in the page's own world, so it is written for a hostile one:
 *
 *   - Everything it will ever call is captured while it loads, at
 *     `document_start`, before a page script exists. After that it touches no
 *     prototype and no global: a page that replaces `JSON.parse`,
 *     `EventTarget.prototype.removeEventListener` or the `detail` getter is
 *     neither obeyed nor handed one of our objects.
 *   - "Before a page script exists" is not true of every window. Another
 *     window of the same origin — a parent frame, an opener — may have reached
 *     into this one before it loaded, and then nothing captured here can be
 *     trusted. Where the boot can tell, it declines the channel altogether
 *     (`realmMayBePrepared`), and the frame is served by the worker's own
 *     injection, as every frame was before this path existed.
 *   - It adds no property to the global and no node or attribute to the DOM.
 *   - It listens on the fixed name only until the document's first DOM
 *     mutation that is not its own. A MutationObserver callback is a
 *     microtask, and the parser performs a microtask checkpoint before it
 *     runs a script, so the listener is gone before the page's first script
 *     can dispatch anything at it. Scriptlets it runs itself may touch the
 *     DOM; their records are taken back (`takeRecords()`) so that they do not
 *     end the wait for a party that has yet to load. With no MutationObserver
 *     to bound the wait, it does not wait.
 *   - Each party it has heard gets an event name made of 128 random bits that
 *     only that party holds. One delivery is accepted on it, then it is
 *     released as well.
 *
 * At most once. A table's specs run only when a relay has been heard; until
 * then they are held, and if the wait ends without one they are dropped,
 * unrun. Whatever is run from a table is reported to the relay first, as it
 * was delivered. So when the relay's own delivery is not taken — the page
 * called `document.open()` and every listener on the document is gone, or the
 * delivery could not be read — the worker's injection can leave out exactly
 * what ran here, and a frame without a relay has run nothing here when that
 * injection runs everything.
 */

import {
  GREETING, ROLE_BOOT, ROLE_RELAY, ROLE_TABLE, earlyNoticeName, partnerName, randomChannelName,
} from '../shared/scriptlet-channel.js';

// Language natives, taken from this realm as the bundle loads.
const ReflectApply = Reflect.apply;
const JSONParse = JSON.parse;
const isArray = Array.isArray;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

/**
 * Could another window of this origin have reached into this one before our
 * scripts ran?
 *
 * A browser may keep the Window of a frame's (or a popup's) initial
 * about:blank for the same-origin document that is loaded into it next. The
 * page that created the frame can write to that Window first — replace
 * `EventTarget.prototype.addEventListener`, listen on the fixed name — and
 * everything this file captures "before any page script" is then the page's.
 * Whether Chrome does so is settled by the `window-reuse` probe of the
 * detector fixture; until that has run in a browser, such windows are left to
 * the worker's own injection.
 *
 * What can be told from in here:
 *   - this is not the top window, and the top window's location can be read.
 *     `top` and `location` cannot be redefined by a page, and reading a
 *     cross-origin window's `location.href` throws;
 *   - the same for `parent`, which covers a same-origin parent below a
 *     cross-origin top;
 *   - there is an `opener` whose location can be read.
 *
 * What cannot: `parent` and `opener` are ordinary properties, so the window
 * that prepared this one can also have hidden itself from both. A same-origin
 * top cannot hide.
 *
 * @param {object} env The MAIN world's global.
 * @returns {boolean}
 */
export function realmMayBePrepared(env) {
  const sameOrigin = (other) => {
    if (!other || other === env) return false;
    try {
      return typeof other.location.href === 'string';
    } catch {
      return false; // a cross-origin window: it cannot reach into this one
    }
  };
  try {
    return sameOrigin(env.top) || sameOrigin(env.parent) || sameOrigin(env.opener);
  } catch {
    return true; // a world that will not even say where it sits is not one to trust
  }
}

/**
 * @param {object} env The MAIN world's global. Read once, here; never written.
 * @param {(name: string, args: unknown[]) => void} run The registry's dispatcher.
 */
export function startBoot(env, run) {
  let doc;
  let addListener;
  let removeListener;
  let dispatch;
  let readDetail;
  let preventDefault;
  let CustomEventCtor;
  let greetingEvent;
  let Observer;
  let observe;
  let disconnect;
  let takeRecords;
  try {
    doc = env.document;
    if (!doc) return;
    if (realmMayBePrepared(env)) return;
    const targetProto = env.EventTarget.prototype;
    addListener = targetProto.addEventListener;
    removeListener = targetProto.removeEventListener;
    dispatch = targetProto.dispatchEvent;
    CustomEventCtor = env.CustomEvent;
    readDetail = getOwnPropertyDescriptor(CustomEventCtor.prototype, 'detail').get;
    preventDefault = env.Event.prototype.preventDefault;
    const own = randomChannelName(env.crypto);
    greetingEvent = new CustomEventCtor(GREETING, { detail: `${ROLE_BOOT}:${own}`, cancelable: true });
    Observer = env.MutationObserver;
    if (typeof Observer === 'function') {
      observe = Observer.prototype.observe;
      disconnect = Observer.prototype.disconnect;
      takeRecords = Observer.prototype.takeRecords;
    }
  } catch {
    // A world this cannot be set up in gets no channel; the worker injects
    // this frame's scriptlets the way it always has.
    return;
  }

  let listening = false;
  let observer = null;
  // A relay has handed over, or tried to: from here the worker's list speaks
  // for this frame, and nothing a table brings is run any more.
  let relayDelivered = false;
  const relays = []; // the names of the relays heard
  let held = []; // { specs, payload } from tables, waiting for a relay
  const ranEarly = []; // the payloads run from tables, as they were delivered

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
    // Whatever those scriptlets did to the DOM was ours, not the page's: it
    // must not end the wait for a party that has not loaded yet.
    if (observer !== null) ReflectApply(takeRecords, observer, []);
  };

  const tell = (relayName, payload) => {
    try {
      ReflectApply(dispatch, doc, [new CustomEventCtor(earlyNoticeName(relayName), { detail: payload })]);
    } catch { /* that relay then reports nothing run here */ }
  };

  // Told first, run second: a spec that was reported and then somehow not run
  // is missed once; one that ran unreported could run twice.
  const runFromTable = (entry) => {
    ranEarly[ranEarly.length] = entry.payload;
    for (let i = 0; i < relays.length; i++) tell(relays[i], entry.payload);
    runSpecs(entry.specs);
  };

  const stopGreeting = () => {
    if (!listening) return;
    listening = false;
    // No relay can be heard any more, so nothing vouches for what is held.
    held = [];
    ReflectApply(removeListener, doc, [GREETING, onGreeting]);
    if (observer !== null) {
      ReflectApply(disconnect, observer, []);
      observer = null;
    }
  };

  // Deliveries may arrive long after load, with the page's scripts running:
  // captured natives only, and nothing is acknowledged until it has been read.
  const openChannel = (name, role) => {
    const onDelivery = (event) => {
      const payload = detailOf(event);
      if (typeof payload !== 'string') return;
      let specs = null;
      try {
        specs = JSONParse(payload);
      } catch {
        specs = null;
      }
      const readable = isArray(specs);

      if (role === ROLE_RELAY) {
        relayDelivered = true;
        // Unacknowledged, the worker injects this frame's list itself, minus
        // what the relay was told ran here.
        if (!readable) return;
        ReflectApply(preventDefault, event, []);
        ReflectApply(removeListener, doc, [name, onDelivery]);
        runSpecs(specs);
        return;
      }

      if (!readable) return;
      ReflectApply(preventDefault, event, []);
      ReflectApply(removeListener, doc, [name, onDelivery]);
      if (relayDelivered) return;
      const entry = { specs, payload };
      if (relays.length !== 0) runFromTable(entry);
      else if (listening) held[held.length] = entry;
    };
    ReflectApply(addListener, doc, [name, onDelivery]);
  };

  function onGreeting(event) {
    const detail = detailOf(event);
    let role = ROLE_RELAY;
    let name = partnerName(detail, ROLE_RELAY);
    if (name === null) {
      role = ROLE_TABLE;
      name = partnerName(detail, ROLE_TABLE);
    }
    if (name === null) return; // our own greeting, or not one at all
    ReflectApply(preventDefault, event, []); // the sender reads this as "heard"
    openChannel(name, role);
    if (role !== ROLE_RELAY) return;
    // A relay that loads after another one is told what has run so far.
    for (let i = 0; i < ranEarly.length; i++) tell(name, ranEarly[i]);
    relays[relays.length] = name;
    if (relays.length === 1) {
      const waiting = held;
      held = [];
      for (let i = 0; i < waiting.length; i++) runFromTable(waiting[i]);
    }
  }

  try {
    listening = true;
    ReflectApply(addListener, doc, [GREETING, onGreeting]);
    // Whoever loaded before us is waiting for this, and greets again while it
    // is being dispatched.
    ReflectApply(dispatch, doc, [greetingEvent]);
    if (typeof Observer !== 'function') {
      stopGreeting();
    } else {
      observer = new Observer(stopGreeting);
      ReflectApply(observe, observer, [doc, { childList: true, subtree: true }]);
    }
  } catch {
    try { stopGreeting(); } catch { /* nothing more can be released */ }
  }
}
