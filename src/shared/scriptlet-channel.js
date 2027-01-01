/**
 * scriptlet-channel.js — what the two ends of the document-start channel
 * agree on (flag `docStartScriptlets`).
 *
 * Two scripts of ours run in every filtered frame at `document_start`: the
 * scriptlet boot in the page's MAIN world (src/scriptlets/boot-channel.js) and
 * a relay in the extension's isolated world (src/content/relay-channel.js).
 * They share the DOM and nothing else, and Chrome documents no order between
 * them, so they meet like this:
 *
 *   1. Each side picks a random name, starts listening for GREETING on the
 *      document, and dispatches a cancelable GREETING carrying
 *      `<its role>:<its name>`.
 *   2. Whichever side was already listening takes the other's greeting and
 *      cancels it. The sender sees `dispatchEvent()` return false: it was
 *      heard. Both now hold the one name that crossed, both stop listening for
 *      GREETING, and that name is the channel.
 *   3. The relay later dispatches one cancelable event named after the
 *      channel, its `detail` the page's scriptlet specs as a JSON string. The
 *      boot runs them and cancels the event, which is the relay's receipt.
 *
 * All of step 1 and 2 happens inside the `document_start` batch, before the
 * page has run a line. A side whose partner never arrives keeps its GREETING
 * listener only until the document's first DOM mutation, which its
 * MutationObserver sees before the parser can run a script.
 *
 * Only strings cross the world boundary, and nothing here is derived from the
 * extension: this module is bundled into the MAIN-world script, so it names
 * neither the product nor what it does.
 */

/** The one fixed event name. Dispatched only while no page script has run. */
export const GREETING = 'c7b1e09f';

export const ROLE_BOOT = 'b';
export const ROLE_RELAY = 'r';

/** The isolated-world property the relay leaves for the content script. */
export const RELAY_HOOK = '__scriptletRelay';

const NAME_LENGTH = 32;
const HEX = '0123456789abcdef';

/**
 * A fresh channel name: 128 random bits as lowercase hex.
 * @param {Crypto} cryptoObject
 */
export function randomChannelName(cryptoObject) {
  const bytes = cryptoObject.getRandomValues(new Uint8Array(NAME_LENGTH / 2));
  let name = '';
  for (let i = 0; i < bytes.length; i++) {
    name += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
  }
  return name;
}

/**
 * The name a greeting from `role` carries, or null for anything else.
 *
 * Indexing and comparison only: this also runs in the MAIN world, where every
 * `String.prototype` method is the page's to replace.
 *
 * @param {unknown} detail
 * @param {string} role ROLE_BOOT or ROLE_RELAY — the role expected to have sent it
 * @returns {string|null}
 */
export function partnerName(detail, role) {
  if (typeof detail !== 'string' || detail.length !== NAME_LENGTH + 2) return null;
  if (detail[0] !== role || detail[1] !== ':') return null;
  let name = '';
  for (let i = 2; i < detail.length; i++) {
    const c = detail[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return null;
    name += c;
  }
  return name;
}

/**
 * The delivery payload for a frame: `[[name, args], …]` as JSON, or the empty
 * string when there is nothing to run. Only the two fields a scriptlet needs
 * leave the worker — a stored rule also carries every domain it is scoped to.
 *
 * @param {Array<{name: string, args?: unknown[]}>} specs
 * @returns {string}
 */
export function encodeScriptletSpecs(specs) {
  const pairs = [];
  for (const spec of Array.isArray(specs) ? specs : []) {
    if (!spec || typeof spec.name !== 'string') continue;
    pairs.push([spec.name, Array.isArray(spec.args) ? spec.args : []]);
  }
  return pairs.length === 0 ? '' : JSON.stringify(pairs);
}
