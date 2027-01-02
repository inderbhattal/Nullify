/**
 * Readings a worker start takes once.
 *
 * A start on a profile where nothing changed used to make 24 Chrome calls,
 * six of them repeats: the stored filter read twice (120 KB each time, the
 * first only to see whether there is one), the settings three times, the
 * enabled rulesets three times, the dynamic rules twice. Each is read once
 * now and handed to the step that needs it next.
 *
 * A reading that is handed on must never be one that has gone stale, so the
 * other half of this file is the cases where the second read is still made:
 * the filter was rebuilt in between, dynamic rules were written in between,
 * the rulesets were changed, the first read failed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bootWorker, settle, wake } from '../../scripts/perf/worker-env.mjs';
import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const names = (keys) => (keys == null ? [] : typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys));
const readsOf = (chrome, key) => chrome.calls.entries.filter((c) => c.api === 'storage.get' && names(c.keys).includes(key)).length;
const callsOf = (chrome, api) => chrome.calls.entries.filter((c) => c.api === api).length;

async function firstLife(options = {}) {
  const first = await bootWorker(ROOT, { sources: samplePackagedSources(), ...options });
  await settle(20);
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();
  return first;
}
function retire(w) {
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
}

test('a start on an unchanged profile reads the filter, the settings, the enabled rulesets and the dynamic rules once each', async () => {
  const first = await firstLife();
  const later = await wake(ROOT, first);

  assert.equal(readsOf(first.chrome, 'bloomFilter'), 1, 'the stored filter (it was 2)');
  assert.equal(readsOf(first.chrome, 'settings'), 1, 'the settings (it was 3)');
  assert.equal(callsOf(first.chrome, 'dnr.getEnabledRulesets'), 1, 'the enabled rulesets (it was 3)');
  assert.equal(callsOf(first.chrome, 'dnr.getDynamicRules'), 1, 'the dynamic rules (it was 2)');
  // And what was handed on is what the worker then works with.
  assert.equal(later.hooks.filterHolds('example.com'), true, 'the filter that was loaded is the stored one');
  assert.deepEqual(later.hooks.startReadingsForTest(), { wanted: false, bloom: false, dynamicRules: false, writesOut: 0 },
    'nothing of the start is kept once it is over');
  retire(later);
});

test('a later refresh of the memory cache keeps no reading for anyone', async () => {
  const first = await firstLife();
  const later = await wake(ROOT, first);
  await later.hooks.refreshMemoryCache();
  assert.deepEqual(later.hooks.startReadingsForTest(), { wanted: false, bloom: false, dynamicRules: false, writesOut: 0 });
  retire(later);
});

test('a filter that the start itself rebuilds is read again, not served from before the rebuild', async () => {
  const first = await firstLife();
  // The package changed: other sources, so stage 1 rebuilds the index and
  // writes a new filter after it has read the old one.
  const sources = samplePackagedSources();
  sources.easylist.cosmetic.domainSpecific = { 'fresh-after-update.example': ['.new-ad'] };
  sources.easylist.scriptlets = [];
  const later = await wake(ROOT, first, { sources, sourcesVersion: 'auto' });

  assert.equal(first.hooks.filterHolds('fresh-after-update.example'), false, 'precondition: the filter read before the rebuild does not hold the new host');
  assert.equal(later.hooks.filterHolds('fresh-after-update.example'), true, 'the loaded filter is the rebuilt one');
  assert.equal(readsOf(first.chrome, 'bloomFilter'), 2, 'which took a second read, as it always did');
  retire(later);
});

test('a first read of the filter that fails is not handed on as "no filter"', async () => {
  const first = await firstLife();
  const fired = first.chrome.storage.local._failNextRead((keys) => keys.length === 1 && keys[0] === 'bloomFilter');
  const later = await wake(ROOT, first);
  assert.equal(fired(), true);
  assert.equal(later.hooks.filterHolds('example.com'), true, 'the worker ends with a filter that works');
  retire(later);
});

test('dynamic rules written between the start\'s reading and the privacy comparison are compared as they are, not as they were', async () => {
  const seed = { featureFlags: { privacyRulesDiff: true } };
  const first = await loadServiceWorker({ seed, awaitReady: true });
  first.teardown();
  const chrome = first.chrome;
  const dnr = chrome.declarativeNetRequest;

  // A settings change that arrives while the next worker is starting. It is a
  // privacy op of its own and runs before the start's: it adds the persona
  // rule. The start's comparison then has to see that rule, or it adds it a
  // second time and Chrome refuses the batch for a duplicate id.
  const refused = [];
  const update = dnr.updateDynamicRules.bind(dnr);
  dnr.updateDynamicRules = async (options) => {
    try {
      return await update(options);
    } catch (err) {
      refused.push(err.message);
      throw err;
    }
  };
  const next = await loadServiceWorker({ stub: chrome, idb: first.idb, seed });
  await next.hooks.whenCriticalReady(); // the start has taken its reading; its privacy op has not run
  const changed = chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { stealthPersona: 'windows' } });
  await next.hooks.whenBackgroundSetupDone();
  await changed;
  await next.hooks.applyPrivacySettings();

  assert.deepEqual(refused, [], 'no batch was refused');
  const persona = (await dnr.getDynamicRules()).filter((rule) => rule.id === 820000);
  assert.equal(persona.length, 1, 'the persona rule is there once');
  // (This loader serves no WASM binary, which the worker reports and works around.)
  assert.deepEqual(next.hooks.errorReport.critical.map((entry) => entry.context).filter((context) => context !== 'WASM initialization'), []);
  retire(next);
});

test('an allowlist the start has to repair: its write drops the reading, and the privacy rules are still right after it', async () => {
  const first = await loadServiceWorker({ seed: { featureFlags: { privacyRulesDiff: true } }, awaitReady: true });
  first.teardown();
  const chrome = first.chrome;
  const dnr = chrome.declarativeNetRequest;
  const before = (await dnr.getDynamicRules()).map((rule) => rule.id).sort();

  // The stored allowlist names a site that has no allow rule: the start's
  // check writes dynamic rules, after its own reading of them. At the moment
  // each write reaches Chrome, is the reading still held?
  const heldAtWrite = [];
  const worker = {};
  const update = dnr.updateDynamicRules.bind(dnr);
  dnr.updateDynamicRules = async (options) => {
    heldAtWrite.push(worker.hooks.startReadingsForTest().dynamicRules);
    return update(options);
  };
  chrome.calls.clear();
  const next = await loadServiceWorker({
    stub: chrome, idb: first.idb,
    seed: { featureFlags: { privacyRulesDiff: true }, allowlist: ['repaired.example'] },
  });
  worker.hooks = next.hooks;
  await next.hooks.whenCriticalReady();
  await next.hooks.whenBackgroundSetupDone();

  assert.ok(heldAtWrite.length >= 1, 'precondition: the start wrote dynamic rules');
  assert.deepEqual(heldAtWrite.filter(Boolean), [], 'no write reached Chrome with the earlier reading still on offer');
  const after = (await dnr.getDynamicRules()).map((rule) => rule.id).sort();
  const allow = (id) => id >= next.hooks.DNR_ALLOWLIST_START;
  assert.deepEqual(after.filter((id) => !allow(id)), before.filter((id) => !allow(id)), 'every rule that is not an allow rule is as it was');
  assert.equal(after.filter(allow).length, 1, 'and the allow rule is there');
  retire(next);
});

test('after rulesets are changed the enabled ones are read again, and the answer says what Chrome holds', async () => {
  const w = await loadServiceWorker({ awaitReady: true });
  await w.hooks.whenBackgroundSetupDone();
  w.chrome.calls.clear();
  const effective = await w.chrome.runtime.sendMessage({ type: 'SET_RULESET_ENABLED', payload: { rulesetId: 'annoyances', enabled: false } });
  assert.equal(callsOf(w.chrome, 'dnr.updateEnabledRulesets'), 1);
  assert.equal(callsOf(w.chrome, 'dnr.getEnabledRulesets'), 2, 'once to find the difference, once after the change (it was 3)');
  assert.equal(effective.enabledMap.annoyances, false, 'the answer reflects the change');

  // Nothing to change: one reading serves the comparison, the log and the answer.
  w.chrome.calls.clear();
  const same = await w.hooks.applyRulesets();
  assert.equal(callsOf(w.chrome, 'dnr.updateEnabledRulesets'), 0);
  assert.equal(callsOf(w.chrome, 'dnr.getEnabledRulesets'), 1);
  assert.equal(same.annoyances, false);
  assert.equal(same.easylist, true);
  retire(w);
});

test('dynamic rules are written in one place, which drops the start\'s reading of them', async () => {
  // A reading of the dynamic rules may be used a moment after it was taken
  // only because every write in between drops it. Whoever adds another way to
  // write dynamic rules has to go through `updateDynamicRules` in the worker.
  const src = path.join(ROOT, 'src');
  const found = {};
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'wasm') await walk(file); continue; }
      if (!/\.js$/.test(entry.name) || /\.test\./.test(entry.name)) continue;
      const text = await readFile(file, 'utf8');
      // The API method however it is reached: a member named so, or the name as a string.
      const uses = text.match(/(?:\.\s*|\[\s*['"`])updateDynamicRules\b/g) || [];
      if (uses.length) found[path.relative(src, file)] = uses.length;
    }
  };
  await walk(src);
  assert.deepEqual(found, { 'background/service-worker.js': 1 }, 'one member access in all of src/');

  const worker = await readFile(path.join(src, 'background', 'service-worker.js'), 'utf8');
  assert.match(worker, /\nfunction updateDynamicRules\(options\) \{\n  dynamicRuleWrites\+\+;\n  dynamicRulesReadAtStart = null;\n  dynamicRuleWritesOut\+\+;\n[^]*?\n    sent = chrome\.declarativeNetRequest\.updateDynamicRules\(options\);\n[^]*?\n  return sent;\n\}/,
    'and it is the wrapper: count the write, drop the reading, hand Chrome\'s promise back');
  assert.doesNotMatch(worker, /=\s*chrome\.declarativeNetRequest\s*[;,)\n]/, 'the API object is not kept under another name');
});

// ---------------------------------------------------------------------------
// A write while the read is out
// ---------------------------------------------------------------------------

test('a write of dynamic rules issued while the start\'s reading is out: the reading, which is from before it, is not kept', async () => {
  const seed = { featureFlags: { privacyRulesDiff: true } };
  const first = await loadServiceWorker({ seed, awaitReady: true });
  await first.hooks.whenBackgroundSetupDone();
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();
  const chrome = first.chrome;
  const dnr = chrome.declarativeNetRequest;

  // The next worker's first reading of the rules (the allowlist check's) is
  // answered late, with what the rules were when it was asked.
  const get = dnr.getDynamicRules.bind(dnr);
  let release;
  let out = false;
  const gate = new Promise((resolve) => { release = resolve; });
  dnr.getDynamicRules = async () => {
    const answer = await get();
    if (!out) { out = true; await gate; }
    return answer;
  };
  const refused = [];
  const update = dnr.updateDynamicRules.bind(dnr);
  dnr.updateDynamicRules = async (options) => {
    try { return await update(options); } catch (err) { refused.push(err.message); throw err; }
  };

  const next = await loadServiceWorker({ stub: chrome, idb: first.idb, seed });
  for (let i = 0; i < 200 && !out; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(out, true, 'precondition: the start\'s reading is out');
  // Meanwhile the user's filters are applied: a write of dynamic rules.
  await next.hooks.applyUserFilters('||written-meanwhile.example^');
  assert.equal([...dnr._dynamic.values()].some((rule) => rule.condition?.urlFilter?.includes('written-meanwhile')), true);
  release();
  await next.hooks.whenCriticalReady();
  assert.equal(next.hooks.startReadingsForTest().dynamicRules, false, 'not kept for the comparison that follows');
  await next.hooks.whenBackgroundSetupDone();
  assert.deepEqual(refused, []);
  assert.deepEqual(next.hooks.errorReport.critical.map((entry) => entry.context).filter((context) => context !== 'WASM initialization'), []);
  retire(next);
});

test('a write of dynamic rules still unanswered when the start asks for its reading: the reading is not kept', async () => {
  // Nothing says Chrome answers a read after every write issued before it.
  // Here it does not: the write is applied only when the test lets it.
  const first = await loadServiceWorker({ awaitReady: true });
  await first.hooks.whenBackgroundSetupDone();
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();
  const chrome = first.chrome;
  const dnr = chrome.declarativeNetRequest;

  // Hold the start before its reading, by holding the read of the memory cache.
  const openCache = chrome.storage.local._holdNextRead((keys) => keys.includes('allowlist'));
  const update = dnr.updateDynamicRules.bind(dnr);
  let letWriteLand;
  let writeOut;
  const written = new Promise((resolve) => { writeOut = resolve; });
  const landing = new Promise((resolve) => { letWriteLand = resolve; });
  let firstWrite = true;
  dnr.updateDynamicRules = async (options) => {
    if (firstWrite) { firstWrite = false; writeOut(); await landing; }
    return update(options);
  };
  const next = await loadServiceWorker({ stub: chrome, idb: first.idb });
  const applying = next.hooks.applyUserFilters('||slow-write.example^');
  await written; // issued, and unanswered
  assert.equal(next.hooks.startReadingsForTest().writesOut, 1);
  await openCache();
  await next.hooks.whenCriticalReady();
  assert.equal(next.hooks.startReadingsForTest().dynamicRules, false, 'asked for with a write out: not kept');
  letWriteLand();
  await applying;
  await next.hooks.whenBackgroundSetupDone();
  assert.equal(next.hooks.startReadingsForTest().writesOut, 0, 'every write is counted back in, answered or refused');
  retire(next);
});

test('a write of the stored filter while stage 1 is reading it: the answer, which is the older filter, is not handed to stage 2', async () => {
  // Two profiles, to have two filters that differ.
  const other = samplePackagedSources();
  other.easylist.cosmetic.domainSpecific = { 'only-in-the-newer-filter.example': ['.newer-ad'] };
  other.easylist.scriptlets = [];
  const donor = await firstLife({ sources: other });
  const newer = donor.chrome.storage.local._data().bloomFilter;
  assert.equal(donor.hooks.filterHolds('only-in-the-newer-filter.example'), true, 'precondition: a stored filter that differs');

  const first = await firstLife();
  const chrome = first.chrome;
  assert.equal(first.hooks.filterHolds('only-in-the-newer-filter.example'), false);
  const open = chrome.storage.local._holdNextRead((keys) => keys.length === 1 && keys[0] === 'bloomFilter');
  const sources = samplePackagedSources();
  chrome.calls.clear();
  const next = await loadServiceWorker({
    stub: chrome, idb: first.idb, packagedSources: sources, packagedSourcesVersion: 'auto', wasm: 'real',
  });
  for (let i = 0; i < 400 && readsOf(chrome, 'bloomFilter') < 1; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readsOf(chrome, 'bloomFilter'), 1, 'precondition: stage 1 has asked for the filter');
  // Stage 1's read is out. The filter is written.
  await next.hooks.setStorage('bloomFilter', newer);
  await open();
  await next.hooks.whenCriticalReady();
  assert.equal(next.hooks.filterHolds('only-in-the-newer-filter.example'), true, 'the filter that was loaded is the one in storage');
  await next.hooks.whenBackgroundSetupDone();
  retire(next);
});
