import assert from 'node:assert/strict';
import test from 'node:test';

import * as reference from './helpers/dnr-reference.mjs';

const { domainListsMatch, ruleMatches, outcome } = reference;

/**
 * The reference matcher (tests/helpers/dnr-reference.mjs) stands in for
 * Chrome in the tests that ask what compiled rules do. It is only worth
 * asking if it answers as Chrome does, so the part of it that does not
 * follow from the documentation is pinned here to Chromium's own tests.
 *
 * Domain lists. The documentation says an excluded list "takes precedence
 * over" the included one. Chromium lets the longest entry a host is under
 * decide, and the excluded list only on a tie (`DoesHostMatchDomainLists`,
 * components/url_pattern_index/url_pattern_index.cc). The cases below are the
 * ones its unit test (`UrlPatternIndexTest.OneRuleWithDomainList`) runs for
 * both kinds of list, less those about entries written with stray dots, which
 * the compiler never writes. `''` is a request nothing initiated.
 */
const DOMAIN_LIST_CASES = [
  [[], 'http://domain.com', true],
  [['domain.com'], '', false],
  [['domain.com'], 'http://domain.com', true],
  [['ddomain.com'], 'http://domain.com', false],
  [['domain.com'], 'http://ddomain.com', false],
  [['domain.com'], 'http://sub.domain.com', true],
  [['sub.domain.com'], 'http://domain.com', false],
  [['sub.domain.com'], 'http://sub.domain.com', true],
  [['sub.domain.com'], 'http://a.b.c.sub.domain.com', true],
  [['sub.domain.com'], 'http://sub.domain.com.com', false],
  // The root dot: the host is compared without it.
  [['domain.com'], 'http://domain.com.', true],
  [['d.de'], 'http://d.de', true],
  [['d.de'], 'http://d.de.', true],
  [['~d.de'], 'http://d.de', false],
  [['~d.de'], 'http://d.de.', false],

  [['~domain.com'], '', true],
  [['~domain.com'], 'http://domain.com', false],
  [['~ddomain.com'], 'http://domain.com', true],
  [['~domain.com'], 'http://ddomain.com', true],
  [['~domain.com'], 'http://sub.domain.com', false],
  [['~sub.domain.com'], 'http://domain.com', true],
  [['~sub.domain.com'], 'http://sub.domain.com', false],
  [['~sub.domain.com'], 'http://a.b.c.sub.domain.com', false],
  [['~sub.domain.com'], 'http://sub.domain.com.com', true],

  [['domain1.com', 'domain2.com'], '', false],
  [['domain1.com', 'domain2.com'], 'http://domain1.com', true],
  [['domain1.com', 'domain2.com'], 'http://domain2.com', true],
  [['domain1.com', 'domain2.com'], 'http://domain3.com', false],
  [['domain1.com', 'domain2.com'], 'http://not_domain1.com', false],
  [['domain1.com', 'domain2.com'], 'http://sub.domain1.com', true],
  [['domain1.com', 'domain2.com'], 'http://a.b.c.sub.domain2.com', true],

  [['~domain1.com', '~domain2.com'], 'http://domain1.com', false],
  [['~domain1.com', '~domain2.com'], 'http://domain2.com', false],
  [['~domain1.com', '~domain2.com'], 'http://domain3.com', true],

  [['domain.com', '~sub.domain.com'], 'http://domain.com', true],
  [['domain.com', '~sub.domain.com'], 'http://sub.domain.com', false],
  [['domain.com', '~sub.domain.com'], 'http://a.b.sub.domain.com', false],
  [['domain.com', '~sub.domain.com'], 'http://ssub.domain.com', true],

  [['domain.com', '~a.domain.com', '~b.domain.com'], 'http://domain.com', true],
  [['domain.com', '~a.domain.com', '~b.domain.com'], 'http://a.domain.com', false],
  [['domain.com', '~a.domain.com', '~b.domain.com'], 'http://b.domain.com', false],

  // Where the documentation and Chromium part: `b.a.domain.com` is under an
  // excluded entry and is matched all the same, because the entry that
  // includes it is the longer one.
  [['domain.com', '~a.domain.com', 'b.a.domain.com'], 'http://domain.com', true],
  [['domain.com', '~a.domain.com', 'b.a.domain.com'], 'http://a.domain.com', false],
  [['domain.com', '~a.domain.com', 'b.a.domain.com'], 'http://b.a.domain.com', true],
  [['domain.com', '~a.domain.com', 'b.a.domain.com'], 'http://c.b.a.domain.com', true],

  [['domain.com', 'ddomain.com', '~sub.domain.com'], 'http://domain.com', true],
];

/** `['a.com', '~b.a.com']` as the two lists of a condition. */
function lists(domains) {
  const included = domains.filter((domain) => !domain.startsWith('~'));
  const excluded = domains.filter((domain) => domain.startsWith('~')).map((domain) => domain.slice(1));
  return [included.length > 0 ? included : undefined, excluded.length > 0 ? excluded : undefined];
}

test('initiator lists match as Chromium\'s own test says they do', () => {
  for (const [domains, origin, expected] of DOMAIN_LIST_CASES) {
    const [initiatorDomains, excludedInitiatorDomains] = lists(domains);
    const rule = {
      id: 1,
      priority: 1,
      action: { type: 'block' },
      condition: {
        urlFilter: 'http://example.com',
        ...(initiatorDomains && { initiatorDomains }),
        ...(excludedInitiatorDomains && { excludedInitiatorDomains }),
      },
    };
    const request = { url: 'http://example.com/', type: 'script', initiator: origin === '' ? null : `${origin}/` };
    assert.equal(ruleMatches(rule, request), expected, `${JSON.stringify(domains)} from ${origin || 'no initiator'}`);
  }
});

test('request lists match the same way', () => {
  for (const [domains, url, expected] of DOMAIN_LIST_CASES) {
    if (url === '') continue;
    const [requestDomains, excludedRequestDomains] = lists(domains);
    const rule = {
      id: 1,
      priority: 1,
      action: { type: 'block' },
      condition: { ...(requestDomains && { requestDomains }), ...(excludedRequestDomains && { excludedRequestDomains }) },
    };
    assert.equal(ruleMatches(rule, { url: `${url}/`, type: 'script' }), expected, `${JSON.stringify(domains)} to ${url}`);
    assert.equal(outcome([rule], `${url}/`), expected ? 'block' : 'pass');
  }
});

test('the longer entry decides, and the excluded one on a tie', () => {
  assert.equal(domainListsMatch('sub.a.example', ['sub.a.example'], ['a.example']), true);
  assert.equal(domainListsMatch('x.sub.a.example', ['sub.a.example'], ['a.example']), true);
  assert.equal(domainListsMatch('sub.a.example', ['a.example'], ['sub.a.example']), false);
  assert.equal(domainListsMatch('other.a.example', ['a.example'], ['sub.a.example']), true);
  assert.equal(domainListsMatch('a.example', ['a.example'], ['a.example']), false);
  // With no included list every host is in, until an excluded entry is above it.
  assert.equal(domainListsMatch('a.example', undefined, undefined), true);
  assert.equal(domainListsMatch('sub.a.example', undefined, ['a.example']), false);
  assert.equal(domainListsMatch('b.example', undefined, ['a.example']), true);
  assert.equal(domainListsMatch('b.example', ['a.example'], undefined), false);
});

// ---------------------------------------------------------------------------
// Rules that are level. Two redirects of one priority that match the same
// request: the documentation says their order is not standardised. Chrome has
// one all the same, and it is what a user gets, so the matcher follows it
// (the sources are named in the helper). It used to take the first rule of
// the array, which is the opposite of Chromium in the case that matters: a
// rule with no `urlFilter` against one with.
// ---------------------------------------------------------------------------

const redirectTo = (id, file, condition, priority = 2) => ({
  id, priority, condition, action: { type: 'redirect', redirect: { extensionPath: `/${file}` } },
});
const answer = (rules, url, extra = {}) => outcome(rules, { url, type: 'script', initiator: 'https://site.example/', ...extra });
const to = (file) => `redirect ${JSON.stringify({ extensionPath: `/${file}` })}`;

test('level rules in one ruleset: a rule with no urlFilter beats a rule with one', () => {
  // Chromium asks its "fallback" list last, and the later of two level rules wins.
  const filed = redirectTo(1, 'shim.js', { urlFilter: '||static.tracker.example/js/tracker.js', resourceTypes: ['script'] });
  const fallback = redirectTo(2, 'noop.js', { requestDomains: ['tracker.example'], initiatorDomains: ['site.example'], resourceTypes: ['script'] });
  const url = 'https://static.tracker.example/js/tracker.js';
  assert.equal(answer([filed, fallback], url), to('noop.js'));
  assert.equal(answer([fallback, filed], url), to('noop.js'), 'whichever is written first');
  // A pattern too short to have a five-character piece is on that list too.
  const short = redirectTo(3, 'short.js', { urlFilter: '/js/', resourceTypes: ['script'] });
  assert.equal(answer([filed, short], url), to('short.js'));
  // Where only one of them matches there is nothing to choose.
  assert.equal(answer([filed, fallback], url, { initiator: 'https://other.example/' }), to('shim.js'));
});

test('level rules in one ruleset: of two filed rules, the one whose piece comes later in the URL', () => {
  const pixel = redirectTo(1, 'pixel.js', { urlFilter: '/pixel/' });
  const track = redirectTo(2, 'track.js', { urlFilter: 'track' });
  for (const rules of [[pixel, track], [track, pixel]]) {
    assert.equal(answer(rules, 'https://x.example/pixel/track.js'), to('track.js'));
    assert.equal(answer(rules, 'https://x.example/track/pixel/a.js'), to('pixel.js'));
  }
  // A host comes before a path, so a rule filed under its host loses to one filed under a path.
  const host = redirectTo(3, 'host.js', { urlFilter: '||cdn.example^' });
  const path = redirectTo(4, 'path.js', { urlFilter: '/lib/ads.js' });
  assert.equal(answer([path, host], 'https://cdn.example/lib/ads.js'), to('path.js'));
  assert.equal(answer([host, path], 'https://cdn.example/lib/ads.js'), to('path.js'));
});

test('a rule is filed under the first piece of its pattern whose list is empty', () => {
  // Both patterns start with `/adsx`. The first rule added takes that piece;
  // the second goes one character on, to `adsx/`, which comes later in a URL.
  // So which of the two wins depends on the order they are written in.
  const one = redirectTo(1, 'one.js', { urlFilter: '/adsx/' });
  const two = redirectTo(2, 'two.js', { urlFilter: '/adsx/two' });
  const url = 'https://h.example/adsx/two';
  assert.equal(answer([one, two], url), to('two.js'));
  assert.equal(answer([two, one], url), to('one.js'));
  // `*` and `^` cut a pattern: no piece crosses them.
  const cut = redirectTo(3, 'cut.js', { urlFilter: '/ab*cd^ef/' });
  assert.equal(answer([one, cut], 'https://h.example/adsx/ab-cd/ef/'), to('cut.js'), 'no piece of five: the fallback list');
});

test('level rules in different rulesets: the later ruleset of the manifest wins', () => {
  const early = redirectTo(7, 'early.js', { requestDomains: ['ads.example'] });
  const late = redirectTo(3, 'late.js', { urlFilter: '||ads.example/lib.js' });
  const url = 'https://ads.example/lib.js';
  assert.equal(answer(reference.inManifestOrder([[early], [late]]), url), to('late.js'));
  assert.equal(answer(reference.inManifestOrder([[late], [early]]), url), to('early.js'));
  // In one ruleset the fallback rule would have won: the ruleset is asked first.
  assert.equal(answer([late, early], url), to('early.js'));
});

test('level rules: a regexFilter rule against any other, the greater rule id', () => {
  const regex = (id) => redirectTo(id, 'regex.js', { regexFilter: '^https://ads\\.example/lib' });
  const plain = (id) => redirectTo(id, 'plain.js', { urlFilter: '||ads.example/lib.js' });
  const url = 'https://ads.example/lib.js';
  assert.equal(answer([regex(1), plain(2)], url), to('plain.js'));
  assert.equal(answer([regex(5), plain(2)], url), to('regex.js'));
  assert.equal(answer([plain(2), regex(5)], url), to('regex.js'));
});

test('two level rules on one list that act differently: the matcher refuses to choose', () => {
  // Filed under the same piece, both on the fallback list, or both regex:
  // Chromium sorts such a list by priority with a sort that is not stable.
  const url = 'https://ads.example/lib.js';
  const fallbackA = redirectTo(1, 'a.js', { requestDomains: ['ads.example'] });
  const fallbackB = redirectTo(2, 'b.js', { requestDomains: ['example'] });
  assert.throws(() => answer([fallbackA, fallbackB], url), /are level .* order nothing specifies/);
  const regexA = redirectTo(3, 'a.js', { regexFilter: 'lib\\.js$' });
  const regexB = redirectTo(4, 'b.js', { regexFilter: '^https://ads' });
  assert.throws(() => answer([regexA, regexB], url), /order nothing specifies/);
  // Level rules that do the same thing are no question at all.
  const twin = redirectTo(9, 'a.js', { requestDomains: ['example'] });
  assert.equal(answer([fallbackA, twin], url), to('a.js'));
  const blocks = [1, 2].map((id) => ({ id, priority: 1, condition: { requestDomains: ['ads.example'] }, action: { type: 'block' } }));
  assert.equal(answer(blocks, url), 'block');
  // And a level rule that another list decides against is not in it: the
  // fallback list wins before the filed rules are compared with each other.
  const filedA = redirectTo(5, 'x.js', { urlFilter: '||ads.example/lib.js' });
  const filedB = redirectTo(6, 'y.js', { urlFilter: '||ads.example/lib.js|' });
  assert.equal(answer([filedA, filedB, fallbackA], url), to('a.js'));
});

test('didn\'t re-break: priority, then the kind of action, still come before any of that', () => {
  const url = 'https://ads.example/lib.js';
  const fallback = redirectTo(1, 'noop.js', { requestDomains: ['ads.example'] });
  const block = { id: 2, priority: 2, condition: { urlFilter: '||ads.example/lib.js' }, action: { type: 'block' } };
  const allow = { id: 3, priority: 2, condition: { urlFilter: '||ads.example/lib.js' }, action: { type: 'allow' } };
  // At one priority: allow, then block, then redirect, wherever they are filed and whatever ruleset they are in.
  assert.equal(answer([fallback, block], url), 'block');
  assert.equal(answer(reference.inManifestOrder([[block], [fallback]]), url), 'block');
  assert.equal(answer([fallback, block, allow], url), 'pass');
  // A higher priority wins against a later ruleset.
  const strong = redirectTo(4, 'strong.js', { urlFilter: '||ads.example/lib.js' }, 3);
  assert.equal(answer(reference.inManifestOrder([[strong], [fallback]]), url), to('strong.js'));
  assert.deepEqual(reference.levelRules([fallback, block, strong], { url, type: 'script' }).map((rule) => rule.id), [4]);
  const level = reference.levelRules([redirectTo(8, 'a.js', { urlFilter: '||ads.example^' }), fallback], { url, type: 'script' });
  assert.deepEqual(level.map((rule) => rule.id), [1, 8], 'the deciding rule first');
});

// ---------------------------------------------------------------------------
// Header rules. Chrome's documentation ("Rule evaluation"): rules with a
// `modifyHeaders` action are not among those that decide a request; they are
// "handled later", and then "only rules which have a higher priority than any
// matching allow or allowAllRequests rules are included", if the request was
// not blocked or redirected. Chromium says the same in code: a header rule
// whose priority is `<=` the strongest matching allow is erased
// (`ExtensionUrlPatternIndexMatcher::GetModifyHeadersActions`).
// ---------------------------------------------------------------------------

const appendRule = (id, priority, value, condition = {}) => ({
  id,
  priority,
  condition: { urlFilter: '||site.example^', resourceTypes: ['main_frame', 'sub_frame'], ...condition },
  action: { type: 'modifyHeaders', responseHeaders: [{ header: 'content-security-policy', operation: 'append', value }] },
});
const PAGE = { url: 'https://site.example/', type: 'main_frame' };

test('a header rule does not decide a request, and does not stop another rule deciding it', () => {
  const header = appendRule(2_000_000, 1, "script-src 'self'");
  assert.equal(reference.decidingRule([header], PAGE), null);
  assert.equal(outcome([header], PAGE), 'pass');

  const block = { id: 1, priority: 1, condition: { urlFilter: '||site.example^', resourceTypes: ['main_frame'] }, action: { type: 'block' } };
  assert.equal(outcome([header, block], PAGE), 'block');
  assert.equal(reference.decidingRule([header, block], PAGE), block);
});

test('every matching header rule applies, the stronger first', () => {
  const rules = [appendRule(2_000_000, 1, 'a'), appendRule(2_000_001, 4, 'b'), appendRule(2_000_002, 1, 'c', { urlFilter: '||other.example^' })];
  assert.deepEqual(reference.headerActions(rules, PAGE).map((info) => info.value), ['b', 'a']);
  // Not a document the rules name.
  assert.deepEqual(reference.headerActions(rules, { url: 'https://site.example/a.js', type: 'script', initiator: PAGE.url }), []);
});

test('a header rule applies only above every matching allow', () => {
  const allowAt = (priority, type = 'allow') => ({
    id: 1_000_000 + priority,
    priority,
    condition: { urlFilter: '||site.example^', resourceTypes: ['main_frame'] },
    action: { type },
  });
  const header = appendRule(2_000_000, 4, 'p');
  const values = (rules) => reference.headerActions(rules, PAGE).map((info) => info.value);
  assert.deepEqual(values([header, allowAt(3)]), ['p']);
  // Equal is not higher.
  assert.deepEqual(values([header, allowAt(4)]), []);
  assert.deepEqual(values([header, allowAt(6, 'allowAllRequests')]), []);
  // An allow that does not match this request does not count.
  assert.deepEqual(values([header, { ...allowAt(6), condition: { urlFilter: '||other.example^', resourceTypes: ['main_frame'] } }]), ['p']);
});

test('a request that is blocked or redirected gets no header', () => {
  const header = appendRule(2_000_000, 1, 'p');
  const at = (type, extra = {}) => ({ id: 5, priority: 1, condition: { urlFilter: '||site.example^', resourceTypes: ['main_frame'] }, action: { type, ...extra } });
  assert.deepEqual(reference.headerActions([header, at('block')], PAGE), []);
  assert.deepEqual(reference.headerActions([header, at('redirect', { redirect: { url: 'https://elsewhere.example/' } })], PAGE), []);
});

test('a header rule this model does not cover makes it throw, not answer', () => {
  const set = appendRule(2_000_000, 1, 'p');
  set.action.responseHeaders[0].operation = 'set';
  assert.throws(() => reference.headerActions([set], PAGE), /only header rules that append/);
  const request = appendRule(2_000_001, 1, 'p');
  request.action = { type: 'modifyHeaders', requestHeaders: [{ header: 'dnt', operation: 'set', value: '1' }] };
  assert.throws(() => reference.headerActions([request], PAGE), /only header rules that append/);
});
