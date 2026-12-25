/**
 * Rule lookup must use the page's real hostname (docs/REVIEW-2026-12.md Y2).
 *
 * Filter lists scope rules to the exact host: `www.youtube.com##+js(…)`. The
 * worker stripped the `www.` label from the page hostname before every lookup,
 * so the walk went `youtube.com` → `com` and never visited the
 * `www.youtube.com` key. Measured against the vendored lists: 30 scriptlet
 * rules apply to www.youtube.com and 1 was delivered; 37 → 1 on
 * www.facebook.com. No existing test caught it because every fixture used a
 * hostname without a `www.` label.
 *
 * The strip is still correct for the allowlist ("example.com" covers the site
 * however it is reached), which the last tests here pin.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';

const WWW_COSMETIC = '.rule-keyed-on-www';
const APEX_COSMETIC = '.rule-keyed-on-apex';

/** One list with a rule keyed on `www.<site>` and one keyed on the apex. */
const packagedSources = {
  'ubo-quick-fixes': {
    cosmetic: {
      generic: [],
      domainSpecific: {
        'www.wwwkeyed.example': [WWW_COSMETIC],
        'apexkeyed.example': [APEX_COSMETIC],
      },
      exceptions: {},
      genericExcludedDomains: [],
    },
    scriptlets: [
      { type: 'scriptlet', domains: ['www.wwwkeyed.example'], name: 'nano-stb', args: ['[native code]', '17000', '0.001'] },
      { type: 'scriptlet', domains: ['apexkeyed.example'], name: 'noeval', args: [] },
    ],
  },
};

/** Sender shape of our content script running in a web page. */
function pageSender(url, tabId = 7, frameId = 0) {
  return { url, tab: { id: tabId, url }, frameId };
}

const injectionCount = (chrome) =>
  chrome.calls.filter((c) => c.api === 'scripting.executeScript').length;

/** Ask for a page's rules the way content-main.js does. */
async function initDataFor(chrome, url, payloadHostname = new URL(url).hostname) {
  const before = injectionCount(chrome);
  const res = await chrome.runtime.sendMessage(
    { type: 'GET_INIT_DATA', payload: { hostname: payloadHostname } },
    pageSender(url),
  );
  return { res, scriptletsInjected: injectionCount(chrome) > before };
}

test('Y2: rules keyed on www.<site> reach a page on www.<site>', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });

  const { res, scriptletsInjected } = await initDataFor(chrome, 'https://www.wwwkeyed.example/watch');

  assert.equal(res.error, undefined);
  assert.ok(res.cssText.includes(WWW_COSMETIC),
    'a `www.site##selector` rule must be applied on www.site');
  assert.equal(scriptletsInjected, true,
    'a `www.site##+js(…)` rule must be injected on www.site');

  hooks.cancelPendingStatsPersistForTest();
});

test('Y2: the scriptlet lookup for a www page returns the www-keyed rule', async () => {
  // The same thing one layer down, so the delivered rule can be named.
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });
  await initDataFor(chrome, 'https://www.wwwkeyed.example/');

  const names = (await hooks.getScriptletRulesForPage('www.wwwkeyed.example')).map((r) => r.name);
  assert.deepEqual(names, ['nano-stb']);

  hooks.cancelPendingStatsPersistForTest();
});

test('Y2 (didn\'t re-break): rules keyed on the apex still reach www and apex pages', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });

  for (const url of ['https://www.apexkeyed.example/', 'https://apexkeyed.example/', 'https://m.apexkeyed.example/']) {
    const { res, scriptletsInjected } = await initDataFor(chrome, url);
    assert.ok(res.cssText.includes(APEX_COSMETIC), `${url}: apex cosmetic rule applies to the whole site`);
    assert.equal(scriptletsInjected, true, `${url}: apex scriptlet rule applies to the whole site`);
  }

  hooks.cancelPendingStatsPersistForTest();
});

test('Y2: a www-keyed rule is not widened to the apex or to sibling subdomains', async () => {
  // uBO semantics: `www.site` covers www.site and what is below it, nothing
  // beside or above it. Fixing the lookup must not turn into "treat www.site
  // as site".
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });

  for (const url of ['https://wwwkeyed.example/', 'https://m.wwwkeyed.example/']) {
    const { res, scriptletsInjected } = await initDataFor(chrome, url);
    assert.equal(res.cssText.includes(WWW_COSMETIC), false, `${url}: not covered by a www-keyed rule`);
    assert.equal(scriptletsInjected, false, `${url}: no www-keyed scriptlet`);
  }

  hooks.cancelPendingStatsPersistForTest();
});

test('Y2: early CSS injection on navigation commit uses the real hostname too', async () => {
  // `onCommitted` inserts the page CSS before the content script has even
  // asked; it had the same stripped-hostname lookup.
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });

  await hooks.performEarlyInjection(7, 0, 'https://www.wwwkeyed.example/watch');

  const inserted = chrome.calls.filter((c) => c.api === 'scripting.insertCSS').map((c) => c.css).join('\n');
  assert.ok(inserted.includes(WWW_COSMETIC));

  hooks.cancelPendingStatsPersistForTest();
});

test('Y2: a frame with no usable URL falls back to the claimed hostname, unstripped', async () => {
  // about:blank / srcdoc frames have no hostname of their own; the content
  // script reports the one it inherited.
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });

  const { res } = await initDataFor(chrome, 'about:blank', 'www.wwwkeyed.example');

  assert.ok(res.cssText.includes(WWW_COSMETIC));

  hooks.cancelPendingStatsPersistForTest();
});

test('Y2 (didn\'t re-break): an allowlist entry for the apex still covers the www host', async () => {
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    packagedSources,
    seed: { allowlist: ['wwwkeyed.example'] },
  });

  const { res, scriptletsInjected } = await initDataFor(chrome, 'https://www.wwwkeyed.example/');

  assert.equal(res.isAllowed, true, 'allowlisting example.com must cover www.example.com');
  assert.equal(scriptletsInjected, false, 'an allowlisted page gets no scriptlets');

  const before = chrome.calls.filter((c) => c.api === 'scripting.insertCSS').length;
  await hooks.performEarlyInjection(7, 0, 'https://www.wwwkeyed.example/');
  assert.equal(chrome.calls.filter((c) => c.api === 'scripting.insertCSS').length, before,
    'and no early CSS');

  hooks.cancelPendingStatsPersistForTest();
});

test('Y2 (didn\'t re-break): allowlisting from a www page stores and matches the apex', async () => {
  // The popup sends the normalized hostname; the entry must keep covering the
  // www host it was created from.
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });

  const allowed = await chrome.runtime.sendMessage({
    type: 'ALLOW_SITE',
    payload: { domain: 'www.wwwkeyed.example' },
  });
  assert.deepEqual(allowed.allowlist, ['wwwkeyed.example']);

  const { res } = await initDataFor(chrome, 'https://www.wwwkeyed.example/');
  assert.equal(res.isAllowed, true);

  hooks.cancelPendingStatsPersistForTest();
});
