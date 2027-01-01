// Compare two baseline files written by run-all.mjs.
//
//   node diff.mjs before.json after.json [--all] [--fail-on-regression]
//
// Counts and bytes are exact: any change is reported. A timing or an
// allocation figure is reported only when it moved by more than its own
// noise — three times the larger spread of the two runs, and at least 10 %.
import { readFileSync } from 'node:fs';
import { hasFlag } from './lib.mjs';

const [beforeFile, afterFile] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!beforeFile || !afterFile) { console.error('usage: node diff.mjs before.json after.json [--all] [--fail-on-regression]'); process.exit(2); }
const before = JSON.parse(readFileSync(beforeFile, 'utf8'));
const after = JSON.parse(readFileSync(afterFile, 'utf8'));
const ids = [...new Set([...Object.keys(before.metrics), ...Object.keys(after.metrics)])].sort();
const rows = [];
let regressions = 0;
for (const id of ids) {
  const a = before.metrics[id];
  const b = after.metrics[id];
  if (!a || !b) { rows.push({ id, note: a ? 'gone' : 'new', a: a?.value, b: b?.value, unit: (a || b).unit, changed: true, rel: 0 }); continue; }
  const exact = a.kind === 'bytes' || a.kind === 'count';
  const delta = b.value - a.value;
  const rel = a.value === 0 ? (b.value === 0 ? 0 : Infinity) : delta / a.value;
  const noise = exact ? 0 : Math.max(0.10, 3 * Math.max(a.spread || 0, b.spread || 0));
  const changed = exact ? delta !== 0 : Math.abs(rel) > noise;
  if (changed && delta > 0) regressions += 1;
  rows.push({ id, a: a.value, b: b.value, unit: a.unit, rel, changed, noise, exact });
}
const shown = rows.filter((r) => r.changed || hasFlag('--all')).sort((x, y) => Math.abs(y.rel) - Math.abs(x.rel));
console.log(`${before.meta.label} -> ${after.meta.label}: ${rows.filter((r) => r.changed).length} of ${rows.length} numbers moved beyond noise`);
for (const r of shown) {
  const pct = r.note ? r.note : `${r.rel === Infinity ? '+inf' : `${r.rel >= 0 ? '+' : ''}${(100 * r.rel).toFixed(1)}`}%`;
  console.log(`${r.id.padEnd(62)} ${String(r.a ?? '').padStart(11)} -> ${String(r.b ?? '').padStart(11)}  ${pct.padStart(9)}  ${r.exact === false ? `(noise ±${Math.round(r.noise * 100)}%) ` : ''}${r.unit}`);
}
if (hasFlag('--fail-on-regression') && regressions > 0) { console.error(`${regressions} number(s) went up`); process.exit(1); }
