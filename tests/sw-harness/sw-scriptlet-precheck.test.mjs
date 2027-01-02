/**
 * The scriptlet pre-check: does a frame's hostname need an IndexedDB lookup?
 *
 * `getScriptletRulesForPage` runs inside GET_INIT_DATA for every frame of
 * every site. Before it reads the scriptlet store it asks the Bloom filter
 * whether the index can hold anything for the host. That question was always
 * answered yes: the filter also holds the empty key, which the index compile
 * adds whenever any generic *cosmetic* selector exists (always), and both the
 * WASM `check_hostname` and the JS walk returned true on it. So every frame,
 * including every third-party frame with no rule anywhere, paid one IndexedDB
 * transaction, and the reply waited for it.
 *
 * The empty key now answers for scriptlets only when the index really holds a
 * scriptlet with no domain, which the worker finds out once per index
 * generation. These tests pin:
 *   - a host nothing is listed for costs no lookup;
 *   - every rule a lookup would have returned is still returned (site rules,
 *     rules on a parent domain, entity rules, a rule keyed on a public suffix);
 *   - a scriptlet with no domain still reaches every host, and the answer
 *     follows the index when it is rebuilt.
 *
 * The fixtures keep clear of example.com and somesite.com, which the built-in
 * filter source has scriptlets for.
 *
 * The JS-fallback tests come first: once a worker in this file has loaded the
 * real WASM core, every later worker has it too (see sw-loader.mjs).
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';

const scriptlet = (name, domains, args = []) => ({ name, domains, args });

/** Filter sources with site, parent, entity and suffix-keyed rules, and no generic scriptlet. */
function sources({ generic = false } = {}) {
  return {
    easylist: {
      cosmetic: {
        // A generic cosmetic selector: this is what puts the empty key in the filter.
        generic: ['.generic-ad'],
        domainSpecific: { 'cosmetic-only.fixture-a.net': ['.site-ad'] },
        exceptions: {},
        genericExcludedDomains: [],
      },
      scriptlets: [
        scriptlet('noeval', ['site.fixture-a.net']),
        scriptlet('set-constant', ['parent.fixture-b.org'], ['adsEnabled', 'false']),
        scriptlet('abort-on-property-read', ['brand.*'], ['_sp_']),
        scriptlet('no-fetch-if', ['github.io'], ['ads']),
        ...(generic ? [scriptlet('hide-window-error', [])] : []),
      ],
    },
  };
}

async function start(options) {
  const worker = await loadServiceWorker({ awaitReady: true, ...options });
  worker.hooks.cancelPendingStatsPersistForTest();
  let lookups = 0;
  const getScriptletRules = worker.hooks.db.getScriptletRules.bind(worker.hooks.db);
  worker.hooks.db.getScriptletRules = async (hostname) => { lookups += 1; return getScriptletRules(hostname); };
  const names = async (hostname) => (await worker.hooks.getScriptletRulesForPage(hostname)).map((rule) => rule.name).sort();
  return Object.assign(worker, { names, lookups: () => lookups, resetLookups: () => { lookups = 0; } });
}

/** The same rules in the layout of a package that has no filter sources. */
function legacyRules({ generic = false } = {}) {
  const { cosmetic, scriptlets } = sources({ generic }).easylist;
  return { cosmetic, scriptlets };
}

const NOTHING_LISTED = [
  'unlisted.example.net', 'www.unlisted.example.net', 'frame.adserver-unlisted.example',
  'other.fixture-a.net', 'fixture-b.org', 'unbranded.co.uk', 'localhost', '192.168.1.20',
];

for (const [path, wasm] of [['JS fallback', null], ['WASM core', 'real']]) {
  test(`${path}: a host nothing is listed for costs no scriptlet lookup`, async () => {
    const worker = await start({ packagedSources: sources(), wasm });

    for (const hostname of NOTHING_LISTED) {
      assert.deepEqual(await worker.names(hostname), [], `${hostname}: nothing to run`);
    }
    // Prior code: one IndexedDB transaction per host here, because the empty
    // key the cosmetic index adds made the filter say yes to everything.
    assert.equal(worker.lookups(), 0, 'and the scriptlet store was not read for any of them');
    worker.teardown();
  });

  test(`${path}: every rule a lookup finds is still found (didn't re-break)`, async () => {
    const worker = await start({ packagedSources: sources(), wasm });

    assert.deepEqual(await worker.names('site.fixture-a.net'), ['noeval'], 'a rule on the host');
    assert.deepEqual(await worker.names('www.parent.fixture-b.org'), ['set-constant'], 'a rule on a parent domain');
    assert.deepEqual(await worker.names('a.b.parent.fixture-b.org'), ['set-constant'], 'two levels down');
    assert.deepEqual(await worker.names('brand.com'), ['abort-on-property-read'], 'an entity rule');
    assert.deepEqual(await worker.names('shop.brand.co.uk'), ['abort-on-property-read'], 'an entity rule under another suffix');
    assert.deepEqual(await worker.names('github.io'), ['no-fetch-if'], 'a rule keyed on a public suffix, on that host');
    assert.deepEqual(await worker.names('someone.github.io'), [], 'which does not reach the sites below it');
    // A host with cosmetic rules only is in the filter: it is looked up, and finds nothing.
    assert.deepEqual(await worker.names('cosmetic-only.fixture-a.net'), []);
    worker.teardown();
  });

  test(`${path}: a scriptlet with no domain still reaches every host`, async () => {
    const worker = await start({ packagedSources: sources({ generic: true }), wasm });

    for (const hostname of NOTHING_LISTED) {
      assert.deepEqual(await worker.names(hostname), ['hide-window-error'], `${hostname}: the generic scriptlet`);
    }
    assert.deepEqual(await worker.names('site.fixture-a.net'), ['hide-window-error', 'noeval'], 'beside the host\'s own');
    worker.teardown();
  });

  test(`${path}: the answer follows the index when it is rebuilt`, async () => {
    const worker = await start({ packagedSources: sources(), wasm });
    assert.deepEqual(await worker.names('unlisted.example.net'), []);

    // A list refresh brings a scriptlet with no domain.
    const withGeneric = sources({ generic: true });
    await worker.hooks.db.putBulkFilterSources(withGeneric);
    await worker.hooks.queueActiveIndexRebuild();
    assert.deepEqual(await worker.names('unlisted.example.net'), ['hide-window-error'],
      'a host that had nothing now gets the generic scriptlet, in the same worker life');

    // And the next refresh takes it away again.
    await worker.hooks.db.putBulkFilterSources(sources());
    await worker.hooks.queueActiveIndexRebuild();
    worker.resetLookups();
    assert.deepEqual(await worker.names('unlisted.example.net'), []);
    assert.equal(worker.lookups(), 0, 'and the store is left alone for such hosts again');
    worker.teardown();
  });

  test(`${path}: while the index is being rebuilt the store is asked, not the memory of it`, async () => {
    const worker = await start({ packagedSources: sources(), wasm });
    assert.deepEqual(await worker.names('unlisted.example.net'), []);
    assert.equal(worker.lookups(), 0);

    // Hold a rebuild open at its first read.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const getAllFilterSources = worker.hooks.db.getAllFilterSources.bind(worker.hooks.db);
    worker.hooks.db.getAllFilterSources = async () => { await gate; return getAllFilterSources(); };
    const rebuild = worker.hooks.queueActiveIndexRebuild();
    assert.equal(worker.hooks.isActiveIndexRebuildInFlight(), true);

    await worker.names('unlisted.example.net');
    assert.equal(worker.lookups(), 1, 'what was learnt about the old index is not trusted during a rebuild');

    release();
    await rebuild;
    worker.hooks.db.getAllFilterSources = getAllFilterSources;
    worker.teardown();
  });
}

// ---------------------------------------------------------------------------
// When the worker cannot know
// ---------------------------------------------------------------------------

test('a failed read of the store is not taken for "no generic scriptlet"', async () => {
  const worker = await start({ packagedSources: sources({ generic: true }) });
  const hasGenericScriptletRules = worker.hooks.db.hasGenericScriptletRules.bind(worker.hooks.db);
  let asked = 0;
  worker.hooks.db.hasGenericScriptletRules = async () => {
    asked += 1;
    if (asked === 1) throw new Error('IndexedDB transaction aborted');
    return hasGenericScriptletRules();
  };

  assert.deepEqual(await worker.names('unlisted.example.net'), ['hide-window-error'],
    'the lookup is made, and finds the generic scriptlet');
  assert.deepEqual(await worker.names('www.unlisted.example.net'), ['hide-window-error']);
  assert.equal(asked, 2, 'and the failure is not remembered as an answer: the next frame asks again');
  await worker.names('frame.adserver-unlisted.example');
  assert.equal(asked, 2, 'an answer is');
  worker.teardown();
});

test('the store is asked once per index, not once per frame', async () => {
  const worker = await start({ packagedSources: sources() });
  let asked = 0;
  const hasGenericScriptletRules = worker.hooks.db.hasGenericScriptletRules.bind(worker.hooks.db);
  worker.hooks.db.hasGenericScriptletRules = async () => { asked += 1; return hasGenericScriptletRules(); };

  // Fifty frames at once, then fifty more.
  await Promise.all(Array.from({ length: 50 }, (_, i) => worker.names(`frame-${i}.unlisted.example.net`)));
  for (let i = 0; i < 50; i++) await worker.names(`later-${i}.unlisted.example.net`);

  assert.equal(asked, 1);
  assert.equal(worker.lookups(), 0);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// A package without filter sources: the rules are indexed by another path
// ---------------------------------------------------------------------------

test('a package without filter sources: hosts with nothing listed cost no lookup, the rest keep their rules', async () => {
  const worker = await start({ legacyRules: legacyRules() });

  for (const hostname of NOTHING_LISTED) assert.deepEqual(await worker.names(hostname), []);
  assert.equal(worker.lookups(), 0);
  assert.deepEqual(await worker.names('site.fixture-a.net'), ['noeval']);
  assert.deepEqual(await worker.names('www.parent.fixture-b.org'), ['set-constant']);
  assert.deepEqual(await worker.names('brand.com'), ['abort-on-property-read']);
  worker.teardown();
});

test('a package without filter sources: a scriptlet with no domain reaches every host, also one that arrives later', async () => {
  const served = legacyRules();
  const worker = await start({ legacyRules: served });
  assert.deepEqual(await worker.names('unlisted.example.net'), [], 'precondition: nothing for this host, and the worker knows it');

  // The same path runs again over rules that now hold a generic scriptlet.
  served.scriptlets.push(scriptlet('hide-window-error', []));
  await worker.hooks.ingestLegacyRules();

  for (const hostname of NOTHING_LISTED) {
    assert.deepEqual(await worker.names(hostname), ['hide-window-error'], `${hostname}: the generic scriptlet`);
  }
  worker.teardown();
});

test('a package without filter sources: while its rules are being indexed the store is asked', async () => {
  const worker = await start({ legacyRules: legacyRules() });
  assert.deepEqual(await worker.names('unlisted.example.net'), []);
  assert.equal(worker.lookups(), 0);

  // Hold the ingest open after it has emptied the store.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const putBulkCosmeticRules = worker.hooks.db.putBulkCosmeticRules.bind(worker.hooks.db);
  worker.hooks.db.putBulkCosmeticRules = async (rules) => { await gate; return putBulkCosmeticRules(rules); };
  const ingest = worker.hooks.ingestLegacyRules();
  await new Promise((resolve) => setTimeout(resolve, 20));

  await worker.names('unlisted.example.net');
  assert.equal(worker.lookups(), 1, 'the filter in memory describes the rules that are being replaced');

  release();
  await ingest;
  worker.hooks.db.putBulkCosmeticRules = putBulkCosmeticRules;
  worker.resetLookups();
  assert.deepEqual(await worker.names('unlisted.example.net'), []);
  assert.equal(worker.lookups(), 0, 'and afterwards the new one is believed again');
  worker.teardown();
});

// ---------------------------------------------------------------------------
// The filter itself: room for a small index, no more than a large one needs
// ---------------------------------------------------------------------------

/**
 * Hostnames nothing lists, each with lookup keys no other has: a real suffix
 * and a registrable name of its own. Hosts under one made-up suffix share a
 * parent key, and then one accidental yes from the filter speaks for all of
 * them.
 */
const unlisted = (count, tag) => Array.from({ length: count },
  (_, i) => `${tag}-${i}-unlisted.${['com', 'net', 'org', 'de'][i % 4]}`);

test('WASM core: a small index gets a filter with room, as the JS fallback always had', async () => {
  const worker = await start({ packagedSources: sources(), wasm: 'real' });

  for (const hostname of unlisted(3000, 'small')) await worker.names(hostname);

  // Prior code sized the WASM filter at ten bits a key and nothing else: under
  // 200 bits for this index, where about one key in a hundred is answered yes
  // by accident. Which hosts those are changes with every key added to a list,
  // and every test on a small index changed with them.
  assert.equal(worker.lookups(), 0, 'no unlisted host is sent to the store');
  worker.teardown();
});

test("WASM core: a large index is still sized by its keys (didn't re-break)", async () => {
  // 20,000 sites with a scriptlet each: 200 Kbit at ten bits a key, three times the floor.
  const big = sources();
  for (let i = 0; i < 20000; i++) big.easylist.scriptlets.push(scriptlet('noeval', [`listed-${i}.fixture-c.com`]));
  const worker = await start({ packagedSources: big, wasm: 'real' });

  for (const hostname of unlisted(5000, 'large')) await worker.names(hostname);

  // Two keys a host (itself and its entity key), each answered yes by accident
  // about once in a hundred at this density: some 2.3 % of hosts. A filter
  // grown past what its keys need would say no to all of them; one too small
  // would let far more through.
  const share = worker.lookups() / 5000;
  assert.ok(share > 0.008 && share < 0.05, `${worker.lookups()} of 5000 unlisted hosts were looked up`);
  for (const i of [0, 1, 9999, 19999]) {
    assert.deepEqual(await worker.names(`listed-${i}.fixture-c.com`), ['noeval'], 'and no listed host is missed');
  }
  worker.teardown();
});

// ---------------------------------------------------------------------------
// What the worker remembers of the store, against a store that is being written
// ---------------------------------------------------------------------------

const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

test('a rebuild that outlives the stall timer is not taken for a finished one', async () => {
  const worker = await start({ packagedSources: sources() });
  const db = worker.hooks.db;
  assert.deepEqual(await worker.names('unlisted.example.net'), [], 'precondition: nothing for this host, and the worker knows it');

  // The next index has a scriptlet for every host. Its rebuild hangs at its first read...
  await db.putBulkFilterSources(sources({ generic: true }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const getAllFilterSources = db.getAllFilterSources.bind(db);
  db.getAllFilterSources = async () => { await gate; return getAllFilterSources(); };
  const stallMs = worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS;
  worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS = 10;
  const rebuild = worker.hooks.queueActiveIndexRebuild();
  worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS = stallMs;
  // ...until the stall timer stops waiting for it (§5.4) and the worker counts it as over.
  for (let i = 0; i < 400 && worker.hooks.isActiveIndexRebuildInFlight(); i++) await pause();
  assert.equal(worker.hooks.isActiveIndexRebuildInFlight(), false, 'precondition: the stall timer fired');

  // A frame in that window. Prior code asked the store about the old index
  // here and kept "no scriptlet for every host" as the answer for the new one.
  worker.resetLookups();
  await worker.names('unlisted.example.net');
  assert.equal(worker.lookups(), 1, 'the store is asked for as long as the rebuild may still be writing');

  // The rebuild comes back to life and finishes. One that stalled is followed
  // by another (it may have finished after a newer one): wait for that too.
  release();
  await rebuild;
  db.getAllFilterSources = getAllFilterSources;
  for (let i = 0; i < 400 && (i < 5 || worker.hooks.isActiveIndexRebuildInFlight()); i++) await pause();

  assert.deepEqual(await worker.names('unlisted.example.net'), ['hide-window-error'],
    'the scriptlet the new index has for every host reaches this one');
  assert.deepEqual(await worker.names('www.unlisted.example.net'), ['hide-window-error']);
  worker.teardown();
});

test('an answer that was still out when a rebuild began is neither believed nor kept', async () => {
  const worker = await start({ packagedSources: sources() });
  const db = worker.hooks.db;
  // Hold the worker's question to the store after the store has answered it.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const hasGenericScriptletRules = db.hasGenericScriptletRules.bind(db);
  let asked = 0;
  db.hasGenericScriptletRules = async () => {
    asked += 1;
    const answer = await hasGenericScriptletRules();
    if (asked === 1) await gate;
    return answer;
  };

  const early = worker.names('unlisted.example.net'); // asks the old index: "none"
  for (let i = 0; i < 400 && asked === 0; i++) await pause(1);
  assert.equal(asked, 1, 'precondition: the question is out');

  // A whole rebuild starts and finishes before that answer arrives.
  await db.putBulkFilterSources(sources({ generic: true }));
  await worker.hooks.queueActiveIndexRebuild();
  release();

  assert.deepEqual(await early, ['hide-window-error'], 'the frame that asked is answered from the store, not from the old "none"');
  assert.deepEqual(await worker.names('other.fixture-a.net'), ['hide-window-error'], 'and the old answer was not kept for the next frame');
  assert.equal(asked, 2, 'which asked again');
  worker.teardown();
});

test('a stalled rebuild that finishes after a newer one does not leave its own index behind', async () => {
  const worker = await start({ packagedSources: sources() });
  const db = worker.hooks.db;

  // Rebuild A hangs at its scriptlet write...
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const putBulkScriptletRules = db.putBulkScriptletRules.bind(db);
  let writes = 0;
  db.putBulkScriptletRules = async (rules) => {
    writes += 1;
    if (writes === 1) await gate;
    return putBulkScriptletRules(rules);
  };
  const stallMs = worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS;
  worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS = 10;
  const rebuildA = worker.hooks.queueActiveIndexRebuild();
  worker.hooks.CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS = stallMs;
  for (let i = 0; i < 400 && worker.hooks.isActiveIndexRebuildInFlight(); i++) await pause();
  // ...the stall timer lets the chain go on, and rebuild B takes in a list with a rule for a new site.
  const newer = sources();
  newer.easylist.scriptlets.push(scriptlet('noeval', ['new-site.fixture-d.net']));
  await db.putBulkFilterSources(newer);
  await worker.hooks.queueActiveIndexRebuild();
  // A comes back and finishes last: what it writes, and its filter, are from the older list.
  release();
  await rebuildA;
  for (let i = 0; i < 400 && (i < 5 || worker.hooks.isActiveIndexRebuildInFlight()); i++) await pause();
  db.putBulkScriptletRules = putBulkScriptletRules;

  // Prior code: the store held the new site's rule, and the filter, A's, did not know the site.
  assert.deepEqual(await worker.names('new-site.fixture-d.net'), ['noeval']);
  assert.deepEqual(await worker.names('site.fixture-a.net'), ['noeval'], 'and what was listed before is there, once');
  worker.teardown();
});

test('the floor holds on the other two ways a filter is built', async () => {
  // A package without filter sources: the older ingest.
  const ingested = await start({ legacyRules: legacyRules(), wasm: 'real' });
  for (const hostname of unlisted(3000, 'ingest')) await ingested.names(hostname);
  assert.equal(ingested.lookups(), 0, 'the older ingest path');
  ingested.teardown();

  // A rebuild that finds its filter too full and builds a larger one.
  const worker = await start({ packagedSources: sources(), wasm: 'real' });
  const threshold = worker.hooks.CONFIG.BLOOM_FILL_THRESHOLD;
  worker.hooks.CONFIG.BLOOM_FILL_THRESHOLD = 0; // any filter counts as full
  await worker.hooks.queueActiveIndexRebuild();
  worker.hooks.CONFIG.BLOOM_FILL_THRESHOLD = threshold;
  worker.resetLookups();
  for (const hostname of unlisted(3000, 'grown')) await worker.names(hostname);
  assert.equal(worker.lookups(), 0, 'the larger filter of a saturated rebuild');
  assert.deepEqual(await worker.names('site.fixture-a.net'), ['noeval']);
  worker.teardown();
});

test('a rebuild that fails is a writer that has finished', async () => {
  const worker = await start({ packagedSources: sources() });
  const db = worker.hooks.db;
  const clearActiveRules = db.clearActiveRules.bind(db);
  db.clearActiveRules = async () => { throw new Error('IndexedDB transaction aborted'); };
  await assert.rejects(worker.hooks.queueActiveIndexRebuild(), /transaction aborted/);
  db.clearActiveRules = clearActiveRules;

  worker.resetLookups();
  for (const hostname of NOTHING_LISTED) assert.deepEqual(await worker.names(hostname), []);
  assert.equal(worker.lookups(), 0, 'the store is not asked for every host from then on');
  assert.deepEqual(await worker.names('site.fixture-a.net'), ['noeval'], 'and the index it did not get to replace still answers');
  worker.teardown();
});
