/**
 * scriptlet-tables.js — the table compiler (flag `docStartScriptlets`).
 *
 * Rules in, `{ id, matches, code }` out, and no Chrome API in between. What a
 * compiled table answers for a hostname is compared with the service worker's
 * own answer in sw-scriptlet-table-parity.test.mjs; this file pins the
 * compiler's own decisions: what goes in, under which key, into which shard,
 * and when an id changes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  DEFAULT_SHARD_COUNT,
  EXCLUSION_SCAN_LIMIT,
  INTERIOR_PUBLIC_SUFFIXES,
  MAX_ENTITY_WORK,
  MAX_HOST_LENGTH,
  TABLE_ID_PREFIX,
  compileScriptletTables,
  describeHost,
  isMatchPatternHost,
} from '../../src/background/scriptlet-tables.js';
import { parseLine } from '../../src/shared/filter-parser.js';
import { entityKeys } from '../../src/shared/hostname.js';
import { ancestorDomains, isPublicSuffix } from '../../src/shared/psl.js';
import { TABLE_HANDOFF, encodeScriptletSpecs } from '../../src/shared/scriptlet-channel.js';
import { lookupPayload } from '../../src/scriptlets/table-runtime.js';

const rule = (name, domains, args = [], excludedDomains = []) => ({ type: 'scriptlet', name, domains, args, excludedDomains });
const SHIPPED_RULES = new URL('../../rules/scriptlet-rules.json', import.meta.url);

// Recorded, not computed. What the fixed corpus compiles to: see the test that reads them.
const FIXED_CORPUS_IDS = {
  1: [
    'nullify-scriptlet-table-0-e6e7dacd49ad07a2',
    'nullify-scriptlet-table-1-4c6ec50e229d42bb',
    'nullify-scriptlet-table-2-0417ce4767f79d1e',
    'nullify-scriptlet-table-3-cc61042d4ee192ea',
    'nullify-scriptlet-table-4-fb8df3fbd05873a6',
    'nullify-scriptlet-table-5-9c6f7ca3d7c816c4',
    'nullify-scriptlet-table-6-1d579627f6b1cf48',
    'nullify-scriptlet-table-7-0444294d6acbf158',
    'nullify-scriptlet-table-user-3415099dd262bbe8',
  ],
};

/** The table a shard's data source parks, as the runtime would receive it. */
function tableOf(shard) {
  const self = {};
  new Function('self', shard.code)(self);
  return JSON.parse(self[TABLE_HANDOFF]);
}

/** Every key of every list shard, with the shard it landed in. */
const keysOf = (shards) => new Map(shards.flatMap((shard) => Object.keys(tableOf(shard).h).map((key) => [key, shard])));

const names = (shard, host) => {
  const payload = lookupPayload(tableOf(shard), host);
  return payload === '' ? [] : JSON.parse(payload).map(([name]) => name);
};

test('one list table for a handful of rules: keys, specs, patterns and id', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['example.com', 'shop.example.com'], ['_sp_']),
      rule('noeval', ['example.com']),
      rule('set-constant', ['other.test'], ['ads', 'false']),
    ],
  });

  assert.equal(shards.length, 1);
  const [shard] = shards;
  assert.equal(shard.kind, 'list');
  assert.match(shard.id, new RegExp(`^${TABLE_ID_PREFIX}0-[0-9a-f]{16}$`));
  assert.deepEqual(shard.matches, ['*://*.example.com/*', '*://*.other.test/*'],
    'sorted, and shop.example.com is already covered by its parent\'s pattern');
  assert.deepEqual(tableOf(shard), {
    s: ['["aopr",["_sp_"]]', '["noeval",[]]', '["set-constant",["ads","false"]]'],
    h: { 'example.com': [0, 1], 'other.test': [2], 'shop.example.com': [0] },
  });
  assert.equal(shard.hosts, 3);
  assert.equal(shard.specs, 3);
  assert.equal(stats.pairs, 4);
});

test('compiling is deterministic, and a change touches only the table it lands in', () => {
  const base = [];
  for (let i = 0; i < 400; i++) base.push(rule('aopr', [`site${i}.example`, `www.site${i}.example`], [`key${i}`]));
  const first = compileScriptletTables({ listRules: base, shardCount: 8 });
  const again = compileScriptletTables({ listRules: base, shardCount: 8 });
  assert.deepEqual(again, first);
  assert.equal(first.shards.length, 8);

  // A list refresh adds one rule for one site.
  const refreshed = compileScriptletTables({
    listRules: [...base.slice(0, 200), rule('noeval', ['site7.example']), ...base.slice(200)],
    shardCount: 8,
  });
  const changed = refreshed.shards.filter((shard, index) => shard.id !== first.shards[index].id);
  assert.equal(changed.length, 1, 'every other table keeps its id, so it is not registered again');
  assert.ok(Object.keys(tableOf(changed[0]).h).includes('site7.example'));

  // Same content, different text anywhere in the table: a different id.
  const edited = compileScriptletTables({
    listRules: base.map((r, i) => (i === 0 ? { ...r, args: ['changed'] } : r)),
    shardCount: 8,
  });
  assert.equal(edited.shards.filter((shard, index) => shard.id !== first.shards[index].id).length, 1);
});

test('every host of one registrable domain lands in the same table, at any shard count', () => {
  const hosts = ['example.co.uk', 'www.example.co.uk', 'a.b.shop.example.co.uk', 'user.github.io', 'x.user.github.io',
    'news.example.com', 'example.com', 'deep.er.example.com'];
  for (const shardCount of [2, 7, 16, DEFAULT_SHARD_COUNT, 200]) {
    const keys = keysOf(compileScriptletTables({ listRules: [rule('noeval', hosts)], shardCount }).shards);
    for (const [a, b] of [['example.co.uk', 'www.example.co.uk'], ['example.co.uk', 'a.b.shop.example.co.uk'],
      ['user.github.io', 'x.user.github.io'], ['example.com', 'news.example.com'], ['example.com', 'deep.er.example.com']]) {
      assert.equal(keys.get(a), keys.get(b), `${a} and ${b} at ${shardCount} shards`);
    }
  }
  assert.equal(DEFAULT_SHARD_COUNT, 64);
});

test('a public suffix gets an exact key and an exact pattern; an address an exact pattern', () => {
  const { shards } = compileScriptletTables({
    shardCount: 1,
    listRules: [rule('noeval', ['github.io', 'co.uk', '192.168.1.10', 'localhost'])],
  });
  const [shard] = shards;
  assert.deepEqual(Object.keys(tableOf(shard).h).sort(), ['192.168.1.10', '=co.uk', '=github.io', 'localhost']);
  assert.deepEqual(shard.matches, ['*://*.localhost/*', '*://192.168.1.10/*', '*://co.uk/*', '*://github.io/*']);
  assert.deepEqual(names(shard, 'github.io'), ['noeval']);
  assert.deepEqual(names(shard, 'someone.github.io'), [], 'a suffix\'s rule does not reach the sites below it');
});

test('a suffix that sits below an ordinary host stops that host\'s rules there', () => {
  const { shards } = compileScriptletTables({
    shardCount: 1,
    listRules: [rule('noeval', ['amazonaws.com']), rule('aopr', ['bucket.s3.amazonaws.com'], ['x'])],
  });
  const [shard] = shards;
  assert.deepEqual(tableOf(shard).h['amazonaws.com'], [[0, 's3.amazonaws.com']]);
  assert.deepEqual(names(shard, 'console.amazonaws.com'), ['noeval']);
  assert.deepEqual(names(shard, 's3.amazonaws.com'), []);
  assert.deepEqual(names(shard, 'bucket.s3.amazonaws.com'), ['aopr'], 'its own rule, and not the one from above the suffix');
});

test('the interior suffixes are exactly the ones the vendored public suffix list has', async () => {
  // psl.js does not export its tables, so the compiler carries this short list
  // itself. Recomputed here from the same source psl.js is generated from.
  const { buildTables } = await import('../../scripts/generate-psl.mjs');
  const { suffixes, wildcards } = buildTables();
  const interior = suffixes
    .filter((suffix) => suffix.includes('.') && !isPublicSuffix(suffix.slice(suffix.indexOf('.') + 1)))
    .sort();
  assert.deepEqual([...INTERIOR_PUBLIC_SUFFIXES].sort(), interior,
    'the public suffix list changed: update INTERIOR_PUBLIC_SUFFIXES in src/background/scriptlet-tables.js');
  // The other way a walk could pass a suffix and reach a host again: a
  // wildcard rule whose base is an ordinary host. There is none.
  assert.deepEqual(wildcards.filter((base) => !isPublicSuffix(base)), [],
    'a wildcard rule now has an ordinary host as its base: its children are suffixes the tables do not know about');
});

test('exclusions: one that covers the host removes the pair, one below it travels, any other is dropped', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['example.com'], ['a'], ['music.example.com', 'unrelated.test', 'tv.example.com']),
      rule('aopw', ['shop.example.com', 'example.org'], ['b'], ['example.com']),
      rule('noeval', ['www.example.com'], [], ['www.example.com']),
    ],
  });
  const table = tableOf(shards[0]);
  assert.deepEqual(table.h['example.com'], [[0, 'music.example.com', 'tv.example.com']]);
  assert.deepEqual(table.h['example.org'], [1], 'example.com cannot matter on example.org');
  assert.equal('shop.example.com' in table.h, false, 'excluded by its own parent: the rule never applies there');
  assert.equal('www.example.com' in table.h, false);
  assert.equal(stats.excludedPairs, 2);
});

test('an exclusion covers a host only at a label, and lies below one only at a label', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      // `notexample.com` ends in `example.com` and is not below it.
      rule('aopr', ['notexample.com'], ['a'], ['example.com']),
      rule('aopw', ['example.com'], ['b'], ['notexample.com', 'xexample.com', 'shop.notexample.com']),
    ],
    userRules: [rule('noeval', ['notexample.com', 'example.com'], [], ['example.com', 'anexample.com'])],
  });
  const [list, user] = shards;
  assert.deepEqual(tableOf(list).h, { 'example.com': [1], 'notexample.com': [0] });
  assert.deepEqual(tableOf(user).h, { 'notexample.com': [0] }, 'example.com excludes itself, and nothing else here');
  assert.equal(stats.excludedPairs, 1);
});

test('the exclusions an entry carries are sorted, whatever order they were written in', () => {
  const { shards } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['example.com'], ['a'], ['tv.example.com', 'music.example.com', 'tv.example.com', 'a.example.com']),
      // With the stop at a suffix below the host merged in.
      rule('aopw', ['amazonaws.com'], ['b'], ['zone.amazonaws.com', 'a.amazonaws.com']),
    ],
    userRules: [rule('noeval', ['example.com'], [], ['z.example.com', 'b.example.com', 'm.example.com'])],
  });
  const [list, user] = shards;
  assert.deepEqual(tableOf(list).h['example.com'], [[0, 'a.example.com', 'music.example.com', 'tv.example.com']]);
  assert.deepEqual(tableOf(list).h['amazonaws.com'], [[1, 'a.amazonaws.com', 's3.amazonaws.com', 'zone.amazonaws.com']]);
  assert.deepEqual(tableOf(user).h['example.com'], [[0, 'b.example.com', 'm.example.com', 'z.example.com']]);
});

test('a key that is a public suffix carries no exclusion: nothing below it is reached through it', () => {
  const { shards } = compileScriptletTables({
    shardCount: 1,
    listRules: [rule('noeval', ['github.io', 'co.uk'], [], ['private.github.io', 'bbc.co.uk', 'deep.x.github.io'])],
  });
  assert.deepEqual(tableOf(shards[0]).h, { '=co.uk': [0], '=github.io': [0] });
});

test('a host is described for itself, whichever of its domain\'s hosts the rules name first', () => {
  // What is remembered of `console.amazonaws.com` is not what holds for
  // `amazonaws.com`: only the second has a public suffix below it.
  const inOrder = (first, second) => tableOf(compileScriptletTables({
    shardCount: 1,
    listRules: [rule('aopr', [first], ['a']), rule('noeval', [second])],
  }).shards[0]).h;
  assert.deepEqual(inOrder('console.amazonaws.com', 'amazonaws.com'),
    { 'amazonaws.com': [[1, 's3.amazonaws.com']], 'console.amazonaws.com': [0] });
  assert.deepEqual(inOrder('amazonaws.com', 'console.amazonaws.com'),
    { 'amazonaws.com': [[0, 's3.amazonaws.com']], 'console.amazonaws.com': [1] });
  // And a public suffix is one only for itself.
  assert.deepEqual(inOrder('someone.github.io', 'github.io'), { '=github.io': [1], 'someone.github.io': [0] });
  assert.deepEqual(inOrder('www.example.co.uk', 'example.co.uk'), { 'example.co.uk': [1], 'www.example.co.uk': [0] });
});

test('a hostname longer than DNS allows is no key', () => {
  const label = 'a'.repeat(61);
  const longest = `${label}.${label}.${label}.${label}.ab.de`; // 253 characters
  assert.equal(longest.length, MAX_HOST_LENGTH);
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [rule('noeval', [longest, `x${longest}`, 'example.com'], [], [`y.x${longest}`])],
    userRules: [rule('aopr', [`x${longest}`, longest])],
  });
  assert.deepEqual(Object.keys(tableOf(shards[0]).h).sort(), ['example.com', longest].sort());
  assert.deepEqual(Object.keys(tableOf(shards[1]).h), [longest]);
  assert.equal(stats.unexpressible, 2, 'left to the late path, and counted');
});

test('an entity exclusion is resolved against the host\'s own public suffix', () => {
  const { shards } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['example.co.uk', 'example.com', 'example.de'], ['a'], ['shop.example.*']),
      rule('aopw', ['google.de', 'maps.google.de'], ['b'], ['google.*']),
      rule('noeval', ['github.io', '10.0.0.1'], [], ['github.*', 'x.*']),
    ],
  });
  const table = tableOf(shards[0]);
  assert.deepEqual(table.h['example.co.uk'], [[0, 'shop.example.co.uk']]);
  assert.deepEqual(table.h['example.com'], [[0, 'shop.example.com']]);
  assert.equal('google.de' in table.h, false, '`google.*` is google.de: the rule never applies there');
  assert.equal('maps.google.de' in table.h, false);
  assert.deepEqual(table.s, ['["aopr",["a"]]', '["noeval",[]]'], 'a rule with no pair left brings no spec');
  assert.deepEqual(table.h['=github.io'], [1], 'a public suffix has no entity, so `github.*` cannot name it');
  assert.deepEqual(table.h['10.0.0.1'], [1]);
});

test('what stays on the late path is counted, not silently lost', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    mayRun: (r, origin) => !(r.name === 'trusted-set-constant' && origin === 'user'),
    listRules: [
      rule('aopr', ['google.*', 'www.google.*', 'example.com'], ['a']),
      rule('no-such-scriptlet', ['example.com']),
      rule('noeval', []),
      rule('noeval', ['']),
      rule('aopw', ['noxx.to>>', 'Example.COM', 'exa mple.com', 'ok.example'], ['b']),
      { name: 7, domains: ['example.com'] },
      null,
    ],
    userRules: [
      rule('trusted-set-constant', ['example.com'], ['x', '1']),
      rule('noeval', ['example.com'], [], ['shop.*']),
      rule('aopr', ['search.*'], ['c']),
    ],
  });
  const { steps, ...counted } = stats;
  assert.deepEqual(counted, {
    unknown: 1, untrusted: 1, genericList: 2, entityScopes: 3, unexpressible: 3,
    excludedPairs: 0, exclusionCapped: 0, userEntityExclusion: 1, pairs: 2,
  });
  assert.ok(steps > 0, 'and the steps taken are counted');
  assert.equal(shards.length, 1, 'no user table: nothing of the user\'s could go early');
  assert.deepEqual(Object.keys(tableOf(shards[0]).h).sort(), ['example.com', 'ok.example']);
});

test('the trust gate is the worker\'s, asked per rule and per origin', () => {
  const asked = [];
  const trustedRule = rule('trusted-set-constant', ['example.com'], ['x', '1']);
  const { shards } = compileScriptletTables({
    shardCount: 1,
    listRules: [trustedRule],
    userRules: [trustedRule, rule('noeval', ['example.com'])],
    mayRun: (r, origin) => {
      asked.push([r.name, origin]);
      return origin === 'list' || r.name !== 'trusted-set-constant';
    },
  });
  assert.deepEqual(asked, [['trusted-set-constant', 'list'], ['trusted-set-constant', 'user'], ['noeval', 'user']]);
  const [list, user] = shards;
  assert.deepEqual(names(list, 'example.com'), ['trusted-set-constant']);
  assert.deepEqual(names(user, 'example.com'), ['noeval'], 'a user filter cannot put a trusted scriptlet into a table');
});

test('user rules get a table of their own, matched by plain suffix, and a generic one means every site', () => {
  const { shards } = compileScriptletTables({
    shardCount: 4,
    listRules: [rule('aopr', ['example.com'], ['a'])],
    userRules: [
      rule('noeval', ['github.io', 'example.com'], [], ['private.example.com']),
      rule('aopw', ['shop.example.com'], ['b']),
    ],
  });
  const user = shards.find((shard) => shard.kind === 'user');
  assert.match(user.id, new RegExp(`^${TABLE_ID_PREFIX}user-[0-9a-f]{16}$`));
  assert.deepEqual(user.matches, ['*://*.example.com/*', '*://*.github.io/*']);
  assert.deepEqual(tableOf(user).h, {
    'example.com': [[0, 'private.example.com']], 'github.io': [0], 'shop.example.com': [1],
  });
  assert.deepEqual(names(user, 'someone.github.io'), ['noeval'], 'the worker matches a user rule by plain suffix');

  const generic = compileScriptletTables({
    userRules: [rule('noeval', [], [], ['bank.example', 'not a host']), rule('aopr', ['example.com'], ['a'])],
  }).shards;
  assert.equal(generic.length, 1);
  assert.deepEqual(generic[0].matches, ['*://*/*']);
  assert.deepEqual(tableOf(generic[0]).h, { '*': [[0, 'bank.example', 'not a host']], 'example.com': [1] },
    'every exclusion as written: the page compares strings, as the worker does');
});

test('a domain-less user rule is not run on a host its exclusion names, whatever that host looks like', () => {
  // The worker honors `~my_host.example` and `~[::1]` by comparing strings.
  // A table that kept only exclusions shaped like ordinary hostnames ran the
  // rule on exactly those hosts.
  const [user] = compileScriptletTables({
    userRules: [rule('noeval', [], [], ['my_host.example', '[::1]'])],
  }).shards;
  assert.deepEqual(names(user, 'my_host.example'), []);
  assert.deepEqual(names(user, 'www.my_host.example'), []);
  assert.deepEqual(names(user, '[::1]'), []);
  assert.deepEqual(names(user, 'other.example'), ['noeval'], 'and still everywhere else');
});

test('isMatchPatternHost answers what the URL parser answers, with or without asking it', () => {
  const byParser = (host) => {
    try {
      return new URL(`http://${host}/`).hostname === host;
    } catch {
      return false;
    }
  };
  const hosts = [
    'example.com', 'www.example.co.uk', 'a.b-c.d', 'abc', 'localhost', 'detectors.localhost', '-a.com', 'a-.com', 'a--b.com',
    '1.2.3.4', '10.0.0.7', '192.168.1.300', '1.2.3', 'foo.123', 'x.0123', 'x.08', 'a.0x', 'a.0x7f', '0x7f.1', 'a.0xg', 'a.1e3',
    'a.0b1', 'a.b.999999999999', '4294967296', '4294967295', 'xn--mnchen-3ya.de', 'xn--a.com', 'a.xn--', 'my_host.example',
    'UPPER.example', 'a..b', '.a', 'a.', '', 'exa mple.com', '[::1]', 'a/b', 'a:80',
  ];
  for (const host of hosts) {
    assert.equal(isMatchPatternHost(host), byParser(host), JSON.stringify(host));
  }
  assert.equal(isMatchPatternHost(undefined), false);
  assert.equal(isMatchPatternHost(7), false);
});

test('a rule host that no URL could have never becomes a match pattern', () => {
  // One pattern Chrome cannot parse makes it reject the whole registration,
  // and with it every other table.
  const { shards, stats } = compileScriptletTables({
    shardCount: 2,
    listRules: [rule('aopr', ['192.168.1.300', 'foo.123', 'fine.example', '10.0.0.7'], ['a'])],
    userRules: [rule('noeval', ['0x7f.1', 'mine.example'])],
  });
  assert.deepEqual(shards.flatMap((shard) => shard.matches).sort(),
    ['*://*.fine.example/*', '*://*.mine.example/*', '*://10.0.0.7/*']);
  assert.equal(stats.unexpressible, 3, 'left to the late path, and counted');
});

test('a user-filter change leaves every list table\'s id alone, and the reverse', () => {
  const listRules = [rule('aopr', ['example.com'], ['a']), rule('noeval', ['other.test'])];
  const before = compileScriptletTables({ listRules, userRules: [rule('noeval', ['example.com'])], shardCount: 4 }).shards;
  const after = compileScriptletTables({ listRules, userRules: [rule('aopw', ['example.com'], ['x'])], shardCount: 4 }).shards;
  const ids = (shards, kind) => shards.filter((shard) => shard.kind === kind).map((shard) => shard.id);
  assert.deepEqual(ids(after, 'list'), ids(before, 'list'));
  assert.notDeepEqual(ids(after, 'user'), ids(before, 'user'));
});

test('the payload a table yields is string-identical to the worker\'s for the same rules', () => {
  const rules = [
    rule('set-constant', ['example.com'], ['a"b', 'tr\\ue', '\u00e9\u2028']),
    rule('noeval', ['example.com'], undefined),
    rule('aopr', ['example.com'], ['x', 7, null]),
  ];
  const [shard] = compileScriptletTables({ listRules: rules, shardCount: 1 }).shards;
  assert.equal(lookupPayload(tableOf(shard), 'example.com'), encodeScriptletSpecs(rules));
});

test('the fixture\'s user filters take the early path', () => {
  const lines = fs.readFileSync(new URL('../fixtures/detectors/user-filters.txt', import.meta.url), 'utf8')
    .split('\n').filter((line) => line.includes('##+js('));
  assert.ok(lines.length >= 5, 'precondition: the fixture still carries its scriptlet lines');
  const userRules = lines.map((line) => parseLine(line));

  const { shards, stats } = compileScriptletTables({ userRules });

  assert.equal(shards.length, 1);
  assert.deepEqual(shards[0].matches, ['*://*.detectors.localhost/*']);
  assert.equal(lookupPayload(tableOf(shards[0]), 'detectors.localhost'), encodeScriptletSpecs(userRules),
    'every line, so the head-script race is decided at document_start');
  assert.equal(stats.pairs, lines.length);
});

// ---------------------------------------------------------------------------
// The compiler's own cost: nothing it saves may change what it writes
// ---------------------------------------------------------------------------

/**
 * `describeHost` by the book: the public suffix list asked through the two
 * functions the worker's lookups use, one host at a time and with nothing
 * kept. This is what the compiler did before it looked the barriers up in a
 * map and walked the labels itself; it is slow, and it is the definition.
 */
function describeByTheBook(host) {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return { exact: false, barriers: [], registrable: host, suffix: null };
  if (isPublicSuffix(host)) return { exact: true, barriers: [], registrable: host, suffix: null };
  const barriers = INTERIOR_PUBLIC_SUFFIXES.filter((suffix) => suffix.endsWith(`.${host}`));
  const chain = [...ancestorDomains(host)];
  if (chain.length !== 0 && !chain[chain.length - 1].includes('.')) chain.pop();
  if (chain.length === 0) return { exact: false, barriers, registrable: host, suffix: host };
  const registrable = chain[chain.length - 1];
  return { exact: false, barriers, registrable, suffix: registrable.slice(registrable.indexOf('.') + 1) };
}

/** `host`, each of its parents down to the last label, and a child of each. */
function* around(host) {
  for (let domain = host; ; domain = domain.slice(domain.indexOf('.') + 1)) {
    yield domain;
    yield `www.${domain}`;
    if (!domain.includes('.')) return;
  }
}

const SHAPED_HOSTS = [
  'example.com', 'www.example.com', 'a.b.c.example.com', 'example.co.uk', 'shop.example.co.uk', 'co.uk', 'uk', 'com',
  'github.io', 'someone.github.io', 'x.someone.github.io', 'amazonaws.com', 'console.amazonaws.com', 's3.amazonaws.com',
  'bucket.s3.amazonaws.com', 'a.bucket.s3.amazonaws.com', 'amazonaws.s3.amazonaws.com', 'nordland.no', 'bo.nordland.no',
  'x.bo.nordland.no', 'y.nordland.no', 'more-og-romsdal.no', 'heroy.more-og-romsdal.no', 'x.heroy.more-og-romsdal.no',
  'kawasaki.jp', 'city.kawasaki.jp', 'x.city.kawasaki.jp', 'foo.kawasaki.jp', 'x.foo.kawasaki.jp', 'ck', 'www.ck',
  'foo.ck', 'x.foo.ck', 'localhost', 'detectors.localhost', 'x.detectors.localhost', 'internal', 'a.b.internal',
  '192.168.1.10', '10.0.0.1', '1.2.3', 'blogspot.com', 'x.blogspot.com', 'a.x.blogspot.com', 'com.br', 'site.com.br',
  'xn--mnchen-3ya.de', 'a.xn--mnchen-3ya.de', 'a-b.c-d.example', 'example',
];

test('describeHost answers what the public suffix list answers by the book', () => {
  const hosts = new Set(SHAPED_HOSTS.flatMap((host) => [...around(host)]));
  for (const suffix of INTERIOR_PUBLIC_SUFFIXES) for (const host of around(`below.${suffix}`)) hosts.add(host);
  for (const host of hosts) {
    assert.deepEqual(describeHost(host), describeByTheBook(host), host);
  }
  assert.ok(hosts.size > 150, `${hosts.size} hosts described`);
  assert.deepEqual(describeHost('amazonaws.com').barriers, ['s3.amazonaws.com']);
  assert.deepEqual(describeHost('no').barriers, [], 'a public suffix has no use for them');
  assert.deepEqual(describeHost('nordland.no').barriers,
    ['bo.nordland.no', 'heroy.nordland.no', 'xn--b-5ga.nordland.no', 'xn--hery-ira.nordland.no']);
});

test('describeHost, the shipped index: every host the rules name, its parents and a child of each', {
  skip: fs.existsSync(SHIPPED_RULES) ? false : 'rules/scriptlet-rules.json is a build output: run `npm run build:rules` first',
}, () => {
  const rules = JSON.parse(fs.readFileSync(SHIPPED_RULES, 'utf8'));
  const hosts = new Set();
  for (const r of rules) {
    for (const host of [...(r.domains || []), ...(r.excludedDomains || [])]) {
      if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host)) for (const near of around(host)) hosts.add(near);
    }
  }
  assert.ok(hosts.size > 50_000, `${hosts.size} hosts`);
  let withEntity = 0;
  for (const host of hosts) {
    const info = describeHost(host);
    assert.deepEqual(info, describeByTheBook(host), host);
    // `registrable` and `suffix` are the ones `entityKeys` works from: the
    // last key it gives is the registrable domain with the suffix cut off.
    const keys = entityKeys(host);
    if (keys.length === 0) continue;
    withEntity += 1;
    assert.equal(keys[keys.length - 1], `${info.registrable.slice(0, -info.suffix.length)}*`, host);
  }
  assert.ok(withEntity > 40_000, `${withEntity} of them have a registrable domain`);
});

/**
 * A fixed corpus with every shape a rule takes. Nothing in it is read from
 * rules/, so what it compiles to changes only when the compiler does.
 */
function fixedCorpus() {
  const names = ['aopr', 'aopw', 'noeval', 'set-constant', 'nostif', 'ra'];
  const suffixes = ['com', 'co.uk', 'de', 'com.br', 'github.io', 'example'];
  const listRules = [];
  for (let i = 0; i < 240; i++) {
    const site = `site${i}.${suffixes[i % suffixes.length]}`;
    const domains = [site];
    if (i % 2 === 0) domains.push(`www.${site}`);
    if (i % 5 === 0) domains.push(`shop.${site}`, `a.b.${site}`);
    if (i % 7 === 0) domains.push(`only-entity-${i}.*`);
    const excluded = [];
    if (i % 3 === 0) excluded.push(`private.${site}`);
    if (i % 11 === 0) excluded.push(`shop.site${i}.*`);
    if (i % 13 === 0) excluded.push('unrelated.test');
    listRules.push(rule(names[i % names.length], domains, [`arg${i % 17}`, i % 4 === 0 ? 'x' : ''], excluded));
  }
  listRules.push(
    rule('noeval', ['github.io', 'co.uk', 'kawasaki.jp', 'city.kawasaki.jp']),
    rule('aopr', ['amazonaws.com', 's3.amazonaws.com', 'bucket.s3.amazonaws.com', 'nordland.no'], ['interior']),
    rule('aopw', ['192.168.1.10', 'localhost', 'detectors.localhost', 'internal'], ['b'], ['private.*']),
    rule('nostif', ['only-entity-a.*', 'www.only-entity-b.*'], ['entity only']),
    rule('no-such-scriptlet', ['site1.co.uk']),
    rule('aopr', ['192.168.1.300', 'foo.123', 'Upper.Example', 'xn--mnchen-3ya.de'], ['odd hosts']),
    rule('noeval', []),
    // Entities the rules above name hosts for (site6.com, www.site12.com,
    // site9.com.br through an exclusion below), and one they do not.
    rule('aopr', ['site6.*', 'www.site12.*', 'site9.*', 'never-named.*'], ['entity scopes'], ['shop.site6.*', 'www.site9.*']),
    rule('noeval', ['unrelated.example'], ['naming'], ['cdn.site9.com.br']),
    // More exclusions than a rule's hosts read one by one, of every kind.
    rule('nostif', ['site30.com', 'www.site31.co.uk', 'localhost', 'github.io', 'amazonaws.com'], ['a long list'], [
      ...Array.from({ length: 12 }, (_, i) => `z${11 - i}.site30.com`), 'deep.z3.site30.com', 'site30.com.evil.example',
      'shop.site31.*', 'site31.co.uk.evil.example', 'private.*', 'a.private.*', 'x.github.io', 'console.amazonaws.com',
      'z0.site30.com', 'unrelated.test',
    ]),
    rule('aopw', ['site32.de', 'site33.com.br'], ['covered by a long list'],
      [...Array.from({ length: 17 }, (_, i) => `pad${i}.example`), 'site32.*', 'com.br']),
    rule('set-constant', ['github.io', 'site34.com'], ['a', 'b'], ['zz.site34.com', 'below.github.io', 'aa.site34.com']),
  );
  const userRules = [
    rule('aopr', ['site3.de', 'github.io'], ['mine'], ['private.site3.de']),
    rule('noeval', [], [], ['bank.example', '[::1]']),
    rule('nostif', ['site4.com.br'], ['x'], ['shop.*']),
    rule('aopw', ['only-entity-c.*', 'site3.*'], ['user entity'], ['www.site3.de']),
    rule('ra', ['site5.example', 'amazonaws.com'], ['href'], Array.from({ length: 18 }, (_, i) => `u${17 - i}.site5.example`)),
  ];
  return { listRules, userRules };
}

test('a fixed corpus compiles to the ids on record', () => {
  // An id ends in a hash of the table's match patterns and code, and a table
  // whose id moves is unregistered and registered again in every browser that
  // has the flag on. So a change that is meant to cost less and write the
  // same must leave these alone. They were recorded with the compiler as it
  // stood before the suffix barriers were looked up in a map and a rule's
  // exclusions were indexed (8905b17).
  //
  // If a change is meant to alter what a table holds, record the new ids here
  // in the same commit, and say there what changed.
  const { shards } = compileScriptletTables({ ...fixedCorpus(), shardCount: 8 });
  assert.deepEqual(shards.map((shard) => shard.id), FIXED_CORPUS_IDS[1]);
});

// ---------------------------------------------------------------------------
// A rule's exclusions, read one by one or indexed: the same answers
// ---------------------------------------------------------------------------

test('a long list of exclusions: what covers a host, what lies below it, and what is neither', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['example.com', 'www.example.org', 'shop.sample.co.uk', 'localhost', 'github.io', '10.0.0.1',
        'amazonaws.com', 'deep.a.b.example.net'], ['long'], [
        // Below example.com, one of them twice; and one that only ends like it.
        'tv.example.com', 'a.tv.example.com', 'music.example.com', 'tv.example.com', 'notexample.com',
        // Each covers one host: by name, and as an entity through a parent.
        'www.example.org', 'sample.*',
        // Entities that lie below a host under its own suffix, and below a label that is its own suffix.
        'c.deep.a.b.example.*', 'x.c.deep.a.b.example.*', 'private.*', 'a.private.*',
        // What matters to none of them, and what is no exclusion at all.
        'x.github.io', 'x.10.0.0.1', 'unrelated.test', '', 7, null,
        // An entity with no name: under a label that is its own suffix it
        // reads `.localhost`, as it always has; it covers nothing anywhere.
        '.*',
        ...Array.from({ length: EXCLUSION_SCAN_LIMIT }, (_, i) => `pad${i}.nowhere.invalid`),
      ]),
    ],
  });
  assert.deepEqual(tableOf(shards[0]).h, {
    '10.0.0.1': [[0, 'x.10.0.0.1']],
    '=github.io': [0],
    'amazonaws.com': [[0, 's3.amazonaws.com']],
    'deep.a.b.example.net': [[0, 'c.deep.a.b.example.net', 'x.c.deep.a.b.example.net']],
    'example.com': [[0, 'a.tv.example.com', 'c.deep.a.b.example.com', 'music.example.com', 'tv.example.com',
      'x.c.deep.a.b.example.com']],
    localhost: [[0, '.localhost', 'a.private.localhost', 'c.deep.a.b.example.localhost', 'private.localhost',
      'sample.localhost', 'x.c.deep.a.b.example.localhost']],
  });
  assert.equal(stats.excludedPairs, 2, 'www.example.org by name, shop.sample.co.uk through `sample.*`');
  assert.equal(stats.exclusionCapped, 0);
});

/** Rule sets heavy in exclusions of every kind, from a fixed seed. */
function exclusionShapes(seed) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const pick = (list) => list[Math.floor(next() * list.length)];
  const suffixes = ['com', 'co.uk', 'github.io', 's3.amazonaws.com', 'amazonaws.com', 'localhost', 'internal', 'kawasaki.jp', 'ck'];
  const labels = ['alpha', 'beta', 'www', 'shop', 'a', 'amazonaws', 'github', 'co', 's3', 'localhost'];
  const host = () => {
    if (next() < 0.12) return pick(['localhost', 'internal', 'github.io', 'co.uk', '10.0.0.1', 'amazonaws.com']);
    const parts = [];
    for (let i = 1 + Math.floor(next() * 3); i > 0; i--) parts.push(pick(labels));
    return `${parts.join('.')}.${pick(suffixes)}`;
  };
  const entity = () => (next() < 0.05 ? '.*' : (next() < 0.7 ? `${pick(labels)}.*` : `${pick(labels)}.${pick(labels)}.*`));
  const make = (tag) => {
    const domains = new Set();
    for (let i = 1 + Math.floor(next() * 4); i > 0; i--) domains.add(host());
    const excluded = [];
    for (let i = Math.floor(next() * 5); i > 0; i--) excluded.push(next() < 0.4 ? entity() : (next() < 0.5 ? `x.${host()}` : host()));
    return rule('aopr', [...domains], [tag], excluded);
  };
  return Array.from({ length: 40 }, (_, i) => make(`r${i}`));
}

test('a long list of exclusions is answered as a short one is', () => {
  // The same rules twice: as they are, which is short lists read one by one,
  // and with every list made long by exclusions that can matter to no host
  // here and by its own again. Nothing a table holds may differ.
  const padding = Array.from({ length: EXCLUSION_SCAN_LIMIT + 1 }, (_, i) => `pad${i}.nowhere.invalid`);
  const padded = (rules) => rules.map((r) => (r.domains.length === 0
    ? r // a rule for every site carries its exclusions as written
    : { ...r, excludedDomains: [...r.excludedDomains, ...padding, ...r.excludedDomains] }));
  const tables = (input) => compileScriptletTables({ ...input, shardCount: 4 }).shards.map((shard) => [shard.matches, tableOf(shard)]);
  const corpora = [fixedCorpus()];
  for (let seed = 1; seed <= 40; seed++) corpora.push({ listRules: exclusionShapes(seed), userRules: exclusionShapes(1000 + seed) });
  let entries = 0;
  for (const [index, { listRules, userRules }] of corpora.entries()) {
    // A user rule with an entity exclusion keeps the late path whole, so the
    // user's rules are compared without those.
    const user = userRules.filter((r) => !r.excludedDomains.some((x) => x.endsWith('.*')));
    const short = tables({ listRules, userRules: user });
    assert.deepEqual(tables({ listRules: padded(listRules), userRules: padded(user) }), short, `corpus ${index}`);
    for (const [, table] of short) for (const list of Object.values(table.h)) entries += list.filter(Array.isArray).length;
  }
  assert.ok(entries > 250, `${entries} entries carried exclusions`);
});

// ---------------------------------------------------------------------------
// What a compile costs grows with what it is given, not with its square
// ---------------------------------------------------------------------------

/**
 * One compile, and what it did, counted three ways that no clock is part of:
 *
 *   steps  the compiler's own count of the steps its loops took
 *   scans  the elements Array.prototype's searching methods were handed while
 *          it ran (`includes`, `indexOf`, `some`, `filter` and the like): a
 *          list searched once for every item of another shows here
 *   reads  the elements read from the rules' own `domains` and
 *          `excludedDomains` arrays, however they were read
 */
function counted(input) {
  let reads = 0;
  const watched = (list) => new Proxy(list, {
    get(target, key, receiver) {
      if (typeof key === 'string' && key.charCodeAt(0) >= 48 && key.charCodeAt(0) <= 57) reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  const watch = (rules) => (rules || []).map((r) => ({ ...r, domains: watched(r.domains), excludedDomains: watched(r.excludedDomains) }));
  const searching = ['includes', 'indexOf', 'lastIndexOf', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'filter'];
  const originals = searching.map((name) => Array.prototype[name]);
  let scans = 0;
  let out;
  try {
    searching.forEach((name, at) => {
      Array.prototype[name] = function counting(...args) {
        scans += this.length;
        return originals[at].apply(this, args);
      };
    });
    out = compileScriptletTables({ ...input, listRules: watch(input.listRules), userRules: watch(input.userRules) });
  } finally {
    searching.forEach((name, at) => { Array.prototype[name] = originals[at]; });
  }
  return { steps: out.stats.steps, scans, reads, out };
}

/** `make(n)` compiled at `n` and at twice `n`: nothing counted may more than double, give or take. */
function assertInProportion(label, make, n) {
  const small = counted(make(n));
  const large = counted(make(2 * n));
  for (const what of ['steps', 'scans', 'reads']) {
    assert.ok(large[what] <= 2.2 * small[what] + 256,
      `${label}: ${what} went from ${small[what]} to ${large[what]} when what it was given doubled`);
  }
  return { small, large };
}

test('one rule with many hosts and as many exclusions costs in proportion', () => {
  // `n.t0,n.t1,…,~a.n.t0,~a.n.t1,…##+js(…)`: every host read the whole list,
  // a million comparisons for a thousand of each, and a line in My Filters
  // can say ten times that.
  const hosts = (n) => Array.from({ length: n }, (_, i) => `n.t${i.toString(36)}`);
  const line = (n) => [rule('noeval', hosts(n), [], hosts(n).map((host) => `a.${host}`))];
  const asList = assertInProportion('as a list rule', (n) => ({ listRules: line(n) }), 300);
  const asUser = assertInProportion('as a user rule', (n) => ({ userRules: line(n) }), 300);
  for (const { large } of [asList, asUser]) {
    assert.equal(large.out.stats.pairs, 600);
    assert.ok(large.steps < 600 * 12, `${large.steps} steps for 600 hosts and 600 exclusions`);
  }
  const [user] = asUser.large.out.shards;
  assert.deepEqual(tableOf(user).h['n.t5'], [[0, 'a.n.t5']], 'and each host still carries its own exclusion');

  // The steps are a count, not an estimate: a short list, which each host
  // does read, shows as hosts times exclusions, and a long one as at least
  // one step for every host and every exclusion.
  const short = counted({ listRules: [rule('noeval', hosts(100), [], hosts(10).map((host) => `a.${host}`))] });
  assert.ok(short.steps >= 100 * 10 && short.steps < 100 * 10 + 400, `${short.steps} steps for 100 hosts reading 10 exclusions`);
  // Indexed: each host and each exclusion once, two labels walked for each
  // of either, and the one exclusion each host is answered with.
  assert.ok(asList.small.steps >= 7 * 300, `${asList.small.steps} steps for 300 hosts and 300 indexed exclusions`);
});

test('an exclusion of any length, under hosts of any depth, costs a bounded number of steps', () => {
  // A thousand labels in one exclusion, and hosts as deep as a name can be.
  const deepLabels = (count, tail) => `${Array.from({ length: count }, (_, i) => `l${i % 7}`).join('.')}.${tail}`;
  const make = (n) => ({
    listRules: [rule('noeval', ['example.com', deepLabels(60, 'example.org')], [], [
      ...Array.from({ length: n }, (_, i) => deepLabels(1000, `x${i}.example.com`)),
      ...Array.from({ length: EXCLUSION_SCAN_LIMIT + 1 }, (_, i) => `pad${i}.nowhere.invalid`),
    ])],
  });
  const { large } = assertInProportion('deep exclusions', make, 20);
  assert.equal(tableOf(large.out.shards[0]).h['example.com'][0].length, 41, 'all forty lie below example.com');
  assert.ok(large.steps < 40 * (MAX_HOST_LENGTH + 2) + 2_000, `${large.steps} steps`);
});

test('entity exclusions do not multiply without end: past the bound a pair keeps the late path', () => {
  // 400 keys and 300 entity exclusions that each lie below every one of
  // them: 120,000 exclusions to write for one line of list. The first 333
  // keys take 99,900 of the bound; the next one does not fit, and from
  // there on nothing that asks for any of it is entered, however little.
  const keys = Array.from({ length: 400 }, (_, i) => `zqkey.t${i.toString(36)}`);
  const excluded = Array.from({ length: 300 }, (_, i) => `a${i}.zqkey.*`);
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', keys, ['k'], excluded),
      rule('noeval', ['after.example'], [], ['x.after.example']),
      rule('aopw', ['later.example', 'other.example'], ['needs the bound too'],
        [...Array.from({ length: EXCLUSION_SCAN_LIMIT }, (_, i) => `pad${i}.nowhere.invalid`), 'a.later.*']),
    ],
  });
  assert.equal(MAX_ENTITY_WORK, 100_000);
  assert.equal(stats.exclusionCapped, 67 + 1, 'the keys past the bound, and the one pair of a later rule that asks for one more');
  assert.equal(stats.pairs, 333 + 1 + 1);
  const table = tableOf(shards[0]);
  assert.equal(Object.keys(table.h).filter((key) => key.startsWith('zqkey.t')).length, 333);
  assert.equal(table.h[keys[0]][0].length, 301, 'a pair that was entered carries every exclusion');
  assert.equal(table.h[keys[0]][0][1], `a0.${keys[0]}`);
  assert.equal(keys[333] in table.h, false, 'and the first one past the bound is not there at all');
  // What needs nothing of the bound goes in as ever, after it is spent.
  assert.deepEqual(table.h['after.example'], [[1, 'x.after.example']]);
  assert.deepEqual(table.h['other.example'], [2]);
  assert.equal('later.example' in table.h, false, 'left to the reply, which brings it as before');

  // A rule with a short list is bounded by its own keys, sixteen exclusions
  // at most for each, and draws nothing: 7,000 keys with sixteen entity
  // exclusions below every one are all entered.
  const many = Array.from({ length: 7000 }, (_, i) => `zqkey.u${i.toString(36)}`);
  const few = Array.from({ length: EXCLUSION_SCAN_LIMIT }, (_, i) => `a${i}.zqkey.*`);
  const short = compileScriptletTables({ shardCount: 1, listRules: [rule('aopr', many, ['k'], few)] });
  assert.equal(short.stats.exclusionCapped, 0);
  assert.equal(short.stats.pairs, 7000);
  assert.equal(tableOf(short.shards[0]).h[many[6999]][0].length, 1 + EXCLUSION_SCAN_LIMIT);

  // And what takes the bound exactly is entered: 250 keys, 400 exclusions.
  const exact = compileScriptletTables({
    shardCount: 1,
    listRules: [rule('aopr', keys.slice(0, 250), ['k'], Array.from({ length: 400 }, (_, i) => `a${i}.zqkey.*`))],
  });
  assert.equal(exact.stats.pairs, 250);
  assert.equal(exact.stats.exclusionCapped, 0);
});
