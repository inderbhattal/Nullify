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
  TABLE_COMPILER,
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
  // Entity scopes entered under the hosts the rules name.
  2: [
    'nullify-scriptlet-table-0-012028efa053c86a',
    'nullify-scriptlet-table-1-4c6ec50e229d42bb',
    'nullify-scriptlet-table-2-82a9981837557569',
    'nullify-scriptlet-table-3-f85e1da060e31429',
    'nullify-scriptlet-table-4-fb8df3fbd05873a6',
    'nullify-scriptlet-table-5-9c6f7ca3d7c816c4',
    'nullify-scriptlet-table-6-1d579627f6b1cf48',
    'nullify-scriptlet-table-7-0444294d6acbf158',
    'nullify-scriptlet-table-user-3958aed08b2e66e1',
  ],
  // And under the hosts known from the lists' cosmetic rules.
  3: [
    'nullify-scriptlet-table-0-d170ceb27ffb03f9',
    'nullify-scriptlet-table-1-4c6ec50e229d42bb',
    'nullify-scriptlet-table-2-82a9981837557569',
    'nullify-scriptlet-table-3-f85e1da060e31429',
    'nullify-scriptlet-table-4-fb8df3fbd05873a6',
    'nullify-scriptlet-table-5-9c6f7ca3d7c816c4',
    'nullify-scriptlet-table-6-1d579627f6b1cf48',
    'nullify-scriptlet-table-7-0444294d6acbf158',
    'nullify-scriptlet-table-user-3958aed08b2e66e1',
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
    unknown: 1, untrusted: 1, genericList: 2, entityScopes: 3, entityPairs: 0, entityCapped: 0,
    unexpressible: 3, excludedPairs: 0, exclusionCapped: 0, userCapped: 0, userEntityExclusion: 1, pairs: 2,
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
// Entity scopes: entered under the hosts the rules themselves name
// ---------------------------------------------------------------------------

test('an entity scope is entered under each host the rules name for it, and under no other', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['fmovies.*'], ['entity']),
      // A scope names its host and each parent up to the registrable domain.
      rule('noeval', ['www.fmovies.to', 'fmovies.co.uk']),
      // So does an exclusion, on any rule.
      rule('aopw', ['other.test'], ['x'], ['shop.fmovies.ps']),
      // And a rule that will never run still says its host exists.
      rule('no-such-scriptlet', ['fmovies.se']),
    ],
  });
  const [shard] = shards;
  assert.deepEqual(Object.keys(tableOf(shard).h).sort(),
    ['fmovies.co.uk', 'fmovies.ps', 'fmovies.se', 'fmovies.to', 'other.test', 'www.fmovies.to']);
  assert.deepEqual(names(shard, 'fmovies.to'), ['aopr']);
  assert.deepEqual(names(shard, 'www.fmovies.to'), ['aopr', 'noeval']);
  assert.deepEqual(names(shard, 'cdn.fmovies.co.uk'), ['aopr', 'noeval']);
  assert.deepEqual(names(shard, 'fmovies.ps'), ['aopr']);
  assert.deepEqual(names(shard, 'shop.fmovies.ps'), ['aopr'], 'the exclusion was another rule\'s');
  assert.deepEqual(names(shard, 'fmovies.se'), ['aopr']);
  assert.deepEqual(names(shard, 'fmovies.net'), [], 'nothing names it: the late path delivers there');
  assert.deepEqual(shard.matches, ['*://*.fmovies.co.uk/*', '*://*.fmovies.ps/*', '*://*.fmovies.se/*',
    '*://*.fmovies.to/*', '*://*.other.test/*']);
  assert.equal(stats.entityScopes, 0);
  assert.equal(stats.entityPairs, 4);
  assert.equal(stats.pairs, 7, 'three literal pairs and the four above');
});

test('an entity nothing names a host for stays on the late path, and is counted', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [rule('aopr', ['watchseries.*', 'fmovies.*'], ['a']), rule('noeval', ['fmovies.to'])],
  });
  assert.deepEqual(tableOf(shards[0]).h, { 'fmovies.to': [0, 1] });
  assert.equal(stats.entityScopes, 1);
  assert.equal(stats.entityPairs, 1);
});

test('the exclusions of an entity rule are resolved for each host it is entered under', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['name.*'], ['a'], ['sub.name.*', 'name.de', 'unrelated.test', 'deep.name.to']),
      rule('noeval', ['name.to', 'name.de', 'name.co.uk']),
    ],
  });
  const table = tableOf(shards[0]);
  assert.deepEqual(table.h['name.to'], [[0, 'deep.name.to', 'sub.name.to'], 1]);
  assert.deepEqual(table.h['name.co.uk'], [[0, 'sub.name.co.uk'], 1], 'the entity exclusion, under this host\'s suffix');
  assert.deepEqual(table.h['name.de'], [1], 'excluded by name: the entity rule never applies there');
  assert.equal(stats.excludedPairs, 1);
  assert.equal(stats.entityPairs, 2);
});

test('an entity that is also excluded is entered nowhere', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [rule('aopr', ['name.*', 'example.com'], ['a'], ['name.*']), rule('noeval', ['name.to', 'www.name.org'])],
  });
  const table = tableOf(shards[0]);
  assert.deepEqual(table.s, ['["aopr",["a"]]', '["noeval",[]]']);
  assert.deepEqual(table.h, { 'example.com': [0], 'name.to': [1], 'www.name.org': [1] });
  assert.equal(stats.excludedPairs, 2);
  assert.equal(stats.entityPairs, 0);
});

test('a public suffix names no entity, and a host below one names its own', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['blogspot.*', 'github.*', 'co.*'], ['a suffix is no entity']),
      rule('aopw', ['x.*'], ['the label below it is']),
      rule('noeval', ['blogspot.com', 'a.x.blogspot.com', 'github.io', 'co.uk', '192.168.1.10', 'localhost']),
    ],
  });
  const [shard] = shards;
  assert.equal(stats.entityScopes, 3, '`entityKeys` gives a public suffix no key, and the hosts below it other ones');
  assert.deepEqual(tableOf(shard).s, ['["aopw",["the label below it is"]]', '["noeval",[]]']);
  assert.deepEqual(tableOf(shard).h['x.blogspot.com'], [0]);
  assert.deepEqual(names(shard, 'x.blogspot.com'), ['aopw']);
  assert.deepEqual(names(shard, 'a.x.blogspot.com'), ['aopw', 'noeval']);
  assert.deepEqual(names(shard, 'blogspot.com'), ['noeval']);
  assert.deepEqual(names(shard, 'y.blogspot.com'), []);
});

test('an entity of two labels is entered under its own hosts, and the one above it under its own', () => {
  const { shards } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['www.google.*'], ['two labels']),
      rule('aopw', ['google.*'], ['one']),
      rule('noeval', ['maps.www.google.co.uk', 'www.google.com']),
    ],
  });
  const [shard] = shards;
  assert.deepEqual(Object.keys(tableOf(shard).h).sort(),
    ['google.co.uk', 'google.com', 'maps.www.google.co.uk', 'www.google.co.uk', 'www.google.com']);
  assert.deepEqual(names(shard, 'google.com'), ['aopw']);
  assert.deepEqual(names(shard, 'www.google.com'), ['aopr', 'aopw', 'noeval']);
  assert.deepEqual(names(shard, 'news.google.co.uk'), ['aopw']);
  assert.deepEqual(names(shard, 'www.google.co.uk'), ['aopr', 'aopw']);
  assert.deepEqual(names(shard, 'maps.www.google.co.uk'), ['aopr', 'aopw', 'noeval']);
  assert.deepEqual(names(shard, 'www.google.de'), [], 'not named');
});

test('an entity rule stops at a suffix below its host, and holds again on a host below that suffix', () => {
  const { shards } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      rule('aopr', ['amazonaws.*'], ['above']),
      rule('aopw', ['bucket.*'], ['below']),
      rule('noeval', ['console.amazonaws.com', 'a.bucket.s3.amazonaws.com', 'amazonaws.s3.amazonaws.com']),
    ],
  });
  const [shard] = shards;
  const table = tableOf(shard);
  assert.deepEqual(table.h['amazonaws.com'], [[0, 's3.amazonaws.com']]);
  assert.deepEqual(table.h['amazonaws.s3.amazonaws.com'], [0, 2], '`amazonaws.*` again, under another suffix');
  assert.deepEqual(table.h['bucket.s3.amazonaws.com'], [1]);
  assert.deepEqual(names(shard, 'console.amazonaws.com'), ['aopr', 'noeval']);
  assert.deepEqual(names(shard, 's3.amazonaws.com'), []);
  assert.deepEqual(names(shard, 'other.s3.amazonaws.com'), [], '`entityKeys` gives it `other.*` only');
  assert.deepEqual(names(shard, 'a.bucket.s3.amazonaws.com'), ['aopw', 'noeval']);
  assert.deepEqual(names(shard, 'x.amazonaws.s3.amazonaws.com'), ['aopr', 'noeval']);
});

test('a rule that names a host both ways is entered there once, in either order', () => {
  const both = (domains) => compileScriptletTables({
    shardCount: 1,
    listRules: [rule('aopr', domains, ['both'], ['x.fmovies.to'])],
  });
  const { shards, stats } = both(['fmovies.*', 'fmovies.to', 'www.fmovies.ps']);
  assert.deepEqual(tableOf(shards[0]).h, {
    'fmovies.ps': [0], 'fmovies.to': [[0, 'x.fmovies.to']], 'www.fmovies.ps': [0],
  });
  assert.equal(stats.pairs, 3);
  assert.equal(stats.entityPairs, 1, 'fmovies.ps; fmovies.to was the rule\'s own');
  assert.deepEqual(tableOf(both(['www.fmovies.ps', 'fmovies.to', 'fmovies.*']).shards[0]), tableOf(shards[0]));
});

test('the order hosts are named in moves no id', () => {
  const compile = (naming) => compileScriptletTables({
    shardCount: 4,
    listRules: [
      rule('aopr', ['fmovies.*', 'dood.*'], ['a']),
      rule('noeval', naming),
      rule('aopw', ['other.test'], ['b'], [...naming].reverse()),
    ],
  }).shards.map((shard) => shard.id);
  const hosts = ['fmovies.to', 'dood.la', 'fmovies.ps', 'www.dood.pm', 'fmovies.co.uk', 'b.example.org', 'dood.ws'];
  const first = compile(hosts);
  assert.deepEqual(compile([...hosts].reverse()), first);
  assert.deepEqual(compile([...hosts].sort()), first);
});

test('an entity with hundreds of hosts: one spec, one entry a host, every one in its own domain\'s table', () => {
  const hosts = Array.from({ length: 300 }, (_, i) => `many.tld${i}`);
  const { shards, stats } = compileScriptletTables({
    shardCount: 16,
    listRules: [rule('aopr', ['many.*'], ['m'], ['shop.many.*']), rule('noeval', hosts.map((host) => `www.${host}`))],
  });
  assert.equal(stats.entityPairs, 300);
  const keys = keysOf(shards);
  for (const host of hosts) {
    assert.equal(keys.get(host), keys.get(`www.${host}`), `${host} and its www are in one table`);
    assert.deepEqual(names(keys.get(host), host), ['aopr']);
    assert.deepEqual(names(keys.get(host), `shop.${host}`), []);
    assert.deepEqual(names(keys.get(host), `www.${host}`), ['aopr', 'noeval']);
  }
  for (const shard of shards) assert.equal(tableOf(shard).s.filter((spec) => spec.startsWith('["aopr"')).length, 1);
});

test('entity scopes do not multiply without end: past the bound the rules left over keep the late path', () => {
  // 500 rules for one entity and 250 hosts named for it: 125,000 pairs asked
  // for by 501 rules. Lists do not look like this; a compile that did what
  // this asks would build millions of entries on the worker's only thread.
  const hosts = Array.from({ length: 250 }, (_, i) => `many.tld${i}`);
  const entityRules = (tag) => Array.from({ length: 500 }, (_, i) => rule('aopr', ['many.*'], [`${tag}${i}`]));
  const listRules = [rule('noeval', hosts), ...entityRules('k')];
  assert.equal(MAX_ENTITY_WORK, 100_000);

  const { shards, stats } = compileScriptletTables({ listRules, shardCount: 4 });
  assert.equal(stats.entityPairs, MAX_ENTITY_WORK);
  assert.equal(stats.entityCapped, 100, 'four hundred rules went in whole; the hundred after them not at all');
  const specsOn = (all, host) => {
    const shard = all.find((candidate) => candidate.matches.includes(`*://*.${host}/*`));
    return JSON.parse(lookupPayload(tableOf(shard), host)).map(([name, args]) => `${name}:${args[0] ?? ''}`);
  };
  for (const host of ['many.tld0', 'many.tld249']) {
    const specs = specsOn(shards, host);
    assert.equal(specs.length, 401);
    assert.ok(specs.includes('noeval:') && specs.includes('aopr:k0') && specs.includes('aopr:k399'));
    assert.ok(!specs.includes('aopr:k400'), 'left to the reply, which brings it as before');
  }

  // Which hosts are reached before the bound does not depend on the order
  // they were named in: the hosts of an entity are taken in sorted order.
  // A hundred of the bound go to another entity first, so the four hundredth
  // rule is cut short after 150 hosts: the first 150 as they sort.
  const few = Array.from({ length: 100 }, (_, i) => `few.tld${i}`);
  const cut = [rule('noeval', [...hosts].reverse()), rule('noeval', few), rule('nostif', ['few.*'], ['first']),
    ...entityRules('k').slice(0, 400), rule('aopw', ['many.*'], ['after'])];
  const reversed = compileScriptletTables({ listRules: cut, shardCount: 4 });
  assert.equal(reversed.stats.entityPairs, MAX_ENTITY_WORK);
  assert.equal(reversed.stats.entityCapped, 2, 'the rule the bound was met in, and the one after it');
  const sorted = [...hosts].sort();
  assert.ok(specsOn(reversed.shards, sorted[149]).includes('aopr:k399'));
  assert.ok(!specsOn(reversed.shards, sorted[150]).includes('aopr:k399'), 'from the 151st host on, as they sort, it is left out');
  assert.ok(specsOn(reversed.shards, sorted[249]).includes('aopr:k398'));

  // The user's table counts for itself, and its count carries from one rule
  // to the next as the lists' does.
  const userRules = [rule('nostif', hosts.map((host) => `www.${host}`), ['u']), ...entityRules('u')];
  const both = compileScriptletTables({ listRules, userRules, shardCount: 4 });
  assert.equal(both.stats.entityPairs, 2 * MAX_ENTITY_WORK, 'each to its own bound');
  assert.equal(both.stats.entityCapped, 200);
  assert.equal(both.stats.userCapped, 100, 'and the compile says how much of that is the user\'s table\'s');
  assert.equal(stats.userCapped, 0);
  const user = both.shards.find((shard) => shard.kind === 'user');
  const userSpecs = JSON.parse(lookupPayload(tableOf(user), 'www.many.tld7')).map(([name, args]) => `${name}:${args[0] ?? ''}`);
  assert.equal(userSpecs.length, 401);
  assert.ok(userSpecs.includes('aopr:u399') && !userSpecs.includes('aopr:u400'));
  assert.deepEqual(both.shards.filter((shard) => shard.kind === 'list').map((shard) => shard.id), shards.map((shard) => shard.id));
});

test('a host a rule is tried under counts against the bound whether or not the rule is entered there', () => {
  // One line that names 300 hosts and the entity they stand for: nothing is
  // entered through the entity, and 300 of the bound is spent finding that out.
  const hosts = Array.from({ length: 300 }, (_, i) => `own.t${i.toString(36)}`);
  const spend = Array.from({ length: 333 }, (_, i) => rule('aopr', ['own.*', ...hosts], [`k${i}`]));
  const { stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [...spend, rule('aopw', ['own.*'], ['entered']), rule('nostif', ['own.*'], ['cut short'])],
  });
  assert.equal(stats.entityPairs, 100, 'what the 333 rules left of the bound');
  assert.equal(stats.entityCapped, 2, 'the rule that ran into it, and the one after');
});

test('a scope that is an entity of no name, and a host of one label, name nothing', () => {
  const { shards, stats } = compileScriptletTables({
    shardCount: 1,
    listRules: [
      // `.*` reads as the entity of the empty name. No host stands for it,
      // and certainly not the public suffix of one the rules do name.
      rule('aopr', ['.*'], ['no name']),
      // `localhost` is its own suffix: it stands for no entity, whatever an
      // entity is called and whichever label its name ends in.
      rule('aopw', ['localhos.*', 'localhost.*', 'x.localhost.*', 'intern.*'], ['near a single label']),
      rule('noeval', ['fmovies.to', 'www.example.co.uk', 'localhost', 'internal', 'a.x.localhost.internal']),
    ],
    userRules: [rule('nostif', ['.*', 'localhos.*'], ['u']), rule('noeval', ['localhost', 'fmovies.to'])],
  });
  const [list, user] = shards.map(tableOf);
  assert.deepEqual(Object.keys(list.h).sort(), ['a.x.localhost.internal', 'fmovies.to', 'internal', 'localhost',
    'localhost.internal', 'www.example.co.uk', 'x.localhost.internal']);
  // A host of two labels is another matter: under the label `internal`,
  // `localhost.internal` stands for `localhost.*`.
  assert.deepEqual(list.h['localhost.internal'], [0]);
  assert.deepEqual(list.h['x.localhost.internal'], [0]);
  assert.deepEqual(list.h.localhost, [1], 'and the single label gets its own rule and no other');
  assert.deepEqual(list.h.internal, [1]);
  assert.deepEqual(list.s, ['["aopw",["near a single label"]]', '["noeval",[]]']);
  assert.deepEqual(user.h, { 'fmovies.to': [0], localhost: [0] });
  assert.equal(stats.entityPairs, 2);
  assert.equal(stats.entityScopes, 1 + 2 + 2, '`.*`; `localhos.*` and `intern.*`; and the user\'s two');
});

test('names do not cross: the user\'s hosts move no list table, and the lists\' hosts do not enter the user\'s', () => {
  const listRules = [rule('aopr', ['fmovies.*', 'mine.*'], ['list']), rule('noeval', ['mine.to', 'other.test'])];
  const userRules = [rule('aopw', ['fmovies.*', 'mine.*'], ['user']), rule('nostif', ['www.fmovies.to'], ['u'])];
  const alone = compileScriptletTables({ listRules, shardCount: 4 });
  const together = compileScriptletTables({ listRules, userRules, shardCount: 4 });
  const ids = (shards, kind) => shards.filter((shard) => shard.kind === kind).map((shard) => shard.id);
  assert.deepEqual(ids(together.shards, 'list'), ids(alone.shards, 'list'));
  const list = keysOf(alone.shards);
  assert.equal(list.has('fmovies.to'), false, 'only the user names it');
  assert.deepEqual(names(list.get('mine.to'), 'mine.to'), ['aopr', 'noeval']);

  const user = together.shards.find((shard) => shard.kind === 'user');
  assert.deepEqual(tableOf(user).h, { 'fmovies.to': [0], 'www.fmovies.to': [1] }, 'and mine.to is the lists\' to name');
  assert.deepEqual(user.matches, ['*://*.fmovies.to/*']);
  // The registration module compiles the user's table alone when only the
  // user's rules have moved. It has to come out the same.
  assert.deepEqual(ids(compileScriptletTables({ userRules }).shards, 'user'), ids(together.shards, 'user'));
});

test('a user\'s entity scope stops at a public suffix; the host the user names beside it does not', () => {
  const [user] = compileScriptletTables({
    userRules: [
      rule('aopr', ['amazonaws.com'], ['literal']),
      rule('aopw', ['amazonaws.*'], ['entity'], ['private.amazonaws.com']),
      rule('nostif', ['amazonaws.*', 'amazonaws.com'], ['both ways']),
    ],
  }).shards;
  assert.deepEqual(tableOf(user).h, { 'amazonaws.com': [0, [1, 'private.amazonaws.com', 's3.amazonaws.com'], 2] });
  assert.deepEqual(names(user, 'console.amazonaws.com'), ['aopr', 'aopw', 'nostif']);
  assert.deepEqual(names(user, 'private.amazonaws.com'), ['aopr', 'nostif']);
  assert.deepEqual(names(user, 'bucket.s3.amazonaws.com'), ['aopr', 'nostif'],
    'the worker matches a user\'s literal host by plain suffix, and an entity through `entityKeys`');
});

test('a user rule with an entity exclusion stays late, whatever it is scoped to', () => {
  const { shards, stats } = compileScriptletTables({
    userRules: [rule('noeval', ['example.*', 'example.com'], [], ['shop.*']), rule('aopr', ['example.com'], ['a'])],
  });
  assert.deepEqual(tableOf(shards[0]).h, { 'example.com': [0] });
  assert.deepEqual(tableOf(shards[0]).s, ['["aopr",["a"]]']);
  assert.equal(stats.userEntityExclusion, 1);
  assert.equal(stats.entityPairs, 0);
});

test('a host the lists name elsewhere is one more place an entity scope is entered under, and nothing else', () => {
  const listRules = [rule('aopr', ['fmovies.*', 'dood.*'], ['entity']), rule('noeval', ['other.test'])];
  const without = compileScriptletTables({ listRules, shardCount: 1 });
  assert.equal(without.stats.entityPairs, 0);
  assert.deepEqual(without.shards[0].matches, ['*://*.other.test/*']);

  const { shards, stats } = compileScriptletTables({
    listRules,
    shardCount: 1,
    // The scopes of the lists' cosmetic rules, as the worker's store has them:
    // hostnames, entity keys, and whatever else a list wrote.
    knownHosts: ['www.fmovies.to', 'dood.la', 'cdn.dood.la', 'unrelated.example', 'fmovies.*', 'dood.*'],
  });
  const [shard] = shards;
  assert.deepEqual(tableOf(shard).h, { 'dood.la': [0], 'fmovies.to': [0], 'other.test': [1] });
  assert.deepEqual(shard.matches, ['*://*.dood.la/*', '*://*.fmovies.to/*', '*://*.other.test/*']);
  assert.deepEqual(names(shard, 'www.fmovies.to'), ['aopr']);
  assert.deepEqual(names(shard, 'cdn.dood.la'), ['aopr']);
  assert.deepEqual(names(shard, 'unrelated.example'), [], 'a known host brings no rule of its own, and no pattern');
  assert.equal(stats.entityPairs, 2);
  assert.equal(stats.entityScopes, 0);
});

test('a known host is never taken on trust: it gets the rules whose entity covers it, as the worker reads them', () => {
  const entity = rule('aopr', ['fmovies.*'], ['entity']);
  const compile = (knownHosts) => compileScriptletTables({ listRules: [entity], shardCount: 1, knownHosts });
  for (const host of [
    // Not `fmovies.<public suffix>`, whatever they look like.
    'notfmovies.to', 'fmovies.to.evil.example', 'fmovies-to.example', 'xfmovies.to', 'fmovies', 'to',
    // No entity covers these at all.
    'fmovies.blogspot.com.', 'blogspot.com', '192.168.1.10', 'localhost', 'fmovies.*',
    // Not hostnames a frame can have.
    'FMOVIES.TO', 'fmovies.to.', '.fmovies.to', 'fmovies_x.to', 'https://fmovies.to/', 'fmovies.to/path', 'fmovies.123', '',
  ]) {
    const { shards, stats } = compile([host]);
    assert.deepEqual(shards, [], `${JSON.stringify(host)} names no host for fmovies.*`);
    assert.equal(stats.entityScopes, 1);
  }
  for (const junk of [[7, null, undefined, {}, ['fmovies.to']], new Set([true])]) {
    assert.deepEqual(compile(junk).shards, [], 'what is not a string is passed over');
  }
  // And the ones that do, each under the host `entityKeys` pairs with the key.
  const { shards } = compile(['a.b.fmovies.co.uk', 'fmovies.blogspot.com', 'x.fmovies.s3.amazonaws.com']);
  assert.deepEqual(Object.keys(tableOf(shards[0]).h).sort(),
    ['fmovies.blogspot.com', 'fmovies.co.uk', 'fmovies.s3.amazonaws.com']);
  for (const host of Object.keys(tableOf(shards[0]).h)) assert.equal(entityKeys(host)[0], 'fmovies.*', host);
});

test('known hosts: any iterable, any order, any number of times, and the same tables', () => {
  const listRules = [rule('aopr', ['fmovies.*', 'dood.*'], ['entity'], ['shop.fmovies.*']), rule('noeval', ['dood.ws'])];
  const hosts = ['fmovies.to', 'www.dood.la', 'fmovies.co.uk', 'dood.pm', 'b.example.org'];
  const ids = (knownHosts) => compileScriptletTables({ listRules, shardCount: 4, knownHosts }).shards.map((shard) => shard.id);
  const first = ids(hosts);
  assert.deepEqual(ids([...hosts].reverse()), first);
  assert.deepEqual(ids(new Set([...hosts, ...hosts])), first);
  assert.deepEqual(ids((function* again() { yield* hosts; yield* hosts; })()), first);
  assert.notDeepEqual(ids([]), first);
  assert.deepEqual(ids(undefined), ids([]));
});

test('hosts known from the lists never enter the user\'s table', () => {
  const userRules = [rule('aopw', ['fmovies.*'], ['user'])];
  const { shards, stats } = compileScriptletTables({ userRules, knownHosts: ['fmovies.to'] });
  assert.deepEqual(shards, [], 'the user\'s table is compiled alone when only the user\'s rules change');
  assert.equal(stats.entityScopes, 1);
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
  // same must leave these alone. The ids under 1 were recorded with the
  // compiler as it stood before the suffix barriers were looked up in a map
  // and a rule's exclusions were indexed (8905b17).
  // With hosts known from elsewhere, as the worker hands them over from its
  // cosmetic store: a compiler that takes none ignores them.
  const knownHosts = ['never-named.net', 'www.site6.org', 'cdn.site18.com', 'site6.*', 'not a host'];
  const { shards } = compileScriptletTables({ ...fixedCorpus(), knownHosts, shardCount: 8 });
  assert.deepEqual(shards.map((shard) => shard.id), FIXED_CORPUS_IDS[TABLE_COMPILER],
    'what the fixed corpus compiles to has changed. If that is meant, give the compiler a new number'
    + ' (TABLE_COMPILER in src/background/scriptlet-tables.js) and record these ids under it: registered'
    + ' tables are replaced when the number moves, and only then.');
  // One number, one output: an entry rewritten in place would hide a change
  // from every browser that has tables registered.
  const recorded = Object.values(FIXED_CORPUS_IDS).map((ids) => ids.join());
  assert.equal(new Set(recorded).size, recorded.length, 'two compiler numbers are on record with the same ids');
  assert.deepEqual(Object.keys(FIXED_CORPUS_IDS).map(Number), Array.from({ length: TABLE_COMPILER }, (_, i) => i + 1),
    'every number up to the current one is on record');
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

test('what entity scopes ask of a compile grows in proportion to the rules and to what is entered', () => {
  const hosts = (n) => Array.from({ length: n }, (_, i) => `n.t${i.toString(36)}`);
  const shapes = {
    // One line that names an entity and every host it stands for: each named
    // host was looked for among the line's own scopes, one by one.
    'an entity and its hosts on one line': (n) => [rule('noeval', ['n.*', ...hosts(n)])],
    // Two lines for one entity, each excluding a host below every host named
    // for it: every host entered read both lists through.
    'entity rules with long exclusion lists': (n) => {
      const excluded = hosts(n).map((host) => `a.${host}`);
      return [rule('aopr', ['n.*'], ['k0'], excluded), rule('aopr', ['n.*'], ['k1'], excluded)];
    },
    // Many entities on one line, each with a host named by another line: each
    // was looked for among the ones the line had already brought.
    'many entities on one line': (n) => {
      const names = Array.from({ length: n }, (_, i) => `e${i.toString(36)}`);
      return [rule('noeval', names.map((name) => `${name}.t`)), rule('aopr', names.map((name) => `${name}.*`), ['x'])];
    },
  };
  const entered = { 'an entity and its hosts on one line': 0, 'entity rules with long exclusion lists': 2, 'many entities on one line': 1 };
  for (const [label, make] of Object.entries(shapes)) {
    for (const as of ['listRules', 'userRules']) {
      const { large } = assertInProportion(`${label}, as ${as}`, (n) => ({ [as]: make(n) }), 300);
      assert.equal(large.out.stats.entityPairs, entered[label] * 600, `${label}, as ${as}`);
      assert.equal(large.out.stats.entityCapped, 0);
      assert.ok(large.steps < 600 * 24, `${label}, as ${as}: ${large.steps} steps at 600`);
      assert.ok(large.steps >= 600 * 3, `${label}, as ${as}: every scope and every host tried is a step (${large.steps})`);
    }
  }

  // The steps are a count here too. 500 hosts named for an entity a rule is
  // scoped to, against the same rules with the scope renamed to an entity
  // nothing is named for: what differs is one step for each host read as
  // standing for the entity, and one for each the rule is then tried under.
  const naming = rule('noeval', hosts(500));
  const scoped = counted({ listRules: [naming, rule('aopr', ['n.*'], ['k'])] });
  const unnamed = counted({ listRules: [naming, rule('aopr', ['zz-unnamed.*'], ['k'])] });
  assert.equal(scoped.out.stats.entityPairs, 500);
  assert.ok(scoped.steps - unnamed.steps >= 2 * 500, `${scoped.steps - unnamed.steps} more steps for 500 hosts named and tried`);
  // And a host that stands under no entity is dropped before it costs one:
  // two steps in the naming pass (it is read there as a scope and as a host)
  // and one where it is entered.
  assert.ok(unnamed.steps <= 3 * 500 + 16, `${unnamed.steps} steps for 500 hosts that name nothing`);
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
