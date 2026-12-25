/**
 * Entity scopes — `name.*` — and the literal `*` scope reach the pages they
 * name (docs/REVIEW-2026-12.md S1).
 *
 * uBO's "entity" form scopes one rule to a site under every public suffix:
 * `google.*##+js(…)` applies on google.com, www.google.co.uk, google.de. The
 * lists key such rules on the literal string `google.*`, and every lookup here
 * walked literal hostname ancestors only (`www.google.co.uk`, `google.co.uk`),
 * so none of them could match: 1,522 scriptlet rules and ~2,000 cosmetic
 * selectors in the shipped corpus were stored and never delivered.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';
import { entityKeys, scopeCoversHostname } from '../../src/shared/hostname.js';

const packagedSources = {
  easylist: {
    cosmetic: {
      generic: ['.plain-generic'],
      domainSpecific: {
        'shopsite.*': ['.entity-ad', '.entity-ad-excepted'],
        'www.shopsite.*': ['.www-entity-ad'],
        '*': ['.star-ad'],
        'literal.com': ['.literal-ad'],
        'quiet.com': ['.quiet-site-ad'],
      },
      exceptions: {
        'shopsite.*': ['.entity-ad-excepted'],
      },
      genericExcludedDomains: ['quiet.com'],
    },
    scriptlets: [
      { type: 'scriptlet', domains: ['shopsite.*'], name: 'noeval', args: [] },
      { type: 'scriptlet', domains: ['shopsite.*'], excludedDomains: ['shopsite.de'], name: 'nano-stb', args: ['x', '1000'] },
      { type: 'scriptlet', domains: ['other.com'], excludedDomains: ['shopsite.*'], name: 'aopr', args: ['never'] },
      { type: 'scriptlet', domains: ['literal.com'], name: 'aopw', args: ['literalOnly'] },
    ],
  },
};

const pageSender = (url) => ({ url, tab: { id: 7, url }, frameId: 0 });

async function pageRules({ chrome, hooks }, url) {
  const hostname = new URL(url).hostname;
  const res = await chrome.runtime.sendMessage(
    { type: 'GET_INIT_DATA', payload: { hostname } }, pageSender(url));
  assert.equal(res.error, undefined);
  const scriptlets = (await hooks.getScriptletRulesForPage(hostname)).map((r) => r.name).sort();
  return { css: res.cssText, scriptlets };
}

const hides = (css, selector) =>
  new RegExp(`(^|[,\\n}])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(,|\\{)`).test(css);

test('S1: entity keys replace the public suffix, for the host and each ancestor', () => {
  assert.deepEqual(entityKeys('www.google.co.uk'), ['www.google.*', 'google.*']);
  assert.deepEqual(entityKeys('google.com'), ['google.*']);
  assert.deepEqual(entityKeys('WWW.Google.DE.'), ['www.google.*', 'google.*'], 'normalized like every other lookup');
  assert.deepEqual(entityKeys('site.unlistedtld'), ['site.*'], 'an unlisted TLD is still a suffix');
  // Nothing registrable: no entity.
  for (const host of ['co.uk', 'com', 'localhost', '192.168.1.1', '[::1]', '']) {
    assert.deepEqual(entityKeys(host), [], host);
  }
});

test('S1: an entity scope covers the name under any suffix, and nothing that merely resembles it', () => {
  for (const host of ['shopsite.com', 'www.shopsite.co.uk', 'm.shopsite.de']) {
    assert.equal(scopeCoversHostname('shopsite.*', host), true, host);
  }
  for (const host of ['notshopsite.com', 'shopsite.evil.com', 'shopsiteplus.com', 'com']) {
    assert.equal(scopeCoversHostname('shopsite.*', host), false, host);
  }
  // Literal scopes are unchanged.
  assert.equal(scopeCoversHostname('literal.com', 'a.literal.com'), true);
  assert.equal(scopeCoversHostname('literal.com', 'literal.com.evil.net'), false);
});

test('S1: entity-scoped cosmetic and scriptlet rules reach the site under every suffix', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources });

  for (const url of ['https://shopsite.com/', 'https://www.shopsite.co.uk/p/1', 'https://m.shopsite.fr/']) {
    const { css, scriptlets } = await pageRules(sw, url);
    assert.equal(hides(css, '.entity-ad'), true, `${url}: the entity cosmetic rule applies`);
    assert.ok(scriptlets.includes('noeval'), `${url}: the entity scriptlet rule applies (${scriptlets})`);
  }
  sw.hooks.cancelPendingStatsPersistForTest();
});

test('S1: a subdomain-qualified entity applies to that subdomain only', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources });
  assert.equal(hides((await pageRules(sw, 'https://www.shopsite.com/')).css, '.www-entity-ad'), true);
  assert.equal(hides((await pageRules(sw, 'https://shopsite.com/')).css, '.www-entity-ad'), false);
  assert.equal(hides((await pageRules(sw, 'https://m.shopsite.com/')).css, '.www-entity-ad'), false);
  sw.hooks.cancelPendingStatsPersistForTest();
});

test('S1: entity exceptions and `~` exclusions are honoured', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources });

  // `shopsite.*#@#.entity-ad-excepted` cancels the hide wherever the entity applies.
  const uk = await pageRules(sw, 'https://www.shopsite.co.uk/');
  assert.equal(hides(uk.css, '.entity-ad-excepted'), false);
  assert.doesNotMatch(uk.css, /revert/);

  // `shopsite.*,~shopsite.de##+js(nano-stb…)`: every suffix but .de.
  assert.ok(uk.scriptlets.includes('nano-stb'));
  const de = await pageRules(sw, 'https://www.shopsite.de/');
  assert.equal(de.scriptlets.includes('nano-stb'), false, 'a literal exclusion carves one suffix out of an entity');
  assert.ok(de.scriptlets.includes('noeval'), 'the other entity rule still applies there');

  // `other.com,~shopsite.*`: an entity exclusion never makes a rule appear.
  assert.equal(uk.scriptlets.includes('aopr'), false);
  sw.hooks.cancelPendingStatsPersistForTest();
});

test('S1 (didn\'t re-break): entity rules do not leak to other sites, and literal rules are unchanged', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources });

  for (const url of ['https://notshopsite.com/', 'https://shopsite.evil.com/', 'https://example.org/']) {
    const { css, scriptlets } = await pageRules(sw, url);
    assert.equal(hides(css, '.entity-ad'), false, `${url}: must not get the entity cosmetic rule`);
    assert.deepEqual(scriptlets, [], `${url}: must not get an entity scriptlet rule`);
  }

  const literal = await pageRules(sw, 'https://www.literal.com/');
  assert.equal(hides(literal.css, '.literal-ad'), true);
  assert.deepEqual(literal.scriptlets, ['aopw']);
  const otherSuffix = await pageRules(sw, 'https://literal.net/');
  assert.equal(hides(otherSuffix.css, '.literal-ad'), false, 'a literal scope is not widened into an entity');
  assert.deepEqual(otherSuffix.scriptlets, []);
  sw.hooks.cancelPendingStatsPersistForTest();
});

test('S1: a rule scoped to `*` applies everywhere generic hiding does', async () => {
  const sw = await loadServiceWorker({ awaitReady: true, packagedSources });
  assert.equal(hides((await pageRules(sw, 'https://example.org/')).css, '.star-ad'), true);
  assert.equal(hides((await pageRules(sw, 'https://shopsite.com/')).css, '.star-ad'), true);

  // A host with generic hiding switched off ($generichide) gets its own
  // rules and none of the every-site ones.
  const quiet = await pageRules(sw, 'https://quiet.com/');
  assert.equal(hides(quiet.css, '.quiet-site-ad'), true);
  assert.equal(hides(quiet.css, '.star-ad'), false);
  sw.hooks.cancelPendingStatsPersistForTest();
});

test('S1: the user\'s own entity-scoped lines apply', async () => {
  const sw = await loadServiceWorker({
    awaitReady: true,
    packagedSources,
    seed: {
      userCosmeticRules: {
        generic: [], genericExceptions: [],
        domainSpecific: { 'shopsite.*': ['.user-entity-ad'] },
        domainExceptions: { 'shopsite.*': ['.entity-ad'] },
      },
    },
  });
  const { css } = await pageRules(sw, 'https://www.shopsite.com.au/');
  assert.equal(hides(css, '.user-entity-ad'), true);
  assert.equal(hides(css, '.entity-ad'), false, 'a user entity exception cancels the list rule');
  assert.equal(hides((await pageRules(sw, 'https://example.org/')).css, '.user-entity-ad'), false);
  sw.hooks.cancelPendingStatsPersistForTest();
});
