/**
 * The scriptlet tables through the service worker (flag `docStartScriptlets`).
 *
 * With the flag on and `chrome.userScripts` available, the worker compiles its
 * scriptlet index and the user's rules into tables and registers them as user
 * scripts; with the flag never stored it makes no `userScripts` call at all;
 * with the API unavailable everything falls to the late path, which does not
 * depend on it. These tests drive the whole worker: when the tables are built,
 * what is replaced when something changes, and what a frame on a host would be
 * handed compared with what the worker's own reply carries.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  SCRIPTLET_BOOT_SCRIPT_ID,
  SCRIPTLET_RELAY_SCRIPT_ID,
  SCRIPTLET_TABLE_STAMP_ID,
} from '../../src/background/scriptlet-registration.js';
import { TABLE_ID_PREFIX } from '../../src/background/scriptlet-tables.js';
import { TABLE_CLEANUP_SOURCE, TABLE_HANDOFF } from '../../src/shared/scriptlet-channel.js';
import { lookupPayload } from '../../src/scriptlets/table-runtime.js';
import { makeChromeStub } from './chrome-stub.mjs';
import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const FLAG_ON = { featureFlags: { docStartScriptlets: true } };
const FLAG_OFF = { featureFlags: { docStartScriptlets: false } };
const SHIELD = ['*://m.youtube.com/*', '*://music.youtube.com/*', '*://www.youtube.com/*', '*://youtube.com/*'];

const rule = (name, args = [], domains = ['example.com']) => ({ name, domains, args, excludedDomains: [] });
const USER_RULE = rule('aopr', ['mine']);

const contentSender = (url = 'https://example.com/page', frameId = 0, tabId = 7) =>
  ({ url, tab: { id: tabId, url }, frameId });

const userScriptCalls = (chrome) => chrome.calls.filter((call) => call.api.startsWith('userScripts.'));
const callNames = (chrome) => userScriptCalls(chrome).map((call) => call.api.replace('userScripts.', ''));
const tables = (chrome) => [...chrome._userScripts._registered.values()].filter((script) => script.id !== SCRIPTLET_TABLE_STAMP_ID);
const tableIds = (chrome, kind) => tables(chrome).map((script) => script.id)
  .filter((id) => (kind === 'user') === id.startsWith(`${TABLE_ID_PREFIX}user-`)).sort();

/** What a frame on `host` would be handed by the registered tables, as the page would read it. */
function handedTo(chrome, host) {
  const specs = new Set();
  for (const script of tables(chrome)) {
    const covers = script.matches.some((pattern) => {
      const [, sub, name] = /^\*:\/\/(\*\.)?([^/]+)\/\*$/.exec(pattern);
      return name === '*' || host === name || (Boolean(sub) && host.endsWith(`.${name}`));
    });
    if (!covers) continue;
    const self = {};
    new Function('self', script.js[0].code)(self);
    const payload = lookupPayload(JSON.parse(self[TABLE_HANDOFF]), host);
    if (payload !== '') for (const pair of JSON.parse(payload)) specs.add(JSON.stringify(pair));
  }
  return [...specs].sort();
}

async function start(options = {}) {
  const loaded = await loadServiceWorker({ awaitReady: true, ...options });
  await loaded.hooks.whenScriptletRegistrationSettled();
  return loaded;
}

function stop({ hooks, teardown }) {
  hooks.cancelPendingStatsPersistForTest();
  teardown();
}

test('flag never set: the worker makes no userScripts call, available or not', async () => {
  const loaded = await start({ packagedSources: samplePackagedSources(), seed: { userScriptletRules: [USER_RULE] } });
  const { chrome, hooks } = loaded;
  await chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'example.com' } }, contentSender());
  await hooks.allowSite('news.example');
  await hooks.queueActiveIndexRebuild();
  await hooks.whenScriptletRegistrationSettled();

  assert.deepEqual(userScriptCalls(chrome), []);
  assert.equal(chrome._userScripts._registered.size, 0);
  assert.deepEqual(await chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' }), { flag: 'unset' });
  stop(loaded);
});

test('flag on: the index and the user\'s rules are registered as tables, off the shield\'s hosts', async () => {
  const loaded = await start({
    packagedSources: samplePackagedSources(),
    seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] },
  });
  const { chrome } = loaded;

  assert.equal(tableIds(chrome, 'list').length >= 1, true, 'a list table for the index');
  assert.equal(tableIds(chrome, 'user').length, 1, 'and one for the user\'s rules');
  for (const script of tables(chrome)) {
    assert.deepEqual(script.js.slice(1), [{ file: 'scriptlet-table.js' }, { code: TABLE_CLEANUP_SOURCE }]);
    assert.equal(typeof script.js[0].code, 'string');
    assert.equal(script.world, 'USER_SCRIPT', 'a table never enters the page\'s own world');
    assert.equal(script.runAt, 'document_start');
    assert.equal(script.allFrames, false, 'top-level documents only');
    assert.deepEqual(script.excludeMatches, SHIELD, 'the shield\'s hosts keep the late path');
  }

  // What a frame on example.com is handed at document_start is what the
  // worker's reply will list for it.
  const reply = await chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'example.com' } }, contentSender());
  const handed = handedTo(chrome, 'example.com');
  assert.deepEqual(handed, JSON.parse(reply.scriptlets).map((pair) => JSON.stringify(pair)).sort());
  assert.ok(handed.includes('["noeval",[]]'), 'the list\'s rule');
  assert.ok(handed.includes('["aopr",["mine"]]'), 'and the user\'s');
  assert.deepEqual(handedTo(chrome, 'www.example.com'), handed);
  assert.deepEqual(handedTo(chrome, 'unrelated.test'), []);

  assert.deepEqual(await chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' }),
    { flag: 'on', available: true, tables: tables(chrome).length });
  // The pair is registered as before: the tables are an addition.
  assert.equal(chrome.scripting._registered.has(SCRIPTLET_BOOT_SCRIPT_ID), true);
  assert.equal(chrome.scripting._registered.has(SCRIPTLET_RELAY_SCRIPT_ID), true);
  stop(loaded);
});

/** Sample sources with an entity-scoped scriptlet, and a cosmetic rule that names one host of that entity. */
function entitySources() {
  const sources = samplePackagedSources();
  sources.easylist.scriptlets.push({ name: 'aopr', domains: ['fmovies.*'], args: ['entity'] });
  sources.easylist.cosmetic.domainSpecific['www.fmovies.to'] = ['.cosmetic-only'];
  return sources;
}

/** Count the reads of the cosmetic store's keys from here on. */
function countHostnameReads(hooks) {
  const counter = { reads: 0 };
  const read = hooks.db.getAllCosmeticHostnames.bind(hooks.db);
  hooks.db.getAllCosmeticHostnames = async () => {
    counter.reads += 1;
    return read();
  };
  return counter;
}

test('flag on: an entity-scoped rule is handed over on a host that only a cosmetic rule names', async () => {
  const loaded = await start({ packagedSources: entitySources(), seed: FLAG_ON });
  const { chrome } = loaded;
  const ENTITY = '["aopr",["entity"]]';
  const replyFor = async (host) => {
    const reply = await chrome.runtime.sendMessage(
      { type: 'GET_INIT_DATA', payload: { hostname: host } }, contentSender(`https://${host}/`));
    return reply.scriptlets ? JSON.parse(reply.scriptlets).map((pair) => JSON.stringify(pair)) : [];
  };

  // No scriptlet rule names fmovies.to; the cosmetic rule for www.fmovies.to does.
  assert.deepEqual(handedTo(chrome, 'fmovies.to'), [ENTITY]);
  assert.deepEqual(handedTo(chrome, 'www.fmovies.to'), [ENTITY]);
  assert.deepEqual(await replyFor('www.fmovies.to'), [ENTITY], 'what the worker\'s own reply lists there');
  // Nothing names fmovies.ps: the reply brings the rule, as before.
  assert.deepEqual(handedTo(chrome, 'fmovies.ps'), []);
  assert.deepEqual(await replyFor('fmovies.ps'), [ENTITY]);
  assert.ok(tables(chrome).some((script) => script.matches.includes('*://*.fmovies.to/*')));
  stop(loaded);
});

test('flag on: the cosmetic store\'s keys are read once for a compile of the lists\' tables, and not for the user\'s alone', async () => {
  const loaded = await start({ packagedSources: entitySources(), seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });
  const { chrome, hooks } = loaded;
  const counter = countHostnameReads(hooks);

  await hooks.queueActiveIndexRebuild();
  await hooks.whenScriptletRegistrationSettled();
  assert.equal(counter.reads, 1, 'the index was rebuilt: one compile, one read');
  assert.deepEqual(handedTo(chrome, 'fmovies.to'), ['["aopr",["entity"]]'], 'and the tables are as they were');

  hooks.setCompileUserFiltersOverrideForTest(() => ({
    dnrRules: [], cosmeticRules: { generic: [], domainSpecific: {} }, scriptletRules: [rule('set-constant', ['ads', 'false'])],
  }));
  await chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: 'example.com##+js(set-constant, ads, false)' } });
  await hooks.whenScriptletRegistrationSettled();
  assert.equal(counter.reads, 1, 'only the user\'s rules moved: the lists\' hosts are not asked for');
  hooks.setCompileUserFiltersOverrideForTest(null);
  stop(loaded);
});

test('flag on: a cosmetic store that cannot be read costs the entity hosts it would have named, and nothing else', async () => {
  const sources = entitySources();
  sources.easylist.scriptlets.push({ name: 'aopw', domains: ['fmovies.*'], args: ['second'] }, { name: 'nostif', domains: ['cdn.fmovies.ps'], args: [] });
  const loaded = await start({ packagedSources: sources, seed: FLAG_ON });
  const { chrome, hooks } = loaded;
  assert.equal(handedTo(chrome, 'fmovies.to').length, 2, 'precondition: named by the cosmetic rule');
  const elsewhere = handedTo(chrome, 'example.com');
  assert.ok(elsewhere.includes('["noeval",[]]'));

  hooks.db.getAllCosmeticHostnames = async () => { throw new Error('the store is gone'); };
  await hooks.queueActiveIndexRebuild();
  await hooks.whenScriptletRegistrationSettled();

  assert.deepEqual(handedTo(chrome, 'fmovies.to'), [], 'nothing names it any more: the late path');
  assert.deepEqual(handedTo(chrome, 'fmovies.ps'), ['["aopr",["entity"]]', '["aopw",["second"]]'],
    'a host the scriptlet rules name themselves is entered all the same');
  assert.deepEqual(handedTo(chrome, 'example.com'), elsewhere, 'and every other host is handed what it was');
  stop(loaded);
});

test('flag never set: the cosmetic store\'s keys are never read', async () => {
  const loaded = await start({ packagedSources: entitySources(), seed: { userScriptletRules: [USER_RULE] } });
  const { chrome, hooks } = loaded;
  const counter = countHostnameReads(hooks);
  await hooks.queueActiveIndexRebuild();
  await chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'fmovies.to' } }, contentSender('https://fmovies.to/'));
  await hooks.allowSite('news.example');
  await hooks.whenScriptletRegistrationSettled();
  assert.equal(counter.reads, 0);
  assert.deepEqual(userScriptCalls(chrome), []);
  stop(loaded);
});

test('flag on: a second worker life reads one small record and writes nothing', async () => {
  const first = await start({ packagedSources: samplePackagedSources(), seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });
  const registeredBefore = tableIds(first.chrome, 'list').concat(tableIds(first.chrome, 'user'));
  stop(first);
  first.chrome.calls.clear();

  const second = await start({
    stub: first.chrome, idb: first.idb, packagedSources: samplePackagedSources(),
    seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] },
  });

  const calls = userScriptCalls(second.chrome);
  assert.deepEqual(calls.map((call) => call.api), ['userScripts.getScripts'], 'one read per worker start');
  assert.deepEqual(calls[0].ids, [SCRIPTLET_TABLE_STAMP_ID]);
  assert.ok(calls[0].codeBytes < 4096, `the read carried ${calls[0].codeBytes} bytes, not the tables`);
  assert.deepEqual(tableIds(second.chrome, 'list').concat(tableIds(second.chrome, 'user')), registeredBefore);
  stop(second);
});

test('flag on: allowing a site updates every table\'s exclusions and registers nothing', async () => {
  const loaded = await start({ packagedSources: samplePackagedSources(), seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });
  const { chrome, hooks } = loaded;
  chrome.calls.clear();

  await hooks.allowSite('news.example');
  // The answer does not wait for the tables (sw-docstart-consistency pins
  // that); this test is about what they end up as.
  await hooks.whenScriptletRegistrationSettled();

  assert.deepEqual(callNames(chrome), ['getScripts', 'update', 'update']);
  for (const script of tables(chrome)) {
    assert.deepEqual(script.excludeMatches, ['*://*.news.example/*', ...SHIELD].sort());
  }
  stop(loaded);
});

test('flag on: a user-filter change replaces the user table and leaves the list tables alone', async () => {
  const loaded = await start({ packagedSources: samplePackagedSources(), seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });
  const { chrome, hooks } = loaded;
  const listBefore = tableIds(chrome, 'list');
  const [userBefore] = tableIds(chrome, 'user');
  hooks.setCompileUserFiltersOverrideForTest(() => ({
    dnrRules: [],
    cosmeticRules: { generic: [], domainSpecific: {} },
    scriptletRules: [rule('set-constant', ['ads', 'false']), rule('trusted-set-constant', ['x', '1'])],
  }));
  chrome.calls.clear();

  const res = await chrome.runtime.sendMessage({
    type: 'SET_USER_FILTERS',
    payload: { filters: 'example.com##+js(set-constant, ads, false)\nexample.com##+js(trusted-set-constant, x, 1)' },
  });
  await hooks.whenScriptletRegistrationSettled();

  assert.equal(res.error, undefined);
  const [userAfter] = tableIds(chrome, 'user');
  assert.notEqual(userAfter, userBefore);
  assert.deepEqual(tableIds(chrome, 'list'), listBefore);
  const registered = userScriptCalls(chrome).filter((call) => call.api === 'userScripts.register');
  assert.deepEqual(registered.map((call) => call.ids), [[userAfter]], 'one table registered, and it is the user\'s');
  const handed = handedTo(chrome, 'example.com');
  assert.ok(handed.includes('["set-constant",["ads","false"]]'), 'the new rule is there');
  assert.ok(!handed.includes('["aopr",["mine"]]'), 'the one it replaced is gone');
  assert.ok(!handed.some((spec) => spec.includes('trusted-set-constant')),
    'and a user filter still cannot put a trusted scriptlet in a table');
  assert.ok(handed.includes('["noeval",[]]'), 'the list\'s rule is untouched');
  hooks.setCompileUserFiltersOverrideForTest(null);
  stop(loaded);
});

test('flag on: a change to the index replaces only the table it lands in', async () => {
  const sources = samplePackagedSources();
  sources.easylist.scriptlets = [];
  for (let i = 0; i < 300; i++) sources.easylist.scriptlets.push({ name: 'aopr', domains: [`site${i}.example`], args: [`k${i}`] });
  const loaded = await start({ packagedSources: sources, seed: FLAG_ON });
  const { chrome, hooks } = loaded;
  const before = tableIds(chrome, 'list');
  assert.ok(before.length > 30, `the index is spread over many tables (${before.length})`);
  chrome.calls.clear();

  // An index rebuild that changes nothing: the tables are looked at, not rewritten.
  await hooks.queueActiveIndexRebuild();
  await hooks.whenScriptletRegistrationSettled();
  assert.deepEqual(callNames(chrome), ['getScripts'], 'the rebuild asked; nothing had changed');

  // One more rule for one site, as a list refresh would bring.
  await hooks.db.putBulkScriptletRules([{ name: 'noeval', domains: ['site7.example'], args: [] }]);
  chrome.calls.clear();
  await hooks.rebuildScriptletTables(); // the change is on record; the compile has only been started
  await hooks.whenScriptletRegistrationSettled();

  const after = tableIds(chrome, 'list');
  const replaced = before.filter((id) => !after.includes(id));
  const added = after.filter((id) => !before.includes(id));
  assert.equal(replaced.length, 1);
  assert.equal(added.length, 1);
  assert.deepEqual(userScriptCalls(chrome).filter((call) => call.api === 'userScripts.register').map((call) => call.ids), [added]);
  assert.deepEqual(handedTo(chrome, 'site7.example'), ['["aopr",["k7"]]', '["noeval",[]]']);
  stop(loaded);
});

test('flag on, user scripts not allowed: no table, no error, and the late path carries the frame', async () => {
  const chrome = makeChromeStub({ userScripts: 'absent' });
  const first = await start({ stub: chrome, seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });

  assert.deepEqual(userScriptCalls(chrome), []);
  assert.deepEqual(await chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' }),
    { flag: 'on', available: false, tables: 0 });
  const reply = await chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'example.com' } }, contentSender());
  assert.equal(reply.scriptlets, '[["aopr",["mine"]]]');
  assert.equal(chrome.scripting._registered.has(SCRIPTLET_BOOT_SCRIPT_ID), true);
  assert.doesNotMatch(JSON.stringify(first.hooks.errorReport), /scriptlet:registration/);
  stop(first);

  // The user turns "Allow User Scripts" on. The next worker start finds the API.
  chrome.userScripts = chrome._userScripts;
  const second = await start({ stub: chrome, idb: first.idb, seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });
  assert.equal(tableIds(chrome, 'user').length, 1);
  assert.deepEqual(handedTo(chrome, 'example.com'), ['["aopr",["mine"]]']);
  assert.equal((await chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' })).available, true);
  stop(second);
});

test('flag on, the API refusing its calls: nothing registered, and each sync asks once more', async () => {
  const chrome = makeChromeStub({ userScripts: 'refusing' });
  const loaded = await start({ stub: chrome, seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });
  await loaded.hooks.allowSite('news.example');
  await loaded.hooks.rebuildScriptletTables();
  await loaded.hooks.whenScriptletRegistrationSettled();

  // Start-up, the allowlist change, the rules change: one small read each. A
  // rejected call is not latched: it may be the only one that ever fails.
  assert.deepEqual(callNames(chrome), ['getScripts', 'getScripts', 'getScripts']);
  assert.equal(chrome._userScripts._registered.size, 0);
  assert.doesNotMatch(JSON.stringify(loaded.hooks.errorReport), /scriptlet:registration/);

  // It answers again: the same worker life registers the tables.
  chrome._userScripts._refusing = false;
  await loaded.hooks.rebuildScriptletTables({ userOnly: true });
  await loaded.hooks.whenScriptletRegistrationSettled();
  assert.equal(tableIds(chrome, 'user').length, 1);
  stop(loaded);
});

test('flag on, the namespace throwing when read (before Chrome 138, no Developer mode): no table, no error, and the late path carries the frame', async () => {
  const chrome = makeChromeStub({ userScripts: 'throwing' });
  const first = await start({
    stub: chrome, packagedSources: samplePackagedSources(), seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] },
  });
  await first.hooks.allowSite('news.example');
  await first.hooks.queueActiveIndexRebuild();
  await first.hooks.rebuildScriptletTables({ userOnly: true });
  await first.hooks.whenScriptletRegistrationSettled();

  assert.deepEqual(userScriptCalls(chrome), [], 'there is nothing to call');
  assert.equal(chrome._userScripts._registered.size, 0);
  assert.deepEqual(await chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' }),
    { flag: 'on', available: false, tables: 0 });
  const reply = await chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'example.com' } }, contentSender());
  assert.ok(JSON.parse(reply.scriptlets).some(([name, args]) => name === 'aopr' && args[0] === 'mine'));
  assert.equal(chrome.scripting._registered.has(SCRIPTLET_BOOT_SCRIPT_ID), true, 'the pair is registered all the same');
  assert.doesNotMatch(JSON.stringify(first.hooks.errorReport), /scriptlet:registration/,
    'a user who has not switched Developer mode on is not an error');
  stop(first);

  // Developer mode is switched on. The next worker start finds the API.
  chrome._userScripts._throwing = false;
  const second = await start({ stub: chrome, idb: first.idb, seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });
  assert.equal(tableIds(chrome, 'user').length, 1);
  assert.ok(tableIds(chrome, 'list').length >= 1);
  for (const script of tables(chrome)) {
    assert.ok(script.excludeMatches.includes('*://*.news.example/*'), 'with the site that was paused meanwhile excluded');
  }
  stop(second);
});

test('flag on, a registration Chrome rejects: reported, and pages are still served', async () => {
  const chrome = makeChromeStub();
  const register = chrome.userScripts.register;
  chrome.userScripts.register = async (scripts) => {
    if (scripts.some((script) => script.id !== SCRIPTLET_TABLE_STAMP_ID)) throw new Error('Quota exceeded');
    return register(scripts);
  };
  const loaded = await start({ stub: chrome, seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });

  assert.match(JSON.stringify(loaded.hooks.errorReport), /scriptlet:registration/);
  assert.match(JSON.stringify(loaded.hooks.errorReport), /Quota exceeded/);
  assert.equal(tables(chrome).length, 0);
  const reply = await chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'example.com' } }, contentSender());
  assert.equal(reply.scriptlets, '[["aopr",["mine"]]]', 'the late path does not depend on the tables');
  stop(loaded);
});

test('flag switched off: every table is removed, with the pair', async () => {
  const first = await start({ packagedSources: samplePackagedSources(), seed: { ...FLAG_ON, userScriptletRules: [USER_RULE] } });
  assert.ok(first.chrome._userScripts._registered.size >= 3);
  stop(first);

  const second = await start({
    stub: first.chrome, idb: first.idb, packagedSources: samplePackagedSources(),
    seed: { ...FLAG_OFF, userScriptletRules: [USER_RULE] },
  });
  assert.equal(second.chrome._userScripts._registered.size, 0);
  assert.equal(second.chrome.scripting._registered.has(SCRIPTLET_BOOT_SCRIPT_ID), false);
  assert.deepEqual(await second.chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' }), { flag: 'off' });
  stop(second);
});

test('the status message is for the extension\'s own pages only', async () => {
  const loaded = await start({ seed: FLAG_ON });
  const res = await loaded.chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' }, contentSender());
  assert.match(res.error, /extension-page sender required/);
  stop(loaded);
});

test('the manifest asks for userScripts, and for nothing else it did not have', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.permissions, [
    'declarativeNetRequest',
    'declarativeNetRequestFeedback',
    'storage',
    'scripting',
    'userScripts',
    'alarms',
    'tabs',
    'webNavigation',
    'privacy',
    'contextMenus',
  ]);
  assert.equal(manifest.optional_permissions, undefined);
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  // 130, not the 120 that `chrome.userScripts` alone would need: it is the
  // first Chrome that honors `use_dynamic_url`, so the `$redirect=` stand-ins
  // are never served at the extension's own id, and it is past the 128 that
  // `$header=` conditions need.
  assert.equal(manifest.minimum_chrome_version, '130');
});

test('flag on: a compile that meets its bound says so, in the status and in the error report', async () => {
  // 500 of the user's rules for one entity and 250 hosts the user names for
  // it: the user's table takes 100,000 pairs and the rules left over keep the
  // late path (tests/sw-harness/scriptlet-tables.test.mjs is where the bound
  // itself is pinned). What is pinned here is that the worker does not drop
  // what the compiler counted.
  const hosts = Array.from({ length: 250 }, (_, i) => `many.tld${i}`);
  const userScriptletRules = [rule('noeval', [], hosts)];
  for (let i = 0; i < 500; i++) userScriptletRules.push(rule('aopr', [`k${i}`], ['many.*']));
  const loaded = await start({ packagedSources: samplePackagedSources(), seed: { ...FLAG_ON, userScriptletRules } });
  const { chrome, hooks } = loaded;

  const status = await chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' });
  assert.deepEqual(status, { flag: 'on', available: true, tables: tables(chrome).length, capped: 100 });
  const report = await chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' });
  const entries = report.warnings.filter((entry) => entry.context === 'scriptlet:tableBound');
  assert.equal(entries.length, 1, 'one entry for the compile that met it');
  assert.match(entries[0].message, /100/);
  assert.deepEqual(handedTo(chrome, 'many.tld7').filter((spec) => spec.includes('"k399"')).length, 1);
  assert.deepEqual(handedTo(chrome, 'many.tld7').filter((spec) => spec.includes('"k400"')).length, 0);

  // The user's rules change and no longer ask for so much: the status says
  // so as soon as the user's table has been compiled again, and no new entry
  // is written.
  hooks.setCompileUserFiltersOverrideForTest(() => ({
    dnrRules: [], cosmeticRules: { generic: [], domainSpecific: {} }, scriptletRules: [rule('set-constant', ['ads', 'false'])],
  }));
  await chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: 'example.com##+js(set-constant, ads, false)' } });
  await hooks.whenScriptletRegistrationSettled();
  assert.deepEqual(await chrome.runtime.sendMessage({ type: 'GET_SCRIPTLET_PATH_STATUS' }),
    { flag: 'on', available: true, tables: tables(chrome).length });
  const after = await chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' });
  assert.equal(after.warnings.filter((entry) => entry.context === 'scriptlet:tableBound').length, 1);
  hooks.setCompileUserFiltersOverrideForTest(null);
  stop(loaded);
});
