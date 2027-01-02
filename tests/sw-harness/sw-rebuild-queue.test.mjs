/**
 * The rebuild queue: how many rebuilds one request can cause.
 *
 * Rebuilds of the active index run one behind the other, and a rebuild that
 * does not finish within ACTIVE_INDEX_REBUILD_STALL_MS stops holding the queue
 * up (§5.4): the next one starts beside it. Two rebuilds writing side by side
 * can leave the store and the filter from different lists, so one more is run
 * afterwards.
 *
 * "Afterwards" used to mean: whenever a rebuild that had been timed out came
 * to an end, and the clock started when a rebuild was queued, not when it
 * began. On a device where a rebuild takes longer than the limit, every
 * rebuild was timed out, ended, and queued the next, each of them emptying the
 * active rules and the page bundles, for as long as the worker lived; and a
 * healthy rebuild that had merely waited behind a hung one was timed out
 * before it started, and repeated.
 *
 * What holds now, whatever the timings:
 *   - a rebuild is timed from the moment it starts;
 *   - one more is run only after two have actually run side by side, and only
 *     once nothing is running or waiting, so that it runs alone;
 *   - each such repair uses up at least one request from outside the queue,
 *     so n requests cause at most 2n rebuilds, and a request nothing overlaps
 *     causes one.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const LIMIT = 15;
const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function start() {
  const worker = await loadServiceWorker({ awaitReady: true, packagedSources: samplePackagedSources() });
  worker.hooks.cancelPendingStatsPersistForTest();
  return worker;
}

/**
 * Count rebuilds as they start, and decide how each behaves: `each(n)` is
 * awaited at the first read the n-th rebuild makes of the store. The stall
 * limit is `limit` for the test's duration (null leaves the shipped one).
 *
 * Nothing here may depend on how fast the machine is. A rebuild that is meant
 * to outlast the limit sleeps for a multiple of it; one that is meant to be
 * healthy is given a limit it cannot reach on a loaded machine either.
 */
function rebuilds(t, worker, each, { limit = LIMIT } = {}) {
  const db = worker.hooks.db;
  const getAllFilterSources = db.getAllFilterSources.bind(db);
  const state = { started: 0 };
  db.getAllFilterSources = async () => {
    state.started += 1;
    await each(state.started);
    return getAllFilterSources();
  };
  const shipped = worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS;
  if (limit !== null) worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS = limit;
  t.after(() => {
    worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS = shipped;
    db.getAllFilterSources = getAllFilterSources;
    worker.teardown();
  });
  state.timedOut = () => worker.hooks.errorReport.warnings.concat(worker.hooks.errorReport.critical)
    .filter((entry) => String(entry.context) === 'activeIndexRebuild:stalled').length;
  /**
   * Until no rebuild is queued or running and none has started for a while. A
   * rebuild that follows another is queued the moment that one ends, so "a
   * while" need not be long; the loop goes round again whenever one did start.
   */
  state.quiet = async () => {
    for (let round = 0; round < 200; round++) {
      for (let i = 0; i < 5000 && worker.hooks.isActiveIndexRebuildInFlight(); i++) await pause(2);
      const before = state.started;
      await pause(100);
      if (state.started === before && !worker.hooks.isActiveIndexRebuildInFlight()) return;
    }
  };
  return state;
}

test('where every rebuild outlasts the limit, one request is one rebuild', async (t) => {
  const worker = await start();
  const seen = rebuilds(t, worker, () => pause(3 * LIMIT));

  await worker.hooks.queueActiveIndexRebuild();
  await seen.quiet();

  // Prior code: timed out, ended, queued again, without end.
  assert.equal(seen.started, 1);
  assert.equal(seen.timedOut(), 1, 'it is reported as slow, once');
  assert.deepEqual(await worker.hooks.db.getCosmeticRules('example.com'), ['.site-ad'], 'and it built the index');
});

test('where every rebuild outlasts the limit, requests that overlap end after one more rebuild', async (t) => {
  const worker = await start();
  const seen = rebuilds(t, worker, () => pause(3 * LIMIT));

  // Four requests at once. Each starts when the one before it is timed out, beside it.
  await Promise.all([1, 2, 3, 4].map(() => worker.hooks.queueActiveIndexRebuild()));
  await seen.quiet();

  assert.equal(seen.started, 5, 'the four that were asked for, and one alone after them');
  await seen.quiet();
  assert.equal(seen.started, 5, 'and then nothing: the one that ran alone is not repeated for being slow');
  assert.ok(seen.started <= 2 * 4, 'never more than two for each request');
  assert.deepEqual(await worker.hooks.db.getCosmeticRules('example.com'), ['.site-ad']);
});

test('a rebuild that fails after outlasting the limit is not repeated', async (t) => {
  const worker = await start();
  const seen = rebuilds(t, worker, async () => {
    await pause(3 * LIMIT);
    throw new Error('IndexedDB transaction aborted');
  });

  await assert.rejects(worker.hooks.queueActiveIndexRebuild(), /transaction aborted/);
  await seen.quiet();

  assert.equal(seen.started, 1);
});

test('a healthy rebuild queued behind a hung one is not timed out and not repeated', async (t) => {
  const worker = await start();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  // The hung one is given up on after a quarter of a second, and the healthy
  // one then has as long to finish, which it does in a few milliseconds.
  const seen = rebuilds(t, worker, (n) => (n === 1 ? gate : undefined), { limit: 250 });

  const hung = worker.hooks.queueActiveIndexRebuild();
  const healthy = worker.hooks.queueActiveIndexRebuild(); // waits for the hung one to be given up on
  await healthy;
  await seen.quiet();

  // Prior code timed the second from the moment it was queued: it was "stalled"
  // before it had started, and was run again when it ended.
  assert.equal(seen.timedOut(), 1, 'only the hung rebuild is reported');
  assert.equal(seen.started, 2, 'and nothing is repeated while it stays hung');

  // The hung one comes back to life and finishes: it wrote beside the healthy
  // one, so one more rebuild runs, alone, and that is the end of it.
  release();
  await hung;
  await seen.quiet();
  assert.equal(seen.started, 3);
  assert.deepEqual(await worker.hooks.db.getCosmeticRules('example.com'), ['.site-ad']);
});

test("rebuilds that do not overlap are never repeated (didn't re-break)", async (t) => {
  const worker = await start();
  const seen = rebuilds(t, worker, () => undefined, { limit: null });

  await worker.hooks.queueActiveIndexRebuild();
  await Promise.all([worker.hooks.queueActiveIndexRebuild(), worker.hooks.queueActiveIndexRebuild()]);
  await seen.quiet();

  assert.equal(seen.started, 3, 'three requests, one behind the other');
  assert.equal(seen.timedOut(), 0);
});
