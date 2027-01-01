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

import fs from 'node:fs';

import { FILTER_LISTS, vendoredListPath } from './build-rules.mjs';
import { cancellationCondition, hostsCanOverlap, isMatchAllPattern, patternCovers } from './redirect-exceptions.mjs';

test('patternCovers: a pattern covers itself, and the one without a trailing separator covers the one with', () => {
  assert.equal(patternCovers('||example.com/a.js', '||example.com/a.js'), true);
  assert.equal(patternCovers('||example.com/a.js', '||example.com/a.js^'), true);
  assert.equal(patternCovers('||example.com/a.js^', '||example.com/a.js'), false, '`/a.json` is matched by the second only');
  assert.equal(patternCovers('||example.com/a.js*', '||example.com/a.js'), true, 'a trailing wildcard says nothing');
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
  assert.equal(patternCovers('||amazon-adsystem.com/*apstag.js', '||amazon-adsystem.com/aax2/apstag.js'), true);
  assert.equal(patternCovers('||amazon-adsystem.com/*apstag.js^', '||amazon-adsystem.com/aax2/apstag.js'), false,
    'the second also matches `apstag.json`');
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

test('patternCovers: every URL the second pattern matches, not just the shortest one', () => {
  const strict = patternCovers;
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
  // A host is not a prefix of text: `ads.com` is not `ads.community.org`.
  assert.equal(strict('||ads.com^', '||ads.community.org/foo.js'), false);
  assert.equal(strict('||ads.community.org/foo.js', '||ads.com^'), false);
  // `||host` is any scheme and any subdomain; a pattern that spells out one
  // scheme and one host matches less.
  assert.equal(strict('|https://example.com/a.js', '||example.com/a.js'), false);
  assert.equal(strict('||example.com/a.js', '|https://example.com/a.js'), true);
  assert.equal(strict('||example.com/a.js', '|http://cdn.example.com/a.js'), true);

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

test('an exception about another host withholds nothing and blocks nothing', () => {
  // `||ads.com^` and `||ads.community.org/…` share a prefix of text and no
  // URL. Comparing them with the trailing `^` dropped made each "cover" the
  // other, in both directions.
  const hostWide = rule({ urlFilter: '||ads.com^' }, { pattern: '||ads.com^' });
  const elsewhere = exception({ pattern: '||ads.community.org/foo.js', urlFilter: '||ads.community.org/foo.js' });
  assert.equal(cancellationCondition(hostWide, elsewhere), null,
    'a block on ads.community.org would stop a script no filter blocks');

  const onePath = rule({ urlFilter: '||ads.community.org/x.js' }, { pattern: '||ads.community.org/x.js' });
  const otherHost = exception({ pattern: '||ads.com^', urlFilter: '||ads.com^' });
  assert.equal(cancellationCondition(onePath, otherHost), null,
    'an exception for ads.com says nothing about ads.community.org');
});

test('the overlap is never wider than either filter', () => {
  // The exception ends where the URL ends; the redirect does not. Only the
  // exception's own URL may be taken away from the redirect.
  const open = rule({ urlFilter: '||cdn.example/lib.js' }, { pattern: '||cdn.example/lib.js' });
  const anchored = exception({ pattern: '||cdn.example/lib.js|', urlFilter: '||cdn.example/lib.js|' });
  assert.equal(cancellationCondition(open, anchored).urlFilter, '||cdn.example/lib.js|');

  // `/ads^` does not match `/adserver.js`; `/ads` does. The narrower of the
  // two is the overlap, whichever side wrote it.
  const prefix = rule({ urlFilter: '||cdn.example/ads' }, { pattern: '||cdn.example/ads' });
  const separated = exception({ pattern: '||cdn.example/ads^', urlFilter: '||cdn.example/ads^' });
  assert.equal(cancellationCondition(prefix, separated).urlFilter, '||cdn.example/ads^');
  const separatedRule = rule({ urlFilter: '||cdn.example/ads^' }, { pattern: '||cdn.example/ads^' });
  const prefixException = exception({ pattern: '||cdn.example/ads', urlFilter: '||cdn.example/ads' });
  assert.equal(cancellationCondition(separatedRule, prefixException).urlFilter, '||cdn.example/ads^');

  // An exception for every URL ending in `.js` and a redirect for one script
  // overlap in part, and neither filter says which part: nothing is emitted.
  const script = rule({ urlFilter: '||cdn.example/analytics.js' }, { pattern: '||cdn.example/analytics.js' });
  const anyScript = exception({ pattern: '*.js|', urlFilter: '*.js|' });
  assert.equal(cancellationCondition(script, anyScript), null);
});

test('filters that end differently — one in a separator, one not — overlap in the separated form', () => {
  // From the lists: the redirect is `||amazon-adsystem.com/*apstag.js^`, and
  // the exceptions for the sites it breaks spell the same script without the
  // `^`. Neither matches every URL of the other (`apstag.json`, `/x/apstag.js`
  // against `/xapstag.js`), so the overlap is the exception's URL ended in a
  // separator — inside both.
  const redirect = rule(
    { urlFilter: '||amazon-adsystem.com/*apstag.js^' },
    { pattern: '||amazon-adsystem.com/*apstag.js^', resourceName: 'amazon_apstag.js' },
  );
  const onePath = exception({ pattern: '||amazon-adsystem.com/aax2/apstag.js', urlFilter: '||amazon-adsystem.com/aax2/apstag.js' });
  assert.equal(cancellationCondition(redirect, onePath).urlFilter, '||amazon-adsystem.com/aax2/apstag.js^');
  const anyPath = exception({ pattern: '||amazon-adsystem.com/*/apstag.js', urlFilter: '||amazon-adsystem.com/*/apstag.js' });
  assert.equal(cancellationCondition(redirect, anyPath).urlFilter, '||amazon-adsystem.com/*/apstag.js^');

  // The other way round: the redirect is the open one.
  const open = rule({ urlFilter: '||cdn.example/*/lib.js' }, { pattern: '||cdn.example/*/lib.js' });
  const separated = exception({ pattern: '||cdn.example/*lib.js^', urlFilter: '||cdn.example/*lib.js^' });
  assert.equal(cancellationCondition(open, separated).urlFilter, '||cdn.example/*/lib.js^');

  // Still about the same script: a different path does not overlap.
  const other = exception({ pattern: '||amazon-adsystem.com/aax2/other.js', urlFilter: '||amazon-adsystem.com/aax2/other.js' });
  assert.equal(cancellationCondition(redirect, other), null);
});

test('hostsCanOverlap: two host-anchored filters on unrelated hosts are told apart without comparing them', () => {
  // Nearly every (redirect, exception) pair in a corpus is about two
  // different hosts. That is decided from the host texts alone; the full
  // comparison is for the pairs that are left.
  assert.equal(hostsCanOverlap('||ads.example/lib.js', '||other.example^'), false);
  assert.equal(hostsCanOverlap('||example.com^', '||notexample.com/x'), false, 'a label boundary, not a suffix');
  assert.equal(hostsCanOverlap('||a.example.com/x', '||b.example.com/x'), false);

  // Related hosts, in either order, go on to the full comparison…
  assert.equal(hostsCanOverlap('||example.com^', '||cdn.example.com/lib.js'), true);
  assert.equal(hostsCanOverlap('||cdn.example.com/lib.js', '||example.com^'), true);
  assert.equal(hostsCanOverlap('||example.com/a.js', '||example.com/b.js'), true, 'same host: the paths are not looked at here');
  // …and so does a host that is only the start of one: `||ads.com` with
  // nothing after it matches `ads.community.org` too.
  assert.equal(hostsCanOverlap('||ads.com', '||ads.community.org/foo.js'), true);

  // Anything whose host is not spelled out in full is never ruled out here.
  for (const pattern of ['/prebid-ads.js', '|https://example.com/x', '||ads*.example.com^', '||example.*^', '*', '/ads\\d+/']) {
    assert.equal(hostsCanOverlap(pattern, '||unrelated.example^'), true, pattern);
    assert.equal(hostsCanOverlap('||unrelated.example^', pattern), true, pattern);
  }
});

test('hostsCanOverlap (didn\'t re-break): it never rules out a pair the full comparison would match', () => {
  // Every pattern a `$redirect=`, `$redirect-rule=` or redirect exception in
  // the vendored lists is written with, each against each.
  const patterns = new Set();
  for (const list of FILTER_LISTS) {
    const text = fs.readFileSync(vendoredListPath(list.id), 'utf8');
    for (const line of text.split('\n')) {
      if (!/[$,]redirect(?:-rule)?(?:=|,|$)/.test(line) || line.startsWith('!')) continue;
      const pattern = line.replace(/^@@/, '').replace(/\$[^$]*$/, '');
      if (pattern) patterns.add(pattern);
    }
  }
  const all = [...patterns];
  assert.ok(all.length > 400, `patterns in the snapshots: ${all.length}`);
  let ruledOut = 0;
  let compared = 0;
  for (const a of all) {
    for (const b of all) {
      if (hostsCanOverlap(a, b)) { compared += 1; continue; }
      ruledOut += 1;
      // Sampled: the full comparison of every ruled-out pair is the cost this exists to avoid.
      if (ruledOut % 97 !== 0) continue;
      for (const [x, y] of [[a, b], [b, a], [a, `${b}^`], [b, `${a}^`]]) {
        assert.equal(patternCovers(x, y), false, `${x} covers ${y}, but their hosts were ruled out`);
      }
    }
  }
  assert.ok(ruledOut > compared * 2, `ruled out ${ruledOut}, left to compare ${compared}`);
});
