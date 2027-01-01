/**
 * redirect-rule-join.mjs — `$redirect-rule=` where the lists already block.
 *
 * uBO reads `||host/path$script,redirect-rule=noopjs` as: IF some other
 * filter blocks this request, answer it with the stand-in instead. On its
 * own the filter does nothing. DNR cannot say "if another rule blocks", and
 * compiling the line as an unconditional redirect rewrites requests nothing
 * would have blocked — which is why these lines were skipped.
 *
 * But the other filters are known at build time. For one host-anchored
 * `redirect-rule` filter and one block rule the build ships, this module
 * works out what the two have in common: the filter's URL where the block
 * matches all of it, the request types both name, the party both allow, the
 * sites both apply on. That overlap is a redirect which answers only
 * requests that very block rule would have blocked.
 *
 * "That very block rule" is the point. Rulesets are switched on and off at
 * run time — by the user, and one file at a time when Chrome's rule budget
 * is short — so a redirect is only as sound as the block it stands on is
 * enabled. Each join therefore names its block, and the build ships the
 * redirect in the same ruleset file, immediately after it, one priority
 * band above it: enabled exactly when the block is, replacing it, and losing
 * to every exception the block loses to.
 *
 * The comparison is one-sided on purpose. Anything that cannot be shown to
 * be covered is not joined: a block limited to a request method, a header
 * or a destination, a case-sensitive one, one that matches only part of the
 * filter's URLs. And only the host-anchored form (`||host…`) is joined: the
 * site-wide form `*$script,redirect-rule=noopjs,domain=site` asks for a
 * stand-in for WHATEVER is blocked on a site, which needs the whole block
 * list in one rule and is a separate piece of work.
 *
 * Pure functions over parsed filters (the shapes `parseLine` in
 * scripts/build-rules.mjs returns). The one import is the pattern comparison.
 */
import { patternCovers } from './redirect-exceptions.mjs';

/** `||host…` → the host, lower-cased; null for any other pattern. */
export function anchoredHost(pattern) {
  const match = /^\|\|([a-z0-9.-]+)/i.exec(pattern);
  if (!match) return null;
  const host = match[1].toLowerCase().replace(/\.+$/, '');
  return host.includes('.') ? host : null;
}

const hostWithin = (host, domain) => host === domain || host.endsWith(`.${domain}`);
const isEntity = (domain) => domain.includes('*');

/**
 * Can this parsed filter be stood on at all? A plain block, limited by
 * nothing the join does not reason about.
 */
function isEligibleBlock(rule) {
  if (rule.type !== 'network' || rule.exception) return false;
  const o = rule.options;
  if (o.redirect !== null || o.redirectRule !== null || o.removeparam !== null || o.badfilter) return false;
  if (o.matchCase) return false;
  if (o.requestDomains.length > 0 || o.excludedRequestDomains.length > 0) return false;
  if (o.requestMethods.length > 0 || o.excludedRequestMethods.length > 0) return false;
  if (o.responseHeaders.length > 0) return false;
  // The build drops a rule whose `~entity.*` exclusion it cannot express, and
  // one scoped to entities alone: neither ships, so neither blocks.
  if (o.excludedInitiatorDomains.some(isEntity)) return false;
  if (o.initiatorDomains.length > 0 && o.initiatorDomains.every(isEntity)) return false;
  return true;
}

/** `host` and each of its parent domains, down to the last label. */
function* hostAndParents(host) {
  let domain = host;
  for (;;) {
    yield domain;
    const dot = domain.indexOf('.');
    if (dot === -1) return;
    domain = domain.slice(dot + 1);
  }
}

/**
 * Index the block rules a build ships by the host they anchor on.
 *
 * @param {Iterable<object>} networkRules  every list's parsed network rules,
 *   after `$badfilter` suppression and truncation — what will actually ship.
 * @param {Iterable<object>} [candidates]  the `redirect-rule` filters the
 *   index will be asked about. A corpus has a hundred thousand host-anchored
 *   blocks and a hundred of these; given them, only the blocks on a host one
 *   of them could stand on are indexed. Omitted, every block is.
 */
export function buildBlockIndex(networkRules, candidates = null) {
  let wanted = null;
  if (candidates) {
    wanted = new Set();
    for (const candidate of candidates) {
      const host = anchoredHost(candidate.pattern);
      if (host) for (const domain of hostAndParents(host)) wanted.add(domain);
    }
  }
  const byHost = new Map();
  for (const rule of networkRules) {
    if (!rule.pattern.startsWith('||')) continue;
    const host = anchoredHost(rule.pattern);
    if (!host || (wanted && !wanted.has(host))) continue;
    if (!isEligibleBlock(rule)) continue;
    const o = rule.options;
    const entry = {
      rule,
      pattern: rule.pattern,
      // null = every request type a typeless block matches (all but the document)
      types: o.all || o.resourceTypes.length === 0 ? null : o.resourceTypes,
      excludedTypes: o.excludedResourceTypes,
      party: o.thirdParty, // null | true (third-party only) | false (first-party only)
      // An entity (`name.*`) is dropped from a rule that also names real
      // sites, so those are the sites the block ships for.
      sites: o.initiatorDomains.filter((d) => !isEntity(d)), // empty = every site
      excludedSites: o.excludedInitiatorDomains,
      important: o.important === true,
    };
    const list = byHost.get(host);
    if (list) list.push(entry);
    else byHost.set(host, [entry]);
  }
  return { byHost };
}

/** The block entries anchored on `host` or on one of its parent domains. */
function* entriesFor(index, host) {
  for (const domain of hostAndParents(host)) {
    const entries = index.byHost.get(domain);
    if (entries) yield* entries;
  }
}

/**
 * The request types a filter and a block have in common: `{ types }` for a
 * list, `{ excluded }` when both are typeless, null when they share none.
 */
function commonTypes(options, entry) {
  const excluded = [...new Set([...options.excludedResourceTypes, ...entry.excludedTypes])];
  const wanted = options.all || options.resourceTypes.length === 0 ? null : options.resourceTypes;
  if (wanted === null && entry.types === null) return { excluded };
  const candidates = wanted === null ? entry.types : wanted;
  const types = candidates.filter((type) =>
    // A stand-in never answers the navigation, and a typeless block does not match it.
    type !== 'main_frame' && !excluded.includes(type) && (entry.types === null || wanted === null || entry.types.includes(type)));
  return types.length > 0 ? { types } : null;
}

/** null | true | false on each side → `{ party }`, or null when they contradict. */
function commonParty(a, b) {
  if (a === null) return { party: b };
  if (b === null || a === b) return { party: a };
  return null;
}

/**
 * The sites two scopes have in common. Either list of names may be empty
 * ("everywhere"), and either may name a parent of an entry in the other.
 * Null when the two are scoped apart.
 */
function commonSites(sites, excludedSites, entry) {
  const excluded = [...new Set([...excludedSites, ...entry.excludedSites])];
  let common;
  if (sites.length === 0) common = entry.sites;
  else if (entry.sites.length === 0) common = sites;
  else {
    common = [];
    for (const site of sites) {
      for (const other of entry.sites) {
        const narrower = hostWithin(site, other) ? site : (hostWithin(other, site) ? other : null);
        if (narrower && !common.includes(narrower)) common.push(narrower);
      }
    }
  }
  const scoped = sites.length > 0 || entry.sites.length > 0;
  // A site both named and excluded is excluded.
  common = common.filter((site) => !excluded.some((x) => hostWithin(site, x)));
  if (scoped && common.length === 0) return null;
  return { sites: common, excluded };
}

/**
 * Resolve one `redirect-rule` candidate against the index.
 *
 * @param {object} candidate  `{ pattern, options }` — a non-exception filter
 *   with `options.redirectRule` set and a host-anchored pattern.
 * @returns {{ joins: Array<{ block: object, rule: object }> } | { skip: string }}
 *   One join per block rule that covers the filter's URLs and shares
 *   something with it. `block` is the parsed block rule, by identity; `rule`
 *   is a parsed network filter ready for the ordinary `$redirect=`
 *   conversion — the candidate narrowed to what it has in common with that
 *   block — and belongs in the file `block` ships in.
 */
export function joinRedirectRule(index, candidate) {
  const { pattern, options } = candidate;
  const host = anchoredHost(pattern);
  if (!host) {
    return { skip: 'redirect-rule-unsupported: uBO applies redirect-rule= only when another filter blocks; only the ||host form is resolved against the shipped block rules' };
  }
  // DNR has no entity scope. The build drops a `name.*` entry from a rule
  // that also names real sites, and the whole rule otherwise.
  const sites = options.initiatorDomains.filter((d) => !isEntity(d));
  if (options.excludedInitiatorDomains.some(isEntity)
    || (options.initiatorDomains.length > 0 && sites.length === 0)) {
    return { skip: 'redirect-rule-unsupported: scoped by an entity (name.*), which a DNR rule cannot express' };
  }

  let covered = false;
  const joins = [];
  for (const entry of entriesFor(index, host)) {
    // The block has to match every URL the filter matches: a stand-in for a
    // URL this block lets through would rewrite a request nothing blocked.
    if (!patternCovers(entry.pattern, pattern, { strict: true })) continue;
    covered = true;
    const types = commonTypes(options, entry);
    const party = types && commonParty(options.thirdParty, entry.party);
    const scope = party && commonSites(sites, options.excludedInitiatorDomains, entry);
    if (!scope) continue;
    joins.push({
      block: entry.rule,
      rule: {
        type: 'network',
        pattern,
        exception: false,
        options: {
          ...options,
          redirect: options.redirectRule,
          redirectRule: null,
          badfilter: false,
          all: false,
          resourceTypes: types.types ?? [],
          excludedResourceTypes: types.types ? [] : types.excluded,
          thirdParty: party.party,
          initiatorDomains: scope.sites,
          excludedInitiatorDomains: scope.excluded,
          // The band is the block's: one above a plain block the redirect
          // still loses to an exception, as the block does; above an
          // `$important` block it has to outrank what that block outranks.
          // Whether a `@@…$redirect-rule` exception may withhold it is the
          // filter's own `$important`, and travels separately.
          important: entry.important,
          redirectImportant: options.important === true,
        },
      },
    });
  }

  if (joins.length > 0) return { joins };
  return {
    skip: covered
      ? 'redirect-rule-no-block: the block rules that cover this URL share no request type, party or site with this filter'
      : 'redirect-rule-no-block: no block rule in the shipped lists covers this URL, so there is nothing for a stand-in to replace',
  };
}
