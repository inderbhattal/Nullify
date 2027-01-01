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

function setup({ state = 'on', allowlist = [], chrome = makeChromeStub() } = {}) {
  const ctx = { state, allowlist, errors: [] };
  const registration = createScriptletRegistration({
    chrome,
    runtimeAssetPath: (file) => `dist/${file}`,
    getAllowlist: () => ctx.allowlist,
    getFlagState: () => ctx.state,
    reportError: (err) => ctx.errors.push(err),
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
});
