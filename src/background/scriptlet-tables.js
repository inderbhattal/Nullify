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
 *   - Entity scopes (`name.*##+js(…)`). The worker applies one wherever
 *     `name.<public suffix>` is the hostname or one of its parents up to the
 *     registrable domain (`entityKeys`). No table can list every suffix, but
 *     the rules name hosts themselves, and a rule scoped to `name.*` is
 *     entered under each host they name that stands for it: `fmovies.to`,
 *     once any rule mentions `fmovies.to` or a host below it, in a scope or
 *     an exclusion. The lists' cosmetic rules name hosts too, and the worker
 *     passes those in (`knownHosts`). Under such a host the entry is the one
 *     the rule would have had if it had named the host itself, which is what
 *     makes it exact: `name.*` is the entity key of that host, and the pages
 *     whose `entityKeys` hold it through that host are the pages a list rule
 *     keyed on the host reaches. The lists' rules are entered under hosts the
 *     lists name, the user's under hosts the user's rules name, so neither
 *     table depends on the other's rules.
 *
 * Left on the late path, which still delivers them (the dispatcher dedupes):
 * an entity scope on every host the rules do not name (all of them, for an
 * entity no rule names a host for), domain-less list rules, hosts that are not
 * plain lower-case hostnames, that no URL could have (`isMatchPatternHost`) or
 * that are longer than a name can be (`MAX_HOST_LENGTH`), user rules with an
 * entity exclusion, and what a compile would have to resolve past
 * `MAX_ENTITY_WORK`.
 *
 * Cost. A compile runs on the worker's only thread, over whatever the lists
 * and My Filters hold, so what it does is kept in proportion to what it is
 * given: a host is described once, a rule's scopes are read once, and its
 * exclusions are read for each of its hosts only while they are few
 * (`EXCLUSION_SCAN_LIMIT`), and indexed otherwise. What multiplies by nature,
 * an entity against the hosts it stands for, is counted and bounded
 * (`MAX_ENTITY_WORK`).
 * `stats.steps` is the count of what the loops here did, and
 * tests/sw-harness/scriptlet-tables.test.mjs pins that it grows in proportion.
 *
 * Shards. List hosts are spread over `shardCount` tables by a hash of their
 * registrable domain, so a frame is matched by one list table, never two, and
 * a list refresh changes only the tables whose hosts it touched. Every id ends
 * in a hash of the table's content: an unchanged table keeps its id, and the
 * registration module replaces only ids that are new. User rules get a table
 * of their own, because they change on a different clock.
 */

import { isPublicSuffix } from '../shared/psl.js';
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

/**
 * Bumped whenever what a compile writes for the same rules changes. The
 * registration module keeps it in the tables' stamp, and replaces tables a
 * compiler of another number wrote: they are still right, but they are not
 * what this one would register, and nothing else would notice until the rules
 * next change. (Chrome clears user scripts when an extension updates. Where it
 * does not, a reloaded unpacked copy perhaps, this is what recompiles.)
 *
 * 1 stands for every build before the number was kept. tests/sw-harness/
 * scriptlet-tables.test.mjs records what a fixed corpus compiles to under
 * each number, and fails when that changes and this does not. What the worker
 * feeds the compile counts as the compiler here: 3 is the build that hands it
 * the hosts the cosmetic rules name.
 */
export const TABLE_COMPILER = 3;

/**
 * How much one compile does of what multiplies, for the lists' tables
 * together and for the user's table on a count of its own.
 *
 * Everything else a compile does is in proportion to the rules it is given: a
 * host is described once, a rule's scopes and exclusions are read a fixed
 * number of times. An entity is the exception, twice over. As a scope,
 * `name.*` is entered under every host named for it, so rules for one entity
 * and hosts for it ask for their product. As an exclusion, `~name.*` stands
 * for a different host under every key of its rule, and a rule with many keys
 * and many such exclusions asks for theirs. In work and in table bytes, and
 * the compile runs on the worker's only thread.
 *
 * So both are counted against this, by what is done and not by what is kept:
 * one for each host a rule is tried under through an entity scope, whether it
 * is then entered, found to be one the rule names itself, or excluded; and
 * one for each entity exclusion resolved to a host below a key, for the rules
 * whose exclusions are indexed (more than `EXCLUSION_SCAN_LIMIT` of them;
 * below that a rule's keys bound it). The shipped lists come to a thousand
 * or two, all of it hosts tried. Once it is spent nothing more is done that
 * would count: a rule is entered under no further host through its entities
 * (`stats.entityCapped` counts such rules), and a pair whose exclusions would
 * need more is not entered (`stats.exclusionCapped`). All of that keeps the
 * late path, which delivers it as it always has, and the worker says so where
 * it reports on the tables.
 */
export const MAX_ENTITY_WORK = 100_000;

/**
 * A rule with more exclusions than this has them indexed once; with fewer,
 * each of its hosts reads the list, which costs as little and builds nothing.
 */
export const EXCLUSION_SCAN_LIMIT = 16;

/**
 * The longest hostname that becomes a key: what DNS allows a name. A longer
 * one is left to the late path with the other hosts no table can carry. What
 * that buys is that every walk up a host's labels, here and in the page, is
 * short: a rule host of a hundred thousand labels, which a filter line can
 * spell, cost a walk of that many steps for each of them.
 */
export const MAX_HOST_LENGTH = 253;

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

/** One more UTF-16 code unit into a label's hash. Thirty bits, so it stays a small integer. */
const labelHash = (hash, unit) => (Math.imul(hash, 31) + unit) & 0x3fffffff;

/** 64 bits of content hash as 16 hex digits: two FNV passes from different seeds. */
export function contentHash(text) {
  const hex = (n) => n.toString(16).padStart(8, '0');
  return hex(fnv1a(text)) + hex(fnv1a(text, 0x9747b28c));
}

const NONE = Object.freeze([]);

// The interior suffixes below each host that has any, by host:
// `amazonaws.com` -> ['s3.amazonaws.com']. Built on first use, and filed under
// every parent of each suffix, so that a host is answered with one lookup. A
// compile asks for each of some 27,000 hosts; matching every suffix against
// every host built twenty strings a host to find nothing, which was a fifth
// of everything the compile allocated.
let barrierIndex = null;

function barriersBelow(host) {
  if (barrierIndex === null) {
    barrierIndex = new Map();
    for (const suffix of INTERIOR_PUBLIC_SUFFIXES) {
      for (let dot = suffix.indexOf('.'); dot !== -1; dot = suffix.indexOf('.', dot + 1)) {
        const parent = suffix.slice(dot + 1);
        const below = barrierIndex.get(parent);
        if (below === undefined) barrierIndex.set(parent, [suffix]);
        else below.push(suffix);
      }
    }
    // Handed out as they are, to every caller.
    for (const below of barrierIndex.values()) Object.freeze(below);
  }
  return barrierIndex.get(host) || NONE;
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
 *
 * The walk is `ancestorDomains`'s, made here label by label: up from the host
 * while its parent is an ordinary name. Where it stops is the registrable
 * domain, and the parent it stopped at is the suffix. tests/sw-harness/
 * scriptlet-tables.test.mjs compares every answer with the one the two
 * exported walkers of psl.js give, for every host the shipped rules name.
 *
 * @param {string} host a hostname as a key has it: lower case, no dot at either end
 * @returns {{exact: boolean, barriers: readonly string[], registrable: string, suffix: string|null}}
 */
export function describeHost(host) {
  if (IPV4.test(host)) return { exact: false, barriers: NONE, registrable: host, suffix: null };
  if (isPublicSuffix(host)) return { exact: true, barriers: NONE, registrable: host, suffix: null };
  let registrable = host;
  let suffix = host; // what a single label is left with
  for (;;) {
    const dot = registrable.indexOf('.');
    if (dot === -1) break;
    suffix = registrable.slice(dot + 1);
    // A parent of one label ends the walk whether the list names it or not.
    if (!suffix.includes('.') || isPublicSuffix(suffix)) break;
    registrable = suffix;
  }
  return { exact: false, barriers: barriersBelow(host), registrable, suffix };
}

/** Does `host` end in `.parent`? Asked without building that string. */
function liesBelow(host, parent) {
  const dot = host.length - parent.length - 1;
  return dot >= 0 && host.charCodeAt(dot) === 46 && host.endsWith(parent);
}

/** What an indexed rule answers for a pair it cannot resolve within `MAX_ENTITY_WORK`. */
const OVER_BOUND = Object.freeze([]);

/**
 * The exclusions that can matter for a rule keyed on `host`, read off the
 * rule's list: what a rule with few exclusions does for each of its hosts.
 *
 * @returns {readonly string[]|null} null when one of them covers `host`
 *   itself, so the rule never applies through this key; otherwise the excluded
 *   hosts that lie strictly below it, sorted.
 */
function scanExclusions(host, suffix, excludedDomains, exactOnly, work) {
  // Most rules exclude nothing, and most exclusions lie under another host.
  let below = null;
  work.steps += excludedDomains.length;
  for (const excluded of excludedDomains) {
    if (typeof excluded !== 'string' || excluded === '') continue;
    let literal = excluded;
    if (excluded.endsWith('.*')) {
      // `name.*` covers a hostname through an ancestor `name.<its suffix>`.
      // No suffix (an address, a listed public suffix): never.
      if (suffix === null) continue;
      literal = `${excluded.slice(0, -1)}${suffix}`;
    }
    if (host === literal || liesBelow(host, literal)) return null;
    if (!exactOnly && liesBelow(literal, host)) (below ??= new Set()).add(literal);
  }
  return below === null ? NONE : [...below].sort();
}

/**
 * `items` filed under everything each lies below: `a.b.example.com` under
 * `b.example.com`, `example.com` and `com`. Only what can be a key is worth
 * filing under, so the walk starts where what is left is short enough to be
 * one, and an exclusion of any length costs a bounded number of steps.
 */
function fileBelow(items, work) {
  const index = new Map();
  for (const item of items) {
    const from = Math.max(0, item.length - MAX_HOST_LENGTH - 1);
    for (let dot = item.indexOf('.', from); dot !== -1; dot = item.indexOf('.', dot + 1)) {
      work.steps += 1;
      const parent = item.slice(dot + 1);
      const filed = index.get(parent);
      if (filed === undefined) index.set(parent, [item]);
      else filed.push(item);
    }
  }
  return index;
}

/**
 * The same answers as `scanExclusions`, for a rule with a long list: the list
 * is read once, and each host then costs a walk up its own labels and the
 * exclusions it is actually answered with. Read off the list, a rule with a
 * thousand hosts and a thousand exclusions is a million comparisons, and a
 * line in My Filters can say ten times that.
 *
 *   - Covered: an exclusion is the host or one of its parents. Each parent is
 *     looked up among the literal exclusions, and, cut before the suffix,
 *     among the entity names.
 *   - Below: the literal exclusions are filed under their own parents
 *     (`fileBelow`), so the ones below a host are one lookup. An entity
 *     exclusion `name.*` lies below a host when `name` lies below the host
 *     cut before its suffix, so the names are filed the same way. Under a
 *     host that is its own suffix (a single label the list does not name)
 *     every one of them does.
 *
 * @returns {(host: string, suffix: string|null, exactOnly: boolean) => readonly string[]|null}
 *   as `scanExclusions`, or `OVER_BOUND`
 */
function indexExclusions(excludedDomains, work) {
  const literals = new Set();
  const entities = new Set();
  work.steps += excludedDomains.length;
  for (const excluded of excludedDomains) {
    if (typeof excluded !== 'string' || excluded === '') continue;
    if (excluded.endsWith('.*')) entities.add(excluded.slice(0, -2));
    else literals.add(excluded);
  }
  let literalsBelow = null;
  let entitiesBelow = null;
  return (host, suffix, exactOnly) => {
    // Where the host's name ends and `.suffix` begins, when an entity can be asked about at all.
    const nameEnd = suffix === null || entities.size === 0 ? -1 : host.length - suffix.length - 1;
    for (let start = 0; ;) {
      work.steps += 1;
      if (literals.has(start === 0 ? host : host.slice(start))) return null;
      if (start < nameEnd && entities.has(host.slice(start, nameEnd))) return null;
      const dot = host.indexOf('.', start);
      if (dot === -1) break;
      start = dot + 1;
    }
    if (exactOnly) return NONE;

    let below = null;
    if (literals.size !== 0) {
      literalsBelow ??= fileBelow(literals, work);
      below = literalsBelow.get(host) ?? null;
    }
    if (suffix !== null && entities.size !== 0) {
      let names;
      if (host === suffix) names = entities;
      else names = (entitiesBelow ??= fileBelow(entities, work)).get(host.slice(0, nameEnd));
      const count = names === undefined ? 0 : (names.size ?? names.length);
      if (count !== 0) {
        // The one thing here that multiplies: see MAX_ENTITY_WORK.
        if (count > work.room) {
          work.room = 0;
          return OVER_BOUND;
        }
        work.room -= count;
        const all = new Set(below ?? NONE);
        for (const name of names) all.add(`${name}.${suffix}`);
        below = [...all];
      }
    }
    if (below === null) return NONE;
    work.steps += below.length;
    return [...below].sort();
  };
}

const noExclusions = () => NONE;

/**
 * The exclusions of one rule, as a question to ask for each host the rule is
 * entered under: `(host, suffix, exactOnly)`, answered as `scanExclusions`
 * answers, or with `OVER_BOUND`.
 */
function exclusionsOf(excludedDomains, work) {
  if (excludedDomains.length === 0) return noExclusions;
  if (excludedDomains.length > EXCLUSION_SCAN_LIMIT) return indexExclusions(excludedDomains, work);
  return (host, suffix, exactOnly) => scanExclusions(host, suffix, excludedDomains, exactOnly, work);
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
 * @param {Iterable<string>} [input.knownHosts] hosts the lists name outside their scriptlet
 *   rules (the worker passes the scopes of their cosmetic rules): more places
 *   a list rule's entity scope can be entered under, and nothing else. Read as
 *   the hosts in the rules are, so anything that is not a hostname a frame
 *   could have is passed over, and a host brings no rule that `entityKeys`
 *   would not bring there.
 * @param {number} [input.shardCount]
 * @param {(rule: object, origin: 'list'|'user') => boolean} [input.mayRun] the worker's trust gate
 * @returns {{ shards: Array<{id: string, kind: 'list'|'user', matches: string[], code: string,
 *   hosts: number, specs: number}>, stats: Record<string, number> }}
 *   `stats` counts what was left out and why, and what went in: `pairs` is
 *   every rule entered under a host, `entityPairs` those of them entered
 *   through an entity scope, `entityScopes` the entity scopes no host is
 *   named for, which stay on the late path whole, `entityCapped` and
 *   `exclusionCapped` what `MAX_ENTITY_WORK` left there, and `userCapped` how
 *   much of that is the user's table's.
 */
export function compileScriptletTables({
  listRules = [],
  userRules = [],
  knownHosts = [],
  shardCount = DEFAULT_SHARD_COUNT,
  mayRun = () => true,
} = {}) {
  const stats = {
    unknown: 0, untrusted: 0, genericList: 0, entityScopes: 0, entityPairs: 0, entityCapped: 0,
    unexpressible: 0, excludedPairs: 0, exclusionCapped: 0, userCapped: 0, userEntityExclusion: 0, pairs: 0,
    steps: 0,
  };
  // What each kind of table has left of MAX_ENTITY_WORK, and the steps taken
  // for it. Apart, so that the user's table is the same whether or not the
  // lists are compiled with it.
  const listWork = { room: MAX_ENTITY_WORK, steps: 0 };
  const userWork = { room: MAX_ENTITY_WORK, steps: 0 };
  // What is known of each host met so far: null when it cannot be a key, else
  // its description. A key becomes a match pattern, so it has to be a host
  // Chrome can parse. One map answers both questions: a host is asked about
  // once for every rule that names it, and described once.
  const known = new Map();
  const describe = (host) => {
    let info = known.get(host);
    if (info === undefined) {
      info = host.length <= MAX_HOST_LENGTH && HOSTNAME.test(host) && isMatchPatternHost(host)
        ? describeHost(host)
        : null;
      known.set(host, info);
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

  /**
   * The hosts a set of rules names for the entities among its scopes, by the
   * entity's name: `fmovies` -> `{ hosts: ['fmovies.co.uk', 'fmovies.to'] }`,
   * sorted. Only entities with a host are in it.
   *
   * A literal hostname anywhere in the rules, in a scope or an exclusion of
   * any rule, names itself and each parent up to its registrable domain:
   * `www.fmovies.to` names `www.fmovies.to` for `www.fmovies.*` and
   * `fmovies.to` for `fmovies.*`. Those are exactly the hosts and the keys
   * `entityKeys` pairs up, so a host found here for `name.*` is one the
   * worker's lookup applies `name.*` to, with every host below it short of a
   * public suffix. A host that cannot be a key names nothing, and neither
   * does an address, a public suffix or a single label: they have no entity.
   *
   * `alsoNamed` is more hosts of the same standing, named outside these rules.
   */
  const namedFor = (rules, work, alsoNamed = NONE) => {
    const named = new Map();
    for (let r = 0; r < rules.length; r++) {
      const scopes = rules[r]?.domains;
      if (!Array.isArray(scopes)) continue;
      work.steps += scopes.length;
      for (let i = 0; i < scopes.length; i++) {
        const scope = scopes[i];
        if (typeof scope === 'string' && scope.endsWith('.*')) named.set(scope.slice(0, -2), null);
      }
    }
    if (named.size === 0) return named; // no entity scope: nothing is looked for
    // Every name a host can stand under ends in the label its registrable
    // domain starts with: `www.fmovies.to` can stand under `www.fmovies` and
    // `fmovies`. So a host is first read label by label, and dropped unless
    // one of them, the last aside, is a label some entity's name ends in.
    // Nearly every host the rules name is dropped there, before anything is
    // asked of the suffix list and without a string being cut. It only saves
    // work: what it drops would have named nothing.
    const labels = new Set();
    for (const name of named.keys()) {
      let hash = 0;
      for (let i = name.lastIndexOf('.') + 1; i < name.length; i++) hash = labelHash(hash, name.charCodeAt(i));
      labels.add(hash);
    }
    const note = (literal) => {
      if (typeof literal !== 'string') return;
      let candidate = false;
      for (let i = 0, hash = 0; i < literal.length && !candidate; i++) {
        const unit = literal.charCodeAt(i);
        if (unit !== 46) hash = labelHash(hash, unit);
        else {
          candidate = labels.has(hash);
          hash = 0;
        }
      }
      if (!candidate || literal.endsWith('.*')) return;
      const info = describe(literal);
      if (info === null || info.exact || info.suffix === null) return;
      // `literal` from each label on, as long as a name is left before
      // `.suffix`: the last such is its registrable domain. A single label is
      // its own suffix, with no name before it, and names nothing.
      const end = literal.length - info.suffix.length - 1;
      for (let start = 0; start < end; start = literal.indexOf('.', start) + 1) {
        work.steps += 1;
        const name = literal.slice(start, end);
        const hosts = named.get(name);
        if (hosts === undefined) continue;
        const host = start === 0 ? literal : literal.slice(start);
        if (hosts === null) named.set(name, new Set([host]));
        else hosts.add(host);
      }
    };
    // Every host of every rule goes through here, so these are plain loops:
    // an iterator a host was a tenth of what the compile allocated.
    const noteAll = (literals) => {
      if (!Array.isArray(literals)) return;
      work.steps += literals.length;
      for (let i = 0; i < literals.length; i++) note(literals[i]);
    };
    for (let r = 0; r < rules.length; r++) {
      const rule = rules[r];
      if (!rule) continue;
      noteAll(rule.domains);
      noteAll(rule.excludedDomains);
    }
    for (const host of alsoNamed) {
      work.steps += 1;
      note(host);
    }
    // Sorted, so that what a table holds, and which hosts are reached before
    // the bound, do not depend on which rule named a host first. `rule` marks
    // the last rule that took the entity: a scope written twice is taken once.
    for (const [name, hosts] of named) {
      if (hosts === null) named.delete(name);
      else named.set(name, { hosts: [...hosts].sort(), rule: 0 });
    }
    return named;
  };

  /**
   * Enter a rule under the hosts named for its entity scopes, through `enter`,
   * as long as the bound allows. Every host it is tried under counts, entered
   * or not. A host the rule names itself is the caller's, and has been dealt
   * with. Two entities never share a host, so none comes up twice.
   *
   * @param {string[][]} entities the hosts of each of the rule's entities
   * @param {string[]} domains the rule's own scopes
   * @param {{room: number, steps: number}} work
   * @param {(host: string) => boolean} enter
   * @returns {number} pairs entered
   */
  const enterUnderNamed = (entities, domains, work, enter) => {
    // The rule's own scopes are asked once for every host: as they stand
    // while they are few, through a set built once when they are not (the
    // length that decides for a rule's exclusions decides here too).
    const own = domains.length > EXCLUSION_SCAN_LIMIT ? new Set(domains) : null;
    work.steps += domains.length;
    let entered = 0;
    for (const hosts of entities) {
      for (const host of hosts) {
        if (work.room <= 0) {
          stats.entityCapped += 1;
          return entered;
        }
        work.room -= 1;
        work.steps += 1;
        if (own === null ? domains.includes(host) : own.has(host)) continue;
        if (enter(host)) entered += 1;
      }
    }
    return entered;
  };

  // ---- list rules -----------------------------------------------------------
  const listTables = Array.from({ length: Math.max(1, shardCount) }, newTable);
  const listNamed = namedFor(listRules, listWork, knownHosts ?? NONE);
  let serial = 0;
  /** Enter a list rule under `host`. False when it cannot be, or does not apply there. */
  const enterListRule = (host, fragment, exclusions) => {
    const info = describe(host);
    if (info === null) {
      stats.unexpressible += 1;
      return false;
    }
    const below = exclusions(host, info.suffix, info.exact);
    if (below === null) {
      stats.excludedPairs += 1;
      return false;
    }
    if (below === OVER_BOUND) {
      stats.exclusionCapped += 1;
      return false;
    }
    const barred = info.barriers.length === 0 ? below : [...new Set([...below, ...info.barriers])].sort();
    const table = listTables[fnv1a(info.registrable) % listTables.length];
    addEntry(table, info.exact ? `=${host}` : host, fragment, barred);
    stats.pairs += 1;
    return true;
  };
  for (const rule of listRules) {
    if (!usable(rule, 'list')) continue;
    const domains = literalDomains(rule);
    if (domains.length === 0) {
      stats.genericList += 1;
      continue;
    }
    const fragment = encodeScriptletSpec(rule);
    const exclusions = exclusionsOf(Array.isArray(rule.excludedDomains) ? rule.excludedDomains : [], listWork);
    listWork.steps += domains.length;
    serial += 1;
    let entities = null;
    for (const host of domains) {
      if (host.endsWith('.*')) {
        const named = listNamed.get(host.slice(0, -2));
        if (named === undefined) stats.entityScopes += 1; // no host is named for it: the late path
        else if (named.rule !== serial) {
          named.rule = serial;
          (entities ??= []).push(named.hosts);
        }
        continue;
      }
      enterListRule(host, fragment, exclusions);
    }
    if (entities === null) continue;
    // An entity scope, entered under each host named for it exactly as the
    // rule would be had it named that host itself: the same key, the same
    // exclusions resolved against the same suffix, the same stop at a public
    // suffix below.
    stats.entityPairs += enterUnderNamed(entities, domains, listWork, (host) => enterListRule(host, fragment, exclusions));
  }

  // ---- user rules -----------------------------------------------------------
  const userTable = newTable();
  // The user's entity scopes go under the hosts the user's own rules name,
  // never under the lists': this table is compiled alone when only the user's
  // rules have changed, and has to come out the same then.
  const userNamed = namedFor(userRules, userWork);
  /** Enter a user rule under a host named for one of its entities. False when it does not apply there. */
  const enterUserRuleUnderNamed = (host, fragment, exclusions) => {
    const info = describe(host);
    if (info === null) {
      stats.unexpressible += 1;
      return false;
    }
    const below = exclusions(host, null, false);
    if (below === null) {
      stats.excludedPairs += 1;
      return false;
    }
    // The one place a user rule stops at a public suffix: the worker matches
    // an entity scope through `entityKeys`, whoever wrote it.
    const barred = info.barriers.length === 0 ? below : [...new Set([...below, ...info.barriers])].sort();
    addEntry(userTable, host, fragment, barred);
    stats.pairs += 1;
    return true;
  };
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
    userWork.steps += domains.length + excluded.length;
    if (domains.length === 0) {
      // Every exclusion, as written: the page compares strings, exactly as the
      // worker's `scopeCoversHostname` does, so a host with an underscore or
      // an address in brackets is honored here as it is there.
      const everywhere = excluded.filter((domain) => typeof domain === 'string' && domain !== '');
      addEntry(userTable, '*', fragment, [...new Set(everywhere)].sort());
      stats.pairs += 1;
      continue;
    }
    // No entity exclusion reaches this point, so none is resolved, and the
    // bound is never met here.
    const exclusions = exclusionsOf(excluded, userWork);
    serial += 1;
    let entities = null;
    for (const host of domains) {
      if (host.endsWith('.*')) {
        const named = userNamed.get(host.slice(0, -2));
        if (named === undefined) stats.entityScopes += 1;
        else if (named.rule !== serial) {
          named.rule = serial;
          (entities ??= []).push(named.hosts);
        }
        continue;
      }
      if (describe(host) === null) {
        stats.unexpressible += 1;
        continue;
      }
      const below = exclusions(host, null, false);
      if (below === null) {
        stats.excludedPairs += 1;
        continue;
      }
      addEntry(userTable, host, fragment, below);
      stats.pairs += 1;
    }
    if (entities === null) continue;
    // A host the rule names itself is not entered again: that entry is the
    // wider one, or it was left out for a reason that holds here too.
    const cappedBefore = stats.entityCapped;
    stats.entityPairs += enterUnderNamed(entities, domains, userWork,
      (host) => enterUserRuleUnderNamed(host, fragment, exclusions));
    stats.userCapped += stats.entityCapped - cappedBefore;
  }

  const width = String(listTables.length - 1).length;
  const shards = [];
  listTables.forEach((table, index) => {
    const finished = finishTable(table, String(index).padStart(width, '0'));
    if (finished) shards.push({ kind: 'list', ...finished });
  });
  const user = finishTable(userTable, 'user');
  if (user) shards.push({ kind: 'user', ...user });
  stats.steps = listWork.steps + userWork.steps;
  return { shards, stats };
}
