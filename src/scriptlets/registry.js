/**
 * scriptlets/registry.js
 *
 * The scriptlet table and its dispatcher: every bundled scriptlet by name
 * (uBO aliases included), the trust list, `run()` with its double-execution
 * guard, and the unknown-name counters.
 *
 * This module runs in the MAIN world of the page and installs nothing there.
 * Two boots sit on top of it, one per bundle:
 *
 *   - index.js      the boot-key boot the service worker reaches through
 *                   `chrome.scripting.executeScript` (dist/scriptlets-world.js)
 *   - main-boot.js  the document-start boot, which keeps no global (flag
 *                   `docStartScriptlets`, dist/scriptlets-main.js)
 */

import { abortOnPropertyRead } from './abort-on-property-read.js';
import { abortOnPropertyWrite } from './abort-on-property-write.js';
import { setConstant } from './set-constant.js';
import { abortCurrentInlineScript } from './abort-current-inline-script.js';
import { jsonPrune, jsonPruneFetchResponse, jsonPruneXhrResponse } from './json-prune.js';
import { preventFetch } from './prevent-fetch.js';
import { preventXhr } from './prevent-xhr.js';
import { removeAttr } from './remove-attr.js';
import { addClass } from './add-class.js';
import { removeClass } from './remove-class.js';
import { noeval } from './noeval.js';
import { noEvalIf } from './noeval-if.js';
import { noWebrtc } from './nowebrtc.js';
import { preventBab } from './prevent-bab.js';
import { noSetTimeout } from './no-set-timeout-if.js';
import { noSetInterval } from './no-set-interval-if.js';
import { preventAddEventListener } from './prevent-add-event-listener.js';
import { setCookie } from './set-cookie.js';
import { trustedSetCookie, trustedSetCookieReload } from './trusted-set-cookie.js';
import { setCookiePath } from './set-cookie-reload.js';
import { removeCookie } from './remove-cookie.js';
import { removeNodeText, replaceNodeText } from './replace-node-text.js';
import { disableNewtabLinks } from './disable-newtab-links.js';
import { adjustSetTimeout } from './adjust-set-timeout.js';
import { adjustSetInterval } from './adjust-set-interval.js';
import { noWindowOpenIf } from './no-window-open-if.js';
import { preventWindowOpen } from './prevent-window-open.js';
import {
  setLocalStorageItem, trustedSetLocalStorageItem,
  setSessionStorageItem, trustedSetSessionStorageItem,
} from './set-local-storage-item.js';
import { abortOnStackTrace } from './abort-on-stack-trace.js';
import { noXhrIf } from './no-xhr-if.js';
import { noFetchIf } from './no-fetch-if.js';
import { objectPrune } from './object-prune.js';
import { trustedSetConstant } from './trusted-set-constant.js';
import { spoofCss } from './spoof-css.js';
import { trustedReplaceFetchResponse, trustedReplaceXhrResponse } from './trusted-replace-fetch-response.js';
import { trustedClickElement } from './trusted-click-element.js';
import { editInboundObject, trustedEditInboundObject } from './edit-inbound-object.js';
import { trustedPreventDomBypass } from './trusted-prevent-dom-bypass.js';
import { trustedReplaceArgument } from './trusted-replace-argument.js';
import { trustedSuppressNativeMethod } from './trusted-suppress-native-method.js';
import { m3uPrune } from './m3u-prune.js';
import { hideWindowError } from './hide-window-error.js';
import { fingerprintNoise } from './fingerprint-noise.js';
import { batterySpoof } from './battery-spoof.js';
import { botStealth } from './bot-stealth.js';
import { personaSpoof } from './persona-spoof.js';

// ---------------------------------------------------------------------------
// Registry — maps scriptlet name (and aliases) to implementation
// ---------------------------------------------------------------------------
const REGISTRY = new Map([
  // Core property interceptors
  ['abort-on-property-read', abortOnPropertyRead],
  ['aopr', abortOnPropertyRead],
  ['abort-on-property-write', abortOnPropertyWrite],
  ['aopw', abortOnPropertyWrite],
  ['set-constant', setConstant],
  ['sc', setConstant],
  ['set', setConstant], // alias
  ['abort-current-inline-script', abortCurrentInlineScript],
  ['acis', abortCurrentInlineScript],
  ['abort-current-script', abortCurrentInlineScript],
  ['acs', abortCurrentInlineScript],
  ['abort-on-stack-trace', abortOnStackTrace],
  ['aost', abortOnStackTrace],

  // JSON/Object manipulation
  // §4.21: the three uBO scriptlets hook one surface each. Aliasing them all
  // to `jsonPrune` made `json-prune-fetch-response` also hook JSON.parse, so
  // a rule scoped to one endpoint pruned every parsed JSON on the site.
  ['json-prune', jsonPrune],
  ['json-prune-fetch-response', jsonPruneFetchResponse],
  ['json-prune-xhr-response', jsonPruneXhrResponse],
  ['object-prune', objectPrune],

  // Network interception
  ['prevent-fetch', preventFetch],
  ['no-fetch-if', noFetchIf],
  ['prevent-xhr', preventXhr],
  ['no-xhr-if', noXhrIf],
  ['m3u-prune', m3uPrune],

  // DOM manipulation
  ['remove-attr', removeAttr],
  ['ra', removeAttr],
  ['add-class', addClass],
  ['ac', addClass],
  ['remove-class', removeClass],
  ['rc', removeClass],
  // §5.22: 1,111 corpus rules named these and resolved to nothing.
  ['remove-node-text', removeNodeText],
  ['rmnt', removeNodeText],
  ['replace-node-text', replaceNodeText],
  ['rpnt', replaceNodeText],

  // Timer/Event manipulation
  ['noeval', noeval],
  ['no-eval', noeval],
  ['noeval-if', noEvalIf],
  ['prevent-eval-if', noEvalIf],
  ['prevent-bab', preventBab],
  ['nobab', preventBab],
  ['bab-defuser', preventBab],
  ['no-set-timeout-if', noSetTimeout],
  ['nostif', noSetTimeout],
  ['no-set-interval-if', noSetInterval],
  ['nosiif', noSetInterval],
  ['prevent-addEventListener', preventAddEventListener],
  ['aeld', preventAddEventListener], // alias
  ['addeventlistener-logger', preventAddEventListener],
  ['adjust-set-timeout', adjustSetTimeout],
  ['ast', adjustSetTimeout],
  ['nano-setTimeout-booster', adjustSetTimeout],
  ['nano-stb', adjustSetTimeout],
  ['adjust-set-interval', adjustSetInterval],
  ['asi', adjustSetInterval],
  ['nano-setInterval-booster', adjustSetInterval],
  ['nano-sib', adjustSetInterval],

  // Cookie manipulation
  ['set-cookie', setCookie],
  ['set-cookie-reload', setCookiePath],
  ['remove-cookie', removeCookie],
  ['cookie-remover', removeCookie],

  // Storage manipulation
  ['set-local-storage-item', setLocalStorageItem],
  ['set-lsi', setLocalStorageItem],
  ['set-session-storage-item', setSessionStorageItem],
  ['set-ssi', setSessionStorageItem],

  // Trusted storage/cookie variants. Deliberately NOT aliases of the
  // untrusted ones: the value gate in `set-cookie` /
  // `set-local-storage-item` is precisely what distinguishes them (§5.22).
  ['trusted-set-cookie', trustedSetCookie],
  ['trusted-set-cookie-reload', trustedSetCookieReload],
  ['trusted-set-local-storage-item', trustedSetLocalStorageItem],
  ['trusted-set-session-storage-item', trustedSetSessionStorageItem],
  ['trusted-replace-node-text', replaceNodeText],
  ['trusted-rpnt', replaceNodeText],

  // Popup/window blocking
  ['no-window-open-if', noWindowOpenIf],
  ['nowoif', noWindowOpenIf],
  ['prevent-window-open', preventWindowOpen],
  ['pwo', preventWindowOpen],
  ['window.open-defuser', preventWindowOpen],
  ['disable-newtab-links', disableNewtabLinks],
  ['nowebrtc', noWebrtc],

  // Trusted (privileged) variants
  ['trusted-set-constant', trustedSetConstant],
  ['tsc', trustedSetConstant],
  ['trusted-set', trustedSetConstant], // alias
  ['trusted-click-element', trustedClickElement],
  ['tce', trustedClickElement],

  // Argument editing and fresh-realm defence (uBO's current YouTube rules)
  ['edit-inbound-object', editInboundObject],
  ['trusted-edit-inbound-object', trustedEditInboundObject],
  ['trusted-prevent-dom-bypass', trustedPreventDomBypass],
  ['trusted-replace-argument', trustedReplaceArgument],
  ['trusted-suppress-native-method', trustedSuppressNativeMethod],

  // Anti-adblock / CSS spoofing
  ['spoof-css', spoofCss],
  ['trusted-replace-fetch-response', trustedReplaceFetchResponse],
  ['trfr', trustedReplaceFetchResponse],
  // uBO's own short name. The lists switched to it; without the alias the
  // YouTube rules that use it were counted as unknown and skipped.
  ['trusted-rpfr', trustedReplaceFetchResponse],
  ['trusted-replace-xhr-response', trustedReplaceXhrResponse],
  ['trxr', trustedReplaceXhrResponse],
  ['hide-window-error', hideWindowError],
  ['hwe', hideWindowError],
  ['fingerprint-noise', fingerprintNoise],
  ['fpn', fingerprintNoise],
  ['battery-spoof', batterySpoof],
  ['bs', batterySpoof],
  ['bot-stealth', botStealth],
  ['stealth', botStealth],
  ['persona-spoof', personaSpoof],
]);

// ---------------------------------------------------------------------------
// Trust metadata (§5.25)
// ---------------------------------------------------------------------------
//
// uBO marks privileged scriptlets `requiresTrust: true` and drops any filter
// using one that did not come from a trusted list (its own lists, or the
// user's own "My filters"). Nothing here carried that flag, so a third-party
// list — or the picker's APPEND_USER_FILTER path — reached
// `trusted-set-constant` (which `JSON.parse`s a value and installs it on an
// arbitrary window path) and `trusted-replace-fetch-response` (which rewrites
// arbitrary response bodies).
//
// This module is the registry, so it owns the flag; enforcement belongs to the
// service worker at spec-build time, which is the only place that knows a
// filter's source list. Names below are exactly the registry keys, aliases
// included, so a caller can test the name it is about to dispatch.
const TRUSTED_SCRIPTLETS = new Set([
  'trusted-set-constant', 'tsc', 'trusted-set',
  'trusted-click-element', 'tce',
  'trusted-edit-inbound-object', 'trusted-prevent-dom-bypass',
  'trusted-replace-argument', 'trusted-suppress-native-method',
  'trusted-replace-fetch-response', 'trfr', 'trusted-rpfr',
  'trusted-replace-xhr-response', 'trxr',
  'trusted-set-cookie', 'trusted-set-cookie-reload',
  'trusted-set-local-storage-item', 'trusted-set-session-storage-item',
  // uBO's `replace-node-text`/`rpnt` are aliases of the *trusted* scriptlet:
  // the replacement text is written straight into a <script> node.
  'trusted-replace-node-text', 'trusted-rpnt', 'replace-node-text', 'rpnt',
]);

/**
 * Whether `name` may only be used by a filter from a trusted source.
 * @param {string} name Registry key (canonical name or alias).
 * @returns {boolean}
 */
function getScriptletTrustRequirement(name) {
  return TRUSTED_SCRIPTLETS.has(name);
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

// Bound at module load, like the dedupe set's methods below. The
// document-start boot loads before any page script, so a page that later swaps
// `Map.prototype.get` is never handed the table.
const registryGet = Map.prototype.get.bind(REGISTRY);
// `fn(...args)` walks `Array.prototype[Symbol.iterator]`, which a page can
// replace; `Reflect.apply` reads the length and the indices and nothing else.
const ReflectApply = Reflect.apply;

/**
 * Build the double-execution key for a spec.
 *
 * Deliberately avoids `JSON.stringify` and `Array.prototype.join`: both are
 * page-replaceable, and building the key with them let one line of page script
 * (`JSON.stringify = () => { throw 0 }`) silently disable every scriptlet on
 * the page. String concatenation of primitives invokes only internal ToString,
 * which page code cannot intercept. Non-primitive args collapse to their
 * typeof — scriptlet args are strings in practice, and a weaker key is far
 * better than a throw.
 */
function dedupeKey(name, args) {
  let key = `${name}|${args.length}`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const t = typeof arg;
    key += '|';
    key += t === 'string' || t === 'number' || t === 'boolean' ? arg : t;
  }
  return key;
}

/**
 * One dispatcher over the table, with its own double-execution guard and its
 * own unknown-name counters. Each boot creates exactly one as its bundle
 * loads, so both are per document: a spec that reaches the same boot twice
 * runs once.
 *
 * @returns {{ run: (name: string, args?: unknown[]) => void,
 *             getUnknownScriptlets: () => Record<string, number> }}
 */
function createDispatcher() {
  // Unknown-name telemetry. A miss used to be an unlogged `return`, which is
  // how 39% of the shipped rule corpus came to name scriptlets that do not
  // exist — including ~2.4k rules using aliases of scriptlets already
  // implemented here. Counting them makes coverage regressions observable
  // instead of silent.
  const unknownScriptlets = new Map();
  const unknownGet = Map.prototype.get.bind(unknownScriptlets);
  const unknownSet = Map.prototype.set.bind(unknownScriptlets);

  function recordUnknownScriptlet(name) {
    try {
      const key = typeof name === 'string' ? name : typeof name;
      unknownSet(key, (unknownGet(key) || 0) + 1);
    } catch { /* telemetry must never break dispatch */ }
  }

  /** Diagnostic: `{ [scriptletName]: missCount }` for names with no implementation. */
  function getUnknownScriptlets() {
    const out = {};
    for (const [name, count] of unknownScriptlets) out[name] = count;
    return out;
  }

  const executed = new Set();

  // Bound as the dispatcher is created. A page that later swaps
  // `Set.prototype.has` cannot break dispatch through these.
  const executedHas = Set.prototype.has.bind(executed);
  const executedAdd = Set.prototype.add.bind(executed);

  function run(name, args = []) {
    const fn = registryGet(name);
    if (!fn) {
      recordUnknownScriptlet(name);
      return;
    }

    // Dedupe is best-effort and must fail open: if key computation or the Set
    // itself is sabotaged, run the scriptlet anyway rather than dropping it.
    let key = null;
    try {
      key = dedupeKey(name, args);
      if (executedHas(key)) return;
      executedAdd(key);
    } catch {
      key = null;
    }

    try {
      ReflectApply(fn, undefined, args);
    } catch {
      // Scriptlet errors must not crash the page
    }
  }

  return { run, getUnknownScriptlets };
}

export {
  createDispatcher,
  REGISTRY,
  TRUSTED_SCRIPTLETS,
  getScriptletTrustRequirement,
};
