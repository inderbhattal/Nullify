/**
 * `docStartScriptlets` through the service worker.
 *
 * Flag off (the default, and every user who never stored the flag): the worker
 * injects scriptlets exactly as it did — `ensureScriptletRegistry`'s four
 * `executeScript` calls and the `executeScriptlets` one — and makes no Chrome
 * call it did not make before the flag existed. The first tests pin that
 * against sequences recorded from the worker before this change.
 *
 * Flag on: the specs travel in the GET_INIT_DATA reply, the worker injects
 * nothing, and the boot/relay pair is registered as content scripts. A frame
 * the pair did not reach says so (SCRIPTLETS_UNDELIVERED) and gets the old
 * injection, from specs the worker recomputes itself.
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

/** Sender shape of our content script in a page. */
const contentSender = (url = 'https://example.com/page', frameId = 0, tabId = 7) =>
  ({ url, tab: { id: tabId, url }, frameId });

const getInitData = (chrome, sender = contentSender(), hostname = 'example.com') =>
  chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname } }, sender);

const undelivered = (chrome, sender = contentSender(), payload = { hostname: 'example.com' }) =>
  chrome.runtime.sendMessage({ type: 'SCRIPTLETS_UNDELIVERED', payload }, sender);

/**
 * Answer `executeScript` like a page the scriptlet bundle is not loaded in
 * yet, keeping the stub's own call log: the first registry check fails, the
 * boot key seeds, the bundle loads, the second registry check passes.
 */
function scriptPageAnswers(chrome) {
  const injections = [];
  const logCall = chrome.scripting.executeScript;
  let registryChecks = 0;
  chrome.scripting.executeScript = async (injection) => {
    await logCall(injection);
    injections.push(injection);
    const name = injection.func?.name;
    let result = null;
    if (name === 'verifyScriptletRegistry') result = ++registryChecks > 1;
    else if (name === 'seedBootKey') result = true;
    return [{ result, frameId: injection.target.frameIds?.[0] ?? 0 }];
  };
  return injections;
}

const step = (injection) =>
  injection.func?.name || `files:${(injection.files || []).map((f) => f.split('/').pop()).join(',')}`;

const FIVE_CALLS = [
  'verifyScriptletRegistry',
  'seedBootKey',
  'files:scriptlets-world.js',
  'verifyScriptletRegistry',
  'executeScriptlets',
];

/** One Chrome call as a line: the API, and the argument that tells two calls apart. */
function signature(call) {
  const parts = [call.api];
  if (call.keys !== undefined) parts.push(JSON.stringify(call.keys));
  if (call.ids !== undefined) parts.push(JSON.stringify(call.ids));
  if (call.entries !== undefined) parts.push(Object.keys(call.entries).sort().join(','));
  if (call.api === 'scripting.executeScript') {
    parts.push(call.hasFunc ? 'func' : `files:${(call.files || []).map((f) => f.split('/').pop())}`);
  }
  return parts.join(' ');
}

const pairCalls = (chrome) => chrome.calls.filter((call) =>
  call.api.startsWith('scripting.') && Array.isArray(call.ids) && call.ids.some((id) => PAIR.includes(id)));

const executeCount = (chrome) => chrome.calls.filter((call) => call.api === 'scripting.executeScript').length;

const pair = (chrome) => PAIR.map((id) => chrome.scripting._registered.get(id));

// ---------------------------------------------------------------------------
// Flag never stored
// ---------------------------------------------------------------------------

// Recorded from the worker at 0b54ee6, before `docStartScriptlets` existed:
// one worker start, then one GET_INIT_DATA from a page that has one scriptlet
// rule. Reads are part of the record.
const CALLS_AT_STARTUP = [
  'storage.set settings,userScriptletRules',
  'storage.get ["tabStats","totalBlockedToday","totalBlockedDate"]',
  'storage.get "nullify:inFlightStats"',
  'storage.get ["featureFlags"]',
  'storage.set nullify:inFlightStats',
  'storage.set tabStats',
  'storage.set totalBlockedToday',
  'storage.set totalBlockedDate',
  'storage.get ["bloomFilter"]',
  'storage.get ["ruleDataVersion"]',
  'storage.get ["ruleIndexState"]',
  'storage.get ["filterListsMeta"]',
  // A line stood here: `storage.set ruleDataVersion`. This worker is served no
  // packaged sources, and the version used to be computed for it all the same,
  // from "no sources", and stamped. A package whose sources cannot be read has
  // no version now, and nothing is stamped for it. No call was added.
  'storage.get ["bloomFilter"]',
  // The one line that moved since the record was made: the start-up read
  // carries one more key, `docStartRegistered`, so that a worker learns
  // "nothing of ours is registered" without a call of its own. Same call,
  // same position; no call was added.
  // Moved again, on purpose, with the worker's own copies of storage: the same
  // read carries `userScriptletRules` and `userCosmeticRules` as well, which
  // is what takes the three reads out of every page load below.
  // And once more, with `quietStats`: the same read carries `flagsSeen`, what
  // the flags that keep a record in storage.session were last seen as. Same
  // call, same position, and for a user who never stored a flag nothing else.
  'storage.get ["settings","allowlist","genericCss","genericProceduralRules","genericExceptionProne","genericCosmeticExcludedDomains","featureFlags","docStartRegistered","userScriptletRules","userCosmeticRules","flagsSeen"]',
  'dnr.getDynamicRules',
  'scripting.getRegisteredContentScripts ["nullify-youtube-shield"]',
  'scripting.registerContentScripts ["nullify-youtube-shield"]',
  'tabs.query',
  'storage.set nullify:shieldSweptLife',
  'tabs.query',
  'storage.get ["bloomFillThreshold"]',
  // Re-recorded on purpose, and only reads went: four calls a start repeated.
  // `storage.get ["settings"]` stood here and again three lines down (the
  // defaults check and the privacy settings: both are answered from the copy
  // the read above filled). Of three `dnr.getEnabledRulesets` the last is
  // gone (one reading after the update serves the log line and the returned
  // map), and so is the `dnr.getDynamicRules` before the last line (the
  // privacy rules are compared with the reading the allowlist check took).
  // tests/sw-harness/sw-start-readings.test.mjs has the reasons and the
  // cases where a second read is still made.
  //
  // Every call that changes something is here as it was, with its arguments.
  // The three `privacy.*` calls now stand together: they are one chain, the
  // rulesets are another, and the privacy chain no longer waits for a storage
  // read between its steps. Nothing orders one chain against the other.
  'storage.get ["userFilters","userFiltersApplied","userFiltersAppliedEngine"]',
  'storage.get ["lastUpdateCheck"]',
  'storage.get ["enabledRulesets"]',
  // Moved with `privacyApplyOnChange`, which adds no call here and takes none
  // away: the privacy chain now waits, before its first step, for the flags
  // that decide it to have been read. By then they have, so it waits a few
  // turns and no call, and its three calls fall between the ruleset chain's
  // again. They are the same three, in the order they always had.
  'dnr.getEnabledRulesets',
  'privacy.webRTC.set',
  'dnr.updateEnabledRulesets',
  'storage.get ["filterListsMeta"]',
  'privacy.hyperlinkAuditing.set',
  'dnr.getEnabledRulesets',
  'privacy.thirdPartyCookies.clear',
  'alarms.create',
  'alarms.create',
  'dnr.updateDynamicRules',
];
// Re-recorded on purpose. Three reads stood here, between the message and the
// first injection: `storage.get ["settings"]`, `storage.get
// ["userScriptletRules"]` and, for a hostname's first page,
// `storage.get ["userCosmeticRules"]`. The worker answers all three from its
// own copy now (tests/sw-harness/sw-stored-copies.test.mjs); nothing was added
// and no other call moved.
const CALLS_FOR_ONE_PAGE = [
  'runtime.sendMessage',
  'scripting.executeScript func',
  'scripting.executeScript func',
  'scripting.executeScript files:scriptlets-world.js',
  'scripting.executeScript func',
  'scripting.executeScript func',
];
// Re-recorded on purpose: `"networkStatsAvailable":true` and
// `"settings":{"enabled":true,"showBadge":true}` stood after `isAllowed`.
// Nothing on the page side read either (tests/sw-harness/sw-init-reply.test.mjs),
// so they no longer travel. What is left is in the order it was.
const REPLY_FOR_ONE_PAGE = '{"isAllowed":false,'
  + '"cosmeticRules":{"generic":[],"domainSpecific":[],"exceptions":[]},'
  + '"cssText":"","genericProceduralRules":[],"earlyCssApplied":false}';

test('never enabled: start-up and a page load make exactly the Chrome calls they made before', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, seed: { userScriptletRules: [NOEVAL] } });
  const injections = scriptPageAnswers(chrome);
  const startup = chrome.calls.length;

  const reply = await getInitData(chrome);

  const all = chrome.calls.entries.map(signature);
  assert.deepEqual(all.slice(0, startup), CALLS_AT_STARTUP, 'no call was added to a worker start');
  assert.deepEqual(all.slice(startup), CALLS_FOR_ONE_PAGE, 'nor to a page load');
  assert.deepEqual(injections.map(step), FIVE_CALLS);
  // Re-recorded on purpose: the page used to be handed the whole stored rule,
  // with every domain it is scoped to. It is handed a name and its arguments.
  assert.deepEqual(injections.at(-1).args, [hooks.SCRIPTLET_REGISTRY_KEY, [{ name: 'noeval', args: [] }]],
    'and the page is handed the scriptlet, not the rule');
  assert.equal(JSON.stringify(reply), REPLY_FOR_ONE_PAGE, 'the reply is byte-for-byte what it was');
  assert.equal(hooks.FEATURE_DEFAULTS.docStartScriptlets, false, 'the flag ships off');
  assert.equal(hooks.isFeatureEnabled('docStartScriptlets'), false);

  hooks.cancelPendingStatsPersistForTest();
});

test('never enabled: the fallback message is refused and injects nothing', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, seed: { userScriptletRules: [NOEVAL] } });

  assert.deepEqual(await undelivered(chrome), { ok: false });

  assert.equal(executeCount(chrome), 0);
  assert.deepEqual(pairCalls(chrome), []);
  hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// Flag on: the reply carries the specs
// ---------------------------------------------------------------------------

test('flag on: the specs travel in the reply and the worker injects nothing', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: { ...FLAG_ON, userScriptletRules: [NOEVAL, rule('set-constant', ['adsEnabled', 'false'])] },
  });
  assert.equal(hooks.isFeatureEnabled('docStartScriptlets'), true);

  const reply = await getInitData(chrome);

  assert.equal(reply.scriptlets, '[["noeval",[]],["set-constant",["adsEnabled","false"]]]');
  assert.equal(executeCount(chrome), 0, 'one round trip, not five more');
  assert.doesNotMatch(reply.scriptlets, /example\.com|domains|excludedDomains/,
    'only a name and its arguments leave the worker, never the rule');
  // Everything else in the reply is what the flag-off reply carries.
  const { scriptlets: _scriptlets, ...rest } = reply;
  assert.equal(JSON.stringify(rest), REPLY_FOR_ONE_PAGE);

  hooks.cancelPendingStatsPersistForTest();
});

test('flag on: the pair is registered as content scripts at start-up', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, seed: FLAG_ON });

  const [boot, relay] = pair(chrome);
  assert.deepEqual(boot, {
    id: SCRIPTLET_BOOT_SCRIPT_ID,
    matches: ['*://*/*'],
    excludeMatches: [],
    js: ['scriptlets-main.js'],
    runAt: 'document_start',
    world: 'MAIN',
    allFrames: false,
    persistAcrossSessions: true,
  });
  assert.deepEqual(relay, { ...boot, id: SCRIPTLET_RELAY_SCRIPT_ID, js: ['scriptlet-relay.js'], world: 'ISOLATED' });
  assert.equal(chrome.scripting._registered.has('nullify-youtube-shield'), true, 'the shield keeps its own registration');

  hooks.cancelPendingStatsPersistForTest();
});

test('flag on: a user filter still cannot reach a trusted scriptlet', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: {
      ...FLAG_ON,
      userScriptletRules: [
        rule('trusted-set-constant', ['window.x', '{"a":1}']),
        rule('tsc', ['window.y', '2'], []),
        rule('trusted-replace-fetch-response', ['a', 'b']),
        NOEVAL,
      ],
    },
  });

  const reply = await getInitData(chrome);

  assert.equal(reply.scriptlets, '[["noeval",[]]]', 'the gate runs before the reply is built');
  assert.equal(hooks.scriptletDiagnosticsSnapshot().refusedUntrustedTotal, 3);
  hooks.cancelPendingStatsPersistForTest();
});

test('flag on: the settings-derived scriptlets keep their top-frame and YouTube conditions', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: {
      ...FLAG_ON,
      settings: { enabled: true, showBadge: true, fingerprintProtection: true, enhancedStealth: true, stealthPersona: 'default' },
      userScriptletRules: [NOEVAL],
    },
  });

  const top = await getInitData(chrome, contentSender('https://example.com/page', 0));
  assert.equal(top.scriptlets,
    '[["noeval",[]],["fingerprint-noise",[]],["battery-spoof",[]],["bot-stealth",["default"]]]');

  const youtube = await getInitData(chrome, contentSender('https://www.youtube.com/watch?v=x', 0), 'www.youtube.com');
  assert.equal(youtube.scriptlets, '[["bot-stealth",["default"]]]', 'no fingerprint noise on the shield\'s hosts');

  assert.equal(executeCount(chrome), 0);

  // A sub-frame is not handed anything: the worker injects it when it asks, as
  // it does without the flag, with the rules and none of the extras.
  const injections = scriptPageAnswers(chrome);
  const frame = await getInitData(chrome, contentSender('https://example.com/frame', 3));
  assert.equal('scriptlets' in frame, false);
  assert.deepEqual(injections.map(step), FIVE_CALLS);
  assert.deepEqual(injections.at(-1).args[1], [{ name: 'noeval', args: [] }]);
  assert.deepEqual(injections.at(-1).target, { tabId: 7, frameIds: [3] });
  hooks.cancelPendingStatsPersistForTest();
});

test('flag on: a sender with no tab is handed no specs, as it was injected with none', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: { ...FLAG_ON, userScriptletRules: [rule('noeval', [], [])] },
  });

  // An extension page: no `sender.tab`.
  const reply = await chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: 'example.com' } });

  assert.equal(reply.scriptlets, '');
  assert.equal(executeCount(chrome), 0);
  hooks.cancelPendingStatsPersistForTest();
});

test('flag on: a rule naming a scriptlet that does not exist is counted in the worker and left out', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: { ...FLAG_ON, userScriptletRules: [rule('no-such-scriptlet', ['x']), NOEVAL] },
  });

  const reply = await getInitData(chrome);

  assert.equal(reply.scriptlets, '[["noeval",[]]]');
  assert.deepEqual(hooks.scriptletDiagnosticsSnapshot().unknown, { 'no-such-scriptlet': 1 },
    'the signal executeScriptlets used to carry back from the page (§5.22)');
  hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// Flag on: the allowlist
// ---------------------------------------------------------------------------

test('flag on: an allowlisted host is excluded from the pair and handed no specs', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: { ...FLAG_ON, allowlist: ['example.com'], userScriptletRules: [NOEVAL] },
  });

  for (const script of pair(chrome)) assert.deepEqual(script.excludeMatches, ['*://*.example.com/*']);

  for (const url of ['https://example.com/', 'https://www.example.com/', 'https://shop.example.com/cart']) {
    const reply = await getInitData(chrome, contentSender(url), new URL(url).hostname);
    assert.equal(reply.isAllowed, true, url);
    assert.equal(reply.scriptlets, '', url);
  }
  assert.equal(executeCount(chrome), 0);
  hooks.cancelPendingStatsPersistForTest();
});

test('flag on: allowing and disallowing a site moves the exclusion on both scripts', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, seed: FLAG_ON });
  for (const script of pair(chrome)) assert.deepEqual(script.excludeMatches, []);

  await hooks.allowSite('news.example');
  for (const script of pair(chrome)) assert.deepEqual(script.excludeMatches, ['*://*.news.example/*']);

  await hooks.disallowSite('news.example');
  for (const script of pair(chrome)) assert.deepEqual(script.excludeMatches, []);

  const writes = pairCalls(chrome).map((call) => call.api.replace('scripting.', ''))
    .filter((api) => api !== 'getRegisteredContentScripts');
  assert.deepEqual(writes, ['registerContentScripts', 'updateContentScripts', 'updateContentScripts'],
    'registered once, then only the exclusions are rewritten');
  hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// Worker restarts, and switching the flag off
// ---------------------------------------------------------------------------

test('flag on: a second worker life reads the registration and writes nothing', async () => {
  const first = await loadServiceWorker({ awaitReady: true, seed: { ...FLAG_ON, allowlist: ['example.com'] } });
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();
  first.chrome.calls.clear();

  const second = await loadServiceWorker({
    stub: first.chrome, idb: first.idb, awaitReady: true, seed: { ...FLAG_ON, allowlist: ['example.com'] },
  });

  assert.deepEqual(pairCalls(second.chrome).map((call) => call.api), ['scripting.getRegisteredContentScripts']);
  assert.equal(pair(second.chrome).filter(Boolean).length, 2);
  second.hooks.cancelPendingStatsPersistForTest();
});

test('flag on: a registration Chrome dropped is restored by the next worker life', async () => {
  const first = await loadServiceWorker({ awaitReady: true, seed: FLAG_ON });
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();
  for (const id of PAIR) first.chrome.scripting._registered.delete(id); // an update clears dynamic scripts

  const second = await loadServiceWorker({ stub: first.chrome, idb: first.idb, awaitReady: true, seed: FLAG_ON });

  assert.equal(pair(second.chrome).filter(Boolean).length, 2);
  second.hooks.cancelPendingStatsPersistForTest();
});

test('flag switched off: the pair is removed, and pages are injected the old way from the next worker life', async () => {
  const first = await loadServiceWorker({ awaitReady: true, seed: { ...FLAG_ON, userScriptletRules: [NOEVAL] } });
  assert.equal(pair(first.chrome).filter(Boolean).length, 2);
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();

  // The life that cleans up. Pages that loaded before the unregister landed
  // still hold a boot, so this life keeps handing over (see
  // sw-docstart-consistency.test.mjs for why).
  const second = await loadServiceWorker({
    stub: first.chrome, idb: first.idb, awaitReady: true, seed: { ...FLAG_OFF, userScriptletRules: [NOEVAL] },
  });
  assert.deepEqual(pair(second.chrome), [undefined, undefined], 'no page gets a boot it will never hear from');
  assert.equal(second.chrome.scripting._registered.has('nullify-youtube-shield'), true);
  assert.equal(second.hooks.getDocStartRecord(), null, 'and nothing is on record any more');
  second.hooks.cancelPendingStatsPersistForTest();
  second.teardown();

  // The life after it: the old way, exactly.
  const third = await loadServiceWorker({
    stub: first.chrome, idb: first.idb, awaitReady: true, seed: { ...FLAG_OFF, userScriptletRules: [NOEVAL] },
  });
  const { chrome, hooks } = third;
  const injections = scriptPageAnswers(chrome);
  const reply = await getInitData(chrome);
  assert.deepEqual(injections.map(step), FIVE_CALLS);
  assert.equal('scriptlets' in reply, false);
  assert.equal(JSON.stringify(reply), REPLY_FOR_ONE_PAGE);
  assert.deepEqual(await undelivered(chrome), { ok: false }, 'and the fallback message is refused again');
  hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// Flag on: a frame the pair did not reach
// ---------------------------------------------------------------------------

test('fallback: a frame with no boot gets the five-call injection, from specs the worker builds', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: { ...FLAG_ON, userScriptletRules: [NOEVAL, rule('no-such-scriptlet', ['x'])] },
  });
  const injections = scriptPageAnswers(chrome);
  await getInitData(chrome, contentSender('https://example.com/page', 0, 9));
  assert.equal(injections.length, 0);

  // A hostile renderer adds specs of its own to the message.
  const reply = await undelivered(chrome, contentSender('https://example.com/page', 0, 9), {
    hostname: 'example.com',
    scriptlets: '[["trusted-set-constant",["x","1"]]]',
    specs: [{ name: 'trusted-set-constant', args: ['x', '1'] }],
  });

  assert.deepEqual(reply, { ok: true });
  assert.deepEqual(injections.map(step), FIVE_CALLS);
  for (const injection of injections) {
    assert.deepEqual(injection.target, { tabId: 9, frameIds: [0] }, 'the sender\'s own document, never one it names');
    assert.equal(injection.world, 'MAIN');
    assert.equal(injection.injectImmediately, true);
  }
  assert.deepEqual(injections.at(-1).args, [hooks.SCRIPTLET_REGISTRY_KEY, [{ name: 'noeval', args: [] }]],
    'nothing the renderer sent is run, the unknown name is not sent to the page, and no rule is');
  assert.deepEqual(hooks.scriptletDiagnosticsSnapshot().unknown, { 'no-such-scriptlet': 1 },
    'counted once for the frame, not again by the fallback');
  hooks.cancelPendingStatsPersistForTest();
});

test('fallback: the hostname comes from the sender, and an allowlisted or tab-less sender gets nothing', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: { ...FLAG_ON, allowlist: ['allowed.example'], userScriptletRules: [NOEVAL, rule('noeval', [], ['allowed.example'])] },
  });
  const injections = scriptPageAnswers(chrome);

  // A page on another host claims example.com's rules.
  assert.deepEqual(await undelivered(chrome, contentSender('https://other.example/'), { hostname: 'example.com' }),
    { ok: true });
  assert.equal(injections.length, 0, 'other.example has no rules, whatever hostname the payload names');

  assert.deepEqual(await undelivered(chrome, contentSender('https://allowed.example/'), { hostname: 'allowed.example' }),
    { ok: false });
  assert.deepEqual(await undelivered(chrome, { url: 'https://example.com/page' }), { ok: false }, 'no tab to inject into');
  assert.equal(injections.length, 0);
  hooks.cancelPendingStatsPersistForTest();
});
