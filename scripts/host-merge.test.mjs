import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

import {
  parseFilterList,
  applyBadfilterSuppression,
  resolveRedirectRuleCandidates,
  resolveRedirectExceptions,
  buildDNRRules,
  orderRulesForSharding,
  sliceIntoShards,
  mergeableHostOf,
  mergeHostBlocks,
  conversionOptionsFor,
  shippedNetworkRules,
  vendoredListPath,
  DNR_PRIORITY,
  FILTER_LISTS,
  LIST_CONFIG,
  MAX_PER_FILE,
  MAX_HOSTS_PER_MERGED_RULE,
} from './build-rules.mjs';
import { outcome } from '../tests/helpers/dnr-reference.mjs';

// ---------------------------------------------------------------------------
// Bare `||host^` filters, written as `requestDomains` rules
// ---------------------------------------------------------------------------
// Four rules in five that the lists compile to are `||host^` and nothing else:
// one DNR rule each, some 200 bytes of JSON to say one hostname, and one unit
// of Chrome's static-rule allowance. A `requestDomains` entry says the same
// thing — "this host or a subdomain of it" — so every such filter that shares
// its other conditions with another becomes an entry in one shared rule.
//
// The claim under test is equivalence: what is blocked does not change, with
// one stated exception (a host spelled with its root dot, below). It is
// checked three ways — the shapes that may and may not merge, a reference
// matcher run over both compiled forms, and the vendored lists compiled both
// ways and compared rule for rule.

const strip = ({ id: _id, ...rest }) => rest;
const SECURITY_TYPES = [
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'media', 'websocket', 'other',
];
// The compiler gives exceptions ids from here up and everything else ids
// below; the service worker's statistics read a match's id that way.
const FIRST_EXCEPTION_ID = 1_000_000;

/** Compile one list's text the way the build does, merge on or off. */
function compile(text, options = {}) {
  const parsed = parseFilterList(text);
  const networkRules = applyBadfilterSuppression(parsed.networkRules, parsed.badfilterKeys).rules;
  return buildDNRRules(networkRules, options);
}

const merged = (text, options = {}) => compile(text, { mergeHostBlocks: true, ...options });
const hostsOrFilter = (rule) => rule.condition.urlFilter ?? rule.condition.requestDomains;

test('bare host blocks that share everything else become one requestDomains rule', () => {
  const { dnrRules, hostMerge } = merged('||a.example^\n||b.example^\n||c.d.example^');
  assert.deepEqual(dnrRules.map(strip), [{
    priority: DNR_PRIORITY.BLOCK,
    condition: { requestDomains: ['a.example', 'b.example', 'c.d.example'] },
    action: { type: 'block' },
  }]);
  assert.equal(hostMerge.hosts, 3);
  assert.equal(hostMerge.rules.size, 1);
  assert.ok(hostMerge.rules.has(dnrRules[0]), 'the build says which rules it merged');
});

test('without the option nothing is merged (didn\'t re-break)', () => {
  const { dnrRules, hostMerge } = compile('||a.example^\n||b.example^\n@@||c.example^');
  assert.deepEqual(dnrRules.map((r) => r.condition.urlFilter), ['||a.example^', '||b.example^', '||c.example^']);
  assert.equal(hostMerge.hosts, 0);
  assert.equal(hostMerge.rules.size, 0);
});

test('only a pattern that is exactly ||host^ is a host: everything else keeps its own rule', () => {
  const own = [
    '||a.example',                 // no separator: also `a.example.evil.test`, `a.examples.test`
    '||a.example/',                // not `a.example:8080/`
    '||a.example^*',               // not bare
    '||a.example^|',               // end-anchored: the bare host only, no path
    '|https://a.example^',         // one scheme, no subdomains
    'a.example^',                  // unanchored
    '||a.example^$match-case',     // a case-sensitive host filter is its own oddity
    '||192.0.2.7^',                // an address is not a domain
    '||under_score.example^',      // not a hostname DNS would carry
    '||dot.example.^',             // the root-label spelling
    '||example.123^',              // no URL parser accepts this as a host
    '||xn--bcher-kva.example^',    // whether this is a valid name is for an IDNA library to say
    '||a.example^$to=b.example',   // already limited by request domain
    '||a.example^$script,redirect=noopjs',
    '||a.example^$removeparam=x',
    '/^https?:\\/\\/a\\.example\\//',
  ];
  for (const line of own) {
    const { dnrRules, hostMerge } = merged(`${line}\n||keep1.example^\n||keep2.example^`);
    assert.equal(hostMerge.hosts, 2, `${line} must not be merged`);
    const mergedRule = dnrRules.find((r) => hostMerge.rules.has(r));
    assert.deepEqual(mergedRule.condition.requestDomains, ['keep1.example', 'keep2.example'], line);
    assert.ok(dnrRules.length >= 2, `${line} still ships as its own rule`);
  }
});

test('mergeableHostOf reads the host off a bare rule, and refuses the rest', () => {
  const block = (condition, extra = {}) => ({
    id: 1, priority: 1, condition: { isUrlFilterCaseSensitive: false, ...condition }, action: { type: 'block' }, ...extra,
  });
  assert.equal(mergeableHostOf(block({ urlFilter: '||a.example^' })), 'a.example');
  assert.equal(mergeableHostOf(block({ urlFilter: '||Sub.A.Example^' })), 'sub.a.example', 'a host matches in any case');
  assert.equal(mergeableHostOf(block({ urlFilter: '||a.example^', resourceTypes: ['script'], domainType: 'thirdParty' })), 'a.example');
  // An exception names its host the same way.
  assert.equal(mergeableHostOf({ ...block({ urlFilter: '||a.example^' }), action: { type: 'allow' } }), 'a.example');
  assert.equal(mergeableHostOf({ ...block({ urlFilter: '||a.example^' }), action: { type: 'allowAllRequests' } }), 'a.example');

  assert.equal(mergeableHostOf(block({ urlFilter: '||localhost^' })), null, 'one label');
  assert.equal(mergeableHostOf(block({ urlFilter: '||192.0.2.7^' })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||a_b.example^' })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||a.example.^' })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||-a.example^' })), null, 'a label does not start with a hyphen');
  // Hostnames by their letters, addresses to a URL parser: what Chrome would
  // compare a request against is `127.0.0.1` and `1.2.0.3`, not these.
  assert.equal(mergeableHostOf(block({ urlFilter: '||0x7f.1^' })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||1.2.3^' })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||example.0x1f^' })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||example.123^' })), null);
  // A punycode label is valid or not according to IDNA tables that differ
  // between parsers and between their versions. Such a host keeps its rule.
  assert.equal(mergeableHostOf(block({ urlFilter: '||xn--bcher-kva.example^' })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||shop.xn--p1ai^' })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||XN--bcher-kva.example^' })), null);

  assert.equal(mergeableHostOf(block({ urlFilter: `||${'a'.repeat(64)}.example^` })), null, 'a label is at most 63 long');
  const label = 'a'.repeat(61);
  const at253 = `${[label, label, label, label].join('.')}.abcde`; // 4 × 61 + 4 dots + 5
  assert.equal(at253.length, 253);
  assert.equal(mergeableHostOf(block({ urlFilter: `||${at253}^` })), at253, 'a name is at most 253 long');
  assert.equal(mergeableHostOf(block({ urlFilter: `||${at253}f^` })), null, 'and 254 is one too many');

  assert.equal(mergeableHostOf(block({ urlFilter: '||a.example^', isUrlFilterCaseSensitive: true })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||a.example^', requestDomains: ['b.example'] })), null);
  assert.equal(mergeableHostOf(block({ urlFilter: '||a.example^', excludedRequestDomains: ['b.a.example'] })), null);
  assert.equal(mergeableHostOf(block({ regexFilter: '^https://a\\.example/' })), null);
  assert.equal(mergeableHostOf({ ...block({ urlFilter: '||a.example^' }), action: { type: 'redirect', redirect: { url: 'data:,' } } }), null);
  assert.equal(mergeableHostOf({ ...block({ urlFilter: '||a.example^' }), action: { type: 'upgradeScheme' } }), null);
  assert.equal(mergeableHostOf({ ...block({ urlFilter: '||a.example^' }), action: { type: 'block', extra: 1 } }), null);
});

test('which hosts merge does not depend on the URL parser of the Node that runs the build', () => {
  const rule = { id: 1, priority: 1, condition: { urlFilter: '||a.example^', isUrlFilterCaseSensitive: false }, action: { type: 'block' } };
  const RealURL = globalThis.URL;
  globalThis.URL = class { constructor() { throw new Error('the merge must not consult URL'); } };
  try {
    assert.equal(mergeableHostOf(rule), 'a.example');
    assert.equal(mergeableHostOf({ ...rule, condition: { ...rule.condition, urlFilter: '||0x7f.1^' } }), null);
  } finally {
    globalThis.URL = RealURL;
  }
});

test('conditions ride along: hosts merge only with hosts that share every one of them', () => {
  const { dnrRules } = merged([
    '||a.example^', '||b.example^',
    '||t1.example^$third-party', '||t2.example^$3p',
    '||s1.example^$script', '||s2.example^$script',
    '||s3.example^$script,3p', '||s4.example^$script,3p',
    '||i1.example^$important', '||i2.example^$important',
    '||d1.example^$domain=site.example', '||d2.example^$domain=site.example',
    '||d3.example^$domain=other.example',
    '||x1.example^$~image', '||x2.example^$~image',
    '||m1.example^$method=post', '||m2.example^$method=post',
    '||m3.example^$method=~get', '||m4.example^$method=~get',
    '||m5.example^$method=post|get',
  ].join('\n'));
  assert.deepEqual(dnrRules.map(strip), [
    { priority: 1, condition: { requestDomains: ['a.example', 'b.example'] }, action: { type: 'block' } },
    { priority: 1, condition: { requestDomains: ['t1.example', 't2.example'], domainType: 'thirdParty' }, action: { type: 'block' } },
    { priority: 1, condition: { requestDomains: ['s1.example', 's2.example'], resourceTypes: ['script'] }, action: { type: 'block' } },
    { priority: 1, condition: { requestDomains: ['s3.example', 's4.example'], resourceTypes: ['script'], domainType: 'thirdParty' }, action: { type: 'block' } },
    { priority: DNR_PRIORITY.IMPORTANT_BLOCK, condition: { requestDomains: ['i1.example', 'i2.example'] }, action: { type: 'block' } },
    { priority: 1, condition: { requestDomains: ['d1.example', 'd2.example'], initiatorDomains: ['site.example'] }, action: { type: 'block' } },
    // A block alone in its group is left exactly as it was.
    { priority: 1, condition: { urlFilter: '||d3.example^', isUrlFilterCaseSensitive: false, initiatorDomains: ['other.example'] }, action: { type: 'block' } },
    { priority: 1, condition: { requestDomains: ['x1.example', 'x2.example'], excludedResourceTypes: ['image'] }, action: { type: 'block' } },
    { priority: 1, condition: { requestDomains: ['m1.example', 'm2.example'], requestMethods: ['post'] }, action: { type: 'block' } },
    { priority: 1, condition: { requestDomains: ['m3.example', 'm4.example'], excludedRequestMethods: ['get'] }, action: { type: 'block' } },
    { priority: 1, condition: { urlFilter: '||m5.example^', isUrlFilterCaseSensitive: false, requestMethods: ['post', 'get'] }, action: { type: 'block' } },
  ]);
});

test('a response-header condition rides along like the others', () => {
  // `$header=` is behind a build flag until the Chrome floor allows it, so
  // this goes straight to the merge with the rules it would be given.
  const rule = (id, host, responseHeaders) => ({
    id,
    priority: 1,
    condition: { urlFilter: `||${host}^`, isUrlFilterCaseSensitive: false, responseHeaders },
    action: { type: 'block' },
  });
  const rules = [
    rule(1, 'h1.example', [{ header: 'x-served-by', values: ['ads'] }]),
    rule(2, 'h2.example', [{ header: 'x-served-by', values: ['ads'] }]),
    rule(3, 'h3.example', [{ header: 'x-served-by', values: ['cdn'] }]),
    rule(4, 'h4.example', [{ header: 'x-served-by', values: ['cdn'] }]),
  ];
  const result = mergeHostBlocks(rules, { eligible: new Set(rules) });
  assert.deepEqual(result.rules, [
    { id: 1, priority: 1, condition: { requestDomains: ['h1.example', 'h2.example'], responseHeaders: [{ header: 'x-served-by', values: ['ads'] }] }, action: { type: 'block' } },
    { id: 3, priority: 1, condition: { requestDomains: ['h3.example', 'h4.example'], responseHeaders: [{ header: 'x-served-by', values: ['cdn'] }] }, action: { type: 'block' } },
  ]);
});

test('every band is its own group, and a block never shares a rule with an exception of its band', () => {
  const { dnrRules } = merged([
    '||b2a.example^$redirect=none', '||b2b.example^$redirect=none',         // a block in the redirect band
    '||b3a.example^$redirect=none:5', '||b3b.example^$redirect=none:5',     // ranked: one band up, which is also…
    '@@||e3a.example^', '@@||e3b.example^',                                 // …the band of a plain exception
    '||b4a.example^$important', '||b4b.example^$important',
    '||b5a.example^$important,redirect=none', '||b5b.example^$important,redirect=none',
    '@@||e6a.example^$important', '@@||e6b.example^$important',
  ].join('\n'));
  assert.deepEqual(dnrRules.map((r) => [r.action.type, r.priority, r.condition.requestDomains]), [
    ['block', DNR_PRIORITY.REDIRECT, ['b2a.example', 'b2b.example']],
    ['block', DNR_PRIORITY.ALLOW, ['b3a.example', 'b3b.example']],
    ['allow', DNR_PRIORITY.ALLOW, ['e3a.example', 'e3b.example']],
    ['block', DNR_PRIORITY.IMPORTANT_BLOCK, ['b4a.example', 'b4b.example']],
    ['block', DNR_PRIORITY.IMPORTANT_REDIRECT, ['b5a.example', 'b5b.example']],
    ['allow', DNR_PRIORITY.IMPORTANT_ALLOW, ['e6a.example', 'e6b.example']],
  ]);
});

test('a bare host exception takes the same form as the block it is written against, even alone', () => {
  // A merged block also matches its host spelled with the root dot
  // (`ads.example.`), which `||ads.example^` never did. An exception left as a
  // urlFilter would not follow it there, and the excepted host would be
  // blocked in that spelling. So every bare host exception is a requestDomains
  // rule too, with no minimum.
  const { dnrRules, hostMerge } = merged([
    '||ads.example^', '||more.example^',
    '@@||ok.ads.example^',
    '@@||api.more.example^$xhr,domain=site.example',
    '@@||whole.example^$document',
    '@@||ads.example/allowed/',
  ].join('\n'));
  assert.deepEqual(dnrRules.map(strip), [
    { priority: 1, condition: { requestDomains: ['ads.example', 'more.example'] }, action: { type: 'block' } },
    { priority: DNR_PRIORITY.ALLOW, condition: { requestDomains: ['ok.ads.example'] }, action: { type: 'allow' } },
    { priority: DNR_PRIORITY.ALLOW, condition: { requestDomains: ['api.more.example'], resourceTypes: ['xmlhttprequest'], initiatorDomains: ['site.example'] }, action: { type: 'allow' } },
    { priority: DNR_PRIORITY.ALLOW, condition: { requestDomains: ['whole.example'], resourceTypes: ['main_frame', 'sub_frame'] }, action: { type: 'allowAllRequests' } },
    // Not a bare host: it keeps its pattern, and does not cover the root-dot spelling.
    { priority: DNR_PRIORITY.ALLOW, condition: { urlFilter: '||ads.example/allowed/', isUrlFilterCaseSensitive: false }, action: { type: 'allow' } },
  ]);
  assert.equal(hostMerge.hosts, 5);
});

test('an exception merges only where the merged rule allows exactly what its filter allowed', () => {
  // Each of these, merged, would allow more than its filter does.
  const { dnrRules } = merged([
    // Case matters to this one, and a requestDomains entry has no case.
    '@@||ads.example^$match-case',
    // Allowed only towards one host; merged, its own host would join that list.
    '@@||ads.example^$to=cdn.example',
    // One lets the whole frame through, the other only the two requests.
    '@@||whole.example^$document',
    '@@||frames.example^$document,subdocument',
  ].join('\n'));
  assert.deepEqual(dnrRules.map(strip), [
    { priority: DNR_PRIORITY.ALLOW, condition: { urlFilter: '||ads.example^', isUrlFilterCaseSensitive: true }, action: { type: 'allow' } },
    { priority: DNR_PRIORITY.ALLOW, condition: { urlFilter: '||ads.example^', isUrlFilterCaseSensitive: false, requestDomains: ['cdn.example'] }, action: { type: 'allow' } },
    { priority: DNR_PRIORITY.ALLOW, condition: { requestDomains: ['whole.example'], resourceTypes: ['main_frame', 'sub_frame'] }, action: { type: 'allowAllRequests' } },
    { priority: DNR_PRIORITY.ALLOW, condition: { requestDomains: ['frames.example'], resourceTypes: ['main_frame', 'sub_frame'] }, action: { type: 'allow' } },
  ]);

  // A type an exception leaves out is left out once however often it is
  // written, and the exception shares a rule with the one that wrote it once.
  const twice = merged(['@@||a.example^$~image,~image', '@@||b.example^$~image'].join('\n')).dnrRules;
  assert.deepEqual(twice.map(strip), [
    { priority: DNR_PRIORITY.ALLOW, condition: { requestDomains: ['a.example', 'b.example'], excludedResourceTypes: ['image'] }, action: { type: 'allow' } },
  ]);
});

test('a merged rule stands where the first of its hosts stood and takes its id; the rest keep theirs', () => {
  const lines = [
    '/banner/ads/*',
    '||a.example^',
    '||keep.example/path^',
    '||b.example^',
    '@@||allowed.example/x',
    '||c.example^$script',
    '||a2.example^',
    '||c2.example^$script',
    '@@||e1.example^',
    '@@||e2.example^',
  ];
  const { dnrRules, tied } = merged(lines.join('\n'));
  assert.deepEqual(dnrRules.map(hostsOrFilter), [
    '/banner/ads/*',
    ['a.example', 'b.example', 'a2.example'],
    '||keep.example/path^',
    '||allowed.example/x',
    ['c.example', 'c2.example'],
    ['e1.example', 'e2.example'],
  ]);
  // Ids are handed out in filter order, blocks and exceptions from separate
  // counters: the n-th block filter after the first has the first's id + n.
  const first = dnrRules[0].id;
  assert.deepEqual(dnrRules.filter((r) => r.action.type === 'block').map((r) => r.id - first), [
    0,  // /banner/ads/*
    1,  // a.example: the merged rule has the id of the first host in it
    2,  // keep.example/path
    4,  // c.example (b.example was 3, and went into the rule above)
  ]);
  const exceptions = dnrRules.filter((r) => r.action.type === 'allow');
  assert.equal(exceptions[1].id, exceptions[0].id + 1, 'e1.example, not e2.example');
  assert.equal(new Set(dnrRules.map((r) => r.id)).size, dnrRules.length);
  assert.equal(tied.size, 0);

  // The service worker tells a block from an exception by the id alone.
  for (const rule of dnrRules) {
    if (rule.action.type === 'block') assert.ok(rule.id < FIRST_EXCEPTION_ID, `block id ${rule.id}`);
    else assert.ok(rule.id >= FIRST_EXCEPTION_ID, `exception id ${rule.id}`);
  }
});

test('the same host twice in a group is one entry, and the duplicate is logged', () => {
  const { dnrRules, droppedRecords } = merged('||a.example^\n||A.example^\n||b.example^\n||a.example^');
  assert.deepEqual(dnrRules.map(strip), [
    { priority: 1, condition: { requestDomains: ['a.example', 'b.example'] }, action: { type: 'block' } },
  ]);
  assert.equal(droppedRecords.filter((r) => r.reason.startsWith('dedup')).length, 2);
});

test('a group too large for one rule is split into rules of equal size, none over the cap', () => {
  const sizesFor = (count) => {
    const lines = Array.from({ length: count }, (_, i) => `||h${i}.example^`);
    const { dnrRules, hostMerge } = merged(lines.join('\n'));
    assert.equal(hostMerge.hosts, count);
    assert.equal(new Set(dnrRules.flatMap((r) => r.condition.requestDomains)).size, count, 'no host in two rules');
    assert.deepEqual(dnrRules.flatMap((r) => r.condition.requestDomains), lines.map((l) => l.slice(2, -1)), 'in list order');
    // Each rule has the id of the first host in it: ids follow the filters.
    let at = 0;
    for (const rule of dnrRules) {
      assert.equal(rule.id, dnrRules[0].id + at);
      at += rule.condition.requestDomains.length;
    }
    return dnrRules.map((r) => r.condition.requestDomains.length);
  };
  const cap = MAX_HOSTS_PER_MERGED_RULE;
  assert.deepEqual(sizesFor(cap), [cap]);
  // One host over: two halves, not a full rule and a rule of one.
  assert.deepEqual(sizesFor(cap + 1), [cap / 2 + 1, cap / 2]);
  assert.deepEqual(sizesFor(2 * cap + 3), [6668, 6668, 6667]);
  // Equal to within one host, whatever the count: the size EasyList's plain
  // group has after a refresh, which a rounded-up chunk size cut 8949 × 5 + 8944.
  assert.deepEqual(sizesFor(53689), [8949, 8948, 8948, 8948, 8948, 8948]);
});

test('on a security list a bare host still covers the navigation', () => {
  const { dnrRules } = merged('||bad1.example^\n||bad2.example^', { coverDocuments: true });
  assert.deepEqual(dnrRules.map(strip), [{
    priority: 1,
    condition: { requestDomains: ['bad1.example', 'bad2.example'], resourceTypes: SECURITY_TYPES },
    action: { type: 'block' },
  }]);
});

test('a type written twice is one type, and does not keep a host out of its group', () => {
  // `$popup` and `$document` both mean the navigation.
  const { dnrRules } = merged('||p1.example^$popup,document\n||p2.example^$document\n||p3.example^$popup');
  assert.deepEqual(dnrRules.map(strip), [{
    priority: 1,
    condition: { requestDomains: ['p1.example', 'p2.example', 'p3.example'], resourceTypes: ['main_frame'] },
    action: { type: 'block' },
  }]);
});

test('$badfilter still cancels a host, and an exception still outranks the merged block', () => {
  const { dnrRules } = merged([
    '||a.example^', '||gone.example^', '||b.example^',
    '||gone.example^$badfilter',
    '@@||a.example^$script',
  ].join('\n'));
  const [block] = dnrRules.filter((r) => r.action.type === 'block');
  assert.deepEqual(block.condition.requestDomains, ['a.example', 'b.example'], 'the cancelled host is in no rule');
  const allow = dnrRules.find((r) => r.action.type === 'allow');
  assert.deepEqual(allow.condition, { requestDomains: ['a.example'], resourceTypes: ['script'] });
  assert.ok(allow.priority > block.priority, 'the exception wins over the merged block, as it did over the single one');
});

test('a $badfilter written in another list keeps its host out of this list\'s merged rule', () => {
  // unbreak.txt cancels filters that live in EasyList: the build suppresses
  // corpus-wide before it converts, so the merge never sees the host.
  const lists = {
    easylist: parseFilterList('||a.example^\n||sumo.example^\n||b.example^'),
    unbreak: parseFilterList('||sumo.example^$badfilter'),
  };
  const corpusKeys = new Set(Object.values(lists).flatMap((parsed) => [...parsed.badfilterKeys]));
  const { rules: kept, suppressed } = applyBadfilterSuppression(lists.easylist.networkRules, corpusKeys);
  assert.equal(suppressed.length, 1);
  const { dnrRules } = buildDNRRules(kept, { mergeHostBlocks: true });
  assert.deepEqual(dnrRules.map(strip), [
    { priority: 1, condition: { requestDomains: ['a.example', 'b.example'] }, action: { type: 'block' } },
  ]);
});

test('$important hosts keep their band, above the exceptions plain hosts lose to', () => {
  const { dnrRules } = merged('||a.example^$important\n||b.example^$important\n@@||a.example^\n||c.example^\n||d.example^');
  const important = dnrRules.find((r) => r.action.type === 'block' && r.condition.requestDomains?.includes('a.example'));
  const plain = dnrRules.find((r) => r.condition.requestDomains?.includes('c.example'));
  const allow = dnrRules.find((r) => r.action.type === 'allow');
  assert.equal(important.priority, DNR_PRIORITY.IMPORTANT_BLOCK);
  assert.equal(plain.priority, DNR_PRIORITY.BLOCK);
  assert.ok(important.priority > allow.priority && allow.priority > plain.priority);
});

test('a block that carries a joined redirect-rule is not merged: the redirect stays right behind it', () => {
  const shipped = Object.entries({
    easylist: '||first.example^\n||coinzillatag.example^\n||last.example^\n||more.example^',
    filters: '||coinzillatag.example^$script,redirect-rule=noopjs',
  }).map(([id, text]) => ({ id, parsed: parseFilterList(text) }));
  for (const entry of shipped) entry.networkRules = entry.parsed.networkRules;
  const join = resolveRedirectRuleCandidates(shipped);
  const { dnrRules, tied, hostMerge } = buildDNRRules(shipped[0].networkRules, {
    joinedRedirects: join.joined, mergeHostBlocks: true,
  });
  assert.deepEqual(dnrRules.map((r) => [hostsOrFilter(r), r.action.type]), [
    [['first.example', 'last.example', 'more.example'], 'block'],
    ['||coinzillatag.example^', 'block'],
    ['||coinzillatag.example^', 'redirect'],
  ]);
  assert.deepEqual(dnrRules.map((rule) => tied.has(rule)), [false, false, true]);
  assert.equal(hostMerge.hosts, 3);

  // And the cut between files still cannot fall between the two.
  const { shards } = sliceIntoShards(orderRulesForSharding(dnrRules), 2, 2, tied);
  assert.deepEqual(shards.map((shard) => shard.length), [1, 2]);
});

test('the other rules of a multi-rule filter are never merged away from it', () => {
  // `$all` on a redirect names the document too: the filter compiles to its
  // redirects plus a block of the navigation, which is a bare host block by
  // shape. It belongs to its filter, not to the list's host rule.
  const { dnrRules, tied, hostMerge } = merged([
    '||ads.example^$all,redirect=noopjs',
    '||h1.example^$doc', '||h2.example^$doc',
  ].join('\n'));
  const navigation = dnrRules.find((r) => r.action.type === 'block' && r.condition.urlFilter === '||ads.example^');
  assert.ok(navigation, 'the filter\'s own navigation block is still a rule of its own');
  assert.ok(tied.has(navigation));
  assert.equal(hostMerge.hosts, 2);
});

// ---------------------------------------------------------------------------
// The two forms, side by side on the same requests
// ---------------------------------------------------------------------------
// Chrome is not here to ask, so a reference matcher (tests/helpers/
// dnr-reference.mjs) is run over what the compiler actually emits for the same
// filters with the merge off and on. The two rules of it that matter here are
// Chromium's:
//   - `||` anchors at a label of the host, and `^` is a separator or the end;
//   - `requestDomains` compares the request's host with a trailing dot taken
//     off (Chromium's own test has `domain.com` matching `http://domain.com.`).

/** What a set of compiled rules does to one script request: 'block' or 'pass'. */
const verdict = (rules, url) => outcome(rules, { url, type: 'script' });

test('merged and unmerged rules give the same verdict on every request, but for a host spelled with its root dot', () => {
  const text = [
    '||ads.example^', '||second.example^',
    '@@||ok.ads.example^',
    '@@||ads.example/allowed/',
  ].join('\n');
  const before = compile(text).dnrRules;
  const after = merged(text).dnrRules;
  assert.ok(after.some((r) => r.condition.requestDomains), 'the merged build is the one under test');

  const same = [
    ['https://ads.example/a.js', 'block'],
    ['http://ads.example', 'block'],
    ['https://ads.example:8443/x?y=1', 'block'],
    ['wss://ads.example/socket', 'block'],
    ['https://cdn.ads.example/a.js', 'block'],
    ['https://ADS.Example/Path', 'block'],
    ['https://second.example/a.js', 'block'],
    ['https://ok.ads.example/a.js', 'pass'],          // excepted host
    ['https://x.ok.ads.example/a.js', 'pass'],        // and below it
    ['https://ads.example/allowed/a.js', 'pass'],     // excepted path
    ['https://ads.example.evil.test/', 'pass'],
    ['https://badads.example/', 'pass'],
    ['https://ads.examples/', 'pass'],
    ['https://ads-example.test/', 'pass'],
    ['https://evil.test/ads.example/', 'pass'],
    ['https://evil.test/?u=https://ads.example/', 'pass'],
    ['https://ads.example@evil.test/', 'pass'],
    ['https://evil.test/#ads.example', 'pass'],
    // The root dot on an excepted host: blocked by neither form.
    ['https://ok.ads.example./a.js', 'pass'],
  ];
  for (const [url, expected] of same) {
    assert.equal(verdict(before, url), expected, `unmerged, ${url}`);
    assert.equal(verdict(after, url), expected, `merged, ${url}`);
  }

  // What the merge changes, all of it. `||ads.example^` does not match
  // `ads.example.`: `^` is not a dot. A requestDomains entry does. It is the
  // same server, so this blocks only what the filter's author meant to block,
  // but it is a request that was let through before.
  const differs = [
    'https://ads.example./a.js',
    'https://cdn.ads.example.:8443/a.js',
    // An exception with a path keeps its urlFilter and does not follow the
    // block to that spelling.
    'https://ads.example./allowed/a.js',
  ];
  for (const url of differs) {
    assert.equal(verdict(before, url), 'pass', `unmerged, ${url}`);
    assert.equal(verdict(after, url), 'block', `merged, ${url}`);
  }
});

// ---------------------------------------------------------------------------
// The vendored lists, compiled both ways
// ---------------------------------------------------------------------------
// These hold for whatever the snapshots contain: nothing below is a count of
// rules. How many rules the lists come to is the build's to report.

const HOSTNAME = /^(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;
const BARE_HOST = /^\|\|([^|/*?^:]+)\^$/;
const MERGED_ACTIONS = new Set(['block', 'allow', 'allowAllRequests']);

/** Every list, settled the way the build settles it before it converts anything. */
function settleVendoredLists() {
  const lists = FILTER_LISTS.map((list) => ({
    id: list.id,
    parsed: parseFilterList(fs.readFileSync(vendoredListPath(list.id), 'utf8')),
  }));
  const badfilterKeys = new Set(lists.flatMap(({ parsed }) => [...parsed.badfilterKeys]));
  for (const entry of lists) {
    // Suppression across lists and the list's own size limit: the build's steps.
    entry.networkRules = shippedNetworkRules(entry.id, entry.parsed, badfilterKeys).networkRules;
  }
  const join = resolveRedirectRuleCandidates(lists);
  const options = (entry, overrides = {}) => ({
    ...conversionOptionsFor(entry.id, {
      // Fresh each time: an exception counts what it matched.
      redirectExceptions: resolveRedirectExceptions(lists.map((e) => ({ ...e.parsed, skippedRecords: [] }))),
      joinedRedirects: join.joined,
    }),
    ...overrides,
  });
  return { lists, options };
}

test('the build converts with the merge on', () => {
  assert.equal(conversionOptionsFor('easylist', {}).mergeHostBlocks, true);
  assert.equal(conversionOptionsFor('malware', {}).coverDocuments, true);
  assert.equal(conversionOptionsFor('easylist', {}).coverDocuments, false);
});

test('the vendored lists: merged and unmerged builds block exactly the same hosts under the same conditions', () => {
  const { lists, options } = settleVendoredLists();

  // A host matches in any case, so `||Ads.example^` and `||ads.example^` are
  // one rule for this comparison, as they are one entry once merged.
  const canonical = (rule) => {
    const { urlFilter } = rule.condition;
    if (typeof urlFilter !== 'string' || !BARE_HOST.test(urlFilter) || rule.condition.isUrlFilterCaseSensitive !== false) {
      return JSON.stringify(strip(rule));
    }
    return JSON.stringify(strip({ ...rule, condition: { ...rule.condition, urlFilter: urlFilter.toLowerCase() } }));
  };
  /** A merged rule written back out as the bare rules it replaced. */
  const expand = (rule) => {
    const { requestDomains, ...rest } = rule.condition;
    return requestDomains.map((host) => ({
      priority: rule.priority,
      condition: { urlFilter: `||${host}^`, isUrlFilterCaseSensitive: false, ...rest },
      action: rule.action,
    }));
  };

  for (const entry of lists) {
    const plain = buildDNRRules(entry.networkRules, options(entry, { mergeHostBlocks: false }));
    const compact = buildDNRRules(entry.networkRules, options(entry));
    assert.ok(compact.dnrRules.length <= plain.dnrRules.length, `${entry.id}: merging added rules`);

    // 1. Written back out, the merged build is the unmerged build: the same
    //    rules, each the same number of times. Nothing added, nothing lost,
    //    no condition moved.
    const count = (rules) => {
      const seen = new Map();
      for (const rule of rules) seen.set(canonical(rule), (seen.get(canonical(rule)) ?? 0) + 1);
      return seen;
    };
    const before = count(plain.dnrRules);
    const after = count(compact.dnrRules.flatMap((rule) => (compact.hostMerge.rules.has(rule) ? expand(rule) : [rule])));
    const missing = [...before.keys()].filter((key) => !after.has(key));
    const extra = [...after.keys()].filter((key) => !before.has(key));
    assert.deepEqual(missing.slice(0, 3), [], `${entry.id}: ${missing.length} rules the merged build lost`);
    assert.deepEqual(extra.slice(0, 3), [], `${entry.id}: ${extra.length} rules the merged build invented`);
    for (const [key, n] of after) {
      assert.ok(n <= (before.get(key) ?? 0), `${entry.id}: the merged build has a rule more often than the unmerged: ${key}`);
    }

    // 2. Every rule that was not merged is the same rule, in the same order.
    const untouchedBefore = plain.dnrRules.map(canonical);
    const untouchedAfter = compact.dnrRules.filter((rule) => !compact.hostMerge.rules.has(rule)).map(canonical);
    let at = 0;
    for (const key of untouchedAfter) {
      at = untouchedBefore.indexOf(key, at);
      assert.notEqual(at, -1, `${entry.id}: an unmerged rule changed or moved: ${key}`);
      at += 1;
    }

    // 3. The rules tied to the one before them are the same rules, and none
    //    of them was merged away from its filter.
    assert.deepEqual([...compact.tied].map(canonical).sort(), [...plain.tied].map(canonical).sort(), `${entry.id}: tied rules`);
    for (const rule of compact.tied) assert.ok(compact.dnrRules.includes(rule), `${entry.id}: a tied rule is missing`);

    // 4. What went into a merged rule is a hostname by the strictest reading,
    //    in one rule only per group; no rule is over its cap; a group is cut
    //    into rules of equal size; and an id says block or exception, as the
    //    service worker's statistics assume.
    const groups = new Map();
    for (const rule of compact.hostMerge.rules) {
      assert.ok(MERGED_ACTIONS.has(rule.action.type), `${entry.id}: merged a ${rule.action.type}`);
      assert.equal(rule.condition.urlFilter, undefined);
      assert.equal(rule.condition.regexFilter, undefined);
      assert.equal(rule.action.type === 'block', rule.id < FIRST_EXCEPTION_ID, `${entry.id}: id ${rule.id} on a ${rule.action.type}`);
      const { requestDomains, ...rest } = rule.condition;
      assert.ok(requestDomains.length >= 1 && requestDomains.length <= MAX_HOSTS_PER_MERGED_RULE);
      const key = JSON.stringify([rule.action.type, rule.priority, rest]);
      if (!groups.has(key)) groups.set(key, { hosts: new Set(), sizes: [] });
      const group = groups.get(key);
      group.sizes.push(requestDomains.length);
      for (const host of requestDomains) {
        assert.match(host, HOSTNAME, `${entry.id}: not a plain hostname`);
        assert.ok(!/(^|\.)xn--/.test(host), `${entry.id}: ${host} has a punycode label`);
        assert.equal(new URL(`http://${host}/`).hostname, host, `${entry.id}: ${host} is not in canonical form`);
        assert.ok(!group.hosts.has(host), `${entry.id}: ${host} is in two rules of one group`);
        group.hosts.add(host);
      }
    }
    for (const [key, { hosts, sizes }] of groups) {
      assert.equal(sizes.length, Math.ceil(hosts.size / MAX_HOSTS_PER_MERGED_RULE), `${entry.id}: more rules than the group needs: ${key}`);
      assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `${entry.id}: uneven rules ${sizes} for ${key}`);
    }

    // 5. Cut into files, a rule tied to the one before it never opens a file.
    const config = LIST_CONFIG[entry.id] || { parts: 1 };
    const { shards } = sliceIntoShards(orderRulesForSharding(compact.dnrRules), config.parts, MAX_PER_FILE, compact.tied);
    for (const shard of shards) {
      if (shard.length > 0) assert.ok(!compact.tied.has(shard[0]), `${entry.id}: a file opens with a tied rule`);
    }
  }
});

test('the vendored lists: no host a merged block names has a bare exception left in the other form', () => {
  // A merged block also matches `host.`; an exception still written as
  // `||host^` does not. Across all the lists — an exception in one list
  // answers a block in another — every bare host exception must have moved
  // with the blocks, unless its host is one the merge never touches.
  const { lists, options } = settleVendoredLists();
  const built = lists.map((entry) => buildDNRRules(entry.networkRules, options(entry)));
  const mergedBlockHosts = new Set();
  for (const { hostMerge } of built) {
    for (const rule of hostMerge.rules) {
      if (rule.action.type === 'block') for (const host of rule.condition.requestDomains) mergedBlockHosts.add(host);
    }
  }
  const underMergedHost = (host) => {
    for (let d = host; ; d = d.slice(d.indexOf('.') + 1)) {
      if (mergedBlockHosts.has(d)) return true;
      if (!d.includes('.')) return false;
    }
  };
  const plainHostname = (host) => HOSTNAME.test(host) && !/(^|\.)xn--/.test(host) && !/^(?:\d+|0x[0-9a-f]*)$/.test(host.slice(host.lastIndexOf('.') + 1));
  for (const [i, { dnrRules }] of built.entries()) {
    for (const rule of dnrRules) {
      if (rule.action.type !== 'allow' && rule.action.type !== 'allowAllRequests') continue;
      const match = BARE_HOST.exec(rule.condition.urlFilter ?? '');
      if (!match || rule.condition.isUrlFilterCaseSensitive !== false) continue;
      if (rule.condition.requestDomains !== undefined || rule.condition.excludedRequestDomains !== undefined) continue;
      const host = match[1].toLowerCase();
      if (!underMergedHost(host)) continue;
      assert.ok(!plainHostname(host), `${lists[i].id}: @@||${host}^ is still a urlFilter over a merged host`);
    }
  }
});
