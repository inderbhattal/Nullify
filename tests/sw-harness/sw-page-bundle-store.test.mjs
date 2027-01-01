/**
 * The page-bundle store: what a first visit costs it, and what a pruning pass
 * keeps.
 *
 * The worker persists the compiled bundle of every hostname it has served
 * (IndexedDB `page_bundles`, capped at CONFIG.PAGE_BUNDLE_DB_MAX) so a later
 * worker life can answer from one row. After each such write it called
 * `prunePageBundles`, which read the whole store back to find out whether it
 * was over its cap: 250 rows, 2 MB, structured-cloned into the worker for every
 * new hostname, to learn that there was nothing to do.
 *
 * The write now reports how many rows the store holds, in its own transaction,
 * and a pass is started only when that is past the cap by a whole batch. These
 * tests pin:
 *   - a first visit reads no row of the store back, and a store within its cap
 *     is not ranked;
 *   - the store is ranked once per batch of new hostnames, down to the cap;
 *   - what a pass gives up is still the least recently used, a read still
 *     counts as use, and uses survive into the next worker life.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

/** The rows of the page-bundle store, by hostname. */
function bundleRows(idb) {
  for (const dbData of idb._databases.values()) {
    const store = dbData.stores.get('page_bundles');
    if (store) return store.records;
  }
  return new Map();
}

async function start(options = {}, previous = null) {
  previous?.teardown();
  const worker = await loadServiceWorker({
    awaitReady: true,
    ...(previous ? { stub: previous.chrome, idb: previous.idb } : {}),
    ...options,
  });
  worker.hooks.cancelPendingStatsPersistForTest();
  let passes = 0;
  const prunePageBundles = worker.hooks.db.prunePageBundles.bind(worker.hooks.db);
  worker.hooks.db.prunePageBundles = async (...args) => { passes += 1; return prunePageBundles(...args); };
  return Object.assign(worker, { rows: () => bundleRows(worker.idb), passes: () => passes });
}

/** A clock that moves a second per reading, so "least recently" has one answer. */
function steppingClock(t) {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => (now += 1000));
}

const CAP = 250;
const BATCH = 50;

test('a first visit writes its bundle and reads no row of the store back', async () => {
  const worker = await start();
  for (let i = 0; i < 40; i++) await worker.hooks.getCosmeticBundleForPage(`seeded-${i}.example.net`);
  assert.equal(worker.rows().size, 40, 'precondition: forty bundles stored, far under the cap');
  const passesBefore = worker.passes();
  worker.idb._resetRowsRead();

  await worker.hooks.getCosmeticBundleForPage('first-visit.example.net');
  await worker.hooks.whenPageBundleWritesSettled();

  assert.equal(worker.rows().has('first-visit.example.net'), true, 'the bundle is stored');
  // Prior code: 41 rows here, every bundle in the store handed back to the worker.
  assert.equal(worker.idb._rowsRead('page_bundles'), 0, 'and no stored bundle was read to do it');
  assert.equal(worker.passes() - passesBefore, 0, 'a store within its cap is not ranked');
  worker.teardown();
});

test('the store is ranked once per batch of new hostnames, and then back down to its cap', async (t) => {
  steppingClock(t);
  const worker = await start();
  assert.equal(worker.hooks.CONFIG.PAGE_BUNDLE_DB_MAX, CAP);

  for (let i = 0; i < CAP + BATCH; i++) await worker.hooks.getCosmeticBundleForPage(`host-${i}.example.net`);
  // Prior code: a pass per hostname from the 251st on, each reading every row.
  assert.equal(worker.rows().size, CAP + BATCH, 'the store may run a batch past its cap');
  assert.equal(worker.passes(), 0, 'without a single pass');
  assert.equal(worker.idb._rowsRead('page_bundles'), 0);

  await worker.hooks.getCosmeticBundleForPage('one-more.example.net');
  await worker.hooks.whenPageBundleWritesSettled();

  assert.equal(worker.passes(), 1, 'one hostname more and the store is ranked');
  assert.equal(worker.rows().size, CAP, 'back down to the cap');
  for (let i = 0; i <= BATCH; i++) {
    assert.equal(worker.rows().has(`host-${i}.example.net`), false, `host-${i}: the oldest go`);
  }
  assert.equal(worker.rows().has(`host-${BATCH + 1}.example.net`), true);
  assert.equal(worker.rows().has('one-more.example.net'), true, 'the newest stays');

  // The next batch starts from the cap.
  for (let i = 0; i < BATCH; i++) await worker.hooks.getCosmeticBundleForPage(`later-${i}.example.net`);
  assert.equal(worker.passes(), 1);
  assert.equal(worker.rows().size, CAP + BATCH);
  worker.teardown();
});

test('a write reports how many rows the store holds', async () => {
  const worker = await start();
  const db = worker.hooks.db;
  await db.clearPageBundles();

  assert.equal(await db.putPageBundle('a.example', { cssText: 'a' }, 'v1'), 1);
  assert.equal(await db.putPageBundle('b.example', { cssText: 'b' }, 'v1'), 2);
  assert.equal(await db.putPageBundle('a.example', { cssText: 'a2' }, 'v1'), 2, 'a hostname written again is still one row');
  assert.deepEqual(await db.getPageBundle('a.example', 'v1'), { cssText: 'a2' });
  worker.teardown();
});

test('a pass over a store within its cap reads nothing, and keeps the uses it did not need', async (t) => {
  steppingClock(t);
  const worker = await start();
  const db = worker.hooks.db;
  await db.clearPageBundles();
  for (const name of ['a', 'b', 'c', 'd']) await db.putPageBundle(`${name}.example`, { cssText: name }, 'v1');
  await db.getPageBundle('a.example', 'v1'); // used after every row was written
  worker.idb._resetRowsRead();

  assert.equal(await db.prunePageBundles(4), 0, 'nothing to give up');
  // Prior code: 4, the whole store.
  assert.equal(worker.idb._rowsRead('page_bundles'), 0, 'and the store was counted, not read');

  // Two more rows put it over; the use recorded before the idle pass still counts.
  await db.putPageBundle('e.example', { cssText: 'e' }, 'v1');
  await db.putPageBundle('f.example', { cssText: 'f' }, 'v1');
  assert.equal(await db.prunePageBundles(4), 2);
  assert.deepEqual([...worker.rows().keys()].sort(), ['a.example', 'd.example', 'e.example', 'f.example']);
  worker.teardown();
});

test("a pass gives up the least recently used, and a read counts as use in the next worker life too (didn't re-break)", async (t) => {
  steppingClock(t);
  const first = await start();
  const db = first.hooks.db;
  await db.clearPageBundles();
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await db.putPageBundle(`${name}.example`, { cssText: name }, 'v1');
  await db.getPageBundle('a.example', 'v1');

  assert.equal(await db.prunePageBundles(4), 2, 'two rows over');
  assert.deepEqual([...first.rows().keys()].sort(), ['a.example', 'd.example', 'e.example', 'f.example'],
    'b and c were the least recently used: a was read after all six were written');

  // A worker that has no memory of that read: it has to be on the row.
  const second = await start({}, first);
  await second.hooks.db.putPageBundle('g.example', { cssText: 'g' }, 'v1');
  assert.equal(await second.hooks.db.prunePageBundles(4), 1);
  assert.deepEqual([...second.rows().keys()].sort(), ['a.example', 'e.example', 'f.example', 'g.example'],
    'd is the oldest now; a carries the stamp of its read');
  second.teardown();
});

test("a bundle is compiled once and served from the store in the next worker life (didn't re-break)", async () => {
  const first = await start({ packagedSources: samplePackagedSources() });
  const compiled = await first.hooks.getCosmeticBundleForPage('example.com');
  assert.match(compiled.cssText, /\.site-ad/, 'precondition: the bundle holds the site\'s rule');
  // A host nothing is listed for is stored as well: the next life answers it from one row.
  await first.hooks.getCosmeticBundleForPage('quiet.example');
  await first.hooks.whenPageBundleWritesSettled();
  assert.equal(first.rows().has('quiet.example'), true);

  const second = await start({ packagedSources: samplePackagedSources() }, first);
  let compiles = 0;
  const getCosmeticRules = second.hooks.db.getCosmeticRules.bind(second.hooks.db);
  second.hooks.db.getCosmeticRules = async (key) => { compiles += 1; return getCosmeticRules(key); };

  assert.deepEqual(await second.hooks.getCosmeticBundleForPage('example.com'), compiled);
  await second.hooks.whenPageBundleWritesSettled();
  assert.equal(compiles, 0, 'the stored bundle answered; the index was not read');
  second.teardown();
});

test('a write or a pass that fails does not fail the page', async () => {
  const worker = await start({ packagedSources: samplePackagedSources() });
  const db = worker.hooks.db;
  db.putPageBundle = async () => { throw new Error('QuotaExceededError'); };
  assert.match((await worker.hooks.getCosmeticBundleForPage('example.com')).cssText, /\.site-ad/);
  await worker.hooks.whenPageBundleWritesSettled();

  db.putPageBundle = async () => CAP + BATCH + 1;
  db.prunePageBundles = async () => { throw new Error('transaction aborted'); };
  assert.equal(typeof (await worker.hooks.getCosmeticBundleForPage('other.example')).cssText, 'string');
  await worker.hooks.whenPageBundleWritesSettled();
  worker.teardown();
});

// ---------------------------------------------------------------------------
// Uses outlive the worker that saw them
//
// A use (a read that found the row) is recorded in memory and written to the
// row later. "Later" was the pruning pass, and a pass now runs once per batch
// of new hostnames: a worker that stops before one (they stop after thirty
// idle seconds) took its uses with it, the stamps stayed those of the first
// write, and the pass then gave up rows in the order they were written,
// recently used or not. Once the store is past its cap every write carries
// the recorded uses to their rows, in its own transaction.
// ---------------------------------------------------------------------------

test('past the cap, a write takes the recorded uses with it, and they outlive the worker', async (t) => {
  steppingClock(t);
  const first = await start();
  const db = first.hooks.db;
  await db.clearPageBundles();
  for (const name of ['a', 'b', 'c', 'd', 'e']) await db.putPageBundle(`${name}.example`, { cssText: name }, 'v1', 4);
  await db.getPageBundle('a.example', 'v1'); // a use, known to this worker only
  first.idb._resetRowsRead();

  await db.putPageBundle('f.example', { cssText: 'f' }, 'v1', 4); // the next first visit

  assert.equal(first.idb._rowsRead('page_bundles'), 1, 'one row is read: the one whose stamp is rewritten');

  // The worker stops before any pass has run. The next one has no memory of that use.
  const second = await start({}, first);
  await second.hooks.db.putPageBundle('g.example', { cssText: 'g' }, 'v1', 4);
  assert.equal(await second.hooks.db.prunePageBundles(4), 3);
  // Prior code: a went first, as the oldest write, and d stayed.
  assert.deepEqual([...second.rows().keys()].sort(), ['a.example', 'e.example', 'f.example', 'g.example'],
    'b, c and d were the least recently used');
  second.teardown();
});

test('within the cap a write reads no row, and the uses wait in memory for the write that passes it', async (t) => {
  steppingClock(t);
  const worker = await start();
  const db = worker.hooks.db;
  const stampOf = (name) => worker.rows().get(`${name}.example`).updatedAt;
  await db.clearPageBundles();
  for (const name of ['a', 'b']) await db.putPageBundle(`${name}.example`, { cssText: name }, 'v1', 4);
  const written = stampOf('a');
  await db.getPageBundle('a.example', 'v1'); // a use
  worker.idb._resetRowsRead();

  await db.putPageBundle('c.example', { cssText: 'c' }, 'v1', 4);
  await db.putPageBundle('d.example', { cssText: 'd' }, 'v1', 4);
  assert.equal(worker.idb._rowsRead('page_bundles'), 0, 'four rows, cap four: nothing is read back');
  assert.equal(stampOf('a'), written, 'and nothing is stamped: within the cap no row is given up');

  await db.putPageBundle('e.example', { cssText: 'e' }, 'v1', 4); // five rows: past the cap
  assert.equal(worker.idb._rowsRead('page_bundles'), 1, 'the use recorded three writes ago is written now');
  assert.ok(stampOf('a') > written && stampOf('a') < stampOf('c'), 'with the time of the use, not of this write');

  await db.putPageBundle('f.example', { cssText: 'f' }, 'v1', 4);
  assert.equal(worker.idb._rowsRead('page_bundles'), 1, 'once: a use that is on its row is not written again');

  // A row that is itself being written gets a stamp of now; its own use is not read back for that.
  await db.getPageBundle('b.example', 'v1');
  worker.idb._resetRowsRead();
  await db.putPageBundle('b.example', { cssText: 'b2' }, 'v1', 4);
  assert.equal(worker.idb._rowsRead('page_bundles'), 0);
  assert.ok(stampOf('b') > stampOf('f'));
  worker.teardown();
});

test('the worker hands its cap to every write, so its own uses are kept', async (t) => {
  steppingClock(t);
  const worker = await start();
  for (let i = 0; i <= CAP; i++) await worker.hooks.getCosmeticBundleForPage(`host-${i}.example.net`);
  assert.equal(worker.rows().size, CAP + 1, 'precondition: one row past the cap');
  // host-0 has long left the memory cache (a hundred hosts), so this is answered from the store: a use.
  const stampBefore = worker.rows().get('host-0.example.net').updatedAt;
  await worker.hooks.getCosmeticBundleForPage('host-0.example.net');
  await worker.hooks.whenPageBundleWritesSettled();
  assert.equal(worker.rows().get('host-0.example.net').updatedAt, stampBefore, 'a use writes nothing by itself');

  await worker.hooks.getCosmeticBundleForPage('first-visit.example.net');
  await worker.hooks.whenPageBundleWritesSettled();

  assert.ok(worker.rows().get('host-0.example.net').updatedAt > stampBefore, 'the next first visit writes it to the row');
  assert.equal(worker.passes(), 0, 'without a pruning pass');
  worker.teardown();
});

test("a pass that finds fewer rows than it counted gives up none of them (didn't re-break)", async (t) => {
  steppingClock(t);
  const worker = await start();
  const db = worker.hooks.db;
  await db.clearPageBundles();
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await db.putPageBundle(`${name}.example`, { cssText: name }, 'v1');

  // Between the pass's count and its read, three rows go (a rebuild clearing
  // the store and two pages writing again would do it).
  const connection = await db.open();
  const transaction = connection.transaction.bind(connection);
  let opened = 0;
  connection.transaction = (...args) => {
    opened += 1;
    if (opened === 2) for (const name of ['d', 'e', 'f']) worker.rows().delete(`${name}.example`);
    return transaction(...args);
  };

  assert.equal(await db.prunePageBundles(4), 0);

  connection.transaction = transaction;
  assert.equal(opened, 2, 'precondition: the pass counted, then read');
  assert.deepEqual([...worker.rows().keys()].sort(), ['a.example', 'b.example', 'c.example'],
    'three rows against a cap of four: none is over');
  worker.teardown();
});

// ---------------------------------------------------------------------------
// What riding along may cost the write it rides on
// ---------------------------------------------------------------------------

// PAGE_BUNDLE_STAMPS_PER_WRITE in src/shared/db.js.
const STAMPS_PER_WRITE = 8;

test('a write carries the most recent uses, and only a few of them', async (t) => {
  steppingClock(t);
  const worker = await start();
  const db = worker.hooks.db;
  await db.clearPageBundles();
  const names = Array.from({ length: 21 }, (_, i) => `site-${String(i).padStart(2, '0')}.example`);
  for (const name of names) await db.putPageBundle(name, { cssText: name }, 'v1', 4);
  const written = new Map(names.map((name) => [name, worker.rows().get(name).updatedAt]));
  for (const name of names.slice(0, 20)) await db.getPageBundle(name, 'v1'); // twenty uses wait, site-00 the oldest
  worker.idb._resetRowsRead();

  await db.putPageBundle('new-a.example', { cssText: 'a' }, 'v1', 4);

  // Prior code: all twenty rows read and rewritten inside this one write, which a page is waiting for.
  assert.equal(worker.idb._rowsRead('page_bundles'), STAMPS_PER_WRITE);
  const stamped = names.filter((name) => worker.rows().get(name).updatedAt > written.get(name));
  assert.deepEqual(stamped, names.slice(20 - STAMPS_PER_WRITE, 20), 'the most recent uses go first');

  await db.putPageBundle('new-b.example', { cssText: 'b' }, 'v1', 4);
  assert.equal(worker.idb._rowsRead('page_bundles'), 2 * STAMPS_PER_WRITE, 'the next write takes the next few');
  worker.teardown();
});

test('a use is not written to a row that has gone, nor over a newer stamp', async (t) => {
  steppingClock(t);
  const worker = await start();
  const db = worker.hooks.db;
  await db.clearPageBundles();
  for (const name of ['a', 'b', 'c', 'd', 'e']) await db.putPageBundle(`${name}.example`, { cssText: name }, 'v1', 4);
  await db.getPageBundle('a.example', 'v1');
  await db.getPageBundle('b.example', 'v1');
  // a's row goes (a rebuild clears the store, other pages write again)...
  worker.rows().delete('a.example');
  // ...and b's row is written again with a stamp later than the use.
  const newer = worker.rows().get('b.example').updatedAt + 3_600_000;
  worker.rows().set('b.example', { ...worker.rows().get('b.example'), updatedAt: newer });

  await db.putPageBundle('f.example', { cssText: 'f' }, 'v1', 4);

  assert.deepEqual([...worker.rows().keys()].map(String).sort(), ['b.example', 'c.example', 'd.example', 'e.example', 'f.example'],
    'a row that is gone is not brought back by its stamp, under its name or any other');
  assert.equal(worker.rows().get('b.example').updatedAt, newer, 'and a newer stamp is not set back');
  worker.teardown();
});

test('a stamp that cannot be written does not take the bundle write with it', async (t) => {
  steppingClock(t);
  const worker = await start();
  const db = worker.hooks.db;
  await db.clearPageBundles();
  for (const name of ['a', 'b', 'c', 'd', 'e']) await db.putPageBundle(`${name}.example`, { cssText: name }, 'v1', 4);
  await db.getPageBundle('a.example', 'v1');
  const written = worker.rows().get('a.example').updatedAt;

  // The rewrite of a's row is refused.
  const connection = await db.open();
  const transaction = connection.transaction.bind(connection);
  connection.transaction = (...args) => {
    const tx = transaction(...args);
    const objectStore = tx.objectStore.bind(tx);
    tx.objectStore = (name) => {
      const store = objectStore(name);
      const put = store.put.bind(store);
      store.put = (value) => {
        if (value.hostname === 'a.example') throw new Error('DataError');
        return put(value);
      };
      return store;
    };
    return tx;
  };

  const stored = await db.putPageBundle('f.example', { cssText: 'f' }, 'v1', 4);

  connection.transaction = transaction;
  assert.equal(stored, 6);
  assert.deepEqual(await db.getPageBundle('f.example', 'v1'), { cssText: 'f' }, "the page's bundle is stored");
  assert.equal(worker.rows().get('a.example').updatedAt, written, 'a keeps its old stamp');
  worker.teardown();
});

// ---------------------------------------------------------------------------
// The page does not wait for the store
//
// A lookup that has compiled a bundle has what the page needs. The write is
// for the next worker life, and it used to be awaited before the bundle was
// returned: with a store that takes 120 ms, the commit that was first to look
// a host up issued its insertCSS 120 ms late, and the page's reply, which
// waits for that insertion, with it. The write is started and not waited for.
// ---------------------------------------------------------------------------

/** Keep every write of a bundle out until released. Its transaction is not created before that. */
function holdWrites(worker) {
  const db = worker.hooks.db;
  const putPageBundle = db.putPageBundle.bind(db);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const held = { started: 0, release };
  db.putPageBundle = async (...args) => {
    held.started += 1;
    await gate;
    return putPageBundle(...args);
  };
  return held;
}

const soon = (promise, ms = 200) => Promise.race([
  promise.then(() => 'returned'),
  new Promise((resolve) => setTimeout(() => resolve('still waiting'), ms)),
]);

test('a first visit has its bundle while the row is still being written', { timeout: 10_000 }, async () => {
  const worker = await start({ packagedSources: samplePackagedSources() });
  const held = holdWrites(worker);

  const lookup = worker.hooks.getCosmeticBundleForPage('example.com');

  // Prior code: the lookup did not return until the write had.
  assert.equal(await soon(lookup), 'returned');
  assert.match((await lookup).cssText, /\.site-ad/);
  assert.equal(held.started, 1, 'the write was started');
  assert.equal(worker.rows().has('example.com'), false, 'and is still out');
  // A second lookup is answered from memory, and starts no second write.
  assert.equal(await soon(worker.hooks.getCosmeticBundleForPage('example.com')), 'returned');
  assert.equal(held.started, 1);

  held.release();
  await worker.hooks.whenPageBundleWritesSettled();
  assert.equal(worker.rows().has('example.com'), true, 'it lands once the store gets to it');
  worker.teardown();
});

test('a write that fails is reported once, and the pages go on', { timeout: 10_000 }, async () => {
  const worker = await start({ packagedSources: samplePackagedSources() });
  worker.hooks.db.putPageBundle = async () => { throw new Error('QuotaExceededError'); };

  for (const host of ['example.com', 'one.example.net', 'two.example.net']) {
    assert.equal(typeof (await worker.hooks.getCosmeticBundleForPage(host)).cssText, 'string');
  }
  await worker.hooks.whenPageBundleWritesSettled();

  const reported = worker.hooks.errorReport.warnings.filter((entry) => entry.context === 'pageBundle:persist');
  assert.equal(reported.length, 1, 'three writes failed; the first says so, the rest would only repeat it');
  assert.match(reported[0].message, /QuotaExceededError/);
  worker.teardown();
});

test('two writes that find the store a batch past its cap start one pruning pass', { timeout: 10_000 }, async () => {
  const worker = await start();
  const db = worker.hooks.db;
  db.putPageBundle = async () => CAP + BATCH + 7; // every write reports a store that is over
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let begun = 0;
  let running = 0;
  let most = 0;
  db.prunePageBundles = async () => {
    begun += 1;
    running += 1;
    most = Math.max(most, running);
    await gate;
    running -= 1;
    return 7;
  };

  await Promise.all(['a', 'b', 'c'].map((name) => worker.hooks.getCosmeticBundleForPage(`${name}.example.net`)));
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(begun, 1, 'three writes, one pass');

  release();
  await worker.hooks.whenPageBundleWritesSettled();
  assert.equal(most, 1, 'never two at once');

  // With that pass over, the next write that finds the store over starts the next one.
  await worker.hooks.getCosmeticBundleForPage('d.example.net');
  await worker.hooks.whenPageBundleWritesSettled();
  assert.equal(begun, 2);
  worker.teardown();
});

test("a clear that follows a lookup is not undone by the lookup's write", { timeout: 10_000 }, async () => {
  // A rebuild, and a save of the user's filters, end by clearing this store.
  // The write of a lookup that finished just before is already on its way,
  // and is no longer waited for. Its transaction is created first (the write
  // is called before the lookup returns), and IndexedDB runs read-write
  // transactions on one store in the order they were created: the row lands,
  // and the clear takes it.
  const worker = await start({ packagedSources: samplePackagedSources() });
  const db = worker.hooks.db;

  await worker.hooks.getCosmeticBundleForPage('example.com');
  await db.clearPageBundles();
  await worker.hooks.whenPageBundleWritesSettled();
  assert.equal(worker.rows().size, 0, 'nothing written before the clear is there after it');

  // The same at the store itself: a write and a clear called one after the other, neither waited for.
  const write = db.putPageBundle('direct.example', { cssText: 'x' }, 'v1');
  const clear = db.clearPageBundles();
  await Promise.all([write, clear]);
  assert.equal(worker.rows().size, 0);
  worker.teardown();
});
