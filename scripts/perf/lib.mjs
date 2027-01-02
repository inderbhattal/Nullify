// Shared helpers for the performance harness: locating the repository,
// timing with a noise estimate, counting allocations, and the metric record.
//
// Every script here takes `--root <repo>`; without it the repository is the
// nearest ancestor of this file that holds manifest.json and package.json,
// which is the checkout this folder lives in.
import { existsSync } from 'node:fs';
import inspector from 'node:inspector';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function argValue(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i !== -1 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
export const hasFlag = (name) => process.argv.includes(name);

export function repoRoot() {
  const given = argValue('--root');
  if (given) return path.resolve(given);
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(dir, 'manifest.json')) && existsSync(path.join(dir, 'package.json'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('repository not found: pass --root <path>');
}
export const fromRoot = (root, rel) => pathToFileURL(path.join(root, rel)).href;

// ---- statistics -------------------------------------------------------------
export function quantile(sorted, q) {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
/** median, min, and spread = interquartile range as a fraction of the median */
export function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = quantile(sorted, 0.5);
  const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
  return { median, min: sorted[0], p90: quantile(sorted, 0.9), spread: median === 0 ? 0 : iqr / median, n: sorted.length };
}

/**
 * Time `fn` (sync or async). `rounds` samples, each the mean of `iterations`
 * calls; `setup` runs outside the timed region before every call.
 * Returns microseconds.
 */
export async function timeIt(fn, { rounds = 15, iterations = 1, warmup = 2, setup = null } = {}) {
  const samples = [];
  for (let r = -warmup; r < rounds; r++) {
    let total = 0n;
    for (let i = 0; i < iterations; i++) {
      const arg = setup ? await setup() : undefined;
      const t0 = process.hrtime.bigint();
      const out = fn(arg);
      if (out && typeof out.then === 'function') await out;
      total += process.hrtime.bigint() - t0;
    }
    if (r >= 0) samples.push(Number(total) / iterations / 1000);
  }
  return summarize(samples);
}

/** CPU time (user+system, microseconds) spent in this process while `fn` runs. */
export async function cpuOf(fn) {
  const before = process.cpuUsage();
  const t0 = process.hrtime.bigint();
  const value = await fn();
  const wallUs = Number(process.hrtime.bigint() - t0) / 1000;
  const used = process.cpuUsage(before);
  return { value, cpuUs: used.user + used.system, wallUs };
}

/**
 * Bytes allocated on the JS heap while `fn` runs, from V8's sampling heap
 * profiler with collected objects included. An estimate (sampled every
 * `interval` bytes), good to a few percent for allocations over ~100 KB.
 */
export async function allocatedBytes(fn, { interval = 512 } = {}) {
  const session = new inspector.Session();
  session.connect();
  const post = (method, params) => new Promise((resolve, reject) => {
    session.post(method, params, (err, result) => (err ? reject(err) : resolve(result)));
  });
  await post('HeapProfiler.enable');
  await post('HeapProfiler.startSampling', {
    samplingInterval: interval,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  let value;
  try {
    value = await fn();
  } finally {
    const { profile } = await post('HeapProfiler.stopSampling');
    let bytes = 0;
    const walk = (node) => {
      bytes += node.selfSize;
      for (const child of node.children || []) walk(child);
    };
    walk(profile.head);
    session.disconnect();
    return { value, bytes };
  }
}

// ---- metric records -----------------------------------------------------------
/**
 * kind: 'bytes' | 'count' (exact, compared exactly) or 'time-us' | 'alloc-bytes'
 * (noisy, compared against their spread). `where` says what was measured:
 * always Node here — nothing in this harness is a Chrome timing.
 */
export function metricStore() {
  const metrics = {};
  return {
    metrics,
    exact(id, value, unit, method) { metrics[id] = { kind: unit === 'bytes' ? 'bytes' : 'count', value, unit, method }; },
    timed(id, summary, method) {
      metrics[id] = {
        kind: 'time-us', value: round(summary.median), min: round(summary.min), p90: round(summary.p90),
        spread: summary.n < 3 ? 1 : round(summary.spread, 3), n: summary.n, unit: 'µs (Node)', method,
      };
    },
    alloc(id, bytes, method) { metrics[id] = { kind: 'alloc-bytes', value: Math.round(bytes), unit: 'bytes allocated (Node, sampled)', spread: 0.05, method }; },
    /** a heap reading: real, but it moves with the garbage collector */
    heap(id, bytes, method) { metrics[id] = { kind: 'alloc-bytes', value: Math.round(bytes), unit: 'bytes of heap (Node)', spread: 0.1, method }; },
  };
}
export const round = (n, digits = 1) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n);
export const utf8 = (text) => Buffer.byteLength(text ?? '', 'utf8');

/** Sections print their numbers after this marker: the worker under test logs to stdout too. */
export const METRICS_MARKER = '@@METRICS@@';
export function emitJson(metrics, detail = null) {
  process.stdout.write(`\n${METRICS_MARKER}\n${JSON.stringify({ metrics, detail })}\n`);
}
