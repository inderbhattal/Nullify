// Reply sizes across real hosts, what of a reply the content script reads,
// and whether the worker's memory grows with the number of hosts visited.
// usage: node --expose-gc worker-sizes.mjs [--root repo] [--json] [--quick]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { repoRoot, metricStore, hasFlag, summarize, utf8, timeIt, fromRoot, emitJson } from './lib.mjs';
import { bootWorker, request } from './worker-env.mjs';

// The content script reads these (src/content/content-main.js, rule-transport.js).
const READ_BY_CONTENT = new Set(['isAllowed', 'cssText', 'earlyCssApplied', 'cosmeticRulesBinary', 'cosmeticRules', 'genericProceduralRules', 'scriptlets', 'error']);

export async function measureSizes(root, store, { quick = false } = {}) {
  const sources = JSON.parse(readFileSync(path.join(root, 'rules', 'filter-sources.json'), 'utf8'));
  const weight = new Map();
  for (const source of Object.values(sources)) {
    for (const [host, selectors] of Object.entries(source.cosmetic?.domainSpecific || {})) {
      if (/^[a-z0-9.-]+$/.test(host) && host.includes('.')) weight.set(host, (weight.get(host) || 0) + selectors.length);
    }
  }
  const ranked = [...weight.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const heavy = ranked.slice(0, quick ? 40 : 200).map(([h]) => h);
  const spread = ranked.filter((_, i) => i % Math.ceil(ranked.length / (quick ? 60 : 300)) === 0).map(([h]) => h);
  store.exact('index.hosts-with-cosmetic-rules', ranked.length, 'hosts', 'hosts with domain-specific cosmetic rules in the shipped sources');

  const w = await bootWorker(root, { sources });
  const gc = () => { if (globalThis.gc) { globalThis.gc(); globalThis.gc(); } };
  gc();
  const heapAtBoot = process.memoryUsage().heapUsed;
  const visit = async (host, frameId = 0, order = 'after-commit') => {
    const reply = await request(w, { url: `https://${host}/`, frameId }, order);
    w.chrome.calls.clear();
    return reply;
  };
  const bytesOf = (reply) => Object.values(reply || {}).reduce((sum, value) => sum + utf8(JSON.stringify(value) ?? ''), 0);
  const sizesOf = async (hosts) => {
    const totals = []; const unread = []; const dupes = []; const css = []; const cssWhenApplied = [];
    const racing = []; const early = [];
    for (const host of hosts) {
      const reply = await visit(host);
      let total = 0; let notRead = 0;
      for (const [key, value] of Object.entries(reply || {})) {
        const bytes = utf8(JSON.stringify(value) ?? '');
        total += bytes;
        if (!READ_BY_CONTENT.has(key)) notRead += bytes;
      }
      totals.push(total); unread.push(notRead);
      dupes.push(reply?.cosmeticRulesBinary ? utf8(JSON.stringify(reply.cosmeticRules ?? null)) : 0);
      css.push(utf8(reply?.cssText ?? ''));
      cssWhenApplied.push(reply?.earlyCssApplied === true ? utf8(reply?.cssText ?? '') : 0);
      racing.push(bytesOf(await visit(host, 0, 'during-commit')));
      early.push(bytesOf(await visit(host, 0, 'before-commit')));
    }
    return { totals, unread, dupes, css, cssWhenApplied, racing, early };
  };
  for (const [label, hosts] of [['heaviest', heavy], ['spread', spread]]) {
    const s = await sizesOf(hosts);
    const q = (list) => { const x = summarize(list); return { median: Math.round(x.median), p90: Math.round(x.p90), max: Math.max(...list) }; };
    store.exact(`reply.${label}.bytes.median`, q(s.totals).median, 'bytes', `GET_INIT_DATA reply over ${hosts.length} hosts, the commit dealt with first: ${JSON.stringify(q(s.totals))}`);
    store.exact(`reply.${label}.during-commit.bytes.median`, q(s.racing).median, 'bytes', `the same when the request arrives while the commit's insertCSS is out: ${JSON.stringify(q(s.racing))}`);
    store.exact(`reply.${label}.before-commit.bytes.median`, q(s.early).median, 'bytes', `the same when the request arrives before the commit, and the sheet travels: ${JSON.stringify(q(s.early))}`);
    store.exact(`reply.${label}.css-already-applied.bytes.median`, q(s.cssWhenApplied).median, 'bytes', `cssText sent although the reply says the early sheet applied: ${JSON.stringify(q(s.cssWhenApplied))}`);
    store.exact(`reply.${label}.rules-sent-twice.bytes.median`, q(s.dupes).median, 'bytes', `cosmeticRules as JSON beside the same rules as cosmeticRulesBinary, kept on purpose as the fallback for a binary the page cannot decode: ${JSON.stringify(q(s.dupes))}`);
    store.exact(`reply.${label}.fields-nobody-reads.bytes.median`, q(s.unread).median, 'bytes', `fields no content-side code reads (settings, sanitizedUrl and networkStatsAvailable were such fields): ${JSON.stringify(q(s.unread))}`);
  }

  // memory: after boot, and as distinct hosts accumulate
  gc();
  const heapAfterSizes = process.memoryUsage().heapUsed;
  const marks = [];
  const step = quick ? 300 : 1500;
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < step; i++) await visit(`host${round}-${i}.growth-test${i % 50}.example`, i % 4 === 0 ? 0 : 3);
    gc();
    marks.push(process.memoryUsage().heapUsed);
  }
  store.heap('memory.worker.heap-after-boot.bytes', heapAtBoot, 'JS heap in use after a worker boot with the shipped index (Node, whole process: stubs and the parsed sources included)');
  store.heap('memory.worker.heap-growth-per-1000-hosts.bytes', Math.round((marks[2] - marks[0]) / (2 * step) * 1000), `heap after ${step}, ${2 * step}, ${3 * step} distinct hosts: ${marks.map((m) => Math.round(m / 1024)).join(' / ')} KB (before: ${Math.round(heapAfterSizes / 1024)} KB); the IndexedDB stub's own rows are in this figure`);

  // two small suspects, measured rather than assumed
  const { isPublicSuffix } = await import(fromRoot(root, 'src/shared/psl.js'));
  const t0 = process.hrtime.bigint(); isPublicSuffix('example.co.uk'); const firstUs = Number(process.hrtime.bigint() - t0) / 1000;
  store.timed('micro.psl.first-lookup', summarize([firstUs]), 'first isPublicSuffix() call in a process: builds the 6,950-entry Set (one sample)');
  store.timed('micro.psl.lookup', await timeIt(() => isPublicSuffix('example.co.uk'), { rounds: 15, iterations: 2000 }), 'isPublicSuffix() once the Set exists');
  const targets = [{ hostname: 'www.youtube.com' }, { hostname: 'm.youtube.com' }, { hostname: 'music.youtube.com' }, { hostname: 'www.youtube-nocookie.com' }];
  store.timed('micro.shield-hostname-set', await timeIt(() => new Set(targets.map((t) => t.hostname)).has('example.com'), { rounds: 15, iterations: 5000 }), 'the Set of shield hostnames frameScriptlets() builds on every GET_INIT_DATA');
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = metricStore();
  await measureSizes(repoRoot(), store, { quick: hasFlag('--quick') });
  if (hasFlag('--json')) emitJson(store.metrics);
  else for (const [id, m] of Object.entries(store.metrics)) console.log(id.padEnd(56), String(m.value).padStart(10), m.unit.slice(0, 12), m.kind === 'time-us' ? `±${Math.round((m.spread || 0) * 100)}%` : m.method.slice(0, 250));
  process.exit(0);
}
