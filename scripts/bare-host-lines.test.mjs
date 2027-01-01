import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

import {
  parseLine,
  parseFilterList,
  buildDNRRules,
  conversionOptionsFor,
  shippedNetworkRules,
  hostLineOf,
  FILTER_LISTS,
  vendoredListPath,
} from './build-rules.mjs';
import { isPublicSuffix } from '../src/shared/psl.js';
import { outcome } from '../tests/helpers/dnr-reference.mjs';

// ---------------------------------------------------------------------------
// A line that is only a host names that host
// ---------------------------------------------------------------------------
// The malware list writes the hosts and addresses it lists one to a line, with
// nothing else on it: `1.92.101.221`, `bad.example.com`. uBlock Origin, which
// the list is written for, reads such a line as `||host^`. This compiler read
// it as the text to look for anywhere in a URL, so the address above also
// blocked `21.92.101.221` and every URL that happened to contain the digits.

const SECURITY_TYPES = [
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font',
  'object', 'xmlhttprequest', 'ping', 'media', 'websocket', 'other',
];

/** What the compiler ships for `text` as the malware list, or as another list. */
function compile(text, listId = 'malware') {
  const { networkRules } = parseFilterList(text);
  return buildDNRRules(networkRules, conversionOptionsFor(listId));
}
const rulesFor = (text, listId) => compile(text, listId).dnrRules;

/** The rule the same line used to ship as: its text, looked for anywhere in the URL. */
const asSubstring = (text) => [{
  id: 1,
  priority: 1,
  action: { type: 'block' },
  condition: { urlFilter: text, isUrlFilterCaseSensitive: false, resourceTypes: SECURITY_TYPES },
}];

const navigation = (url) => ({ url, type: 'main_frame' });

test('a line that is only an address blocks that address, and no longer every URL its digits appear in', () => {
  const line = '1.92.101.221';
  const listed = [
    'http://1.92.101.221/',
    'http://1.92.101.221/payload.exe',
    'http://1.92.101.221:8080/i',
    'https://1.92.101.221/a?b=1',
  ];
  const others = [
    'http://21.92.101.221/',                               // a different address that contains the text
    'http://211.92.101.221/payload.exe',
    'https://logs.example.com/access/1.92.101.221.txt',    // a path that contains it
    'https://lookup.example.com/?ip=1.92.101.221',         // a query that contains it
  ];

  // What shipped before: the over-block is real, and this is its size.
  for (const url of [...listed, ...others]) {
    assert.equal(outcome(asSubstring(line), navigation(url)), 'block', `as a substring, ${url}`);
  }

  const rules = rulesFor(line);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].condition.urlFilter, '||1.92.101.221^');
  for (const url of listed) {
    assert.equal(outcome(rules, navigation(url)), 'block', url);
    assert.equal(outcome(rules, { url, type: 'script' }), 'block', `${url} as a script`);
  }
  for (const url of others) {
    assert.equal(outcome(rules, navigation(url)), 'pass', url);
    assert.equal(outcome(rules, { url, type: 'script' }), 'pass', `${url} as a script`);
  }
});

test('a line that is only a hostname blocks that host and the hosts below it, and nothing that merely contains the name', () => {
  const line = 'bad.example.com';
  const listed = [
    'https://bad.example.com/',
    'http://bad.example.com:8080/x.js',
    'https://cdn.bad.example.com/x.js',
    'https://BAD.Example.com/Path',
  ];
  const others = [
    'https://notbad.example.com/',                         // another host that ends with the text
    'https://bad.example.com.evil.net/',                   // another host that starts with it
    'https://evil.net/r?to=bad.example.com',               // a query that contains it
    'https://evil.net/mirror/bad.example.com/x.js',        // a path that contains it
  ];
  for (const url of [...listed, ...others]) {
    assert.equal(outcome(asSubstring(line), navigation(url)), 'block', `as a substring, ${url}`);
  }

  // One name alone is one rule; merging is for the next test.
  const rules = rulesFor(line);
  assert.equal(rules.length, 1);
  for (const url of listed) assert.equal(outcome(rules, navigation(url)), 'block', url);
  for (const url of others) assert.equal(outcome(rules, navigation(url)), 'pass', url);
});

test('host lines are bare hosts like any other: names share a requestDomains rule, an address keeps its own', () => {
  const { dnrRules, hostMerge } = compile([
    'one.example.com', 'two.example.net', '||three.example.org^', '198.51.100.7', 'xn--yh4bx88a.com',
  ].join('\n'));
  assert.equal(hostMerge.hosts, 3);
  assert.deepEqual(dnrRules.map((r) => r.condition.requestDomains ?? r.condition.urlFilter), [
    ['one.example.com', 'two.example.net', 'three.example.org'],
    '||198.51.100.7^',
    '||xn--yh4bx88a.com^',
  ]);
  // The security list covers the navigation, merged or not.
  for (const rule of dnrRules) assert.deepEqual(rule.condition.resourceTypes, SECURITY_TYPES);
  assert.equal(outcome(dnrRules, navigation('https://two.example.net/')), 'block');
  assert.equal(outcome(dnrRules, navigation('http://198.51.100.7/x')), 'block');
  assert.equal(outcome(dnrRules, navigation('http://98.51.100.7/x')), 'pass');
});

test('what is only a host: an address written as four numbers, or a name under a suffix the public suffix list has', () => {
  const hosts = {
    '1.92.101.221': '1.92.101.221',
    '0.0.0.0': '0.0.0.0',
    '255.255.255.255': '255.255.255.255',
    '110.36.86.0': '110.36.86.0',                       // a last number of one digit is still an address
    'example.com': 'example.com',
    'a.b.c.example.co.uk': 'a.b.c.example.co.uk',
    'Bad.Example.COM': 'bad.example.com',
    '123.ywxww.net': '123.ywxww.net',
    '132.red-81-42-249.staticip.rima-tde.net': '132.red-81-42-249.staticip.rima-tde.net',
    'a_b.example.com': 'a_b.example.com',               // hosts do carry underscores
    'xn--yh4bx88a.com': 'xn--yh4bx88a.com',
    'xn--80aswg.xn--p1ai': 'xn--80aswg.xn--p1ai',       // and suffixes are not all ASCII words
    'malware.zip': 'malware.zip',                       // .zip and .mov are suffixes, like it or not
    [`${'a'.repeat(63)}.com`]: `${'a'.repeat(63)}.com`,
  };
  for (const [line, host] of Object.entries(hosts)) assert.equal(hostLineOf(line), host, line);

  const notHosts = [
    // File names: the ending is not a suffix anybody can register under.
    'adsbygoogle.js', 'pixel.gif', 'banner.png', 'ads.min.css', 'track.php', 'show_ads.html', 'uploadao.com.dl0-ad-row',
    // Reserved and private endings, and no ending at all.
    'router.lan', 'printer.local', 'host.example', 'localhost', 'com', 'ads',
    // Numbers that are not an address.
    '1.2.3', '1.2.3.4.5', '256.1.1.1', '1.2.3.256', '01.2.3.4', '1.2.3.04', '1.2.3.4.', '123', '1.2.3.4:8080', '0x7f.0.0.1',
    // Not just a name.
    'example.com/', 'example.com/ads', '/example.com', '.example.com', 'example.com.', 'example..com', '*.example.com',
    'example.com^', '||example.com^', '|example.com', 'example.com:8080', 'exa mple.com', 'example.com,evil.com',
    '-ads.example.com', 'ads-.example.com', 'ads.example.-com', '_dmarc.example.com', 'ads.exam~ple.com',
    `${'a'.repeat(64)}.com`, `${Array.from({ length: 64 }, () => 'abc').join('.')}.com`,
    '', '.', '-', '/ads.js', '-ad-banner.', '&ad_type=', '.com/ads/',
  ];
  for (const line of notHosts) assert.equal(hostLineOf(line), null, JSON.stringify(line));
  for (const notText of [null, undefined, 7, {}]) assert.equal(hostLineOf(notText), null);
});

test('a line with anything else on it is read as before (didn\'t re-break)', () => {
  // A real substring filter, and a line that only looks like a host.
  const untouched = [
    '/ads.js', '-ad-banner.', '.com/ads/', 'adsbygoogle.js', 'pixel.gif', '&ad_type=',
    'ads.example.com/banner', 'ads.example.com^', '|https://ads.example.com/', '||ads.example.com^', '||ads.example.com',
    'host.example', 'uploadao.com.dl0-ad-row',
  ];
  for (const line of untouched) {
    const parsed = parseLine(line);
    assert.equal(parsed.type, 'network', line);
    assert.equal(parsed.pattern, line, line);
  }
  assert.deepEqual(
    rulesFor(['/ads.js', '-ad-banner.', 'adsbygoogle.js'].join('\n'), 'easylist').map((r) => r.condition.urlFilter),
    ['/ads.js', '-ad-banner.', 'adsbygoogle.js'],
  );
  assert.equal(outcome(rulesFor('adsbygoogle.js', 'easylist'), 'https://cdn.example.com/js/adsbygoogle.js'), 'block');
  assert.equal(outcome(rulesFor('-ad-banner.', 'easylist'), 'https://cdn.example.com/top-ad-banner.png'), 'block');

  // With an option the line is a filter somebody wrote, not a host somebody
  // listed: EasyPrivacy has two such, and they keep the reading they had.
  for (const line of ['img.promio-connect.com$image', 'ads.example.com$third-party', 'ads.example.com$domain=site.example.org',
    '@@prebid.js$script,domain=site.example.org', 'ads.example.com$important', 'ads.example.com$all']) {
    const parsed = parseLine(line);
    assert.equal(parsed.type, 'network', line);
    assert.ok(!parsed.pattern.startsWith('||'), `${line} was read as ${parsed.pattern}`);
  }
  assert.equal(
    outcome(rulesFor('img.promio-connect.com$image', 'easyprivacy'), { url: 'https://mail.example.org/p?u=img.promio-connect.com/1.gif', type: 'image' }),
    'block',
  );
});

test('an exception that is only a host allows that host, as uBlock Origin reads it', () => {
  const parsed = parseLine('@@bad.example.com');
  assert.equal(parsed.exception, true);
  assert.equal(parsed.pattern, '||bad.example.com^');

  const rules = rulesFor(['||example.com^', '@@ok.example.com'].join('\n'), 'easylist');
  assert.equal(outcome(rules, 'https://ok.example.com/a.js'), 'pass');
  assert.equal(outcome(rules, 'https://example.com/a.js'), 'block');
  // It allowed this before: any URL with the name in it.
  assert.equal(outcome(rules, 'https://example.com/r?to=ok.example.com'), 'block');
});

test('$badfilter and a host line meet whichever way either is written', () => {
  const surviving = (text) => parseFilterList(text).networkRules.map((r) => r.pattern);
  // The line and its own spelling with $badfilter, as before.
  assert.deepEqual(surviving('bad.example.com\nbad.example.com$badfilter\nkept.example.com'), ['||kept.example.com^']);
  // A host line is `||host^`, so that spelling cancels it, and it is cancelled by it.
  assert.deepEqual(surviving('bad.example.com\n||bad.example.com^$badfilter'), []);
  assert.deepEqual(surviving('||bad.example.com^\nbad.example.com$badfilter'), []);
  // With another option it is a substring filter, and cancels only its like.
  assert.deepEqual(surviving('bad.example.com$image\nbad.example.com$image,badfilter'), []);
  assert.deepEqual(surviving('bad.example.com\nbad.example.com$image,badfilter'), ['||bad.example.com^']);
  assert.deepEqual(surviving('adsbygoogle.js\nadsbygoogle.js$badfilter'), []);

  // Across lists: the key another list's $badfilter is matched by.
  const list = parseFilterList('bad.example.com\nkept.example.com');
  const elsewhere = parseFilterList('||bad.example.com^$badfilter');
  const settled = shippedNetworkRules('ubo-quick-fixes', list, elsewhere.badfilterKeys);
  assert.deepEqual(settled.networkRules.map((r) => r.pattern), ['||kept.example.com^']);
});

test('a $badfilter on an address cancels here what it cancels in uBO', () => {
  const shipped = (listText, elsewhereText = '') => {
    const settled = shippedNetworkRules('malware', parseFilterList(listText), parseFilterList(elsewhereText).badfilterKeys);
    return settled.networkRules.map((r) => r.pattern);
  };

  // uBO takes an address alone on a line for a hostname only when its last
  // number has two digits or more. `5.6.7.8` is text to it, and a hostname
  // only when it is written `||5.6.7.8^`: two different filters, so a
  // `$badfilter` on one leaves the other alone.
  //
  // A cancel with nothing in its place lifts the block, here as there:
  assert.deepEqual(shipped('5.6.7.8\n198.51.100.7', '5.6.7.8$badfilter'), ['||198.51.100.7^']);
  assert.deepEqual(shipped('5.6.7.8\n5.6.7.8$badfilter\n198.51.100.7'), ['||198.51.100.7^']);
  // … and it does not reach a filter somebody wrote with the anchor,
  assert.deepEqual(shipped('||5.6.7.8^', '5.6.7.8$badfilter'), ['||5.6.7.8^']);
  // … nor does a cancel of the anchored filter reach the line.
  assert.deepEqual(shipped('5.6.7.8', '||5.6.7.8^$badfilter'), ['||5.6.7.8^']);
  assert.deepEqual(shipped('||5.6.7.8^', '||5.6.7.8^$badfilter'), []);

  // uBO's unbreak list relies on exactly that: it cancels the malware list's
  // line and blocks the address itself with the next one.
  const unbreak = parseFilterList(['2.87.160.7$badfilter', '||2.87.160.7^'].join('\n'));
  assert.deepEqual(unbreak.networkRules.map((r) => r.pattern), ['||2.87.160.7^'], 'the replacement is not cancelled with the line');
  const malware = parseFilterList(['2.87.160.7', '198.51.100.7'].join('\n'));
  const settled = shippedNetworkRules('malware', malware, unbreak.badfilterKeys);
  assert.deepEqual(settled.networkRules.map((r) => r.pattern), ['||198.51.100.7^']);
  assert.deepEqual(settled.crossListSuppressed.map((r) => r.pattern), ['||2.87.160.7^']);
  const both = [
    ...buildDNRRules(settled.networkRules, conversionOptionsFor('malware')).dnrRules,
    ...buildDNRRules(unbreak.networkRules, conversionOptionsFor('ubo-unbreak')).dnrRules,
  ];
  assert.equal(outcome(both, 'https://2.87.160.7/a.js'), 'block', 'the pair leaves the address blocked');

  // An address with a longer last number is a hostname to uBO either way it
  // is written, and so is a name: one filter, cancelled by either spelling.
  assert.deepEqual(shipped('1.92.101.221\nbad.example.com', '1.92.101.221$badfilter\nbad.example.com$badfilter'), []);
  assert.deepEqual(shipped('1.92.101.221\nbad.example.com', '||1.92.101.221^$badfilter\n||bad.example.com^$badfilter'), []);
  assert.deepEqual(shipped('||1.92.101.221^\n||bad.example.com^', '1.92.101.221$badfilter\nbad.example.com$badfilter'), []);

  // Every such `$badfilter` line is a host line, whatever its last number.
  assert.equal(parseFilterList('5.6.7.8$badfilter\n1.92.101.221$badfilter').hostLines, 2);
});

test('a host line that names a whole public suffix is dropped, not shipped as its text', () => {
  // `co.uk` alone on a line used to compile to the substring `co.uk`, on a
  // list that blocks navigations. As `||co.uk^` the public-suffix guard has it.
  const { dnrRules, droppedRecords } = compile('co.uk\ngithub.io\nbad.example.co.uk');
  assert.deepEqual(dnrRules.map((r) => r.condition.urlFilter), ['||bad.example.co.uk^']);
  assert.equal(droppedRecords.filter((d) => /public suffix/.test(d.reason)).length, 2);
});

test('parseFilterList counts the lines it read as hosts', () => {
  const parsed = parseFilterList(['! comment', 'bad.example.com', '198.51.100.7', '||anchored.example.com^', 'adsbygoogle.js',
    'img.example.com$image', '@@ok.example.com', 'gone.example.com$badfilter'].join('\n'));
  assert.equal(parsed.hostLines, 4);
  assert.equal(parseFilterList('||a.example.com^\n/ads.js').hostLines, 0);
});

// ---------------------------------------------------------------------------
// The vendored lists
// ---------------------------------------------------------------------------

test('the vendored lists: every line of the malware list that is only a host compiles to a rule on that host', () => {
  const list = FILTER_LISTS.find((l) => l.id === 'malware');
  const text = fs.readFileSync(vendoredListPath(list.id), 'utf8');
  const hostLines = new Set();
  let lines = 0;
  for (const raw of text.split('\n')) {
    const host = hostLineOf(raw.trim());
    if (host === null) continue;
    lines += 1;
    hostLines.add(host);
  }
  assert.ok(hostLines.size > 1000, `the malware list should have host lines; found ${hostLines.size}`);

  const parsed = parseFilterList(text);
  assert.equal(parsed.hostLines, lines);
  const settled = shippedNetworkRules(list.id, parsed, new Set());
  const { dnrRules } = buildDNRRules(settled.networkRules, conversionOptionsFor(list.id));

  const named = new Set();
  for (const rule of dnrRules) {
    const { urlFilter, requestDomains } = rule.condition;
    if (requestDomains) for (const host of requestDomains) named.add(host);
    if (typeof urlFilter !== 'string') continue;
    // Nothing is left that is a host or an address looked for as text.
    assert.equal(hostLineOf(urlFilter), null, `shipped as a substring: ${urlFilter}`);
    const anchored = /^\|\|([^/^*?]+)\^$/.exec(urlFilter);
    if (anchored) named.add(anchored[1]);
  }
  // A list over its limit may not keep them all; inside it, the only host
  // line without a rule is one the public-suffix guard refused.
  if (settled.truncatedCount === 0) {
    const missing = [...hostLines].filter((host) => !named.has(host) && !isPublicSuffix(host));
    assert.deepEqual(missing, [], 'host lines with no rule on their host');
  }
});
