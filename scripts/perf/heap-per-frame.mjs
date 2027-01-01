// Heap kept alive per loaded copy of a page-side bundle (Node, node:vm).
// Each mode runs in its own process so one does not pay the other's warm-up.
// usage: node heap-per-frame.mjs <file> [copies]            (driver)
//        node --expose-gc heap-per-frame.mjs <file> <copies> <empty|loaded>
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { makePageContext } from './page-env.mjs';

const [file, copiesArg, mode] = process.argv.slice(2);
const copies = Number(copiesArg || 60);

export function heapPerFrame(target, n = 60) {
  const self = fileURLToPath(import.meta.url);
  const run = (m) => Number(execFileSync(process.execPath, ['--expose-gc', self, target, String(n), m], { encoding: 'utf8' }).trim());
  const empty = run('empty');
  const loaded = run('loaded');
  return Math.round(loaded - empty);
}

if (mode === 'empty' || mode === 'loaded') {
  const script = new vm.Script(readFileSync(file, 'utf8'));
  // warm everything that is paid once per process
  for (let i = 0; i < 3; i++) { const env = makePageContext(); if (mode === 'loaded') script.runInContext(env.context); }
  const keep = [];
  globalThis.gc(); globalThis.gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < copies; i++) { const env = makePageContext(); if (mode === 'loaded') script.runInContext(env.context); keep.push(env); }
  globalThis.gc(); globalThis.gc();
  console.log((process.memoryUsage().heapUsed - before) / copies);
  if (keep.length !== copies) throw new Error('unreachable');
} else if (file && import.meta.url === `file://${process.argv[1]}`) {
  console.log(`${file.split('/').slice(-2).join('/')}: ${heapPerFrame(file, copies)} bytes of heap per loaded copy`);
}
