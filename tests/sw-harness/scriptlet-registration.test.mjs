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
    allFrames: true,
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
  await registration.rebuildTables();
  await registration.rebuildTables({ userOnly: true });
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
    allFrames: true,
  }, 'in the user-script world: a table never enters the page\'s realm');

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
  await registration.rebuildTables();

  const calls = chrome.calls.filter((call) => call.api.startsWith('userScripts.'));
  assert.deepEqual(calls.map((call) => call.api.replace('userScripts.', '')), ['getScripts', 'unregister', 'register', 'update']);
  assert.deepEqual(calls[1].ids, [LIST_1.id]);
  assert.deepEqual(calls[2].ids, [LIST_1_NEW.id]);
  assert.deepEqual(calls[3].ids, [SCRIPTLET_TABLE_STAMP_ID]);
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1_NEW.id, USER.id].sort());
  assert.deepEqual(stampOf(chrome).ids, [LIST_0.id, LIST_1_NEW.id, USER.id]);

  chrome.calls.clear();
  await registration.rebuildTables();
  assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'a rebuild that changes nothing writes nothing');
});

test('tables, user filters changed: the user table alone is compiled and replaced', async () => {
  const { chrome, registration, ctx } = setupTables();
  await registration.syncTables();
  chrome.calls.clear();
  ctx.loads.length = 0;

  const USER_NEW = shard('user', 'e'.repeat(16), 'mine.example');
  ctx.tables = [LIST_0, LIST_1, USER_NEW];
  await registration.rebuildTables({ userOnly: true });

  assert.deepEqual(ctx.loads, ['user'], 'the index is not read for a user-filter edit');
  const calls = chrome.calls.filter((call) => call.api.startsWith('userScripts.'));
  assert.deepEqual(calls.slice(1, 3).map((call) => call.ids), [[USER.id], [USER_NEW.id]]);
  assert.deepEqual(stampOf(chrome).ids, [LIST_0.id, LIST_1.id, USER_NEW.id], 'the list tables stay on the record');

  // The user deletes their last scriptlet filter.
  ctx.tables = [LIST_0, LIST_1];
  await registration.rebuildTables({ userOnly: true });
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id].sort());
});

test('tables, API absent: no call, the pair is registered all the same, and the status says why', async () => {
  const chrome = makeChromeStub({ userScripts: 'absent' });
  const { registration, ctx } = setupTables({ chrome });
  await registration.sync();
  await registration.syncTables();
  await registration.rebuildTables();

  assert.deepEqual(userScriptCalls(chrome), []);
  assert.equal(registered(chrome).length, 2, 'the late path does not depend on user scripts');
  assert.deepEqual(registration.tableStatus(), { available: false, tables: 0 });
  assert.deepEqual(ctx.loads, []);
  assert.deepEqual(ctx.errors, [], 'a user who has not allowed user scripts is not an error');
});

test('tables, API refusing: asked once per worker life, then again at the next start', async () => {
  const chrome = makeChromeStub({ userScripts: 'refusing' });
  const first = setupTables({ chrome });
  await first.registration.syncTables();
  await first.registration.rebuildTables();
  await first.registration.syncTables();

  assert.deepEqual(userScriptCalls(chrome), ['getScripts'], 'one refusal is enough for this life');
  assert.deepEqual(first.registration.tableStatus(), { available: false, tables: 0 });
  assert.deepEqual(first.ctx.errors, []);

  // The user turns the toggle on. The next worker start finds out.
  chrome._userScripts._refusing = false;
  const second = setupTables({ chrome });
  await second.registration.syncTables();
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER.id].sort());
  assert.deepEqual(second.registration.tableStatus(), { available: true, tables: 3 });
});

test('tables, flag switched off: every table and the record are removed, once', async () => {
  const { chrome, registration, ctx } = setupTables();
  await registration.syncTables();
  chrome.calls.clear();

  ctx.state = 'off';
  await registration.syncTables();
  await registration.rebuildTables();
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
  await second.registration.rebuildTables();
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
  await registration.rebuildTables();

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
  await second.registration.rebuildTables({ userOnly: true });
  assert.deepEqual(second.ctx.loads, [], 'nothing could be compiled or registered');
  assert.ok(tableIds(chrome).includes(USER.id), 'the old table is still registered, dormant');

  // They switch it back on. The next worker start must not take the old
  // tables for current: the deleted rule is still in one of them.
  chrome._userScripts._refusing = false;
  const third = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await third.registration.syncTables();
  assert.deepEqual(tableIds(chrome), [LIST_0.id, LIST_1.id, USER_2.id].sort());
  assert.deepEqual(third.ctx.loads, ['all'], 'what else was missed is not known, so everything is compiled');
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
  await off.registration.rebuildTables();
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
  await assert.doesNotReject(second.registration.rebuildTables());
  assert.deepEqual(tableIds(chrome), [], 'a table that may hold a deleted rule is worse than no table');
  assert.equal(stampOf(chrome).dropped, true);
  assert.match(second.ctx.errors[0].message, /IndexedDB is gone/);
  assert.deepEqual(second.registration.tableStatus(), { available: true, tables: 0 });

  // The next change to the rules tries again.
  second.ctx.failLoad = null;
  await second.registration.rebuildTables();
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
  assert.deepEqual(Object.keys(recordOn(chrome).value).sort(), ['pair', 'src', 'tables']);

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
  await third.registration.rebuildTables();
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
  assert.deepEqual(order, ['record {"tables":true,"src":"t1"}', 'register', 'register']);
  assert.equal(stampOf(chrome).src, 't1', 'and the record script says which rules they were built from');
});

test('tables and pair share one queue: a sync requested after a rebuild runs after it', async () => {
  const { chrome, registration } = setupTables();
  const order = [];
  const getScripts = chrome.userScripts.getScripts;
  chrome.userScripts.getScripts = async (query) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push('tables');
    return getScripts(query);
  };
  const query = chrome.scripting.getRegisteredContentScripts;
  chrome.scripting.getRegisteredContentScripts = async (q) => {
    order.push('pair');
    return query(q);
  };

  // Requested back to back and neither awaited: the order the two run in is
  // what this test is about.
  void registration.rebuildTables();
  void registration.sync();
  await registration.settled();

  assert.deepEqual(order, ['tables', 'pair']);
});

// ---------------------------------------------------------------------------
// A namespace that throws when it is read
// ---------------------------------------------------------------------------

test('tables, a namespace that throws when read (before Chrome 138, no Developer mode): as if it were absent', async () => {
  const chrome = makeChromeStub({ userScripts: 'throwing' });
  const { registration, ctx } = setupTables({ chrome });
  await registration.sync();
  await registration.syncTables();
  await registration.rebuildTables();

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
  await second.registration.rebuildTables({ userOnly: true });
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
  assert.deepEqual(Object.keys(stored).sort(), ['pair', 'src', 'tables']);

  // The next worker life: the index is rebuilt in the first stage of start-up,
  // before the memory cache, and with it the record, has been read.
  const store = unreadRecord(chrome, stored);
  const USER_2 = shard('user', 'd'.repeat(16), 'mine.example');
  const second = setupTables({ chrome, tables: [LIST_0, LIST_1, USER_2] });
  await second.registration.rebuildTables();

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

  await registration.rebuildTables();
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
  await registration.rebuildTables();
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
  await second.registration.rebuildTables();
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
