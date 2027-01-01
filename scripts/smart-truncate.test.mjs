import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseLine,
  parseFilterList,
  smartTruncate,
  blockRuleCovers,
  shippedNetworkRules,
  buildDNRRules,
  conversionOptionsFor,
  LIST_CONFIG,
} from './build-rules.mjs';
import { outcome, ruleMatches } from '../tests/helpers/dnr-reference.mjs';

// ---------------------------------------------------------------------------
// What a list keeps when it is over its limit
// ---------------------------------------------------------------------------
// No vendored snapshot is over its limit, so none of this runs in the shipped
// build. It runs on the next refresh: the upstream malware list has grown to
// some 390,000 filters, almost all of them single files under two code-hosting
// domains, against a limit of 25,000. The lines that name a whole host or
// address are a few thousand, each worth more than any one path, and with
// bare hosts merged into shared rules they are also the cheap ones.

const parse = (lines) => parseFilterList(lines.join('\n')).networkRules;
const patterns = (rules) => rules.map((r) => r.pattern);
const anchored = (host) => `||${host}^`;

/** The lines `smartTruncate` keeps of `lines`, as they were written. */
function keep(lines, limit, listId = 'easylist') {
  const written = new Map(lines.map((line) => [parseLine(line), line]));
  return smartTruncate([...written.keys()], limit, conversionOptionsFor(listId)).map((rule) => written.get(rule));
}

/** Filters that rank below everything else, to put a list over its limit. */
const fillers = (count) => Array.from({ length: count }, (_, i) => `/filler-${i}.gif$image,domain=site.example.org`);

function syntheticMalwareList() {
  const paths = Array.from({ length: 300 }, (_, i) => `||files.example.com/user/repo/${i}.bin^$all`);
  const hostnames = Array.from({ length: 20 }, (_, i) => `host${i}.example.net`);
  const addresses = Array.from({ length: 10 }, (_, i) => `192.0.2.${i}`);
  const written = Array.from({ length: 5 }, (_, i) => `||anchored${i}.example.org^`);
  return { paths, hostnames, addresses, written };
}

test('over its limit, a list keeps its host and address lines and fills the rest with paths', () => {
  const { paths, hostnames, addresses, written } = syntheticMalwareList();
  // Hosts last in the file, as upstream has them sorted after nothing in particular.
  const kept = patterns(smartTruncate(parse([...paths, ...hostnames, ...addresses, ...written]), 100));
  assert.equal(kept.length, 100);
  for (const line of [...hostnames, ...addresses]) assert.ok(kept.includes(anchored(line)), `${line} was dropped`);
  for (const line of written) assert.ok(kept.includes(line), `${line} was dropped`);
  const keptPaths = kept.filter((p) => p.startsWith('||files.example.com/'));
  assert.equal(keptPaths.length, 100 - 35, 'the rest of the limit goes to paths');
  // Under one host, the paths that are kept are the first ones in the list.
  assert.deepEqual(keptPaths.slice(0, 3), paths.slice(0, 3).map((p) => p.replace(/\$.*$/, '')));
});

test('an exception is kept ahead of everything, as before', () => {
  const { paths, hostnames } = syntheticMalwareList();
  const isHostLine = (r) => hostnames.some((host) => r.pattern === anchored(host));
  const kept = smartTruncate(parse([...paths, ...hostnames, '@@||files.example.com/user/repo/7.bin^$all']), 30);
  assert.equal(kept.length, 30);
  assert.equal(kept.filter((r) => r.exception).length, 1);
  assert.equal(kept.filter(isHostLine).length, 20);
  assert.equal(kept.filter((r) => !r.exception && r.pattern.startsWith('||files.example.com/')).length, 9);

  // Ahead of the hosts too: with room for fewer lines than there are hosts,
  // the exception is still one of them.
  const tight = smartTruncate(parse([...paths, ...hostnames, '@@||files.example.com/user/repo/7.bin^$all']), 12);
  assert.equal(tight.filter((r) => r.exception).length, 1);
  assert.equal(tight.filter(isHostLine).length, 11);
});

test('when the host lines alone are over the limit, it is host lines that are kept', () => {
  const { paths, hostnames, addresses } = syntheticMalwareList();
  // Not even a path marked `$important`, which outscores a plain host line,
  // is kept ahead of one: a host comes before any path.
  const important = Array.from({ length: 10 }, (_, i) => `||files.example.com/urgent/${i}.bin^$all,important`);
  const kept = patterns(smartTruncate(parse([...important, ...paths, ...hostnames, ...addresses]), 12));
  assert.equal(kept.length, 12);
  assert.ok(kept.every((p) => !p.includes('/')), `a path was kept over a host: ${kept.find((p) => p.includes('/'))}`);
});

test('what is left after the hosts is shared out among the hosts that have paths, a path each in turn', () => {
  // Upstream sorts the malware list by name, and most of its lines are files
  // under one code-hosting domain. Filled in list order, that domain took
  // every place from its own on, and the hosts sorted after it got none.
  const big = Array.from({ length: 200 }, (_, i) => `||github.example.com/user/repo/${i}.bin^$all`);
  const early = Array.from({ length: 3 }, (_, i) => `||early.example.com/p/${i}.exe^$all`);
  // (A host is one host however it is capitalised.)
  const late = Array.from({ length: 5 }, (_, i) => `||${i % 2 ? 'ZZZ.Example.com' : 'zzz.example.com'}/p/${i}.exe^$all`);
  const port = ['||zzzz.example.org:7768/arm8^$all', '||zzzz.example.org:7768/mipsel^$all'];
  const kept = keep([...early, ...big, ...late, ...port, 'host.example.net'], 31, 'malware');
  assert.equal(kept.length, 31);
  assert.ok(kept.includes('host.example.net'));
  // The hosts with a few paths have all of them in …
  for (const line of [...early, ...late, ...port]) assert.ok(kept.includes(line), `${line} was dropped`);
  // … and the one with many has the rest, its first ones in the list's order.
  assert.deepEqual(kept.filter((line) => line.startsWith('||github.example.com/')), big.slice(0, 20));

  // With room for less than a round, it is still one path a host, not five
  // of the first host's.
  const tight = keep([...late, ...big, ...early, ...port], 4, 'malware');
  assert.deepEqual(tight, [late[0], big[0], early[0], port[0]]);
});

test('a file name is not a host: a line that only looks like one ranks as the substring it is', () => {
  const paths = Array.from({ length: 20 }, (_, i) => `||files.example.com/user/repo/${i}.bin^$all`);
  // Taken for hosts, these two went in ahead of every path.
  const kept = keep([...paths, 'adsbygoogle.js', 'pixel.gif', 'real.example.net'], 10);
  assert.ok(kept.includes('real.example.net'), 'the line that is a host is kept as one');
  assert.ok(!kept.includes('adsbygoogle.js') && !kept.includes('pixel.gif'), `kept as hosts: ${kept.filter((l) => !l.includes('/'))}`);
  assert.equal(kept.filter((l) => l.startsWith('||files.example.com/')).length, 9);
});

test('the build applies a list\'s limit, and another list\'s $badfilter, before it converts anything', () => {
  const listId = 'ubo-quick-fixes';
  const limit = LIST_CONFIG[listId].totalLimit;
  const paths = Array.from({ length: limit + 10 }, (_, i) => `||files.example.com/user/repo/${i}.bin^$all`);
  const parsed = parseFilterList([...paths, 'host.example.net', 'gone.example.net'].join('\n'));
  const elsewhere = parseFilterList('gone.example.net$badfilter');
  const settled = shippedNetworkRules(listId, parsed, elsewhere.badfilterKeys);
  assert.equal(settled.limit, limit);
  assert.equal(settled.beforeLimit, limit + 11, 'one line was cancelled before the limit was applied');
  assert.deepEqual(patterns(settled.crossListSuppressed), ['||gone.example.net^']);
  assert.equal(settled.networkRules.length, limit);
  assert.equal(settled.truncatedCount, 11);
  assert.ok(patterns(settled.networkRules).includes('||host.example.net^'), 'the host line survived the cut');
});

test('a list inside its limit is not touched: not cut, not reordered, not even deduplicated', () => {
  // Truncation's first pass drops filters it takes for repeats. Inside the
  // limit nothing has to go, so nothing is looked at: two exceptions that
  // differ only in their sites both ship, and so does a line written twice
  // (the conversion drops the second copy and says so in the skip log).
  const lines = [
    '@@||assets.example.com^$domain=one.example.org',
    '@@||assets.example.com^$domain=two.example.org',
    '||a.example.com/x',
    '||twice.example.com^',
    'b.example.net',
    '||twice.example.com^',
  ];
  const parsed = parseFilterList(lines.join('\n'));
  const settled = shippedNetworkRules('ubo-quick-fixes', parsed, new Set());
  assert.deepEqual(settled.networkRules, parsed.networkRules);
  assert.equal(settled.networkRules.length, lines.length);
  assert.equal(settled.truncatedCount, 0);
  assert.equal(settled.beforeLimit, lines.length);
});

test('over the limit, two filters are one filter only when everything about them is the same', () => {
  // The first pass used to key a filter by its pattern, whether it was an
  // exception or `$important`, and its types. Everything else a filter can
  // say was ignored, so of each pair below the second was dropped as a repeat
  // of the first, with room to spare.
  const pairs = [
    ['@@||assets.example.com^$domain=one.example.org', '@@||assets.example.com^$domain=two.example.org'],
    ['||party.example.com^$script', '||party.example.com^$script,third-party'],
    ['||types.example.com^$~image', '||types.example.com^$~script'],
    ['||method.example.com/p$method=post', '||method.example.com/p$method=get'],
    ['||to.example.com/p$to=one.example.org', '||to.example.com/p$to=two.example.org'],
    ['||case.example.com/Path', '||case.example.com/Path$match-case'],
    ['||stand.example.com/a.js$script,redirect=noopjs', '||stand.example.com/a.js$script'],
    ['||param.example.com/p$removeparam=a', '||param.example.com/p$removeparam=b'],
    ['||doc.example.com^$all', '||doc.example.com^'],
  ];
  const distinct = pairs.flat();
  const kept = keep([...distinct, '||repeat.example.com/x$image', '||repeat.example.com/x$image', ...fillers(40)], distinct.length + 1 + 5);
  for (const line of distinct) assert.ok(kept.includes(line), `dropped as a repeat: ${line}`);
  assert.equal(kept.filter((line) => line === '||repeat.example.com/x$image').length, 1, 'a real repeat is still one filter');
  assert.equal(kept.length, distinct.length + 1 + 5);
});

test('a line that names a host covers the paths under that host: they do not take up the limit', () => {
  const covered = Array.from({ length: 50 }, (_, i) => `||cdn.example.net/payload/${i}.js^$all`);
  const others = Array.from({ length: 50 }, (_, i) => `||files.example.com/user/repo/${i}.bin^$all`);
  // On the malware list, where a host line blocks the navigation as `$all` does.
  const kept = keep([...covered, 'cdn.example.net', ...others], 30, 'malware');
  assert.ok(kept.includes('cdn.example.net'));
  assert.equal(kept.filter((l) => l.startsWith('||cdn.example.net/')).length, 0);
  assert.equal(kept.filter((l) => l.startsWith('||files.example.com/')).length, 29);

  // The build asks with the list's own options: the same lines, as the
  // malware list over its real limit.
  const limit = LIST_CONFIG.malware.totalLimit;
  const many = Array.from({ length: limit }, (_, i) => `||files.example.com/user/repo/${i}.bin^$all`);
  const settled = shippedNetworkRules('malware', parseFilterList([...covered, 'cdn.example.net', ...many].join('\n')), new Set());
  assert.equal(settled.networkRules.length, limit);
  assert.equal(settled.networkRules.filter((r) => r.pattern.startsWith('||cdn.example.net/')).length, 0);

  // On any other list a filter without types does not reach a navigation, and
  // the `$all` paths under it do: they are not covered, and take their turn
  // with the other host's.
  const elsewhere = keep([...covered, 'cdn.example.net', ...others], 30, 'easylist');
  assert.equal(elsewhere.filter((l) => l.startsWith('||cdn.example.net/')).length, 15);
  assert.equal(elsewhere.filter((l) => l.startsWith('||files.example.com/')).length, 14);
});

test('a path that does something its host filter does not is not covered by it', () => {
  const host = '||ads.example.com^';
  const kept = (path, hostLine = host) => keep([hostLine, path, ...fillers(6)], 4).includes(path);

  // `$important` is another band: where an exception allows the host, the
  // path is still blocked. Dropped as covered, it was not.
  assert.ok(kept('||ads.example.com/must-block.js$important'));
  assert.ok(kept('||ads.example.com/must-block.js$script,important'));
  // A redirect serves a stand-in where the host filter only blocks.
  assert.ok(kept('||ads.example.com/lib.js$script,redirect=noopjs'));
  assert.ok(kept('||ads.example.com/lib.js$script,redirect=noopjs,important'));
  // Removing a parameter is not blocking at all.
  assert.ok(kept('||ads.example.com/click$removeparam=utm_source'));

  // What the host filter does do, it covers (didn't re-break).
  assert.ok(!kept('||ads.example.com/banner.js'));
  assert.ok(!kept('||ads.example.com/banner.js$script'));
  assert.ok(!kept('||ads.example.com/banner.js$script,third-party'));
  assert.ok(!kept('||ads.example.com:8080/banner.js'));
  assert.ok(!kept('||ads.example.com^*/banner.js'));
  // And an `$important` host filter covers the `$important` path too.
  assert.ok(!kept('||ads.example.com/must-block.js$important', '||ads.example.com^$important'));
  assert.ok(!kept('||ads.example.com/banner.js', '||ads.example.com^$important'));

  // A host filter that is not a block covers nothing.
  assert.ok(kept('||ads.example.com/banner.js', '||ads.example.com^$removeparam=utm_source'));
  assert.ok(kept('||ads.example.com/banner.js', '||ads.example.com^$script,redirect=noopjs'));
});

test('a host filter covers a path only where it reaches every request the path does', () => {
  // [host filter(s), path filter, covered, list]
  const cases = [
    [['||h.example.com^$third-party'], '||h.example.com/x.js', false],
    [['||h.example.com^$third-party'], '||h.example.com/x.js$third-party', true],
    [['||h.example.com^$third-party'], '||h.example.com/x.js$~third-party', false],
    [['||h.example.com^$popup'], '||h.example.com/x.js', false],
    [['||h.example.com^$script'], '||h.example.com/x.js', false],
    [['||h.example.com^$script'], '||h.example.com/x.js$script', true],
    [['||h.example.com^$script,image'], '||h.example.com/x.js$image', true],
    [['||h.example.com^$~script'], '||h.example.com/x.js$script', false],
    [['||h.example.com^$~script'], '||h.example.com/x.js$image', true],
    [['||h.example.com^'], '||h.example.com/landing$document', false],
    [['||h.example.com^'], '||h.example.com/landing$document', true, 'malware'],
    [['||h.example.com^'], '||h.example.com/x^$all', false],
    [['||h.example.com^'], '||h.example.com/x^$all', true, 'malware'],
    [['||h.example.com^$all'], '||h.example.com/x', false],              // `$all` names twelve types; no types is fourteen
    [['||h.example.com^$all'], '||h.example.com/x', true, 'malware'],
    [['||h.example.com^$domain=a.example.org'], '||h.example.com/x', false],
    [['||h.example.com^$domain=a.example.org'], '||h.example.com/x$domain=a.example.org', true],
    [['||h.example.com^$domain=a.example.org'], '||h.example.com/x$domain=sub.a.example.org', true],
    [['||h.example.com^$domain=a.example.org'], '||h.example.com/x$domain=b.example.org', false],
    [['||h.example.com^$domain=a.example.org'], '||h.example.com/x$domain=a.example.org|b.example.org', false],
    [['||h.example.com^$domain=~a.example.org'], '||h.example.com/x', false],
    [['||h.example.com^$domain=~a.example.org'], '||h.example.com/x$domain=~a.example.org', true],
    [['||h.example.com^$method=post'], '||h.example.com/x', false],
    [['||h.example.com^$method=post'], '||h.example.com/x$method=post', true],
    // Two host filters do not add up to one that neither of them is.
    [['||h.example.com^$script,domain=a.example.org', '||h.example.com^$image,domain=b.example.org'],
      '||h.example.com/x$script,domain=b.example.org', false],
    [['||h.example.com^$script,domain=a.example.org', '||h.example.com^$image,domain=b.example.org'],
      '||h.example.com/x$image,domain=b.example.org', true],
    [['||h.example.com^$script,domain=a.example.org', '||h.example.com^$image,domain=b.example.org'],
      '||h.example.com/x$script,domain=a.example.org', true],
    // A site is under a listed site only at a dot.
    [['||h.example.com^$domain=a.example.org'], '||h.example.com/x$domain=nota.example.org', false],
    // Sites a filter is kept off: the path must be kept off every one the host filter is.
    [['||h.example.com^$domain=~a.example.org'], '||h.example.com/x$domain=~a.example.org|~b.example.org', true],
    [['||h.example.com^$domain=~a.example.org|~b.example.org'], '||h.example.com/x$domain=~a.example.org', false],
    // Chrome lets the longest entry a site is under decide, not the excluded
    // one: the path below does match a script from sub.a.example.org, and a
    // host filter that is only kept off a.example.org does not.
    [['||h.example.com^$domain=~a.example.org'], '||h.example.com/x$domain=sub.a.example.org|~a.example.org', false],
    [['||h.example.com^$domain=~a.example.org'], '||h.example.com/x$domain=sub.a.example.org', false],
    [['||h.example.com^$domain=~sub.a.example.org'], '||h.example.com/x$domain=a.example.org', false],
    [['||h.example.com^$domain=~sub.a.example.org'], '||h.example.com/x$domain=a.example.org|~sub.a.example.org', false],
    // A path for a site that has nothing to do with the one the host filter is kept off.
    [['||h.example.com^$domain=~a.example.org'], '||h.example.com/x$domain=b.example.org', true],
    [['||h.example.com^$domain=~a.example.org'], '||h.example.com/x$domain=b.example.org|~sub.b.example.org', true],
    // The same lists are the same test, whatever is in them.
    [['||h.example.com^$domain=a.example.org|~sub.a.example.org'], '||h.example.com/x$domain=a.example.org|~sub.a.example.org', true],
    [['||h.example.com^$domain=sub.a.example.org|~a.example.org'], '||h.example.com/x$domain=sub.a.example.org|~a.example.org', true],
    [['||h.example.com^$domain=a.example.org|~sub.a.example.org'], '||h.example.com/x$domain=a.example.org', false],
    [['||h.example.com^$domain=a.example.org|~sub.a.example.org'], '||h.example.com/x$domain=other.a.example.org', true],
    // And on the request side, `$denyallow=` against `$to=`.
    [['||h.example.com^$denyallow=h.example.com'], '||h.example.com/x$to=cdn.h.example.com|~h.example.com', false],
    [['||h.example.com^$denyallow=cdn.h.example.com'], '||h.example.com/x$to=x.cdn.h.example.com', false],
    [['||h.example.com^$denyallow=cdn.h.example.com'], '||h.example.com/x$to=img.h.example.com', true],
    [['||h.example.com^$to=cdn.h.example.com'], '||h.example.com/x', false],
    [['||h.example.com^$denyallow=cdn.h.example.com'], '||h.example.com/x', false],
    [['||h.example.com^$denyallow=cdn.h.example.com'], '||h.example.com/x$denyallow=cdn.h.example.com', true],
    [['||h.example.com^$method=~post'], '||h.example.com/x', false],
    [['||h.example.com^$method=~post'], '||h.example.com/x$method=~post|~get', true],
    // Every rule a filter compiles to has to be covered: this one's block of
    // the navigation is, its redirects are not.
    [['||h.example.com^$all'], '||h.example.com/x.js$all,redirect=noopjs', false],
    // An exception under the host is never "covered" by the block it is there to lift.
    [['||h.example.com^'], '@@||h.example.com/x.js', false],
    [['||h.example.com^', '@@||h.example.com^$script'], '||h.example.com/x.js', true],
    // A host is the same host however a filter capitalises it …
    [['||h.example.com^'], '||H.Example.com/x.js', true],
    [['||H.Example.com^'], '||h.example.com/x.js', true],
    // … unless the filter insists on its capitals. A host is lower case in a
    // URL: this host filter matches nothing at all.
    [['||H.Example.com^$match-case'], '||h.example.com/x.js', false],
    [['||h.example.com^'], '||h.example.com/X.js$match-case', true],
    // `||h.example.com*` is not under the host: it goes on past the name.
    [['||h.example.com^'], '||h.example.com*/x.js', false],
    [['||h.example.com^'], '||h.example.com.evil.example.net/x.js', false],
    // A host filter the conversion refuses ships nothing, so it covers nothing.
    [['||co.uk^'], '||co.uk/ads.js', false],
  ];
  for (const [hosts, path, covered, listId = 'easylist'] of cases) {
    const kept = keep([...hosts, path, ...fillers(6)], hosts.length + 2, listId);
    assert.equal(!kept.includes(path), covered, `${hosts.join(' + ')} over ${path} on ${listId}`);
    for (const host of hosts) assert.ok(kept.includes(host), `${host} was dropped`);
  }
});

// The claim behind all of the above, checked against what the compiler emits:
// leaving a covered path out changes what happens to no request. Every pair
// of a host filter and a path filter below is put through the limit; where
// the path is dropped as covered, both sets of filters are compiled and asked
// about the same requests, alone and under exceptions that allow the host
// (which is what tells a plain block from an `$important` one).
test('dropping a covered path changes the outcome of no request', () => {
  const HOST_OPTIONS = [
    '', 'important', 'third-party', '~third-party', 'script', 'script,image', 'all', 'all,~image', 'document',
    'popup', '~script', '~image,~script', 'xhr', 'subdocument', 'domain=a.example.org', 'domain=a.example.org|b.example.org',
    'domain=~a.example.org', 'script,domain=a.example.org', 'important,script', 'important,third-party', 'match-case',
    'method=post', 'method=~post', 'to=cdn.ads.example.com', 'denyallow=cdn.ads.example.com', 'script,redirect=noopjs',
    'removeparam=utm', 'domain=~sub.a.example.org', 'domain=a.example.org|~sub.a.example.org',
    'domain=sub.a.example.org|~a.example.org', 'denyallow=ads.example.com', 'to=ads.example.com|~cdn.ads.example.com',
  ];
  const PATH_OPTIONS = [
    '', 'important', 'third-party', '~third-party', 'script', 'image', 'all', 'document', '~script', 'xhr',
    'domain=a.example.org', 'domain=b.example.org', 'domain=sub.a.example.org', 'domain=~a.example.org',
    'script,domain=a.example.org', 'important,script', 'script,third-party', 'match-case', 'method=post',
    'method=~post', 'to=cdn.ads.example.com', 'denyallow=cdn.ads.example.com',
    'script,redirect=noopjs', 'script,redirect=noopjs,important', 'all,redirect=noopjs', 'removeparam=utm',
    'domain=sub.a.example.org|~a.example.org', 'domain=a.example.org|~sub.a.example.org', 'domain=~sub.a.example.org',
    'to=cdn.ads.example.com|~ads.example.com', 'to=ads.example.com|~cdn.ads.example.com',
  ];
  const PATHS = ['/Must.js', '^*Must', '*/Must.js', ':8080/Must.js'];
  const CONTEXTS = [[], ['@@||ads.example.com^', '@@||ads.example.com^$document']];

  const urls = [
    'https://ads.example.com/Must.js', 'https://ads.example.com/must.js?x=1', 'https://cdn.ads.example.com/Must.js',
    'https://ads.example.com:8080/Must.js', 'https://ads.example.com/other.js', 'https://ads.example.com.evil.example.net/Must.js',
  ];
  const types = ['main_frame', 'sub_frame', 'script', 'image', 'xmlhttprequest', 'csp_report', 'other'];
  const initiators = ['https://ads.example.com/', 'https://a.example.org/', 'https://sub.a.example.org/', 'https://sub.b.example.org/'];
  const probes = [];
  for (const url of urls) for (const type of types) for (const initiator of initiators) for (const method of ['get', 'post']) {
    probes.push({ url, type, initiator, method });
  }

  const withOptions = (pattern, options) => (options === '' ? pattern : `${pattern}$${options}`);
  const compiled = (lines, listId) => buildDNRRules(
    lines.map(parseLine).filter((parsed) => parsed?.type === 'network'), conversionOptionsFor(listId),
  ).dnrRules;

  let pairs = 0;
  let covered = 0;
  for (const listId of ['easylist', 'malware']) {
    for (const hostOptions of HOST_OPTIONS) {
      const host = withOptions('||ads.example.com^', hostOptions);
      for (const pathOptions of PATH_OPTIONS) {
        for (const tail of PATHS) {
          const path = withOptions(`||ads.example.com${tail}`, pathOptions);
          if (parseLine(host)?.type !== 'network' || parseLine(path)?.type !== 'network') continue;
          pairs += 1;
          if (keep([host, path, ...fillers(2)], 2, listId).includes(path)) continue;
          covered += 1;
          for (const context of CONTEXTS) {
            const without = compiled([host, ...context], listId);
            const withPath = compiled([host, path, ...context], listId);
            for (const probe of probes) {
              const expected = outcome(withPath, probe);
              const actual = outcome(without, probe);
              if (actual !== expected) {
                assert.fail(`${listId}: ${host} was taken to cover ${path}, but without the path `
                  + `${JSON.stringify(probe)} is ${actual} and with it ${expected}`
                  + (context.length > 0 ? ` (under ${context.join(', ')})` : ''));
              }
            }
          }
        }
      }
    }
  }
  // Not vacuous: the pass still finds the paths a host filter does cover.
  assert.ok(pairs > 3000, `pairs tried: ${pairs}`);
  assert.ok(covered > 300, `pairs covered: ${covered} of ${pairs}`);
});

// The same claim one level down, on rules instead of filters, so that it does
// not rest on what the compiler happens to emit today: whenever one block rule
// is said to cover another, it matches every request the other matches.
test('a block rule said to cover another matches every request the other does', () => {
  let seed = 0x5eed;
  const random = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (choices) => choices[Math.floor(random() * choices.length)];
  const PARTS = {
    resourceTypes: [undefined, undefined, ['script'], ['script', 'image'], ['main_frame'], ['main_frame', 'script', 'image']],
    excludedResourceTypes: [undefined, undefined, undefined, ['script'], ['main_frame', 'image']],
    domainType: [undefined, undefined, 'firstParty', 'thirdParty'],
    initiatorDomains: [undefined, undefined, ['a.example.org'], ['a.example.org', 'b.example.org'], ['sub.a.example.org'],
      ['deep.sub.a.example.org'], ['b.example.org']],
    excludedInitiatorDomains: [undefined, undefined, ['a.example.org'], ['sub.a.example.org'], ['a.example.org', 'b.example.org'],
      ['deep.sub.a.example.org'], ['b.example.org']],
    requestDomains: [undefined, undefined, undefined, ['cdn.ads.example.com'], ['ads.example.com'], ['x.cdn.ads.example.com']],
    excludedRequestDomains: [undefined, undefined, undefined, ['cdn.ads.example.com'], ['ads.example.com'], ['x.cdn.ads.example.com']],
    requestMethods: [undefined, undefined, ['post'], ['get', 'post']],
    excludedRequestMethods: [undefined, undefined, ['post']],
    isUrlFilterCaseSensitive: [false, false, false, true],
  };
  const BROAD_FILTERS = ['||ads.example.com^', '||ads.example.com^', '||ads.example.com', '||Ads.Example.com^', '||ads.example.com:8080^'];
  const NARROW_FILTERS = [
    '||ads.example.com/x', '||ads.example.com/X', '||ads.example.com^', '||ads.example.com^*x', '||ads.example.com:8080/x',
    '||ads.example.com*/x', '||ads.example.com.evil.example.net/x', '||ads.example.comx/x', '||ads.example.com',
  ];
  const ruleWith = (urlFilter) => {
    const condition = { urlFilter };
    for (const [key, choices] of Object.entries(PARTS)) {
      const value = pick(choices);
      if (value !== undefined) condition[key] = value;
    }
    // Chrome refuses a rule with both type lists; so does this.
    if (condition.resourceTypes) delete condition.excludedResourceTypes;
    return { id: 1, priority: pick([1, 1, 4]), action: { type: 'block' }, condition };
  };

  const urls = [
    'https://ads.example.com/x', 'https://ads.example.com/X', 'https://cdn.ads.example.com/x', 'https://x.cdn.ads.example.com/x',
    'https://ads.example.com:8080/x', 'https://ads.example.com.evil.example.net/x', 'https://ads.example.comx/x',
    'https://ads.example.com/', 'https://ads.example.com/y/x',
  ];
  // `null`: a request nothing initiated, which has no party to compare.
  const initiators = [
    'https://ads.example.com/', 'https://a.example.org/', 'https://sub.a.example.org/', 'https://deep.sub.a.example.org/',
    'https://other.sub.a.example.org/', 'https://b.example.org/', 'https://c.example.org/', null,
  ];
  const probes = [];
  for (const url of urls) for (const type of ['main_frame', 'sub_frame', 'script', 'image', 'csp_report']) {
    for (const initiator of initiators) {
      for (const method of ['get', 'post', 'put']) probes.push({ url, type, initiator, method });
    }
  }

  let covered = 0;
  for (let i = 0; i < 60000; i++) {
    const broad = ruleWith(pick(BROAD_FILTERS));
    const narrow = ruleWith(pick(NARROW_FILTERS));
    if (!blockRuleCovers(broad, narrow)) continue;
    covered += 1;
    assert.ok(broad.priority >= narrow.priority, 'covered by a rule of a lower priority');
    const hasParty = broad.condition.domainType !== undefined || narrow.condition.domainType !== undefined;
    for (const probe of probes) {
      if (probe.initiator === null && hasParty) continue;
      if (ruleMatches(narrow, probe) && !ruleMatches(broad, probe)) {
        assert.fail(`${JSON.stringify(broad)} was said to cover ${JSON.stringify(narrow)}, which alone matches ${JSON.stringify(probe)}`);
      }
    }
  }
  assert.ok(covered > 150, `pairs covered: ${covered}`);

  // Only a block covers, only a block is covered, and a condition this does
  // not know how to compare is a reason to say no.
  const host = { id: 1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||ads.example.com^' } };
  const path = { id: 2, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||ads.example.com/x' } };
  assert.equal(blockRuleCovers(host, path), true);
  assert.equal(blockRuleCovers({ ...host, action: { type: 'allow' } }, path), false);
  assert.equal(blockRuleCovers(host, { ...path, action: { type: 'redirect', redirect: { extensionPath: '/a.js' } } }), false);
  assert.equal(blockRuleCovers(host, { ...path, action: { type: 'allow' } }), false);
  assert.equal(blockRuleCovers(host, { ...path, priority: 4 }), false);
  assert.equal(blockRuleCovers({ ...host, priority: 4 }, path), true);
  for (const unknown of [{ responseHeaders: [{ header: 'via' }] }, { tabIds: [1] }, { regexFilter: 'x' }, { somethingNew: true }]) {
    assert.equal(blockRuleCovers({ ...host, condition: { ...host.condition, ...unknown } }, path), false, JSON.stringify(unknown));
  }
  assert.equal(blockRuleCovers({ ...host, condition: { regexFilter: '^https://ads\\.example\\.com/' } }, path), false);
  assert.equal(blockRuleCovers(host, { ...path, condition: { regexFilter: '^https://ads\\.example\\.com/x' } }), false);
  assert.equal(blockRuleCovers(host, { ...path, condition: { requestDomains: ['ads.example.com'] } }), false);
});

test('deciding what a host filter covers spends no rule id', () => {
  const firstId = () => buildDNRRules(parse(['||probe.example.com/x']), {}).dnrRules[0].id;
  const before = firstId();
  const kept = keep(['||ads.example.com^', '||ads.example.com/banner.js', '||ads.example.com/must.js$important', ...fillers(6)], 4);
  assert.equal(kept.length, 4);
  assert.equal(firstId(), before + 1);
});

test('a list within its limit is returned as it is (didn\'t re-break)', () => {
  const { paths, hostnames, addresses, written } = syntheticMalwareList();
  const rules = parse([...paths.slice(0, 40), ...hostnames, ...addresses, ...written]);
  const kept = smartTruncate([...rules], 1000);
  assert.deepEqual(patterns(kept), patterns(rules), 'same filters, same order');
});

test('among paths the scoring still decides (didn\'t re-break)', () => {
  // An `$important` filter and a typeless one outrank a narrow one, as before.
  const kept = patterns(smartTruncate(parse([
    '||a.example.com/narrow$image',
    '||b.example.com/narrow$image',
    '||c.example.com/wide',
    '||d.example.com/important$image,important',
  ]), 2));
  assert.deepEqual(kept.sort(), ['||c.example.com/wide', '||d.example.com/important']);
});
