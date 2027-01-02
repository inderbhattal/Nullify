/**
 * scriptlet-registration.js — the registration behind `docStartScriptlets`.
 *
 * Two content scripts, always together: the scriptlet boot in the MAIN world
 * and its relay in the isolated world, on every http(s) frame the allowlist
 * does not cover. The factory is driven here against the chrome stub alone;
 * tests/sw-harness/sw-docstart-scriptlets.test.mjs drives it through the
 * service worker.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SCRIPTLET_BOOT_SCRIPT_ID,
  SCRIPTLET_RELAY_SCRIPT_ID,
  allowlistExcludeMatches,
  createScriptletRegistration,
} from '../../src/background/scriptlet-registration.js';
import { makeChromeStub } from './chrome-stub.mjs';

const IDS = [SCRIPTLET_BOOT_SCRIPT_ID, SCRIPTLET_RELAY_SCRIPT_ID];

/**
 * The persisted record of what may be registered. One per stub, as storage is
 * one per profile: a second factory over the same stub is a second worker life
 * and finds what the first one wrote.
 */
function recordOn(chrome) {
  if (!chrome._record) {
    const store = { value: null, get: () => store.value, set: async (next) => { store.value = next; } };
    chrome._record = store;
    chrome._tokens = 0;
  }
  return chrome._record;
}
const newTokenOn = (chrome) => () => `t${++chrome._tokens}`;

function setup({ state = 'on', allowlist = [], chrome = makeChromeStub() } = {}) {
  const ctx = { state, allowlist, errors: [] };
  const registration = createScriptletRegistration({
    chrome,
    runtimeAssetPath: (file) => `dist/${file}`,
    getAllowlist: () => ctx.allowlist,
    getFlagState: () => ctx.state,
    reportError: (err) => ctx.errors.push(err),
    store: recordOn(chrome),
    newToken: newTokenOn(chrome),
  });
  return { chrome, registration, ctx };
}

/**
 * What the worker does when the rules change: it waits for the change to be
 * on record, and starts the sync. Here the sync is waited for as well, so that
 * a test can look at what came of it. A note that cannot be written is
 * reported like any other failure.
 */
async function rulesChanged(registration, options) {
  await registration.noteRulesChanged(options);
  await registration.syncTables();
}

const scriptingCalls = (chrome) => chrome.calls
  .filter((call) => call.api.startsWith('scripting.'))
  .map((call) => call.api.replace('scripting.', ''));

const registered = (chrome) => [...chrome.scripting._registered.values()].filter((script) => IDS.includes(script.id));

test('flag never set: syncing makes no Chrome call at all', async () => {
  const { chrome, registration } = setup({ state: 'unset' });
  await registration.sync();
  await registration.sync();
  assert.equal(chrome.calls.length, 0);
});

test('flag on: both scripts are registered in one call, as a pair', async () => {
  const { chrome, registration, ctx } = setup({ allowlist: ['example.com'] });
  await registration.sync();

  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts', 'registerContentScripts']);
  assert.deepEqual(chrome.calls.filter((c) => c.api === 'scripting.registerContentScripts')[0].ids, IDS);

  const [boot, relay] = IDS.map((id) => chrome.scripting._registered.get(id));
  assert.deepEqual(boot, {
    id: SCRIPTLET_BOOT_SCRIPT_ID,
    matches: ['*://*/*'],
    excludeMatches: ['*://*.example.com/*'],
    js: ['dist/scriptlets-main.js'],
    runAt: 'document_start',
    world: 'MAIN',
    allFrames: false, // top-level documents only: the worker injects every frame itself
    persistAcrossSessions: true,
  });
  assert.deepEqual(relay, { ...boot, id: SCRIPTLET_RELAY_SCRIPT_ID, js: ['dist/scriptlet-relay.js'], world: 'ISOLATED' });
  assert.deepEqual(ctx.errors, []);
});

test('an unchanged registration costs one query and no write (worker restart)', async () => {
  const { chrome } = setup({ allowlist: ['b.example', 'a.example'] });
  await setup({ chrome, allowlist: ['b.example', 'a.example'] }).registration.sync();
  chrome.calls.clear();

  // A new worker life: new factory, same Chrome. The allowlist arrives in a
  // different order, and Chrome may hand the patterns back in its own.
  for (const script of registered(chrome)) script.excludeMatches.reverse();
  await setup({ chrome, allowlist: ['a.example', 'b.example'] }).registration.sync();

  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts']);
});

test('a registration Chrome dropped is put back on the next sync', async () => {
  const { chrome, registration } = setup();
  await registration.sync();
  chrome.scripting._registered.clear(); // an extension update clears dynamic scripts
  chrome.calls.clear();

  await registration.sync();

  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts', 'registerContentScripts']);
  assert.equal(registered(chrome).length, 2);
});

test('half a pair is never left: a lone or stale script is replaced, both together', async () => {
  const { chrome, registration } = setup();
  await registration.sync();
  chrome.scripting._registered.delete(SCRIPTLET_RELAY_SCRIPT_ID);
  chrome.scripting._registered.get(SCRIPTLET_BOOT_SCRIPT_ID).js = ['dist/some-older-name.js'];
  chrome.calls.clear();

  await registration.sync();

  assert.deepEqual(scriptingCalls(chrome),
    ['getRegisteredContentScripts', 'unregisterContentScripts', 'registerContentScripts']);
  assert.deepEqual(chrome.calls.filter((c) => c.api === 'scripting.unregisterContentScripts')[0].ids,
    [SCRIPTLET_BOOT_SCRIPT_ID], 'only what exists is unregistered: Chrome rejects an unknown id');
  assert.deepEqual(registered(chrome).map((script) => script.js[0]).sort(),
    ['dist/scriptlet-relay.js', 'dist/scriptlets-main.js']);
});

test('an allowlist change updates excludeMatches on both, in one call', async () => {
  const { chrome, registration, ctx } = setup();
  await registration.sync();
  chrome.calls.clear();

  ctx.allowlist = ['news.example'];
  await registration.sync();

  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts', 'updateContentScripts']);
  for (const script of registered(chrome)) {
    assert.deepEqual(script.excludeMatches, ['*://*.news.example/*']);
    assert.deepEqual(script.matches, ['*://*/*'], 'the rest of the registration is untouched');
  }

  ctx.allowlist = [];
  chrome.calls.clear();
  await registration.sync();
  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts', 'updateContentScripts']);
  for (const script of registered(chrome)) assert.deepEqual(script.excludeMatches, []);
});

test('flag switched off: the pair is removed, and a second sync finds nothing to do', async () => {
  const { chrome, registration, ctx } = setup();
  await registration.sync();
  chrome.calls.clear();

  ctx.state = 'off';
  await registration.sync();
  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts', 'unregisterContentScripts']);
  assert.equal(registered(chrome).length, 0);

  chrome.calls.clear();
  await registration.sync();
  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts'], 'nothing registered, nothing unregistered');
});

test('another script\'s registration is never touched', async () => {
  const { chrome, registration, ctx } = setup();
  await chrome.scripting.registerContentScripts([{ id: 'nullify-youtube-shield', matches: ['*://www.youtube.com/*'], js: ['x.js'] }]);
  await registration.sync();
  ctx.state = 'off';
  await registration.sync();
  assert.deepEqual([...chrome.scripting._registered.keys()], ['nullify-youtube-shield']);
});

test('overlapping syncs run one after the other, and the last state wins', async () => {
  const { chrome, registration, ctx } = setup();
  const original = chrome.scripting.getRegisteredContentScripts;
  let running = 0;
  let overlapped = false;
  chrome.scripting.getRegisteredContentScripts = async (query) => {
    running += 1;
    if (running > 1) overlapped = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const result = await original(query);
    running -= 1;
    return result;
  };

  ctx.allowlist = ['first.example'];
  const a = registration.sync();
  ctx.allowlist = ['second.example'];
  const b = registration.sync();
  ctx.state = 'off';
  const c = registration.sync();
  await Promise.all([a, b, c]);

  assert.equal(overlapped, false, 'two syncs never read the registration at once');
  assert.equal(registered(chrome).length, 0, 'the last sync ran last');
});

test('a failed query does not strand the pair: both are replaced one id at a time', async () => {
  const { chrome, registration, ctx } = setup();
  await registration.sync();
  chrome.scripting._registered.delete(SCRIPTLET_RELAY_SCRIPT_ID);
  chrome.scripting.getRegisteredContentScripts = async () => { throw new Error('query failed'); };
  // Chrome rejects an unregister that names an id it does not have.
  const unregister = chrome.scripting.unregisterContentScripts;
  chrome.scripting.unregisterContentScripts = async ({ ids }) => {
    for (const id of ids) if (!chrome.scripting._registered.has(id)) throw new Error(`Nonexistent script ID '${id}'`);
    return unregister({ ids });
  };

  await registration.sync();

  assert.equal(registered(chrome).length, 2);
  assert.deepEqual(ctx.errors, []);
});

test('a Chrome failure is reported, never thrown, and the next sync retries', async () => {
  const { chrome, registration, ctx } = setup();
  const register = chrome.scripting.registerContentScripts;
  chrome.scripting.registerContentScripts = async () => { throw new Error('Invalid match pattern'); };

  await assert.doesNotReject(registration.sync());
  assert.equal(ctx.errors.length, 1);
  assert.match(ctx.errors[0].message, /Invalid match pattern/);

  chrome.scripting.registerContentScripts = register;
  await registration.sync();
  assert.equal(registered(chrome).length, 2);
});

test('excludeMatches cover an allowlisted host and its subdomains, and nothing unparseable gets in', () => {
  assert.deepEqual(allowlistExcludeMatches(['example.com', 'news.example.co.uk']),
    ['*://*.example.com/*', '*://*.news.example.co.uk/*']);
  assert.deepEqual(allowlistExcludeMatches(new Set(['b.example', 'a.example', 'b.example'])),
    ['*://*.a.example/*', '*://*.b.example/*'], 'sorted and deduplicated, so equal allowlists compare equal');
  assert.deepEqual(allowlistExcludeMatches(['192.168.1.10']), ['*://192.168.1.10/*'],
    'an address has no subdomains to cover');
  assert.deepEqual(allowlistExcludeMatches(['[::1]', 'exa mple.com', '*.example.com', 'a/b', '', null, 7, 'ok.example']),
    ['*://*.ok.example/*'], 'one bad pattern would make Chrome reject the whole registration');
  assert.deepEqual(allowlistExcludeMatches(undefined), []);
  // The shape of a hostname is not enough. Each of these passes the allowlist's
  // own validation, none is a host a URL can have, and Chrome rejects a whole
  // registration over one pattern it cannot parse.
  assert.deepEqual(allowlistExcludeMatches(['192.168.1.300', 'foo.123', '0x7f.1', '1.2.3', 'good.example']),
    ['*://*.good.example/*'], 'a name no frame can have excludes nothing, and breaks nothing');
});

// ---------------------------------------------------------------------------
// The record of what may be registered, and the worker whose flag is gone
// ---------------------------------------------------------------------------

test('the pair is on record before it is registered, and struck out only once it is gone', async () => {
  const { chrome, registration, ctx } = setup();
  const store = recordOn(chrome);
  const order = [];
  const set = store.set;
  store.set = async (next) => { order.push(`record ${JSON.stringify(next)}`); return set(next); };
  for (const api of ['registerContentScripts', 'unregisterContentScripts']) {
    const real = chrome.scripting[api];
    chrome.scripting[api] = async (arg) => { order.push(api); return real(arg); };
  }

  await registration.sync();
  assert.deepEqual(order, ['record {"pair":true}', 'registerContentScripts']);
  await registration.sync();
  assert.equal(order.length, 2, 'an unchanged pair writes nothing');

  ctx.state = 'off';
  await registration.sync();
  assert.deepEqual(order.slice(2), ['unregisterContentScripts', 'record null']);
});

test('the flag\'s key is gone but the pair is on record: it is cleaned up like a switch-off', async () => {
  const chrome = makeChromeStub();
  await setup({ chrome }).registration.sync();
  assert.equal(registered(chrome).length, 2);

  // The next worker life reads no flag at all: the key was removed.
  const second = setup({ chrome, state: 'unset' });
  await second.registration.sync();
  assert.equal(registered(chrome).length, 0, 'a boot with no worker behind it is not left in pages');
  assert.equal(recordOn(chrome).value, null);

  // And the life after that is a user who never enabled the flag again.
  chrome.calls.clear();
  const third = setup({ chrome, state: 'unset' });
  await third.registration.sync();
  assert.equal(chrome.calls.length, 0);
});

test('a record that cannot be stored: nothing is registered, and it is reported', async () => {
  const { chrome, registration, ctx } = setup();
  recordOn(chrome).set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  await registration.sync();
  assert.equal(registered(chrome).length, 0);
  assert.match(ctx.errors[0].message, /QUOTA_BYTES/);
});

test('a failed query leaves the record alone: the next start looks again', async () => {
  const chrome = makeChromeStub();
  await setup({ chrome }).registration.sync();
  const query = chrome.scripting.getRegisteredContentScripts;
  chrome.scripting.getRegisteredContentScripts = async () => { throw new Error('boom'); };
  await setup({ chrome, state: 'unset' }).registration.sync();
  assert.deepEqual(recordOn(chrome).value, { pair: true }, 'what Chrome would not confirm is not struck out');
  chrome.scripting.getRegisteredContentScripts = query;
  await setup({ chrome, state: 'unset' }).registration.sync();
  assert.equal(recordOn(chrome).value, null);
});

test('pairRegistered asks Chrome, and only until it has an answer', async () => {
  const chrome = makeChromeStub();
  await setup({ chrome }).registration.sync();
  chrome.calls.clear();

  // A worker that could read neither its flags nor the record.
  const blind = setup({ chrome, state: 'unset' });
  recordOn(chrome).get = () => undefined;
  await blind.registration.sync();
  assert.equal(chrome.calls.length, 0, 'it does not clean up on a guess');
  assert.equal(await blind.registration.pairRegistered(), true);
  assert.equal(await blind.registration.pairRegistered(), true);
  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts'], 'one query for the worker life');

  const refused = makeChromeStub();
  refused.scripting.getRegisteredContentScripts = async () => { throw new Error('boom'); };
  assert.equal(await setup({ chrome: refused, state: 'unset' }).registration.pairRegistered(), null, 'Chrome would not say');
  assert.equal(await setup({ state: 'unset' }).registration.pairRegistered(), false);
});

test('the pair, an update Chrome rejects: both are replaced; if that fails too, no pair is left', async () => {
  const { chrome, registration, ctx } = setup();
  await registration.sync();
  chrome.scripting.updateContentScripts = async () => { throw new Error('Invalid match pattern'); };

  ctx.allowlist = ['news.example'];
  await registration.sync();
  assert.deepEqual(registered(chrome).map((script) => script.excludeMatches), [['*://*.news.example/*'], ['*://*.news.example/*']],
    'not left with the exclusions it had');
  assert.equal(ctx.errors.length, 1);

  const register = chrome.scripting.registerContentScripts;
  chrome.scripting.registerContentScripts = async () => { throw new Error('Invalid match pattern'); };
  ctx.allowlist = ['news.example', 'other.example'];
  await registration.sync();
  assert.equal(registered(chrome).length, 0, 'no pair is safer than a pair on a site the user paused: the worker injects instead');
  assert.equal(ctx.errors.length, 3);

  chrome.scripting.registerContentScripts = register;
  await registration.sync();
  assert.equal(registered(chrome).length, 2, 'and the next sync puts it back');
});

// ---------------------------------------------------------------------------
// The tables, through chrome.userScripts
// ---------------------------------------------------------------------------

const { SCRIPTLET_TABLE_STAMP_ID } = await import('../../src/background/scriptlet-registration.js');
const { TABLE_ID_PREFIX } = await import('../../src/background/scriptlet-tables.js');
const { TABLE_CLEANUP_SOURCE } = await import('../../src/shared/scriptlet-channel.js');

const SHIELD = ['*://www.youtube.com/*', '*://youtube.com/*'];
const shard = (label, hash, host) => ({
  id: `${TABLE_ID_PREFIX}${label}-${hash}`,
  kind: label === 'user' ? 'user' : 'list',
  matches: [`*://*.${host}/*`],
  code: `/* table ${label} ${hash} */`,
});
const LIST_0 = shard('0', 'a'.repeat(16), 'zero.example');
const LIST_1 = shard('1', 'b'.repeat(16), 'one.example');
const USER = shard('user', 'c'.repeat(16), 'mine.example');

function setupTables({ state = 'on', allowlist = [], chrome = makeChromeStub(), tables = [LIST_0, LIST_1, USER] } = {}) {
  const ctx = { state, allowlist, tables, errors: [], loads: [], failLoad: null };
  const registration = createScriptletRegistration({
    chrome,
    runtimeAssetPath: (file) => `dist/${file}`,
    getAllowlist: () => ctx.allowlist,
    getFlagState: () => ctx.state,
    reportError: (err) => ctx.errors.push(err),
    shieldMatches: SHIELD,
    loadTables: async ({ userOnly }) => {
      ctx.loads.push(userOnly ? 'user' : 'all');
      if (ctx.loadGate) await ctx.loadGate;
      if (ctx.failLoad) throw ctx.failLoad;
      return ctx.tables.filter((table) => !userOnly || table.kind === 'user');
    },
    store: recordOn(chrome),
    newToken: newTokenOn(chrome),
  });
  return { chrome, registration, ctx };
}

const userScriptCalls = (chrome) => chrome.calls
  .filter((call) => call.api.startsWith('userScripts.'))
  .map((call) => call.api.replace('userScripts.', ''));
const tableIds = (chrome) => [...chrome._userScripts._registered.keys()].filter((id) => id !== SCRIPTLET_TABLE_STAMP_ID).sort();
const stampOf = (chrome) => {
  const script = chrome._userScripts._registered.get(SCRIPTLET_TABLE_STAMP_ID);
  return script ? JSON.parse(script.js[0].code.slice(2, -2)) : null;
};

test('tables, flag never set: no userScripts call, whatever is asked', async () => {
  const { chrome, registration, ctx } = setupTables({ state: 'unset' });
  await registration.syncTables();
  await rulesChanged(registration);
  await rulesChanged(registration, { userOnly: true });
  assert.equal(chrome.calls.length, 0);
  assert.deepEqual(ctx.loads, [], 'and the rules are not even read');
});

test('tables, first sync: everything is compiled and registered, with a record of it', async () => {
  const { chrome, registration, ctx } = setupTables({ allowlist: ['news.example'] });
  await registration.syncTables();

  assert.deepEqual(userScriptCalls(chrome), ['getScripts', 'unregister', 'register', 'register']);
  assert.deepEqual(ctx.loads, ['all']);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER.id].sort());
  assert.deepEqual(chrome._userScripts._registered.get(LIST_0.id), {
    id: LIST_0.id,
    matches: ['*://*.zero.example/*'],
    excludeMatches: ['*://*.news.example/*', ...SHIELD].sort(),
    js: [{ code: LIST_0.code }, { file: 'dist/scriptlet-table.js' }, { code: TABLE_CLEANUP_SOURCE }],
    runAt: 'document_start',
    world: 'USER_SCRIPT',
    allFrames: false,
  }, 'in the user-script world: a table never enters the page\'s realm; and in top-level documents only');

  const stamp = chrome._userScripts._registered.get(SCRIPTLET_TABLE_STAMP_ID);
  assert.deepEqual(stamp.matches, ['*://stamp.invalid/*'], 'a host that cannot exist: the record never runs');
  assert.match(stamp.js[0].code, /^\/\*.*\*\/$/s, 'and is a comment if it ever did');
  assert.deepEqual(stampOf(chrome).ids, [LIST_0.id, LIST_1.id, USER.id]);
  assert.deepEqual(registration.tableStatus(), { available: true, tables: 3 });
  assert.deepEqual(ctx.errors, []);
});

test('tables, worker restart: one read that carries no table across, and no write', async () => {
  const { chrome } = setupTables();
  await setupTables({ chrome }).registration.syncTables();
  chrome.calls.clear();

  const second = setupTables({ chrome });
  await second.registration.syncTables();

  const calls = chrome.calls.filter((call) => call.api.startsWith('userScripts.'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].api, 'userScripts.getScripts');
  assert.deepEqual(calls[0].ids, [SCRIPTLET_TABLE_STAMP_ID], 'asked for by id: the tables stay where they are');
  assert.equal(calls[0].returned, 1);
  assert.ok(calls[0].codeBytes < 1024, `${calls[0].codeBytes} bytes of code crossed the API`);
  assert.deepEqual(second.ctx.loads, [], 'nothing was compiled');
  assert.deepEqual(second.registration.tableStatus(), { available: true, tables: 3 });
});

test('tables, allowlist change: the exclusions are updated in place, nothing is compiled', async () => {
  const { chrome, registration, ctx } = setupTables();
  await registration.syncTables();
  chrome.calls.clear();
  ctx.loads.length = 0;

  ctx.allowlist = ['news.example'];
  await registration.syncTables();

  assert.deepEqual(userScriptCalls(chrome), ['getScripts', 'update', 'update'], 'the tables, then the record');
  for (const id of tableIds(chrome)) {
    const script = chrome._userScripts._registered.get(id);
    assert.deepEqual(script.excludeMatches, ['*://*.news.example/*', ...SHIELD].sort());
    assert.equal(script.js.length, 3, 'the sources are untouched');
  }
  assert.deepEqual(ctx.loads, []);

  chrome.calls.clear();
  await registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'and the record now says so');
});

test('tables, rules changed: only the table whose content changed is replaced', async () => {
  const { chrome, registration, ctx } = setupTables();
  await registration.syncTables();
  chrome.calls.clear();

  const LIST_1_NEW = shard('1', 'd'.repeat(16), 'one.example');
  ctx.tables = [LIST_0, LIST_1_NEW, USER];
  await rulesChanged(registration);

  const calls = chrome.calls.filter((call) => call.api.startsWith('userScripts.'));
  assert.deepEqual(calls.map((call) => call.api.replace('userScripts.', '')), ['getScripts', 'unregister', 'register', 'update']);
  assert.deepEqual(calls[1].ids, [LIST_1.id]);
  assert.deepEqual(calls[2].ids, [LIST_1_NEW.id]);
  assert.deepEqual(calls[3].ids, [SCRIPTLET_TABLE_STAMP_ID]);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1_NEW.id, USER.id].sort());
  assert.deepEqual(stampOf(chrome).ids, [LIST_0.id, LIST_1_NEW.id, USER.id]);

  chrome.calls.clear();
  const builtFrom = { src: stampOf(chrome).src, usr: stampOf(chrome).usr };
  await rulesChanged(registration);
  assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'a rebuild that changes no table writes to no user script');
  assert.deepEqual({ src: recordOn(chrome).value.src, usr: recordOn(chrome).value.usr }, builtFrom,
    'the record takes the stamp\'s tokens back: what is registered is what was just compiled');

  chrome.calls.clear();
  await registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'and the next sync is the steady state');
  assert.deepEqual(ctx.loads.length, 3, 'with nothing compiled again');
});

test('tables, rules that change again while a rebuild that changed nothing is compiling are not forgotten', async () => {
  const { chrome, registration, ctx } = setupTables();
  await registration.syncTables();
  const builtFrom = stampOf(chrome).src;

  // The first change compiles to the same tables. While it is compiling, the
  // rules change a second time, and that one does change a table.
  let release;
  ctx.loadGate = new Promise((resolve) => { release = resolve; });
  await registration.noteRulesChanged();
  const first = registration.syncTables();
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(ctx.loads, ['all', 'all'], 'the first rebuild is in its compile');

  await registration.noteRulesChanged();
  const LIST_1_NEW = shard('1', 'd'.repeat(16), 'one.example');
  const second = registration.syncTables();
  release();
  await first;
  assert.notEqual(recordOn(chrome).value.src, builtFrom, 'the first rebuild did not take the token back over the second change');
  ctx.loadGate = null;
  ctx.tables = [LIST_0, LIST_1_NEW, USER];
  await second;
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1_NEW.id, USER.id].sort(), 'the second change is compiled and registered');
  assert.equal(stampOf(chrome).src, recordOn(chrome).value.src);
});

test('tables, user filters changed: the user table alone is compiled and replaced', async () => {
  const { chrome, registration, ctx } = setupTables();
  await registration.syncTables();
  chrome.calls.clear();
  ctx.loads.length = 0;

  const USER_NEW = shard('user', 'e'.repeat(16), 'mine.example');
  ctx.tables = [LIST_0, LIST_1, USER_NEW];
  await rulesChanged(registration, { userOnly: true });

  assert.deepEqual(ctx.loads, ['user'], 'the index is not read for a user-filter edit');
  const calls = chrome.calls.filter((call) => call.api.startsWith('userScripts.'));
  assert.deepEqual(calls.slice(1, 3).map((call) => call.ids), [[USER.id], [USER_NEW.id]]);
  assert.deepEqual(stampOf(chrome).ids, [LIST_0.id, LIST_1.id, USER_NEW.id], 'the list tables stay on the record');

  // The user deletes their last scriptlet filter.
  ctx.tables = [LIST_0, LIST_1];
  await rulesChanged(registration, { userOnly: true });
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id].sort());
});

test('tables, API absent: no call, the pair is registered all the same, and the status says why', async () => {
  const chrome = makeChromeStub({ userScripts: 'absent' });
  const { registration, ctx } = setupTables({ chrome });
  await registration.sync();
  await registration.syncTables();
  await rulesChanged(registration);

  assert.deepEqual(userScriptCalls(chrome), []);
  assert.equal(registered(chrome).length, 2, 'the late path does not depend on user scripts');
  assert.deepEqual(registration.tableStatus(), { available: false, tables: 0 });
  assert.deepEqual(ctx.loads, []);
  assert.deepEqual(ctx.errors, [], 'a user who has not allowed user scripts is not an error');
});

test('tables, calls that are refused: each sync asks again, and the one that is answered carries on', async () => {
  // A call that rejects is not the namespace being absent. It used to end
  // table maintenance for the whole worker life on the first rejection.
  const chrome = makeChromeStub({ userScripts: 'refusing' });
  const { registration, ctx } = setupTables({ chrome });
  await registration.syncTables();
  await rulesChanged(registration);
  await registration.syncTables();

  assert.deepEqual(userScriptCalls(chrome), ['getScripts', 'getScripts', 'getScripts'], 'one small read per sync');
  assert.deepEqual(registration.tableStatus(), { available: false, tables: 0 });
  assert.deepEqual(ctx.errors, []);

  // It answers again, in the same worker life.
  chrome._userScripts._refusing = false;
  await registration.syncTables();
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER.id].sort());
  assert.deepEqual(registration.tableStatus(), { available: true, tables: 3 });
});

test('tables, one read that fails does not keep a deleted rule running for the rest of the worker life', async () => {
  const chrome = makeChromeStub();
  const { registration, ctx } = setupTables({ chrome });
  await registration.syncTables();

  const getScripts = chrome.userScripts.getScripts;
  let failures = 1;
  chrome.userScripts.getScripts = async (filter) => {
    if (failures-- > 0) throw new Error('transient');
    return getScripts(filter);
  };
  // The user deletes a rule of their own. The sync that follows cannot read.
  const USER_2 = shard('user', 'd'.repeat(16), 'mine.example');
  ctx.tables = [LIST_0, LIST_1, USER_2];
  await rulesChanged(registration, { userOnly: true });
  assert.ok(tableIds(chrome).includes(USER.id), 'the old table is still there');
  assert.equal(registration.tableStatus().available, false);

  // Anything that syncs again in this worker life makes it good.
  await registration.syncTables();
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER_2.id].sort());
  assert.equal(registration.tableStatus().available, true);
  assert.deepEqual(ctx.errors, []);
});

test('tables, a removal that is refused once is tried again at the next sync', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();

  const unregister = chrome.userScripts.unregister;
  let failures = 1;
  chrome.userScripts.unregister = async (filter) => {
    if (failures-- > 0) throw new Error('transient');
    return unregister(filter);
  };
  const off = setupTables({ chrome, state: 'off' });
  await off.registration.syncTables();
  assert.equal(tableIds(chrome).length, 3, 'not removed yet');
  await off.registration.syncTables();
  assert.equal(chrome._userScripts._registered.size, 0, 'the same worker life removes them');
  assert.equal(recordOn(chrome).value, null);
});

test('tables, a namespace that is absent is still asked once per worker life only', async () => {
  const chrome = makeChromeStub({ userScripts: 'absent' });
  const { registration } = setupTables({ chrome });
  await registration.syncTables();
  // The toggle is switched on while the worker lives: the extension must be
  // started again for the namespace to appear, so this life does not look.
  chrome.userScripts = chrome._userScripts;
  await rulesChanged(registration);
  await registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), []);
  assert.deepEqual(registration.tableStatus(), { available: false, tables: 0 });
});

test('tables, flag switched off: every table and the record are removed, once', async () => {
  const { chrome, registration, ctx } = setupTables();
  await registration.syncTables();
  chrome.calls.clear();

  ctx.state = 'off';
  await registration.syncTables();
  await rulesChanged(registration);
  await registration.syncTables();

  assert.deepEqual(userScriptCalls(chrome), ['unregister']);
  assert.equal(chrome._userScripts._registered.size, 0);
  assert.deepEqual(registration.tableStatus(), { available: true, tables: 0 });
});

test('tables, a register Chrome rejects: reported, left clean, and not retried at every start', async () => {
  const chrome = makeChromeStub();
  const register = chrome.userScripts.register;
  chrome.userScripts.register = async (scripts) => {
    if (scripts.some((script) => script.id !== SCRIPTLET_TABLE_STAMP_ID)) {
      await register([]); // logged as a call
      throw new Error('Quota exceeded');
    }
    return register(scripts);
  };
  const first = setupTables({ chrome });
  await assert.doesNotReject(first.registration.syncTables());

  assert.equal(first.ctx.errors.length, 1);
  assert.match(first.ctx.errors[0].message, /Quota exceeded/);
  assert.deepEqual(tableIds(chrome), [], 'no half-registered set of tables');
  assert.deepEqual(stampOf(chrome).ids, [], 'and a record that says so');
  assert.deepEqual(first.registration.tableStatus(), { available: true, tables: 0 });

  // The next worker start reads the record and leaves it at that.
  chrome.calls.clear();
  const second = setupTables({ chrome });
  await second.registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts']);
  assert.deepEqual(second.ctx.loads, []);

  // The next change to the rules tries again, and this time Chrome accepts.
  chrome.userScripts.register = register;
  await rulesChanged(second.registration);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER.id].sort());
  assert.deepEqual(second.ctx.errors, []);
});

test('tables, a record that does not match the registry is repaired by replacing everything', async () => {
  const { chrome, registration, ctx } = setupTables();
  await registration.syncTables();
  // A worker was stopped between registering a table and recording it.
  chrome._userScripts._registered.delete(LIST_1.id);
  chrome._userScripts._registered.set('nullify-scriptlet-table-9-ffffffffffffffff', { id: 'x', matches: ['*://x/*'], js: [{ code: '' }] });
  chrome.calls.clear();

  ctx.tables = [LIST_0, shard('1', 'd'.repeat(16), 'one.example'), USER];
  await rulesChanged(registration);

  assert.deepEqual(tableIds(chrome), ctx.tables.map((table) => table.id).sort(), 'exactly the compiled tables');
  assert.deepEqual(stampOf(chrome).ids, ctx.tables.map((table) => table.id));
  assert.deepEqual(ctx.errors, []);
  assert.ok(userScriptCalls(chrome).includes('unregister'));
});

test('tables, a rebuild skipped while user scripts were not allowed is made good at the next start', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const USER_2 = shard('user', 'd'.repeat(16), 'mine.example');

  // The user switches user scripts off, then deletes a rule of their own.
  chrome._userScripts._refusing = true;
  const second = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await rulesChanged(second.registration, { userOnly: true });
  assert.deepEqual(second.ctx.loads, [], 'nothing could be compiled or registered');
  assert.ok(tableIds(chrome).includes(USER.id), 'the old table is still registered, dormant');

  // They switch it back on. The next worker start must not take the old
  // tables for current: the deleted rule is still in one of them.
  chrome._userScripts._refusing = false;
  const third = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await third.registration.syncTables();
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER_2.id].sort());
  assert.deepEqual(third.ctx.loads, ['user'], 'it was the user\'s token that moved, so it is the user\'s table that is compiled');
  assert.deepEqual(third.ctx.errors, []);

  // And the start after that is the steady state again.
  chrome.calls.clear();
  const fourth = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await fourth.registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts']);
  assert.deepEqual(fourth.ctx.loads, []);
});

test('tables, a rebuild skipped after the flag went away does not leave them looking current', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const before = stampOf(chrome).src;

  // Flag off, user scripts not allowed: the tables cannot be removed yet.
  chrome._userScripts._refusing = true;
  const off = setupTables({ chrome, state: 'off' });
  await off.registration.syncTables();
  await rulesChanged(off.registration);
  assert.equal(tableIds(chrome).length, 3, 'still registered');

  // Flag on again, user scripts allowed again.
  chrome._userScripts._refusing = false;
  const USER_2 = shard('user', 'd'.repeat(16), 'mine.example');
  const back = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await back.registration.syncTables();
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER_2.id].sort());
  assert.notEqual(stampOf(chrome).src, before);
});

test('tables, rules that will not compile: the old tables are removed, not left to go stale', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();

  const second = setupTables({ chrome });
  second.ctx.failLoad = new Error('IndexedDB is gone');
  await assert.doesNotReject(rulesChanged(second.registration));
  assert.deepEqual(tableIds(chrome), [], 'a table that may hold a deleted rule is worse than no table');
  assert.equal(stampOf(chrome).dropped, true);
  assert.match(second.ctx.errors[0].message, /IndexedDB is gone/);
  assert.deepEqual(second.registration.tableStatus(), { available: true, tables: 0 });

  // The next change to the rules tries again.
  second.ctx.failLoad = null;
  await rulesChanged(second.registration);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER.id].sort());
  assert.equal(stampOf(chrome).dropped, undefined);
});

test('tables, exclusions Chrome will not take: the tables go rather than run on a site the user paused', async () => {
  const chrome = makeChromeStub();
  const { registration, ctx } = setupTables({ chrome });
  await registration.syncTables();
  const update = chrome.userScripts.update;
  chrome.userScripts.update = async () => { throw new Error('Invalid match pattern'); };

  ctx.allowlist = ['news.example'];
  await registration.syncTables();
  assert.deepEqual(tableIds(chrome), [], 'failed closed: no table still carries the old exclusions');
  assert.equal(stampOf(chrome).dropped, true);
  assert.match(ctx.errors[0].message, /Invalid match pattern/);
  chrome.userScripts.update = update;

  // The same exclusions at the next start: one read, and no second attempt.
  chrome.calls.clear();
  const second = setupTables({ chrome, allowlist: ['news.example'] });
  await second.registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts']);

  // The allowlist changes again: worth one more try, from the rules.
  const third = setupTables({ chrome, allowlist: [] });
  await third.registration.syncTables();
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER.id].sort());
  assert.deepEqual(third.ctx.errors, []);
});

test('tables, the flag\'s key gone with tables on record: removed like a switch-off, then no call at all', async () => {
  const chrome = makeChromeStub();
  const first = setupTables({ chrome });
  await first.registration.sync();
  await first.registration.syncTables();
  assert.deepEqual(Object.keys(recordOn(chrome).value).sort(), ['pair', 'src', 'tables', 'usr']);

  const second = setupTables({ chrome, state: 'unset' });
  await second.registration.sync();
  await second.registration.syncTables();
  assert.equal(chrome._userScripts._registered.size, 0);
  assert.equal(registered(chrome).length, 0);
  assert.equal(recordOn(chrome).value, null);

  chrome.calls.clear();
  const third = setupTables({ chrome, state: 'unset' });
  await third.registration.sync();
  await third.registration.syncTables();
  await rulesChanged(third.registration);
  assert.equal(chrome.calls.length, 0);
});

test('tables are on record before one is registered', async () => {
  const { chrome, registration } = setupTables();
  const store = recordOn(chrome);
  const order = [];
  const set = store.set;
  store.set = async (next) => { order.push(`record ${JSON.stringify(next)}`); return set(next); };
  const register = chrome.userScripts.register;
  chrome.userScripts.register = async (scripts) => { order.push('register'); return register(scripts); };

  await registration.syncTables();
  assert.deepEqual(order, ['record {"tables":true,"src":"t1","usr":"t2"}', 'register', 'register']);
  assert.equal(stampOf(chrome).src, 't1', 'and the record script says which rules they were built from');
  assert.equal(stampOf(chrome).usr, 't2', 'the lists\' and the user\'s own');
});

// ---------------------------------------------------------------------------
// Nothing waits for a table compile
// ---------------------------------------------------------------------------

const soon = (ms = 250) => new Promise((resolve) => { setTimeout(() => resolve('timeout'), ms); });

test('the pair does not wait behind a table compile: its exclusions land while the tables are still being built', async () => {
  // It used to share one queue with the tables, so pausing a site waited for
  // whatever the tables were doing: compiling 14,000 rules, on a first start.
  const { chrome, registration, ctx } = setupTables();
  let release;
  ctx.loadGate = new Promise((resolve) => { release = resolve; });
  const tablesDone = registration.syncTables(); // a first build, held in its compile

  ctx.allowlist = ['news.example'];
  const first = await Promise.race([registration.sync().then(() => 'pair'), soon()]);
  assert.equal(first, 'pair', 'the pair\'s sync finished on its own');
  assert.deepEqual(registered(chrome).map((script) => script.excludeMatches),
    [['*://*.news.example/*'], ['*://*.news.example/*']]);
  assert.deepEqual(tableIds(chrome), [], 'while no table was registered yet');

  release();
  await tablesDone;
  assert.equal(tableIds(chrome).length, 3);
  assert.deepEqual(ctx.errors, []);
});

test('a change to the rules is noted at once; the compile follows, and a worker stopped before it is caught up later', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const builtFrom = recordOn(chrome).value.src;
  const LIST_1B = shard('1', 'e'.repeat(16), 'one.example');

  const second = setupTables({ chrome, tables: [LIST_0, LIST_1B, USER] });
  chrome.calls.clear();
  await second.registration.noteRulesChanged();
  assert.notEqual(recordOn(chrome).value.src, builtFrom, 'the token has moved: the tables are on record as behind');
  assert.deepEqual(second.ctx.loads, [], 'and nothing was compiled to say so');
  assert.deepEqual(userScriptCalls(chrome), [], 'nor was Chrome asked anything');
  assert.ok(tableIds(chrome).includes(LIST_1.id), 'the old table is still there');

  // The worker is stopped before it compiles. The next start sees the mismatch.
  const third = setupTables({ chrome, tables: [LIST_0, LIST_1B, USER] });
  await third.registration.syncTables();
  assert.deepEqual(third.ctx.loads, ['all']);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1B.id, USER.id].sort());
  assert.equal(stampOf(chrome).src, recordOn(chrome).value.src, 'and the stamp says which rules it was built from');

  chrome.calls.clear();
  await setupTables({ chrome, tables: [LIST_0, LIST_1B, USER] }).registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'the steady state again');
});

test('a user-filter change moves the user\'s token only, and only the user\'s table is compiled', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const before = { ...recordOn(chrome).value };
  const USER_2 = shard('user', 'd'.repeat(16), 'mine.example');

  const second = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await second.registration.noteRulesChanged({ userOnly: true });
  assert.equal(recordOn(chrome).value.src, before.src, 'the lists\' token is where it was');
  assert.notEqual(recordOn(chrome).value.usr, before.usr);

  await second.registration.syncTables();
  assert.deepEqual(second.ctx.loads, ['user']);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER_2.id].sort());
});

test('a rules change with no table on record writes nothing: there is nothing to be behind', async () => {
  const { chrome, registration } = setupTables();
  await registration.noteRulesChanged();
  await registration.noteRulesChanged({ userOnly: true });
  assert.equal(recordOn(chrome).value, null);
  assert.equal(chrome.calls.length, 0);
});

// ---------------------------------------------------------------------------
// A namespace that throws when it is read
// ---------------------------------------------------------------------------

test('tables, a namespace that throws when read (before Chrome 138, no Developer mode): as if it were absent', async () => {
  const chrome = makeChromeStub({ userScripts: 'throwing' });
  const { registration, ctx } = setupTables({ chrome });
  await registration.sync();
  await registration.syncTables();
  await rulesChanged(registration);

  assert.deepEqual(ctx.errors, [], 'a user who has not allowed user scripts is not an error');
  assert.deepEqual(userScriptCalls(chrome), []);
  assert.equal(registered(chrome).length, 2, 'the pair is registered all the same');
  assert.deepEqual(registration.tableStatus(), { available: false, tables: 0 });
  assert.deepEqual(ctx.loads, []);
});

test('tables, a rebuild skipped because the namespace throws is made good once it answers', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const USER_2 = shard('user', 'd'.repeat(16), 'mine.example');

  chrome._userScripts._throwing = true;
  const second = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await rulesChanged(second.registration, { userOnly: true });
  assert.deepEqual(second.ctx.errors, []);
  assert.ok(tableIds(chrome).includes(USER.id), 'still registered, dormant');

  chrome._userScripts._throwing = false;
  const third = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await third.registration.syncTables();
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER_2.id].sort(), 'the skipped rebuild was noted, and is done now');
});

// ---------------------------------------------------------------------------
// "Not known" is not "nothing on record"
// ---------------------------------------------------------------------------

/**
 * The record as a worker has it before its memory cache is read: `get()`
 * answers undefined, although storage holds `stored`. `load()` reads it on
 * demand; `reveal()` is the cache being filled by the start-up read.
 */
function unreadRecord(chrome, stored) {
  const store = {
    value: stored,
    known: false,
    loads: 0,
    writes: [],
    get: () => (store.known ? store.value : undefined),
    set: async (next) => { store.writes.push({ next, known: store.known }); store.value = next; store.known = true; },
    load: async () => { store.loads += 1; store.known = true; return store.value; },
    reveal() { store.known = true; },
  };
  chrome._record = store;
  chrome._tokens = chrome._tokens || 0;
  return store;
}

test('a rebuild asked for before the record has been read does not write over it', async () => {
  const chrome = makeChromeStub();
  const first = setupTables({ chrome });
  await first.registration.sync();
  await first.registration.syncTables();
  const stored = structuredClone(recordOn(chrome).value);
  assert.deepEqual(Object.keys(stored).sort(), ['pair', 'src', 'tables', 'usr']);

  // The next worker life: the index is rebuilt in the first stage of start-up,
  // before the memory cache, and with it the record, has been read.
  const store = unreadRecord(chrome, stored);
  const USER_2 = shard('user', 'd'.repeat(16), 'mine.example');
  const second = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await rulesChanged(second.registration);

  assert.equal(store.value.pair, true, 'the pair is still on record: a later clean-up depends on it');
  assert.equal(store.value.tables, true);
  assert.ok(store.writes.every((write) => write.known), 'nothing was written while the record was not known');
  assert.equal(store.loads, 1, 'it was read, once, because the flag is on and something had to be decided');
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER_2.id].sort());
  assert.deepEqual(second.ctx.errors, []);
});

test('the pair is not put on record over a record that has not been read', async () => {
  const chrome = makeChromeStub();
  const store = unreadRecord(chrome, { pair: true, tables: true, src: 't9' });
  const { registration, ctx } = setupTables({ chrome });
  await registration.sync();
  assert.deepEqual(store.value, { pair: true, tables: true, src: 't9' }, 'read first; nothing of it is lost');
  assert.equal(registered(chrome).length, 2);
  assert.deepEqual(ctx.errors, []);
});

test('flag never stored, record not read yet: nothing is read, written or called, and the change is not forgotten', async () => {
  const chrome = makeChromeStub({ userScripts: 'refusing' });
  // Tables a flag-on life left behind; the flag's key is gone; user scripts
  // are not allowed, so they cannot be removed yet.
  const store = unreadRecord(chrome, { tables: true, src: 'as-built' });
  const { registration } = setupTables({ chrome, state: 'unset' });

  await rulesChanged(registration);
  assert.equal(chrome.calls.length, 0, 'a user who never enabled the flag pays no call');
  assert.equal(store.loads, 0, 'and no read');
  assert.deepEqual(store.writes, []);

  // The start-up read fills the cache; the sync that follows cannot remove the
  // tables, so it must at least say they are behind the rules.
  store.reveal();
  await registration.syncTables();
  assert.equal(store.value.tables, true);
  assert.notEqual(store.value.src, 'as-built', 'the rebuild that was asked for while the record was unknown moved the token');
});

test('a record that cannot be read at all: nothing is registered and nothing is written', async () => {
  const chrome = makeChromeStub();
  const store = unreadRecord(chrome, { pair: true });
  store.load = async () => undefined;
  const { registration } = setupTables({ chrome });
  await registration.sync();
  await registration.syncTables();
  await rulesChanged(registration);
  assert.equal(registered(chrome).length, 0);
  assert.equal(chrome._userScripts._registered.size, 0);
  assert.deepEqual(store.writes, []);
});

// ---------------------------------------------------------------------------
// A removal that itself fails
// ---------------------------------------------------------------------------

test('tables that could not be removed do not look current at the next start', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const before = stampOf(chrome);

  // The rules will not compile, so the tables are to go; and the removal fails.
  const second = setupTables({ chrome });
  second.ctx.failLoad = new Error('IndexedDB is gone');
  const unregister = chrome.userScripts.unregister;
  chrome.userScripts.unregister = async () => { throw new Error('boom'); };
  await rulesChanged(second.registration);
  assert.equal(tableIds(chrome).length, 3, 'still registered');
  assert.deepEqual(stampOf(chrome), before, 'with the stamp they had');
  assert.equal(second.ctx.errors.length, 1);

  // Chrome answers again. The next start must not take the steady-state path.
  chrome.userScripts.unregister = unregister;
  const third = setupTables({ chrome });
  await third.registration.syncTables();
  assert.deepEqual(third.ctx.loads, ['all'], 'compiled again: nothing vouches for what is registered');
  assert.equal(stampOf(chrome).src, recordOn(chrome).value.src);
  assert.notEqual(stampOf(chrome).src, before.src);
});

test('tables that could not be removed are replaced whole by the next sync that can, whatever their stamp says', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const before = stampOf(chrome);

  // A site is paused. Chrome takes neither the new exclusions nor, after
  // that, the removal: the tables stay as they were, and so does their stamp.
  const { update, unregister } = chrome.userScripts;
  chrome.userScripts.update = async () => { throw new Error('no update'); };
  chrome.userScripts.unregister = async () => { throw new Error('no unregister'); };
  const second = setupTables({ chrome, allowlist: ['news.example'] });
  await second.registration.syncTables();
  assert.equal(second.ctx.errors.length, 1);
  assert.equal(tableIds(chrome).length, 3, 'still registered');
  assert.deepEqual(stampOf(chrome), before, 'with the stamp they had');

  // Chrome answers again, and the site is no longer paused: the rules and the
  // exclusions are all as the stamp says. It is still not taken for current,
  // and a compile that comes out the same does not make it so.
  chrome.userScripts.update = update;
  chrome.userScripts.unregister = unregister;
  chrome.calls.clear();
  const third = setupTables({ chrome });
  await third.registration.syncTables();
  assert.deepEqual(third.ctx.loads, ['all'], 'after a removal that failed, nothing vouches for what is registered');
  assert.deepEqual(userScriptCalls(chrome), ['getScripts', 'unregister', 'register', 'register'], 'so it is replaced whole');
  assert.deepEqual(third.ctx.errors, []);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER.id].sort());

  chrome.calls.clear();
  const fourth = setupTables({ chrome });
  await fourth.registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'and then it is the steady state again');
  assert.deepEqual(fourth.ctx.loads, []);
});

test('a switch-off after a removal that failed leaves nothing on record', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const { update, unregister } = chrome.userScripts;
  chrome.userScripts.update = async () => { throw new Error('no update'); };
  chrome.userScripts.unregister = async () => { throw new Error('no unregister'); };
  await setupTables({ chrome, allowlist: ['news.example'] }).registration.syncTables();
  chrome.userScripts.update = update;
  chrome.userScripts.unregister = unregister;

  const off = setupTables({ chrome, state: 'off' });
  await off.registration.syncTables();
  assert.equal(chrome._userScripts._registered.size, 0);
  assert.equal(recordOn(chrome).value, null);
});

test('a change to the rules that cannot be put on record is not swallowed, and is not forgotten', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  const store = recordOn(chrome);
  const builtFrom = store.value.src;
  const LIST_1B = shard('1', 'e'.repeat(16), 'one.example');

  // Storage takes no write. The caller is told: it must not certify a change
  // the tables would never hear of.
  const set = store.set;
  store.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); };
  const second = setupTables({ chrome, tables: [LIST_0, LIST_1B, USER] });
  await assert.rejects(second.registration.noteRulesChanged(), /QUOTA_BYTES/);
  assert.equal(store.value.src, builtFrom);

  // The sync that follows tries the same write, and is not taken in by a stamp
  // that still matches: it fails loudly and leaves the tables alone.
  await second.registration.syncTables();
  assert.equal(second.ctx.errors.length, 1);
  assert.match(second.ctx.errors[0].message, /QUOTA_BYTES/);
  assert.deepEqual(second.ctx.loads, []);

  // Storage answers again: the same worker life makes the change good.
  store.set = set;
  await second.registration.syncTables();
  assert.notEqual(store.value.src, builtFrom);
  assert.deepEqual(second.ctx.loads, ['all']);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1B.id, USER.id].sort());
  assert.equal(stampOf(chrome).src, store.value.src);
});

// ---------------------------------------------------------------------------
// Top-level documents only: what an earlier build registered for every frame
// ---------------------------------------------------------------------------

test('a pair registered for every frame is replaced, both scripts together, on the first sync', async () => {
  const chrome = makeChromeStub();
  const { registration } = setup({ chrome });
  await chrome.scripting.registerContentScripts(
    registration._buildRegistrations().map((script) => ({ ...script, allFrames: true }))
  );
  recordOn(chrome).value = { pair: true };
  chrome.calls.clear();

  await registration.sync();
  assert.deepEqual(scriptingCalls(chrome),
    ['getRegisteredContentScripts', 'unregisterContentScripts', 'registerContentScripts']);
  for (const script of registered(chrome)) assert.equal(script.allFrames, false, script.id);

  chrome.calls.clear();
  await setup({ chrome }).registration.sync();
  assert.deepEqual(scriptingCalls(chrome), ['getRegisteredContentScripts'], 'and then it is the steady state');
});

test('tables registered for every frame are replaced whole on the first sync, though rules and exclusions are as their stamp says', async () => {
  const chrome = makeChromeStub();
  await setupTables({ chrome }).registration.syncTables();
  // As an earlier build left them: in every frame, under a stamp that does not
  // say which frames its tables run in.
  for (const id of tableIds(chrome)) chrome._userScripts._registered.get(id).allFrames = true;
  const { frames, ...asItWas } = stampOf(chrome);
  assert.equal(frames, 'top');
  chrome._userScripts._registered.get(SCRIPTLET_TABLE_STAMP_ID).js = [{ code: `/*${JSON.stringify(asItWas)}*/` }];
  chrome.calls.clear();

  const second = setupTables({ chrome });
  await second.registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts', 'unregister', 'register', 'register']);
  for (const id of tableIds(chrome)) assert.equal(chrome._userScripts._registered.get(id).allFrames, false, id);
  assert.equal(stampOf(chrome).frames, 'top');
  assert.deepEqual(second.ctx.errors, []);

  chrome.calls.clear();
  await setupTables({ chrome }).registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'and then it is the steady state');
});

test('tables removed because they could not be kept right say which frames too: no second attempt on that account', async () => {
  const chrome = makeChromeStub();
  const first = setupTables({ chrome });
  first.ctx.failLoad = new Error('IndexedDB is gone');
  await first.registration.syncTables();
  assert.equal(stampOf(chrome).dropped, true);
  assert.equal(stampOf(chrome).frames, 'top');

  chrome.calls.clear();
  const second = setupTables({ chrome });
  await second.registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts']);
});

// ---------------------------------------------------------------------------
// Which compiler wrote the tables
// ---------------------------------------------------------------------------

test('tables another compiler wrote are replaced whole on the first sync, though rules and exclusions are as their stamp says', async () => {
  const { TABLE_COMPILER } = await import('../../src/background/scriptlet-tables.js');
  assert.ok(Number.isInteger(TABLE_COMPILER) && TABLE_COMPILER >= 2);
  // A stamp that names no compiler is one from before the number was kept
  // (that is compiler 1), and one that names another is another's.
  for (const earlier of [undefined, TABLE_COMPILER - 1, TABLE_COMPILER + 1]) {
    const chrome = makeChromeStub();
    await setupTables({ chrome }).registration.syncTables();
    const { c, ...rest } = stampOf(chrome);
    assert.equal(c, TABLE_COMPILER, 'the stamp says which compiler wrote what it lists');
    const asItWas = earlier === undefined ? rest : { ...rest, c: earlier };
    chrome._userScripts._registered.get(SCRIPTLET_TABLE_STAMP_ID).js = [{ code: `/*${JSON.stringify(asItWas)}*/` }];
    chrome.calls.clear();

    const second = setupTables({ chrome });
    await second.registration.syncTables();
    assert.deepEqual(userScriptCalls(chrome), ['getScripts', 'unregister', 'register', 'register'], `stamp compiler ${earlier}`);
    assert.equal(stampOf(chrome).c, TABLE_COMPILER);
    assert.deepEqual(second.ctx.errors, []);

    chrome.calls.clear();
    await setupTables({ chrome }).registration.syncTables();
    assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'and then it is the steady state');
  }
});

test('another compiler\'s tables are not patched up: a change to the user\'s rules alone replaces every table too', async () => {
  const { TABLE_COMPILER } = await import('../../src/background/scriptlet-tables.js');
  const chrome = makeChromeStub();
  const first = setupTables({ chrome });
  await first.registration.syncTables();
  const { c, ...rest } = stampOf(chrome);
  assert.equal(c, TABLE_COMPILER);
  chrome._userScripts._registered.get(SCRIPTLET_TABLE_STAMP_ID).js = [{ code: `/*${JSON.stringify(rest)}*/` }];
  const before = tableIds(chrome);

  const second = setupTables({ chrome });
  await second.registration.noteRulesChanged({ userOnly: true });
  chrome.calls.clear();
  await second.registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts', 'unregister', 'register', 'register'],
    'not an unregister of the user\'s table and a register of one');
  assert.deepEqual(second.ctx.loads.slice(-1), ['all'], 'every table was compiled');
  assert.equal(tableIds(chrome).length, before.length);
});

test('tables removed because they could not be kept right say which compiler too: no second attempt on that account', async () => {
  const { TABLE_COMPILER } = await import('../../src/background/scriptlet-tables.js');
  const chrome = makeChromeStub();
  const first = setupTables({ chrome });
  first.ctx.failLoad = new Error('IndexedDB is gone');
  await first.registration.syncTables();
  assert.equal(stampOf(chrome).dropped, true);
  assert.equal(stampOf(chrome).c, TABLE_COMPILER);

  chrome.calls.clear();
  await setupTables({ chrome }).registration.syncTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts']);
});

