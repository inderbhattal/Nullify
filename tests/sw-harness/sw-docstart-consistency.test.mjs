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
} from '../../src/background/scriptlet-registration.js';
import { loadServiceWorker } from './sw-loader.mjs';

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
