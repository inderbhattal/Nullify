// What a worker start pays before it can answer its first GET_INIT_DATA, on a
// profile that is already indexed — the state of every wake after the first.
// The repository's loader hands the worker an already-parsed object for
// rules/filter-sources.json; here the fetch returns the file's text parsed on
// demand, as Chrome's Response.json() would have to.
// usage: node start-cost.mjs [--root repo] [--json] [--quick]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { repoRoot, metricStore, hasFlag, summarize, timeIt, allocatedBytes, utf8, emitJson } from './lib.mjs';
import { bootWorker, total, settle, wake, shippedSourcesVersion } from './worker-env.mjs';

export async function measureStartCost(root, store, { quick = false } = {}) {
  const file = path.join(root, 'rules', 'filter-sources.json');
  const text = readFileSync(file, 'utf8');
  store.exact('start.packaged-sources.bytes', utf8(text), 'bytes', 'rules/filter-sources.json: fetched, parsed and hashed on a worker start only when no version record is packaged with it');

  // the pieces of computeBundledRuleDataVersion() when it has to hash the sources, on their own
  let parsed;
  store.timed('start.version.parse.time', await timeIt(() => { parsed = JSON.parse(text); }, { rounds: 9, warmup: 1 }), 'JSON.parse of rules/filter-sources.json');
  let serialised;
  store.timed('start.version.stringify.time', await timeIt(() => { serialised = JSON.stringify({ schema: 5, packaged: parsed }); }, { rounds: 9, warmup: 1 }), 'JSON.stringify of the parsed sources, as computeBundledRuleDataVersion() does');
  const fnv = (input) => { let hash = 2166136261; for (let i = 0; i < input.length; i++) { hash ^= input.charCodeAt(i); hash = Math.imul(hash, 16777619); } return hash >>> 0; };
  store.timed('start.version.hash.time', await timeIt(() => fnv(serialised), { rounds: 9, warmup: 1 }), 'the worker\'s FNV loop over that string');
  const { bytes } = await allocatedBytes(() => { const p = JSON.parse(text); return fnv(JSON.stringify({ schema: 5, packaged: p })); }, { interval: 16384 });
  store.alloc('start.version.alloc', bytes, 'JS heap allocated by parse + stringify + hash');

  // WASM: compile + instantiate of the packaged core
  const wasmBytes = readFileSync(path.join(root, 'src/shared/wasm/nullify_core_bg.wasm'));
  store.exact('start.wasm.bytes', wasmBytes.length, 'bytes', 'nullify_core_bg.wasm, fetched and compiled on every worker start');
  store.timed('start.wasm.compile.time', await timeIt(() => globalThis.WebAssembly.compile(wasmBytes), { rounds: 9, warmup: 1 }), 'WebAssembly.compile of the core (Node; Chrome may cache compiled code)');

  // a whole warm start, with the sources parsed from text
  // The version record the build wrote is served as it is; a tree built before
  // that file existed serves none, and the worker hashes the sources itself.
  const sourcesVersion = shippedSourcesVersion(root);
  store.exact('start.packaged-sources.version-file', sourcesVersion ? 1 : 0, 'files', 'rules/filter-sources.version.json present: the worker reads it instead of hashing the sources');
  const first = await bootWorker(root, { sourcesText: text, sourcesVersion });
  await settle(30);
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();
  // what storage holds, by key: every wake reads most of it back
  const all = await first.chrome.storage.local.get(null);
  const sizes = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, utf8(JSON.stringify(v))]).sort((a, b) => b[1] - a[1]));
  store.exact('start.storage.total.bytes', Object.values(sizes).reduce((a, b) => a + b, 0), 'bytes', `chrome.storage.local as JSON, by key: ${JSON.stringify(Object.fromEntries(Object.entries(sizes).slice(0, 8)))}`);
  const samples = [];
  let last = null;
  for (let i = 0; i < (quick ? 4 : 10); i++) {
    const w = await wake(root, first, { sourcesText: text, sourcesVersion });
    await settle(10);
    samples.push(w.boot);
    last = { all: w.calls, readKeys: w.readKeys, writes: w.writes, sourceFetches: w.sourceFetches };
    w.hooks.cancelPendingStatsPersistForTest();
    w.teardown();
  }
  store.exact('start.warm.packaged-sources-fetches', last.sourceFetches, 'fetches', 'fetches of rules/filter-sources.json during a start on an indexed profile');
  // The same start when the version record cannot be read: the worker takes
  // the digest from the sources' bytes, which gives the same version.
  const unrecorded = [];
  let unrecordedFetches = 0;
  for (let i = 0; i < (quick ? 4 : 10); i++) {
    const w = await wake(root, first, { sourcesText: text, sourcesVersion: null });
    await settle(10);
    unrecorded.push(w.boot);
    unrecordedFetches = w.sourceFetches;
    w.hooks.cancelPendingStatsPersistForTest();
    w.teardown();
  }
  store.exact('start.warm.no-record.packaged-sources-fetches', unrecordedFetches, 'fetches', 'fetches of rules/filter-sources.json during a start on an indexed profile when the version record cannot be read');
  store.timed('start.warm.no-record.critical.time', summarize(unrecorded.map((s) => s.criticalUs)), 'a worker start on an indexed profile when the version record cannot be read: the sources are fetched as bytes and hashed (SHA-256), not parsed');
  store.timed('start.warm.critical.time', summarize(samples.map((s) => s.criticalUs)), 'a worker start on an indexed profile until GET_INIT_DATA can be answered: the worker\'s own work, test stubs for Chrome, WASM already compiled in this process');
  store.timed('start.warm.ready.time', summarize(samples.map((s) => s.readyUs)), 'the same, until background set-up is done');
  store.exact('start.warm.chrome-calls', total(last.all), 'calls', `Chrome API calls in a whole start: ${JSON.stringify(last.all)}`);
  const repeats = {};
  for (const key of last.readKeys) repeats[key] = (repeats[key] || 0) + 1;
  store.exact('start.warm.storage-gets', last.readKeys.length, 'calls', `storage reads in a start, in order: ${last.readKeys.join(' | ')}`);
  store.exact('start.warm.storage-keys-read-twice', Object.values(repeats).filter((n) => n > 1).length, 'keys', `read more than once: ${JSON.stringify(Object.fromEntries(Object.entries(repeats).filter(([, n]) => n > 1)))}`);
  store.exact('start.warm.storage-sets', last.writes.length, 'calls', `storage writes in a start on an unchanged profile: ${last.writes.join(' | ') || 'none'}`);
  return { sizes, last };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = metricStore();
  const detail = await measureStartCost(repoRoot(), store, { quick: hasFlag('--quick') });
  if (hasFlag('--json')) emitJson(store.metrics, detail);
  else for (const [id, m] of Object.entries(store.metrics)) console.log(id.padEnd(40), String(m.value).padStart(10), m.unit, m.kind === 'count' || m.kind === 'bytes' ? m.method.slice(0, 420) : `±${Math.round((m.spread || 0) * 100)}% min ${m.min ?? ''}`);
  process.exit(0);
}
