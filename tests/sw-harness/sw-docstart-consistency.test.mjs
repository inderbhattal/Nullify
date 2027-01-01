/**
 * `docStartScriptlets` — the worker, the registrations and the page must not
 * disagree about which way a frame gets its scriptlets.
 *
 * The worker's own injection (five `executeScript` calls into the boot-key
 * bundle) has a double-execution guard of its own. A boot that is registered
 * in the page has another. A scriptlet that a table ran through the boot and
 * that the worker then injects as well has run twice: two clicks, a timer
 * adjusted twice. So:
 *
 *   - the worker injects a frame itself only when no boot can have run a
 *     table there. Which path it takes follows what is registered, not the
 *     flag alone: a flag whose key was removed, a storage read that failed,
 *     a page that loaded before a switch-off was cleaned up;
 *   - when the fallback does run after a table has, the frame says exactly
 *     what ran, and the worker leaves that out;
 *   - what the worker does inject is a name and its arguments, never the
 *     stored rule.
 *
 * The factory's side of this is in scriptlet-registration.test.mjs, the
 * page's in src/scriptlets/channel-invariant.test.mjs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SCRIPTLET_BOOT_SCRIPT_ID,
  SCRIPTLET_RELAY_SCRIPT_ID,
  SCRIPTLET_TABLE_STAMP_ID,
} from '../../src/background/scriptlet-registration.js';
import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const PAIR = [SCRIPTLET_BOOT_SCRIPT_ID, SCRIPTLET_RELAY_SCRIPT_ID];
const FLAG_ON = { featureFlags: { docStartScriptlets: true } };
const FLAG_OFF = { featureFlags: { docStartScriptlets: false } };

const rule = (name, args = [], domains = ['example.com']) => ({ name, domains, args, excludedDomains: [] });
const NOEVAL = rule('noeval');
const SET = rule('set-constant', ['adsEnabled', 'false'], ['example.com', 'bank.example']);
const AOPR = rule('aopr', ['_sp_']);
const RULES = [NOEVAL, SET, AOPR];

const contentSender = (url = 'https://example.com/page', frameId = 0, tabId = 7) =>
  ({ url, tab: { id: tabId, url }, frameId });
const getInitData = (chrome, sender = contentSender()) =>
  chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'example.com' } }, sender);
const undelivered = (chrome, payload = { hostname: 'example.com' }, sender = contentSender()) =>
  chrome.runtime.sendMessage({ type: 'SCRIPTLETS_UNDELIVERED', payload }, sender);

/** Answer `executeScript` like a page the boot-key bundle is not loaded in yet. */
function scriptPageAnswers(chrome) {
  const injections = [];
  const logCall = chrome.scripting.executeScript;
  let registryChecks = 0;
  chrome.scripting.executeScript = async (injection) => {
    await logCall(injection);
    injections.push(injection);
    const name = injection.func?.name;
    let result = null;
    if (name === 'verifyScriptletRegistry') result = ++registryChecks % 2 === 0;
    else if (name === 'seedBootKey') result = true;
    return [{ result, frameId: injection.target.frameIds?.[0] ?? 0 }];
  };
  return injections;
}
const injected = (injections) => injections
  .filter((injection) => injection.func?.name === 'executeScriptlets')
  .map((injection) => injection.args[1]);
const pairCount = (chrome) => PAIR.filter((id) => chrome.scripting._registered.has(id)).length;
const apis = (chrome, prefix) => chrome.calls.filter((call) => call.api.startsWith(prefix)).map((call) => call.api);

async function life(previous, seed) {
  if (previous) {
    previous.hooks.cancelPendingStatsPersistForTest();
    previous.teardown();
  }
  const loaded = await loadServiceWorker({
    awaitReady: true,
    ...(previous ? { stub: previous.chrome, idb: previous.idb } : {}),
    seed: { userScriptletRules: RULES, ...seed },
  });
  await loaded.hooks.whenScriptletRegistrationSettled();
  return loaded;
}
const done = ({ hooks, teardown }) => { hooks.cancelPendingStatsPersistForTest(); teardown(); };

// ---------------------------------------------------------------------------
// Which path a worker takes follows what is registered
// ---------------------------------------------------------------------------

test('the flag\'s key is removed after a flag-on life: the worker cleans up and never injects beside a live boot', async () => {
  const first = await life(null, FLAG_ON);
  assert.equal(pairCount(first.chrome), 2);
  assert.equal(first.hooks.getDocStartRecord().pair, true, 'on record, as it was before it was registered');

  // The key goes (a tester tidying up in the console). The pair does not.
  await first.chrome.storage.local.remove('featureFlags');
  const second = await life(first, {});
  assert.equal(second.hooks.isFeatureEnabled('docStartScriptlets'), false);
  assert.equal(pairCount(second.chrome), 0, 'cleaned up, though no flag says so any more');

  // A page that loaded before that clean-up still holds the boot, and a table
  // may have run there. This worker life must not inject it as well.
  const injections = scriptPageAnswers(second.chrome);
  const reply = await getInitData(second.chrome);
  assert.equal(reply.scriptlets, '[["noeval",[]],["set-constant",["adsEnabled","false"]],["aopr",["_sp_"]]]');
  assert.equal(injections.length, 0, 'handed over, not injected');
  // A page with no boot says so, and is injected then.
  assert.deepEqual(await undelivered(second.chrome), { ok: true });
  assert.equal(injected(injections).length, 1);

  // The life after that is a user who never enabled the flag.
  const third = await life(second, {});
  third.chrome.calls.clear();
  const again = scriptPageAnswers(third.chrome);
  const plain = await getInitData(third.chrome);
  assert.equal('scriptlets' in plain, false);
  assert.equal(injected(again).length, 1, 'the old way');
  assert.deepEqual(await undelivered(third.chrome), { ok: false });
  assert.deepEqual(apis(third.chrome, 'scripting.').filter((api) => api !== 'scripting.executeScript'), [],
    'and not one call about the pair');
  done(third);
});

test('a page that loads between the switch-off and the unregister is not injected beside its boot', async () => {
  const first = await life(null, FLAG_ON);
  const second = await life(first, FLAG_OFF);
  assert.equal(pairCount(second.chrome), 0);

  const injections = scriptPageAnswers(second.chrome);
  const reply = await getInitData(second.chrome);
  assert.equal(typeof reply.scriptlets, 'string', 'this worker life keeps handing over');
  assert.equal(injections.length, 0);
  done(second);
});

test('flags and record unreadable for one worker life: the worker asks Chrome what is registered', async () => {
  const first = await life(null, FLAG_ON);
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();

  // Every read that carries the flags fails in this life, the retry included.
  const { chrome } = first;
  const realGet = chrome.storage.local.get;
  chrome.storage.local.get = (keys, cb) => {
    const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(keys || {}));
    if (list.includes('featureFlags')) chrome.storage.local._failNextRead((wanted) => wanted.includes('featureFlags'));
    return realGet(keys, cb);
  };
  const second = await loadServiceWorker({ awaitReady: true, stub: chrome, idb: first.idb, seed: { userScriptletRules: RULES, ...FLAG_ON } });
  assert.equal(second.hooks.isFeatureEnabled('docStartScriptlets'), false, 'the flag reads as its default');
  assert.equal(second.hooks.getDocStartRecord(), undefined, 'and the record is not known');
  assert.equal(pairCount(chrome), 2, 'nothing is cleaned up on a guess');

  chrome.calls.clear();
  const injections = scriptPageAnswers(chrome);
  const reply = await getInitData(chrome);
  assert.equal(typeof reply.scriptlets, 'string', 'the pair is registered, so the frame may hold a boot');
  assert.equal(injections.length, 0);
  assert.deepEqual(apis(chrome, 'scripting.'), ['scripting.getRegisteredContentScripts'], 'learned from Chrome, once');
  await getInitData(chrome);
  assert.deepEqual(apis(chrome, 'scripting.'), ['scripting.getRegisteredContentScripts']);
  chrome.storage.local.get = realGet;
  done(second);
});

test('the same unreadable life with nothing registered injects the old way', async () => {
  const stub = (await import('./chrome-stub.mjs')).makeChromeStub();
  const realGet = stub.storage.local.get;
  stub.storage.local.get = (keys, cb) => {
    const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(keys || {}));
    if (list.includes('featureFlags')) stub.storage.local._failNextRead((wanted) => wanted.includes('featureFlags'));
    return realGet(keys, cb);
  };
  const loaded = await loadServiceWorker({ awaitReady: true, stub, seed: { userScriptletRules: RULES } });
  const injections = scriptPageAnswers(stub);
  const reply = await getInitData(stub);
  assert.equal('scriptlets' in reply, false);
  assert.equal(injected(injections).length, 1);
  stub.storage.local.get = realGet;
  done(loaded);
});

// ---------------------------------------------------------------------------
// The fallback after a table has run
// ---------------------------------------------------------------------------

test('the fallback leaves out exactly what the frame\'s boot says it ran', async () => {
  const loaded = await life(null, FLAG_ON);
  const { chrome } = loaded;
  const injections = scriptPageAnswers(chrome);

  // The tables ran noeval and aopr at document_start; then the page called
  // document.open() and the relay's delivery found nobody.
  const reply = await undelivered(chrome, {
    hostname: 'example.com',
    ran: ['[["noeval",[]]]', '[["aopr",["_sp_"]]]'],
  });
  assert.deepEqual(reply, { ok: true });
  assert.deepEqual(injected(injections), [[{ name: 'set-constant', args: ['adsEnabled', 'false'] }]],
    'the one spec that had not run, once');
  done(loaded);
});

test('everything ran early: the fallback injects nothing at all', async () => {
  const loaded = await life(null, FLAG_ON);
  const injections = scriptPageAnswers(loaded.chrome);
  const all = '[["noeval",[]],["set-constant",["adsEnabled","false"]],["aopr",["_sp_"]]]';
  assert.deepEqual(await undelivered(loaded.chrome, { hostname: 'example.com', ran: [all] }), { ok: true });
  assert.equal(injections.length, 0, 'not even the bundle is loaded');
  done(loaded);
});

test('a report that does not know what ran: nothing is injected, rather than something twice', async () => {
  const loaded = await life(null, FLAG_ON);
  const injections = scriptPageAnswers(loaded.chrome);
  assert.deepEqual(await undelivered(loaded.chrome, { hostname: 'example.com', ranUnknown: true }), { ok: true });
  assert.equal(injections.length, 0);
  done(loaded);
});

test('what a renderer says ran can only take specs away: it adds nothing and names no other frame', async () => {
  const loaded = await life(null, FLAG_ON);
  const { chrome } = loaded;
  const workerList = [
    { name: 'noeval', args: [] },
    { name: 'set-constant', args: ['adsEnabled', 'false'] },
    { name: 'aopr', args: ['_sp_'] },
  ];
  const hostile = [
    ['[["trusted-set-constant",["x","1"]],["noeval",["extra"]]]'], // specs the worker never listed
    ['not json', '{"name":"noeval"}', '[["noeval"]]', '[[7,[]]]', '[null]'], // nothing readable
    [{ name: 'noeval', args: [] }, 7, null], // not strings
    Array.from({ length: 33 }, () => '[["noeval",[]]]'), // more entries than a relay carries
    [`[["${'x'.repeat(262144)}",[]]]`], // more text than a relay carries
    'noeval',
    { 0: '[["noeval",[]]]', length: 1 },
  ];
  for (const ran of hostile) {
    const injections = scriptPageAnswers(chrome);
    assert.deepEqual(await undelivered(chrome, { hostname: 'example.com', ran }), { ok: true });
    assert.deepEqual(injected(injections), [workerList], `the worker's own list, whole: ${JSON.stringify(ran).slice(0, 60)}`);
    for (const injection of injections) assert.deepEqual(injection.target, { tabId: 7, frameIds: [0] });
  }

  // The only effect a well-formed list has is fewer specs in the sender's own frame.
  const injections = scriptPageAnswers(chrome);
  await undelivered(chrome, { hostname: 'example.com', ran: ['[["noeval",[]],["trusted-set-constant",["x","1"]]]'] });
  assert.deepEqual(injected(injections), [workerList.slice(1)]);
  done(loaded);
});

// ---------------------------------------------------------------------------
// What the injection hands the page
// ---------------------------------------------------------------------------

test('the injection hands the page a name and its arguments, never the stored rule', async () => {
  const loaded = await life(null, {});
  const { chrome, hooks } = loaded;
  const injections = scriptPageAnswers(chrome);
  await getInitData(chrome);

  const [specs] = injected(injections);
  assert.deepEqual(specs, [
    { name: 'noeval', args: [] },
    { name: 'set-constant', args: ['adsEnabled', 'false'] },
    { name: 'aopr', args: ['_sp_'] },
  ]);
  assert.doesNotMatch(JSON.stringify(injections.map((injection) => injection.args)), /bank\.example|domains|excludedDomains/,
    'a page must not learn which other sites the user has rules for');

  // The injected functions run in the page's world. A page that replaced the
  // array iterator, `includes` or `every` must neither be handed a spec by
  // them nor be able to stop them.
  const iterator = Array.prototype[Symbol.iterator];
  const { includes, every } = Array.prototype;
  const seen = [];
  const ran = [];
  const key = '__n_' + 'a'.repeat(32);
  try {
    Object.defineProperty(globalThis, key, {
      value: Object.freeze({ run: (name, args) => { ran.push([name, args]); }, getUnknownScriptlets: () => ({}) }),
      configurable: true,
    });
    Array.prototype[Symbol.iterator] = function spy() { seen.push(this); throw new Error('the page\'s iterator'); };
    Array.prototype.includes = function spy() { seen.push(this); return false; };
    Array.prototype.every = function spy() { seen.push(this); return false; };
    globalThis.window = globalThis;
    hooks.executeScriptlets(key, specs);
  } finally {
    Array.prototype[Symbol.iterator] = iterator;
    Array.prototype.includes = includes;
    Array.prototype.every = every;
    delete globalThis[key];
  }
  assert.deepEqual(ran, [['noeval', []], ['set-constant', ['adsEnabled', 'false']], ['aopr', ['_sp_']]]);
  assert.deepEqual(seen, [], 'nothing of ours went through a method the page can replace');
  for (const fn of [hooks.executeScriptlets, hooks.verifyScriptletRegistry]) {
    assert.doesNotMatch(fn.toString(), /for\s*\([^)]*\bof\b|\.includes\(|\.every\(|\.some\(|\.forEach\(|\.map\(/, `${fn.name} uses index loops only`);
  }
  done(loaded);
});

// ---------------------------------------------------------------------------
// The options page's question waits for the worker to know the answer
// ---------------------------------------------------------------------------

test('GET_SCRIPTLET_PATH_STATUS is not answered from a worker that has not loaded its flags', async () => {
  const loaded = await loadServiceWorker({ cold: true, seed: FLAG_ON });
  const { chrome, hooks } = loaded;
  let reply = null;
  const pending = chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' }).then((value) => { reply = value; });

  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(reply, null, 'held while start-up is still running: an early answer said "flag unset"');

  loaded.releaseCold();
  await pending;
  assert.equal(reply.flag, 'on');
  assert.equal(typeof reply.available, 'boolean', 'and it knows whether user scripts are allowed');
  await hooks.whenScriptletRegistrationSettled();
  done(loaded);
});

// ---------------------------------------------------------------------------
// The record survives a start-up that rebuilds the index before reading it
// ---------------------------------------------------------------------------

test('an index rebuild in the first stage of start-up does not write over a record it has not read', async () => {
  // A flag-on life has registered the pair and the tables. At the next start
  // the index is rebuilt (an update, say) before the memory cache is read, and
  // the rebuild asks for the tables to be rebuilt too.
  const stored = { pair: true, tables: true, src: 'as-built' };
  const loaded = await loadServiceWorker({
    awaitReady: true,
    packagedSources: samplePackagedSources(), // a fresh profile: stage 1 builds the index
    seed: { userScriptletRules: RULES, ...FLAG_ON, docStartRegistered: stored },
  });
  await loaded.hooks.whenScriptletRegistrationSettled();
  assert.ok(loaded.chrome.calls.entries.some((call) => call.api === 'storage.set' && 'ruleIndexState' in call.entries),
    'the index was rebuilt in this start');
  const record = loaded.hooks.getDocStartRecord();
  assert.equal(record.pair, true, 'the pair is still on record: the clean-up after a switch-off depends on it');
  assert.equal(record.tables, true);
  const inStorage = (await loaded.chrome.storage.local.get('docStartRegistered')).docStartRegistered;
  assert.equal(inStorage.pair, true, 'in storage too');
  // And at no moment in between: a worker stopped after a write that had lost
  // the pair would never clean it up.
  const writes = loaded.chrome.calls.entries
    .filter((call) => call.api === 'storage.set' && 'docStartRegistered' in call.entries)
    .map((call) => call.entries.docStartRegistered);
  assert.ok(writes.length >= 1);
  for (const written of writes) {
    assert.equal(written?.pair, true, `a record without the pair was stored: ${JSON.stringify(written)}`);
  }
  done(loaded);
});

test('a second read of the memory cache does not put an older record back over a newer one', async () => {
  // On an install or an update the memory cache is read twice in one worker
  // life: by start-up, and by the onInstalled handler. A read that was made
  // before a write to the record, and is answered after it, holds the record
  // as it was. Every later write is merged into what the worker holds.
  const loaded = await life(null, {});
  const { chrome, hooks } = loaded;
  await chrome.storage.local.set(FLAG_ON);

  // Read A is made now (the flag on, nothing on record) and answered later.
  const answerA = chrome.storage.local._holdNextRead((keys) => keys.length > 1 && keys.includes('docStartRegistered'));
  const readA = hooks.refreshMemoryCache();
  // Read B is made and answered: the pair and the tables are registered, and on record.
  await hooks.refreshMemoryCache();
  await hooks.whenScriptletRegistrationSettled();
  const onRecord = structuredClone(hooks.getDocStartRecord());
  assert.equal(onRecord.pair, true);
  assert.equal(onRecord.tables, true);

  const mark = chrome.calls.length;
  await answerA();
  await readA;
  await hooks.whenScriptletRegistrationSettled();

  assert.deepEqual(hooks.getDocStartRecord(), onRecord, 'what this worker wrote is the record');
  const later = chrome.calls.entries.slice(mark);
  assert.deepEqual(later.filter((call) => call.api === 'storage.set' && 'docStartRegistered' in call.entries), [],
    'and nothing was written from the older copy');
  assert.deepEqual(later.filter((call) => call.api === 'userScripts.register').length, 0, 'nor was any table built again');
  done(loaded);
});

// ---------------------------------------------------------------------------
// Nothing on a start-up path, and no allowlist change, waits for the tables
// ---------------------------------------------------------------------------

const within = (promise, ms = 1500) => Promise.race([
  promise,
  new Promise((resolve) => { setTimeout(() => resolve('timeout'), ms); }),
]);

/** Keep every call of `api[method]` pending until `release()`; `restore()` puts the method back. */
function holdOpen(api, method) {
  const real = api[method];
  const held = { calls: 0, released: false, release: null, restore: () => { api[method] = real; } };
  const gate = new Promise((resolve) => { held.release = () => { held.released = true; resolve(); }; });
  api[method] = async (...args) => {
    held.calls += 1;
    await gate;
    return real(...args);
  };
  return held;
}

test('a first flag-on start answers pages while the tables are still being registered', async () => {
  // Compiling 14,000 rules and registering 66 user scripts is an accelerator's
  // work. No GET_INIT_DATA reply may stand behind it.
  const { makeChromeStub } = await import('./chrome-stub.mjs');
  const stub = makeChromeStub();
  const held = holdOpen(stub.userScripts, 'register');
  const starting = loadServiceWorker({
    awaitReady: true,
    stub,
    packagedSources: samplePackagedSources(),
    seed: { userScriptletRules: RULES, ...FLAG_ON },
  });
  try {
    const loaded = await within(starting);
    assert.notEqual(loaded, 'timeout', 'start-up finished without chrome.userScripts.register having resolved');
    const reply = await within(getInitData(stub));
    assert.notEqual(reply, 'timeout', 'and a page is answered');
    assert.equal(typeof reply.scriptlets, 'string');
    assert.equal(held.released, false);
    assert.equal(stub._userScripts._registered.size, 0, 'no table is registered yet');
  } finally {
    held.release();
    const loaded = await starting;
    await loaded.hooks.whenScriptletRegistrationSettled();
    assert.ok(held.calls >= 1, 'the registration did start, and finishes on its own');
    assert.ok(stub._userScripts._registered.size > 1);
    done(loaded);
  }
});

test('pausing a site answers once the pair is excluded there, without waiting for the tables', async () => {
  const loaded = await life(null, FLAG_ON);
  const { chrome, hooks } = loaded;
  assert.ok(chrome._userScripts._registered.size > 1, 'tables are registered');
  const held = holdOpen(chrome.userScripts, 'update');
  try {
    const answer = await within(chrome.runtime.sendMessage({ type: 'ALLOW_SITE', payload: { domain: 'news.example' } }));
    assert.notEqual(answer, 'timeout', 'the popup is answered without chrome.userScripts.update having resolved');
    for (const id of PAIR) {
      assert.deepEqual(chrome.scripting._registered.get(id).excludeMatches, ['*://*.news.example/*'],
        'the pair is already excluded: with no boot on that host a table there delivers to nobody');
    }
    assert.equal(held.released, false);
  } finally {
    held.release();
    await hooks.whenScriptletRegistrationSettled();
  }
  assert.ok(held.calls >= 1, 'the tables\' exclusions follow');
  for (const script of chrome._userScripts._registered.values()) {
    if (script.matches[0] !== '*://stamp.invalid/*') {
      assert.ok(script.excludeMatches.includes('*://*.news.example/*'), script.id);
    }
  }
  done(loaded);
});

const tableScripts = (chrome) => [...chrome._userScripts._registered.values()]
  .filter((script) => script.id !== SCRIPTLET_TABLE_STAMP_ID);
const stampOf = (chrome) => JSON.parse(chrome._userScripts._registered.get(SCRIPTLET_TABLE_STAMP_ID).js[0].code.slice(2, -2));

test('a first flag-on start builds the tables once, with the paused sites already in them', async () => {
  // The index is rebuilt in the first stage of start-up, before the allowlist
  // has been read. A compile started there would register every table with no
  // paused site excluded, and every one of them would be updated a moment later.
  const loaded = await loadServiceWorker({
    awaitReady: true,
    packagedSources: samplePackagedSources(),
    seed: { userScriptletRules: RULES, ...FLAG_ON, allowlist: ['news.example'] },
  });
  await loaded.hooks.whenScriptletRegistrationSettled();

  assert.deepEqual(apis(loaded.chrome, 'userScripts.'),
    ['userScripts.getScripts', 'userScripts.unregister', 'userScripts.register', 'userScripts.register'],
    'one read, one clean slate, the tables, their stamp');
  assert.ok(tableScripts(loaded.chrome).length >= 2);
  for (const script of tableScripts(loaded.chrome)) {
    assert.ok(script.excludeMatches.includes('*://*.news.example/*'), script.id);
  }
  done(loaded);
});

test('a worker stopped while the tables were being rebuilt catches up at its next start', async () => {
  const first = await life(null, FLAG_ON);
  assert.equal(first.hooks.getDocStartRecord().usr, stampOf(first.chrome).usr, 'built from the rules as they are');

  // The user's rules change. That is put on record before anything else, and
  // the compile it starts gets no further than its first registration: the
  // worker is stopped.
  const changed = [...RULES, rule('aopr', ['_later_'])];
  await first.chrome.storage.local.set({ userScriptletRules: changed });
  const held = holdOpen(first.chrome.userScripts, 'register');
  const noted = await within(first.hooks.rebuildScriptletTables({ userOnly: true }));
  assert.notEqual(noted, 'timeout', 'the change is noted without waiting for the compile it starts');
  assert.notEqual(first.hooks.getDocStartRecord().usr, stampOf(first.chrome).usr, 'on record as behind, already');
  for (let turn = 0; turn < 50 && held.calls === 0; turn++) await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(held.calls, 1, 'the new table was on its way to Chrome');
  assert.ok(!tableScripts(first.chrome).some((script) => script.js[0].code.includes('_later_')));

  held.restore();
  const second = await life(first, { ...FLAG_ON, userScriptletRules: changed });
  assert.ok(tableScripts(second.chrome).some((script) => script.js[0].code.includes('_later_')),
    'the next worker life saw that the tables were behind, and compiled them');
  assert.equal(second.hooks.getDocStartRecord().usr, stampOf(second.chrome).usr);
  done(second);
});

test('a rules change that cannot be put on record fails the index rebuild inside its dirty window', async () => {
  const loaded = await loadServiceWorker({
    awaitReady: true,
    packagedSources: samplePackagedSources(),
    seed: { userScriptletRules: RULES, ...FLAG_ON },
  });
  const { chrome, hooks } = loaded;
  await hooks.whenScriptletRegistrationSettled();
  assert.equal(hooks.getDocStartRecord().src, stampOf(chrome).src);
  assert.equal(await hooks.isRuleIndexInterrupted(), false);

  // The index is rebuilt, as a list refresh would, and the one write that says
  // the tables are now behind it fails.
  const fired = chrome.storage.local._failNextWrite((keys) => keys.includes('docStartRegistered'));
  const mark = chrome.calls.length;
  await assert.rejects(hooks.queueActiveIndexRebuild());
  assert.equal(fired(), true);
  assert.equal(await hooks.isRuleIndexInterrupted(), true,
    'the rebuild is not certified: the next start repairs the index, and notes the change again');

  // The sync is started all the same, and tries that write again.
  await hooks.whenScriptletRegistrationSettled();
  const written = chrome.calls.entries.slice(mark)
    .filter((call) => call.api === 'storage.set' && 'docStartRegistered' in call.entries && !call.failed);
  assert.ok(written.length >= 1, 'this worker life made the change good');
  assert.ok(apis(chrome, 'userScripts.').length > 0);
  assert.equal(hooks.getDocStartRecord().src, stampOf(chrome).src, 'and the tables were compiled against it');
  done(loaded);
});

test('a user-filter apply whose table note fails still drops the caches that hold the old rules', async () => {
  const loaded = await life(null, FLAG_ON);
  const { chrome, hooks } = loaded;
  assert.equal(hooks.getDocStartRecord().tables, true);
  await getInitData(chrome); // a page on example.com has been served: its rules are cached
  assert.equal(hooks.hasCachedDomainRules('example.com'), true);

  hooks.setCompileUserFiltersOverrideForTest(() => ({
    dnrRules: [],
    cosmeticRules: { generic: [], domainSpecific: { 'example.com': ['.new-ad'] } },
    scriptletRules: RULES,
  }));
  const text = 'example.com##.new-ad';
  const fired = chrome.storage.local._failNextWrite((keys) => keys.includes('docStartRegistered'));
  const outcome = await hooks.setAndApplyUserFilters(text).then((value) => value, (err) => ({ error: err }));
  assert.equal(fired(), true);
  assert.ok(outcome.error, 'the apply says it did not finish');

  const stored = await chrome.storage.local.get(['userCosmeticRules', 'userFiltersApplied']);
  assert.deepEqual(stored.userCosmeticRules.domainSpecific, { 'example.com': ['.new-ad'] }, 'the new rules are stored');
  assert.equal(hooks.hasCachedDomainRules('example.com'), false, 'so nothing may go on serving the old ones');
  assert.notEqual(stored.userFiltersApplied, text, 'only the marker stays behind: the next start applies again');

  hooks.setCompileUserFiltersOverrideForTest(null);
  await hooks.whenScriptletRegistrationSettled();
  done(loaded);
});

// ---------------------------------------------------------------------------
// Top-level documents only
// ---------------------------------------------------------------------------

const frameCalls = (chrome) => chrome.calls.entries.map((call) => call.api);

test('a subframe under the flag is served call for call as it is without the flag, and is handed nothing', async () => {
  const sub = contentSender('https://example.com/frame', 5);

  const on = await life(null, FLAG_ON);
  const injections = scriptPageAnswers(on.chrome);
  on.chrome.calls.clear();
  const reply = await getInitData(on.chrome, sub);
  assert.equal('scriptlets' in reply, false, 'no scriptlets field for a subframe');
  assert.equal(injected(injections).length, 1, 'it is injected when it asks');
  assert.deepEqual(injected(injections)[0], RULES.map(({ name, args }) => ({ name, args })));
  const withFlag = frameCalls(on.chrome);

  // No second message belongs to a subframe. One that comes anyway is refused.
  assert.deepEqual(await undelivered(on.chrome, { hostname: 'example.com' }, sub), { ok: false });
  assert.equal(injected(injections).length, 1);
  done(on);

  const unset = await life(null, {});
  scriptPageAnswers(unset.chrome);
  unset.chrome.calls.clear();
  const plain = await getInitData(unset.chrome, sub);
  assert.deepEqual(withFlag, frameCalls(unset.chrome), 'the same Chrome calls, in the same order');
  assert.deepEqual(Object.keys(reply).sort(), Object.keys(plain).sort(), 'and a reply with the same fields');
  done(unset);
});

// ---------------------------------------------------------------------------
// A top-level document that says it is left to the worker
// ---------------------------------------------------------------------------

const saying = (chrome, declined, sender = contentSender()) =>
  chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'example.com', declined } }, sender);

test('a top-level document that says it is left to the worker is injected when it first asks, call for call as without the flag', async () => {
  const on = await life(null, FLAG_ON);
  const injections = scriptPageAnswers(on.chrome);
  on.chrome.calls.clear();
  const reply = await saying(on.chrome, true);
  assert.equal('scriptlets' in reply, false, 'nothing is handed over: no relay would take it');
  assert.equal(injected(injections).length, 1, 'and the specs are not left for a second message');
  const withFlag = frameCalls(on.chrome);
  done(on);

  // The field comes from a renderer. What a false claim buys is what every
  // document gets without the flag.
  const unset = await life(null, {});
  scriptPageAnswers(unset.chrome);
  unset.chrome.calls.clear();
  const plain = await saying(unset.chrome, true);
  assert.deepEqual(withFlag, frameCalls(unset.chrome), 'the same Chrome calls, in the same order');
  assert.deepEqual(Object.keys(reply).sort(), Object.keys(plain).sort(), 'and a reply with the same fields');
  done(unset);
});

test('only `true` says so: anything else in that field is a document the path serves', async () => {
  const loaded = await life(null, FLAG_ON);
  const injections = scriptPageAnswers(loaded.chrome);
  for (const value of [false, 'true', 1, {}, null, undefined]) {
    const reply = await saying(loaded.chrome, value);
    assert.equal(typeof reply.scriptlets, 'string', `handed over: ${JSON.stringify(value)}`);
  }
  assert.equal(injections.length, 0);
  done(loaded);
});

// ---------------------------------------------------------------------------
// The fallbacks inject into the document that asked
// ---------------------------------------------------------------------------

const fromDocument = (documentId, url = 'https://example.com/page', frameId = 0) => ({ ...contentSender(url, frameId), documentId });
const targets = (injections) => [...new Set(injections.map((injection) => JSON.stringify(injection.target)))].map((text) => JSON.parse(text));

test('the fallback after a failed hand-over names the document that asked, not the frame it was in', async () => {
  // A navigation or a reload while the message is on its way puts another
  // document into the same tab and frame. That document has a boot of its
  // own, which runs its own specs: an injection by frame id would run them a
  // second time through the injected bundle, which shares no guard with it.
  const loaded = await life(null, FLAG_ON);
  const injections = scriptPageAnswers(loaded.chrome);
  const sender = fromDocument('DOC-A');
  await getInitData(loaded.chrome, sender);
  assert.deepEqual(await undelivered(loaded.chrome, { hostname: 'example.com' }, sender), { ok: true });
  assert.equal(injected(injections).length, 1);
  assert.deepEqual(targets(injections), [{ tabId: 7, documentIds: ['DOC-A'] }], 'every one of the five calls');
  done(loaded);
});

test('a top-level document that says it is left to the worker is injected by document, too', async () => {
  const loaded = await life(null, FLAG_ON);
  const injections = scriptPageAnswers(loaded.chrome);
  await saying(loaded.chrome, true, fromDocument('DOC-B'));
  assert.equal(injected(injections).length, 1);
  assert.deepEqual(targets(injections), [{ tabId: 7, documentIds: ['DOC-B'] }]);
  done(loaded);
});

test('the flag-off path, and a subframe under the flag, name the frame exactly as they always have', async () => {
  // There the one injected bundle is the only dispatcher, so an injection
  // that lands in the next document is deduplicated by it: the arguments are
  // not to move.
  const unset = await life(null, {});
  const plain = scriptPageAnswers(unset.chrome);
  await getInitData(unset.chrome, fromDocument('DOC-C'));
  await saying(unset.chrome, true, fromDocument('DOC-D'));
  assert.deepEqual(targets(plain), [{ tabId: 7, frameIds: [0] }], 'a claim means nothing without the flag');
  done(unset);

  const on = await life(null, FLAG_ON);
  const framed = scriptPageAnswers(on.chrome);
  await getInitData(on.chrome, fromDocument('DOC-E', 'https://example.com/frame', 5));
  assert.deepEqual(targets(framed), [{ tabId: 7, frameIds: [5] }]);
  done(on);
});

test('a document that has gone by the time the injection arrives is a quiet no-op', async () => {
  const loaded = await life(null, FLAG_ON);
  const { chrome, hooks } = loaded;
  const real = chrome.scripting.executeScript;
  const refused = [];
  chrome.scripting.executeScript = async (injection) => {
    await real(injection);
    refused.push(injection.target);
    throw new Error(`No document with id ${injection.target.documentIds[0]} in tab with id ${injection.target.tabId}`);
  };
  const sender = fromDocument('DOC-GONE');
  await getInitData(chrome, sender);
  assert.deepEqual(await undelivered(chrome, { hostname: 'example.com' }, sender), { ok: true });
  const reply = await saying(chrome, true, fromDocument('DOC-GONE-TOO'));
  assert.equal(reply.error, undefined, 'the reply is what it would have been');
  assert.equal(refused.length, 2, 'one refused call each, and nothing after it');
  assert.doesNotMatch(JSON.stringify(hooks.errorReport), /scriptlet:(inject|bootstrap)/, 'nothing to report: the page is not there to be served');

  // A closed tab is the same thing seen from further away.
  chrome.scripting.executeScript = async (injection) => { await real(injection); throw new Error('No tab with id: 7'); };
  assert.deepEqual(await undelivered(chrome, { hostname: 'example.com' }, sender), { ok: true });
  assert.doesNotMatch(JSON.stringify(hooks.errorReport), /scriptlet:(inject|bootstrap)/);
  done(loaded);
});
