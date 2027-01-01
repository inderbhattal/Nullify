/**
 * content-main.js
 *
 * Content script entry point — runs at document_start on all pages.
 *
 * Responsibilities:
 *  1. Determine if this page is in the allowlist (skip if so)
 *  2. Ask background for cosmetic rules and apply them via CosmeticEngine
 *  3. Let the background own MAIN-world scriptlet injection
 */

import { CosmeticEngine } from './cosmetic-engine.js';
import { activatePicker, deactivatePicker } from './element-picker.js';
import { hostnameOf } from '../shared/hostname-core.js';
import { resolvePageRules } from '../shared/rule-transport.js';
import { PROC_OP_REGEX } from '../shared/proc-ops.js';
import { RELAY_HOOK, leftToWorkerOnce } from '../shared/scriptlet-channel.js';

// The page's real hostname, `www.` label included: the service worker looks
// rules up under it, and lists key rules on the exact host (REVIEW-2026-12 Y2).
// The worker re-derives it from `sender.url` for real frames; this value only
// decides for `about:blank`-style frames and for error reports.
//
// `hostnameOf`, not `normalizeHostname` with its `www.` rule switched off: the
// two give the same name, and the second lives in hostname.js, which imports
// the public-suffix table. This script runs in every frame of every site and
// has no question for that table.
const hostname = hostnameOf(location.hostname);
// `docStartScriptlets` — is this a top-level document that the document-start
// path leaves to the worker (a window its opener could have prepared, a page
// that is being prerendered)? Then the first message says so, and the worker
// injects at once instead of handing over specs that no relay will take.
// The relay asks the same question in this world, and the two take one answer
// between them (`leftToWorkerOnce`): when this is true that relay has said
// nothing, whichever of the two scripts ran first, and no boot has run
// anything. A frame is not asked: the worker knows a frame by its id and never
// hands it anything, so a frame's message is what it always was.
const leftAtTop = globalThis.top === globalThis && leftToWorkerOnce(globalThis);
// Per-document random tokens, not fixed names (§5.10, 2026-09): the ids were
// `__nullify_frame_css__` / `__nullify_exception_css__` on every page, which
// made `document.getElementById(…)` a one-line blocker probe and a handle for
// removing the sheet. Rolled once per document and held in module scope so a
// re-injection still replaces by id; the `n` keeps an id from starting with a
// digit.
// The two ids are one draw plus a suffix, not two draws: `injectStyle`
// replaces by `getElementById`, so two equal draws would make the exception
// sheet remove the hide sheet and the frame would lose its cosmetic CSS for
// that page load. A page that can find one id can enumerate the other anyway.
const randomStyleId = () => 'n' + Math.random().toString(36).slice(2, 10);
const FRAME_STYLE_ID = randomStyleId();

// Retained so the observer and its 5-minute interval can be torn down when the
// document goes away — `stopObserver()` previously had no production caller
// because the engine was a local of `main()` (§5.19).
let engine = null;

function injectStyle(id, cssText, append = false) {
  if (!cssText) return;

  const existing = document.getElementById(id);
  if (existing) existing.remove();

  const style = document.createElement('style');
  style.id = id;
  style.textContent = cssText;

  const parent = document.head || document.documentElement;
  if (!parent) return;

  if (append) parent.appendChild(style);
  else parent.prepend(style);
}

/**
 * `docStartScriptlets` — pass this document's scriptlet specs to the
 * document-start boot.
 *
 * With the flag on, the worker's reply to a top-level document carries the
 * specs as one string and injects nothing. (A frame's reply has no such
 * field: the worker has injected the frame already, as without the flag.) A second isolated-world script, registered only while the
 * flag is on (scriptlet-relay.js), has already met the MAIN-world boot and
 * left a one-shot hook in this world; the string goes through it untouched.
 * If there is no hook, or no boot took the string, the worker is told and
 * injects the way it always has. It recomputes the specs itself. The message
 * carries the hostname GET_INIT_DATA was already sent and, when a boot had
 * already run part of the list from a table, that part as the relay was told
 * it: the worker leaves those specs out, and can do nothing else with them.
 *
 * With the flag off the reply has no `scriptlets` field and this returns at
 * its first line.
 */
function handOverScriptlets(payload) {
  if (typeof payload !== 'string' || payload === '') return;

  let taken = false;
  let ran = [];
  try {
    const relay = globalThis[RELAY_HOOK];
    const answer = typeof relay === 'function' ? relay(payload) : false;
    taken = answer === true;
    if (!taken && answer !== null && typeof answer === 'object') ran = answer.ran;
  } catch {
    taken = false;
  }
  if (taken) return;

  const report = { hostname };
  if (ran === null) report.ranUnknown = true;
  else if (Array.isArray(ran) && ran.length > 0) report.ran = ran;

  try {
    Promise.resolve(chrome.runtime.sendMessage({ type: 'SCRIPTLETS_UNDELIVERED', payload: report }))
      .catch(() => { /* SW asleep or context invalidated */ });
  } catch { /* same, thrown synchronously */ }
}

async function main() {
  // Fire a single consolidated request to avoid messaging overhead and SW wake-up contention.
  let initRes;
  try {
    const payload = leftAtTop ? { hostname, declined: true } : { hostname };
    initRes = await chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload });
  } catch {
    // SW not ready — proceed with defaults
  }

  // The message bus resolves with `{error: …}` rather than rejecting, so a
  // failed GET_INIT_DATA looked exactly like a healthy "nothing to do" reply:
  // no CSS, no procedural rules, no exceptions, and nothing reported (§4.11).
  if (initRes?.error) {
    throw new Error(`GET_INIT_DATA failed: ${initRes.error}`);
  }

  const { isAllowed, cssText, earlyCssApplied, hideToken } = initRes || {};

  if (isAllowed === true) return;

  // First: scriptlets are traps, and every millisecond before they are set is
  // one the page's own scripts can use.
  handOverScriptlets(initRes?.scriptlets);

  // §5.11 (2026-09): `performEarlyInjection` has usually already inserted this
  // same CSS as a user-origin sheet, so these two were a second copy of it in
  // every frame. One field covers both sheets: that `insertCSS` carries the
  // generic CSS, `bundle.cssText` and `bundle.exceptionCss` joined in that
  // order, so skipping the pair can never strand a hide rule without its
  // exception. Strictly `true` — the field is absent until the SW's
  // `singleCssInjection` flag is on, and a reply that wins the race against
  // the insertCSS reports false, which costs a duplicate in that window
  // rather than a frame with no CSS at all.
  //
  // Hide rules only. There is no "exception" stylesheet any more: an excepted
  // selector is left out of `cssText` by the service worker. The sheet this
  // used to add (`selector { display: revert !important }`) overrode the
  // site's own CSS, not just ours (REVIEW-2026-12 Y1/C1).
  if (earlyCssApplied !== true) {
    injectStyle(FRAME_STYLE_ID, cssText);
  }

  // Prefers the base64 binary bundle, falls back to the JSON rules if it is
  // missing or undecodable — never lose procedural filtering over transport.
  const finalRules = resolvePageRules(initRes);

  // Apply cosmetic rules. The check reads the one shared operator list: a
  // hand-kept copy here omitted `semantic` (§5.20) and then `others` and its
  // siblings (§3.2), so string-form rules for those operators — the WASM-down
  // fallback shape — never constructed the engine at all.
  const isProceduralRule = (r) => typeof r === 'object' || (typeof r === 'string' && PROC_OP_REGEX.test(r));
  const hasProcedural = finalRules?.generic?.some(isProceduralRule) ||
                       finalRules?.domainSpecific?.some(isProceduralRule);

  // Exceptions alone need no engine. It once injected a sheet for them; all it
  // does with one now is spare an element that one of its own rules would
  // hide, and a page without procedural rules has no such rule.
  if (!hasProcedural) return;

  // `attributeHides` — the worker names the attribute whose hide rule it has
  // inserted into this document, and names it only when Chrome has fulfilled
  // that insertion. Without a name the engine hides with an inline style, as
  // before.
  engine = new CosmeticEngine({ hideToken });
  engine.init(finalRules);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      // Route through the scheduler, not straight at `_applyAllProcedural`:
      // the debounced path swaps the dirty-roots snapshot first, so the re-run
      // sees everything the parser added since init instead of evaluating
      // against a stale (empty) snapshot and caching those verdicts (§3.3).
      engine?._scheduleProceduralRun?.();
    });
  }

  // The observer and its 5-minute sweep interval outlive the page otherwise
  // (§5.19). A bfcache-persisted document can come back, so only tear down
  // when it is really going away.
  window.addEventListener('pagehide', (event) => {
    if (!event?.persisted) engine?.stopObserver?.();
  });
}

// ---- Listen for picker activation from popup ----
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'ACTIVATE_PICKER') {
    // Senders target `{frameId: 0}`; `allowInFrame` is the explicit opt-in for
    // a deliberately frame-scoped activation. Without it the picker refuses to
    // mount in subframes, where a broadcast used to leave one undismissable
    // overlay per iframe (§4.24).
    activatePicker({ allowInFrame: message.allowInFrame === true });
  } else if (message.type === 'DEACTIVATE_PICKER') {
    deactivatePicker();
  }
});

main().catch((err) => {
  // A bare swallow here hid a total loss of procedural cosmetic filtering for
  // a full release: the bundle decode threw on every page and nothing said so.
  // Report and keep going — the page must never break because of us.
  console.error('[Nullify] content script init failed:', err);
  try {
    // The promise needs a handler of its own: a worker that cannot be reached
    // rejects it after this `try` has returned.
    Promise.resolve(chrome.runtime.sendMessage({
      type: 'REPORT_CONTENT_ERROR',
      payload: { hostname, message: err?.message || String(err) },
    })).catch(() => { /* SW asleep */ });
  } catch { /* context invalidated: thrown at the call */ }
});
