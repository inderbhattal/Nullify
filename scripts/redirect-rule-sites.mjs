/**
 * redirect-rule-sites.mjs — `*$script,redirect-rule=noopjs,domain=site`.
 *
 * uBO reads that line as: on `site`, a script request that SOME OTHER filter
 * blocks is answered with the stand-in instead of an error. Alone it does
 * nothing. The lists write it for sites that look at whether a blocked script
 * "loaded"; 346 lines have this shape, over some 670 sites.
 *
 * DNR cannot say "if another rule blocks". The build can: it knows what each
 * ruleset file blocks. The host-anchored form (`||host/path$redirect-rule=…`)
 * is joined to the one block rule that covers its URL
 * (scripts/redirect-rule-join.mjs). This form has no URL. What it stands on
 * is "whatever is blocked", and the only part of that which one rule can name
 * is the hosts a file blocks OUTRIGHT — a bare `||host^` filter, which the
 * build writes as an entry of a shared `requestDomains` rule:
 *
 *   { priority: 2,
 *     condition: { initiatorDomains: [the sites], resourceTypes: ['script'],
 *                  requestDomains: [every host this file blocks outright] },
 *     action: { type: 'redirect', redirect: { extensionPath: '/…/noop.js' } } }
 *
 * What makes that sound, and what it costs:
 *
 *   - It is derived from the rules of ONE ruleset file as that file was cut,
 *     and is written into that file. A redirect rule names a host only
 *     because a block rule beside it blocks every script request to that
 *     host, so it answers no request that nothing blocks, and when the file
 *     is switched off the two go together.
 *   - A block counts only if it is nothing but its host: no path, no site it
 *     is limited to or kept off, no method. It may name request types, if
 *     `script` is among them, and a party, which the redirect then carries. A
 *     request blocked by a filter with a path stays blocked and unanswered,
 *     as before.
 *   - It stands one band above a plain block, below every exception. A host
 *     that only an `$important` block blocks is left out: the band above that
 *     block has stand-ins of its own to keep clear of, for four hosts.
 *   - It must never take a request from a `$redirect=` stand-in. Its band is
 *     the band of every unranked stand-in, and DNR does not say which of two
 *     redirects of one priority answers (Chromium gives it to this rule: a
 *     rule without a urlFilter wins such a tie). There is no number between
 *     the blocks and the stand-ins to put it at, and the run-time compiler
 *     for the user's own filters is pinned to the same scale, so it keeps
 *     clear by what it names instead: the hosts of host-anchored stand-ins
 *     are left out of it, and so are the sites of site-scoped ones. A
 *     stand-in on every site that is not anchored on a host (`/prebid-ads.js`)
 *     cannot be kept clear of that way; the build writes that filter once
 *     more, for the joined sites and one band up, where its lists would have
 *     put it with a rank. See `standInsToYieldTo` in the build.
 *   - DNR has no way for two rules to share a list, so every group of filters
 *     repeats every file's hosts. That is the whole cost, and why the groups
 *     that ship are named one by one (`SHIPPED_SITE_GROUPS`).
 *   - Which lists the user has on is not known at build time. A site from a
 *     list that is off still gets its stand-ins while the file that blocks is
 *     on, as with the host-anchored join; a stand-in for a request that is
 *     blocked either way.
 *
 * Pure functions over plain data; no imports. `scripts/build-rules.mjs` sorts
 * the filters into groups, applies the join to each file, and writes the logs.
 */

/**
 * The groups whose join is built: request types, party, and the file served.
 *
 * A group is the filters that can share one rule per file: the same request
 * types, the same party option, the same stand-in, no rank and no
 * `$important`. Measured on the lists as vendored (2027-01, 28,960 rules and
 * 9.07 MB of rulesets before):
 *
 *   script, any party, noop.js — 153 filters, 433 sites.
 *     +29 rules, +2.53 MB of ruleset JSON (+0.87 MB gzipped).
 *
 * Every further group costs about as much again, whatever it serves: the next
 * three are xhr/nooptext (43 filters), image/1x1.gif (35) and third-party
 * script/noopjs (22), and twelve of the 22 groups have three filters or
 * fewer. They are left out on that number, not for any difficulty. A filter
 * of a group that is not here goes to its list's skip log, with this reason.
 */
export const SHIPPED_SITE_GROUPS = Object.freeze([
  Object.freeze({ types: Object.freeze(['script']), party: null, resource: 'noop.js' }),
]);

/** One string for what makes two filters shareable. */
export function siteGroupKey({ types, party, resource, ranked = false, important = false }) {
  return JSON.stringify([[...types].sort(), party, resource, ranked, important]);
}

const SHIPPED_KEYS = new Set(SHIPPED_SITE_GROUPS.map((group) => siteGroupKey(group)));

export const isShippedSiteGroup = (group) => SHIPPED_KEYS.has(siteGroupKey(group));

/**
 * The group a site-wide `$redirect-rule=` filter belongs to, or why it
 * belongs to none.
 *
 * @param {object} options  the filter's parsed options
 * @param {{ name: string } | null} resource  the stand-in its value names, resolved
 * @param {number} rank  the `:N` of its value
 * @returns {{ group: object } | { skip: string }}
 */
export function siteGroupOf(options, resource, rank) {
  if (resource === null) {
    return { skip: 'redirect-rule-site-unknown-resource: the stand-in it names is not a resource in src/shared/redirect-resources.js' };
  }
  if (options.excludedInitiatorDomains.length > 0) {
    return { skip: 'redirect-rule-site-excluded-site: a ~site in $domain= would need the join written once more for it' };
  }
  if (options.initiatorDomains.length === 0) {
    return { skip: 'redirect-rule-site-no-site: the filter names no site, and a stand-in for every blocked request everywhere is not a rule this build writes' };
  }
  if (options.requestDomains.length > 0 || options.excludedRequestDomains.length > 0
    || options.requestMethods.length > 0 || options.excludedRequestMethods.length > 0
    || options.responseHeaders.length > 0 || options.matchCase === true) {
    return { skip: 'redirect-rule-site-scope: $to=, $denyallow=, $method= or $header= on a site-wide redirect-rule is a group of its own, and not one that ships' };
  }
  const types = options.all ? [] : options.resourceTypes.filter((type) => !options.excludedResourceTypes.includes(type) && type !== 'main_frame');
  if (options.all || types.length === 0 || options.excludedResourceTypes.length > 0) {
    return { skip: 'redirect-rule-site-types: the filter has to name the request types it answers, and only those' };
  }
  return {
    group: {
      types: [...new Set(types)].sort(),
      party: options.thirdParty,
      resource: resource.name,
      // A negative rank is "lose to any other redirect": not the same filter
      // as an unranked one, and not a group that is built.
      ranked: rank === 0 ? false : (rank > 0 ? 'above' : 'below'),
      important: options.important === true,
    },
  };
}

const PARTIES = ['any', 'thirdParty', 'firstParty'];
const HOST_ONLY_KEYS = new Set(['requestDomains', 'resourceTypes', 'excludedResourceTypes', 'domainType']);
const BARE_HOST_KEYS = new Set(['urlFilter', 'isUrlFilterCaseSensitive', 'resourceTypes', 'excludedResourceTypes', 'domainType']);

/** Whether a DNR condition reaches every request of `types`. */
function reachesTypes(condition, types) {
  if (condition.resourceTypes !== undefined) return types.every((type) => condition.resourceTypes.includes(type));
  // With neither list a rule matches everything but a navigation.
  const excluded = condition.excludedResourceTypes ?? ['main_frame'];
  return types.every((type) => !excluded.includes(type));
}

/**
 * The hosts one ruleset file blocks outright for `types`, by band and party.
 *
 * @param {object[]} rules  the file's DNR rules, as they will be written
 * @param {object} options
 * @param {string[]} options.types  the request types the redirect answers
 * @param {(rule: object) => string|null} options.bareHostOf  the host of a
 *   rule that is a bare `||host^` and may be named in `requestDomains`
 *   (`mergeableHostOf` in the build), or null
 * @param {number[]} options.bands  the priorities a block may have
 * @returns {Array<{ priority: number, party: 'any'|'thirdParty'|'firstParty', hosts: string[] }>}
 *   one entry per band and party that has hosts, plain blocks first, in the
 *   order the hosts appear in the file. A host is left out where the entry
 *   already names one of its parents (a listed domain covers its
 *   subdomains), and out of a party's entry where the any-party entry of the
 *   same band covers it.
 */
export function hostsBlockedOutright(rules, { types, bareHostOf, bands }) {
  const buckets = new Map();
  const add = (priority, party, host) => {
    const key = `${priority} ${party}`;
    if (!buckets.has(key)) buckets.set(key, { priority, party, hosts: new Set() });
    buckets.get(key).hosts.add(host);
  };
  for (const rule of rules) {
    if (rule.action?.type !== 'block' || Object.keys(rule.action).length !== 1) continue;
    if (!bands.includes(rule.priority)) continue;
    const { condition } = rule;
    const keys = Object.keys(condition);
    const party = condition.domainType ?? 'any';
    if (condition.requestDomains !== undefined && keys.every((key) => HOST_ONLY_KEYS.has(key))) {
      if (!reachesTypes(condition, types)) continue;
      for (const host of condition.requestDomains) add(rule.priority, party, host);
    } else if (condition.urlFilter !== undefined && keys.every((key) => BARE_HOST_KEYS.has(key))) {
      if (!reachesTypes(condition, types)) continue;
      const host = bareHostOf(rule);
      if (host !== null) add(rule.priority, party, host);
    }
  }

  const coveredBy = (host, names) => {
    for (let dot = host.indexOf('.'); dot !== -1; dot = host.indexOf('.', dot + 1)) {
      if (names.has(host.slice(dot + 1))) return true;
    }
    return false;
  };
  const entries = [];
  for (const priority of [...bands].sort((a, b) => a - b)) {
    const any = buckets.get(`${priority} any`)?.hosts ?? new Set();
    for (const party of PARTIES) {
      const bucket = buckets.get(`${priority} ${party}`);
      if (!bucket) continue;
      const hosts = [...bucket.hosts].filter((host) => !coveredBy(host, bucket.hosts)
        && (party === 'any' || !(any.has(host) || coveredBy(host, any))));
      if (hosts.length > 0) entries.push({ priority, party, hosts });
    }
  }
  return entries;
}

/**
 * The party a redirect carries when a filter with party option `filterParty`
 * stands on a block of party `blockParty`: null for "any", `undefined` when
 * the two are about different requests.
 *
 * @param {'any'|'thirdParty'|'firstParty'} blockParty
 * @param {boolean|null} filterParty  the filter's own `$3p` / `$1p`
 * @returns {'thirdParty'|'firstParty'|null|undefined}
 */
export function joinDomainType(blockParty, filterParty) {
  const wanted = filterParty === null ? null : (filterParty ? 'thirdParty' : 'firstParty');
  if (blockParty === 'any') return wanted;
  // A filter for one party stands on blocks of that party, and on blocks of
  // any; a block for the other party is about other requests.
  if (wanted !== null && wanted !== blockParty) return undefined;
  return blockParty;
}

/**
 * Cut a list into as few parts as `max` allows, equal to within one: 10,001
 * hosts are 5,001 and 5,000, as a merged block's are.
 *
 * @template T
 * @param {T[]} list
 * @param {number} max
 * @returns {T[][]}
 */
export function equalParts(list, max) {
  const parts = Math.ceil(list.length / max);
  const smaller = Math.floor(list.length / parts);
  const larger = list.length % parts; // this many parts hold one more
  const cut = [];
  let start = 0;
  for (let part = 0; part < parts; part++) {
    const size = smaller + (part < larger ? 1 : 0);
    cut.push(list.slice(start, start + size));
    start += size;
  }
  return cut;
}

const EXCEPTION_HOST = /^\|\|([^/*?^:|]+)(.*)$/;

/**
 * The listed hosts a host-anchored exception pattern is about.
 *
 * `||host…` matches `host` and every name under it. So the exception reaches
 * a listed host ABOVE its own (its own, or the nearest parent that is listed:
 * the stand-in for that one covers the exception's host), and every listed
 * host BELOW its own, for which the exception's pattern is read with that
 * host in the place of its own.
 *
 * @param {string} pattern  an ABP pattern
 * @param {Set<string>} hosts  the hosts one redirect rule names
 * @returns {Array<{ host: string, pattern: string|null }>}  `pattern` is null
 *   where the exception applies as written, and its pattern re-anchored on
 *   `host` otherwise. Empty when the pattern names no host, or none listed.
 */
export function listedHostsFor(pattern, hosts) {
  const anchored = EXCEPTION_HOST.exec(pattern);
  if (!anchored) return [];
  const own = anchored[1].toLowerCase();
  const found = [];
  for (let host = own; ;) {
    if (hosts.has(host)) {
      found.push({ host, pattern: null });
      break;
    }
    const dot = host.indexOf('.');
    if (dot === -1) break;
    host = host.slice(dot + 1);
  }
  // Nothing is listed under a listed host (`hostsBlockedOutright`), so there
  // is something below only when nothing was found above.
  if (found.length === 0) {
    const below = `.${own}`;
    for (const host of hosts) {
      if (host.endsWith(below)) found.push({ host, pattern: `||${host}${anchored[2]}` });
    }
  }
  return found;
}
