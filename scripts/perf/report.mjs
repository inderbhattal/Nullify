// Turn a baseline file into Markdown: every number with its method in one line.
// usage: node report.mjs baseline.json > baseline.md
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const { meta, metrics } = JSON.parse(readFileSync(file, 'utf8'));
const GROUPS = [
  ['bundle.', 'Bundles: size and page-side load cost'],
  ['modules.', 'Bundles: largest modules, by source bytes'],
  ['variant.', 'Bundles rebuilt without a module'],
  ['memory.frame.', 'Heap kept per frame'],
  ['nav.flag-unset.', 'Worker, per navigation: flag never stored (what ships today)'],
  ['nav.flag-on.', 'Worker, per navigation: docStartScriptlets on, user scripts not allowed'],
  ['nav.flag-on-tables.', 'Worker, per navigation: docStartScriptlets on, tables registered'],
  ['request.', 'Worker, per matched network rule'],
  ['start.', 'Worker start'],
  ['reply.', 'GET_INIT_DATA reply across real hosts'],
  ['heavy.', 'Heavy, infrequent operations'],
  ['tables.', 'Scriptlet tables'],
  ['memory.worker.', 'Worker memory'],
  ['page.', 'Page-side wrappers, per call'],
  ['micro.', 'Small suspects, measured'],
  ['index.', 'Index'],
  ['build.', 'Builds'],
];
const fmt = (n) => (typeof n === 'number' ? n.toLocaleString('en-US', { maximumFractionDigits: 1 }) : String(n));
const lines = [];
lines.push(`# Performance baseline: ${meta.label}`);
lines.push('');
lines.push(`Written by \`run-all.mjs\` on ${meta.date.slice(0, 10)}, Node ${meta.node}, ${meta.cpus} CPUs${meta.quick ? ', quick mode' : ''}.`);
lines.push('');
lines.push('**Every timing here is a Node timing**, taken against the repository\'s test stand-ins for Chrome. None of them is what Chrome pays. Counts and byte sizes are exact.');
lines.push('');
lines.push('A timing is a median; `±` is its interquartile range as a share of the median. A single sample is marked `one sample`.');
const used = new Set();
for (const [prefix, title] of GROUPS) {
  const ids = Object.keys(metrics).filter((id) => id.startsWith(prefix) && !used.has(id));
  if (ids.length === 0) continue;
  lines.push('', `## ${title}`, '');
  for (const id of ids) {
    used.add(id);
    const m = metrics[id];
    const noisy = m.kind === 'time-us' || m.kind === 'alloc-bytes';
    const spread = !noisy ? '' : (m.n !== undefined && m.n < 3 ? ' (one sample)' : ` ±${Math.round((m.spread || 0) * 100)}%`);
    lines.push(`- \`${id}\`: **${fmt(m.value)}** ${m.unit}${spread}. ${m.method}`);
  }
}
const rest = Object.keys(metrics).filter((id) => !used.has(id));
if (rest.length) {
  lines.push('', '## Other', '');
  for (const id of rest) lines.push(`- \`${id}\`: **${fmt(metrics[id].value)}** ${metrics[id].unit}. ${metrics[id].method}`);
}
process.stdout.write(`${lines.join('\n')}\n`);
