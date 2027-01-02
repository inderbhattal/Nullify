// Per-frame page-side cost of each bundle, measured in node:vm.
//   cold  — a source V8 has not seen (unique suffix), compile + run
//   warm  — the same compiled script run again in a fresh global
// Chrome sits between the two: cold once per renderer process, warm after.
// usage: node bundles.mjs [--root repo] [--json]
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { makePageContext } from './page-env.mjs';
import { repoRoot, timeIt, metricStore, hasFlag, fromRoot, emitJson } from './lib.mjs';

export async function measureBundles(root, store, { rounds = 25 } = {}) {
  const dist = (name) => path.join(root, 'dist', name);
  const bootKey = '__n_' + '0'.repeat(32);
  const shardCode = await firstTable(root);
  const cases = [
    { id: 'content', file: 'content.js', every: 'every frame, every site', env: () => makePageContext() },
    { id: 'scriptlets-main', file: 'scriptlets-main.js', every: 'every http(s) frame with docStartScriptlets on', env: () => makePageContext({ chrome: false }) },
    { id: 'scriptlet-relay', file: 'scriptlet-relay.js', every: 'every http(s) frame with docStartScriptlets on', env: () => makePageContext() },
    { id: 'scriptlet-table', file: 'scriptlet-table.js', every: 'every frame on a table host (flag on, user scripts allowed)', env: () => makePageContext({ chrome: false, hostname: shardCode.host }), prelude: shardCode.code },
    { id: 'youtube-shield', file: 'youtube-shield.js', every: 'every YouTube frame', env: () => makePageContext({ chrome: false, hostname: 'www.youtube.com' }) },
    { id: 'scriptlets-world', file: 'scriptlets-world.js', every: 'every frame with scriptlet rules (today)', env: () => makePageContext({ chrome: false, bootKey }) },
    { id: 'popup', file: 'popup.js', every: 'popup open', env: () => makePageContext() },
    { id: 'options', file: 'options.js', every: 'options page open', env: () => makePageContext() },
    { id: 'service-worker', file: 'service-worker.js', every: 'worker start', env: null },
  ];
  for (const c of cases) {
    if (!existsSync(dist(c.file))) continue;
    const source = readFileSync(dist(c.file), 'utf8');
    store.exact(`bundle.${c.id}.bytes`, Buffer.byteLength(source), 'bytes', `size of dist/${c.file}; paid ${c.every}`);
    store.exact(`bundle.${c.id}.gzip`, zlib.gzipSync(source, { level: 9 }).length, 'bytes', `gzip -9 of dist/${c.file} (download size only)`);
    let n = 0;
    // compile only, cold
    store.timed(`bundle.${c.id}.compile-cold`, await timeIt(() => new vm.Script(`${source}\n//${++n}`, { filename: c.file }), { rounds }),
      `new vm.Script on a source V8 has not seen: dist/${c.file}`);
    if (!c.env) continue;
    const prelude = c.prelude ? new vm.Script(c.prelude) : null;
    const run = (script, env) => { if (prelude) prelude.runInContext(env.context); script.runInContext(env.context); };
    // make sure it loads at all before timing
    run(new vm.Script(source, { filename: c.file }), c.env());
    store.timed(`bundle.${c.id}.load-cold`, await timeIt((env) => run(new vm.Script(`${source}\n//${++n}`, { filename: c.file }), env), { rounds, setup: c.env }),
      `compile + run to the first await in a fresh global, source unseen: dist/${c.file}`);
    const compiled = new vm.Script(source, { filename: c.file });
    store.timed(`bundle.${c.id}.load-warm`, await timeIt((env) => run(compiled, env), { rounds: rounds * 2, setup: c.env, warmup: 5 }),
      `run of the already compiled script in a fresh global: dist/${c.file}`);
  }
}

/**
 * A large list table, as a registration's data source: the largest one the
 * built rules/scriptlet-rules.json compiles to. That file is not what a worker
 * holds (scripts/perf/worker-env.mjs, `workerTableInput`, is where the tables'
 * own figures come from); here it only has to be a table of the right size
 * for a page to read.
 */
async function firstTable(root) {
  const rulesFile = path.join(root, 'rules', 'scriptlet-rules.json');
  if (!existsSync(rulesFile)) return { code: '', host: 'example.com' };
  const { compileScriptletTables } = await import(fromRoot(root, 'src/background/scriptlet-tables.js'));
  const { shards } = compileScriptletTables({ listRules: JSON.parse(readFileSync(rulesFile, 'utf8')) });
  const big = shards.reduce((a, b) => (b.code.length > a.code.length ? b : a));
  const host = big.matches[0].replace('*://*.', '').replace('*://', '').replace('/*', '');
  return { code: big.code, host };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = metricStore();
  await measureBundles(repoRoot(), store);
  if (hasFlag('--json')) emitJson(store.metrics);
  else for (const [id, m] of Object.entries(store.metrics)) console.log(id.padEnd(40), String(m.value).padStart(10), m.unit, m.spread !== undefined ? `±${Math.round(m.spread * 100)}%` : '');
}
