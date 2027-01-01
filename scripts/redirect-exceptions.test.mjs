/**
 * `@@…$redirect-rule` — withholding a stand-in (scripts/redirect-exceptions.mjs).
 *
 * The module answers one question for the compiler: given a redirect rule it
 * has just emitted and an exception from the lists, what block rule — if any
 * — takes the excepted requests away from the redirect? These tests pin the
 * two halves of that: when two filter patterns overlap, and what the
 * overlap's condition is.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { cancellationCondition, isMatchAllPattern, patternCovers } from './redirect-exceptions.mjs';

test('patternCovers: a pattern covers itself, with or without a trailing separator', () => {
  assert.equal(patternCovers('||example.com/a.js', '||example.com/a.js'), true);
  assert.equal(patternCovers('||example.com/a.js^', '||example.com/a.js'), true);
  assert.equal(patternCovers('||example.com/a.js', '||example.com/a.js^'), true);
  assert.equal(patternCovers('||Example.com/A.js', '||example.com/a.js'), true, 'filters are case-insensitive');
  assert.equal(patternCovers('/prebid-ads/adsensebase.js', '/prebid-ads/adsensebase.js'), true);
});

test('patternCovers: a host covers its paths and its subdomains, never the reverse', () => {
  assert.equal(patternCovers('||googletagmanager.com^', '||googletagmanager.com/gtm.js'), true);
  assert.equal(patternCovers('||googletagmanager.com/gtm.js', '||googletagmanager.com^'), false);
  assert.equal(patternCovers('||g.doubleclick.net/tag/js/gpt.js', '||securepubads.g.doubleclick.net/tag/js/gpt.js'), true);
  assert.equal(patternCovers('||securepubads.g.doubleclick.net/tag/js/gpt.js', '||g.doubleclick.net/tag/js/gpt.js'), false);
  assert.equal(patternCovers('||doubleclick.net^', '||notdoubleclick.net/x'), false, 'a label boundary, not a suffix');
  assert.equal(patternCovers('||example.com/ads/', '||example.com/ads/banner.js'), true);
  assert.equal(patternCovers('||example.com/ads/banner.js', '||example.com/ads/'), false);
});

test('patternCovers: wildcards on either side', () => {
  assert.equal(patternCovers('||amazon-adsystem.com/*/apstag.js', '||amazon-adsystem.com/aax2/apstag.js'), true);
  assert.equal(patternCovers('||amazon-adsystem.com/aax2/apstag.js', '||amazon-adsystem.com/*/apstag.js'), false);
  assert.equal(patternCovers('||amazon-adsystem.com/*apstag.js^', '||amazon-adsystem.com/aax2/apstag.js'), true);
  assert.equal(patternCovers('||amazon-adsystem.com^', '||amazon-adsystem.com/*/apstag.js'), true);
  // Not shown by one lucky expansion of the wildcard.
  assert.equal(patternCovers('||example.com/aa/x.js', '||example.com/*/x.js'), false);
});

test('patternCovers: a plain substring is on any host, so no host-anchored pattern covers it', () => {
  assert.equal(patternCovers('||example.com^', '/prebid-ads.js'), false);
  assert.equal(patternCovers('/prebid-ads', '||example.com/prebid-ads.js'), true);
  assert.equal(patternCovers('/ads.js', '/prebid-ads.js'), false);
  assert.equal(patternCovers('ads.js', '/prebid-ads.js'), true);
});

test('patternCovers: match-all covers everything and is covered by nothing else; regexes only by their own text', () => {
  assert.equal(isMatchAllPattern('*'), true);
  assert.equal(isMatchAllPattern(''), true);
  assert.equal(isMatchAllPattern('||x^'), false);
  assert.equal(patternCovers('*', '||example.com/a.js'), true);
  assert.equal(patternCovers('', '/x/'), true);
  assert.equal(patternCovers('||example.com^', '*'), false);
  assert.equal(patternCovers('/ads\\d+\\.js/', '/ads\\d+\\.js/'), true);
  assert.equal(patternCovers('/ads\\d+\\.js/', '||example.com/ads1.js'), false, 'a regex is never guessed at');
  assert.equal(patternCovers('||example.com^', '/ads\\d+\\.js/'), false);
});

// ---------------------------------------------------------------------------

const exception = (over = {}) => ({
  pattern: '||ads.example/lib.js',
  urlFilter: '||ads.example/lib.js',
  resourceName: null,
  types: null,
  excludedTypes: null,
  thirdParty: null,
  initiatorDomains: null,
  excludedInitiatorDomains: null,
  requestDomains: null,
  excludedRequestDomains: null,
  requestMethods: null,
  excludedRequestMethods: null,
  ...over,
});
const rule = (condition = {}, over = {}) => ({
  pattern: '||ads.example/lib.js',
  resourceName: 'noop.js',
  important: false,
  condition: { urlFilter: '||ads.example/lib.js', isUrlFilterCaseSensitive: false, resourceTypes: ['script'], ...condition },
  ...over,
});

test('patternCovers, strict: every URL the second pattern matches, not just the shortest one', () => {
  const strict = (a, b) => patternCovers(a, b, { strict: true });
  // The same text, a parent host, a path prefix: all of it is covered.
  assert.equal(strict('||example.com/a.js', '||example.com/a.js'), true);
  assert.equal(strict('||example.com^', '||example.com^'), true);
  assert.equal(strict('||example.com^', '||cdn.example.com/lib/ads.js'), true);
  assert.equal(strict('||example.com/lib/', '||example.com/lib/ads.js'), true);
  assert.equal(strict('||example.com/ads', '||example.com/ads^'), true, 'the wider one covers the narrower');
  assert.equal(strict('||example.com/*.js', '||example.com/*/ads.js'), true);

  // A pattern with no end matches every continuation of itself. One that
  // ends in a separator does not: `/ads^` lets `/adserver.js` through.
  assert.equal(strict('||example.com/ads^', '||example.com/ads'), false);
  assert.equal(strict('||example.com/a.js^', '||example.com/a.js'), false, '`/a.json` is matched by the second only');
  assert.equal(strict('||example.com/ads^', '||example.com/adserver.js'), false);
  assert.equal(strict('||example.com/a.js|', '||example.com/a.js'), false, 'an end anchor covers one URL');
  // A separator stands for more than a slash: `||host^` matches `host:8080/`
  // and `/ads^` matches `/ads?x=1`, which a pattern spelling out `/` does not.
  assert.equal(strict('||example.com/', '||example.com^'), false);
  assert.equal(strict('||example.com/ads/', '||example.com/ads^'), false);
  assert.equal(strict('||example.com^', '||example.com/'), true);
  // …which the lenient comparison, written for exceptions, treats as the same filter.
  assert.equal(patternCovers('||example.com/a.js^', '||example.com/a.js'), true);
  assert.equal(patternCovers('||example.com/ads^', '||example.com/adserver.js'), true);

  // An end-anchored second pattern matches one URL; that one is enough.
  assert.equal(strict('||example.com/a.js^', '||example.com/a.js|'), true);
  assert.equal(strict('||example.com/a.js', '||example.com/a.js|'), true);

  assert.equal(strict('||example.com/lib/ads.js', '||example.com/lib/'), false);
  assert.equal(strict('||other.example^', '||example.com^'), false);
  assert.equal(strict('*', '||example.com^'), true);
  assert.equal(strict('||example.com^', '*'), false);
});

test('the overlap of a site-scoped exception and an unscoped redirect is the redirect, on that site', () => {
  const condition = cancellationCondition(rule(), exception({ types: ['script'], initiatorDomains: ['site.example'] }));
  assert.deepEqual(condition, {
    urlFilter: '||ads.example/lib.js',
    isUrlFilterCaseSensitive: false,
    resourceTypes: ['script'],
    initiatorDomains: ['site.example'],
  });
});

test('the rule it is given is not modified', () => {
  const r = rule({ initiatorDomains: ['a.example', 'b.example'] });
  const before = structuredClone(r);
  cancellationCondition(r, exception({ initiatorDomains: ['a.example'] }));
  assert.deepEqual(r, before);
});

test('a narrower exception narrows the URL; a wider one keeps the rule\'s own', () => {
  const wideRule = rule({ urlFilter: '||ads.example^' }, { pattern: '||ads.example^' });
  assert.equal(cancellationCondition(wideRule, exception()).urlFilter, '||ads.example/lib.js',
    'only the excepted URL is taken away from a host-wide redirect');

  const wideException = exception({ pattern: '||ads.example^', urlFilter: '||ads.example^' });
  assert.equal(cancellationCondition(rule(), wideException).urlFilter, '||ads.example/lib.js',
    'never wider than the redirect it withholds');

  const elsewhere = exception({ pattern: '||other.example/lib.js', urlFilter: '||other.example/lib.js' });
  assert.equal(cancellationCondition(rule(), elsewhere), null, 'unrelated URLs do not overlap');
});

test('a named resource excepts that resource only; a bare redirect-rule excepts them all', () => {
  assert.notEqual(cancellationCondition(rule(), exception({ resourceName: 'noop.js' })), null);
  assert.equal(cancellationCondition(rule(), exception({ resourceName: 'google-ima.js' })), null);
  assert.notEqual(cancellationCondition(rule(), exception({ resourceName: null })), null);
});

test('an $important redirect is not undone', () => {
  assert.equal(cancellationCondition(rule({}, { important: true }), exception()), null);
});

test('request types: the overlap, whichever way each side wrote them', () => {
  const both = rule({ resourceTypes: ['script', 'image'] });
  assert.deepEqual(cancellationCondition(both, exception({ types: ['script', 'xmlhttprequest'] })).resourceTypes, ['script']);
  assert.equal(cancellationCondition(both, exception({ types: ['media'] })), null);
  assert.deepEqual(cancellationCondition(both, exception()).resourceTypes, ['script', 'image'], 'a typeless exception takes every type');
  assert.deepEqual(cancellationCondition(both, exception({ excludedTypes: ['image'] })).resourceTypes, ['script']);

  // The rule a typeless $redirect= compiles to names what it does NOT match.
  const typeless = rule({ resourceTypes: undefined, excludedResourceTypes: ['main_frame', 'xmlhttprequest'] });
  delete typeless.condition.resourceTypes;
  const narrowed = cancellationCondition(typeless, exception({ types: ['script', 'xmlhttprequest', 'main_frame'] }));
  assert.deepEqual(narrowed.resourceTypes, ['script'], 'only what the rule itself matches');
  assert.equal(narrowed.excludedResourceTypes, undefined, 'DNR takes one of the two lists, not both');
  assert.deepEqual(cancellationCondition(typeless, exception()).excludedResourceTypes, ['main_frame', 'xmlhttprequest']);
  assert.deepEqual(
    cancellationCondition(typeless, exception({ excludedTypes: ['image'] })).excludedResourceTypes,
    ['main_frame', 'xmlhttprequest', 'image'],
  );
});

test('party: stated by either side, refused when they disagree', () => {
  assert.equal(cancellationCondition(rule(), exception({ thirdParty: true })).domainType, 'thirdParty');
  assert.equal(cancellationCondition(rule({ domainType: 'thirdParty' }), exception()).domainType, 'thirdParty');
  assert.equal(cancellationCondition(rule({ domainType: 'thirdParty' }), exception({ thirdParty: true })).domainType, 'thirdParty');
  assert.equal(cancellationCondition(rule({ domainType: 'thirdParty' }), exception({ thirdParty: false })), null);
});

test('initiator domains: intersected across parent and subdomain, and never a site the rule excludes', () => {
  const scoped = rule({ initiatorDomains: ['news.example', 'shop.example'] });
  assert.deepEqual(
    cancellationCondition(scoped, exception({ initiatorDomains: ['m.news.example', 'elsewhere.example'] })).initiatorDomains,
    ['m.news.example'], 'the exception names a subdomain of the rule\'s site');
  assert.deepEqual(
    cancellationCondition(scoped, exception({ initiatorDomains: ['example'] })).initiatorDomains,
    ['news.example', 'shop.example'], 'the exception names a parent of the rule\'s sites');
  assert.equal(cancellationCondition(scoped, exception({ initiatorDomains: ['elsewhere.example'] })), null);
  assert.deepEqual(cancellationCondition(scoped, exception()).initiatorDomains, ['news.example', 'shop.example']);

  // The generic adsbygoogle redirect excludes a few sites; an exception for
  // one of those has nothing to withhold there.
  const excluding = rule({ excludedInitiatorDomains: ['kio.ac'] });
  assert.equal(cancellationCondition(excluding, exception({ initiatorDomains: ['kio.ac'] })), null);
  assert.equal(cancellationCondition(excluding, exception({ initiatorDomains: ['www.kio.ac'] })), null);
  const kept = cancellationCondition(excluding, exception({ initiatorDomains: ['heim.jp', 'kio.ac'] }));
  assert.deepEqual(kept.initiatorDomains, ['heim.jp']);
  assert.deepEqual(kept.excludedInitiatorDomains, ['kio.ac']);

  const exceptionExcludes = cancellationCondition(rule(), exception({ excludedInitiatorDomains: ['keep.example'] }));
  assert.deepEqual(exceptionExcludes.excludedInitiatorDomains, ['keep.example'],
    'where the exception does not apply, the redirect must stand');
});

test('request methods: the overlap', () => {
  assert.deepEqual(cancellationCondition(rule(), exception({ requestMethods: ['head'] })).requestMethods, ['head']);
  assert.deepEqual(
    cancellationCondition(rule({ requestMethods: ['get', 'head'] }), exception({ requestMethods: ['head', 'post'] })).requestMethods,
    ['head']);
  assert.equal(cancellationCondition(rule({ requestMethods: ['get'] }), exception({ requestMethods: ['head'] })), null);
  assert.equal(cancellationCondition(rule({ excludedRequestMethods: ['head'] }), exception({ requestMethods: ['head'] })), null);
  assert.deepEqual(
    cancellationCondition(rule(), exception({ excludedRequestMethods: ['post'] })).excludedRequestMethods, ['post']);
});
