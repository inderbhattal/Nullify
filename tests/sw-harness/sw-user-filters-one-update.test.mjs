/**
 * `userFiltersOneUpdate` — the user's network rules are replaced by one
 * `updateDynamicRules` call in place of a removal followed by one add for
 * every fifty rules.
 *
 * Fewer calls is the smaller half. One call is applied whole or not at all,
 * and the steps are not: a worker that is stopped between them leaves the
 * user without their network rules, and where the text that was being applied
 * is the text already marked as applied, nothing ever puts them back. The
 * first tests below show that with the flag off, as it is today; the ones
 * after them show that the one call cannot leave it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { makeChromeStub } from './chrome-stub.mjs';
import { loadServiceWorker } from './sw-loader.mjs';

const ON = { userFiltersOneUpdate: true };
const USER_START = 900_000;
const ALLOWLIST_START = 990_000;
const network = (count, tag = 'ads') => Array.from({ length: count }, (_, i) => `||${tag}-${i}.example.net^`).join('\n');
const userRules = (chrome) => [...chrome.declarativeNetRequest._dynamic.values()]
  .filter((rule) => rule.id >= USER_START && rule.id < ALLOWLIST_START);
const hostsOf = (chrome) => userRules(chrome).map((rule) => rule.condition.urlFilter).sort();
const updates = (chrome, from = 0) => chrome.calls.entries.slice(from).filter((c) => c.api === 'dnr.updateDynamicRules')
  .map((c) => ({ remove: c.removeRuleIds.length, add: c.addRuleCount }));

async function life(stub, { flags = ON, idb = null, userFilters = undefined, userFiltersApplied = undefined } = {}) {
  const data = stub.storage.local._data();
  const w = await loadServiceWorker({
    stub, idb, awaitReady: true,
    seed: {
      featureFlags: flags ?? undefined,
      ...(userFilters === undefined ? {} : { userFilters }),
      ...(userFiltersApplied === undefined ? {} : { userFiltersApplied }),
      ...(data.settings ? { settings: data.settings } : {}),
    },
  });
  await w.hooks.whenBackgroundSetupDone();
  w.end = () => { w.hooks.cancelPendingStatsPersistForTest(); w.teardown(); };
  return w;
}
const save = (chrome, text) => chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: text } });

/**
 * `promise`, or a failure after `ms`. A worker that makes fewer calls than a
 * test waits for must fail that test, not hang it.
 */
function within(promise, what, ms = 3000) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} never came`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Stop the worker at its `n`th write of dynamic rules from now: that call and
 * everything after it never reaches Chrome, which is what a stopped worker's
 * pending work amounts to. Returns a promise for the moment it happens, and a
 * function that puts the stub's own method back.
 */
function stopAtUpdate(chrome, n) {
  const dnr = chrome.declarativeNetRequest;
  const own = dnr.updateDynamicRules;
  let seen = 0;
  let reached;
  const stopped = new Promise((resolve) => { reached = resolve; });
  dnr.updateDynamicRules = (options) => {
    seen += 1;
    if (seen < n) return own.call(dnr, options);
    reached();
    return new Promise(() => { }); // never answered
  };
  return { stopped, restore: () => { dnr.updateDynamicRules = own; } };
}

// ---------------------------------------------------------------------------
// The calls
// ---------------------------------------------------------------------------

test('flag off: a hundred network rules are applied as a removal and two adds of fifty', async () => {
  const w = await life(makeChromeStub(), { flags: null });
  await save(w.chrome, network(100, 'old'));
  const from = w.chrome.calls.entries.length;
  const reply = await save(w.chrome, network(100));
  assert.deepEqual(updates(w.chrome, from), [{ remove: 100, add: 0 }, { remove: 0, add: 50 }, { remove: 0, add: 50 }]);
  assert.equal(reply.network, 100);
  w.end();
});

test('flag on: the same hundred are applied by one call that removes the old and adds the new', async () => {
  const w = await life(makeChromeStub());
  await save(w.chrome, network(100, 'old'));
  const from = w.chrome.calls.entries.length;
  const reply = await save(w.chrome, network(100));
  assert.deepEqual(updates(w.chrome, from), [{ remove: 100, add: 100 }]);
  assert.equal(reply.network, 100);
  assert.equal(userRules(w.chrome).length, 100);
  assert.ok(hostsOf(w.chrome).every((filter) => filter.includes('ads-')), 'the old rules are gone and the new ones are live');
  w.end();
});

test('flag on or off, the rules that end up live and the reply are the same', async () => {
  const text = [network(120), 'site.example##.promo', '@@||cdn.example.org^', '||ütf.example^', '/ads\\/(?=x)/'].join('\n');
  const results = [];
  for (const flags of [null, ON]) {
    const w = await life(makeChromeStub(), { flags });
    const reply = await save(w.chrome, text);
    results.push({ reply, rules: userRules(w.chrome).map((rule) => JSON.stringify(rule)).sort() });
    w.end();
  }
  assert.deepEqual(results[1].reply, results[0].reply);
  assert.deepEqual(results[1].rules, results[0].rules);
  assert.ok(results[0].rules.length >= 121, 'precondition: the text compiled to rules');
});

test('flag on: a text with no network line, and none before it, makes no call (it was an empty removal)', async () => {
  const off = await life(makeChromeStub(), { flags: null });
  let from = off.chrome.calls.entries.length;
  await save(off.chrome, 'site.example##.promo');
  assert.deepEqual(updates(off.chrome, from), [{ remove: 0, add: 0 }], 'flag off: the empty removal is still sent');
  off.end();

  const on = await life(makeChromeStub());
  from = on.chrome.calls.entries.length;
  const reply = await save(on.chrome, 'site.example##.promo');
  assert.deepEqual(updates(on.chrome, from), []);
  assert.equal(reply.cosmetic, 1);
  // Rules that exist are still removed when the last network line goes.
  await save(on.chrome, network(3));
  from = on.chrome.calls.entries.length;
  await save(on.chrome, 'site.example##.promo');
  assert.deepEqual(updates(on.chrome, from), [{ remove: 3, add: 0 }]);
  assert.equal(userRules(on.chrome).length, 0);
  on.end();
});

// ---------------------------------------------------------------------------
// What a stopped worker leaves behind
// ---------------------------------------------------------------------------

test('flag off: a worker stopped after the removal leaves no user rule, and a re-save of unchanged text is never put right', async () => {
  const stub = makeChromeStub();
  const text = network(100);
  const first = await life(stub, { flags: null });
  await save(stub, text);
  assert.equal(userRules(stub).length, 100);

  // The same text saved again; the worker is stopped before its second call.
  const { stopped, restore } = stopAtUpdate(stub, 2);
  void save(stub, text); // never answered: the worker is stopped under it
  await within(stopped, 'the write the worker is stopped at');
  assert.equal(userRules(stub).length, 0, 'the removal landed; the adds never will');
  first.end();
  restore();

  // The next worker: the text is what the marker says was applied, so nothing applies again.
  const next = await life(stub, { flags: null, idb: first.idb });
  assert.equal(stub.storage.local._data().userFilters, text);
  assert.equal(stub.storage.local._data().userFiltersApplied, text);
  assert.equal(userRules(stub).length, 0, 'the user\'s hundred rules are gone, and stay gone');
  next.end();
});

test('flag off: stopped between the adds, half of the rules are live', async () => {
  const stub = makeChromeStub();
  const first = await life(stub, { flags: null });
  const { stopped, restore } = stopAtUpdate(stub, 3);
  void save(stub, network(100)); // never answered
  await within(stopped, 'the write the worker is stopped at');
  assert.equal(userRules(stub).length, 50);
  first.end();
  restore();
});

test('flag on: stopped before Chrome has the call, the old rules are all live; a re-save of unchanged text loses nothing', async () => {
  const stub = makeChromeStub();
  const text = network(100);
  const first = await life(stub);
  await save(stub, text);
  const before = hostsOf(stub);

  const { stopped, restore } = stopAtUpdate(stub, 1);
  void save(stub, text); // never answered
  await within(stopped, 'the write the worker is stopped at');
  assert.deepEqual(hostsOf(stub), before, 'nothing was removed');
  first.end();
  restore();

  const next = await life(stub, { idb: first.idb });
  assert.deepEqual(hostsOf(stub), before);
  next.end();
});

test('flag on: stopped before Chrome has the call with a changed text, the old rules stay until the next worker applies the new', async () => {
  const stub = makeChromeStub();
  const first = await life(stub);
  await save(stub, network(100, 'old'));
  const old = hostsOf(stub);

  const { stopped, restore } = stopAtUpdate(stub, 1);
  void save(stub, network(60, 'new')); // never answered
  await within(stopped, 'the write the worker is stopped at');
  assert.deepEqual(hostsOf(stub), old, 'the old hundred are still what blocks');
  first.end();
  restore();

  const next = await life(stub, { idb: first.idb });
  assert.equal(userRules(stub).length, 60, 'the marker was not the text, so the next worker applied it');
  assert.ok(hostsOf(stub).every((filter) => filter.includes('new-')));
  next.end();
});

test('flag on: stopped right after Chrome took the call, the new rules are all live and the next worker finishes the apply', async () => {
  const stub = makeChromeStub();
  const first = await life(stub);
  await save(stub, network(100, 'old'));

  // Chrome applies the call; the worker is stopped before it hears back.
  const dnr = stub.declarativeNetRequest;
  const own = dnr.updateDynamicRules;
  let reached;
  const stopped = new Promise((resolve) => { reached = resolve; });
  dnr.updateDynamicRules = async (options) => {
    await own.call(dnr, options);
    reached();
    return new Promise(() => { });
  };
  void save(stub, `${network(60, 'new')}\nsite.example##.promo`); // never answered
  await within(stopped, 'the write the worker is stopped at');
  assert.equal(userRules(stub).length, 60);
  assert.ok(hostsOf(stub).every((filter) => filter.includes('new-')), 'all of the new, none of the old');
  first.end();
  dnr.updateDynamicRules = own;

  const next = await life(stub, { idb: first.idb });
  assert.equal(userRules(stub).length, 60);
  assert.equal(stub.storage.local._data().userFiltersApplied, stub.storage.local._data().userFilters, 'and the rest of the apply was done');
  assert.deepEqual(Object.keys(stub.storage.local._data().userCosmeticRules.domainSpecific), ['site.example']);
  next.end();
});

// ---------------------------------------------------------------------------
// A batch Chrome refuses
// ---------------------------------------------------------------------------

test('flag on: a rule Chrome refuses takes nothing down with it, and is found and reported as before', async () => {
  const results = [];
  for (const flags of [null, ON]) {
    const stub = makeChromeStub();
    const w = await life(stub, { flags });
    await save(stub, network(100, 'old'));
    // A rule the preflight cannot vet and Chrome will not take.
    const dnr = stub.declarativeNetRequest;
    const own = dnr.updateDynamicRules;
    dnr.updateDynamicRules = async (options) => {
      const bad = (options.addRules || []).find((rule) => rule.condition?.urlFilter?.includes('refused-by-chrome'));
      if (bad) {
        stub.calls.push({ api: 'dnr.updateDynamicRules', removeRuleIds: options.removeRuleIds || [], addRuleCount: options.addRules.length, refused: true });
        throw new Error(`Rule with id ${bad.id} is invalid`);
      }
      return own.call(dnr, options);
    };
    const from = stub.calls.entries.length;
    const reply = await save(stub, `${network(70)}\n||refused-by-chrome.example^\n${network(40, 'more')}`);
    results.push({ reply, rules: hostsOf(stub), calls: stub.calls.entries.slice(from).filter((c) => c.api === 'dnr.updateDynamicRules') });
    w.end();
  }
  const [off, on] = results;
  assert.deepEqual(on.reply, off.reply, 'the reply names the same rule for the same reason');
  assert.deepEqual(on.rules, off.rules);
  assert.equal(on.rules.length, 110);
  assert.equal(on.reply.skippedNetwork, 1);
  assert.equal(on.calls[0].refused, true, 'the one call was refused');
  assert.equal(on.calls[0].addRuleCount, 111);
  assert.deepEqual(on.calls.slice(1).map((c) => [c.removeRuleIds.length, c.addRuleCount, Boolean(c.refused)]),
    off.calls.map((c) => [c.removeRuleIds.length, c.addRuleCount, Boolean(c.refused)]),
    'and after it the steps are exactly the flag-off ones');
});

test('flag on: no room left for the batch is handled as before, with the rules that fit', async () => {
  const results = [];
  for (const flags of [null, ON]) {
    const stub = makeChromeStub();
    const w = await life(stub, { flags });
    const dnr = stub.declarativeNetRequest;
    const own = dnr.updateDynamicRules;
    dnr.updateDynamicRules = async (options) => {
      const adds = options.addRules || [];
      const removing = new Set(options.removeRuleIds || []);
      const after = [...dnr._dynamic.keys()].filter((id) => id >= USER_START && id < ALLOWLIST_START && !removing.has(id)).length + adds.length;
      if (after > 120) throw new Error('Dynamic rule count exceeded.');
      return own.call(dnr, options);
    };
    const reply = await save(stub, network(200));
    results.push({ reply, live: userRules(stub).length });
    w.end();
  }
  assert.deepEqual(results[1], results[0]);
  assert.equal(results[0].live, 100, 'two chunks of fifty fit; the third did not');
});

// ---------------------------------------------------------------------------
// One line appended (the element picker's path)
// ---------------------------------------------------------------------------

test('flag on: a network line appended to the filters is reported as applied, as it is with the flag off', async () => {
  // The append path says whether the appended line itself went live, from
  // the ids that were applied. With one call those ids are all of them.
  const replies = [];
  for (const flags of [null, ON]) {
    const w = await life(makeChromeStub(), { flags });
    await save(w.chrome, network(60));
    const from = w.chrome.calls.entries.length;
    const reply = await w.hooks.appendUserFilterLine('||appended-by-the-picker.example^');
    replies.push(reply);
    assert.equal(reply.network, 61);
    assert.equal(reply.skippedNetwork, 0);
    assert.deepEqual(reply.skippedRules, [], 'the appended line is not reported as left out');
    assert.equal(hostsOf(w.chrome).includes('||appended-by-the-picker.example^'), true);
    if (flags) assert.deepEqual(updates(w.chrome, from), [{ remove: 60, add: 61 }]);
    w.end();
  }
  assert.deepEqual(replies[1], replies[0]);
});

test('flag on: an appended line that Chrome refuses is reported with its own text, as it is with the flag off', async () => {
  const replies = [];
  for (const flags of [null, ON]) {
    const stub = makeChromeStub();
    const w = await life(stub, { flags });
    await save(stub, network(10));
    const dnr = stub.declarativeNetRequest;
    const own = dnr.updateDynamicRules;
    dnr.updateDynamicRules = async (options) => {
      const bad = (options.addRules || []).find((rule) => rule.condition?.urlFilter?.includes('refused-by-chrome'));
      if (bad) throw new Error(`Rule with id ${bad.id} is invalid`);
      return own.call(dnr, options);
    };
    replies.push(await w.hooks.appendUserFilterLine('||refused-by-chrome.example^'));
    assert.equal(userRules(stub).length, 10, 'the ten that were live still are');
    w.end();
  }
  assert.deepEqual(replies[1], replies[0]);
  assert.equal(replies[1].skippedRules.some((entry) => entry.line === '||refused-by-chrome.example^'), true);
});
