/**
 * scriptlet-tables.js — compile scriptlet rules into tables a page can read
 * without asking the service worker (flag `docStartScriptlets`).
 *
 * The late path answers "which scriptlets does this frame run?" in the worker,
 * per frame, after the page has started. A table answers it in the page, at
 * `document_start`: a `chrome.userScripts` registration whose `matches` are
 * the hosts it has rules for and whose data maps each host to its specs
 * (src/scriptlets/table-runtime.js reads it). This module is the pure half:
 * rules in, registrations' worth of `{ id, matches, code }` out. It calls no
 * Chrome API.
 *
 * What a table must reproduce is `getScriptletRulesForPage`, so each of that
 * function's rules has its counterpart here:
 *
 *   - Trust. `mayRun(rule, origin)` is the worker's own gate, applied as the
 *     table is built: a refused spec is not in any table.
 *   - Unknown names are left out, as they are left out of the worker's reply.
 *   - List rules stop at a public suffix. A rule keyed on one (`github.io`)
 *     applies to exactly that host, and gets an `=` key; every other host key
 *     applies to its subdomains. The page has no suffix list, so the stop is
 *     compiled in: the few suffixes that sit below an ordinary host
 *     (`s3.amazonaws.com` below `amazonaws.com`) become exclusions on every
 *     entry of that host.
 *   - User rules do not stop there: a plain suffix match, as in the worker.
 *   - `~domain` exclusions are resolved here as far as they can be. One that
 *     covers the host removes the pair; one below the host travels with the
 *     entry; any other cannot matter. An entity exclusion (`~name.*`) is
 *     turned into the literal it means for that host's public suffix.
 *
 * Left on the late path, which still delivers them (the dispatcher dedupes):
 * entity scopes (`name.*##+js(…)`), domain-less list rules, hosts that are not
 * plain lower-case hostnames or that no URL could have (`isMatchPatternHost`),
 * and user rules with an entity exclusion.
 *
 * Shards. List hosts are spread over `shardCount` tables by a hash of their
 * registrable domain, so a frame is matched by one list table, never two, and
 * a list refresh changes only the tables whose hosts it touched. Every id ends
 * in a hash of the table's content: an unchanged table keeps its id, and the
 * registration module replaces only ids that are new. User rules get a table
 * of their own, because they change on a different clock.
 */

import { ancestorDomains, isPublicSuffix } from '../shared/psl.js';
import { KNOWN_SCRIPTLET_NAMES } from '../shared/scriptlet-names.js';
import { encodeScriptletSpec, tableDataSource } from '../shared/scriptlet-channel.js';

export const TABLE_ID_PREFIX = 'nullify-scriptlet-table-';

/**
 * 64 list tables. Measured on the shipped index (13,920 rules, 27,469 literal
 * hosts): the page pays for the whole table it is handed — a string literal to
 * scan and one JSON.parse — so the count is what bounds a frame's cost, while
 * the number of match patterns Chrome holds is the same at any count. At 64
 * the largest table is a few tens of kilobytes; see the numbers in the
 * release notes of this change.
 */
export const DEFAULT_SHARD_COUNT = 64;

const HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * The public suffixes whose parent is an ordinary host, not a suffix. They are
 * the only places where a walk up from a page's hostname passes a suffix and
 * then reaches a host again, so they are all the page needs to be told to
 * stop where the worker's `lookupDomains` stops.
 *
 * Mirrors src/shared/psl.js, which does not export its tables;
 * tests/sw-harness/scriptlet-tables.test.mjs recomputes this list from the
 * vendored Public Suffix List and fails when the two differ.
 */
export const INTERIOR_PUBLIC_SUFFIXES = Object.freeze([
  'bo.nordland.no', 'bo.telemark.no', 'heroy.more-og-romsdal.no', 'heroy.nordland.no',
  'nes.akershus.no', 'nes.buskerud.no', 'os.hedmark.no', 'os.hordaland.no',
  's3.amazonaws.com', 'sande.more-og-romsdal.no', 'sande.vestfold.no',
  'sande.xn--mre-og-romsdal-qqb.no', 'valer.hedmark.no', 'valer.ostfold.no',
  'xn--b-5ga.nordland.no', 'xn--b-5ga.telemark.no', 'xn--hery-ira.nordland.no',
  'xn--hery-ira.xn--mre-og-romsdal-qqb.no', 'xn--vler-qoa.hedmark.no',
  'xn--vler-qoa.xn--stfold-9xa.no',
]);

/**
 * Can `host` stand in a match pattern? The shape a hostname has is not
 * enough: `192.168.1.300` and `foo.123` have it, fail to parse as hosts, and
 * one pattern Chrome cannot parse makes it reject the whole registration it
 * is in. A host is usable when the URL parser hands it back unchanged, which
 * is also the only form a frame's own hostname ever takes.
 *
 * @param {string} host
 * @returns {boolean}
 */
export function isMatchPatternHost(host) {
  if (typeof host !== 'string') return false;
  // The common case needs no parser. Lower-case letters, digits and hyphens in
  // dot-separated labels, no punycode label, and a last label that cannot be
  // read as a number: the URL parser hands such a host back unchanged, always.
  // (Asking it for each of 27,000 rule hosts cost the table compile 15 ms.)
  if (PLAIN_HOST.test(host) && !host.includes('xn--')) {
    const last = host.slice(host.lastIndexOf('.') + 1);
    if (!NUMBER_LIKE_LABEL.test(last)) return true;
  }
  try {
    return new URL(`http://${host}/`).hostname === host;
  } catch {
    return false;
  }
}
const PLAIN_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
// What a URL parser tries as an IPv4 part: all digits, or `0x` and hex digits.
const NUMBER_LIKE_LABEL = /^(?:[0-9]+|0x[0-9a-f]*)$/;

/** FNV-1a, 32 bits, over UTF-16 code units. */
function fnv1a(text, seed = 0x811c9dc5) {
  let hash = seed;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 64 bits of content hash as 16 hex digits: two FNV passes from different seeds. */
export function contentHash(text) {
  const hex = (n) => n.toString(16).padStart(8, '0');
  return hex(fnv1a(text)) + hex(fnv1a(text, 0x9747b28c));
}

/**
 * What the compiler needs to know about a host, from the public suffix list.
 *
 *   exact        the host is itself a public suffix: list rules on it do not
 *                reach the sites below it
 *   barriers     public suffixes below it, where a list rule's reach ends
 *   registrable  the registrable domain it belongs to (itself, when it has none)
 *   suffix       the public suffix an entity exclusion stands on for hosts
 *                under this key, or null when there can be none
 *
 * `registrable` and `suffix` are derived exactly as `entityKeys` derives them,
 * so an entity exclusion resolved with `suffix` means what the worker's
 * `scopeCoversHostname` means by it. A single label the list does not name
 * (`localhost`, `internal`, any unlisted TLD) is itself the public suffix of
 * every host below it, by the list's implicit `*` rule: `entityKeys` gives
 * `private.localhost` the key `private.*`. So for such a key the suffix is
 * the key, and `~private.*` on a rule for `localhost` keeps it off
 * `private.localhost`. Answering "none" there dropped the exclusion, and the
 * table ran the scriptlet on a host the rule protects.
 */
function describeHost(host) {
  if (IPV4.test(host)) return { exact: false, barriers: [], registrable: host, suffix: null };
  if (isPublicSuffix(host)) return { exact: true, barriers: [], registrable: host, suffix: null };
  const barriers = INTERIOR_PUBLIC_SUFFIXES.filter((suffix) => suffix.endsWith(`.${host}`));
  const chain = [...ancestorDomains(host)];
  if (chain.length !== 0 && !chain[chain.length - 1].includes('.')) chain.pop();
  if (chain.length === 0) return { exact: false, barriers, registrable: host, suffix: host };
  const registrable = chain[chain.length - 1];
  return { exact: false, barriers, registrable, suffix: registrable.slice(registrable.indexOf('.') + 1) };
}

/**
 * The exclusions that can matter for a rule keyed on `host`.
 *
 * @returns {string[]|null} null when one of them covers `host` itself, so the
 *   rule never applies through this key; otherwise the excluded hosts that lie
 *   strictly below it, sorted.
 */
function exclusionsBelow(host, suffix, excludedDomains, { exactOnly = false } = {}) {
  const below = new Set();
  for (const excluded of excludedDomains) {
    if (typeof excluded !== 'string' || excluded === '') continue;
    let literal = excluded;
    if (excluded.endsWith('.*')) {
      // `name.*` covers a hostname through an ancestor `name.<its suffix>`.
      // No suffix (an address, a listed public suffix): never.
      if (suffix === null) continue;
      literal = `${excluded.slice(0, -1)}${suffix}`;
    }
    if (host === literal || host.endsWith(`.${literal}`)) return null;
    if (!exactOnly && literal.endsWith(`.${host}`)) below.add(literal);
  }
  return [...below].sort();
}

/** One table being filled: host key -> entries, and each spec once. */
function newTable() {
  return { hosts: new Map(), specs: [], indexOf: new Map() };
}

function addEntry(table, key, fragment, exclusions) {
  let index = table.indexOf.get(fragment);
  if (index === undefined) {
    index = table.specs.length;
    table.specs.push(fragment);
    table.indexOf.set(fragment, index);
  }
  let entries = table.hosts.get(key);
  if (entries === undefined) {
    entries = [];
    table.hosts.set(key, entries);
  }
  entries.push(exclusions.length === 0 ? index : [index, ...exclusions]);
}

/** Match patterns for a table's keys, with every host an ancestor already covers left out. */
function matchPatterns(keys) {
  if (keys.includes('*')) return ['*://*/*'];
  const plain = new Set(keys.filter((key) => !key.startsWith('=')));
  const patterns = new Set();
  for (const key of keys) {
    if (key.startsWith('=')) {
      patterns.add(`*://${key.slice(1)}/*`);
      continue;
    }
    if (IPV4.test(key)) {
      patterns.add(`*://${key}/*`);
      continue;
    }
    let covered = false;
    for (let dot = key.indexOf('.'); dot !== -1 && !covered; dot = key.indexOf('.', dot + 1)) {
      covered = plain.has(key.slice(dot + 1));
    }
    if (!covered) patterns.add(`*://*.${key}/*`);
  }
  return [...patterns].sort();
}

function finishTable(table, label) {
  if (table.hosts.size === 0) return null;
  const keys = [...table.hosts.keys()].sort();
  const hosts = {};
  for (const key of keys) hosts[key] = table.hosts.get(key);
  const matches = matchPatterns(keys);
  const code = tableDataSource(JSON.stringify({ s: table.specs, h: hosts }));
  return {
    id: `${TABLE_ID_PREFIX}${label}-${contentHash(`${matches.join('\n')}\n${code}`)}`,
    matches,
    code,
    hosts: keys.length,
    specs: table.specs.length,
  };
}

/**
 * @param {object} input
 * @param {Array<{name: string, args?: unknown[], domains?: string[], excludedDomains?: string[]}>} [input.listRules]
 *   the active index's scriptlet rules, in index order
 * @param {Array<object>} [input.userRules] the user's own scriptlet rules, in stored order
 * @param {number} [input.shardCount]
 * @param {(rule: object, origin: 'list'|'user') => boolean} [input.mayRun] the worker's trust gate
 * @returns {{ shards: Array<{id: string, kind: 'list'|'user', matches: string[], code: string,
 *   hosts: number, specs: number}>, stats: Record<string, number> }}
 */
export function compileScriptletTables({
  listRules = [],
  userRules = [],
  shardCount = DEFAULT_SHARD_COUNT,
  mayRun = () => true,
} = {}) {
  const stats = {
    unknown: 0, untrusted: 0, genericList: 0, entityScopes: 0, unexpressible: 0,
    excludedPairs: 0, userEntityExclusion: 0, pairs: 0,
  };
  const described = new Map();
  const describe = (host) => {
    let info = described.get(host);
    if (info === undefined) {
      info = describeHost(host);
      described.set(host, info);
    }
    return info;
  };
  const usable = (rule, origin) => {
    if (!rule || typeof rule.name !== 'string') return false;
    if (!KNOWN_SCRIPTLET_NAMES.has(rule.name)) {
      stats.unknown += 1;
      return false;
    }
    if (!mayRun(rule, origin)) {
      stats.untrusted += 1;
      return false;
    }
    return true;
  };
  const literalDomains = (rule) => (Array.isArray(rule.domains) ? rule.domains : [])
    .filter((domain) => typeof domain === 'string' && domain !== '');
  // A key becomes a match pattern, so it has to be a host Chrome can parse.
  const keyable = new Map();
  const canBeKey = (host) => {
    let answer = keyable.get(host);
    if (answer === undefined) {
      answer = HOSTNAME.test(host) && isMatchPatternHost(host);
      keyable.set(host, answer);
    }
    return answer;
  };

  // ---- list rules -----------------------------------------------------------
  const listTables = Array.from({ length: Math.max(1, shardCount) }, newTable);
  for (const rule of listRules) {
    if (!usable(rule, 'list')) continue;
    const domains = literalDomains(rule);
    if (domains.length === 0) {
      stats.genericList += 1;
      continue;
    }
    const fragment = encodeScriptletSpec(rule);
    const excluded = Array.isArray(rule.excludedDomains) ? rule.excludedDomains : [];
    for (const host of domains) {
      if (host.endsWith('.*')) {
        stats.entityScopes += 1;
        continue;
      }
      if (!canBeKey(host)) {
        stats.unexpressible += 1;
        continue;
      }
      const info = describe(host);
      const below = exclusionsBelow(host, info.suffix, excluded, { exactOnly: info.exact });
      if (below === null) {
        stats.excludedPairs += 1;
        continue;
      }
      const barred = info.barriers.length === 0 ? below : [...new Set([...below, ...info.barriers])].sort();
      const table = listTables[fnv1a(info.registrable) % listTables.length];
      addEntry(table, info.exact ? `=${host}` : host, fragment, barred);
      stats.pairs += 1;
    }
  }

  // ---- user rules -----------------------------------------------------------
  const userTable = newTable();
  for (const rule of userRules) {
    if (!usable(rule, 'user')) continue;
    const excluded = Array.isArray(rule.excludedDomains) ? rule.excludedDomains : [];
    // The worker matches a user rule by plain suffix, with no public-suffix
    // stop, so the suffix an entity exclusion stands for depends on the page,
    // not on the rule's host. Such a rule keeps the late path.
    if (excluded.some((domain) => typeof domain === 'string' && domain.endsWith('.*'))) {
      stats.userEntityExclusion += 1;
      continue;
    }
    const fragment = encodeScriptletSpec(rule);
    const domains = literalDomains(rule);
    if (domains.length === 0) {
      // Every exclusion, as written: the page compares strings, exactly as the
      // worker's `scopeCoversHostname` does, so a host with an underscore or
      // an address in brackets is honored here as it is there.
      const everywhere = excluded.filter((domain) => typeof domain === 'string' && domain !== '');
      addEntry(userTable, '*', fragment, [...new Set(everywhere)].sort());
      stats.pairs += 1;
      continue;
    }
    for (const host of domains) {
      if (host.endsWith('.*')) {
        stats.entityScopes += 1;
        continue;
      }
      if (!canBeKey(host)) {
        stats.unexpressible += 1;
        continue;
      }
      const below = exclusionsBelow(host, null, excluded);
      if (below === null) {
        stats.excludedPairs += 1;
        continue;
      }
      addEntry(userTable, host, fragment, below);
      stats.pairs += 1;
    }
  }

  const width = String(listTables.length - 1).length;
  const shards = [];
  listTables.forEach((table, index) => {
    const finished = finishTable(table, String(index).padStart(width, '0'));
    if (finished) shards.push({ kind: 'list', ...finished });
  });
  const user = finishTable(userTable, 'user');
  if (user) shards.push({ kind: 'user', ...user });
  return { shards, stats };
}
