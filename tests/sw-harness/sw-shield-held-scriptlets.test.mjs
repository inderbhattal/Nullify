/**
 * Scriptlets added after the YouTube shield was tuned are held back on the
 * shield's hosts (flag `shieldHostNewScriptlets`, off).
 *
 * The shield (src/content/youtube-shield.js) is a registered MAIN-world script
 * on four hosts, and every regression this project has shipped on YouTube came
 * from something new acting beside it. A scriptlet that did not exist when the
 * shield was last tested there is a new thing acting beside it, and nothing in
 * this repository can play a video to find out what it does. So the worker
 * does not dispatch the names below on those hosts until the flag says so,
 * whichever way the scriptlets travel: injected before the reply, handed over
 * in it, or injected by the fallback. The scriptlet tables never reach those
 * hosts at all (tests/sw-harness/sw-scriptlet-tables.test.mjs).
 *
 * Everything else on those hosts, and these scriptlets everywhere else, are
 * untouched.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { KNOWN_SCRIPTLET_NAMES } from '../../src/shared/scriptlet-names.js';
import { loadServiceWorker } from './sw-loader.mjs';

// Every name and alias plan item 13's first leg adds.
const HELD = [
  'noeval-if', 'prevent-eval-if',
  'prevent-bab', 'nobab', 'bab-defuser',
  'trusted-suppress-native-method',
  'trusted-replace-argument',
  'nowebrtc',
];
const SHIELD_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'];
const ELSEWHERE = ['shop.example', 'tv.youtube.com', 'youtube.example'];

const FLAG_ON = { featureFlags: { shieldHostNewScriptlets: true } };
const DOC_START = { featureFlags: { docStartScriptlets: true } };

/** One list rule per held name, and one old scriptlet, all scoped to `domains`. */
function sources(domains) {
  return {
    easylist: {
      cosmetic: { generic: [], domainSpecific: {}, exceptions: {}, genericExcludedDomains: [] },
      scriptlets: [
        { name: 'set-constant', domains, args: ['adsEnabled', 'false'] },
        ...HELD.map((name) => ({ name, domains, args: ['x'] })),
      ],
    },
  };
}
const EVERYWHERE = sources(['youtube.com', 'shop.example', 'youtube.example']);

const sender = (hostname, frameId = 0, tabId = 7) => {
  const url = `https://${hostname}/watch`;
  return { url, tab: { id: tabId, url }, frameId };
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

const getInitData = (chrome, hostname) =>
  chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname } }, sender(hostname));

async function start(options) {
  const loaded = await loadServiceWorker({ awaitReady: true, ...options });
  await loaded.hooks.whenScriptletRegistrationSettled();
  return loaded;
}
function stop({ hooks, teardown }) {
  hooks.cancelPendingStatsPersistForTest();
  teardown?.();
}

test('the flag ships off', async () => {
  const loaded = await start({});
  assert.equal(loaded.hooks.FEATURE_DEFAULTS.shieldHostNewScriptlets, false);
  assert.equal(loaded.hooks.isFeatureEnabled('shieldHostNewScriptlets'), false);
  stop(loaded);
});

for (const host of SHIELD_HOSTS) {
  test(`on ${host} the new scriptlets are not injected, and the old ones still are`, async () => {
    const loaded = await start({ packagedSources: EVERYWHERE });
    const handed = injectedNames(loaded.chrome);

    await getInitData(loaded.chrome, host);

    assert.deepEqual(handed, [['set-constant']]);
    stop(loaded);
  });
}

for (const host of ELSEWHERE) {
  test(`on ${host}, which is not one of the shield's hosts, they are injected like any other`, async () => {
    const loaded = await start({ packagedSources: EVERYWHERE });
    const handed = injectedNames(loaded.chrome);

    await getInitData(loaded.chrome, host);

    assert.deepEqual(handed, [['set-constant', ...HELD]]);
    stop(loaded);
  });
}

test('a user\'s own rule is held back on the shield\'s hosts as well', async () => {
  const loaded = await start({
    seed: {
      userScriptletRules: [
        { name: 'noeval-if', domains: ['youtube.com'], args: ['ads'], excludedDomains: [] },
        { name: 'set-constant', domains: ['youtube.com'], args: ['a', 'true'], excludedDomains: [] },
      ],
    },
  });
  const handed = injectedNames(loaded.chrome);

  await getInitData(loaded.chrome, 'www.youtube.com');

  assert.deepEqual(handed, [['set-constant']]);
  stop(loaded);
});

test('with the flag on they are injected on the shield\'s hosts too', async () => {
  const loaded = await start({ packagedSources: EVERYWHERE, seed: FLAG_ON });
  const handed = injectedNames(loaded.chrome);

  await getInitData(loaded.chrome, 'www.youtube.com');

  assert.deepEqual(handed, [['set-constant', ...HELD]]);
  stop(loaded);
});

test('handed over in the reply (docStartScriptlets): held back there as well', async () => {
  // The reply leaves out names the bundle does not have, so only the held
  // names that are registered can show the difference.
  const registered = HELD.filter((name) => KNOWN_SCRIPTLET_NAMES.has(name));
  const loaded = await start({ packagedSources: EVERYWHERE, seed: DOC_START });
  const names = (reply) => JSON.parse(reply.scriptlets || '[]').map((pair) => pair[0]);

  assert.deepEqual(names(await getInitData(loaded.chrome, 'www.youtube.com')), ['set-constant']);
  assert.deepEqual(names(await getInitData(loaded.chrome, 'shop.example')), ['set-constant', ...registered]);
  stop(loaded);
});

test('injected by the fallback (docStartScriptlets): held back there as well', async () => {
  const registered = HELD.filter((name) => KNOWN_SCRIPTLET_NAMES.has(name));
  const loaded = await start({ packagedSources: EVERYWHERE, seed: DOC_START });
  const handed = injectedNames(loaded.chrome);
  const undelivered = (hostname) => loaded.chrome.runtime.sendMessage(
    { type: 'SCRIPTLETS_UNDELIVERED', payload: { hostname } }, sender(hostname),
  );

  assert.deepEqual(await undelivered('www.youtube.com'), { ok: true });
  assert.deepEqual(await undelivered('shop.example'), { ok: true });

  assert.deepEqual(handed, [['set-constant'], ['set-constant', ...registered]]);
  stop(loaded);
});

test('a rule held back is counted, by name, and the count reaches the error report', async () => {
  const loaded = await start({ packagedSources: EVERYWHERE });
  injectedNames(loaded.chrome);

  await getInitData(loaded.chrome, 'shop.example');
  assert.deepEqual(loaded.hooks.scriptletDiagnosticsSnapshot().heldOnShieldHosts, {}, 'nothing is held anywhere else');

  await getInitData(loaded.chrome, 'www.youtube.com');
  const snapshot = loaded.hooks.scriptletDiagnosticsSnapshot();
  assert.deepEqual(Object.keys(snapshot.heldOnShieldHosts).sort(), [...HELD].sort());
  for (const name of HELD) assert.ok(snapshot.heldOnShieldHosts[name] >= 1, name);
  assert.equal(snapshot.heldOnShieldHostsTotal,
    Object.values(snapshot.heldOnShieldHosts).reduce((sum, n) => sum + n, 0));

  const report = await loaded.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' });
  assert.deepEqual(report.scriptlets.heldOnShieldHosts, snapshot.heldOnShieldHosts);

  await loaded.chrome.runtime.sendMessage({ type: 'CLEAR_ERROR_REPORT' });
  assert.equal(loaded.hooks.scriptletDiagnosticsSnapshot().heldOnShieldHostsTotal, 0, 'and is cleared with the rest of it');
  stop(loaded);
});

test('a user\'s own held rule is counted as well: it does not do nothing without a trace', async () => {
  const loaded = await start({
    seed: {
      userScriptletRules: [{ name: 'nowebrtc', domains: ['youtube.com'], args: [], excludedDomains: [] }],
    },
  });
  injectedNames(loaded.chrome);

  await getInitData(loaded.chrome, 'www.youtube.com');

  assert.ok(loaded.hooks.scriptletDiagnosticsSnapshot().heldOnShieldHosts.nowebrtc >= 1);
  stop(loaded);
});

test('with the flag on nothing is held, so nothing is counted', async () => {
  const loaded = await start({ packagedSources: EVERYWHERE, seed: FLAG_ON });
  injectedNames(loaded.chrome);

  await getInitData(loaded.chrome, 'www.youtube.com');

  assert.equal(loaded.hooks.scriptletDiagnosticsSnapshot().heldOnShieldHostsTotal, 0);
  stop(loaded);
});

test('a frame that takes the reply and then the fallback has its held rules counted once', async () => {
  const loaded = await start({ packagedSources: EVERYWHERE, seed: DOC_START });
  injectedNames(loaded.chrome);

  await getInitData(loaded.chrome, 'www.youtube.com');
  const afterReply = { ...loaded.hooks.scriptletDiagnosticsSnapshot().heldOnShieldHosts };
  await loaded.chrome.runtime.sendMessage(
    { type: 'SCRIPTLETS_UNDELIVERED', payload: { hostname: 'www.youtube.com' } }, sender('www.youtube.com'),
  );

  assert.ok(Object.keys(afterReply).length > 0, 'precondition: the reply held something back');
  assert.deepEqual([...new Set(Object.values(afterReply))], [1], 'each held rule once for the reply');
  assert.deepEqual(loaded.hooks.scriptletDiagnosticsSnapshot().heldOnShieldHosts, afterReply, 'and not again for the fallback');
  stop(loaded);
});
