/**
 * Entity-scoped `$generichide` exceptions switch generic cosmetics off on the
 * sites they name, through every path that delivers them.
 *
 * uBO's unbreak list excepts whole families of streaming and link-shortener
 * sites from generic hiding with the entity form — `@@||userupload.*^$ghide`,
 * `@@*$ghide,domain=f1stream.*|fbstream.*|…` — because those sites plant a
 * bait element (`.ad-banner`, `.adsbox`) and treat a hidden one as proof of a
 * blocker. Both JS parsers refused any `*` in a scope domain, so 82 such lines
 * in the shipped corpus were dropped at build time and again at every runtime
 * refresh, and the exclusion list was matched as literal hostnames anyway.
 *
 * The parsers are covered by the shared vectors; this file is the other end:
 * given `name.*` in `genericExcludedDomains`, does the worker actually keep
 * generic CSS away from that site — and only from that site. There are four
 * consumers (`shouldSkipGenericCosmeticForHostname` call sites in the worker):
 * the shared generic sheet, the per-page share of it, the every-site `*`
 * scope, and the generic procedural rules.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';

import { loadServiceWorker } from './sw-loader.mjs';

const WASM_BUILT = existsSync(new URL('../../src/shared/wasm/nullify_core_bg.wasm', import.meta.url));

const SOURCES = {
  easylist: {
    cosmetic: {
      // `.video-ads` is excepted by one site below, so it travels in the
      // per-page CSS rather than the shared sheet; `.plain-generic` is in the
      // shared sheet; the `:has-text` one is a generic procedural rule.
      generic: ['.video-ads', '.plain-generic', '.promo:has-text(Sponsored)'],
      domainSpecific: {
        'tube.example': ['.site-rule'],
        'quietsite.*': ['.quiet-own-rule'],
        '*': ['.star-ad'],
      },
      exceptions: {
        'tube.example': ['.video-ads'],
      },
      genericExcludedDomains: ['quietsite.*'],
    },
    scriptlets: [],
  },
};

function pageSender(url, tabId = 7) {
  return { url, tab: { id: tabId, url }, frameId: 0 };
}

/** Everything a page on `url` is given to hide things with, from both paths. */
async function givenTo({ chrome, hooks }, url) {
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

  return {
    css: [res.cssText, ...inserted].filter(Boolean).join('\n'),
    procedural: res.genericProceduralRules || [],
  };
}

const hides = (css, selector) =>
  new RegExp(`(^|[,\\n}])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(,|\\{)`).test(css);

const GENERIC = ['.plain-generic', '.video-ads', '.star-ad'];

test('an entity $generichide exception keeps every generic rule off the site, under any suffix', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  for (const url of ['https://quietsite.com/', 'https://www.quietsite.co.uk/watch', 'https://m.quietsite.io/']) {
    const { css, procedural } = await givenTo(sw, url);
    for (const selector of GENERIC) {
      assert.equal(hides(css, selector), false, `${url}: ${selector} must not be applied`);
    }
    assert.deepEqual(procedural, [], `${url}: no generic procedural rule either`);
    assert.equal(hides(css, '.quiet-own-rule'), true, `${url}: the site's own rules still apply`);
  }

  sw.hooks.cancelPendingStatsPersistForTest();
});

test('(didn\'t re-break) the exception reaches no site that merely resembles the name', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources: SOURCES });

  for (const url of [
    'https://example.org/',
    'https://quietsite.evil.com/',   // the name is not directly under a public suffix
    'https://notquietsite.com/',
    'https://quietsitex.com/',
  ]) {
    const { css, procedural } = await givenTo(sw, url);
    for (const selector of GENERIC) {
      assert.equal(hides(css, selector), true, `${url}: ${selector} must still be applied`);
    }
    assert.equal(procedural.length, 1, `${url}: the generic procedural rule still applies`);
    assert.equal(hides(css, '.quiet-own-rule'), false, `${url}: and it gets none of the site's own`);
  }

  sw.hooks.cancelPendingStatsPersistForTest();
});

/**
 * The path an installed user is on between releases: the worker fetches the
 * list, the runtime parser extracts the scope exceptions, and the rebuilt
 * index is what the next navigation reads.
 */
async function refreshCarriesEntityExceptions({ wasm }) {
  const sw = await loadServiceWorker({
    awaitReady: true,
    wasm,
    packagedSources: {
      easylist: {
        cosmetic: { generic: ['.plain-generic'], domainSpecific: {}, exceptions: {}, genericExcludedDomains: [] },
        scriptlets: [],
      },
    },
  });
  const { hooks } = sw;
  assert.equal(hooks.isWasmReady(), wasm === 'real', 'the harness is on the path this case is about');

  // Before: nothing is excepted, so the site gets the generic sheet.
  assert.equal(hides((await givenTo(sw, 'https://www.streamsite.co.uk/')).css, '.plain-generic'), true);

  const listText = [
    '##.plain-generic',
    '@@||quietsite.*^$ghide',
    '@@*$ghide,domain=streamsite.*|literal-quiet.example',
    '@@||anime-update*.*^$ghide', // a URL wildcard: still refused, and harmless
  ].join('\n');
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://easylist.to/easylist/easylist.txt') {
      return { ok: true, status: 200, url: u, text: async () => listText };
    }
    throw new Error('offline');
  };

  const res = await hooks.checkFilterListUpdates();
  assert.deepEqual(res.updatedLists, ['easylist'], JSON.stringify(res));

  const stored = (await hooks.db.getAllFilterSources()).find((s) => s.listId === 'easylist');
  assert.deepEqual(
    [...stored.cosmetic.genericExcludedDomains].sort(),
    ['literal-quiet.example', 'quietsite.*', 'streamsite.*'],
    'the refreshed source must carry the entity entries',
  );

  for (const url of ['https://www.streamsite.co.uk/', 'https://quietsite.net/', 'https://literal-quiet.example/']) {
    assert.equal(hides((await givenTo(sw, url)).css, '.plain-generic'), false, `${url} is excepted now`);
  }
  for (const url of ['https://streamsite.evil.com/', 'https://anime-update.example.com/', 'https://example.org/']) {
    assert.equal(hides((await givenTo(sw, url)).css, '.plain-generic'), true, `${url} is not`);
  }

  hooks.cancelPendingStatsPersistForTest();
}

test('a runtime refresh carries entity $ghide lines from list text to the page', async () => {
  await refreshCarriesEntityExceptions({ wasm: null });
});

// Last in the file: once the real core is initialised it stays initialised for
// the rest of the process. With it up, the worker takes the source bundle from
// `parse_filter_source` — which does not model scope exceptions — and merges
// the JS parser's on top, so this is the production shape of the same path.
test('the same refresh with the WASM core up', {
  skip: WASM_BUILT ? false : 'WASM artifact not built (run `npm run build:wasm`)',
}, async () => {
  await refreshCarriesEntityExceptions({ wasm: 'real' });
});
