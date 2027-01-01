/**
 * The rule-data version, and what a worker start pays to learn it.
 *
 * The version says whether the filter sources packaged with this build are the
 * ones the stored index was built from. It can only change when the extension
 * is updated, and the worker used to recompute it on every start by fetching
 * rules/filter-sources.json (7 MB in a release), parsing it, writing it back
 * out as one string and hashing that: 40 ms of a 43 ms start, before the
 * worker could answer a single page.
 *
 * The rules build now writes the file's SHA-256 beside it
 * (rules/filter-sources.version.json) and the worker reads that.
 *
 * The version is a function of the package's sources whichever way the worker
 * comes by their digest. When the record cannot be read, the worker takes the
 * SHA-256 of the sources' bytes itself, and the record is by construction that
 * same digest. This matters because a fetch of a file that is missing and one
 * that failed look alike: the version used to be computed another way without
 * the record, so one failed read of it was an "update" (the packaged sources
 * written over the stored ones, a rebuild, a stamp no record could ever match)
 * and the next start, with the record back, was another. These tests pin:
 *   - with the record, an indexed profile starts without touching the sources;
 *   - without it, unreadable once, or holding something that is no digest: the
 *     same version, at the price of one hash of the sources;
 *   - with neither record nor sources readable there is no version, and a
 *     start without a version writes nothing and leaves the index alone.
 *
 * The loader's `fetches` is the log of what the worker asked for.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const sourceFetches = (worker) => worker.fetches.filter((url) => url.endsWith('filter-sources.json')).length;
const recordFetches = (worker) => worker.fetches.filter((url) => url.endsWith('filter-sources.version.json')).length;
const stamp = (worker) => worker.chrome.storage.local._data().ruleDataVersion;

/** The sample sources with one more site rule: a different build's sources. */
function otherSources() {
  const sources = samplePackagedSources();
  sources.easylist.cosmetic.domainSpecific['second.example'] = ['.second-ad'];
  return sources;
}

/**
 * Start a worker, counting how often it empties the index (`clearActiveRules`
 * is the first destructive step of every rebuild) and how often it writes the
 * packaged sources over the stored ones. `previous`, when given, is the worker
 * whose profile this one wakes on; it is retired first.
 */
async function start(options, previous = null) {
  previous?.teardown();
  const worker = await loadServiceWorker({
    ...(previous ? { stub: previous.chrome, idb: previous.idb } : {}),
    ...options,
  });
  let rebuilds = 0;
  let reseeds = 0;
  const db = worker.hooks.db;
  const clearActiveRules = db.clearActiveRules.bind(db);
  db.clearActiveRules = async () => { rebuilds += 1; return clearActiveRules(); };
  const putBulkFilterSources = db.putBulkFilterSources.bind(db);
  db.putBulkFilterSources = async (sources) => { reseeds += 1; return putBulkFilterSources(sources); };
  await worker.hooks.whenCriticalReady();
  await worker.hooks.whenBackgroundSetupDone();
  worker.hooks.cancelPendingStatsPersistForTest();
  return Object.assign(worker, { rebuilds: () => rebuilds, reseeds: () => reseeds });
}

const WITH_RECORD = { packagedSources: samplePackagedSources(), packagedSourcesVersion: 'auto' };
const WITHOUT_RECORD = { packagedSources: samplePackagedSources() };
/** A record whose read fails, as a fetch that is refused or a body that is cut off does. */
const unreadable = () => { throw new TypeError('Failed to fetch'); };

test('an indexed profile starts on the build\'s version record and never fetches the sources', async () => {
  const first = await start(WITH_RECORD);
  assert.equal(sourceFetches(first), 1, 'a fresh profile reads the sources once, to take them in');
  assert.equal(first.rebuilds(), 1);
  const stamped = stamp(first);
  assert.match(stamped, /^rv\d+-[0-9a-f]+$/);

  const second = await start(WITH_RECORD, first);

  // Prior code: one fetch, one parse and one re-serialisation of the whole
  // file here, on every start of every profile.
  assert.equal(sourceFetches(second), 0, 'the sources are not fetched to learn that nothing changed');
  assert.equal(recordFetches(second), 1, 'the record is');
  assert.equal(second.rebuilds(), 0, 'and nothing is rebuilt');
  assert.equal(stamp(second), stamped, 'the version is the one the first start stamped');
  assert.equal(second.hooks.getActiveRuleDataVersion(), stamped);
  assert.deepEqual(await second.hooks.db.getCosmeticRules('example.com'), ['.site-ad'], 'the index is the one already built');
  second.teardown();
});

test('different sources under a new record are taken in once, and then leave the start alone again', async () => {
  const first = await start(WITH_RECORD);
  const firstStamp = stamp(first);

  const updated = { packagedSources: otherSources(), packagedSourcesVersion: 'auto' };
  const second = await start(updated, first);
  const secondStamp = stamp(second);

  assert.notEqual(secondStamp, firstStamp, 'another digest is another version');
  assert.equal(sourceFetches(second), 1, 'the new sources are read once');
  assert.equal(second.rebuilds(), 1, 'and the index rebuilt once');
  assert.deepEqual(await second.hooks.db.getCosmeticRules('second.example'), ['.second-ad']);

  const third = await start(updated, second);
  assert.equal(sourceFetches(third), 0);
  assert.equal(third.rebuilds(), 0);
  assert.equal(stamp(third), secondStamp);
  third.teardown();
});

// ---------------------------------------------------------------------------
// One version for one package, however its digest is come by
// ---------------------------------------------------------------------------

test('a package without the record has the version it has with it', async () => {
  const withRecord = await start(WITH_RECORD);
  const expected = stamp(withRecord);
  withRecord.teardown();

  const first = await start(WITHOUT_RECORD);
  // Prior code hashed the parsed sources here, which no digest could ever equal.
  assert.equal(stamp(first), expected);
  assert.deepEqual(await first.hooks.db.getCosmeticRules('example.com'), ['.site-ad']);

  // The price of having no record: the sources are read on every start, for their digest.
  const second = await start(WITHOUT_RECORD, first);
  assert.equal(sourceFetches(second), 1);
  assert.equal(second.rebuilds(), 0, 'the same sources are the same version');
  assert.equal(stamp(second), expected);

  // The record arrives with an update that changes nothing else, and goes again: no rebuild either way.
  const third = await start(WITH_RECORD, second);
  assert.equal(third.rebuilds(), 0);
  assert.equal(sourceFetches(third), 0);
  const fourth = await start(WITHOUT_RECORD, third);
  assert.equal(fourth.rebuilds(), 0);
  assert.equal(stamp(fourth), expected);

  // Changed sources are still noticed without a record.
  const fifth = await start({ packagedSources: otherSources() }, fourth);
  assert.notEqual(stamp(fifth), expected);
  assert.equal(fifth.rebuilds(), 1);
  assert.deepEqual(await fifth.hooks.db.getCosmeticRules('second.example'), ['.second-ad']);
  fifth.teardown();
});

test('a record that cannot be read for one start changes nothing, on that start or the next', async () => {
  const first = await start(WITH_RECORD);
  const stamped = stamp(first);
  // A list refreshed at run time: the stored sources are ahead of the packaged ones.
  await first.hooks.db.putBulkFilterSources(otherSources());
  await first.hooks.queueActiveIndexRebuild();
  assert.deepEqual(await first.hooks.db.getCosmeticRules('second.example'), ['.second-ad'], 'precondition');

  const second = await start({ packagedSources: samplePackagedSources(), packagedSourcesVersion: unreadable }, first);

  // Prior code took this for a package without a record, computed another
  // version, wrote the packaged sources over the refreshed ones, rebuilt, and
  // stored a stamp the record could never match.
  assert.equal(stamp(second), stamped, 'the version is the one the record gives');
  assert.equal(second.reseeds(), 0, 'the stored sources are not written over');
  assert.equal(second.rebuilds(), 0, 'and nothing is rebuilt');
  assert.equal(sourceFetches(second), 1, 'the sources were read once, for their digest');
  assert.deepEqual(await second.hooks.db.getCosmeticRules('second.example'), ['.second-ad'], 'the refreshed list is still in force');

  // The record reads again: the start is the quiet one it always is.
  const third = await start(WITH_RECORD, second);
  assert.equal(stamp(third), stamped);
  assert.equal(third.rebuilds(), 0);
  assert.equal(third.reseeds(), 0);
  assert.equal(sourceFetches(third), 0);
  third.teardown();
});

test('a record that is not a digest is not believed, and costs one hash', async () => {
  const withRecord = await start(WITH_RECORD);
  const expected = stamp(withRecord);
  withRecord.teardown();

  const notDigests = {
    'no digest in it': {},
    'a digest of the wrong shape': { sha256: 'abc123' },
    'upper case': { sha256: 'A'.repeat(64) },
    'a number': { sha256: 12345 },
    'not an object': 'v1',
    'not JSON at all': () => { throw new SyntaxError('Unexpected token < in JSON'); },
  };
  for (const [what, record] of Object.entries(notDigests)) {
    const worker = await start({ packagedSources: samplePackagedSources(), packagedSourcesVersion: record });
    assert.equal(sourceFetches(worker) >= 1, true, `${what}: the sources are read`);
    assert.equal(stamp(worker), expected, `${what}: the version is the one the sources give`);
    assert.deepEqual(await worker.hooks.db.getCosmeticRules('example.com'), ['.site-ad'], `${what}: the index is built`);
    worker.teardown();
  }
});

test('a profile stamped by an earlier release is rebuilt once, and the start after it is quiet', async () => {
  const before = await start(WITH_RECORD);
  // Every earlier release computed the stamp another way: whatever it stored is not this.
  await before.chrome.storage.local.set({ ruleDataVersion: 'rv5-0badc0de' });

  const updated = await start(WITH_RECORD, before);
  const newStamp = stamp(updated);
  assert.notEqual(newStamp, 'rv5-0badc0de');
  assert.equal(updated.rebuilds(), 1, 'the one rebuild every update costs');
  assert.deepEqual(await updated.hooks.db.getCosmeticRules('example.com'), ['.site-ad']);

  const next = await start(WITH_RECORD, updated);
  assert.equal(next.rebuilds(), 0);
  assert.equal(sourceFetches(next), 0);
  assert.equal(stamp(next), newStamp);
  next.teardown();
});

// ---------------------------------------------------------------------------
// No version at all
// ---------------------------------------------------------------------------

test('with neither the record nor the sources readable, nothing is written and the index is left alone', async () => {
  const first = await start(WITH_RECORD);
  const stamped = stamp(first);

  // No sources are served and the record's read fails: the worker cannot say what this package holds.
  const second = await start({ packagedSourcesVersion: unreadable }, first);

  // Prior code hashed "no sources" as a package of its own: a changed version,
  // a rebuild, and a stamp for a package that does not exist.
  assert.equal(stamp(second), stamped, 'the stamp is not touched');
  assert.equal(second.rebuilds(), 0, 'the index is not rebuilt');
  assert.equal(second.reseeds(), 0);
  assert.equal(second.hooks.getActiveRuleDataVersion(), stamped, 'and the worker goes on under the version it last knew');
  assert.deepEqual(await second.hooks.db.getCosmeticRules('example.com'), ['.site-ad'], 'with the index it had');

  // Readable again: nothing to catch up on.
  const third = await start(WITH_RECORD, second);
  assert.equal(stamp(third), stamped);
  assert.equal(third.rebuilds(), 0);
  third.teardown();
});

test('a fresh profile that cannot read its package stamps nothing, and is built by the start that can', async () => {
  const first = await start({ packagedSourcesVersion: unreadable });
  assert.equal(stamp(first), undefined, 'no version, no stamp');

  const second = await start(WITH_RECORD, first);
  assert.match(stamp(second), /^rv\d+-[0-9a-f]+$/);
  assert.equal(second.rebuilds(), 1);
  assert.deepEqual(await second.hooks.db.getCosmeticRules('example.com'), ['.site-ad']);
  second.teardown();
});

// ---------------------------------------------------------------------------
// The digest itself
// ---------------------------------------------------------------------------

test('the digest the worker takes is the SHA-256 of the bytes it is served, and of nothing it was refused', async () => {
  const worker = await start(WITH_RECORD);
  const served = globalThis.fetch;
  const bytes = Buffer.from('{"easylist":{"cosmetic":{"generic":[".ad"]}}}\n');
  try {
    globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    assert.equal(await worker.hooks.digestPackagedSources(), createHash('sha256').update(bytes).digest('hex'));

    // A response that says it failed is not a file: its body is an error page, and its digest would be a version.
    globalThis.fetch = async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
    await assert.rejects(worker.hooks.digestPackagedSources(), /could not be read/);

    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    await assert.rejects(worker.hooks.digestPackagedSources(), /Failed to fetch/);
  } finally {
    globalThis.fetch = served;
  }
  worker.teardown();
});
