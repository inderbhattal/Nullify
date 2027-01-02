// What the service worker does per navigation, per blocked request and per
// start, with the shipped index loaded: Chrome API calls, storage and
// IndexedDB reads, CPU, bytes allocated, and the size of everything it sends.
// usage: node worker.mjs [--root repo] [--json] [--quick]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { repoRoot, metricStore, hasFlag, summarize, emitJson } from './lib.mjs';
import { bootWorker, countDb, navigate, answerLikeAFreshPage } from './worker-env.mjs';

/** A host with both domain cosmetic rules and scriptlets, of middling size; and a heavy one. */
function pickHosts(sources) {
  const cosmetic = new Map();
  const scriptlets = new Map();
  for (const source of Object.values(sources)) {
    for (const [host, selectors] of Object.entries(source.cosmetic?.domainSpecific || {})) {
      cosmetic.set(host, (cosmetic.get(host) || 0) + selectors.length);
    }
    for (const rule of source.scriptlets || []) {
      for (const host of rule.domains || []) scriptlets.set(host, (scriptlets.get(host) || 0) + 1);
    }
  }
  const both = [...scriptlets.keys()]
    .filter((h) => cosmetic.has(h) && /^[a-z0-9.-]+$/.test(h) && !h.includes('youtube') && h.split('.').length === 2)
    .map((h) => ({ host: h, weight: scriptlets.get(h) + cosmetic.get(h), scriptlets: scriptlets.get(h), cosmetic: cosmetic.get(h) }))
    .sort((a, b) => a.weight - b.weight || a.host.localeCompare(b.host));
  return { typical: both[Math.floor(both.length / 2)], heavy: both[both.length - 1], candidates: both.length };
}

export async function measureWorker(root, store, { quick = false } = {}) {
  const sources = JSON.parse(readFileSync(path.join(root, 'rules', 'filter-sources.json'), 'utf8'));
  const picked = pickHosts(sources);
  const frames = {
    'typical-host': { url: `https://${picked.typical.host}/` },
    'heavy-host': { url: `https://${picked.heavy.host}/` },
    'no-rules-host': { url: 'https://no-rules.example.org/' },
    'third-party-frame': { url: 'https://frame.adserver-unlisted.example/slot', frameId: 5, topUrl: `https://${picked.typical.host}/` },
  };
  const modes = {
    'flag-unset': { flags: null, userScripts: 'available' },
    'flag-on': { flags: { docStartScriptlets: true }, userScripts: 'absent' },
    'flag-on-tables': { flags: { docStartScriptlets: true }, userScripts: 'available' },
  };
  const detail = { picked, modes: {} };
  for (const [mode, options] of Object.entries(modes)) {
    const w = await bootWorker(root, { ...options, sources });
    w.newDocument = answerLikeAFreshPage(w.chrome);
    const db = countDb(w.hooks.db);
    detail.modes[mode] = {};
    for (const [frame, spec] of Object.entries(frames)) {
      const first = await navigate(w, db, spec);
      const repeats = [];
      for (let i = 0; i < (quick ? 15 : 60); i++) repeats.push(await navigate(w, db, spec));
      const profiled = [];
      for (let i = 0; i < (quick ? 3 : 7); i++) profiled.push(await navigate(w, db, spec, { alloc: true }));
      const last = repeats[repeats.length - 1];
      const id = `nav.${mode}.${frame}`;
      store.exact(`${id}.first.chrome-calls`, first.callCount, 'calls', `Chrome API calls, first visit: ${JSON.stringify(first.calls)}`);
      store.exact(`${id}.first.db-calls`, first.dbCalls, 'calls', `RulesDB calls a first visit causes, the page-bundle write included, which is started and not waited for (the reply is out before it lands): ${JSON.stringify(first.db)}`);
      store.exact(`${id}.repeat.chrome-calls`, last.callCount, 'calls', `Chrome API calls, repeat visit: ${JSON.stringify(last.calls)}`);
      store.exact(`${id}.repeat.storage-gets`, last.storageGets, 'calls', 'chrome.storage.local.get calls per frame, repeat visit');
      store.exact(`${id}.repeat.db-calls`, last.dbCalls, 'calls', `RulesDB calls, repeat visit: ${JSON.stringify(last.db)}`);
      store.exact(`${id}.insert-css.bytes`, last.insertCssBytes, 'bytes', 'text handed to scripting.insertCSS for this frame');
      store.exact(`${id}.reply.bytes`, last.replyBytes, 'bytes', `GET_INIT_DATA reply as JSON when the commit was dealt with first; by field: ${JSON.stringify(last.fields)}`);
      // The same request in the other two orders a browser produces, each on a new document.
      const racing = await navigate(w, db, spec, { order: 'during-commit' });
      const early = await navigate(w, db, spec, { order: 'before-commit' });
      store.exact(`${id}.reply-during-commit.bytes`, racing.replyBytes, 'bytes', `the reply to a request that arrives while the commit's insertCSS is out (1 ms after the commit, answered 2 ms late): earlyCssApplied=${racing.earlyCssApplied}`);
      store.exact(`${id}.reply-before-commit.bytes`, early.replyBytes, 'bytes', `the reply to a request that arrives before the commit: earlyCssApplied=${early.earlyCssApplied}, and the sheet travels`);
      store.timed(`${id}.repeat.time`, summarize(repeats.map((r) => r.wallUs)), 'wall time on one thread from onBeforeNavigate to the GET_INIT_DATA reply, test stubs included, Chrome excluded');
      store.alloc(`${id}.repeat.alloc`, summarize(profiled.map((r) => r.allocated)).median, 'JS heap allocated over the same span');
      store.timed(`${id}.first.time`, summarize([first.wallUs]), 'the same, first visit to the host (one sample)');
      detail.modes[mode][frame] = { first: strip(first), repeat: strip(last) };
    }
    w.hooks.cancelPendingStatsPersistForTest();
    w.teardown();
  }
  return detail;
}
const strip = (r) => { const { reply, ...rest } = r; return rest; }; // eslint-disable-line no-unused-vars

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = metricStore();
  const detail = await measureWorker(repoRoot(), store, { quick: hasFlag('--quick') });
  if (hasFlag('--json')) emitJson(store.metrics, detail);
  else {
    console.log('hosts', JSON.stringify(detail.picked));
    for (const [id, m] of Object.entries(store.metrics)) console.log(id.padEnd(58), String(m.value).padStart(9), m.unit, m.kind === 'count' || m.kind === 'bytes' ? m.method.slice(m.method.indexOf(':') + 1).slice(0, 230) : `±${Math.round((m.spread || 0) * 100)}%`);
  }
  process.exit(0);
}
