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
  INTERIOR_PUBLIC_SUFFIXES,
  TABLE_ID_PREFIX,
  compileScriptletTables,
  isMatchPatternHost,
} from '../../src/background/scriptlet-tables.js';
import { parseLine } from '../../src/shared/filter-parser.js';
import { isPublicSuffix } from '../../src/shared/psl.js';
import { TABLE_HANDOFF, encodeScriptletSpecs } from '../../src/shared/scriptlet-channel.js';
import { lookupPayload } from '../../src/scriptlets/table-runtime.js';

const rule = (name, domains, args = [], excludedDomains = []) => ({ type: 'scriptlet', name, domains, args, excludedDomains });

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
  assert.deepEqual(stats, {
    unknown: 1, untrusted: 1, genericList: 2, entityScopes: 3, unexpressible: 3,
    excludedPairs: 0, userEntityExclusion: 1, pairs: 2,
  });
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
