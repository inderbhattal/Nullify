// Rank the functions of a .cpuprofile by self time, and group by file.
// usage: node cpuprofile-top.mjs <file.cpuprofile> [n]
import { readFileSync } from 'node:fs';
const prof = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const n = Number(process.argv[3] || 20);
const byId = new Map(prof.nodes.map((node) => [node.id, node]));
const fn = new Map();
const file = new Map();
let total = 0;
prof.samples.forEach((id, i) => {
  const f = byId.get(id).callFrame;
  const dt = prof.timeDeltas[i];
  const where = f.url ? f.url.split('/').slice(-2).join('/') : '(native)';
  const key = `${f.functionName || '(anonymous)'} ${where}:${f.lineNumber + 1}`;
  fn.set(key, (fn.get(key) || 0) + dt);
  file.set(where, (file.get(where) || 0) + dt);
  total += dt;
});
const show = (map, count) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, count)
  .forEach(([k, us]) => console.log(`${(us / 1000).toFixed(1).padStart(8)} ms ${(100 * us / total).toFixed(1).padStart(5)}%  ${k}`));
console.log(`total ${(total / 1000).toFixed(0)} ms`);
console.log('--- by file'); show(file, 10);
console.log('--- by function'); show(fn, n);
