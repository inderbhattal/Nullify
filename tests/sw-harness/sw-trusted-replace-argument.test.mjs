/**
 * trusted-replace-argument is trusted: it puts a value of the rule's choosing into a call the page makes.
 *
 * A rule naming it runs when it comes from a filter list the worker trusts.
 * The user's own filter text does not count: a page can add to it
 * (APPEND_USER_FILTER is reachable from any renderer). So a user rule naming
 * this scriptlet is refused by each of the four ways a scriptlet leaves the
 * worker, and each refusal is counted where the error report shows it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { SCRIPTLET_TABLE_STAMP_ID } from '../../src/background/scriptlet-registration.js';
import { TABLE_HANDOFF } from '../../src/shared/scriptlet-channel.js';
import { lookupPayload } from '../../src/scriptlets/table-runtime.js';
import { loadServiceWorker } from './sw-loader.mjs';

const NAME = 'trusted-replace-argument';
const ARGS = ["JSON.parse","0","json:\"{}\""];
const HOST = 'shop.example';
const DOC_START = { featureFlags: { docStartScriptlets: true } };

/** The trusted rule, and an untrusted one beside it to show the path itself works. */
const asUserRules = () => ({
  userScriptletRules: [
    { name: NAME, domains: [HOST], args: ARGS, excludedDomains: [] },
    { name: 'noeval', domains: [HOST], args: [], excludedDomains: [] },
  ],
});
const asListRules = () => ({
  easylist: {
    cosmetic: { generic: [], domainSpecific: {}, exceptions: {}, genericExcludedDomains: [] },
    scriptlets: [{ name: NAME, domains: [HOST], args: ARGS }],
  },
});

const sender = (hostname) => {
  const url = `https://${hostname}/page`;
  return { url, tab: { id: 7, url }, frameId: 0 };
};

/** Answer `executeScript` like a page, and collect what `executeScriptlets` was handed. */
function injectedNames(chrome) {
  const handed = [];
  const logCall = chrome.scripting.executeScript;
  let registryChecks = 0;
  chrome.scripting.executeScript = async (injection) => {
    await logCall(injection);
    const name = injection.func?.name;
    let result = null;
    if (name === 'verifyScriptletRegistry') result = ++registryChecks > 1;
    else if (name === 'seedBootKey') result = true;
    else if (name === 'executeScriptlets') handed.push(injection.args[1].map((spec) => spec.name));
    return [{ result, frameId: injection.target.frameIds?.[0] ?? 0 }];
  };
  return handed;
}

/** What a frame on `host` would be handed by the registered scriptlet tables. */
function tableNames(chrome, host) {
  const names = [];
  for (const script of chrome._userScripts._registered.values()) {
    if (script.id === SCRIPTLET_TABLE_STAMP_ID) continue;
    const self = {};
    new Function('self', script.js[0].code)(self);
    const payload = lookupPayload(JSON.parse(self[TABLE_HANDOFF]), host);
    if (payload !== '') for (const [name] of JSON.parse(payload)) names.push(name);
  }
  return names;
}

const getInitData = (chrome) =>
  chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: HOST } }, sender(HOST));

async function start(options) {
  const loaded = await loadServiceWorker({ awaitReady: true, ...options });
  await loaded.hooks.whenScriptletRegistrationSettled();
  return loaded;
}
function stop({ hooks, teardown }) {
  hooks.cancelPendingStatsPersistForTest();
  teardown?.();
}
const refused = ({ hooks }) => hooks.scriptletDiagnosticsSnapshot().refusedUntrusted[NAME] || 0;

test(`${NAME}: from a filter list it is dispatched`, async () => {
  const loaded = await start({ packagedSources: asListRules() });
  const handed = injectedNames(loaded.chrome);

  await getInitData(loaded.chrome);

  assert.deepEqual(handed, [[NAME]]);
  assert.equal(refused(loaded), 0);
  stop(loaded);
});

test(`${NAME}: a user's own rule is not injected`, async () => {
  const loaded = await start({ seed: asUserRules() });
  const handed = injectedNames(loaded.chrome);

  await getInitData(loaded.chrome);

  assert.deepEqual(handed, [['noeval']]);
  assert.ok(refused(loaded) >= 1, 'and the refusal is counted');
  stop(loaded);
});

test(`${NAME}: nor handed over in the reply`, async () => {
  const loaded = await start({ seed: { ...DOC_START, ...asUserRules() } });

  const reply = await getInitData(loaded.chrome);

  assert.equal(reply.scriptlets, '[["noeval",[]]]');
  assert.ok(refused(loaded) >= 1);
  stop(loaded);
});

test(`${NAME}: nor injected by the fallback`, async () => {
  const loaded = await start({ seed: { ...DOC_START, ...asUserRules() } });
  const handed = injectedNames(loaded.chrome);

  const answer = await loaded.chrome.runtime.sendMessage(
    { type: 'SCRIPTLETS_UNDELIVERED', payload: { hostname: HOST } }, sender(HOST),
  );

  assert.deepEqual(answer, { ok: true });
  assert.deepEqual(handed, [['noeval']]);
  assert.ok(refused(loaded) >= 1);
  stop(loaded);
});

test(`${NAME}: nor compiled into a scriptlet table`, async () => {
  const loaded = await start({ seed: { ...DOC_START, ...asUserRules() } });

  const names = tableNames(loaded.chrome, HOST);

  assert.deepEqual(names, ['noeval'], 'the user\'s table is built, covers the host, and carries only the untrusted rule');
  stop(loaded);
});

test(`${NAME}: the report that shows the refusals names it`, async () => {
  const loaded = await start({ seed: asUserRules() });
  injectedNames(loaded.chrome);
  await getInitData(loaded.chrome);

  const report = await loaded.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' });

  assert.ok(report.scriptlets.refusedUntrusted[NAME] >= 1);
  assert.equal(report.scriptlets.refusedUntrusted.noeval, undefined);
  stop(loaded);
});
