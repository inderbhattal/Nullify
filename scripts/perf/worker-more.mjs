// The worker beyond navigation: the per-request statistics path, a worker
// start on an already-indexed profile, and the heavy operations (index
// rebuild, user-filter apply, scriptlet-table build).
// usage: node worker-more.mjs [--root repo] [--json] [--quick]
import { repoRoot, metricStore, hasFlag, summarize, allocatedBytes, timeIt, utf8, fromRoot, emitJson } from './lib.mjs';
import { bootWorker, countDb, frameSender, matchedRequests, tally, total, settle, wake, workerTableInput } from './worker-env.mjs';

/** Every matched DNR rule, on an unpacked install, runs this listener once. */
async function measureRequests(w, store, { quick }) {
  const fire = (tabId, i, rulesetId = 'easylist') => w.chrome.declarativeNetRequest.onRuleMatchedDebug._fire({
    request: { tabId, url: `https://ads.example-cdn.net/pixel/${i}.gif?u=1`, method: 'GET', type: 'image' },
    rule: { ruleId: 1000 + (i % 50), rulesetId },
  });
  for (const tabs of [1, 20, 100]) {
    for (let t = 0; t < tabs; t++) w.hooks.resetTabStats(100 + t, `https://site-${t}.example/`);
    await settle();
    w.chrome.calls.clear();
    const n = quick ? 200 : 1000;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < n; i++) fire(100, i);
    const syncUs = Number(process.hrtime.bigint() - t0) / 1000;
    await settle(20);
    const calls = tally(w.chrome.calls);
    const sessionWrites = w.chrome.calls.entries.filter((c) => c.api === 'storage.set');
    const snapshotBytes = sessionWrites.length ? utf8(JSON.stringify(sessionWrites[sessionWrites.length - 1].entries)) : 0;
    const per = Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, +(v / n).toFixed(2)]));
    store.exact(`request.blocked.tabs-${tabs}.chrome-calls-per-request`, +(total(calls) / n).toFixed(2), 'calls', `Chrome API calls per blocked request with ${tabs} tab(s) tracked: ${JSON.stringify(per)}`);
    store.exact(`request.blocked.tabs-${tabs}.session-snapshot.bytes`, snapshotBytes, 'bytes', 'size of the statistics snapshot written to storage.session for every blocked request');
    store.timed(`request.blocked.tabs-${tabs}.time`, summarize([syncUs / n]), `listener time per blocked request (${n} in a burst), stubs included, Chrome excluded`);
    w.hooks.cancelPendingStatsPersistForTest();
  }
  // an allowed (exception) match: no statistics, but still a logger broadcast
  w.chrome.calls.clear();
  for (let i = 0; i < 200; i++) w.chrome.declarativeNetRequest.onRuleMatchedDebug._fire({
    request: { tabId: 100, url: `https://cdn.example.org/lib/${i}.js`, method: 'GET', type: 'script' },
    rule: { ruleId: 1000001, rulesetId: 'easylist' },
  });
  await settle(20);
  store.exact('request.allowed.chrome-calls-per-request', +(total(tally(w.chrome.calls)) / 200).toFixed(2), 'calls', `Chrome API calls per allow-rule match: ${JSON.stringify(tally(w.chrome.calls))} over 200`);
}

/**
 * The same listener with `quietStats` on. The worker paces its calls then, so
 * a burst is followed by its pause before the calls are counted
 * (`matchedRequests` in worker-env.mjs), and no logger is open.
 */
async function measureRequestsPaced(w, store, { quick }) {
  const n = quick ? 200 : 1000;
  for (const tabs of [1, 20, 100]) {
    for (let t = 0; t < tabs; t++) w.hooks.resetTabStats(100 + t, `https://site-${t}.example/`);
    await settle();
    const burst = await matchedRequests(w, { count: n });
    const per = Object.fromEntries(Object.entries(burst.calls).map(([k, v]) => [k, +(v / n).toFixed(3)]));
    store.exact(`request.blocked.quietStats.tabs-${tabs}.chrome-calls-per-burst`, burst.callCount, 'calls', `quietStats on: Chrome API calls for a burst of ${n} blocked requests with ${tabs} tab(s) tracked: ${JSON.stringify(burst.calls)} (per request ${JSON.stringify(per)})`);
    store.exact(`request.blocked.quietStats.tabs-${tabs}.session-snapshot.bytes`, burst.sessionBytes, 'bytes', 'quietStats on: size of the statistics snapshot written to storage.session once for the burst');
    store.timed(`request.blocked.quietStats.tabs-${tabs}.time`, summarize([burst.syncUs / n]), `quietStats on: listener time per blocked request (${n} in a burst), stubs included, Chrome excluded`);
  }
  const allowed = await matchedRequests(w, { count: 200, allowed: true });
  store.exact('request.allowed.quietStats.chrome-calls-per-burst', allowed.callCount, 'calls', `quietStats on: Chrome API calls for 200 allow-rule matches: ${JSON.stringify(allowed.calls)}`);
}

/** The user-filter apply of `measureHeavy`, alone, for a worker with `userFiltersOneUpdate` on. */
async function measureUserFiltersOneUpdate(w, store, { quick }) {
  const lines = [];
  for (let i = 0; i < 100; i++) lines.push(`||ads-${i}.example.net^`);
  for (let i = 0; i < 80; i++) lines.push(`site-${i}.example##.promo-${i}`);
  for (let i = 0; i < 20; i++) lines.push(`site-${i}.example##+js(aopr, adsBlocked${i})`);
  const text = lines.join('\n');
  const applies = [];
  for (let i = 0; i < (quick ? 2 : 5); i++) {
    w.chrome.calls.clear();
    const t0 = process.hrtime.bigint();
    await w.hooks.setAndApplyUserFilters(`${text}\n! run ${i}`);
    await w.hooks.whenScriptletRegistrationSettled?.();
    applies.push({ us: Number(process.hrtime.bigint() - t0) / 1000, calls: tally(w.chrome.calls) });
  }
  store.timed('heavy.user-filters-200.userFiltersOneUpdate.time', summarize(applies.map((a) => a.us)), 'userFiltersOneUpdate on: setAndApplyUserFilters() with 200 lines (100 network, 80 cosmetic, 20 scriptlet)');
  store.exact('heavy.user-filters-200.userFiltersOneUpdate.chrome-calls', total(applies[applies.length - 1].calls), 'calls', `userFiltersOneUpdate on: Chrome API calls: ${JSON.stringify(applies[applies.length - 1].calls)}`);
}

/** A worker waking on a profile whose index is already built: what every wake pays. */
async function measureStart(root, first, store, { quick, flags, label }) {
  const samples = [];
  let last = null;
  for (let i = 0; i < (quick ? 3 : 8); i++) {
    const w = await wake(root, first, { flags });
    samples.push(w.boot);
    last = { calls: w.calls, sequence: w.sequence };
    w.hooks.cancelPendingStatsPersistForTest();
    w.teardown();
  }
  store.exact(`start.${label}.chrome-calls`, total(last.calls), 'calls', `Chrome API calls during a worker start: ${JSON.stringify(last.calls)}`);
  return last;
}

async function measureHeavy(root, w, store, { quick }) {
  const db = countDb(w.hooks.db);
  // index rebuild from the filter sources already in IndexedDB
  const rebuild = [];
  for (let i = 0; i < (quick ? 2 : 4); i++) {
    db.reset();
    w.chrome.calls.clear();
    const t0 = process.hrtime.bigint();
    await w.hooks.queueActiveIndexRebuild();
    await w.hooks.whenScriptletRegistrationSettled?.();
    rebuild.push({ us: Number(process.hrtime.bigint() - t0) / 1000, db: { ...db.counts }, calls: tally(w.chrome.calls) });
  }
  store.timed('heavy.index-rebuild.time', summarize(rebuild.map((r) => r.us)), 'queueActiveIndexRebuild() on the shipped sources, IndexedDB stub (no disk)');
  store.exact('heavy.index-rebuild.db-calls', total(rebuild[0].db), 'calls', `RulesDB calls in one rebuild: ${JSON.stringify(rebuild[0].db)}`);
  store.exact('heavy.index-rebuild.chrome-calls', total(rebuild[0].calls), 'calls', `Chrome API calls in one rebuild: ${JSON.stringify(rebuild[0].calls)}`);
  const { bytes } = await allocatedBytes(() => w.hooks.queueActiveIndexRebuild(), { interval: 8192 });
  store.alloc('heavy.index-rebuild.alloc', bytes, 'JS heap allocated by one rebuild');

  // user filters: 200 lines of the three kinds
  const lines = [];
  for (let i = 0; i < 100; i++) lines.push(`||ads-${i}.example.net^`);
  for (let i = 0; i < 80; i++) lines.push(`site-${i}.example##.promo-${i}`);
  for (let i = 0; i < 20; i++) lines.push(`site-${i}.example##+js(aopr, adsBlocked${i})`);
  const text = lines.join('\n');
  const applies = [];
  for (let i = 0; i < (quick ? 2 : 5); i++) {
    w.chrome.calls.clear();
    const t0 = process.hrtime.bigint();
    await w.hooks.setAndApplyUserFilters(`${text}\n! run ${i}`);
    await w.hooks.whenScriptletRegistrationSettled?.();
    applies.push({ us: Number(process.hrtime.bigint() - t0) / 1000, calls: tally(w.chrome.calls) });
  }
  store.timed('heavy.user-filters-200.time', summarize(applies.map((a) => a.us)), 'setAndApplyUserFilters() with 200 lines (100 network, 80 cosmetic, 20 scriptlet)');
  store.exact('heavy.user-filters-200.chrome-calls', total(applies[applies.length - 1].calls), 'calls', `Chrome API calls: ${JSON.stringify(applies[applies.length - 1].calls)}`);
}

async function measureTables(root, store) {
  const { compileScriptletTables } = await import(fromRoot(root, 'src/background/scriptlet-tables.js'));
  // The compile the worker makes: a first start on the shipped sources, and
  // then what is in its own stores.
  const w = await bootWorker(root);
  await settle(20);
  const input = await workerTableInput(w);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
  let out;
  store.timed('tables.compile.time', await timeIt(() => { out = compileScriptletTables(input); }, { rounds: 9, warmup: 2 }), 'compileScriptletTables() on what a worker started on the shipped sources holds in its stores');
  const code = out.shards.map((s) => s.code.length);
  store.exact('tables.count', out.shards.length, 'tables', 'list tables compiled from the worker\'s own index of the shipped sources');
  store.exact('tables.code.bytes', code.reduce((a, b) => a + b, 0), 'bytes', 'code registered through chrome.userScripts, all tables');
  store.exact('tables.code.largest.bytes', Math.max(...code), 'bytes', 'largest single table');
  store.exact('tables.match-patterns', out.shards.reduce((s, t) => s + t.matches.length, 0), 'patterns', 'match patterns registered, all tables');
  const { bytes } = await allocatedBytes(() => compileScriptletTables(input), { interval: 8192 });
  store.alloc('tables.compile.alloc', bytes, 'JS heap allocated by one compile');
}

// A first visit when the page-bundle store is slow. The store is for the next
// worker life, and a page should not feel it: how long until the commit's
// sheet is inserted, and how long the page's request takes, when the commit
// is the first to look the host up (no warm-up before it) and when the
// request is. The store's write takes SLOW_STORE_MS here; its transaction is
// created at once, as in a browser, and the insertCSS is answered 2 ms late.
const SLOW_STORE_MS = 120;
export async function measureSlowStore(root, store, { quick = false } = {}) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const w = await bootWorker(root);
  await settle(20);
  const db = w.hooks.db;
  const put = db.putPageBundle.bind(db);
  db.putPageBundle = async (...args) => {
    const written = put(...args);
    await sleep(SLOW_STORE_MS);
    return written;
  };
  let inserted = 0;
  const insertCSS = w.chrome.scripting.insertCSS.bind(w.chrome.scripting);
  w.chrome.scripting.insertCSS = async (injection) => {
    inserted = performance.now();
    const result = await insertCSS(injection);
    await sleep(2);
    return result;
  };
  const waitedSoFar = async () => (await w.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' })).earlyCss?.waited ?? 0;
  const rounds = quick ? 3 : 7;
  const toInsert = []; const during = []; const before = [];
  const waitedAtStart = await waitedSoFar();
  for (let i = 0; i < rounds; i++) {
    const visit = (order) => {
      const url = `https://slow-store-${order}-${i}.example.org/`;
      const documentId = `slow-store-${order}-${i}`;
      return {
        commit: () => w.hooks.handleCommitted({ tabId: 7, frameId: 0, url, documentId }),
        ask: async () => {
          const asked = performance.now();
          await w.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} }, frameSender(url, { documentId }));
          return (performance.now() - asked) * 1000;
        },
      };
    };
    // The commit is first, and the request comes 10 ms into it.
    const racing = visit('during-commit');
    const committed = performance.now();
    const committing = racing.commit();
    await sleep(10);
    during.push(await racing.ask());
    await committing;
    toInsert.push((inserted - committed) * 1000);
    await sleep(SLOW_STORE_MS + 30);
    // The request is first.
    const early = visit('before-commit');
    before.push(await early.ask());
    await early.commit();
    await sleep(SLOW_STORE_MS + 30);
  }
  const waited = (await waitedSoFar()) - waitedAtStart;
  store.timed('first-visit.slow-store.commit-to-insert-css.time', summarize(toInsert), `from a frame's commit to its insertCSS being issued, on a host seen for the first time, with a page-bundle write that takes ${SLOW_STORE_MS} ms`);
  store.timed('first-visit.slow-store.request-during-commit.reply.time', summarize(during), 'the page request that arrives 10 ms after that commit: from the request to its reply');
  store.timed('first-visit.slow-store.request-before-commit.reply.time', summarize(before), 'the page request that arrives before the commit and is itself the first lookup of the host: from the request to its reply');
  store.exact('first-visit.slow-store.request-during-commit.held', waited, 'replies', `of ${rounds} such requests, how many were held for the commit's insertion`);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
}

export async function measureWorkerMore(root, store, { quick = false } = {}) {
  const w = await bootWorker(root);
  store.timed('start.first-install.ready.time', summarize([w.boot.readyUs]), 'first start with nothing indexed: ingest of rules/filter-sources.json included (one sample)');
  await measureRequests(w, store, { quick });
  await measureHeavy(root, w, store, { quick });
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
  const sequences = {};
  sequences.unset = await measureStart(root, w, store, { quick, flags: null, label: 'flag-unset' });
  // the same profile, flag stored on: the first such start builds the tables
  const on = await bootWorker(root, { stub: w.chrome, idb: w.idb, flags: { docStartScriptlets: true }, sources: null });
  await settle(30);
  on.hooks.cancelPendingStatsPersistForTest();
  on.teardown();
  sequences.on = await measureStart(root, w, store, { quick, flags: { docStartScriptlets: true }, label: 'flag-on-tables' });
  await measureTables(root, store);
  await measureSlowStore(root, store, { quick });

  // The flags of plan item 19 on, on a profile of their own: the statistics
  // path, the user-filter apply and a start, under ids of their own. The ids
  // above are the flag-off numbers and are measured as they always were.
  const PACED = { quietStats: true, privacyApplyOnChange: true, userFiltersOneUpdate: true };
  const paced = await bootWorker(root, { flags: PACED });
  await measureRequestsPaced(paced, store, { quick });
  await measureUserFiltersOneUpdate(paced, store, { quick });
  paced.hooks.cancelPendingStatsPersistForTest();
  paced.teardown();
  sequences.paced = await measureStart(root, paced, store, { quick, flags: PACED, label: 'quiet-privacy-flags' });
  return { sequences };
}

if (import.meta.url === `file://${process.argv[1]}` && hasFlag('--slow-store')) {
  // Only the slow-store section: node worker-more.mjs --slow-store
  const store = metricStore();
  await measureSlowStore(repoRoot(), store, { quick: hasFlag('--quick') });
  for (const [id, m] of Object.entries(store.metrics)) console.log(id.padEnd(60), String(m.value).padStart(10), m.unit, m.kind === 'count' ? '' : `±${Math.round((m.spread ?? 0) * 100)}%`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = metricStore();
  const detail = await measureWorkerMore(repoRoot(), store, { quick: hasFlag('--quick') });
  if (hasFlag('--json')) emitJson(store.metrics, detail);
  else {
    for (const [id, m] of Object.entries(store.metrics)) console.log(id.padEnd(52), String(m.value).padStart(10), m.unit, m.kind === 'count' || m.kind === 'bytes' ? m.method.slice(0, 260) : `±${Math.round((m.spread || 0) * 100)}% min ${m.min ?? ''}`);
    console.log('start sequence (flag unset):', detail.sequences.unset.sequence.join(' '));
  }
  process.exit(0);
}
