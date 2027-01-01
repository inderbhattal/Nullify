/**
 * scriptlet-channel.js — what the parties of the document-start channel agree
 * on (flag `docStartScriptlets`).
 *
 * Up to three kinds of script of ours run in a filtered frame at
 * `document_start`, and Chrome documents no order between them:
 *
 *   boot    the scriptlet dispatcher, MAIN world (src/scriptlets/boot-channel.js)
 *   relay   the isolated-world script that will carry the worker's reply to it
 *           (src/content/relay-channel.js)
 *   table   zero or more user scripts in the user-script world, each holding
 *           the specs a frame on its hosts needs, so they need not wait for
 *           the worker (src/scriptlets/table-runtime.js)
 *
 * They share the DOM and nothing else, and meet like this:
 *
 *   1. Every party picks a random name and dispatches a cancelable GREETING on
 *      the document carrying `<its role>:<its name>`.
 *   2. The boot listens for greetings. It cancels a relay's or a table's, which
 *      is how the sender learns it was heard (`dispatchEvent()` returns false),
 *      and from then on accepts one delivery on an event named after the
 *      sender's name.
 *   3. A relay or table that was not heard ran before the boot. It listens for
 *      the boot's own greeting and, on hearing it, greets again.
 *   4. A table delivers at once. The relay delivers when the worker has
 *      answered. A delivery is one cancelable event whose `detail` is the specs
 *      as a JSON string; the boot cancels it as the receipt.
 *   5. Whatever the boot runs from a table it reports, as delivered, to every
 *      relay it has heard, on a name derived from that relay's own
 *      (`earlyNoticeName`).
 *
 * Steps 1 to 3 happen inside the `document_start` batch, before the page has
 * run a line. Nobody listens for GREETING past the document's first DOM
 * mutation that is not ours: each party's MutationObserver sees it before the
 * parser can run a script, so a page that dispatches a greeting of its own
 * reaches no one.
 *
 * A spec runs at most once per document, whichever way it arrives. The boot
 * runs a table's specs only once a relay has been heard, and tells that relay
 * what it ran. The relay's later, complete list is deduplicated against the
 * table's by the one dispatcher. If that delivery is not taken — the page
 * called `document.open()` and every listener on the document is gone, say —
 * the content script passes what the relay was told to the worker, and the
 * worker's own injection leaves exactly those specs out. Without a relay the
 * table's specs are dropped unrun, and the fallback runs the whole list once.
 *
 * Only strings cross a world boundary, and nothing here is derived from the
 * extension: this module is bundled into MAIN-world scripts, so it names
 * neither the product nor what it does.
 */

/** The one fixed event name. Dispatched only while no page script has run. */
export const GREETING = 'c7b1e09f';

export const ROLE_BOOT = 'b';
export const ROLE_RELAY = 'r';
export const ROLE_TABLE = 't';

// How many windows `windowMayBePrepared` will look at before it stops looking
// and answers yes.
const WINDOW_WALK_LIMIT = 64;

/**
 * Could another window of this origin have reached into this one before our
 * `document_start` scripts ran?
 *
 * Everything the channel promises rests on "no page script has run here yet".
 * That is not true of every window. A browser may keep the Window of a frame's
 * (or a popup's) initial about:blank for the same-origin document loaded into
 * it next, and a same-origin window that already exists can in any case reach
 * a new one between its creation and its first script: replace
 * `EventTarget.prototype.addEventListener` there, or listen on the fixed name
 * and cancel whatever is said. Whether Chrome reuses the Window is what the
 * `window-reuse` probe of the detector fixture settles; until it has run in a
 * browser, such windows are left to the worker's own injection.
 *
 * So every party asks this first, and a party that is told yes does not greet
 * at all. The relay and the tables are the ones whose answer counts: they run
 * in worlds the page cannot write to, where `top`, `parent` and `opener` are
 * what the browser made them. In the page's own world `parent` and `opener`
 * are ordinary properties the preparing window may have overwritten, so the
 * boot's answer there is a second line, not the first.
 *
 * The answer is yes when any window other than this one can be read:
 *   - `parent` or `opener`;
 *   - any window in the tree below `top`, which finds a same-origin frame
 *     wherever it sits: a sibling under a cross-origin parent reaches this
 *     window through `parent.frames`, and is found the same way.
 * At `document_start` this window has no frames of its own yet, so what the
 * walk finds is what was there before it. The walk is bounded, and past the
 * bound the answer is yes.
 *
 * Only what a cross-origin window lets anyone read is touched on another
 * window: `location` (whose `href` throws across origins, which is the
 * test), `length` and the indexed frames. No prototype method is called:
 * this also runs in the page's world.
 *
 * @param {object} env this world's global
 * @returns {boolean}
 */
export function windowMayBePrepared(env) {
  const readable = (other) => {
    if (!other || other === env) return false;
    try {
      return typeof other.location.href === 'string';
    } catch {
      return false; // a cross-origin window: it cannot reach into this one
    }
  };
  try {
    if (readable(env.parent) || readable(env.opener)) return true;
    const top = env.top;
    if (!top) return false; // no window tree: not a frame at all
    const queue = [top];
    for (let at = 0; at < queue.length; at++) {
      const win = queue[at];
      if (readable(win)) return true;
      const count = win.length;
      if (typeof count !== 'number') continue;
      for (let i = 0; i < count; i++) {
        if (queue.length >= WINDOW_WALK_LIMIT) return true; // more than we will look at
        const child = win[i];
        if (child) queue[queue.length] = child;
      }
    }
    return false;
  } catch {
    return true; // a window that will not say where it sits is not one to trust
  }
}

/**
 * The event on which the boot tells a relay what it has run from tables. Named
 * after the relay's own name, which only the two of them hold.
 * @param {string} name the relay's name
 */
export function earlyNoticeName(name) {
  return `${name}.`;
}

/**
 * How much of "what ran early" a relay carries and the worker reads. A frame's
 * whole list is a few kilobytes at most; past these the relay says it cannot
 * know, and the worker then injects nothing rather than risk a second run.
 */
export const EARLY_RUN_MAX_ENTRIES = 32;
export const EARLY_RUN_MAX_CHARS = 262144;

/** The isolated-world property the relay leaves for the content script. */
export const RELAY_HOOK = '__scriptletRelay';

/**
 * Where a table's data waits, for the length of one injection, for the runtime
 * that is evaluated right after it. Removed by the runtime before it does
 * anything else, and by TABLE_CLEANUP_SOURCE if the runtime never ran.
 */
export const TABLE_HANDOFF = '__c7b1e09f';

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
 * @param {string} role the role expected to have sent it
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
 * One spec as it travels: `["name",["arg",…]]`. The dispatcher's
 * double-execution key is built from these two values, so every path that can
 * deliver a rule has to produce it through this one function.
 *
 * @param {{name: string, args?: unknown[]}} spec
 * @returns {string}
 */
export function encodeScriptletSpec(spec) {
  return JSON.stringify([spec.name, Array.isArray(spec.args) ? spec.args : []]);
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
    pairs.push(encodeScriptletSpec(spec));
  }
  return pairs.length === 0 ? '' : `[${pairs.join(',')}]`;
}

/**
 * The first of a table registration's three sources: park the table (a JSON
 * text) where the runtime, evaluated next in the same injection, will take it.
 * Generated code that runs in a page's user-script world, which the page's own
 * scripts cannot reach: it names nothing, and cannot throw.
 *
 * @param {string} json the table, as JSON text
 * @returns {string} JavaScript source
 */
export function tableDataSource(json) {
  return `try{Object.defineProperty(self,${JSON.stringify(TABLE_HANDOFF)},`
    + `{value:${JSON.stringify(json)},configurable:true})}catch(e){}`;
}

/** The third source: remove the hand-off if the runtime did not. */
export const TABLE_CLEANUP_SOURCE = `try{delete self[${JSON.stringify(TABLE_HANDOFF)}]}catch(e){}`;
