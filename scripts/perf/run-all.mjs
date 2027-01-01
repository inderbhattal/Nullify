// The whole baseline in one command: every section in its own process (a
// fresh heap each, and one section's failure does not lose the others), the
// numbers merged into one JSON file.
//
//   node scripts/perf/run-all.mjs [--out baseline.json] [--label name] [--quick] [--no-builds] [--no-variants] [--root <repo>]
//
// Run `npm run build:rules` and `npm run build:ext` first: the numbers are
// taken from rules/ and dist/. Without --out the file goes to the system's
// temporary directory, and its path is printed.
//
// Every timing in the file is a Node timing against test stand-ins for Chrome.
// Counts and byte sizes are exact and are the numbers to budget against.
import { execFile, execFileSync } from 'node:child_process';
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoRoot, argValue, hasFlag, METRICS_MARKER, metricStore, summarize } from './lib.mjs';
import { heapPerFrame } from './heap-per-frame.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = repoRoot();
const quick = hasFlag('--quick');
const out = path.resolve(argValue('--out', path.join(os.tmpdir(), 'nullify-perf', 'baseline.json')));
// Never next to --out: that is wherever the caller keeps results, and this
// directory is emptied on every run (own-directory.mjs).
const variantsDir = path.resolve(argValue('--variants-dir', path.join(os.tmpdir(), 'nullify-perf', 'measuring-builds')));

function section(file, args = [], nodeArgs = []) {
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(process.execPath, [...nodeArgs, path.join(here, file), '--root', root, '--json', ...(quick ? ['--quick'] : []), ...args],
      { maxBuffer: 256 << 20, encoding: 'utf8' }, (err, stdout, stderr) => {
        const at = stdout.lastIndexOf(METRICS_MARKER);
        if (at === -1) {
          console.error(`section ${file} produced no metrics${err ? `: ${err.message.split('\n')[0]}` : ''}\n${stderr.slice(-600)}`);
          resolve({ metrics: {}, failed: true });
          return;
        }
        const parsed = JSON.parse(stdout.slice(at + METRICS_MARKER.length));
        console.error(`  ${file}: ${Object.keys(parsed.metrics).length} numbers in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        resolve(parsed);
      });
  });
}

const metrics = {};
const details = {};
const failed = [];
const add = (name, result) => {
  Object.assign(metrics, result.metrics);
  if (result.detail) details[name] = result.detail;
  if (result.failed) failed.push(name);
};

add('bundles', await section('bundles.mjs'));
if (!hasFlag('--no-variants')) {
  add('variants', await section('variants.mjs', ['--out', variantsDir]));
  add('variant-cost', await section('variant-cost.mjs', ['--variants', variantsDir]));
}
add('worker', await section('worker.mjs'));
add('worker-more', await section('worker-more.mjs'));
add('start-cost', await section('start-cost.mjs'));
add('worker-sizes', await section('worker-sizes.mjs', [], ['--expose-gc']));
add('page-hot', await section('page-hot.mjs'));

// heap kept per loaded copy of each page-side bundle
const store = metricStore();
for (const [id, file] of Object.entries({
  content: 'dist/content.js', 'scriptlets-main': 'dist/scriptlets-main.js', 'scriptlet-relay': 'dist/scriptlet-relay.js', 'youtube-shield': 'dist/youtube-shield.js',
})) {
  const full = path.join(root, file);
  if (existsSync(full)) store.heap(`memory.frame.${id}.bytes`, heapPerFrame(full, quick ? 30 : 80), `JS heap kept alive by one more loaded copy of ${file} (Node, node:vm; compiled code is shared and not in this figure)`);
}
if (!hasFlag('--no-variants')) {
  const lean = path.join(variantsDir, 'content.no-picker-no-psl/content.js');
  if (existsSync(lean)) store.heap('memory.frame.content.no-picker-no-psl.bytes', heapPerFrame(lean, quick ? 30 : 80), 'the same for the content script without the picker and the suffix table');
}

// the two builds, wall time
if (!hasFlag('--no-builds')) {
  const time = (cmd, args) => { const t0 = process.hrtime.bigint(); execFileSync(cmd, args, { cwd: root, stdio: 'ignore' }); return Number(process.hrtime.bigint() - t0) / 1000; };
  const rules = []; const ext = [];
  for (let i = 0; i < (quick ? 2 : 4); i++) rules.push(time(process.execPath, ['scripts/build-rules.mjs']));
  for (let i = 0; i < (quick ? 2 : 3); i++) ext.push(time(process.execPath, [path.join(root, 'node_modules/webpack/bin/webpack.js'), '--mode', 'production']));
  store.timed('build.rules.time', summarize(rules), 'wall time of node scripts/build-rules.mjs');
  store.timed('build.ext.time', summarize(ext), 'wall time of webpack --mode production');
}
Object.assign(metrics, store.metrics);

let head = argValue('--label');
if (!head) { try { head = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { head = 'unknown'; } }
const baseline = {
  meta: {
    label: head, root, date: new Date().toISOString(), node: process.version, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model,
    quick, failedSections: failed,
    note: 'Timings are Node timings against the repository\'s test stubs for Chrome; none is a Chrome timing. Counts and bytes are exact.',
  },
  metrics,
  details,
};
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(baseline, null, 1)}\n`);
console.error(`${Object.keys(metrics).length} numbers written to ${out}${failed.length ? ` (failed sections: ${failed.join(', ')})` : ''}`);
process.exit(failed.length ? 1 : 0);
