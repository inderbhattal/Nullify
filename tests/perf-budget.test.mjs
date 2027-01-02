/**
 * Performance budgets.
 *
 * What the extension costs is easy to raise without noticing: one more storage
 * read in a message handler is paid by every frame of every site. These tests
 * put a ceiling on the costs that can be counted exactly — Chrome API calls,
 * storage and IndexedDB reads, fetches, bytes — and fail when a change goes
 * through one. Nothing here is a timing: a wall-clock assertion fails on a
 * busy machine and passes on a fast one, and says nothing about Chrome either
 * way.
 *
 * The numbers are taken the way `npm run perf:baseline` takes them
 * (scripts/perf/worker-env.mjs): the real worker source on the harness stubs.
 * They count what the worker asks Chrome to do, not what Chrome then pays.
 *
 * A budget is `recorded`, the value measured when the budget was last set,
 * plus `margin`. Counts have no margin: one more call per frame is exactly
 * what this file is for. When a budget trips, the message says what was
 * measured and what the calls were. If the rise is meant, set the budget to
 * the new value in the same commit and say why there. If a value has fallen,
 * lower the budget, so the gain cannot leak away again.
 *
 *   NULLIFY_BUDGET_PRINT=1 node --test tests/perf-budget.test.mjs
 *
 * prints every measured value beside its budget.
 *
 * Three groups:
 *   - always: a small index served by the loader. Call counts do not depend on
 *     how many rules there are.
 *   - needs rules/: the shipped index, for the numbers that do (how often the
 *     scriptlet pre-check lets a host through, what a reply weighs, what the
 *     scriptlet-table compile allocates).
 *   - needs dist/: the size of each bundle.
 * The last two skip, and say so, where the builds have not run; the release
 * workflow runs this file after both.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { allocatedBytes } from '../scripts/perf/lib.mjs';
import {
  answerLikeAFreshPage, bootWorker, countDb, matchedRequests, navigate, request, settle, shippedSourcesVersion, tally, wake,
  workerTableInput,
} from '../scripts/perf/worker-env.mjs';
import { compileScriptletTables } from '../src/background/scriptlet-tables.js';
import { entityKeys } from '../src/shared/hostname.js';
import { PROC_OP_REGEX, isProceduralSelector } from '../src/shared/proc-ops.js';
import { lookupDomains } from '../src/shared/psl.js';
import { resolvePageRules } from '../src/shared/rule-transport.js';
import { samplePackagedSources } from './sw-harness/sw-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HAVE_RULES = existsSync(path.join(ROOT, 'rules', 'filter-sources.json'));
const HAVE_DIST = existsSync(path.join(ROOT, 'dist', 'service-worker.js'));
const PRINT = process.env.NULLIFY_BUDGET_PRINT === '1';

const HOW_TO = ' If this rise is meant, record the new value in tests/perf-budget.test.mjs and say why in the commit;'
  + ' NULLIFY_BUDGET_PRINT=1 prints every measured value.';

/**
 * Check a set of measurements against its budgets. Every measurement must have
 * a budget and every budget a measurement, so neither list can rot.
 *
 * @param {import('node:test').TestContext} t
 * @param {Record<string, {value: number, detail?: unknown}>} measured
 * @param {Record<string, {recorded: number, margin?: number}>} budgets
 */
function check(t, measured, budgets) {
  const describe = (detail) => (detail === undefined ? '' : ` (${typeof detail === 'string' ? detail : JSON.stringify(detail)})`);
  if (PRINT) {
    for (const [id, { value, detail }] of Object.entries(measured)) {
      const budget = budgets[id];
      const limit = budget ? `budget ${budget.recorded + (budget.margin || 0)}${budget.margin ? ` = ${budget.recorded} + ${budget.margin}` : ''}` : 'NO BUDGET';
      console.log(`${id.padEnd(46)} ${String(value).padStart(8)}  ${limit}${describe(detail)}`);
    }
  }
  assert.deepEqual(Object.keys(measured).sort(), Object.keys(budgets).sort(),
    'every measurement has a budget, and every budget is measured');
  const over = [];
  for (const [id, { value, detail }] of Object.entries(measured)) {
    const { recorded, margin = 0 } = budgets[id];
    const limit = recorded + margin;
    const shown = describe(detail);
    if (value > limit) {
      over.push(`${id}: ${value}, budget ${limit}${margin ? ` (${recorded} recorded + ${margin} margin)` : ''}${shown}`);
    } else if (value < recorded) {
      t.diagnostic(`${id}: ${value}, under the recorded ${recorded}. Lower the budget to keep the gain.`);
    }
  }
  assert.deepEqual(over, [], `over budget:\n  ${over.join('\n  ')}\n${HOW_TO}`);
}

// ---------------------------------------------------------------------------
// The worker on a small index: calls per start and per frame, by flag mode
// ---------------------------------------------------------------------------

const MODES = {
  // What ships: the flag was never stored.
  'flag-unset': { flags: null, userScripts: 'available' },
  // `docStartScriptlets` on, user scripts not allowed: the pair alone.
  'flag-on': { flags: { docStartScriptlets: true }, userScripts: 'absent' },
  // The same with user scripts allowed: the pair and the tables.
  'flag-on-tables': { flags: { docStartScriptlets: true }, userScripts: 'available' },
};

const FRAMES = {
  // The sample index has one cosmetic rule and one scriptlet for example.com.
  'rules-host': { url: 'https://example.com/' },
  'no-rules-host': { url: 'https://no-rules.example.org/' },
  'third-party-frame': { url: 'https://frame.adserver-unlisted.example/slot', frameId: 5, topUrl: 'https://example.com/' },
};

/** Chrome calls of a worker's first start, without the loader's own seeding write. */
const ownCalls = (chrome) => chrome.calls.entries.filter((call, index) => !(index === 0 && call.api === 'storage.set'));

async function measureMode(options) {
  const sources = samplePackagedSources();
  // A host with a style sheet and no scriptlet, for the racing frame below.
  sources.easylist.cosmetic.domainSpecific['sheet-only.example.org'] = ['.sheet-only-ad'];
  const measured = {};
  const first = await bootWorker(ROOT, { ...options, sources });
  await settle(20);
  const atStart = ownCalls(first.chrome);
  measured['start.first.chrome-calls'] = { value: atStart.length, detail: tally(atStart) };

  first.newDocument = answerLikeAFreshPage(first.chrome);
  const db = countDb(first.hooks.db);
  // How often the early sheet's text is put together (the shared sheet and
  // the page's CSS joined into a new string): once for a page text the worker
  // has not just served, never for a frame like one it has.
  const joins = { first: 0, repeat: 0 };
  for (const [frame, spec] of Object.entries(FRAMES)) {
    let joined = first.hooks.earlySheetJoinCount();
    const visit = await navigate(first, db, spec);
    joins.first += first.hooks.earlySheetJoinCount() - joined;
    joined = first.hooks.earlySheetJoinCount();
    const repeat = await navigate(first, db, spec);
    joins.repeat += first.hooks.earlySheetJoinCount() - joined;
    measured[`${frame}.first.chrome-calls`] = { value: visit.callCount, detail: visit.calls };
    // Every store call the first visit causes. One of them, the write of the
    // page's bundle, is started and not waited for: the reply is out before
    // it lands (`first-visit.store-writes-the-reply-waits-for` below is 0).
    measured[`${frame}.first.db-calls`] = { value: visit.dbCalls, detail: visit.db };
    measured[`${frame}.repeat.chrome-calls`] = { value: repeat.callCount, detail: repeat.calls };
    measured[`${frame}.repeat.storage-gets`] = { value: repeat.storageGets };
    measured[`${frame}.repeat.db-calls`] = { value: repeat.dbCalls, detail: repeat.db };
  }
  measured['three-frames.first.sheet-joins'] = { value: joins.first, detail: 'one of the three has CSS of its own' };
  measured['three-frames.repeat.sheet-joins'] = { value: joins.repeat };

  // The page's request while the commit's insertCSS is still out (see
  // `request` in worker-env.mjs), on a host that has a sheet. The reply waits
  // for that answer and then carries no sheet; one that went out first would
  // carry it, and the content script would add the copy `singleCssInjection`
  // is there to remove.
  const racing = await navigate(first, db, { url: 'https://sheet-only.example.org/' }, { order: 'during-commit' });
  measured['racing-frame.reply.css-bytes'] = { value: racing.cssBytes, detail: `earlyCssApplied=${racing.earlyCssApplied}` };
  // The same on a host with a scriptlet. Where the scriptlets travel in the
  // reply (`docStartScriptlets`, a top-level document) it is not held for the
  // sheet, and the sheet travels too: what that costs, in bytes.
  const racingWithScriptlets = await navigate(first, db, { url: 'https://example.com/' }, { order: 'during-commit' });
  measured['racing-frame-with-scriptlets.reply.css-bytes'] = {
    value: racingWithScriptlets.cssBytes,
    detail: `earlyCssApplied=${racingWithScriptlets.earlyCssApplied}`,
  };

  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();

  const later = await wake(ROOT, first, { flags: options.flags, sources });
  measured['start.later.chrome-calls'] = { value: Object.values(later.calls).reduce((a, b) => a + b, 0), detail: later.calls };
  measured['start.later.source-fetches'] = { value: later.sourceFetches, detail: 'fetches of rules/filter-sources.json' };
  later.hooks.cancelPendingStatsPersistForTest();
  later.teardown();
  return measured;
}

// First recorded at 3552601. A fix that lowers a count lowers its line here, in the same commit.
// The six start lines fell with "Readings a start takes once": a first start
// by 4 (47, 51, 57), a later one by 6 (24, 25, 26). Only reads went.
const MODE_BUDGETS = {
  'flag-unset': {
    'start.first.chrome-calls': { recorded: 43 },
    'rules-host.first.chrome-calls': { recorded: 9 },
    'rules-host.first.db-calls': { recorded: 4 },
    'rules-host.repeat.chrome-calls': { recorded: 9 },
    'rules-host.repeat.storage-gets': { recorded: 0 },
    'rules-host.repeat.db-calls': { recorded: 1 },
    'no-rules-host.first.chrome-calls': { recorded: 4 },
    'no-rules-host.first.db-calls': { recorded: 3 },
    'no-rules-host.repeat.chrome-calls': { recorded: 4 },
    'no-rules-host.repeat.storage-gets': { recorded: 0 },
    'no-rules-host.repeat.db-calls': { recorded: 0 },
    'third-party-frame.first.chrome-calls': { recorded: 1 },
    'third-party-frame.first.db-calls': { recorded: 2 },
    'third-party-frame.repeat.chrome-calls': { recorded: 1 },
    'third-party-frame.repeat.storage-gets': { recorded: 0 },
    'third-party-frame.repeat.db-calls': { recorded: 0 },
    'racing-frame.reply.css-bytes': { recorded: 0 },
    'racing-frame-with-scriptlets.reply.css-bytes': { recorded: 0 },
    'three-frames.first.sheet-joins': { recorded: 1 },
    'three-frames.repeat.sheet-joins': { recorded: 0 },
    'start.later.chrome-calls': { recorded: 18 },
    'start.later.source-fetches': { recorded: 0 },
  },
  'flag-on': {
    'start.first.chrome-calls': { recorded: 47 },
    'rules-host.first.chrome-calls': { recorded: 4 },
    'rules-host.first.db-calls': { recorded: 4 },
    'rules-host.repeat.chrome-calls': { recorded: 4 },
    'rules-host.repeat.storage-gets': { recorded: 0 },
    'rules-host.repeat.db-calls': { recorded: 1 },
    'no-rules-host.first.chrome-calls': { recorded: 4 },
    'no-rules-host.first.db-calls': { recorded: 3 },
    'no-rules-host.repeat.chrome-calls': { recorded: 4 },
    'no-rules-host.repeat.storage-gets': { recorded: 0 },
    'no-rules-host.repeat.db-calls': { recorded: 0 },
    'third-party-frame.first.chrome-calls': { recorded: 1 },
    'third-party-frame.first.db-calls': { recorded: 2 },
    'third-party-frame.repeat.chrome-calls': { recorded: 1 },
    'third-party-frame.repeat.storage-gets': { recorded: 0 },
    'third-party-frame.repeat.db-calls': { recorded: 0 },
    'racing-frame.reply.css-bytes': { recorded: 0 },
    'racing-frame-with-scriptlets.reply.css-bytes': { recorded: 69 },
    'three-frames.first.sheet-joins': { recorded: 1 },
    'three-frames.repeat.sheet-joins': { recorded: 0 },
    'start.later.chrome-calls': { recorded: 19 },
    'start.later.source-fetches': { recorded: 0 },
  },
  'flag-on-tables': {
    'start.first.chrome-calls': { recorded: 53 },
    'rules-host.first.chrome-calls': { recorded: 4 },
    'rules-host.first.db-calls': { recorded: 4 },
    'rules-host.repeat.chrome-calls': { recorded: 4 },
    'rules-host.repeat.storage-gets': { recorded: 0 },
    'rules-host.repeat.db-calls': { recorded: 1 },
    'no-rules-host.first.chrome-calls': { recorded: 4 },
    'no-rules-host.first.db-calls': { recorded: 3 },
    'no-rules-host.repeat.chrome-calls': { recorded: 4 },
    'no-rules-host.repeat.storage-gets': { recorded: 0 },
    'no-rules-host.repeat.db-calls': { recorded: 0 },
    'third-party-frame.first.chrome-calls': { recorded: 1 },
    'third-party-frame.first.db-calls': { recorded: 2 },
    'third-party-frame.repeat.chrome-calls': { recorded: 1 },
    'third-party-frame.repeat.storage-gets': { recorded: 0 },
    'third-party-frame.repeat.db-calls': { recorded: 0 },
    'racing-frame.reply.css-bytes': { recorded: 0 },
    'racing-frame-with-scriptlets.reply.css-bytes': { recorded: 69 },
    'three-frames.first.sheet-joins': { recorded: 1 },
    'three-frames.repeat.sheet-joins': { recorded: 0 },
    'start.later.chrome-calls': { recorded: 20 },
    'start.later.source-fetches': { recorded: 0 },
  },
};

for (const [mode, options] of Object.entries(MODES)) {
  test(`budget, ${mode}: Chrome calls per start and per frame, storage and IndexedDB reads per frame`, async (t) => {
    check(t, await measureMode(options), MODE_BUDGETS[mode]);
  });
}

// ---------------------------------------------------------------------------
// A start on a profile where nothing changed, by API
// ---------------------------------------------------------------------------

// What every wake pays: Chrome stops an idle worker after some thirty seconds,
// so this is the first navigation after any pause, and every alarm or tab
// event that wakes it. Reads and writes are counted apart, and storage by
// area: `storage.session` is memory, `storage.local` is disk.
const START_APIS = [
  'storage.local.get', 'storage.session.get', 'dnr.getDynamicRules', 'dnr.getEnabledRulesets',
  'scripting.getRegisteredContentScripts', 'tabs.query',
];
const START_MODES = {
  'flag-unset': null,
  // The three `chrome.privacy` writes are made when they differ from the
  // record, which one read of storage.session fetches.
  privacyApplyOnChange: { privacyApplyOnChange: true },
};
const START_BUDGETS = {
  'flag-unset': {
    'start.later.storage.local.get': { recorded: 9 },
    'start.later.storage.session.get': { recorded: 2 },
    'start.later.dnr.getDynamicRules': { recorded: 1 },
    'start.later.dnr.getEnabledRulesets': { recorded: 1 },
    'start.later.scripting.getRegisteredContentScripts': { recorded: 1 },
    'start.later.tabs.query': { recorded: 1 },
    'start.later.privacy-calls': { recorded: 3 },
    'start.later.writes-and-the-rest': { recorded: 0 },
    'start.later.chrome-calls': { recorded: 18 },
  },
  privacyApplyOnChange: {
    'start.later.storage.local.get': { recorded: 9 },
    'start.later.storage.session.get': { recorded: 3 },
    'start.later.dnr.getDynamicRules': { recorded: 1 },
    'start.later.dnr.getEnabledRulesets': { recorded: 1 },
    'start.later.scripting.getRegisteredContentScripts': { recorded: 1 },
    'start.later.tabs.query': { recorded: 1 },
    'start.later.privacy-calls': { recorded: 0 },
    'start.later.writes-and-the-rest': { recorded: 0 },
    'start.later.chrome-calls': { recorded: 16 },
  },
};

for (const [mode, flags] of Object.entries(START_MODES)) {
  test(`budget, ${mode}: Chrome calls of a start on an unchanged profile, by API`, async (t) => {
    const sources = samplePackagedSources();
    const first = await bootWorker(ROOT, { flags, sources });
    await settle(20);
    first.hooks.cancelPendingStatsPersistForTest();
    first.teardown();
    const later = await wake(ROOT, first, { flags, sources });
    const by = later.callsByArea;
    const measured = {};
    for (const api of START_APIS) measured[`start.later.${api}`] = { value: by[api] || 0 };
    const privacy = Object.entries(by).filter(([api]) => api.startsWith('privacy.'));
    measured['start.later.privacy-calls'] = { value: privacy.reduce((sum, [, n]) => sum + n, 0), detail: Object.fromEntries(privacy) };
    const rest = Object.entries(by).filter(([api]) => !START_APIS.includes(api) && !api.startsWith('privacy.'));
    measured['start.later.writes-and-the-rest'] = { value: rest.reduce((sum, [, n]) => sum + n, 0), detail: Object.fromEntries(rest) };
    measured['start.later.chrome-calls'] = { value: Object.values(by).reduce((a, b) => a + b, 0), detail: by };
    check(t, measured, START_BUDGETS[mode]);
    later.hooks.cancelPendingStatsPersistForTest();
    later.teardown();
  });
}

// ---------------------------------------------------------------------------
// The statistics path: what a hundred matched requests cost
// ---------------------------------------------------------------------------

// Every matched network rule reaches the worker on an unpacked install, which
// is every install of this extension. Counted for a burst of a hundred on one
// tab, after the first request of the worker's life (which also sets the
// colour and, once in a browser session, asks whether a logger is open:
// tests/sw-harness/sw-quiet-stats.test.mjs pins that one).
const REQUEST_MODES = {
  // What ships: four calls for a blocked request, one for an allowed one.
  'flag-unset': null,
  // `quietStats`: the badge at the start and the end of the burst, one write
  // of the session copy, and no broadcast while no logger is open.
  quietStats: { quietStats: true },
};
const REQUEST_BUDGETS = {
  'flag-unset': {
    'blocked-100.action.setBadgeText': { recorded: 100 },
    'blocked-100.action.setBadgeBackgroundColor': { recorded: 100 },
    'blocked-100.storage.session.set': { recorded: 100 },
    'blocked-100.runtime.sendMessage': { recorded: 100 },
    'blocked-100.chrome-calls': { recorded: 400 },
    'allowed-100.chrome-calls': { recorded: 100 },
  },
  quietStats: {
    'blocked-100.action.setBadgeText': { recorded: 2 },
    'blocked-100.action.setBadgeBackgroundColor': { recorded: 0 },
    'blocked-100.storage.session.set': { recorded: 1 },
    'blocked-100.runtime.sendMessage': { recorded: 0 },
    'blocked-100.chrome-calls': { recorded: 3 },
    'allowed-100.chrome-calls': { recorded: 0 },
  },
};

for (const [mode, flags] of Object.entries(REQUEST_MODES)) {
  test(`budget, ${mode}: Chrome calls for a hundred blocked requests, by API, and for a hundred allowed ones`, async (t) => {
    const w = await bootWorker(ROOT, { flags, sources: samplePackagedSources() });
    await settle(20);
    const measured = {};
    const blocked = await matchedRequests(w, { count: 100 });
    for (const api of ['action.setBadgeText', 'action.setBadgeBackgroundColor', 'storage.session.set', 'runtime.sendMessage']) {
      measured[`blocked-100.${api}`] = { value: blocked.calls[api] || 0 };
    }
    measured['blocked-100.chrome-calls'] = { value: blocked.callCount, detail: blocked.calls };
    const allowed = await matchedRequests(w, { count: 100, allowed: true });
    measured['allowed-100.chrome-calls'] = { value: allowed.callCount, detail: allowed.calls };
    check(t, measured, REQUEST_BUDGETS[mode]);
    w.hooks.cancelPendingStatsPersistForTest();
    w.teardown();
  });
}

// ---------------------------------------------------------------------------
// Applying the user's filters
// ---------------------------------------------------------------------------

// Two hundred lines, a hundred of them network rules, saved over a hundred
// rules that were live: what the options page's Save and every picker save
// cost in writes of dynamic rules.
const USER_FILTER_MODES = {
  // A removal, then an add for every fifty rules.
  'flag-unset': null,
  // One call, which Chrome applies whole or not at all.
  userFiltersOneUpdate: { userFiltersOneUpdate: true },
};
const USER_FILTER_BUDGETS = {
  'flag-unset': {
    'user-filters-200.dnr.updateDynamicRules': { recorded: 3 },
    'user-filters-200.chrome-calls': { recorded: 10 },
    'user-filters-cosmetic-only.dnr.updateDynamicRules': { recorded: 1 },
  },
  userFiltersOneUpdate: {
    'user-filters-200.dnr.updateDynamicRules': { recorded: 1 },
    'user-filters-200.chrome-calls': { recorded: 8 },
    'user-filters-cosmetic-only.dnr.updateDynamicRules': { recorded: 0 },
  },
};

for (const [mode, flags] of Object.entries(USER_FILTER_MODES)) {
  test(`budget, ${mode}: Chrome calls to apply two hundred lines of user filters`, async (t) => {
    const w = await bootWorker(ROOT, { flags, sources: samplePackagedSources() });
    await settle(20);
    const lines = [];
    for (let i = 0; i < 100; i++) lines.push(`||ads-${i}.example.net^`);
    for (let i = 0; i < 80; i++) lines.push(`site-${i}.example##.promo-${i}`);
    for (let i = 0; i < 20; i++) lines.push(`site-${i}.example##+js(aopr, adsBlocked${i})`);
    const text = lines.join('\n');
    await w.hooks.setAndApplyUserFilters(`${text}\n! before`);
    await w.hooks.whenScriptletRegistrationSettled?.();
    w.chrome.calls.clear();
    await w.hooks.setAndApplyUserFilters(`${text}\n! after`);
    await w.hooks.whenScriptletRegistrationSettled?.();
    const by = tally(w.chrome.calls);
    const measured = {
      'user-filters-200.dnr.updateDynamicRules': { value: by['dnr.updateDynamicRules'] || 0 },
      'user-filters-200.chrome-calls': { value: Object.values(by).reduce((a, b) => a + b, 0), detail: by },
    };

    // A user with no network line at all: every picker save is one of these.
    const bare = await bootWorker(ROOT, { flags, sources: samplePackagedSources() });
    await settle(20);
    bare.chrome.calls.clear();
    await bare.hooks.setAndApplyUserFilters('site.example##.promo');
    measured['user-filters-cosmetic-only.dnr.updateDynamicRules'] = { value: tally(bare.chrome.calls)['dnr.updateDynamicRules'] || 0 };

    check(t, measured, USER_FILTER_BUDGETS[mode]);
    for (const worker of [w, bare]) { worker.hooks.cancelPendingStatsPersistForTest(); worker.teardown(); }
  });
}

// ---------------------------------------------------------------------------
// The bundle store on a first visit
// ---------------------------------------------------------------------------

test('budget: what a first visit costs the page-bundle store, and what its reply waits for there (forty bundles stored, cap 250)', async (t) => {
  const w = await bootWorker(ROOT, { sources: samplePackagedSources() });
  await settle(20);
  w.newDocument = answerLikeAFreshPage(w.chrome);
  const db = countDb(w.hooks.db);
  // Forty hosts the store may hold bundles for, far under its cap of 250.
  for (let i = 0; i < 40; i++) await navigate(w, db, { url: `https://seeded-${i}.example.net/` });
  await settle(20);

  w.idb._resetRowsRead();
  await navigate(w, db, { url: 'https://first-visit.example.net/' });
  await settle(20);
  const rows = w.idb._rowsRead('page_bundles');

  // What the page's reply waits for in this store on a first visit: nothing.
  // The write is held open here until the reply is in. A worker that waits
  // for it is let go after three seconds, and counted.
  const putPageBundle = w.hooks.db.putPageBundle.bind(w.hooks.db);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let writesOut = 0;
  w.hooks.db.putPageBundle = async (...args) => {
    writesOut += 1;
    await gate;
    try {
      return await putPageBundle(...args);
    } finally {
      writesOut -= 1;
    }
  };
  const giveUp = setTimeout(release, 3000);
  await request(w, { url: 'https://held-write.example.net/' }, 'during-commit');
  const waitedFor = writesOut > 0 ? 0 : 1;
  clearTimeout(giveUp);
  release();
  await w.hooks.whenPageBundleWritesSettled?.();

  check(t, {
    'first-visit.page-bundle-rows-read': { value: rows, detail: 'rows handed back by reads of the page_bundles store' },
    'first-visit.store-writes-the-reply-waits-for': { value: waitedFor, detail: 'a first visit whose bundle write is held open: 0 when the reply came while it was still out' },
  }, {
    'first-visit.page-bundle-rows-read': { recorded: 0 },
    'first-visit.store-writes-the-reply-waits-for': { recorded: 0 },
  });
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
});

// ---------------------------------------------------------------------------
// Cosmetic rules: what a page is sent, and whether it needs the engine
// ---------------------------------------------------------------------------

// The flags of the cosmetic path that ship off, alone and unset. What a frame
// costs the worker does not change with them (the budgets above hold in every
// mode below as well: one insertion, no storage read); what changes is what
// travels, and whether the content script has to construct the procedural
// engine for it.
const COSMETIC_MODES = {
  'flags-unset': null,
  // `selector:style(…)` rules go into the sheet (src/background/style-rules.js).
  'style-rules': { declarativeStyleRules: true },
  // The engine hides by an attribute, whose rule the worker inserts on its own.
  'attribute-hides': { attributeHides: true },
  'style-rules+attribute-hides': { declarativeStyleRules: true, attributeHides: true },
};

/** What src/content/content-main.js asks of a reply before it constructs the engine. */
const isProceduralRule = (rule) => typeof rule === 'object' || (typeof rule === 'string' && PROC_OP_REGEX.test(rule));
function needsEngine(rules) {
  return rules.generic.some(isProceduralRule) || rules.domainSpecific.some(isProceduralRule);
}

/** A stored page bundle's size: its text as JSON, and its binary rule copies by their length. */
function storedBundleBytes(bundle) {
  let binary = 0;
  const text = JSON.stringify(bundle, (key, value) => {
    if (key !== 'cosmeticRulesBinary' || value == null) return value;
    binary += value.byteLength ?? value.length ?? 0;
    return undefined;
  });
  return Buffer.byteLength(text) + binary;
}

async function measureCosmetic(flags) {
  const sources = samplePackagedSources();
  const site = sources.easylist.cosmetic.domainSpecific;
  // Two rules a style sheet can carry, and nothing else.
  site['style-only.example.org'] = ['html:style(overflow: visible !important)', '#wall:style(display: none !important)'];
  // One of them beside a rule that needs the engine.
  site['mixed.example.org'] = ['body:style(overflow: auto !important)', 'div:has-text(Sponsored)'];
  // A hide for the engine on a host that is inserted no sheet: generic hiding
  // is off for it, and it has no CSS of its own.
  site['no-sheet.example.org'] = ['div:has-text(Ad)'];
  sources.easylist.cosmetic.genericExcludedDomains = ['no-sheet.example.org'];
  const w = await bootWorker(ROOT, { flags, sources });
  await settle(20);
  w.newDocument = answerLikeAFreshPage(w.chrome);
  const db = countDb(w.hooks.db);
  const generic = Buffer.byteLength((await w.chrome.storage.local.get('genericCss')).genericCss || '');

  const measured = {};
  const hosts = [
    ['style-only-host', 'https://style-only.example.org/', generic],
    ['mixed-host', 'https://mixed.example.org/', generic],
    ['no-sheet-host', 'https://no-sheet.example.org/', 0],
  ];
  for (const [host, url, shared] of hosts) {
    await navigate(w, db, { url });
    const visit = await navigate(w, db, { url });
    const rules = resolvePageRules(visit.reply);
    measured[`${host}.chrome-calls`] = { value: visit.callCount, detail: visit.calls };
    // The generic sheet is the same text in every mode, and not this budget's.
    measured[`${host}.insert-css.page-bytes`] = { value: visit.insertCssBytes - shared, detail: `${visit.insertCssBytes} B inserted, ${shared} B of it the generic sheet` };
    measured[`${host}.reply.bytes`] = { value: visit.replyBytes, detail: visit.fields };
    measured[`${host}.procedural-rules`] = { value: rules.domainSpecific.length };
    measured[`${host}.engine-constructed`] = { value: needsEngine(rules) ? 1 : 0 };
    // A document whose sheet is not confirmed in (its request beat the
    // commit) is sent every rule in the engine's form and the page's CSS: the
    // same reply in every mode.
    const unconfirmed = await navigate(w, db, { url }, { order: 'before-commit' });
    measured[`${host}.unconfirmed-reply.bytes`] = { value: unconfirmed.replyBytes, detail: unconfirmed.fields };
    // What the store holds for the hostname: both forms of its rules where a
    // sheet can take some of them.
    await w.hooks.whenPageBundleWritesSettled();
    const stored = await w.hooks.db.getPageBundle(new URL(url).hostname, w.hooks.getActiveRuleDataVersion());
    measured[`${host}.stored-bundle.bytes`] = { value: storedBundleBytes(stored) };
  }
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
  return measured;
}

const COSMETIC_BUDGETS = {
  // What ships. Recorded before either flag existed.
  'flags-unset': {
    'style-only-host.chrome-calls': { recorded: 4 },
    'style-only-host.insert-css.page-bytes': { recorded: 0 },
    'style-only-host.reply.bytes': { recorded: 995 },
    'style-only-host.procedural-rules': { recorded: 2 },
    'style-only-host.engine-constructed': { recorded: 1 },
    'style-only-host.unconfirmed-reply.bytes': { recorded: 1009 },
    'style-only-host.stored-bundle.bytes': { recorded: 828 },
    'mixed-host.chrome-calls': { recorded: 4 },
    'mixed-host.insert-css.page-bytes': { recorded: 0 },
    'mixed-host.reply.bytes': { recorded: 917 },
    'mixed-host.procedural-rules': { recorded: 2 },
    'mixed-host.engine-constructed': { recorded: 1 },
    'mixed-host.unconfirmed-reply.bytes': { recorded: 931 },
    'mixed-host.stored-bundle.bytes': { recorded: 760 },
    'no-sheet-host.chrome-calls': { recorded: 3 },
    'no-sheet-host.insert-css.page-bytes': { recorded: 0 },
    'no-sheet-host.reply.bytes': { recorded: 497 },
    'no-sheet-host.procedural-rules': { recorded: 1 },
    'no-sheet-host.engine-constructed': { recorded: 1 },
    'no-sheet-host.unconfirmed-reply.bytes': { recorded: 497 },
    'no-sheet-host.stored-bundle.bytes': { recorded: 388 },
  },
  // The same calls. For a document whose sheet is confirmed in, the rules
  // move from the reply (twice over: the JSON copy and the binary one) into
  // the sheet, where each is some forty bytes. One whose sheet is not
  // confirmed is sent what it is sent without the flag. The store holds both
  // forms, which is the second set of rules and the text: 220 and 441 bytes
  // more for the first two hosts (ten for the format's longer name alone).
  'style-rules': {
    'style-only-host.chrome-calls': { recorded: 4 },
    'style-only-host.insert-css.page-bytes': { recorded: 97 },
    'style-only-host.reply.bytes': { recorded: 178 },
    'style-only-host.procedural-rules': { recorded: 0 },
    'style-only-host.engine-constructed': { recorded: 0 },
    'style-only-host.unconfirmed-reply.bytes': { recorded: 1009 },
    'style-only-host.stored-bundle.bytes': { recorded: 1048 },
    'mixed-host.chrome-calls': { recorded: 4 },
    'mixed-host.insert-css.page-bytes': { recorded: 32 },
    'mixed-host.reply.bytes': { recorded: 513 },
    'mixed-host.procedural-rules': { recorded: 1 },
    'mixed-host.engine-constructed': { recorded: 1 },
    'mixed-host.unconfirmed-reply.bytes': { recorded: 931 },
    'mixed-host.stored-bundle.bytes': { recorded: 1201 },
    'no-sheet-host.chrome-calls': { recorded: 3 },
    'no-sheet-host.insert-css.page-bytes': { recorded: 0 },
    'no-sheet-host.reply.bytes': { recorded: 497 },
    'no-sheet-host.procedural-rules': { recorded: 1 },
    'no-sheet-host.engine-constructed': { recorded: 1 },
    'no-sheet-host.unconfirmed-reply.bytes': { recorded: 497 },
    'no-sheet-host.stored-bundle.bytes': { recorded: 398 },
  },
  // A frame the engine hides in costs one more insertion, of 36 bytes: the
  // token's rule, on its own. Its reply carries the token (25 bytes). A frame
  // the engine does not hide in, like the style-only host here, is what it
  // was. A frame with a hide for the engine and no sheet had no insertion at
  // all and now has that one.
  'attribute-hides': {
    'style-only-host.chrome-calls': { recorded: 4 },
    'style-only-host.insert-css.page-bytes': { recorded: 0 },
    'style-only-host.reply.bytes': { recorded: 995 },
    'style-only-host.procedural-rules': { recorded: 2 },
    'style-only-host.engine-constructed': { recorded: 1 },
    'style-only-host.unconfirmed-reply.bytes': { recorded: 1009 },
    'style-only-host.stored-bundle.bytes': { recorded: 828 },
    'mixed-host.chrome-calls': { recorded: 5 },
    'mixed-host.insert-css.page-bytes': { recorded: 36 },
    'mixed-host.reply.bytes': { recorded: 942 },
    'mixed-host.procedural-rules': { recorded: 2 },
    'mixed-host.engine-constructed': { recorded: 1 },
    'mixed-host.unconfirmed-reply.bytes': { recorded: 931 },
    'mixed-host.stored-bundle.bytes': { recorded: 760 },
    'no-sheet-host.chrome-calls': { recorded: 4 },
    'no-sheet-host.insert-css.page-bytes': { recorded: 36 },
    'no-sheet-host.reply.bytes': { recorded: 522 },
    'no-sheet-host.procedural-rules': { recorded: 1 },
    'no-sheet-host.engine-constructed': { recorded: 1 },
    'no-sheet-host.unconfirmed-reply.bytes': { recorded: 497 },
    'no-sheet-host.stored-bundle.bytes': { recorded: 388 },
  },
  'style-rules+attribute-hides': {
    'style-only-host.chrome-calls': { recorded: 4 },
    'style-only-host.insert-css.page-bytes': { recorded: 97 },
    'style-only-host.reply.bytes': { recorded: 178 },
    'style-only-host.procedural-rules': { recorded: 0 },
    'style-only-host.engine-constructed': { recorded: 0 },
    'style-only-host.unconfirmed-reply.bytes': { recorded: 1009 },
    'style-only-host.stored-bundle.bytes': { recorded: 1048 },
    'mixed-host.chrome-calls': { recorded: 5 },
    'mixed-host.insert-css.page-bytes': { recorded: 68 },
    'mixed-host.reply.bytes': { recorded: 538 },
    'mixed-host.procedural-rules': { recorded: 1 },
    'mixed-host.engine-constructed': { recorded: 1 },
    'mixed-host.unconfirmed-reply.bytes': { recorded: 931 },
    'mixed-host.stored-bundle.bytes': { recorded: 1201 },
    'no-sheet-host.chrome-calls': { recorded: 4 },
    'no-sheet-host.insert-css.page-bytes': { recorded: 36 },
    'no-sheet-host.reply.bytes': { recorded: 522 },
    'no-sheet-host.procedural-rules': { recorded: 1 },
    'no-sheet-host.engine-constructed': { recorded: 1 },
    'no-sheet-host.unconfirmed-reply.bytes': { recorded: 497 },
    'no-sheet-host.stored-bundle.bytes': { recorded: 398 },
  },
};

for (const [mode, flags] of Object.entries(COSMETIC_MODES)) {
  test(`budget, cosmetic rules, ${mode}: what a frame with :style() rules is sent, and whether it needs the engine`, async (t) => {
    check(t, await measureCosmetic(flags), COSMETIC_BUDGETS[mode]);
  });
}

// ---------------------------------------------------------------------------
// Where this file runs
// ---------------------------------------------------------------------------

test('the release workflow checks the budgets after both builds', () => {
  // test.yml has neither rules/ nor dist/, so there the two groups that need
  // them skip. build.yml is the one place all of this file runs.
  const workflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'build.yml'), 'utf8');
  const at = (needle) => workflow.indexOf(needle);
  const step = at('node --test tests/perf-budget.test.mjs');
  assert.notEqual(step, -1, 'build.yml runs tests/perf-budget.test.mjs');
  assert.ok(at('run: npm run build:rules') !== -1 && at('run: npm run build:rules') < step, 'after the rules are built');
  assert.ok(at('run: npm run build:ext') !== -1 && at('run: npm run build:ext') < step, 'and after the bundles are');
  assert.ok(step < at('zip -r'), 'and before anything is packaged');
});

// ---------------------------------------------------------------------------
// The shipped index
// ---------------------------------------------------------------------------

const NEEDS_RULES = HAVE_RULES ? false : 'rules/ has not been built (npm run build:rules)';

/**
 * Hostnames nothing lists, each with lookup keys of its own: a real suffix and
 * a registrable name no other host shares. Hosts under one made-up suffix
 * share their parent keys (`example` is no suffix, so the walk reaches it),
 * and then one accidental yes from the filter sends all of them to the store:
 * the count says nothing about the code any more.
 */
const SUFFIXES = ['com', 'net', 'org', 'de', 'fr', 'co.uk'];
const unlistedHosts = (count) => Array.from({ length: count },
  (_, i) => `unlisted-${i}-nullify-budget.${SUFFIXES[i % SUFFIXES.length]}`);
/** The keys a scriptlet lookup reads for a hostname, the generic one aside. */
const keysRead = (hostname) => [...lookupDomains(hostname), ...entityKeys(hostname)];

// Hosts that are sent to the scriptlet store although the filter holds none
// of the keys their lookup reads. Before the pre-check asked the filter for a
// host's own keys this was every host.
const LOOKUP_BUDGETS = {
  'unlisted-hosts-2000.looked-up-beyond-the-filter': { recorded: 0 },
};

test('budget, shipped index: a host nothing is listed for is looked up only where the filter errs, and it errs as often as it was sized to', { skip: NEEDS_RULES }, async (t) => {
  const w = await bootWorker(ROOT);
  await settle(20);
  const hosts = unlistedHosts(2000);
  assert.equal(new Set(hosts.flatMap(keysRead)).size, hosts.length * 2, 'precondition: two keys a host, none shared');

  const looked = new Set();
  const getScriptletRules = w.hooks.db.getScriptletRules.bind(w.hooks.db);
  w.hooks.db.getScriptletRules = async (hostname) => { looked.add(hostname); return getScriptletRules(hostname); };
  for (const hostname of hosts) await w.hooks.getScriptletRulesForPage(hostname);

  const everyHost = (await w.hooks.db.getAllScriptletRules()).some((rule) => rule.domains.length === 0);
  if (everyHost) {
    // A scriptlet with no domain runs everywhere: every host has to be looked up.
    t.diagnostic('the shipped index has a scriptlet for every host; all hosts are looked up, as they must be');
    assert.equal(looked.size, hosts.length);
  } else {
    // The code: a host is looked up exactly when the filter holds one of the
    // keys its lookup reads. Nothing here depends on which keys those are.
    const flagged = hosts.filter((hostname) => keysRead(hostname).some((key) => w.hooks.filterHolds(key)));
    assert.deepEqual(flagged.filter((hostname) => !looked.has(hostname)), [],
      'a host the filter holds a key of was not looked up');
    check(t, {
      'unlisted-hosts-2000.looked-up-beyond-the-filter': {
        value: looked.size - flagged.length,
        detail: `${looked.size} hosts sent to the scriptlet store; the filter holds a key of ${flagged.length}`,
      },
    }, LOOKUP_BUDGETS);

    // The filter: it answers yes by accident as often as its size allows, and
    // no oftener. The limit comes from that rate (bits a key and four hashes),
    // not from one day's count: six standard deviations above the mean, which
    // a list refresh does not reach and a filter that is too small does.
    const bitsPerKey = w.hooks.CONFIG.BLOOM_BITS_PER_ITEM;
    const perKey = (1 - Math.exp(-4 / bitsPerKey)) ** 4;
    const perHost = 1 - (1 - perKey) ** 2;
    const mean = hosts.length * perHost;
    const limit = Math.ceil(mean + 6 * Math.sqrt(mean * (1 - perHost)));
    t.diagnostic(`${flagged.length} of ${hosts.length} hosts nothing is listed for are looked up; the filter's designed rate gives ${mean.toFixed(1)}, the limit is ${limit}`);
    assert.ok(flagged.length <= limit,
      `${flagged.length} of ${hosts.length} unlisted hosts are sent to the scriptlet store, more than the filter's false-positive rate explains (${limit}).`
      + ' The filter is too small for its keys, or the pre-check asks it for keys hosts share.');
  }
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
});

// The rules and the sheet in a reply are the lists' content: they change with
// every list refresh, and one more rule for every site would trip a budget on
// the reply as a whole. What is budgeted is the rest, which only code changes.
const LIST_CONTENT = ['cosmeticRules', 'cosmeticRulesBinary', 'genericProceduralRules', 'cssText'];
const envelopeBytes = (visit) => visit.replyBytes - LIST_CONTENT.reduce((sum, field) => sum + (visit.fields[field] || 0), 0);

test('budget, shipped index: what a page reply weighs beyond the rules in it, and when the sheet travels', { skip: NEEDS_RULES }, async (t) => {
  const w = await bootWorker(ROOT);
  await settle(20);
  w.newDocument = answerLikeAFreshPage(w.chrome);
  const db = countDb(w.hooks.db);
  const spec = { url: 'https://reply-size-nullify-budget.com/' };
  await navigate(w, db, spec);
  const after = await navigate(w, db, spec);
  const during = await navigate(w, db, spec, { order: 'during-commit' });
  const before = await navigate(w, db, spec, { order: 'before-commit' });

  t.diagnostic(`reply for a host nothing is listed for: ${after.replyBytes} B when the commit was dealt with first, `
    + `${during.replyBytes} B when the request arrives during it, ${before.replyBytes} B when it arrives before (${before.cssBytes} B of that the sheet)`);
  // Unchanged, and not a budget: a request that beats the commit is sent the sheet.
  assert.equal(before.earlyCssApplied, false);
  assert.ok(before.cssBytes > 0);

  check(t, {
    'no-rules-host.reply.envelope.bytes': { value: envelopeBytes(after), detail: after.fields },
    'no-rules-host.reply.css-bytes': { value: after.cssBytes, detail: `earlyCssApplied=${after.earlyCssApplied}` },
    'no-rules-host.during-commit.reply.css-bytes': { value: during.cssBytes, detail: `earlyCssApplied=${during.earlyCssApplied}` },
  }, SHIPPED_BUDGETS);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
});

// One page: a top-level document with CSS of its own (nytimes.com has, in the
// vendored lists) and eight frames from eight other hosts that the lists have
// no rules of their own for. Every frame is handed the whole
// shared sheet and its page's CSS (for such a host, the generic selectors that
// some site excepts), in one call each, as before. The text is put together
// twice: once for the top-level document's CSS and once for the text the
// eight frames share. It was put together nine times.
const PAGE_OF_NINE_BUDGETS = {
  'page-of-nine.insert-css-calls': { recorded: 9 },
  'page-of-nine.sheet-joins': { recorded: 2 },
};

test('budget, shipped index: the sheets of a page with eight frames', { skip: NEEDS_RULES }, async (t) => {
  const w = await bootWorker(ROOT);
  await settle(20);
  w.newDocument = answerLikeAFreshPage(w.chrome);
  const db = countDb(w.hooks.db);
  const top = 'https://www.nytimes.com/';
  const frames = unlistedHosts(8).map((host, index) => ({ url: `https://${host}/slot`, frameId: index + 1, topUrl: top }));
  const joinsBefore = w.hooks.earlySheetJoinCount();
  let calls = 0;
  let handed = 0;
  for (const spec of [{ url: top }, ...frames]) {
    const visit = await navigate(w, db, spec);
    calls += visit.calls['scripting.insertCSS'] || 0;
    handed += visit.insertCssBytes;
  }
  t.diagnostic(`${handed} bytes handed to insertCSS for the nine documents, ${Math.round(handed / 9)} each`);
  check(t, {
    'page-of-nine.insert-css-calls': { value: calls },
    'page-of-nine.sheet-joins': { value: w.hooks.earlySheetJoinCount() - joinsBefore, detail: `${handed} B handed over in all` },
  }, PAGE_OF_NINE_BUDGETS);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
});
// Scopes (a hostname, or an entity such as `google.*`) that the compiled lists
// have a procedural cosmetic rule for, and how many of their pages construct
// the engine. The lists decide both numbers, so a refresh moves them: the
// margin is for that, and what it must not hide is a flag that stops working
// (then every scope needs the engine again).
const ENGINE_BUDGETS = {
  // Every one of them, by definition: 2,766 scopes in the vendored snapshots.
  'flags-unset': { 'scopes-with-procedural-rules.engine-constructed': { recorded: 2766, margin: 140 } },
  // The scopes that still have a rule which needs the engine. (101 more had
  // none left and constructed it for their exceptions alone, until the
  // content script stopped doing that.)
  'style-rules': { 'scopes-with-procedural-rules.engine-constructed': { recorded: 1381, margin: 70 } },
  // How an element is hidden does not decide whether the engine is needed.
  'attribute-hides': { 'scopes-with-procedural-rules.engine-constructed': { recorded: 2766, margin: 140 } },
  'style-rules+attribute-hides': { 'scopes-with-procedural-rules.engine-constructed': { recorded: 1381, margin: 70 } },
};

for (const [mode, flags] of Object.entries(COSMETIC_MODES)) {
  test(`budget, shipped index, ${mode}: pages that construct the procedural engine, of the scopes the lists have procedural rules for`, { skip: NEEDS_RULES }, async (t) => {
    const compiled = JSON.parse(readFileSync(path.join(ROOT, 'rules', 'cosmetic-rules.json'), 'utf8'));
    const scopes = Object.entries(compiled.domainSpecific)
      .filter(([scope, selectors]) => scope !== '*' && selectors.some((selector) => !selector.startsWith('__exception__') && isProceduralSelector(selector)))
      .map(([scope]) => scope);
    assert.ok(scopes.length > 1000, `the compiled lists have procedural rules for ${scopes.length} scopes`);

    const w = await bootWorker(ROOT, { flags });
    await settle(20);
    let engines = 0;
    let rulesSent = 0;
    for (const scope of scopes) {
      // An entity is looked up from a host under it.
      const hostname = scope.endsWith('.*') ? `${scope.slice(0, -2)}.com` : scope;
      const bundle = await w.hooks.getCosmeticBundleForPage(hostname);
      // What a document is sent once its sheet is confirmed in, which is the usual case.
      const rules = resolvePageRules({ cosmeticRules: (bundle.sheet ?? bundle).rules, genericProceduralRules: [] });
      rulesSent += rules.domainSpecific.length;
      if (needsEngine(rules)) engines += 1;
    }
    t.diagnostic(`${engines} of ${scopes.length} scopes construct the engine; ${rulesSent} procedural rules are sent to them in all`);
    check(t, {
      'scopes-with-procedural-rules.engine-constructed': { value: engines, detail: `of ${scopes.length} scopes; ${rulesSent} procedural rules sent` },
    }, ENGINE_BUDGETS[mode]);
    w.hooks.cancelPendingStatsPersistForTest();
    w.teardown();
  });
}

test('shipped index: every host a scriptlet is listed for is still looked up', { skip: NEEDS_RULES }, async (t) => {
  // The budget above is only worth having if the hosts that are skipped are
  // the ones with nothing to find. The worker skips the store when the host
  // filter holds none of the keys a lookup reads, so every key a scriptlet is
  // filed under has to be in the filter. Walk all of them.
  const w = await bootWorker(ROOT);
  await settle(20);
  const rules = await w.hooks.db.getAllScriptletRules();
  const keys = new Set(rules.flatMap((rule) => rule.domains));
  assert.ok(keys.size > 1000, `the shipped index has scriptlets for ${keys.size} keys`);

  let asked = 0;
  w.hooks.db.getScriptletRules = async () => { asked += 1; return []; };

  const readFor = (hostname) => new Set([...lookupDomains(hostname), ...entityKeys(hostname)]);
  const SUFFIXES = ['com', 'net', 'org', 'de', 'co.uk', 'com.br'];
  const missed = [];
  let unreachable = 0;
  let triedBelow = 0;
  for (const key of keys) {
    // A hostname whose lookup reads this key: the key itself, or for an
    // entity key (`name.*`) the name under some suffix.
    const candidates = key.endsWith('.*') ? SUFFIXES.map((suffix) => key.slice(0, -1) + suffix) : [key];
    const hostname = candidates.find((candidate) => readFor(candidate).has(key));
    // Nothing reads it (a key that is not a hostname as the lookup spells it):
    // no lookup could find the rule before either.
    if (hostname === undefined) { unreachable += 1; continue; }
    const before = asked;
    await w.hooks.getScriptletRulesForPage(hostname);
    if (asked === before) missed.push(`${key} (as ${hostname})`);
    // A page two labels below it reads the same key, unless the key is itself
    // a public suffix (those are matched on that host only).
    const below = `deep.www.${hostname}`;
    if (readFor(below).has(key)) {
      triedBelow += 1;
      const beforeBelow = asked;
      await w.hooks.getScriptletRulesForPage(below);
      if (asked === beforeBelow) missed.push(`${key} (as ${below})`);
    }
  }

  t.diagnostic(`${keys.size} keys, ${keys.size - unreachable} of them read by some hostname, ${triedBelow} also tried from a page below, ${missed.length} skipped`);
  assert.ok(triedBelow > keys.size / 2, `${triedBelow} keys were tried from a subdomain`);
  assert.deepEqual(missed, [], 'a host with a scriptlet listed for it was not looked up');
  assert.ok(unreachable < keys.size / 20, `${unreachable} of ${keys.size} keys are read by no hostname this test could find`);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
});

test('the version record that ships is the digest of the sources that ship', { skip: NEEDS_RULES }, () => {
  // The worker reads this record on every start instead of the sources
  // (`start.later.source-fetches` above is 0 because of it). A record that
  // belonged to other sources would tell it nothing had changed.
  const bytes = readFileSync(path.join(ROOT, 'rules', 'filter-sources.json'));
  const recordPath = path.join(ROOT, 'rules', 'filter-sources.version.json');
  assert.ok(existsSync(recordPath), 'rules/filter-sources.version.json is written by npm run build:rules');
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  assert.equal(record.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(record.bytes, bytes.length);
});

test('the shipped sources give the version the shipped record gives', { skip: NEEDS_RULES }, async () => {
  // When the record cannot be read the worker hashes the sources itself. That
  // is only the same version if the record is the digest of exactly the bytes
  // the worker is served, which the test above says of the two files and this
  // one says of the worker: the same stamp, with the record and without.
  const sourcesText = readFileSync(path.join(ROOT, 'rules', 'filter-sources.json'), 'utf8');
  const stamps = {};
  for (const [how, sourcesVersion] of [['with the record', shippedSourcesVersion(ROOT)], ['without it', null]]) {
    const w = await bootWorker(ROOT, { sourcesText, sourcesVersion });
    await settle(20);
    stamps[how] = w.chrome.storage.local._data().ruleDataVersion;
    w.hooks.cancelPendingStatsPersistForTest();
    w.teardown();
  }
  assert.match(stamps['with the record'], /^rv\d+-[0-9a-f]+$/);
  assert.equal(stamps['without it'], stamps['with the record']);
});

// The reply of a host with no rules of its own, without the lists' content in
// it (see LIST_CONTENT). The sheet is 0 bytes both when the commit was dealt
// with first and when the request arrives while its insertCSS is out.
const SHIPPED_BUDGETS = {
  'no-rules-host.reply.envelope.bytes': { recorded: 108, margin: 16 },
  'no-rules-host.reply.css-bytes': { recorded: 0 },
  'no-rules-host.during-commit.reply.css-bytes': { recorded: 0 },
};

// ---------------------------------------------------------------------------
// The scriptlet-table compile
// ---------------------------------------------------------------------------

// With `docStartScriptlets` on the worker compiles every scriptlet rule into
// tables whenever the lists change, on its one thread. What that allocates is
// not a timing: V8's sampling heap profiler counts it, the same way
// `npm run perf:baseline` does (`tables.compile.alloc`). It is a sample all
// the same (a megabyte or so apart from one run to the next), and it moves
// with the Node version, so the value is rounded and the margin is wide; what
// it is there to catch is a string or an array built once for every host
// again, which is how the compile came to allocate 42 bytes for each byte it
// wrote.
//
// Per byte of table, so that a list refresh, which grows both, does not move it.
// 22 before entity scopes were entered under the hosts the rules name: finding
// those hosts reads every host of every rule once more.
const TABLE_BUDGETS = {
  'tables.compile.alloc-per-table-byte': { recorded: 23, margin: 8 },
};

test('budget, shipped index: what compiling the scriptlet tables allocates for each byte of table', { skip: NEEDS_RULES }, async (t) => {
  // What the worker compiles: its own index of the shipped sources.
  const w = await bootWorker(ROOT);
  await settle(20);
  const input = await workerTableInput(w);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
  // Twice before anything is counted: the public suffix set is built on first
  // use, and code that has not been optimised yet allocates more.
  let compiled;
  for (let i = 0; i < 2; i++) compiled = compileScriptletTables(input);
  const tableBytes = compiled.shards.reduce((sum, shard) => sum + shard.code.length, 0);
  assert.ok(tableBytes > 1_000_000, `the shipped index compiles to ${tableBytes} bytes of tables`);

  const samples = [];
  for (let i = 0; i < 3; i++) {
    samples.push((await allocatedBytes(() => compileScriptletTables(input), { interval: 8192 })).bytes);
  }
  samples.sort((a, b) => a - b);
  const allocated = samples[1];

  check(t, {
    'tables.compile.alloc-per-table-byte': {
      value: Math.round(allocated / tableBytes),
      detail: `${(allocated / 1e6).toFixed(1)} MB allocated (median of 3, sampled) for ${tableBytes} bytes of tables`,
    },
  }, TABLE_BUDGETS);
});

// ---------------------------------------------------------------------------
// Bundles
// ---------------------------------------------------------------------------

const NEEDS_DIST = HAVE_DIST ? false : 'dist/ has not been built (npm run build:ext)';

// The margin is room for ordinary growth; what it is there
// to catch is a module dragged into a bundle whole (the public-suffix table is
// 84 KB, the element picker 72 KB).
//
// content.js, popup.js and options.js were 137,717, 90,137 and 107,318 bytes
// while each carried that table. They ask the worker for its answers now
// (src/shared/suffix-answers.js), and tests/bundle-contents.test.mjs says which
// modules they may be built from. The two pages' margins came down with them:
// 4 KB of room on a 6 KB bundle is no ceiling.
//
// service-worker.js and options.js are recorded as built by each commit of
// the worker-flags series (`quietStats` and the four after it), so that the
// margin stays room for what comes next and is not spent on what is known.
// The same for the scriptlet-table series after them: service-worker.js was
// 226,536 bytes before the compile indexed a rule's exclusions and bounded
// what multiplies in them (227,999), and entered entity scopes under the hosts
// the rules name, kept its number in the tables' stamp and reported what its
// bound left out (230,391). The last of those is also the sentence options.js
// gained (23,835 before). With the read of the cosmetic store's keys for that
// compile it is 230,849.
const BUNDLE_BUDGETS = {
  'service-worker.js': { recorded: 231154, margin: 8192 },
  'content.js': { recorded: 55381, margin: 4096 },
  'popup.js': { recorded: 5896, margin: 1024 },
  'options.js': { recorded: 24051, margin: 2048 },
  'youtube-shield.js': { recorded: 11145, margin: 1024 },
  'scriptlets-world.js': { recorded: 74995, margin: 4096 },
  'scriptlets-main.js': { recorded: 77622, margin: 4096 },
  'scriptlet-relay.js': { recorded: 2209, margin: 512 },
  'scriptlet-table.js': { recorded: 2810, margin: 512 },
};

test('budget: bytes of each bundle', { skip: NEEDS_DIST }, (t) => {
  const measured = {};
  for (const id of Object.keys(BUNDLE_BUDGETS)) {
    const file = path.join(ROOT, 'dist', id);
    // Not 0 for a missing file: that reads as a bundle that got smaller.
    assert.ok(existsSync(file), `dist/${id} has a budget and is not built. Renamed or removed? Change its budget in the same commit.`);
    measured[id] = { value: statSync(file).size };
  }
  for (const name of readdirJs(path.join(ROOT, 'dist'))) {
    if (!(name in measured)) measured[name] = { value: statSync(path.join(ROOT, 'dist', name)).size, detail: 'a bundle with no budget' };
  }
  check(t, measured, BUNDLE_BUDGETS);
});

function readdirJs(dir) {
  // Listed from the webpack entries, so a bundle that stops being built is
  // noticed as well as one that appears.
  const config = readFileSync(path.join(ROOT, 'webpack.config.js'), 'utf8');
  const names = [...config.matchAll(/^\s*'([\w-]+)':\s*'\.\/src\//gm)].map((m) => `${m[1]}.js`);
  return names.filter((name) => existsSync(path.join(dir, name)));
}
