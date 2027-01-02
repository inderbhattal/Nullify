/**
 * Table parity — the main guard of the `docStartScriptlets` early path.
 *
 * A scriptlet table answers in the page what the service worker answers per
 * frame: which scriptlets a hostname runs. If the two disagree, a page gets a
 * scriptlet its rules never asked for, or runs one on a host a `~` exclusion
 * was written to protect. So for thousands of hostnames the table's answer is
 * compared with `getScriptletRulesForPage`, asked of a real worker that has
 * the same rules in its index.
 *
 * "The table's answer" is everything a frame on that hostname would be handed:
 * every table whose match patterns cover the hostname is looked up with the
 * code that runs in the page (src/scriptlets/table-runtime.js).
 *
 * Expected to differ, and checked to differ in exactly this way: a rule that
 * reaches the hostname only through an entity scope (`name.*`) is in a table
 * where the rules themselves name the host the scope stands for there, and
 * nowhere else. On every other host it arrives with the worker's reply
 * instead. Which hosts are named is worked out here from the rules, with the
 * worker's own `entityKeys` (`namedHosts` below), never from a list kept by
 * hand. The lists' cosmetic rules name hosts as well, and the worker hands
 * the compiler those (`knownHosts`); the tests that pass them work the named
 * hosts out from both.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { compileScriptletTables, isMatchPatternHost } from '../../src/background/scriptlet-tables.js';
import { entityKeys, scopeCoversHostname } from '../../src/shared/hostname.js';
import { ancestorDomains, lookupDomains } from '../../src/shared/psl.js';
import { TABLE_HANDOFF, encodeScriptletSpec } from '../../src/shared/scriptlet-channel.js';
import { KNOWN_SCRIPTLET_NAMES } from '../../src/shared/scriptlet-names.js';
import { lookupPayload } from '../../src/scriptlets/table-runtime.js';
import { loadServiceWorker } from './sw-loader.mjs';

const SOURCES_FILE = new URL('../../rules/filter-sources.json', import.meta.url);
const emptyCosmetic = () => ({ generic: [], domainSpecific: {}, exceptions: {}, genericExcludedDomains: [] });
const rule = (name, domains, args = [], excludedDomains = []) => ({ type: 'scriptlet', name, domains, args, excludedDomains });

/** What Chrome would do with the registrations: which tables a frame on `host` is handed. */
function makeFrame(shards) {
  const below = new Map(); // host -> tables whose pattern is *://*.host/*
  const exact = new Map(); // host -> tables whose pattern is *://host/*
  const everywhere = [];
  const add = (map, key, table) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(table);
  };
  for (const shard of shards) {
    const self = {};
    new Function('self', shard.code)(self);
    const table = JSON.parse(self[TABLE_HANDOFF]);
    for (const pattern of shard.matches) {
      const parts = /^\*:\/\/(\*\.)?([^/*]+)\/\*$/.exec(pattern);
      if (pattern === '*://*/*') everywhere.push(table);
      else if (parts === null) throw new Error(`unexpected match pattern ${pattern}`);
      else add(parts[1] ? below : exact, parts[2], table);
    }
  }
  return (host) => {
    const tables = new Set([...everywhere, ...(exact.get(host) || [])]);
    for (let domain = host; ; domain = domain.slice(domain.indexOf('.') + 1)) {
      for (const table of below.get(domain) || []) tables.add(table);
      if (!domain.includes('.')) break;
    }
    const specs = new Set();
    for (const table of tables) {
      const payload = lookupPayload(table, host);
      if (payload !== '') for (const pair of JSON.parse(payload)) specs.add(JSON.stringify(pair));
    }
    return { specs: [...specs].sort(), tables: tables.size };
  };
}

const PLAIN_HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

/**
 * The hosts a set of rules names, as the compiler is specified to read them:
 * every literal hostname in a scope or an exclusion of any rule, provided a
 * frame could have it, and each of its parents up to the registrable domain.
 * Those are the hosts `entityKeys` gives a key: for `www.fmovies.to` they are
 * `www.fmovies.to` (`www.fmovies.*`) and `fmovies.to` (`fmovies.*`).
 *
 * @param {Array<object>} rules
 * @param {Iterable<string>} [knownHosts] hosts the lists name outside these
 *   rules (the scopes of their cosmetic rules), read the same way
 * @returns {Set<string>}
 */
function namedHosts(rules, knownHosts = []) {
  const named = new Set();
  const literals = [...knownHosts];
  for (const r of rules) literals.push(...(r.domains || []), ...(r.excludedDomains || []));
  for (const host of literals) {
    if (typeof host !== 'string' || host.endsWith('.*')) continue;
    if (!PLAIN_HOSTNAME.test(host) || !isMatchPatternHost(host)) continue;
    const chain = [...ancestorDomains(host)];
    entityKeys(host).forEach((_key, at) => named.add(chain[at]));
  }
  return named;
}

/** The named hosts by the entity each stands for: `fmovies.*` -> ['fmovies.to', …]. */
function namedByEntity(named) {
  const byEntity = new Map();
  for (const host of named) {
    const [entity] = entityKeys(host);
    if (!byEntity.has(entity)) byEntity.set(entity, []);
    byEntity.get(entity).push(host);
  }
  return byEntity;
}

/**
 * The worker's answer for `host`, split by whether a table is expected to
 * carry the rule. `named` is what `namedHosts` gives for the rules the tables
 * under test were compiled from.
 */
async function workerAnswer(hooks, host, { userRules = false, named = new Set() } = {}) {
  const rules = (await hooks.getScriptletRulesForPage(host)).filter((r) => KNOWN_SCRIPTLET_NAMES.has(r.name));
  const reachable = new Set(lookupDomains(host));
  // The host each entity key of this hostname stands for here: the hostname
  // itself for the first key, its parent for the next, and so on.
  const keys = entityKeys(host);
  const chain = [...ancestorDomains(host)];
  const early = new Set();
  const late = new Set();
  const throughEntity = new Set();
  for (const r of rules) {
    const domains = r.domains || [];
    const literal = userRules
      ? domains.length === 0 || domains.some((d) => !d.endsWith('.*') && (host === d || host.endsWith(`.${d}`)))
      : domains.some((d) => !d.endsWith('.*') && reachable.has(d));
    const entity = domains.some((d) => d.endsWith('.*') && keys.includes(d) && named.has(chain[keys.indexOf(d)]));
    const tableable = (literal || entity) && !(userRules && (r.excludedDomains || []).some((d) => d.endsWith('.*')));
    (tableable ? early : late).add(encodeScriptletSpec(r));
    if (tableable && !literal) throughEntity.add(encodeScriptletSpec(r));
  }
  for (const spec of early) late.delete(spec);
  return { early: [...early].sort(), late: [...late].sort(), throughEntity: throughEntity.size };
}

async function compare(hooks, frame, hosts, options) {
  const differences = [];
  let withSpecs = 0;
  let lateOnly = 0;
  let twoTables = 0;
  let throughEntity = 0;
  for (const host of hosts) {
    const expected = await workerAnswer(hooks, host, options);
    const actual = frame(host);
    if (expected.early.length > 0) withSpecs += 1;
    if (expected.late.length > 0) lateOnly += 1;
    if (expected.throughEntity > 0) throughEntity += 1;
    if (actual.tables > 1) twoTables += 1;
    if (JSON.stringify(actual.specs) !== JSON.stringify(expected.early)) {
      differences.push({
        host,
        onlyInTable: actual.specs.filter((spec) => !expected.early.includes(spec)),
        onlyInWorker: expected.early.filter((spec) => !actual.specs.includes(spec)),
      });
    }
  }
  return { differences, withSpecs, lateOnly, twoTables, throughEntity };
}

// ---------------------------------------------------------------------------
// A small corpus with every shape in it: runs everywhere, rules/ or not
// ---------------------------------------------------------------------------

const SHAPES = [
  rule('aopr', ['example.com'], ['plain']),
  rule('aopw', ['www.example.com'], ['www only']),
  rule('noeval', ['shop.example.com', 'example.org']),
  rule('set-constant', ['example.com'], ['a', 'b'], ['music.example.com', 'deep.tv.example.com']),
  rule('nostif', ['example.com', 'music.example.com'], ['x'], ['music.example.com']),
  rule('aopr', ['example.co.uk', 'example.de'], ['entity exclusion'], ['shop.example.*', 'example.de']),
  rule('aopr', ['github.io'], ['suffix itself']),
  rule('aopr', ['someone.github.io'], ['below the suffix']),
  rule('aopr', ['co.uk'], ['a cctld suffix']),
  rule('aopr', ['amazonaws.com'], ['above an interior suffix']),
  rule('aopr', ['s3.amazonaws.com'], ['the interior suffix']),
  rule('aopr', ['bucket.s3.amazonaws.com'], ['below it']),
  rule('aopr', ['nordland.no'], ['above a norwegian one']),
  rule('aopr', ['kawasaki.jp', 'city.kawasaki.jp'], ['wildcard base and its exception']),
  rule('aopr', ['192.168.1.10', 'localhost', 'detectors.localhost'], ['not a registrable name']),
  // A single label the suffix list does not name is the public suffix of
  // everything below it, so `name.*` means `name.<that label>` there.
  rule('nostif', ['localhost', 'internal', 'corp'], ['entity exclusion below a single label'], ['private.*', 'x.y.*']),
  rule('aopr', ['google.*', 'www.google.*'], ['entity only']),
  rule('aopr', ['maps.google.com', 'google.*'], ['entity and literal']),
  // Entity scopes, and the rules that name hosts for them (or do not).
  rule('nostif', ['shapes.*'], ['entity with exclusions'], ['shop.shapes.*', 'shapes.de', 'deep.www.shapes.co.uk']),
  rule('noeval', ['shapes.com', 'www.shapes.co.uk', 'shapes.de']),
  rule('aopw', ['shapes.*', 'shapes.com'], ['named both ways'], ['x.shapes.com']),
  rule('aopw', ['amazonaws.*'], ['entity above an interior suffix']),
  rule('aopw', ['bucket.*'], ['entity below an interior suffix']),
  rule('aopr', ['github.*', 'co.*', 'someone.*'], ['a suffix is no entity; the host below it is one']),
  rule('aopr', ['detectors.*', 'private.*'], ['entity under a label the list does not name']),
  rule('aopr', ['city.*', 'foo.*', 'kawasaki.*'], ['entity at a wildcard suffix and its exception']),
  rule('set-constant', ['onlyex.*'], ['named', 'only by an exclusion']),
  rule('noeval', ['unrelated.test'], [], ['www.onlyex.to']),
  rule('set-constant', ['byunknown.*'], ['named', 'only by a rule that cannot run']),
  rule('no-such-scriptlet', ['cdn.byunknown.se']),
  rule('aopr', ['twice.*'], ['excluded as an entity too'], ['twice.*']),
  rule('noeval', ['twice.org']),
  rule('aopr', ['never-named.*'], ['nothing names a host for it']),
  rule('trusted-set-constant', ['example.com'], ['x', '{"a":1}']),
  rule('no-such-scriptlet', ['example.com'], ['unknown']),
  rule('aopr', ['example.com'], ['plain']), // a duplicate
  rule('aopr', ['example.com'], ['plain'], ['dup.example.com']), // the same spec, excluded somewhere
  rule('ra', ['noxx.to>>', 'ok.example'], ['href']),
];
const SHAPE_HOSTS = [
  'example.com', 'www.example.com', 'shop.example.com', 'a.shop.example.com', 'music.example.com', 'x.music.example.com',
  'tv.example.com', 'deep.tv.example.com', 'x.deep.tv.example.com', 'dup.example.com', 'example.org', 'www.example.org',
  'example.co.uk', 'shop.example.co.uk', 'a.shop.example.co.uk', 'www.example.co.uk', 'example.de', 'shop.example.de',
  'github.io', 'someone.github.io', 'x.someone.github.io', 'other.github.io', 'co.uk', 'bbc.co.uk',
  'amazonaws.com', 'console.amazonaws.com', 's3.amazonaws.com', 'bucket.s3.amazonaws.com', 'a.bucket.s3.amazonaws.com',
  'other.s3.amazonaws.com', 'nordland.no', 'bo.nordland.no', 'x.bo.nordland.no', 'y.nordland.no',
  'kawasaki.jp', 'city.kawasaki.jp', 'x.city.kawasaki.jp', 'foo.kawasaki.jp', 'x.foo.kawasaki.jp',
  '192.168.1.10', 'localhost', 'detectors.localhost', 'x.detectors.localhost', 'google.com', 'www.google.de',
  'maps.google.com', 'maps.google.co.uk', 'ok.example', 'noxx.to', 'unrelated.test',
  'private.localhost', 'a.private.localhost', 'open.localhost', 'internal', 'private.internal', 'open.internal',
  'corp', 'private.corp', 'y.corp', 'x.y.corp', 'deep.x.y.corp',
  'shapes.com', 'www.shapes.com', 'shop.shapes.com', 'a.shop.shapes.com', 'x.shapes.com', 'shapes.co.uk',
  'www.shapes.co.uk', 'deep.www.shapes.co.uk', 'x.deep.www.shapes.co.uk', 'shop.shapes.co.uk', 'shapes.de',
  'www.shapes.de', 'shapes.net', 'www.shapes.net', 'amazonaws.s3.amazonaws.com', 'x.amazonaws.s3.amazonaws.com',
  'amazonaws.co.uk', 'github.com', 'someone.com', 'detectors.test', 'onlyex.to', 'www.onlyex.to', 'cdn.onlyex.to',
  'onlyex.net', 'byunknown.se', 'cdn.byunknown.se', 'byunknown.com', 'twice.org', 'www.twice.org', 'never-named.com',
  'www.never-named.co.uk', 'kawasaki.com',
];

test('every shape of rule: the tables answer what the worker answers', async () => {
  const { hooks } = await loadServiceWorker({
    awaitReady: true,
    packagedSources: { easylist: { cosmetic: emptyCosmetic(), scriptlets: SHAPES } },
  });
  const listRules = await hooks.db.getAllScriptletRules();
  assert.ok(listRules.length >= SHAPES.length - 2, `the index holds the rules (${listRules.length})`);

  const named = namedHosts(listRules);
  for (const shardCount of [1, 5, 64]) {
    const { shards } = compileScriptletTables({ listRules, shardCount, mayRun: hooks.mayRunScriptlet });
    const result = await compare(hooks, makeFrame(shards), SHAPE_HOSTS, { named });
    assert.deepEqual(result.differences, [], `at ${shardCount} shards`);
    assert.ok(result.withSpecs >= 60, `${result.withSpecs} hosts had something to compare`);
    assert.ok(result.throughEntity >= 20, `${result.throughEntity} of them a rule that only an entity scope brings there`);
    assert.ok(result.lateOnly >= 10, `and ${result.lateOnly} had entity-scoped rules the tables rightly lack`);
  }

  // The boundary, host by host: which side of it each of these is on follows
  // from the rules above, and is spelled out here so that it cannot drift.
  const { shards } = compileScriptletTables({ listRules, mayRun: hooks.mayRunScriptlet });
  const frame = makeFrame(shards);
  const has = (host, text) => frame(host).specs.some((spec) => spec.includes(text));
  const late = async (host, text) => (await workerAnswer(hooks, host, { named })).late.some((spec) => spec.includes(text));
  assert.equal(has('google.com', 'entity only'), true, 'maps.google.com names google.com');
  assert.equal(has('www.google.de', 'entity only'), false);
  assert.equal(await late('www.google.de', 'entity only'), true, 'nothing names google.de: the reply brings the rule');
  assert.equal(has('shapes.co.uk', 'entity with exclusions'), true, 'named through www.shapes.co.uk');
  assert.equal(has('shop.shapes.co.uk', 'entity with exclusions'), false, '`~shop.shapes.*`');
  assert.equal(has('x.deep.www.shapes.co.uk', 'entity with exclusions'), false, 'a literal exclusion below the host');
  assert.equal(has('shapes.de', 'entity with exclusions'), false, 'excluded by name');
  assert.equal(has('shapes.de', 'named both ways'), true);
  assert.equal(has('shapes.net', 'named both ways'), false);
  assert.equal(await late('shapes.net', 'named both ways'), true);
  assert.equal(has('console.amazonaws.com', 'entity above an interior suffix'), true);
  assert.equal(has('bucket.s3.amazonaws.com', 'entity above an interior suffix'), false, 'the suffix stops it');
  assert.equal(has('a.bucket.s3.amazonaws.com', 'entity below an interior suffix'), true);
  assert.equal(has('someone.github.io', 'a suffix is no entity'), true, '`someone.*`');
  assert.equal(has('other.github.io', 'a suffix is no entity'), false);
  assert.equal(has('x.detectors.localhost', 'entity under a label'), true);
  assert.equal(has('x.city.kawasaki.jp', 'entity at a wildcard suffix'), true, '`city.*`, at the exception');
  assert.equal(has('x.foo.kawasaki.jp', 'entity at a wildcard suffix'), false, 'foo.kawasaki.jp is a suffix');
  assert.equal(has('cdn.onlyex.to', 'only by an exclusion'), true);
  assert.equal(has('byunknown.se', 'only by a rule that cannot run'), true);
  assert.equal(has('www.twice.org', 'excluded as an entity too'), false);
  assert.equal(await late('www.twice.org', 'excluded as an entity too'), false, 'and the worker agrees');
  assert.equal(await late('never-named.com', 'nothing names a host'), true);
  hooks.cancelPendingStatsPersistForTest();
});

test('every shape of rule, with hosts the lists name elsewhere: the tables still answer what the worker answers', async () => {
  const { hooks } = await loadServiceWorker({
    awaitReady: true,
    packagedSources: { easylist: { cosmetic: emptyCosmetic(), scriptlets: SHAPES } },
  });
  const listRules = await hooks.db.getAllScriptletRules();
  // As the scopes of cosmetic rules would name them: hosts for entities the
  // scriptlet rules name none for, a second suffix for one they do, hosts
  // nothing is scoped to, and keys that are no hostname.
  const knownHosts = ['www.google.de', 'maps.google.co.uk', 'shapes.net', 'never-named.com', 'cdn.never-named.co.uk',
    'onlyex.net', 'x.foo.kawasaki.jp', 'amazonaws.co.uk', 'private.localhost', 'unscoped.example', 'google.*', 'Shapes.ORG',
    'github.com', 'kawasaki.com', 'co.uk'];
  const named = namedHosts(listRules, knownHosts);
  const without = namedHosts(listRules);
  assert.ok(named.size >= without.size + 10, `${named.size - without.size} more hosts are named`);

  for (const shardCount of [1, 64]) {
    const { shards } = compileScriptletTables({ listRules, knownHosts, shardCount, mayRun: hooks.mayRunScriptlet });
    const result = await compare(hooks, makeFrame(shards), [...SHAPE_HOSTS, 'www.never-named.com', 'x.private.localhost'], { named });
    assert.deepEqual(result.differences, [], `at ${shardCount} shards`);
    assert.ok(result.throughEntity >= 30, `${result.throughEntity} hosts get a rule that only an entity scope brings there`);
    assert.ok(result.lateOnly >= 3, `and ${result.lateOnly} still have one the tables rightly lack`);
  }

  const { shards } = compileScriptletTables({ listRules, knownHosts, mayRun: hooks.mayRunScriptlet });
  const frame = makeFrame(shards);
  const has = (host, text) => frame(host).specs.some((spec) => spec.includes(text));
  assert.equal(has('www.google.de', 'entity only'), true, 'google.de is named now');
  assert.equal(has('maps.google.co.uk', 'entity and literal'), true);
  assert.equal(has('shapes.net', 'entity with exclusions'), true);
  assert.equal(has('www.never-named.co.uk', 'nothing names a host'), true);
  assert.equal(has('amazonaws.co.uk', 'entity above an interior suffix'), true);
  assert.equal(has('x.private.localhost', 'entity under a label'), true, '`private.*`, under a label that is its own suffix');
  assert.equal(has('github.com', 'a suffix is no entity'), true, 'github.com is an ordinary host: `github.*` covers it');
  assert.equal(has('github.io', 'a suffix is no entity'), false, 'and github.io is still a suffix');
  assert.equal(has('kawasaki.com', 'entity at a wildcard suffix'), true);
  assert.equal(has('x.foo.kawasaki.jp', 'entity at a wildcard suffix'), false, '`x.*` there, which no rule is scoped to');
  assert.deepEqual(frame('unscoped.example').specs, [], 'a known host no rule is scoped to gets nothing');
  hooks.cancelPendingStatsPersistForTest();
});

test('names do not cross between the lists and the user: each table is entered under its own rules\' hosts only', async () => {
  const listRules = [rule('aopr', ['crossing.*', 'listed.*'], ['the lists\' entity rule']), rule('noeval', ['listed.to'])];
  const userScriptletRules = [rule('aopw', ['crossing.*', 'listed.*'], ['the user\'s entity rule']), rule('nostif', ['crossing.to'], ['u'])];
  const { hooks } = await loadServiceWorker({
    awaitReady: true,
    packagedSources: { easylist: { cosmetic: emptyCosmetic(), scriptlets: listRules } },
    seed: { userScriptletRules },
  });
  const { shards } = compileScriptletTables({
    listRules: await hooks.db.getAllScriptletRules(), userRules: userScriptletRules, mayRun: hooks.mayRunScriptlet,
  });
  const frame = makeFrame(shards);
  const worker = async (host) => (await hooks.getScriptletRulesForPage(host)).map((r) => encodeScriptletSpec(r)).sort();
  const LIST = '["aopr",["the lists\' entity rule"]]';
  const USER = '["aopw",["the user\'s entity rule"]]';

  // The worker runs all of them on both hosts; what differs is how early.
  assert.deepEqual(await worker('crossing.to'), [LIST, USER, '["nostif",["u"]]'].sort());
  assert.deepEqual(await worker('listed.to'), [LIST, USER, '["noeval",[]]'].sort());
  assert.deepEqual(frame('crossing.to').specs, [USER, '["nostif",["u"]]'].sort(), 'named by the user: the lists\' rule stays late');
  assert.deepEqual(frame('listed.to').specs, [LIST, '["noeval",[]]'].sort(), 'named by the lists: the user\'s rule stays late');
  hooks.cancelPendingStatsPersistForTest();
});

test('an entity exclusion below a single-label host keeps the rule off the hosts it names', async () => {
  // `describeHost` answered "no suffix" for such a key, every `name.*`
  // exclusion was dropped with it, and the table ran the scriptlet on a host
  // the rule excludes: the worker's `scopeCoversHostname('private.*',
  // 'private.localhost')` is true.
  const rules = [rule('nostif', ['localhost'], ['below a single label'], ['private.*'])];
  const { hooks } = await loadServiceWorker({
    awaitReady: true,
    packagedSources: { easylist: { cosmetic: emptyCosmetic(), scriptlets: rules } },
  });
  const { shards } = compileScriptletTables({ listRules: await hooks.db.getAllScriptletRules(), mayRun: hooks.mayRunScriptlet });
  const frame = makeFrame(shards);
  const spec = '["nostif",["below a single label"]]';
  assert.deepEqual(frame('localhost').specs, [spec]);
  assert.deepEqual(frame('open.localhost').specs, [spec]);
  assert.deepEqual(frame('private.localhost').specs, [], 'excluded, as the worker excludes it');
  assert.deepEqual(frame('a.private.localhost').specs, []);
  for (const host of ['localhost', 'open.localhost', 'private.localhost', 'a.private.localhost']) {
    assert.deepEqual(frame(host).specs, (await workerAnswer(hooks, host)).early, host);
  }
  hooks.cancelPendingStatsPersistForTest();
});

test('every shape of user rule: the user table answers what the worker answers', async () => {
  const userScriptletRules = [
    rule('aopr', ['example.com'], ['user']),
    rule('noeval', [], [], ['bank.example']),
    rule('aopw', [], ['everywhere']),
    rule('set-constant', ['github.io', 'co.uk'], ['a', 'b'], ['private.github.io']),
    rule('nostif', ['example.com'], ['x'], ['shop.*']),
    rule('aopr', ['google.*'], ['entity']),
    rule('trusted-set-constant', ['example.com'], ['x', '1']),
    rule('no-such-scriptlet', ['example.com']),
    rule('aopr', ['amazonaws.com'], ['no suffix stop for the user']),
    // Exclusions that do not look like ordinary hostnames. The worker honors
    // them by comparing strings; a table that dropped them ran the rule there.
    rule('nostif', [], ['underscore'], ['my_host.example']),
    rule('aopr', [], ['bracketed address'], ['[::1]']),
    rule('aopw', ['example.com'], ['odd below a host'], ['my_host.example.com']),
    // Entity scopes. The user's own rules name example.com, amazonaws.com and
    // (in an exclusion) shop.mine.to; nothing of the user's names google.
    rule('set-constant', ['example.*', 'amazonaws.*', 'mine.*'], ['user entity', 'x'], ['private.example.com']),
    rule('noeval', ['unrelated.test'], ['naming'], ['shop.mine.to']),
    rule('aopw', ['example.*', 'example.com'], ['entity scope, entity exclusion'], ['shop.*']),
    rule('nostif', ['amazonaws.*', 'amazonaws.com'], ['named both ways']),
  ];
  const { hooks } = await loadServiceWorker({ awaitReady: true, seed: { userScriptletRules } });
  const { shards } = compileScriptletTables({ userRules: userScriptletRules, mayRun: hooks.mayRunScriptlet });
  assert.deepEqual(shards.map((shard) => shard.kind), ['user']);

  const hosts = ['example.com', 'www.example.com', 'bank.example', 'online.bank.example', 'github.io', 'someone.github.io',
    'private.github.io', 'x.private.github.io', 'bbc.co.uk', 'google.com', 'www.google.de', 'bucket.s3.amazonaws.com',
    'unrelated.test', 'localhost', '10.0.0.1', 'my_host.example', 'www.my_host.example', '[::1]', 'my_host.example.com',
    'private.example.com', 'x.private.example.com', 'shop.example.com', 'example.org', 'amazonaws.com',
    'console.amazonaws.com', 's3.amazonaws.com', 'amazonaws.s3.amazonaws.com', 'mine.to', 'shop.mine.to', 'www.mine.to',
    'mine.net'];
  const named = namedHosts(userScriptletRules);
  const frame = makeFrame(shards);
  const result = await compare(hooks, frame, hosts, { userRules: true, named });
  assert.deepEqual(result.differences, []);
  assert.equal(result.withSpecs, hosts.length, 'a generic rule reaches every host');
  assert.ok(result.throughEntity >= 6, `${result.throughEntity} hosts get a rule that only an entity scope brings there`);

  const has = (host, text) => frame(host).specs.some((spec) => spec.includes(text));
  assert.equal(has('www.example.com', 'user entity'), true);
  assert.equal(has('x.private.example.com', 'user entity'), false, 'the rule\'s own exclusion');
  assert.equal(has('console.amazonaws.com', 'user entity'), true);
  assert.equal(has('bucket.s3.amazonaws.com', 'user entity'), false, 'an entity stops at a public suffix');
  assert.equal(has('bucket.s3.amazonaws.com', 'no suffix stop for the user'), true, 'the user\'s literal host does not');
  assert.equal(has('bucket.s3.amazonaws.com', 'named both ways'), true, 'the literal scope of the same rule reaches it');
  assert.equal(has('www.mine.to', 'user entity'), true, 'named by an exclusion of another of the user\'s rules');
  assert.equal(has('mine.net', 'user entity'), false);
  assert.equal(has('example.com', 'entity scope, entity exclusion'), false, 'such a rule keeps the late path whole');
  assert.equal(has('google.com', '"entity"'), false, 'the user names no google host');
  hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// Rules nobody wrote: the same comparison over generated rule sets
// ---------------------------------------------------------------------------

/**
 * Rule sets made from a fixed seed, so that the shapes above are not the only
 * ones the two sides are compared on: names that are also suffixes, entities
 * of one and two labels, scopes and exclusions that are hosts, entities or
 * public suffixes, under suffixes of every kind the list has (a plain TLD, two
 * labels, a private suffix, one that sits below an ordinary host, a wildcard
 * and its exception, a label the list does not name).
 */
function generatedRuleSets(seed) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const pick = (list) => list[Math.floor(next() * list.length)];
  const suffixes = ['com', 'to', 'co.uk', 'de', 'github.io', 's3.amazonaws.com', 'amazonaws.com', 'kawasaki.jp',
    'city.kawasaki.jp', 'foo.kawasaki.jp', 'localhost', 'internal', 'blogspot.com', 'nordland.no', 'bo.nordland.no', 'ck', 'www.ck'];
  const labels = ['alpha', 'beta', 'amazonaws', 'bucket', 'city', 'www', 'shop', 'a', 'blogspot', 'github', 'co', 's3', 'bo'];
  const host = () => {
    const parts = [];
    for (let i = 1 + Math.floor(next() * 3); i > 0; i--) parts.push(pick(labels));
    return `${parts.join('.')}.${pick(suffixes)}`;
  };
  const entity = () => (next() < 0.75 ? `${pick(labels)}.*` : `${pick(labels)}.${pick(labels)}.*`);
  const make = (tag) => {
    const domains = new Set();
    for (let i = 1 + Math.floor(next() * 3); i > 0; i--) {
      domains.add(next() < 0.45 ? entity() : (next() < 0.1 ? pick(suffixes) : host()));
    }
    const excluded = [];
    if (next() < 0.4) excluded.push(next() < 0.5 ? entity() : host());
    if (next() < 0.15) excluded.push(pick(suffixes));
    return rule('aopr', [...domains], [tag], excluded);
  };
  return {
    listRules: Array.from({ length: 14 }, (_, i) => make(`list ${i}`)),
    userRules: Array.from({ length: 7 }, (_, i) => make(`user ${i}`)),
    knownHosts: Array.from({ length: 8 }, () => (next() < 0.1 ? entity() : host())),
    suffixes,
  };
}

/** Hostnames that put a set of rules to the test: each host in them, what lies below it, and each entity under every suffix. */
function probesFor(rules, moreHosts, suffixes) {
  const probes = new Set();
  const below = (host) => {
    probes.add(host);
    probes.add(`x.${host}`);
    probes.add(`y.x.${host}`);
  };
  for (const r of rules) {
    for (const scope of [...r.domains, ...r.excludedDomains]) {
      if (!scope.endsWith('.*')) below(scope);
      else for (const suffix of suffixes) below(`${scope.slice(0, -1)}${suffix}`);
    }
  }
  for (const host of moreHosts) if (!host.endsWith('.*')) below(host);
  return [...probes].filter((host) => PLAIN_HOSTNAME.test(host) && isMatchPatternHost(host));
}

test('generated rule sets: the tables answer what the worker answers, for the lists\' rules and for the user\'s', async (t) => {
  let compared = 0;
  let throughEntity = 0;
  let lateOnly = 0;
  for (let round = 0; round < 24; round++) {
    const { listRules: generated, userRules, knownHosts, suffixes } = generatedRuleSets(20270101 + round);

    // The lists' rules, in a worker that has only those.
    const lists = await loadServiceWorker({
      awaitReady: true,
      packagedSources: { easylist: { cosmetic: emptyCosmetic(), scriptlets: generated } },
    });
    const listRules = await lists.hooks.db.getAllScriptletRules();
    const listTables = compileScriptletTables({
      listRules, knownHosts, shardCount: [1, 5, 64][round % 3], mayRun: lists.hooks.mayRunScriptlet,
    });
    const ofLists = await compare(lists.hooks, makeFrame(listTables.shards), probesFor(generated, knownHosts, suffixes),
      { named: namedHosts(listRules, knownHosts) });
    assert.deepEqual(ofLists.differences.slice(0, 3), [], `the lists' rules, seed ${20270101 + round}`);
    lists.hooks.cancelPendingStatsPersistForTest();

    // The user's rules, in a worker that has only those. The hosts the lists
    // know are offered to the compiler all the same: they must not count.
    const user = await loadServiceWorker({ awaitReady: true, seed: { userScriptletRules: userRules } });
    const userTables = compileScriptletTables({ userRules, knownHosts, mayRun: user.hooks.mayRunScriptlet });
    const ofUser = await compare(user.hooks, makeFrame(userTables.shards), probesFor(userRules, knownHosts, suffixes),
      { userRules: true, named: namedHosts(userRules) });
    assert.deepEqual(ofUser.differences.slice(0, 3), [], `the user's rules, seed ${20270101 + round}`);
    user.hooks.cancelPendingStatsPersistForTest();

    compared += ofLists.withSpecs + ofUser.withSpecs;
    throughEntity += ofLists.throughEntity + ofUser.throughEntity;
    lateOnly += ofLists.lateOnly + ofUser.lateOnly;
  }
  t.diagnostic(`${compared} hostnames with a rule in a table, ${throughEntity} of them one that only an entity scope brings there,`
    + ` ${lateOnly} with a rule left to the reply`);
  assert.ok(compared > 3_000 && throughEntity > 1_500 && lateOnly > 6_000, 'the generator still reaches both sides of the line');
});

// ---------------------------------------------------------------------------
// The shipped index
// ---------------------------------------------------------------------------

/**
 * Everything about the entity scopes of `rules`, worked out from the rules
 * and `named`: which hosts to ask the tables about, and what the compiler's
 * own counters should come to.
 *
 * @param {Array<object>} rules the rules that run (known name, trusted)
 * @param {Set<string>} named what `namedHosts` gave
 */
function entityCases(rules, named) {
  const byEntity = namedByEntity(named);
  const entityHosts = new Set(); // a rule is scoped to the entity this host is named for
  const unnamedHosts = new Set(); // covered by an entity scope, and named by nothing
  const below = new Set(); // the rules' exclusions, as hosts under an entity host
  let scopesNamed = 0;
  let scopesUnnamed = 0;
  let pairsExpected = 0;
  for (const r of rules) {
    const excluded = r.excludedDomains || [];
    const under = new Set();
    for (const scope of r.domains || []) {
      if (!scope.endsWith('.*')) continue;
      const namedForScope = byEntity.get(scope);
      if (namedForScope === undefined) {
        scopesUnnamed += 1;
        // `name.com`, unless that is a public suffix or the rules name it
        // after all; then the rule is simply not tried from here.
        const host = `${scope.slice(0, -1)}com`;
        if (scopesUnnamed % 3 === 0 && entityKeys(host)[0] === scope) unnamedHosts.add(host);
        continue;
      }
      scopesNamed += 1;
      for (const host of namedForScope) {
        under.add(host);
        entityHosts.add(host);
        const suffix = host.slice(scope.length - 1);
        for (const x of excluded) {
          const literal = x.endsWith('.*') ? `${x.slice(0, -1)}${suffix}` : x;
          if (literal.endsWith(`.${host}`)) below.add(literal);
        }
      }
    }
    // What the compiler should have entered through an entity: each such host
    // once, unless the rule names it itself or does not apply there. The
    // worker's own `scopeCoversHostname` says whether it applies.
    for (const host of under) {
      if ((r.domains || []).includes(host)) continue;
      if (excluded.some((x) => scopeCoversHostname(x, host))) continue;
      pairsExpected += 1;
    }
  }
  return { entityHosts, unnamedHosts, below, scopesNamed, scopesUnnamed, pairsExpected };
}

const haveCorpus = fs.existsSync(SOURCES_FILE);

test('the shipped index: the tables answer what the worker answers, host by host', {
  skip: haveCorpus ? false : 'rules/filter-sources.json is a build output: run `npm run build:rules` first',
}, async (t) => {
  const sources = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  const packagedSources = Object.fromEntries(Object.entries(sources)
    .map(([id, source]) => [id, { cosmetic: emptyCosmetic(), scriptlets: source.scriptlets || [] }]));
  const { hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });
  const listRules = await hooks.db.getAllScriptletRules();
  assert.ok(listRules.length > 10_000, `the shipped index is loaded (${listRules.length} rules)`);

  const { shards, stats } = compileScriptletTables({ listRules, mayRun: hooks.mayRunScriptlet });
  const frame = makeFrame(shards);

  // Every host of a rule that has exclusions, and every sixth of the rest.
  const literal = (r) => (r.domains || []).filter((d) => d !== '' && !d.endsWith('.*') && /^[a-z0-9.-]+$/.test(d));
  const hosts = new Set();
  const excludedHosts = new Set();
  let others = 0;
  for (const r of listRules) {
    const excluded = r.excludedDomains || [];
    if (excluded.length === 0) {
      for (const host of literal(r)) if (others++ % 6 === 0) hosts.add(host);
      continue;
    }
    for (const host of literal(r)) {
      hosts.add(host);
      for (const x of excluded) {
        if (!x.endsWith('.*')) {
          if (x.endsWith(`.${host}`)) excludedHosts.add(x);
          continue;
        }
        // An entity: try it under each suffix the host could have.
        for (let dot = host.indexOf('.'); dot !== -1; dot = host.indexOf('.', dot + 1)) {
          const candidate = `${x.slice(0, -1)}${host.slice(dot + 1)}`;
          if (candidate.endsWith(`.${host}`) || candidate === host) excludedHosts.add(candidate);
        }
      }
    }
  }

  // Entity scopes. Which hosts the rules name for an entity is worked out
  // from the rules and `entityKeys` (`entityCases`); the tables are then asked
  // about every one of them, and about hosts nothing names.
  const named = namedHosts(listRules);
  const runs = (r) => KNOWN_SCRIPTLET_NAMES.has(r.name) && hooks.mayRunScriptlet(r, 'list');
  const { entityHosts, unnamedHosts, scopesNamed, scopesUnnamed, pairsExpected, below } = entityCases(listRules.filter(runs), named);
  for (const host of below) excludedHosts.add(host);

  // Nothing exists below an address: the URL parser refuses a hostname whose
  // last label is a number unless the whole of it is an IPv4 address.
  const isAddress = (host) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
  const asked = new Set();
  let addresses = 0;
  for (const host of hosts) {
    asked.add(host);
    if (isAddress(host)) {
      addresses += 1;
      continue;
    }
    asked.add(`www.${host}`);
    asked.add(`zz-made-up.${host}`);
  }
  for (const host of excludedHosts) {
    asked.add(host);
    asked.add(`zz-made-up.${host}`);
  }
  for (const host of entityHosts) {
    asked.add(host);
    asked.add(`www.${host}`);
    asked.add(`zz-made-up.${host}`);
  }
  for (const host of unnamedHosts) {
    asked.add(host);
    asked.add(`www.${host}`);
  }

  const result = await compare(hooks, frame, asked, { named });

  assert.deepEqual(result.differences.slice(0, 5), [],
    `${result.differences.length} of ${asked.size} hostnames differ`);
  assert.ok(hosts.size > 8_000, `hosts taken from the index: ${hosts.size}`);
  assert.ok(addresses > 0, 'rules keyed on an address were compared too');
  // Few: the lists mostly exclude hosts unrelated to the ones a rule names.
  // The shapes test above is where every kind of exclusion is exercised.
  assert.ok(excludedHosts.size >= 5, `excluded subdomains tried: ${excludedHosts.size}`);
  assert.ok(asked.size > 25_000, `hostnames compared: ${asked.size}`);
  assert.ok(result.withSpecs > 20_000, `hostnames with a rule in a table: ${result.withSpecs}`);

  // The entity scopes, on both sides of the line.
  assert.ok(entityHosts.size > 200, `hosts the rules name for an entity some rule is scoped to: ${entityHosts.size}`);
  assert.ok(result.throughEntity > 400,
    `hostnames handed a rule at document_start that only an entity scope brings there: ${result.throughEntity}`);
  assert.ok(unnamedHosts.size > 300, `hosts tried that nothing names: ${unnamedHosts.size}`);
  assert.ok(result.lateOnly > 500, `hostnames with an entity-scoped rule left to the reply: ${result.lateOnly}`);
  for (const host of [...unnamedHosts].slice(0, 200)) {
    assert.equal(named.has(host), false);
    assert.ok((await workerAnswer(hooks, host, { named })).late.length > 0, `${host}: the worker still brings its rule`);
  }

  t.diagnostic(`${asked.size} hostnames compared; ${result.withSpecs} have a rule in a table, ${result.throughEntity} of them one`
    + ` that only an entity scope brings there; ${result.lateOnly} have a rule left to the reply`);
  t.diagnostic(`entity scopes on rules that run: ${scopesNamed} have a host named for them (${entityHosts.size} hosts,`
    + ` ${pairsExpected} rule-host pairs entered), ${scopesUnnamed} have none`);

  // The compiler's own account of it, against the count made here.
  assert.equal(stats.entityScopes, scopesUnnamed, 'entity scopes no host is named for');
  assert.ok(scopesNamed > 300 && scopesUnnamed > 1_000, `${scopesNamed} scopes have a host, ${scopesUnnamed} have none`);
  assert.equal(stats.entityPairs, pairsExpected, 'rules entered under a host through an entity scope');
  assert.ok(stats.pairs > 30_000, JSON.stringify(stats));
  hooks.cancelPendingStatsPersistForTest();
});

test('the shipped index, with the hosts its cosmetic rules name: entity scopes reach those too, and only those', {
  skip: haveCorpus ? false : 'rules/filter-sources.json is a build output: run `npm run build:rules` first',
}, async (t) => {
  const sources = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  const packagedSources = Object.fromEntries(Object.entries(sources)
    .map(([id, source]) => [id, { cosmetic: emptyCosmetic(), scriptlets: source.scriptlets || [] }]));
  const { hooks } = await loadServiceWorker({ awaitReady: true, packagedSources });
  const listRules = await hooks.db.getAllScriptletRules();
  // What the worker hands the compiler is the keys of its cosmetic store;
  // these are the keys the shipped lists would put there.
  const knownHosts = new Set(Object.values(sources).flatMap((source) => Object.keys(source.cosmetic?.domainSpecific || {})));
  assert.ok(knownHosts.size > 5_000, `cosmetic scopes in the shipped lists: ${knownHosts.size}`);

  const { shards, stats } = compileScriptletTables({ listRules, knownHosts, mayRun: hooks.mayRunScriptlet });
  const frame = makeFrame(shards);
  const named = namedHosts(listRules, knownHosts);
  const runs = (r) => KNOWN_SCRIPTLET_NAMES.has(r.name) && hooks.mayRunScriptlet(r, 'list');
  const cases = entityCases(listRules.filter(runs), named);
  const alone = entityCases(listRules.filter(runs), namedHosts(listRules));

  const asked = new Set();
  for (const host of cases.entityHosts) {
    asked.add(host);
    asked.add(`www.${host}`);
    asked.add(`zz-made-up.${host}`);
  }
  for (const host of cases.below) {
    asked.add(host);
    asked.add(`zz-made-up.${host}`);
  }
  for (const host of cases.unnamedHosts) {
    asked.add(host);
    asked.add(`www.${host}`);
  }
  // Hosts the cosmetic rules name and no scriptlet is scoped to, through an
  // entity or otherwise: the tables must have nothing for them. Every
  // fortieth, and whatever the worker says of each is the measure.
  let plain = 0;
  for (const host of knownHosts) if (!host.endsWith('.*') && plain++ % 40 === 0) asked.add(host);

  const result = await compare(hooks, frame, asked, { named });

  assert.deepEqual(result.differences.slice(0, 5), [],
    `${result.differences.length} of ${asked.size} hostnames differ`);
  t.diagnostic(`${asked.size} hostnames compared; ${result.throughEntity} are handed a rule that only an entity scope brings there;`
    + ` ${result.lateOnly} have a rule left to the reply`);
  t.diagnostic(`entity scopes on rules that run: ${cases.scopesNamed} have a host named for them (${cases.entityHosts.size} hosts,`
    + ` ${cases.pairsExpected} rule-host pairs entered), ${cases.scopesUnnamed} have none;`
    + ` from the scriptlet rules alone ${alone.scopesNamed} had one (${alone.entityHosts.size} hosts)`);
  assert.ok(cases.entityHosts.size > alone.entityHosts.size + 50,
    `the cosmetic scopes name ${cases.entityHosts.size - alone.entityHosts.size} more hosts`);
  assert.ok(result.throughEntity > 600, `hostnames with an entity rule in a table: ${result.throughEntity}`);
  assert.ok(result.lateOnly > 300, `hostnames with one left to the reply: ${result.lateOnly}`);
  assert.equal(stats.entityScopes, cases.scopesUnnamed, 'entity scopes no host is named for');
  assert.equal(stats.entityPairs, cases.pairsExpected, 'rules entered under a host through an entity scope');
  hooks.cancelPendingStatsPersistForTest();
});
