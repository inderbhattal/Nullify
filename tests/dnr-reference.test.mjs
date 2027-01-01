import assert from 'node:assert/strict';
import test from 'node:test';

import { domainListsMatch, ruleMatches, outcome } from './helpers/dnr-reference.mjs';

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
