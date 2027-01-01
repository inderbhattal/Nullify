/**
 * `$redirect-rule=` resolved against the block rules a build ships
 * (scripts/redirect-rule-join.mjs).
 *
 * The filter means "if this request is blocked, answer it with a stand-in
 * instead". These tests pin when the build may conclude that it IS blocked —
 * by which block rule, for which requests — and that it concludes nothing
 * when it cannot show it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseLine } from './build-rules.mjs';
import { anchoredHost, buildBlockIndex, joinRedirectRule } from './redirect-rule-join.mjs';

const join = (blocks, line) => {
  const candidate = parseLine(line);
  assert.equal(candidate.type, 'redirect-rule', `${line} must parse as a redirect-rule candidate`);
  return joinRedirectRule(buildBlockIndex(blocks.map((block) => parseLine(block))), candidate);
};
/** The interesting parts of each joined filter, with the block it stands on. */
const joined = (result) => (result.joins ?? []).map(({ block, rule }) => ({
  on: block.pattern,
  pattern: rule.pattern,
  redirect: rule.options.redirect,
  types: rule.options.resourceTypes,
  party: rule.options.thirdParty,
  sites: rule.options.initiatorDomains,
}));
const one = (blocks, line) => {
  const result = join(blocks, line);
  assert.equal(result.joins?.length, 1, `${line} against ${blocks.join(' + ')}: ${result.skip ?? 'joined'}`);
  return result.joins[0];
};

test('anchoredHost reads the host of a ||-anchored pattern, and nothing else', () => {
  assert.equal(anchoredHost('||ads.example.com^'), 'ads.example.com');
  assert.equal(anchoredHost('||Ads.Example.com/path/x.js$'), 'ads.example.com');
  assert.equal(anchoredHost('||example.com'), 'example.com');
  assert.equal(anchoredHost('||www.*.com^'), null, 'a wildcard host is not a host');
  assert.equal(anchoredHost('||localhost^'), null);
  assert.equal(anchoredHost('/ads.js'), null);
  assert.equal(anchoredHost('|https://example.com/'), null);
  assert.equal(anchoredHost('*'), null);
});

test('a redirect-rule is joined to the shipped block that covers the same host', () => {
  const blocks = ['||coinzillatag.com^'].map((line) => parseLine(line));
  const result = joinRedirectRule(buildBlockIndex(blocks), parseLine('||coinzillatag.com^$script,redirect-rule=noopjs'));
  assert.deepEqual(joined(result), [{
    on: '||coinzillatag.com^',
    pattern: '||coinzillatag.com^', redirect: 'noopjs', types: ['script'], party: null, sites: [],
  }]);
  // The join names its block by identity: the build ships the two together.
  assert.equal(result.joins[0].block, blocks[0]);
  // What comes out is an ordinary $redirect= filter: nothing conditional is left.
  const { rule } = result.joins[0];
  assert.equal(rule.type, 'network');
  assert.equal(rule.exception, false);
  assert.equal(rule.options.redirectRule, null);
});

test('with no block to replace, the line stays skipped — and says why', () => {
  const none = join(['||unrelated.example^'], '||coinzillatag.com^$script,redirect-rule=noopjs');
  assert.equal(none.joins, undefined);
  assert.match(none.skip, /^redirect-rule-no-block: no block rule/);
  assert.match(join([], '||coinzillatag.com^$script,redirect-rule=noopjs').skip, /^redirect-rule-no-block: no block rule/);
});

test('cover follows the URL: a parent domain or a path prefix covers, a narrower block does not', () => {
  const rule = '||cdn.ads.example.com/lib/ads.js$script,redirect-rule=noopjs';
  assert.equal(one(['||example.com^'], rule).block.pattern, '||example.com^', 'a block on the registrable domain');
  assert.equal(one(['||ads.example.com^'], rule).rule.pattern, '||cdn.ads.example.com/lib/ads.js', 'the filter keeps its own URL');
  one(['||cdn.ads.example.com/lib/'], rule);
  one(['||cdn.ads.example.com/lib/ads.js'], rule);
  assert.match(join(['||cdn.ads.example.com/lib/ads.js?v=2'], rule).skip, /no-block/, 'a block on part of what it matches');
  assert.match(join(['||other.example.com^'], rule).skip, /no-block/);
  assert.match(join(['||notexample.com^'], rule).skip, /no-block/, 'a label boundary, not a suffix');
  // The host-wide form is covered only by a host-wide block.
  assert.match(join(['||ads.example.com/banner/'], '||ads.example.com^$script,redirect-rule=noopjs').skip, /no-block/);
  // A block that stops at a separator does not cover a filter that runs on:
  // `/ads.js^` lets `/ads.json` through, and the stand-in would answer it.
  assert.match(join(['||cdn.ads.example.com/lib/ads.js^'], rule).skip, /no-block/);
  one(['||cdn.ads.example.com/lib/ads.js^'], '||cdn.ads.example.com/lib/ads.js^$script,redirect-rule=noopjs');
});

test('only the request types the block blocks are answered', () => {
  const rule = '||mstm.example.com^$script,xhr,redirect-rule=noopjs';
  assert.deepEqual(one(['||mstm.example.com^'], rule).rule.options.resourceTypes, ['script', 'xmlhttprequest']);
  assert.deepEqual(one(['||mstm.example.com^$script'], rule).rule.options.resourceTypes, ['script'],
    'an XHR nothing blocks must not be rewritten');
  assert.deepEqual(one(['||mstm.example.com^$~script'], rule).rule.options.resourceTypes, ['xmlhttprequest']);
  assert.deepEqual(one(['||mstm.example.com^$all,~script'], rule).rule.options.resourceTypes, ['xmlhttprequest']);
  assert.match(join(['||mstm.example.com^$image'], rule).skip, /no-block: the block rules that cover this URL share no request type/);
  assert.match(join(['||mstm.example.com^$popup'], rule).skip, /no-block/, 'a navigation block covers no subresource');

  // A typeless redirect-rule answers whatever is blocked: every type under a
  // typeless block, the block's own types otherwise — never the navigation.
  const typeless = '||fuseplatform.example^$redirect-rule=noopjs,domain=quackr.io';
  const all = one(['||fuseplatform.example^'], typeless).rule.options;
  assert.deepEqual([all.resourceTypes, all.excludedResourceTypes], [[], []]);
  assert.deepEqual(one(['||fuseplatform.example^$script,doc'], typeless).rule.options.resourceTypes, ['script']);
  const butImages = one(['||fuseplatform.example^$~image'], typeless).rule.options;
  assert.deepEqual([butImages.resourceTypes, butImages.excludedResourceTypes], [[], ['image']]);
  assert.match(join(['||fuseplatform.example^$doc'], typeless).skip, /no-block/);
});

test('a third-party-only block yields a third-party-only redirect', () => {
  // Most ad hosts are blocked `$third-party`. On the host's own pages the
  // request is not blocked, so the stand-in must not answer there either.
  const rule = '||ads.example.com^$script,redirect-rule=noopjs';
  assert.equal(one(['||ads.example.com^$third-party'], rule).rule.options.thirdParty, true);
  assert.equal(one(['||ads.example.com^$3p'], '||ads.example.com^$script,3p,redirect-rule=noopjs').rule.options.thirdParty, true);
  assert.equal(one(['||ads.example.com^$1p'], rule).rule.options.thirdParty, false);
  assert.match(join(['||ads.example.com^$3p'], '||ads.example.com^$script,1p,redirect-rule=noopjs').skip, /no-block/,
    'blocked third-party, asked for first-party: nothing in common');
  assert.equal(one(['||ads.example.com^'], '||ads.example.com^$script,3p,redirect-rule=noopjs').rule.options.thirdParty, true,
    'the filter\'s own constraint is kept');
});

test('each covering block gets its own join, narrowed to that block', () => {
  // Two blocks may ship in different files, and either may be switched off
  // without the other: what each one blocks is answered next to it.
  const result = join(
    ['||ads.example.com^$script,3p', '||ads.example.com^$image', '||example.com^$1p', '||ads.example.com^$font'],
    '||ads.example.com^$script,image,redirect-rule=noopjs');
  assert.deepEqual(joined(result).map((j) => [j.on, j.types, j.party]), [
    ['||ads.example.com^', ['script'], true],
    ['||ads.example.com^', ['image'], null],
    ['||example.com^', ['script', 'image'], false],
  ]);
  assert.equal(new Set(result.joins.map((j) => j.block)).size, 3);
});

test('a block that is limited in a way the join does not model is not stood on', () => {
  const rule = '||ads.example.com^$script,redirect-rule=noopjs,domain=site.example';
  for (const block of [
    '@@||ads.example.com^',                         // an exception blocks nothing
    '||ads.example.com^$script,redirect=noopjs',    // already a redirect
    '||ads.example.com^$removeparam=x',
    '||ads.example.com^$method=post',
    '||ads.example.com^$to=cdn.example',
    '||ads.example.com^$match-case',
    '||ads.example.com^$badfilter',
    '||ads.example.com^$domain=other.example',      // blocked on another site only
    '||ads.example.com^$domain=~site.example',      // switched off on this very site
    '||ads.example.com^$domain=site.*',             // an entity scope does not ship
    '||ads.example.com^$domain=~news.*',            // nor does a rule with an entity exclusion
  ]) {
    assert.match(join([block], rule).skip ?? '', /no-block/, block);
  }
});

test('sites: the redirect applies where the filter and the block both do', () => {
  const block = '||ads.example.com^$3p,domain=site.example|news.example';
  const sitesOf = (blocks, line) => one(blocks, line).rule.options;

  assert.deepEqual(sitesOf([block], '||ads.example.com^$script,redirect-rule=noopjs,domain=site.example').initiatorDomains, ['site.example']);
  assert.deepEqual(sitesOf([block], '||ads.example.com^$script,redirect-rule=noopjs,domain=m.site.example').initiatorDomains, ['m.site.example']);
  assert.deepEqual(sitesOf([block], '||ads.example.com^$script,redirect-rule=noopjs,domain=site.example|elsewhere.example').initiatorDomains,
    ['site.example'], 'not on the site where nothing blocks');
  // An unscoped filter is answered on the block's sites, and nowhere else.
  assert.deepEqual(sitesOf([block], '||ads.example.com^$script,redirect-rule=noopjs').initiatorDomains, ['site.example', 'news.example']);
  // A block on a subdomain of the filter's site narrows it to that subdomain.
  assert.deepEqual(sitesOf(['||ads.example.com^$domain=m.site.example'], '||ads.example.com^$script,redirect-rule=noopjs,domain=site.example').initiatorDomains,
    ['m.site.example']);
  assert.match(join([block], '||ads.example.com^$script,redirect-rule=noopjs,domain=elsewhere.example').skip, /no-block: the block rules that cover this URL share no/);

  // Exclusions add up: the redirect is off wherever either side is.
  const excluding = sitesOf(['||ads.example.com^$domain=~quiet.example'],
    '||ads.example.com^$script,redirect-rule=noopjs,domain=site.example|~m.site.example');
  assert.deepEqual(excluding.initiatorDomains, ['site.example']);
  assert.deepEqual(excluding.excludedInitiatorDomains, ['m.site.example', 'quiet.example']);
  const unscoped = sitesOf(['||ads.example.com^$domain=~quiet.example'], '||ads.example.com^$script,redirect-rule=noopjs');
  assert.deepEqual([unscoped.initiatorDomains, unscoped.excludedInitiatorDomains], [[], ['quiet.example']]);
  assert.match(join(['||ads.example.com^$domain=~site.example'], '||ads.example.com^$script,redirect-rule=noopjs,domain=m.site.example').skip, /no-block/);

  // A block that names an entity next to real sites ships for the real sites.
  assert.deepEqual(sitesOf(['||ads.example.com^$domain=site.*|news.example'], '||ads.example.com^$script,redirect-rule=noopjs').initiatorDomains,
    ['news.example']);
});

test('the filter keeps its own resource and scope; the band is the block\'s', () => {
  const { rule } = one(['||rubiconproject.example^$third-party'],
    '||rubiconproject.example^$xhr,3p,important,method=get,redirect-rule=nooptext:5,domain=journal.example|~m.journal.example');
  const { options } = rule;
  assert.equal(options.redirect, 'nooptext:5', 'the rank travels with the name');
  assert.deepEqual(options.initiatorDomains, ['journal.example']);
  assert.deepEqual(options.excludedInitiatorDomains, ['m.journal.example']);
  assert.deepEqual(options.resourceTypes, ['xmlhttprequest']);
  assert.deepEqual(options.requestMethods, ['get']);

  // Above a plain block the redirect must still lose to an exception, as the
  // block does: the filter's own `$important` does not lift it over them.
  assert.equal(options.important, false);
  assert.equal(options.redirectImportant, true, 'what it does mean — no exception withholds it — is kept');

  // Above an `$important` block it has to sit in the important band, or the
  // block it was meant to replace would win.
  const lifted = one(['||rubiconproject.example^$important'], '||rubiconproject.example^$xhr,redirect-rule=nooptext').rule.options;
  assert.equal(lifted.important, true);
  assert.equal(lifted.redirectImportant, false);
});

test('a filter that cannot be written as a DNR rule is not joined', () => {
  const wildcardHost = parseLine('||www.*.com^$script,3p,redirect-rule=noopjs,domain=freeshot.live');
  assert.equal(wildcardHost.type, 'redirect-rule');
  assert.match(joinRedirectRule(buildBlockIndex([parseLine('||www.example.com^')]), wildcardHost).skip,
    /^redirect-rule-unsupported: .*\|\|host form/);

  // An entity scope has no DNR form; say so here rather than join a rule the
  // converter would then drop.
  assert.match(join(['||gtm.example.com^'], '||gtm.example.com^$xhr,domain=streaming.*,redirect-rule=noop.js').skip,
    /^redirect-rule-unsupported: scoped by an entity/);
  assert.match(join(['||gtm.example.com^'], '||gtm.example.com^$xhr,domain=~streaming.*,redirect-rule=noop.js').skip,
    /^redirect-rule-unsupported: scoped by an entity/);
  // Next to a real site, the entity is dropped and the real site stands.
  assert.deepEqual(one(['||gtm.example.com^'], '||gtm.example.com^$xhr,domain=streaming.*|site.example,redirect-rule=noop.js')
    .rule.options.initiatorDomains, ['site.example']);
});
