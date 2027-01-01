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
 * (rules/filter-sources.version.json) and the worker reads that. These tests
 * pin both halves of the contract:
 *   - with the record, an indexed profile starts without touching the sources;
 *   - without it (a package built before the record existed), or with a
 *     record that is not a digest, everything works as it did.
 *
 * The loader's `fetches` is the log of what the worker asked for.
 */

import assert from 'node:assert/strict';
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
 * is the first destructive step of every rebuild). `previous`, when given, is
 * the worker whose profile this one wakes on; it is retired first.
 */
async function start(options, previous = null) {
  previous?.teardown();
  const worker = await loadServiceWorker({
    ...(previous ? { stub: previous.chrome, idb: previous.idb } : {}),
    ...options,
  });
  let rebuilds = 0;
  const clearActiveRules = worker.hooks.db.clearActiveRules.bind(worker.hooks.db);
  worker.hooks.db.clearActiveRules = async () => { rebuilds += 1; return clearActiveRules(); };
  await worker.hooks.whenCriticalReady();
  await worker.hooks.whenBackgroundSetupDone();
  worker.hooks.cancelPendingStatsPersistForTest();
  return Object.assign(worker, { rebuilds: () => rebuilds });
}

const WITH_RECORD = { packagedSources: samplePackagedSources(), packagedSourcesVersion: 'auto' };
const WITHOUT_RECORD = { packagedSources: samplePackagedSources() };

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

test('a package without the record still starts: the sources are hashed, as before (didn\'t re-break)', async () => {
  const first = await start(WITHOUT_RECORD);
  const firstStamp = stamp(first);
  assert.match(firstStamp, /^rv\d+-[0-9a-f]+$/);
  assert.deepEqual(await first.hooks.db.getCosmeticRules('example.com'), ['.site-ad']);

  const second = await start(WITHOUT_RECORD, first);

  assert.equal(sourceFetches(second), 1, 'with no record to read, the sources are');
  assert.equal(second.rebuilds(), 0, 'the same sources are the same version');
  assert.equal(stamp(second), firstStamp);

  // Changed sources are still noticed on this path.
  const third = await start({ packagedSources: otherSources() }, second);
  assert.notEqual(stamp(third), firstStamp);
  assert.equal(third.rebuilds(), 1);
  assert.deepEqual(await third.hooks.db.getCosmeticRules('second.example'), ['.second-ad']);
  third.teardown();
});

test('a record that is not a digest is not believed', async () => {
  const plain = await start(WITHOUT_RECORD);
  const expected = stamp(plain);
  plain.teardown();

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
    assert.equal(stamp(worker), expected, `${what}: the version is the one hashing the sources gives`);
    assert.deepEqual(await worker.hooks.db.getCosmeticRules('example.com'), ['.site-ad'], `${what}: the index is built`);
    worker.teardown();
  }
});

test('the update that brings the record rebuilds once, and the start after it is quiet', async () => {
  // The profile of the release before: stamped by hashing the sources.
  const before = await start(WITHOUT_RECORD);
  const oldStamp = stamp(before);

  // The same sources, now shipped with their record.
  const updated = await start(WITH_RECORD, before);
  const newStamp = stamp(updated);
  assert.notEqual(newStamp, oldStamp, 'the version is computed another way, so it changes once');
  assert.equal(updated.rebuilds(), 1, 'which costs the one rebuild every update costs');
  assert.deepEqual(await updated.hooks.db.getCosmeticRules('example.com'), ['.site-ad']);

  const next = await start(WITH_RECORD, updated);
  assert.equal(next.rebuilds(), 0);
  assert.equal(sourceFetches(next), 0);
  assert.equal(stamp(next), newStamp);
  next.teardown();
});
