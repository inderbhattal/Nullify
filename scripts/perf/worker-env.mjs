// Boots the real service worker source against the repository's own test
// stubs (tests/sw-harness), with the shipped filter sources ingested and the
// real WASM core, and counts what it does. Chrome's own cost for each API call
// is not in any number taken here: calls are counted, not timed.
//
// tests/perf-budget.test.mjs uses these same helpers, so a budget and the
// number the harness reports for it are measured the same way.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { allocatedBytes, fromRoot, utf8 } from './lib.mjs';

/** What the rules build wrote beside the packaged sources, or null when it wrote nothing. */
export function shippedSourcesVersion(root) {
  const file = path.join(root, 'rules', 'filter-sources.version.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {string} root the repository
 * @param {object} [options]
 * @param {object|null} [options.sources] the packaged filter sources the worker
 *   is served; left out, the built rules/filter-sources.json. `null` serves none.
 * @param {string|null} [options.sourcesText] the same file as text, parsed
 *   when the worker fetches it, as Chrome would have to.
 * @param {*} [options.sourcesVersion] what is served as
 *   rules/filter-sources.version.json: left out, the built file when the built
 *   sources are served and `'auto'` (a digest of `sources`) otherwise; `null`
 *   serves none, which is a package built before that file existed.
 */
export async function bootWorker(root, {
  flags = null, userScripts = 'available', stub = null, idb = null, seed = {}, wasm = 'real',
  sources = undefined, sourcesText = null, sourcesVersion = undefined,
} = {}) {
  const { loadServiceWorker } = await import(fromRoot(root, 'tests/sw-harness/sw-loader.mjs'));
  const { makeChromeStub } = await import(fromRoot(root, 'tests/sw-harness/chrome-stub.mjs'));
  const packagedSources = sources === undefined && sourcesText === null
    ? JSON.parse(readFileSync(path.join(root, 'rules', 'filter-sources.json'), 'utf8'))
    : (sources ?? null);
  let packagedSourcesVersion = sourcesVersion;
  if (packagedSourcesVersion === undefined) {
    if (sources === undefined && sourcesText === null) packagedSourcesVersion = shippedSourcesVersion(root);
    else packagedSourcesVersion = sources || sourcesText !== null ? 'auto' : null;
  }
  const chromeStub = stub ?? makeChromeStub({ userScripts });
  const fullSeed = { ...seed };
  if (flags) fullSeed.featureFlags = flags;
  const t0 = process.hrtime.bigint();
  const cpu0 = process.cpuUsage();
  const loaded = await loadServiceWorker({
    stub: chromeStub, idb, seed: fullSeed, awaitReady: false,
    packagedSources, packagedSourcesText: sourcesText, packagedSourcesVersion, wasm,
  });
  const importedUs = Number(process.hrtime.bigint() - t0) / 1000;
  await loaded.hooks.whenCriticalReady();
  const criticalUs = Number(process.hrtime.bigint() - t0) / 1000;
  await loaded.hooks.whenBackgroundSetupDone();
  await loaded.hooks.whenScriptletRegistrationSettled?.();
  const readyUs = Number(process.hrtime.bigint() - t0) / 1000;
  const cpu = process.cpuUsage(cpu0);
  return {
    ...loaded,
    // What this worker was served, so that a later wake on its profile can be served the same.
    served: { sources, sourcesText, sourcesVersion },
    boot: { importedUs, criticalUs, readyUs, cpuUs: cpu.user + cpu.system },
  };
}

/** Let timers and the microtasks behind them run `n` times. */
/**
 * What a worker compiles its scriptlet tables from, read from its own stores
 * as `loadScriptletTables` reads them, with its own trust gate: the rules of
 * its index, and the keys of its cosmetic store as hosts the lists name. Not
 * the built rules/scriptlet-rules.json and rules/cosmetic-rules.json: what a
 * worker makes of the shipped sources differs from those files by a handful
 * of rules and by some hundreds of cosmetic keys either way, and the figures
 * quoted for the tables are the worker's.
 *
 * @param {{hooks: object}} w a worker from `bootWorker`, its index built
 */
export async function workerTableInput(w) {
  return {
    listRules: await w.hooks.db.getAllScriptletRules(),
    knownHosts: await w.hooks.db.getAllCosmeticHostnames(),
    mayRun: w.hooks.mayRunScriptlet,
  };
}

export async function settle(n = 8) {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Count RulesDB method calls: each is one IndexedDB transaction or more.
 * `open` is not counted. It hands out the connection the others use, and
 * after the first call it is no work at all.
 */
export function countDb(db) {
  const counts = {};
  const proto = Object.getPrototypeOf(db);
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor' || name === 'open' || typeof proto[name] !== 'function' || name.startsWith('_')) continue;
    const original = db[name].bind(db);
    db[name] = (...args) => { counts[name] = (counts[name] || 0) + 1; return original(...args); };
  }
  return { counts, reset() { for (const k of Object.keys(counts)) delete counts[k]; } };
}

export function tally(calls) {
  const by = {};
  const list = Array.isArray(calls) ? calls : calls.entries;
  for (const call of list) by[call.api] = (by[call.api] || 0) + 1;
  return by;
}
export const total = (by) => Object.values(by).reduce((a, b) => a + b, 0);

/** Content-script sender, as chrome.runtime.onMessage would present it. */
export const frameSender = (url, { tabId = 7, frameId = 0, topUrl = url, documentId = undefined } = {}) =>
  ({ url, frameId, ...(documentId ? { documentId } : {}), tab: { id: tabId, url: topUrl } });

let documents = 0;

/**
 * The stub's executeScript is inert, which stops the worker's five-call
 * scriptlet injection after its second call. Answer each call the way a
 * document that has not been injected yet does — registry absent, boot key
 * seeded, bundle loaded, registry present, scriptlets run — keeping the
 * stub's call log. Returns a function that starts a new document.
 */
export function answerLikeAFreshPage(chrome) {
  const original = chrome.scripting.executeScript.bind(chrome.scripting);
  let loaded = false;
  chrome.scripting.executeScript = async (injection) => {
    await original(injection);
    const name = injection.func?.name;
    if (Array.isArray(injection.files)) { loaded = true; return [{ result: undefined, frameId: 0 }]; }
    if (name === 'verifyScriptletRegistry') return [{ result: loaded, frameId: 0 }];
    if (name === 'seedBootKey') return [{ result: true, frameId: 0 }];
    return [{ result: null, frameId: 0 }];
  };
  return () => { loaded = false; };
}

/**
 * Answer scripting.insertCSS `ms` later than it is asked, as a browser does
 * (the stub answers in the same turn). Returns a function that puts the
 * stub's own back.
 */
export function answerInsertCssLate(chrome, ms = 2) {
  const own = chrome.scripting.insertCSS;
  chrome.scripting.insertCSS = async (injection) => {
    const result = await own.call(chrome.scripting, injection);
    await new Promise((resolve) => setTimeout(resolve, ms));
    return result;
  };
  return () => { chrome.scripting.insertCSS = own; };
}

/**
 * The three messages of one frame, in one of the orders a browser produces
 * them. The commit and the content script's request both wake the worker, and
 * which is handled first is not fixed:
 *   'after-commit'   the commit has been dealt with when the request arrives:
 *                    the early sheet is in, the reply says so;
 *   'during-commit'  the request arrives 1 ms after the commit, while its
 *                    insertCSS (answered 2 ms late) is still out;
 *   'before-commit'  the request arrives first.
 * Resolves with the GET_INIT_DATA reply.
 */
export async function request(w, { url, tabId = 7, frameId = 0, topUrl = url }, order = 'after-commit') {
  const hostname = new URL(url).hostname;
  // Every request is a new document, with the id Chrome puts on its commit and on its messages.
  const documentId = `harness-document-${++documents}`;
  // A request that beats its commit is measured at a URL the frame has not
  // shown: a worker that keeps its record by frame and URL would answer a
  // reload from the document before it.
  if (order === 'before-commit') url = `${url}${url.includes('?') ? '&' : '?'}first-request=${documents}`;
  const ask = () => w.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname } }, frameSender(url, { tabId, frameId, topUrl, documentId }));
  await w.hooks.handleBeforeNavigate({ tabId, frameId, url });
  if (order === 'before-commit') {
    const reply = await ask();
    await w.hooks.handleCommitted({ tabId, frameId, url, documentId });
    return reply;
  }
  if (order === 'during-commit') {
    const restore = answerInsertCssLate(w.chrome, 2);
    try {
      const commit = w.hooks.handleCommitted({ tabId, frameId, url, documentId });
      const asked = new Promise((resolve) => setTimeout(resolve, 1)).then(ask);
      const [reply] = await Promise.all([asked, commit]);
      return reply;
    } finally {
      restore();
    }
  }
  await w.hooks.handleCommitted({ tabId, frameId, url, documentId });
  return ask();
}

/**
 * One frame's life in the worker: before-navigate, committed, the content
 * script's request, in `order` (see `request`). `w` is a booted worker with
 * `newDocument` set to what `answerLikeAFreshPage` returned, `db` what
 * `countDb` returned. Times are only meaningful for 'after-commit': the other
 * orders wait on timers of their own.
 */
export async function navigate(w, db, { url, tabId = 7, frameId = 0, topUrl = url }, { alloc = false, order = 'after-commit' } = {}) {
  w.newDocument?.();
  w.chrome.calls.clear();
  db.reset();
  const cpu0 = process.cpuUsage();
  const t0 = process.hrtime.bigint();
  const work = () => request(w, { url, tabId, frameId, topUrl }, order);
  // The allocation profiler costs far more than the work it watches, so a run
  // is either timed or profiled, never both.
  const { value: reply, bytes: allocated } = alloc ? await allocatedBytes(work) : { value: await work(), bytes: null };
  const wallUs = Number(process.hrtime.bigint() - t0) / 1000;
  const cpu = process.cpuUsage(cpu0);
  const calls = tally(w.chrome.calls.entries.filter((c) => !(c.api === 'runtime.sendMessage' && c.message?.type === 'GET_INIT_DATA')));
  const css = w.chrome.calls.entries.filter((c) => c.api === 'scripting.insertCSS').reduce((s, c) => s + utf8(c.css), 0);
  const fields = {};
  for (const [key, value] of Object.entries(reply || {})) fields[key] = utf8(JSON.stringify(value) ?? '');
  // The worker starts the write of a first visit's bundle and does not wait
  // for it. The counts below include it, so it is waited for here, by name.
  await w.hooks.whenPageBundleWritesSettled?.();
  await settle();
  return {
    calls, callCount: total(calls), storageGets: calls['storage.get'] || 0, executeScript: calls['scripting.executeScript'] || 0,
    db: { ...db.counts }, dbCalls: total(db.counts), cpuUs: cpu.user + cpu.system, wallUs, allocated,
    insertCssBytes: css, replyBytes: utf8(JSON.stringify(reply ?? null)), fields, reply,
    earlyCssApplied: reply?.earlyCssApplied, cssBytes: utf8(reply?.cssText ?? ''),
  };
}

/** Calls by API, with the storage area in the name: `storage.session.set` is not a write to disk. */
export function tallyByArea(calls) {
  const by = {};
  for (const call of Array.isArray(calls) ? calls : calls.entries) {
    const api = call.area ? call.api.replace('storage.', `storage.${call.area}.`) : call.api;
    by[api] = (by[api] || 0) + 1;
  }
  return by;
}

/**
 * A burst of `count` matched network rules on one tab, as
 * `declarativeNetRequest.onRuleMatchedDebug` reports them on an unpacked
 * install, and the Chrome calls the worker made for them. `allowed` matches an
 * exception rule instead of a blocking one.
 *
 * The worker's first request is fired before the count starts: what a worker
 * life pays once (the badge colour, and with `quietStats` the read of who is
 * reading the logger) is not what a burst costs. With `quietStats` the worker
 * paces its calls; the pause is shortened here, which changes when the calls
 * are made and not how many there are.
 *
 * @returns {{calls: Record<string, number>, callCount: number, syncUs: number, sessionBytes: number}}
 *   `syncUs` is the listener's own time for the whole burst; `sessionBytes`
 *   the size of the last statistics snapshot written to storage.session.
 */
export async function matchedRequests(w, { count = 100, tabId = 100, allowed = false, pauseMs = 10 } = {}) {
  const fire = (i) => w.chrome.declarativeNetRequest.onRuleMatchedDebug._fire({
    request: { tabId, url: `https://ads.example-cdn.net/pixel/${i}.gif?u=1`, method: 'GET', type: 'image' },
    rule: { ruleId: allowed ? 1_000_001 : 1000 + (i % 50), rulesetId: 'easylist' },
  });
  const paced = 'STATS_QUIET_INTERVAL_MS' in w.hooks.CONFIG;
  const pause = async () => {
    await settle(20);
    if (paced) await new Promise((resolve) => setTimeout(resolve, pauseMs * 4));
  };
  if (paced) w.hooks.CONFIG.STATS_QUIET_INTERVAL_MS = pauseMs;
  // Pauses the start began at the shipped length end here, with the timers of
  // the disk write: neither is part of a burst.
  w.hooks.cancelPendingStatsPersistForTest();
  fire(0);
  await pause();
  w.chrome.calls.clear();
  const t0 = process.hrtime.bigint();
  for (let i = 1; i <= count; i++) fire(i);
  const syncUs = Number(process.hrtime.bigint() - t0) / 1000;
  await pause();
  const calls = tallyByArea(w.chrome.calls);
  const snapshots = w.chrome.calls.entries.filter((c) => c.api === 'storage.set' && 'nullify:inFlightStats' in (c.entries || {}));
  w.hooks.cancelPendingStatsPersistForTest();
  return {
    calls, callCount: total(calls), syncUs,
    sessionBytes: snapshots.length ? utf8(JSON.stringify(snapshots[snapshots.length - 1].entries)) : 0,
  };
}

/**
 * A worker waking on the profile `first` left behind (its chrome stub and its
 * IndexedDB), with nothing of the loader's own in the count: what every wake
 * pays. The caller retires `first` before this and the returned worker after.
 *
 * @returns the booted worker, with `calls` (by API), `sequence`, `readKeys`,
 *   `writes` and `sourceFetches`: how often it fetched the packaged sources.
 */
export async function wake(root, first, { flags = null, sources, sourcesText, sourcesVersion } = {}) {
  // Served what the profile's first worker was served, unless the caller says
  // otherwise. A wake that is served neither sources nor their record takes
  // the package for another one: it rebuilds the index and restamps it, which
  // is not what a wake costs.
  const served = first.served || {};
  const given = (value, fallback) => (value !== undefined ? value : fallback);
  first.chrome.calls.clear();
  const w = await bootWorker(root, {
    stub: first.chrome,
    idb: first.idb,
    flags,
    sources: given(sources, served.sources),
    sourcesText: given(sourcesText, served.sourcesText ?? null),
    sourcesVersion: given(sourcesVersion, served.sourcesVersion),
  });
  await settle(20);
  // The loader seeds storage before the worker exists: not the worker's call.
  const own = first.chrome.calls.entries.filter((c, k) => !(k === 0 && c.api === 'storage.set'));
  return {
    ...w,
    calls: tally(own),
    // The same with the storage area in the name: a read of storage.session is not a read from disk.
    callsByArea: tallyByArea(own),
    sequence: own.map((c) => c.api),
    readKeys: own.filter((c) => c.api === 'storage.get').map((c) => (Array.isArray(c.keys) ? c.keys.join('+') : String(c.keys))),
    writes: own.filter((c) => c.api === 'storage.set').map((c) => Object.keys(c.entries || {}).join('+')),
    sourceFetches: (w.fetches || []).filter((url) => url.endsWith('filter-sources.json')).length,
  };
}
