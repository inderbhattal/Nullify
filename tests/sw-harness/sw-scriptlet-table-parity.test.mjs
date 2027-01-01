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
 * reaches the hostname only through an entity scope (`name.*`) is not in any
 * table and arrives with the worker's reply instead.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { compileScriptletTables } from '../../src/background/scriptlet-tables.js';
import { lookupDomains } from '../../src/shared/psl.js';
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

/** The worker's answer for `host`, split by whether a table is expected to carry the rule. */
async function workerAnswer(hooks, host, { userRules = false } = {}) {
  const rules = (await hooks.getScriptletRulesForPage(host)).filter((r) => KNOWN_SCRIPTLET_NAMES.has(r.name));
  const reachable = new Set(lookupDomains(host));
  const early = new Set();
  const late = new Set();
  for (const r of rules) {
    const domains = r.domains || [];
    const literal = userRules
      ? domains.length === 0 || domains.some((d) => !d.endsWith('.*') && (host === d || host.endsWith(`.${d}`)))
      : domains.some((d) => !d.endsWith('.*') && reachable.has(d));
    const tableable = literal && !(userRules && (r.excludedDomains || []).some((d) => d.endsWith('.*')));
    (tableable ? early : late).add(encodeScriptletSpec(r));
  }
  for (const spec of early) late.delete(spec);
  return { early: [...early].sort(), late: [...late].sort() };
}

async function compare(hooks, frame, hosts, options) {
  const differences = [];
  let withSpecs = 0;
  let lateOnly = 0;
  let twoTables = 0;
  for (const host of hosts) {
    const expected = await workerAnswer(hooks, host, options);
    const actual = frame(host);
    if (expected.early.length > 0) withSpecs += 1;
    if (expected.late.length > 0) lateOnly += 1;
    if (actual.tables > 1) twoTables += 1;
    if (JSON.stringify(actual.specs) !== JSON.stringify(expected.early)) {
      differences.push({
        host,
        onlyInTable: actual.specs.filter((spec) => !expected.early.includes(spec)),
        onlyInWorker: expected.early.filter((spec) => !actual.specs.includes(spec)),
      });
    }
  }
  return { differences, withSpecs, lateOnly, twoTables };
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
];

test('every shape of rule: the tables answer what the worker answers', async () => {
  const { hooks } = await loadServiceWorker({
    awaitReady: true,
    packagedSources: { easylist: { cosmetic: emptyCosmetic(), scriptlets: SHAPES } },
  });
  const listRules = await hooks.db.getAllScriptletRules();
  assert.ok(listRules.length >= SHAPES.length - 2, `the index holds the rules (${listRules.length})`);

  for (const shardCount of [1, 5, 64]) {
    const { shards } = compileScriptletTables({ listRules, shardCount, mayRun: hooks.mayRunScriptlet });
    const result = await compare(hooks, makeFrame(shards), SHAPE_HOSTS);
    assert.deepEqual(result.differences, [], `at ${shardCount} shards`);
    assert.ok(result.withSpecs >= 30, `${result.withSpecs} hosts had something to compare`);
    assert.ok(result.lateOnly >= 4, 'and some had entity-scoped rules the tables rightly lack');
  }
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
  ];
  const { hooks } = await loadServiceWorker({ awaitReady: true, seed: { userScriptletRules } });
  const { shards } = compileScriptletTables({ userRules: userScriptletRules, mayRun: hooks.mayRunScriptlet });
  assert.deepEqual(shards.map((shard) => shard.kind), ['user']);

  const hosts = ['example.com', 'www.example.com', 'bank.example', 'online.bank.example', 'github.io', 'someone.github.io',
    'private.github.io', 'x.private.github.io', 'bbc.co.uk', 'google.com', 'www.google.de', 'bucket.s3.amazonaws.com',
    'unrelated.test', 'localhost', '10.0.0.1', 'my_host.example', 'www.my_host.example', '[::1]', 'my_host.example.com'];
  const result = await compare(hooks, makeFrame(shards), hosts, { userRules: true });
  assert.deepEqual(result.differences, []);
  assert.equal(result.withSpecs, hosts.length, 'a generic rule reaches every host');
  hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// The shipped index
// ---------------------------------------------------------------------------

const haveCorpus = fs.existsSync(SOURCES_FILE);

test('the shipped index: the tables answer what the worker answers, host by host', {
  skip: haveCorpus ? false : 'rules/filter-sources.json is a build output: run `npm run build:rules` first',
}, async () => {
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

  const result = await compare(hooks, frame, asked);

  assert.deepEqual(result.differences.slice(0, 5), [],
    `${result.differences.length} of ${asked.size} hostnames differ`);
  assert.ok(hosts.size > 8_000, `hosts taken from the index: ${hosts.size}`);
  assert.ok(addresses > 0, 'rules keyed on an address were compared too');
  // Few: the lists mostly exclude hosts unrelated to the ones a rule names.
  // The shapes test above is where every kind of exclusion is exercised.
  assert.ok(excludedHosts.size >= 5, `excluded subdomains tried: ${excludedHosts.size}`);
  assert.ok(asked.size > 25_000, `hostnames compared: ${asked.size}`);
  assert.ok(result.withSpecs > 20_000, `hostnames with a rule in a table: ${result.withSpecs}`);
  assert.ok(result.lateOnly > 50, `hostnames with an entity-scoped rule left to the reply: ${result.lateOnly}`);
  assert.ok(stats.entityScopes > 3_000 && stats.pairs > 30_000, JSON.stringify(stats));
  hooks.cancelPendingStatsPersistForTest();
});
