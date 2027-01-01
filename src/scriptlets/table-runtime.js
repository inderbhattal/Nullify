/**
 * table-runtime.js — the code that runs in a page for one scriptlet table.
 *
 * A table is a `chrome.userScripts` registration for a set of hosts (flag
 * `docStartScriptlets`): three sources evaluated one after another at
 * `document_start`, in the user-script world, which the page's own scripts
 * cannot reach. The first parks the table's data, the
 * second is this file, the third removes the data if this file never ran
 * (src/shared/scriptlet-channel.js, `tableDataSource`). This file
 *
 *   1. takes the data and removes the hand-off, before anything else;
 *   2. finds the specs for this frame's hostname, the way the service worker
 *      would: the hostname and each of its parents, minus the entries a
 *      `~domain` exclusion rules out here;
 *   3. hands them to the scriptlet boot over the document-start channel, as a
 *      third party next to the relay.
 *
 * It holds no scriptlet and runs none. A frame it has nothing for hears
 * nothing from it: no greeting, no listener.
 *
 * It does not run in the page's world: a table holds rules for many hosts,
 * the user's own among them, and a page must not be able to read what the
 * user blocks elsewhere. It is still written as the boot is: everything
 * happens while this loads, except the wait for a boot that loads after it,
 * which uses only what was captured here and ends at the document's first DOM
 * mutation. No property is left on the global, nothing is added to the DOM,
 * and nothing thrown here reaches the page. What does cross into the page's
 * world is the one delivery: the specs for this frame's own hostname.
 *
 * The table, as JSON:
 *
 *   { "s": ["[\"name\",[\"arg\"]]", …],   each spec once, already serialised
 *     "h": { "example.com": [0, [3, "shop.example.com"]],
 *            "=github.io":  [1],
 *            "*":           [2] } }
 *
 * A plain key applies to that host and its subdomains; an `=` key to exactly
 * that host (the worker does not let a public suffix's rules reach the sites
 * below it); `*` to every host. An entry is a spec's index, or the index
 * followed by the hosts it is excluded on, each with its subdomains.
 */

import {
  GREETING, ROLE_BOOT, ROLE_TABLE, TABLE_HANDOFF, partnerName, randomChannelName,
} from '../shared/scriptlet-channel.js';
import { leftToWorker } from '../shared/left-to-worker.js';

const ReflectApply = Reflect.apply;
const JSONParse = JSON.parse;
const isArray = Array.isArray;
const hasOwnProperty = Object.prototype.hasOwnProperty;

const own = (object, key) => ReflectApply(hasOwnProperty, object, [key]);

/**
 * Take the table's JSON out of the hand-off and remove the hand-off, in that
 * order and whatever it holds.
 * @param {object} env The user-script world's global.
 * @returns {string|null}
 */
export function takeHandoff(env) {
  let text;
  try {
    text = env[TABLE_HANDOFF];
  } catch {
    text = undefined;
  }
  try {
    delete env[TABLE_HANDOFF];
  } catch { /* the cleanup source tries once more */ }
  return typeof text === 'string' ? text : null;
}

/** Lower case, no dot at either end: the shape the worker looks a hostname up in. */
function canonicalHostname(hostname) {
  if (typeof hostname !== 'string') return '';
  let host = hostname.toLowerCase();
  while (host.startsWith('.')) host = host.slice(1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

/**
 * The delivery payload for a frame on `hostname`: `[["name",["arg"]],…]`, or
 * the empty string when the table has nothing for it. Specs come out in the
 * order the rules were compiled in, each once.
 *
 * @param {{s: string[], h: Record<string, Array<number|Array<number|string>>>}} table
 * @param {string} hostname
 * @returns {string}
 */
export function lookupPayload(table, hostname) {
  if (!table || typeof table !== 'object') return '';
  const specs = table.s;
  const hosts = table.h;
  if (!isArray(specs) || !hosts || typeof hosts !== 'object') return '';
  const host = canonicalHostname(hostname);
  if (host === '') return '';

  const taken = [];
  const found = [];
  const collect = (key) => {
    if (!own(hosts, key)) return;
    const entries = hosts[key];
    if (!isArray(entries)) return;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const index = typeof entry === 'number' ? entry : (isArray(entry) ? entry[0] : -1);
      if (typeof index !== 'number' || index < 0 || taken[index] === true) continue;
      if (typeof specs[index] !== 'string') continue;
      let excluded = false;
      if (isArray(entry)) {
        for (let j = 1; j < entry.length; j++) {
          const barred = entry[j];
          if (typeof barred !== 'string') continue;
          if (host === barred || host.endsWith(`.${barred}`)) {
            excluded = true;
            break;
          }
        }
      }
      if (excluded) continue;
      taken[index] = true;
      found[found.length] = index;
    }
  };

  collect(`=${host}`);
  let domain = host;
  for (;;) {
    collect(domain);
    const dot = domain.indexOf('.');
    if (dot === -1) break;
    domain = domain.slice(dot + 1);
  }
  collect('*');

  if (found.length === 0) return '';
  found.sort((a, b) => a - b);
  let payload = '[';
  for (let i = 0; i < found.length; i++) {
    payload += (i === 0 ? '' : ',') + specs[found[i]];
  }
  return `${payload}]`;
}

/**
 * Hand `payload` to the boot: greet as a table, deliver as soon as a boot has
 * cancelled the greeting, and give up at the document's first DOM mutation.
 *
 * @param {object} env The user-script world's global.
 * @param {string} payload
 */
export function announceTable(env, payload) {
  const doc = env.document;
  const targetProto = env.EventTarget.prototype;
  const addListener = targetProto.addEventListener;
  const removeListener = targetProto.removeEventListener;
  const dispatch = targetProto.dispatchEvent;
  const CustomEventCtor = env.CustomEvent;
  const readDetail = Object.getOwnPropertyDescriptor(CustomEventCtor.prototype, 'detail').get;
  const Observer = env.MutationObserver;
  const canWait = typeof Observer === 'function';
  const observe = canWait ? Observer.prototype.observe : null;
  const disconnect = canWait ? Observer.prototype.disconnect : null;
  const name = randomChannelName(env.crypto);
  const greeting = `${ROLE_TABLE}:${name}`;

  let listening = false;
  let observer = null;
  let delivered = false;

  const stopListening = () => {
    if (!listening) return;
    listening = false;
    ReflectApply(removeListener, doc, [GREETING, onGreeting]);
    if (observer !== null) {
      ReflectApply(disconnect, observer, []);
      observer = null;
    }
  };

  const greet = () => {
    if (delivered) return;
    const cancelled = ReflectApply(dispatch, doc, [
      new CustomEventCtor(GREETING, { detail: greeting, cancelable: true }),
    ]) === false;
    if (!cancelled) return;
    // A boot took our name and is listening on it.
    delivered = true;
    stopListening();
    ReflectApply(dispatch, doc, [new CustomEventCtor(name, { detail: payload, cancelable: true })]);
  };

  function onGreeting(event) {
    let detail;
    try {
      detail = ReflectApply(readDetail, event, []);
    } catch {
      return;
    }
    // A boot has just loaded and is listening now. Say who we are again.
    if (partnerName(detail, ROLE_BOOT) !== null) greet();
  }

  listening = true;
  ReflectApply(addListener, doc, [GREETING, onGreeting]);
  greet();
  if (listening) {
    if (!canWait) {
      stopListening(); // a wait that cannot be bounded is not started
    } else {
      observer = new Observer(stopListening);
      ReflectApply(observe, observer, [doc, { childList: true, subtree: true }]);
    }
  }
}

/**
 * The whole run: take the data, look this frame up, announce what was found.
 * Never throws.
 * @param {object} env The user-script world's global.
 */
export function startTable(env) {
  const text = takeHandoff(env);
  if (text === null) return;
  // Not a document this path serves (left-to-worker.js). In a frame a table
  // has no business: it is registered for top-level documents, and one that a
  // build registered for every frame finds this file inert there. In a window
  // another same-origin window could have prepared, what cancels a greeting
  // may not be the boot, and would be handed this document's specs. The table
  // stays silent; the relay does too, so the worker injects.
  if (leftToWorker(env)) return;
  try {
    const payload = lookupPayload(JSONParse(text), env.location.hostname);
    if (payload !== '') announceTable(env, payload);
  } catch {
    // A table that cannot be read or announced is a table this frame does
    // without: the relay still brings the whole list.
  }
}
