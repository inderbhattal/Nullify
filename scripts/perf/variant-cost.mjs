// Load cost of the stubbed-out content-script variants next to the real one.
// usage: node variant-cost.mjs [--root repo] [--variants dir]
import { readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { makePageContext } from './page-env.mjs';
import { repoRoot, timeIt, metricStore, argValue, hasFlag, emitJson } from './lib.mjs';

export async function measureVariantCost(root, store, variantsDir, { rounds = 30 } = {}) {
  const files = {
    'content.plain': path.join(root, 'dist/content.js'),
    'content.no-picker': path.join(variantsDir, 'content.no-picker/content.js'),
    'content.no-psl': path.join(variantsDir, 'content.no-psl/content.js'),
    'content.no-picker-no-psl': path.join(variantsDir, 'content.no-picker-no-psl/content.js'),
  };
  let n = 0;
  for (const [id, file] of Object.entries(files)) {
    if (!existsSync(file)) continue;
    const source = readFileSync(file, 'utf8');
    const env = () => makePageContext();
    new vm.Script(source).runInContext(env().context);
    store.timed(`variant.${id}.load-cold`, await timeIt((e) => new vm.Script(`${source}\n//v${++n}`).runInContext(e.context), { rounds, setup: env }),
      `compile + run to the first await, source unseen (${source.length} bytes)`);
    const compiled = new vm.Script(source);
    store.timed(`variant.${id}.load-warm`, await timeIt((e) => compiled.runInContext(e.context), { rounds: rounds * 2, setup: env, warmup: 5 }),
      'run of the compiled script in a fresh global');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = metricStore();
  await measureVariantCost(repoRoot(), store, path.resolve(argValue('--variants', path.join(os.tmpdir(), 'nullify-perf', 'measuring-builds'))));
  if (hasFlag('--json')) emitJson(store.metrics);
  else for (const [id, m] of Object.entries(store.metrics)) console.log(id.padEnd(44), String(m.value).padStart(9), `min ${m.min}`, `±${Math.round(m.spread * 100)}%`);
}
