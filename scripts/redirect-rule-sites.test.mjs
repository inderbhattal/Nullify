import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

import * as build from './build-rules.mjs';
import { equalParts, joinDomainType, listedHostsFor } from './redirect-rule-sites.mjs';
import { outcome } from '../tests/helpers/dnr-reference.mjs';

/**
 * `*$script,redirect-rule=noopjs,domain=site`: on `site`, a script request
 * that some other filter blocks is answered with the stand-in.
 *
 * These lines compiled to nothing: what they stand on is "whatever is
 * blocked", which no one block rule covers. The build now joins them to the
 * hosts each ruleset file blocks outright (scripts/redirect-rule-sites.mjs).
 * The tests here go through the build's own functions; what was written to
 * disk is checked in tests/compiled-rulesets.test.mjs.
 *
 * `build` is imported whole so that a function this suite needs and the
 * build does not have yet fails the test that needs it, not the file.
 */

const { parseLine, parseFilterList, DNR_PRIORITY } = build;

const NOOP_JS = { extensionPath: '/web_accessible_resources/noop.js' };

/**
 * Compile lists of filter text as the build does: one ruleset file per list,
 * with the site-wide stand-ins of the whole corpus joined to each.
 */
function compile(...texts) {
  const parsedLists = texts.map((text) => parseFilterList(text));
  const redirectExceptions = build.resolveRedirectExceptions(parsedLists);
  const siteRedirects = build.resolveSiteRedirectRules(parsedLists);
  const files = parsedLists.map((parsed) => {
    const { dnrRules } = build.buildDNRRules(parsed.networkRules,
      build.conversionOptionsFor('test-list', { redirectExceptions, siteShields: siteRedirects.shields }));
    const joined = build.joinSiteRedirects(dnrRules, siteRedirects, { redirectExceptions });
    return { own: dnrRules, joined, rules: [...dnrRules, ...joined] };
  });
  // What the build says last, of everything it is about to write.
  build.assertSiteJoinsYield(files.map((file) => file.rules));
  build.reportUnmatchedRedirectExceptions(redirectExceptions);
  const totals = build.reportSiteRedirectRules(siteRedirects);
  return { parsedLists, siteRedirects, redirectExceptions, files, totals, joined: files.flatMap((file) => file.joined) };
}

const withoutId = ({ id, ...rule }) => {
  assert.ok(Number.isInteger(id) && id > 0 && id < 1_000_000, `a stand-in is numbered with the blocks, got ${id}`);
  return rule;
};
const reasonsOf = (parsed) => parsed.skippedRecords.map((record) => record.reason);

const SITE_FILTER = '*$script,redirect-rule=noopjs,domain=a.example';

// ---------------------------------------------------------------------------
// Reading the line
// ---------------------------------------------------------------------------

test('a site-wide redirect-rule is kept for the join, not skipped', () => {
  for (const line of [SITE_FILTER, '$script,redirect-rule=noopjs,domain=a.example']) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, undefined, line);
    assert.equal(parsed.type, 'redirect-rule-site', line);
  }
  const list = parseFilterList(`${SITE_FILTER}\n||ads.example^`);
  assert.equal(list.redirectRuleSiteCandidates.length, 1);
  assert.equal(list.redirectRuleSiteCandidates[0].line, SITE_FILTER);
  // By itself it is no rule: the network rules are the block, and only that.
  assert.equal(list.networkRules.length, 1);

  // A pattern that is neither a host nor everything still has no join.
  const path = parseLine('/ads.js$script,redirect-rule=noopjs,domain=a.example');
  assert.equal(path.skip, true);
  assert.match(path.reason, /^redirect-rule-unsupported: /);
});

// ---------------------------------------------------------------------------
// The join
// ---------------------------------------------------------------------------

test('alone, the filter compiles to nothing', () => {
  const { joined, parsedLists } = compile(SITE_FILTER);
  assert.deepEqual(joined, []);
  assert.match(reasonsOf(parsedLists[0])[0], /^redirect-rule-site-no-block: /);
});

test('with a host that is blocked outright, it is one redirect for that host on that site', () => {
  // One bare host keeps a rule of its own; two share a `requestDomains` rule.
  // The join reads both.
  const one = compile(`${SITE_FILTER}\n||ads.example^`);
  assert.equal(one.files[0].own.length, 1);
  assert.equal(one.files[0].own[0].condition.urlFilter, '||ads.example^');
  assert.deepEqual(one.joined.map(withoutId), [{
    priority: DNR_PRIORITY.REDIRECT,
    condition: { requestDomains: ['ads.example'], initiatorDomains: ['a.example'], resourceTypes: ['script'] },
    action: { type: 'redirect', redirect: NOOP_JS },
  }]);
  assert.deepEqual(reasonsOf(one.parsedLists[0]), []);

  const two = compile(`${SITE_FILTER}\n||ads.example^\n||track.example^`);
  assert.equal(two.files[0].own.length, 1);
  assert.deepEqual(two.files[0].own[0].condition.requestDomains, ['ads.example', 'track.example']);
  assert.deepEqual(two.joined.map(withoutId), [{
    priority: DNR_PRIORITY.REDIRECT,
    condition: { requestDomains: ['ads.example', 'track.example'], initiatorDomains: ['a.example'], resourceTypes: ['script'] },
    action: { type: 'redirect', redirect: NOOP_JS },
  }]);
});

test('what the rules then do: a blocked script on the site gets the stand-in, everything else is as it was', () => {
  const { files: [{ own, rules }] } = compile([
    SITE_FILTER,
    '||ads.example^',
    '||track.example^',
    '@@||ads.example/ok.js$script,domain=a.example',
  ].join('\n'));
  const script = (url, site, extra = {}) => ({ url, type: 'script', initiator: `https://${site}/`, ...extra });
  const standIn = `redirect ${JSON.stringify(NOOP_JS)}`;

  assert.equal(outcome(rules, script('https://ads.example/lib.js', 'a.example')), standIn);
  assert.equal(outcome(rules, script('https://cdn.ads.example:8443/x/lib.js?v=1', 'www.a.example')), standIn);
  // Another site: blocked, as before.
  assert.equal(outcome(rules, script('https://ads.example/lib.js', 'b.example')), 'block');
  // Another request type on the site: blocked, as before.
  assert.equal(outcome(rules, { url: 'https://ads.example/pixel.gif', type: 'image', initiator: 'https://a.example/' }), 'block');
  // A script nothing blocks: left alone. This is what `redirect-rule` means.
  assert.equal(outcome(rules, script('https://cdn.example/app.js', 'a.example')), 'pass');
  assert.equal(outcome(own, script('https://cdn.example/app.js', 'a.example')), 'pass');
  // An exception still lets the request through: it beats the stand-in as it beats the block.
  assert.equal(outcome(rules, script('https://ads.example/ok.js', 'a.example')), 'pass');
});

test('only a block that is nothing but its host is stood on', () => {
  const blocks = [
    '||path.example/ads.js',                 // a path
    '||open.example',                        // no `^`: also `open.example.evil.test`
    '||images.example^$image',               // another request type
    '||notscripts.example^$~script',         // every type but this one
    '||onsite.example^$domain=a.example',    // limited to sites
    '||offsite.example^$domain=~b.example',  // kept off a site
    '||posted.example^$method=post',         // a method
    '||cased.example^$match-case',           // not the rule a host list is
    '||192.0.2.7^',                          // an address is not written into a host list
    '@@||allowed.example^',                  // an exception blocks nothing
    '||redirected.example^$script,redirect=noopjs', // already answered, and no block rule
    '/adframe.',                             // no host at all
  ];
  const { joined } = compile([SITE_FILTER, ...blocks].join('\n'));
  assert.deepEqual(joined, [], JSON.stringify(joined.map((rule) => rule.condition.requestDomains)));

  // The control: each of them beside a bare host leaves the bare host alone in the rule.
  const control = compile([SITE_FILTER, '||bare.example^', ...blocks].join('\n'));
  assert.deepEqual(control.joined.map((rule) => rule.condition.requestDomains), [['bare.example']]);
});

test('a block for some request types is stood on when scripts are among them', () => {
  const { joined } = compile([SITE_FILTER, '||typed.example^$script,image', '||typed2.example^$script,image', '||everything.example^$~image'].join('\n'));
  assert.deepEqual(joined.map((rule) => rule.condition.requestDomains).flat().sort(), ['everything.example', 'typed.example', 'typed2.example']);
  for (const rule of joined) assert.deepEqual(rule.condition.resourceTypes, ['script']);
});

test('the stand-in carries the party of the block it stands on', () => {
  const { joined } = compile([SITE_FILTER, '||any.example^', '||third.example^$third-party', '||first.example^$first-party', '||cdn.a.example^$first-party'].join('\n'));
  assert.deepEqual(joined.map(withoutId).map((rule) => [rule.condition.requestDomains, rule.condition.domainType, rule.priority]), [
    [['any.example'], undefined, DNR_PRIORITY.REDIRECT],
    [['third.example'], 'thirdParty', DNR_PRIORITY.REDIRECT],
    // A first-party block is about a site's own requests. `first.example` is
    // first-party to no joined site, so a rule for it could never fire.
    [['cdn.a.example'], 'firstParty', DNR_PRIORITY.REDIRECT],
  ]);
  // A filter for one party stands on blocks of that party and on blocks of
  // any, never on a block of the other party (no such group is built today).
  assert.equal(joinDomainType('any', null), null);
  assert.equal(joinDomainType('thirdParty', null), 'thirdParty');
  assert.equal(joinDomainType('any', true), 'thirdParty');
  assert.equal(joinDomainType('thirdParty', true), 'thirdParty');
  assert.equal(joinDomainType('firstParty', true), undefined);
  assert.equal(joinDomainType('thirdParty', false), undefined);
  assert.equal(joinDomainType('firstParty', false), 'firstParty');
});

test('a host that only an $important block blocks is not stood on', () => {
  // The band above an `$important` block has stand-ins of its own that the
  // join would have to keep clear of; it is four hosts in the lists.
  const { joined, files: [{ rules }] } = compile([SITE_FILTER, '||plain.example^', '||vital.example^$important', '@@||plain.example^'].join('\n'));
  assert.deepEqual(joined.map((rule) => [rule.condition.requestDomains, rule.priority]), [
    [['plain.example'], DNR_PRIORITY.REDIRECT],
  ]);
  const script = (host) => ({ url: `https://${host}/a.js`, type: 'script', initiator: 'https://a.example/' });
  assert.equal(outcome(rules, script('plain.example')), 'pass', 'an exception beats the block and its stand-in');
  assert.equal(outcome(rules, script('vital.example')), 'block', 'blocked as before');
});

test('a host under a host of the same rule is not written twice', () => {
  const { joined } = compile([
    SITE_FILTER,
    '||ads.example^', '||cdn.ads.example^', '||other.example^',
    // A party's rule leaves out what the any-party rule already answers.
    '||deep.cdn.ads.example^$third-party', '||third.example^$third-party',
  ].join('\n'));
  assert.deepEqual(joined.map((rule) => [rule.condition.domainType, rule.condition.requestDomains]), [
    [undefined, ['ads.example', 'other.example']],
    ['thirdParty', ['third.example']],
  ]);
});

test('the sites of every filter of the group, from every list, are one list', () => {
  const { joined, siteRedirects } = compile(
    '*$script,redirect-rule=noopjs,domain=b.example|a.example\n||ads.example^',
    '*$script,redirect-rule=noop.js,domain=c.example|a.example|entity.*\n||track.example^',
  );
  assert.equal(siteRedirects.groups.length, 1);
  assert.deepEqual(siteRedirects.groups[0].sites, ['a.example', 'b.example', 'c.example']);
  // Each file's rule names that file's hosts, and only those.
  assert.deepEqual(joined.map((rule) => [rule.condition.requestDomains, rule.condition.initiatorDomains]), [
    [['ads.example'], ['a.example', 'b.example', 'c.example']],
    [['track.example'], ['a.example', 'b.example', 'c.example']],
  ]);
});

test('a rule names at most as many hosts as a merged block does', () => {
  const hosts = Array.from({ length: build.MAX_HOSTS_PER_MERGED_RULE + 1 }, (_, index) => `||h${index}.example^`);
  const { joined } = compile([SITE_FILTER, ...hosts].join('\n'));
  assert.equal(joined.length, 2);
  const sizes = joined.map((rule) => rule.condition.requestDomains.length);
  assert.deepEqual(sizes, [Math.ceil(hosts.length / 2), Math.floor(hosts.length / 2)]);
  assert.equal(new Set(joined.flatMap((rule) => rule.condition.requestDomains)).size, hosts.length);
});

// ---------------------------------------------------------------------------
// What is left out, and said
// ---------------------------------------------------------------------------

test('a filter the join cannot take says why', () => {
  const cases = [
    ['*$script,redirect-rule=noopjs,domain=entity.*|other.*', /^redirect-rule-site-entity-only: /],
    ['*$script,redirect-rule=noopjs', /^redirect-rule-site-no-site: /],
    ['*$script,redirect-rule=noopjs,domain=a.example|~b.a.example', /^redirect-rule-site-excluded-site: /],
    ['*$script,redirect-rule=noopjs,domain=a.example,method=head', /^redirect-rule-site-scope: /],
    ['*$script,redirect-rule=noopjs,domain=a.example,to=~cdn.example', /^redirect-rule-site-scope: /],
    ['*$redirect-rule=noopjs,domain=a.example', /^redirect-rule-site-types: /],
    ['*$~image,redirect-rule=noopjs,domain=a.example', /^redirect-rule-site-types: /],
    ['*$script,redirect-rule=no-such-resource,domain=a.example', /^redirect-rule-site-unknown-resource: /],
  ];
  for (const [line, reason] of cases) {
    const { joined, parsedLists } = compile(`${line}\n||ads.example^`);
    assert.deepEqual(joined, [], line);
    const reasons = reasonsOf(parsedLists[0]);
    assert.equal(reasons.length, 1, line);
    assert.match(reasons[0], reason, line);
  }
});

test('a group that is not built says what it would cost', () => {
  for (const line of [
    // "Lose to any other redirect" is not an unranked filter.
    '*$script,redirect-rule=noopjs:-1,domain=a.example',
    '*$xhr,redirect-rule=nooptext,domain=a.example',
    '*$image,redirect-rule=1x1.gif,domain=a.example',
    '*$script,3p,redirect-rule=noopjs,domain=a.example',
    '*$script,redirect-rule=noopjs:10,domain=a.example',
    '*$script,redirect-rule=noopjs,domain=a.example,important',
    '*$script,xhr,redirect-rule=noopjs,domain=a.example',
  ]) {
    const { joined, parsedLists } = compile(`${line}\n||ads.example^`);
    assert.deepEqual(joined, [], line);
    assert.match(reasonsOf(parsedLists[0])[0], /^redirect-rule-site-group-not-built: .*MB/, line);
  }
});

test('$badfilter cancels the site-wide filter it spells out', () => {
  const { joined, parsedLists } = compile(`${SITE_FILTER}\n||ads.example^`, `${SITE_FILTER},badfilter`);
  assert.deepEqual(joined, []);
  assert.match(reasonsOf(parsedLists[0])[0], /^badfilter-suppressed-cross-list: /);
});

// ---------------------------------------------------------------------------
// Exceptions to redirects still withhold the stand-in
// ---------------------------------------------------------------------------

test('@@||host/path$script,redirect-rule,domain=site: that URL stays blocked on that site', () => {
  const { files: [{ rules, joined }], redirectExceptions } = compile([
    SITE_FILTER,
    '||ads.example^',
    '||track.example^',
    '@@||ads.example/lib.js$script,redirect-rule,domain=a.example',
  ].join('\n'));
  // The redirect, and a block at its priority for what the exception names.
  assert.deepEqual(joined.map(withoutId), [
    {
      priority: DNR_PRIORITY.REDIRECT,
      condition: { requestDomains: ['ads.example', 'track.example'], initiatorDomains: ['a.example'], resourceTypes: ['script'] },
      action: { type: 'redirect', redirect: NOOP_JS },
    },
    {
      priority: DNR_PRIORITY.REDIRECT,
      condition: { urlFilter: '||ads.example/lib.js', isUrlFilterCaseSensitive: false, initiatorDomains: ['a.example'], resourceTypes: ['script'] },
      action: { type: 'block' },
    },
  ]);
  assert.equal(redirectExceptions[0].matches, 1);
  const script = (url) => ({ url, type: 'script', initiator: 'https://a.example/' });
  assert.equal(outcome(rules, script('https://ads.example/lib.js')), 'block');
  assert.equal(outcome(rules, script('https://ads.example/other.js')), `redirect ${JSON.stringify(NOOP_JS)}`);
});

test('an exception is applied only where this file blocks its host, and only for the group\'s sites', () => {
  // The host is not one this file blocks outright: nothing to withhold, and
  // above all no block for a request nothing else blocks.
  const unblocked = compile([SITE_FILTER, '||ads.example^', '@@||cdn.example/lib.js$script,redirect-rule,domain=a.example'].join('\n'));
  assert.deepEqual(unblocked.joined.map((rule) => rule.action.type), ['redirect']);

  // A site the group does not name: the redirect never applied there.
  const elsewhere = compile([SITE_FILTER, '||ads.example^', '@@||ads.example/lib.js$script,redirect-rule,domain=z.example'].join('\n'));
  assert.deepEqual(elsewhere.joined.map((rule) => rule.action.type), ['redirect']);

  // Another stand-in's exception is about that stand-in.
  const other = compile([SITE_FILTER, '||ads.example^', '@@||ads.example/lib.js$script,redirect-rule=noop.txt,domain=a.example'].join('\n'));
  assert.deepEqual(other.joined.map((rule) => rule.action.type), ['redirect']);

  // An exception for a host under a blocked host, with no site: every site of the group.
  const under = compile([SITE_FILTER, '||ads.example^', '@@||cdn.ads.example/b/pub-$script,3p,redirect-rule'].join('\n'));
  assert.deepEqual(under.joined.map((rule) => rule.action.type), ['redirect', 'block']);
  assert.deepEqual(under.joined[1].condition, {
    urlFilter: '||cdn.ads.example/b/pub-',
    isUrlFilterCaseSensitive: false,
    initiatorDomains: ['a.example'],
    resourceTypes: ['script'],
    domainType: 'thirdParty',
  });
});

test('an exception on a host above the blocked ones reaches each of them', () => {
  // `||ads.example…` matches `cdn.ads.example` too. The file blocks only the
  // hosts below; the exception used to be logged as matching nothing.
  const under = compile([
    SITE_FILTER,
    '||cdn.ads.example^', '||img.ads.example^', '||other.example^',
    '@@||ads.example^$script,redirect-rule,domain=a.example',
  ].join('\n'));
  assert.deepEqual(under.joined.map((rule) => [rule.action.type, rule.condition.urlFilter ?? rule.condition.requestDomains]), [
    ['redirect', ['cdn.ads.example', 'img.ads.example', 'other.example']],
    ['block', '||cdn.ads.example^'],
    ['block', '||img.ads.example^'],
  ]);
  const script = (host) => ({ url: `https://${host}/a.js`, type: 'script', initiator: 'https://a.example/' });
  assert.equal(outcome(under.files[0].rules, script('cdn.ads.example')), 'block');
  assert.equal(outcome(under.files[0].rules, script('other.example')), `redirect ${JSON.stringify(NOOP_JS)}`);
  assert.deepEqual(reasonsOf(under.parsedLists[0]), [], 'and is not reported as unmatched');

  // With a path, the path is kept on each host it reaches.
  const path = compile([SITE_FILTER, '||cdn.ads.example^', '@@||ads.example/lib.js$script,redirect-rule,domain=a.example'].join('\n'));
  assert.deepEqual(path.joined.map((rule) => rule.condition.urlFilter), [undefined, '||cdn.ads.example/lib.js']);

  assert.deepEqual(listedHostsFor('||ads.example/lib.js', new Set(['cdn.ads.example', 'x.example'])), [{ host: 'cdn.ads.example', pattern: '||cdn.ads.example/lib.js' }]);
  assert.deepEqual(listedHostsFor('||cdn.ads.example/lib.js', new Set(['ads.example'])), [{ host: 'ads.example', pattern: null }]);
  assert.deepEqual(listedHostsFor('/lib.js', new Set(['ads.example'])), []);
});

test('@@*$script,redirect-rule,domain=site takes the site out of the join', () => {
  const lines = (exception) => ['*$script,redirect-rule=noopjs,domain=a.example|b.example', '||ads.example^', exception].join('\n');
  const out = compile(lines('@@*$script,redirect-rule,domain=b.example'));
  assert.deepEqual(out.joined.map((rule) => rule.condition.initiatorDomains), [['a.example']]);
  assert.match(reasonsOf(out.parsedLists[0])[0], /^redirect-exception-site-wide: /);
  assert.equal(reasonsOf(out.parsedLists[0]).length, 1);
  // A site under a joined site is excluded by name; the rest of the site stays.
  const part = compile(lines('@@*$script,redirect-rule,domain=shop.a.example'));
  assert.deepEqual(part.joined.map((rule) => [rule.condition.initiatorDomains, rule.condition.excludedInitiatorDomains]), [
    [['a.example', 'b.example'], ['shop.a.example']],
  ]);
  // Every site: nothing is left of the group, and its filters say so.
  const all = compile(lines('@@*$script,redirect-rule'));
  assert.deepEqual(all.joined, []);
  assert.ok(reasonsOf(all.parsedLists[0]).some((reason) => /^redirect-rule-site-no-site-left: /.test(reason)));
  // Narrower than a site, or about another stand-in or type: not applied as
  // if it were the whole site, and still logged as it was.
  for (const exception of [
    '@@*$script,3p,redirect-rule,domain=b.example',
    '@@*$script,redirect-rule,method=head,domain=b.example',
    '@@*$script,redirect-rule=noop.txt,domain=b.example',
    '@@*$xhr,redirect-rule,domain=b.example',
    '@@*$script,redirect-rule,domain=~b.example',
  ]) {
    const kept = compile(lines(exception));
    assert.deepEqual(kept.joined.map((rule) => rule.condition.initiatorDomains), [['a.example', 'b.example']], exception);
    assert.ok(reasonsOf(kept.parsedLists[0]).every((reason) => !reason.startsWith('redirect-exception-site-wide')), exception);
  }
});

// ---------------------------------------------------------------------------
// A `$redirect=` stand-in keeps its requests
// ---------------------------------------------------------------------------
//
// The join is a redirect in the band of every unranked stand-in. Chromium
// gives a tie between two such rules to the one without a urlFilter, which is
// the join (tests/dnr-reference.test.mjs), so a stand-in that serves
// something else lost its requests to `noop.js` on every joined site.

const standIn = (file) => `redirect ${JSON.stringify({ extensionPath: `/web_accessible_resources/${file}` })}`;
const onSite = (url, site = 'a.example') => ({ url, type: 'script', initiator: `https://${site}/` });

test('a host-anchored stand-in: its host is left out of the join', () => {
  const { joined, files: [{ rules }] } = compile([
    SITE_FILTER,
    '||chartbeat.example^$third-party', '||other.example^$third-party',
    '||static.chartbeat.example/js/chartbeat.js$script,redirect=chartbeat.js',
  ].join('\n'));
  assert.deepEqual(joined.map((rule) => [rule.condition.requestDomains, rule.condition.excludedRequestDomains]), [
    [['chartbeat.example', 'other.example'], ['static.chartbeat.example']],
  ]);
  assert.equal(outcome(rules, onSite('https://static.chartbeat.example/js/chartbeat.js')), standIn('chartbeat.js'));
  // The rest of the blocked host still gets the join's answer.
  assert.equal(outcome(rules, onSite('https://ping.chartbeat.example/ping.js')), standIn('noop.js'));
  // (Another script on the stand-in's own host goes back to being blocked.)
  assert.equal(outcome(rules, onSite('https://static.chartbeat.example/js/other.js')), 'block');

  // Anchored on the blocked host itself, or above it: the host is not named at all.
  const same = compile([SITE_FILTER, '||ads.example^', '||cdn.ads.example^', '||keep.example^', '||ads.example/shim.js$script,redirect=googletagservices_gpt.js'].join('\n'));
  assert.deepEqual(same.joined.map((rule) => [rule.condition.requestDomains, rule.condition.excludedRequestDomains]), [[['keep.example'], undefined]]);
});

test('a stand-in that serves what the join serves, or sits in another band, changes nothing', () => {
  const { joined, siteRedirects } = compile([
    SITE_FILTER,
    '||ads.example^', '||ranked.example^', '||vital.example^', '||none.example^',
    '||ads.example/lib.js$script,redirect=noopjs',                    // the same answer
    '||ranked.example/lib.js$script,redirect=googletagservices_gpt.js:5', // a band up: it wins anyway
    '||vital.example/lib.js$script,redirect=googletagservices_gpt.js,important',
    '||none.example/lib.js$script,redirect=none',                     // a block, which beats a redirect it is level with
    '||ads.example/pixel.gif$image,redirect=1x1.gif',                 // not a script
    '||ads.example/x.js$script,redirect=googletagservices_gpt.js,domain=z.example', // on no joined site
  ].join('\n'));
  assert.deepEqual(joined.map((rule) => [rule.condition.requestDomains, rule.condition.excludedRequestDomains]), [
    [['ads.example', 'ranked.example', 'vital.example', 'none.example'], undefined],
  ]);
  assert.equal(siteRedirects.shields.size, 0);
});

test('a stand-in limited to sites and anchored on no host: those sites are not joined', () => {
  const { joined } = compile([
    '*$script,redirect-rule=noopjs,domain=a.example|b.example|c.example',
    '||ads.example^',
    '/tag-manager.min.js$script,redirect=google-analytics_analytics.js,domain=b.example|shop.c.example|z.example',
  ].join('\n'));
  assert.deepEqual(joined.map((rule) => [rule.condition.initiatorDomains, rule.condition.excludedInitiatorDomains]), [
    [['a.example', 'c.example'], ['shop.c.example']],
  ]);
});

test('a stand-in on every site with no host: the filter is written once more, a band up, for the joined sites', () => {
  const { files: [{ own, rules }], siteRedirects } = compile([
    SITE_FILTER,
    '||ads.example^', '||track.example^',
    '/prebid-ads.js$script,redirect=prebid-ads.js,domain=~exempt.example',
    '@@||ads.example/ok/prebid-ads.js$script,redirect-rule,domain=a.example',
  ].join('\n'));
  assert.equal(siteRedirects.shields.size, 1);
  const shims = own.filter((rule) => rule.action.type === 'redirect');
  assert.deepEqual(shims.map((rule) => [rule.priority, rule.condition.urlFilter, rule.condition.initiatorDomains, rule.condition.excludedInitiatorDomains, rule.condition.resourceTypes]), [
    [DNR_PRIORITY.REDIRECT, '/prebid-ads.js', undefined, ['exempt.example'], ['script']],
    [DNR_PRIORITY.REDIRECT + build.RANKED_REDIRECT_STEP, '/prebid-ads.js', ['a.example'], ['exempt.example'], ['script']],
  ]);
  // On a joined site, on a host the file blocks outright: the shim, not noop.js.
  assert.equal(outcome(rules, onSite('https://ads.example/x/prebid-ads.js')), standIn('prebid-ads.js'));
  assert.equal(outcome(rules, onSite('https://ads.example/x/other.js')), standIn('noop.js'));
  // Everywhere else the filter is the rule it was.
  assert.equal(outcome(rules, onSite('https://ads.example/x/prebid-ads.js', 'z.example')), standIn('prebid-ads.js'));
  assert.equal(outcome(rules, onSite('https://cdn.example/x/prebid-ads.js')), standIn('prebid-ads.js'));
  // An exception still beats it, and a redirect exception still withholds it:
  // the copy is compiled as the filter is, a block at its own priority included.
  assert.equal(outcome(rules, onSite('https://ads.example/ok/prebid-ads.js')), 'block');
  assert.equal(outcome([...rules, { id: 1_000_001, priority: DNR_PRIORITY.ALLOW, condition: { urlFilter: '/prebid-ads.js' }, action: { type: 'allow' } }],
    onSite('https://ads.example/x/prebid-ads.js')), 'pass');
});

test('a ranked stand-in or a redirect=none on a whole host: the join and the shields keep off that host', () => {
  const { joined, files: [{ own }] } = compile([
    SITE_FILTER,
    '||ads.example^', '||apstag.example^', '||quiet.example^', '||paths.example^',
    '/prebid-ads.js$script,redirect=prebid-ads.js',
    '||apstag.example^$script,redirect=amazon_apstag.js:5',
    '||quiet.example^$script,redirect=none',
    '||paths.example/tag/gpt.js$script,redirect=googletagservices_gpt.js:5', // with a path: only that URL is its own
  ].join('\n'));
  assert.deepEqual(joined.map((rule) => rule.condition.requestDomains), [['ads.example', 'paths.example']]);
  const shield = own.find((rule) => rule.condition.urlFilter === '/prebid-ads.js' && rule.priority === DNR_PRIORITY.REDIRECT + build.RANKED_REDIRECT_STEP);
  assert.deepEqual(shield.condition.excludedRequestDomains.sort(), ['apstag.example', 'quiet.example']);
});

test('the build refuses to write a join that is level with a stand-in it does not keep clear of', () => {
  const text = [SITE_FILTER, '||chartbeat.example^', '||static.chartbeat.example/js/chartbeat.js$script,redirect=chartbeat.js'].join('\n');
  const parsed = parseFilterList(text);
  const siteRedirects = build.resolveSiteRedirectRules([parsed]);
  const { dnrRules } = build.buildDNRRules(parsed.networkRules, build.conversionOptionsFor('test-list'));
  // As resolved, it passes.
  build.assertSiteJoinsYield([[...dnrRules, ...build.joinSiteRedirects(dnrRules, siteRedirects)]]);
  // With what it was told to keep clear of forgotten, it does not.
  siteRedirects.groups[0].yieldHosts.clear();
  const careless = build.joinSiteRedirects(dnrRules, siteRedirects);
  assert.deepEqual(careless.map((rule) => rule.condition.excludedRequestDomains), [undefined]);
  assert.throws(() => build.assertSiteJoinsYield([[...dnrRules, ...careless]]), /is level with the stand-in rule/);
  // The same for a filter with no host that got no copy a band up…
  const generic = parseFilterList([SITE_FILTER, '||ads.example^', '/prebid-ads.js$script,redirect=prebid-ads.js'].join('\n'));
  const resolved = build.resolveSiteRedirectRules([generic]);
  const unshielded = build.buildDNRRules(generic.networkRules, build.conversionOptionsFor('test-list')).dnrRules;
  assert.throws(() => build.assertSiteJoinsYield([[...unshielded, ...build.joinSiteRedirects(unshielded, resolved)]]), /is level with the stand-in rule/);
  // …and it is asked of every file together: a stand-in in another ruleset is level with the join too.
  const other = build.buildDNRRules(parseFilterList('||static.chartbeat.example/js/chartbeat.js$script,redirect=chartbeat.js').networkRules, build.conversionOptionsFor('other-list')).dnrRules;
  assert.throws(() => build.assertSiteJoinsYield([[...dnrRules.filter((rule) => rule.action.type === 'block'), ...careless], other]), /is level with the stand-in rule/);
});

test('room for the join is kept in every file, and more than the room is refused', () => {
  // One redirect and a block for each of 70 exceptions: over the 64 kept free.
  const exceptions = Array.from({ length: 70 }, (_, index) => `@@||ads.example/lib-${index}.js$script,redirect-rule,domain=a.example`);
  assert.throws(() => compile([SITE_FILTER, '||ads.example^', ...exceptions].join('\n')), /kept free for it \(SITE_JOIN_ROOM\)/);

  // A list that fills its files: each is cut short by the room, and is not
  // over the limit once its stand-ins are in.
  const parsed = parseFilterList(SITE_FILTER);
  const siteRedirects = build.resolveSiteRedirectRules([parsed]);
  const blocks = Array.from({ length: 2 * build.MAX_PER_FILE }, (_, index) => ({
    id: index + 1, priority: DNR_PRIORITY.BLOCK, condition: { urlFilter: `||h${index}.example^`, isUrlFilterCaseSensitive: false }, action: { type: 'block' },
  }));
  const { shards, overflow, joined } = build.cutIntoFiles(blocks, 2, new Set(), siteRedirects);
  assert.deepEqual(shards.map((shard) => shard.filter((rule) => rule.action.type === 'block').length), [build.MAX_PER_FILE - build.SITE_JOIN_ROOM, build.MAX_PER_FILE - build.SITE_JOIN_ROOM]);
  assert.ok(shards.every((shard) => shard.length <= build.MAX_PER_FILE && shard.some((rule) => rule.action.type === 'redirect')));
  assert.equal(overflow, 2 * build.SITE_JOIN_ROOM);
  assert.equal(joined, shards.reduce((sum, shard) => sum + shard.filter((rule) => rule.action.type === 'redirect').length, 0));
  // With no group to join, no room is taken.
  const plain = build.cutIntoFiles(blocks, 2, new Set(), { groups: [] });
  assert.deepEqual(plain.shards.map((shard) => shard.length), [build.MAX_PER_FILE, build.MAX_PER_FILE]);
  assert.deepEqual(equalParts([1, 2, 3, 4, 5], 2).map((part) => part.length), [2, 2, 1]);
});

// ---------------------------------------------------------------------------
// The vendored lists
// ---------------------------------------------------------------------------

test('vendored lists: the group that is built, and every filter accounted for', () => {
  const parsedLists = build.FILTER_LISTS.map((list) => parseFilterList(fs.readFileSync(build.vendoredListPath(list.id), 'utf8')));
  const candidates = parsedLists.reduce((sum, parsed) => sum + parsed.redirectRuleSiteCandidates.length, 0);
  build.resolveRedirectExceptions(parsedLists);
  const siteRedirects = build.resolveSiteRedirectRules(parsedLists);

  // 346 site-wide filters as vendored. Floors, not counts: the lists move.
  assert.ok(candidates >= 300, `site-wide redirect-rule filters in the snapshots: ${candidates}`);
  assert.equal(siteRedirects.groups.length, 1, 'one group is built');
  const [group] = siteRedirects.groups;
  assert.deepEqual(group.types, ['script']);
  assert.equal(group.party, null);
  assert.ok(group.members.length >= 120, `filters in the group: ${group.members.length}`);
  assert.ok(group.sites.length >= 350, `sites in the group: ${group.sites.length}`);
  assert.ok(group.sites.every((site) => /^[a-z0-9.-]+$/.test(site) && !site.includes('*')), 'a site is a literal, lower-case host');
  assert.deepEqual(group.sites, [...new Set(group.sites)].sort(), 'sorted, each once');

  // Every other filter is in its list's log, under a reason of this join.
  const logged = parsedLists.flatMap((parsed) => parsed.skippedRecords).filter((record) => /^redirect-rule-site-/.test(record.reason));
  assert.equal(group.members.length + logged.length, candidates, 'a site-wide filter is in the group or in the log');
  assert.ok(logged.filter((record) => /^redirect-rule-site-group-not-built/.test(record.reason)).length >= 100);
});
