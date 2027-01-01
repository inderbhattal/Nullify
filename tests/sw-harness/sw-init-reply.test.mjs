/**
 * The GET_INIT_DATA reply: what travels to every frame of every page.
 *
 * The reply carried fields nothing on the page side reads (`settings`,
 * `sanitizedUrl`, which cost a WASM call per frame to compute, and
 * `networkStatsAvailable`, which the popup reads from the statistics
 * messages, not from this one), and it carried the page's whole style sheet,
 * some 6 KB for a host with no rules of its own, also to frames it had just
 * told that the sheet was already applied (`earlyCssApplied: true`), which the
 * content script then does not use.
 *
 * These tests pin what the reply holds now, and what must not go with the
 * rest: the JSON copy of the rules that travels beside the binary one. That
 * copy is the fallback for a binary the page cannot decode, and a decode
 * failure once cost a release all of its procedural filtering.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { resolvePageRules } from '../../src/shared/rule-transport.js';
import { makeChromeStub } from './chrome-stub.mjs';
import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

// Every field the content script reads (src/content/content-main.js `main`,
// and `resolvePageRules`, which it hands the reply to).
const READ_BY_THE_PAGE = [
  'isAllowed', 'cssText', 'earlyCssApplied', 'hideToken', 'scriptlets',
  'cosmeticRules', 'cosmeticRulesBinary', 'genericProceduralRules',
];
const PAGE = 'https://example.com/';
// Chrome names every document, on the commit and on the message's sender.
const documentOf = (tabId, frameId, url) => `document:${tabId}:${frameId}:${url}`;
const sender = (url, frameId = 0, tabId = 1) => ({ url, frameId, documentId: documentOf(tabId, frameId, url), tab: { id: tabId, url } });
const page = (worker, url = PAGE, frameId = 0, tabId = 1) =>
  worker.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} }, sender(url, frameId, tabId));

async function start(options = {}) {
  const worker = await loadServiceWorker({ awaitReady: true, packagedSources: samplePackagedSources(), ...options });
  worker.hooks.cancelPendingStatsPersistForTest();
  return worker;
}

test('the reply holds what the content script reads, and nothing else', async () => {
  const replies = {};
  const plain = await start();
  replies['no flag stored'] = await page(plain);
  plain.teardown();
  const off = await start({ seed: { featureFlags: { singleCssInjection: false, docStartScriptlets: false } } });
  replies['both flags off'] = await page(off);
  off.teardown();

  const flags = await start({ seed: { featureFlags: { singleCssInjection: true, docStartScriptlets: true } } });
  replies['both flags, before the frame commits'] = await page(flags);
  await flags.hooks.handleCommitted({ tabId: 1, frameId: 0, url: PAGE, documentId: documentOf(1, 0, PAGE) });
  replies['both flags, early sheet applied'] = await page(flags);
  await flags.chrome.runtime.sendMessage({ type: 'ALLOW_SITE', payload: { domain: 'allowed.example' } });
  replies['an allowlisted site'] = await page(flags, 'https://allowed.example/');
  flags.teardown();

  // Last: once the WASM core is loaded, every later worker in this file has it.
  const wasm = await start({ wasm: 'real', seed: { featureFlags: { singleCssInjection: true } } });
  replies['WASM core'] = await page(wasm);
  wasm.teardown();

  for (const [when, reply] of Object.entries(replies)) {
    assert.equal(reply.error, undefined, when);
    // Prior code: settings and networkStatsAvailable in every reply, and
    // sanitizedUrl whenever the binary rules were sent.
    assert.deepEqual(Object.keys(reply).filter((key) => !READ_BY_THE_PAGE.includes(key)), [], when);
    assert.equal(typeof reply.isAllowed, 'boolean', when);
  }
  assert.equal(replies['an allowlisted site'].isAllowed, true);
  assert.equal(typeof replies['WASM core'].cosmeticRulesBinary, 'string', 'precondition: the binary rules travelled');
});

test('the fields the reply is limited to are the ones the content script reads', async () => {
  const main = await readFile(new URL('../../src/content/content-main.js', import.meta.url), 'utf8');
  const transport = await readFile(new URL('../../src/shared/rule-transport.js', import.meta.url), 'utf8');

  // Every field the content script takes off the reply by name...
  assert.deepEqual([...new Set([...main.matchAll(/initRes\??\.(\w+)/g)].map((use) => use[1]))].sort(),
    ['error', 'scriptlets'],
    'content-main.js reads a field of the reply this test does not know of: is it still sent?');
  // ...and every other place the reply goes.
  assert.equal(main.match(/\binitRes\b(?!\??\.)/g).length, 4,
    'the declaration, the assignment, one destructuring and one hand-over to resolvePageRules');
  assert.match(main, /const \{ isAllowed, cssText, earlyCssApplied, hideToken \} = initRes \|\| \{\};/);
  assert.match(main, /const finalRules = resolvePageRules\(initRes\);/);
  assert.match(transport, /const \{\s*cosmeticRules,\s*cosmeticRulesBinary,\s*genericProceduralRules,\s*\} = response \|\| \{\};/);
  // And the sheet is only ever used behind this test.
  assert.match(main, /if \(earlyCssApplied !== true\) \{\s*injectStyle\(FRAME_STYLE_ID, cssText\);\s*\}/);
  assert.equal(main.match(/\bcssText\b/g).length, 7, 'cssText is named in content-main.js outside the places this test has read');
});

test('a frame that is told its sheet is already applied is not sent the sheet again', async () => {
  const worker = await start({ seed: { featureFlags: { singleCssInjection: true } } });

  const before = await page(worker);
  assert.equal(before.earlyCssApplied, false);
  assert.match(before.cssText, /\.site-ad/, 'precondition: this page has a sheet, and a frame without it is sent it');

  await worker.hooks.handleCommitted({ tabId: 1, frameId: 0, url: PAGE, documentId: documentOf(1, 0, PAGE) });
  const after = await page(worker);

  assert.equal(after.earlyCssApplied, true);
  // Prior code: the same sheet again, for a content script that skips it.
  assert.equal('cssText' in after, false);
  assert.ok(JSON.stringify(before).length - JSON.stringify(after).length >= before.cssText.length,
    'the reply is smaller by the sheet');
  // Everything else is what it was.
  assert.deepEqual({ ...after, earlyCssApplied: false, cssText: before.cssText }, { ...before });
  worker.teardown();
});

test("a frame whose sheet is not applied is still sent it (didn't re-break)", async () => {
  // The flag on, and the insertion failed: told `false`, sent the sheet.
  const failing = await start({ seed: { featureFlags: { singleCssInjection: true } } });
  failing.chrome.scripting.insertCSS = async () => { throw new Error('Frame with ID 0 was removed.'); };
  await failing.hooks.handleCommitted({ tabId: 1, frameId: 0, url: PAGE, documentId: documentOf(1, 0, PAGE) }).catch(() => {});
  const failed = await page(failing);
  assert.equal(failed.earlyCssApplied, false);
  assert.match(failed.cssText, /\.site-ad/);

  // Another frame of the same tab, and the same frame in another tab: not applied there.
  await failing.hooks.handleCommitted({ tabId: 2, frameId: 0, url: PAGE, documentId: documentOf(2, 0, PAGE) }).catch(() => {});
  assert.match((await page(failing, PAGE, 3, 1)).cssText, /\.site-ad/);
  failing.teardown();

  // The flag off: no such field, and the sheet always.
  const plain = await start({ seed: { featureFlags: { singleCssInjection: false } } });
  await plain.hooks.handleCommitted({ tabId: 1, frameId: 0, url: PAGE, documentId: documentOf(1, 0, PAGE) });
  const reply = await page(plain);
  assert.equal('earlyCssApplied' in reply, false);
  assert.match(reply.cssText, /\.site-ad/);
  // A page with nothing to hide is sent an empty sheet, not a missing one.
  assert.equal((await page(plain, 'https://nothing-listed.example/')).cssText, '');
  plain.teardown();
});

test('the popup still learns whether network statistics are available', async () => {
  const stub = makeChromeStub();
  delete stub.declarativeNetRequest.onRuleMatchedDebug; // a packed build
  const worker = await start({ stub });
  assert.equal((await worker.chrome.runtime.sendMessage({ type: 'GET_TAB_STATS', payload: { tabId: 1 } })).networkStatsAvailable, false);
  assert.equal((await worker.chrome.runtime.sendMessage({ type: 'GET_DAILY_BLOCKED_TOTAL' })).networkStatsAvailable, false);
  worker.teardown();
});

test('the JSON rules still travel beside the binary ones, and still stand in for them', async () => {
  const worker = await start({ wasm: 'real', seed: { featureFlags: { singleCssInjection: true } } });
  await worker.chrome.runtime.sendMessage({
    type: 'SET_USER_FILTERS',
    payload: { filters: 'example.com##div:has-text(Sponsored)\nexample.com#@#.site-ad' },
  });
  await worker.hooks.handleCommitted({ tabId: 1, frameId: 0, url: PAGE, documentId: documentOf(1, 0, PAGE) });

  const reply = await page(worker);

  assert.equal(reply.earlyCssApplied, true, 'precondition: the leanest reply there is');
  assert.equal(typeof reply.cosmeticRulesBinary, 'string');
  assert.ok(reply.cosmeticRulesBinary.length > 0);
  assert.ok(reply.cosmeticRules.domainSpecific.length > 0, 'the JSON copy holds the procedural rule');

  const fromBinary = resolvePageRules(reply);
  assert.ok(fromBinary.domainSpecific.length > 0);
  for (const [what, binary] of Object.entries({ missing: undefined, 'not base64': '!!!', truncated: reply.cosmeticRulesBinary.slice(0, 8) })) {
    assert.deepEqual(resolvePageRules({ ...reply, cosmeticRulesBinary: binary }), fromBinary,
      `binary ${what}: the page applies the same rules from the JSON copy`);
  }
  worker.teardown();
});
