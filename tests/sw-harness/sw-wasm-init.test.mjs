/**
 * Service-worker WASM start-up, and what a WASM-less session leaves behind
 * (docs/REVIEW-2026-12.md W1, W5).
 *
 *   W1 — the wasm-bindgen glue is compiled into the worker bundle and the
 *        `.wasm` is a separate file. Rebuild without reloading the extension
 *        and the running worker meets a binary whose imports it cannot
 *        satisfy: `LinkError … function import requires a callable`
 *        (reproduced in Chrome). The report said "Failed to initialize … tried
 *        …" — nothing about why, or that reloading the extension is the fix.
 *   W5 — user filters applied while WASM is down are compiled by a much
 *        weaker JS fallback (no `$domain`, no `##+js()`), and the "applied"
 *        marker then stopped any later, healthy session from redoing it.
 *
 * ORDER MATTERS. The wasm-bindgen glue is a single module instance per Node
 * process: once any worker in this file initializes the real core it stays
 * initialized for every later worker. Everything that needs WASM *down* runs
 * first; the `wasm: 'real'` tests come last.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';

const DNR_USER_RULES_START = 900_000;
const DNR_ALLOWLIST_START = 990_000;

const userRules = (chrome) =>
  [...chrome.declarativeNetRequest._dynamic.values()]
    .filter((rule) => rule.id >= DNR_USER_RULES_START && rule.id < DNR_ALLOWLIST_START);

const ruleAdds = (chrome) =>
  chrome.calls.filter((c) => c.api === 'dnr.updateDynamicRules' && c.addRuleCount > 0).length;

const wasmCritical = (hooks) =>
  hooks.errorReport.critical.filter((entry) => entry.context === 'WASM initialization');

/**
 * A valid WASM module that imports one function the glue does not provide —
 * what a rebuilt binary looks like to a worker still running the old glue.
 */
function wasmFromAnotherBuild() {
  const bytes = (text) => [...Buffer.from(text, 'utf8')];
  const moduleName = bytes('./nullify_core_bg.js');
  const fieldName = bytes('__wbg_not_in_this_glue');
  const entry = [moduleName.length, ...moduleName, fieldName.length, ...fieldName, 0x00, 0x00];
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic, version
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,             // type section: one () -> ()
    0x02, entry.length + 1, 0x01, ...entry,         // import section: one func import
  ]);
}

// A line only the real compiler handles: the fallback drops `$domain=` rules.
const FILTERS = '||ads.example^$domain=news.example';

// ---------------------------------------------------------------------------
// WASM down
// ---------------------------------------------------------------------------

test('W1 (didn\'t re-break): a missing binary reports the paths that were tried', async () => {
  const { hooks } = await loadServiceWorker({ awaitReady: true });

  assert.equal(hooks.isWasmReady(), false);
  const [report] = wasmCritical(hooks);
  assert.match(report.message, /Failed to initialize nullify_core_bg\.wasm; tried /);
  assert.doesNotMatch(report.message, /reload the extension/,
    'an unreadable file is not the build-mismatch case');

  hooks.cancelPendingStatsPersistForTest();
});

test('W1: a binary from another build is reported once, with the remedy', async () => {
  const requests = [];
  const { hooks } = await loadServiceWorker({
    awaitReady: true,
    wasm: (url) => { requests.push(url); return wasmFromAnotherBuild(); },
  });

  assert.equal(hooks.isWasmReady(), false, 'the worker carries on with the JS fallbacks');

  const reports = wasmCritical(hooks);
  assert.equal(reports.length, 1);
  assert.match(reports[0].message, /LinkError/);
  assert.match(reports[0].message, /does not match this build's JavaScript/);
  assert.match(reports[0].message, /reload the extension from chrome:\/\/extensions/);
  assert.equal(requests.length, 1,
    'the second candidate path is the same build on disk — it is not tried');

  hooks.cancelPendingStatsPersistForTest();
});

test('W5: filters compiled by the JS fallback are recorded as such', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });

  const res = await chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: FILTERS } });
  assert.equal(res.error, undefined);

  const stored = await chrome.storage.local.get(['userFiltersApplied', 'userFiltersAppliedEngine']);
  assert.equal(stored.userFiltersApplied, FILTERS);
  assert.equal(stored.userFiltersAppliedEngine, 'js');
  assert.deepEqual(userRules(chrome), [], 'the fallback cannot express a $domain rule — that is the damage');

  hooks.cancelPendingStatsPersistForTest();
});

test('W5 (didn\'t re-break): while the compiler is still unavailable a restart re-applies nothing', async () => {
  // Re-applying on every wake with the same weak compiler would only churn
  // the dynamic ruleset.
  const first = await loadServiceWorker({ awaitReady: true });
  await first.chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: FILTERS } });
  first.hooks.cancelPendingStatsPersistForTest();
  const addsBefore = ruleAdds(first.chrome);

  const second = await loadServiceWorker({ stub: first.chrome, idb: first.idb, awaitReady: true });

  assert.equal(second.hooks.isWasmReady(), false);
  const stored = await second.chrome.storage.local.get(['userFiltersAppliedEngine']);
  assert.equal(stored.userFiltersAppliedEngine, 'js', 'still marked as a fallback compile');
  // Startup writes its own privacy rules; none of them is in the user range.
  assert.deepEqual(userRules(second.chrome), []);
  assert.ok(ruleAdds(second.chrome) >= addsBefore);

  second.hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// WASM up — from here on the real core is initialized for the whole file
// ---------------------------------------------------------------------------

test('W5: the first WASM-ready start re-applies filters the fallback compiled', async () => {
  // Session 1: WASM down, the user saves a filter.
  const first = await loadServiceWorker({ awaitReady: true });
  await first.chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: FILTERS } });
  assert.deepEqual(userRules(first.chrome), []);
  first.hooks.cancelPendingStatsPersistForTest();

  // Session 2: same profile, the core loads. Nothing about the filter text
  // changed, so the "applied" marker alone would skip the apply.
  const second = await loadServiceWorker({
    stub: first.chrome,
    idb: first.idb,
    awaitReady: true,
    wasm: 'real',
  });

  assert.equal(second.hooks.isWasmReady(), true, 'the harness is on the primary path now');
  assert.deepEqual(wasmCritical(second.hooks), []);

  const rules = userRules(second.chrome);
  assert.equal(rules.length, 1, 'the real compiler understands the line');
  assert.equal(rules[0].condition.urlFilter, '||ads.example^');
  assert.deepEqual(rules[0].condition.initiatorDomains, ['news.example']);

  const stored = await second.chrome.storage.local.get(['userFiltersApplied', 'userFiltersAppliedEngine']);
  assert.equal(stored.userFiltersAppliedEngine, 'wasm');
  assert.equal(stored.userFiltersApplied, FILTERS);

  second.hooks.cancelPendingStatsPersistForTest();
});

test('W5 (didn\'t re-break): filters the real compiler produced are not re-applied on restart', async () => {
  const first = await loadServiceWorker({ awaitReady: true, wasm: 'real' });
  await first.chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: FILTERS } });
  const [rule] = userRules(first.chrome);
  assert.ok(rule, 'the rule exists after the first apply');
  first.hooks.cancelPendingStatsPersistForTest();

  // An apply always begins by removing the user-range rules it is replacing.
  const userRuleRemovals = (chrome) => chrome.calls
    .filter((c) => c.api === 'dnr.updateDynamicRules' && c.removeRuleIds.includes(rule.id)).length;
  const before = userRuleRemovals(first.chrome);

  const second = await loadServiceWorker({ stub: first.chrome, idb: first.idb, awaitReady: true, wasm: 'real' });

  assert.equal(userRuleRemovals(second.chrome), before,
    'a restart must not recompile filters the real compiler already applied');
  assert.deepEqual(userRules(second.chrome), [rule]);

  second.hooks.cancelPendingStatsPersistForTest();
});
