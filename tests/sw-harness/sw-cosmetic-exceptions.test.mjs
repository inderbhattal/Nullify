/**
 * Cosmetic exceptions are honoured by subtraction, never by a counter-rule
 * (docs/REVIEW-2026-12.md Y1 / C1).
 *
 * `site#@#selector` used to be emitted as
 *
 *     selector { display: revert !important; visibility: revert !important; }
 *
 * and inserted from the USER origin. `revert` there rolls the property back
 * to the user-agent default, which discards the *site's own* stylesheet along
 * with our hide rule: an element the site keeps at `display:none` became
 * `display:block`. On YouTube the excepted selector is `.video-ads` — the
 * player's ad container, hidden by YouTube whenever no ad is playing — and the
 * forced-visible container made the shield mute the real video and run it at
 * 16x. Reproduced in Chrome on live YouTube; 1,302 such selectors shipped on
 * 1,005 domains.
 *
 * The fix moves every generic selector that some site excepts out of the
 * shared generic sheet and into the per-page CSS, where a page's exceptions
 * simply leave it out.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';

const SOURCES = {
  easylist: {
    cosmetic: {
      // `.video-ads` is excepted by one site below, so it is "exception-prone";
      // `.plain-generic` is excepted by nobody.
      generic: ['.video-ads', '.plain-generic'],
      domainSpecific: {
        'tube.example': ['.site-rule', '.site-rule-excepted'],
        'nogeneric.example': ['.nogeneric-site-rule'],
      },
      exceptions: {
        'tube.example': ['.video-ads', '.site-rule-excepted'],
      },
      genericExcludedDomains: ['nogeneric.example'],
    },
    scriptlets: [],
  },
};

function pageSender(url, tabId = 7) {
  return { url, tab: { id: tabId, url }, frameId: 0 };
}

/** Everything a page on `url` is given to hide things with, from both paths. */
async function cssGivenTo({ chrome, hooks }, url) {
  const res = await chrome.runtime.sendMessage(
    { type: 'GET_INIT_DATA', payload: { hostname: new URL(url).hostname } },
    pageSender(url),
  );
  assert.equal(res.error, undefined);

  const before = chrome.calls.filter((c) => c.api === 'scripting.insertCSS').length;
  await hooks.performEarlyInjection(7, 0, url);
  const inserted = chrome.calls
    .filter((c) => c.api === 'scripting.insertCSS')
    .slice(before)
    .map((c) => c.css);

  return { res, inserted, all: [res.cssText, res.exceptionCss, ...inserted].filter(Boolean).join('\n') };
}

const hides = (css, selector) =>
  new RegExp(`(^|[,\\n])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(,|\\{)`).test(css);

test('C1: no CSS given to an excepting site mentions `revert`', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  const { res, all } = await cssGivenTo(sw, 'https://tube.example/watch');

  assert.equal(/revert/.test(all), false,
    'an exception must never be expressed as a rule that overrides the page');
  assert.ok(!res.exceptionCss, 'no exception stylesheet is sent to the content script');

  sw.hooks.cancelPendingStatsPersistForTest();
});

test('C1: an excepted generic selector is simply absent for that site', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  const { all } = await cssGivenTo(sw, 'https://tube.example/watch');

  assert.equal(hides(all, '.video-ads'), false,
    'the excepted generic selector must not be hidden on the excepting site');
  assert.equal(hides(all, '.site-rule-excepted'), false,
    'nor an excepted site-specific one');
  assert.equal(hides(all, '.plain-generic'), true, 'other generic rules still apply there');
  assert.equal(hides(all, '.site-rule'), true, 'and so do its other site rules');

  sw.hooks.cancelPendingStatsPersistForTest();
});

test('C1: the exception covers subdomains of the excepting site', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  const { all } = await cssGivenTo(sw, 'https://www.tube.example/watch');

  assert.equal(hides(all, '.video-ads'), false);
  assert.equal(hides(all, '.plain-generic'), true);

  sw.hooks.cancelPendingStatsPersistForTest();
});

test('C1 (didn\'t re-break): every other site still hides the excepted generic selector', async () => {
  // The selector left the shared sheet; it must come back through each page's
  // own CSS, or one site's exception would un-hide it everywhere.
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  for (const url of ['https://other.example/', 'https://news.other.example/a']) {
    const { res, inserted, all } = await cssGivenTo(sw, url);
    assert.equal(hides(all, '.video-ads'), true, `${url}: still hidden`);
    assert.equal(hides(all, '.plain-generic'), true, `${url}: still hidden`);
    assert.equal(hides(res.cssText, '.video-ads'), true,
      `${url}: delivered in the page's own CSS`);
    assert.equal(inserted.some((css) => hides(css, '.video-ads')), true,
      `${url}: and in the CSS inserted at navigation commit`);
  }

  sw.hooks.cancelPendingStatsPersistForTest();
});

test('C1: the shared generic sheet no longer contains exception-prone selectors', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  const stored = await sw.chrome.storage.local.get(['genericCss', 'genericExceptionProne']);

  assert.equal(hides(stored.genericCss, '.video-ads'), false);
  assert.equal(hides(stored.genericCss, '.plain-generic'), true);
  assert.deepEqual(stored.genericExceptionProne.selectors, ['.video-ads']);

  sw.hooks.cancelPendingStatsPersistForTest();
});

test('C1 (didn\'t re-break): a host with generic hiding off gets no generic selectors at all', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  const { all } = await cssGivenTo(sw, 'https://nogeneric.example/');

  assert.equal(hides(all, '.plain-generic'), false, 'not from the shared sheet');
  assert.equal(hides(all, '.video-ads'), false, 'and not from the per-page share of it either');
  assert.equal(hides(all, '.nogeneric-site-rule'), true, 'its own rules still apply');

  sw.hooks.cancelPendingStatsPersistForTest();
});

test('C1: a worker restart restores the split from storage', async () => {
  const first = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });
  await cssGivenTo(first, 'https://other.example/');
  first.hooks.cancelPendingStatsPersistForTest();

  // Same "disk", new worker: nothing is rebuilt, the caches come from storage.
  const second = await loadServiceWorker({
    stub: first.chrome,
    idb: first.idb,
    awaitReady: true,
    packagedSources: SOURCES,
  });

  const excepting = await cssGivenTo(second, 'https://tube.example/');
  assert.equal(hides(excepting.all, '.video-ads'), false);
  const other = await cssGivenTo(second, 'https://fresh.example/');
  assert.equal(hides(other.all, '.video-ads'), true,
    'a host first seen after the restart still gets the exception-prone selector');

  second.hooks.cancelPendingStatsPersistForTest();
});

test('C1: a user exception for a generic list selector is honoured, and only where it applies', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  const applied = await sw.chrome.runtime.sendMessage({
    type: 'SET_USER_FILTERS',
    payload: { filters: 'mine.example#@#.plain-generic' },
  });
  assert.equal(applied.error, undefined);

  const mine = await cssGivenTo(sw, 'https://mine.example/');
  assert.equal(hides(mine.all, '.plain-generic'), false,
    'the user\'s exception must take the selector out for their site');
  assert.equal(/revert/.test(mine.all), false);

  const other = await cssGivenTo(sw, 'https://other.example/');
  assert.equal(hides(other.all, '.plain-generic'), true, 'everyone else keeps the rule');

  // Removing the exception puts the selector back in the shared sheet.
  await sw.chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: '' } });
  const stored = await sw.chrome.storage.local.get(['genericCss', 'genericExceptionProne']);
  assert.equal(hides(stored.genericCss, '.plain-generic'), true);
  assert.deepEqual(stored.genericExceptionProne.userExceptions, []);

  sw.hooks.cancelPendingStatsPersistForTest();
});

test('C1: an index built by the previous schema is rebuilt, not reused', async () => {
  // v4 and earlier stored the whole generic set in one sheet and shipped `revert` rules in
  // the page bundles. Neither may be served after the upgrade.
  const sw = await loadServiceWorker({
    awaitReady: true,
    packagedSources: SOURCES,
    seed: {
      ruleDataVersion: 'rv4-0badc0de',
      genericCss: '.video-ads,.plain-generic { display: none !important; visibility: hidden !important; }',
      bloomFilter: { format: 1, size: 64, hashes: 4, data: [0, 0] },
    },
  });

  const stored = await sw.chrome.storage.local.get(['genericCss', 'ruleDataVersion']);
  assert.match(stored.ruleDataVersion, /^rv5-/);
  assert.equal(hides(stored.genericCss, '.video-ads'), false);

  const { all } = await cssGivenTo(sw, 'https://tube.example/');
  assert.equal(hides(all, '.video-ads'), false);
  assert.equal(/revert/.test(all), false);

  sw.hooks.cancelPendingStatsPersistForTest();
});
