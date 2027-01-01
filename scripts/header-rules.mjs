/**
 * header-rules.mjs — filters that add a response header to a document.
 *
 * Some options do not block a request. Where they match a page or a frame,
 * uBO sends the document on with one more header:
 *
 *   $csp=<policy>          one more `Content-Security-Policy`. A browser
 *                          enforces every policy it is given, so this can
 *                          only take away.
 *   $inline-script         not a policy the list writes but a request type:
 *                          "the scripts written into the document". uBO turns
 *                          it into a policy that lets scripts load from
 *                          anywhere and refuses the inline ones.
 *   $inline-font           the same for fonts that are not fetched.
 *
 * declarativeNetRequest has the action for it: `modifyHeaders` with an
 * `append` to a response header. Chrome restricts `append` to a list of names
 * for REQUEST headers only, and applies a header rule when the request was not
 * blocked or redirected and no matching `allow`/`allowAllRequests` rule has
 * the same or a higher priority
 * (https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest
 * — "Rule evaluation" and "Header modification"). The rules therefore sit in
 * the block band: an allowlisted site and a `@@…$document` exception keep the
 * document clear of them, which is what they do in uBO.
 *
 * Who "the page" is, is a different DNR field for a page and for a frame:
 *
 *   - `domain=` on a `$csp=` filter is the document the request belongs to.
 *     For a page that is the page itself, so the sites are `requestDomains`
 *     and a party option says nothing (a page is first-party to itself). For
 *     a frame it is the document that embeds it: `initiatorDomains`.
 *   - `$inline-script` is about the document the scripts are in, page or
 *     frame, so there the sites are the document's own host in both cases.
 *
 * So a filter is compiled one frame type at a time — a "half" below — and two
 * halves that ended up saying the same thing are written as one rule.
 *
 * Exceptions (`@@…$csp`, with a policy or without) cannot be rules. An `allow`
 * that beats a header rule beats every block of its band too, and would
 * switch blocking off where the list only asked for no injected policy. They
 * are applied here instead, at build time, by taking what they name out of
 * the rules they can meet: hosts into `excludedRequestDomains`, embedding
 * sites into `excludedInitiatorDomains`. DNR cannot leave out a path, so an
 * exception with one is applied to its whole host ("widened") and the build
 * reports it. Every such imprecision is on the side of injecting less.
 *
 * `$permissions=` is the fourth such option in uBO (one more
 * `Permissions-Policy`), and it is NOT converted. Appending is only safe for a
 * header whose every line the browser enforces. Blink reads all the
 * `Permissions-Policy` lines of a response as ONE dictionary, in which the
 * last member of a name wins: an appended `camera=*` would relax a site's own
 * `camera=()`, and an appended value that is not a valid structured field
 * (`camera=(a,b)`) makes the browser drop the header whole, the site's own
 * lines included. The option is read off the line so that it can be refused
 * under its own name (`PERMISSIONS_REFUSED`).
 *
 * Pure functions over plain data; no imports. `scripts/build-rules.mjs` reads
 * the lines, resolves their scopes, numbers the rules and writes the logs.
 */

/**
 * Where the compiler starts numbering header rules.
 *
 * The service worker's statistics know what a matched rule did from its id
 * alone: below 1,000,000 it blocked, from there on it was an exception. A
 * header rule is neither, and one counted as a block would add to the badge
 * on every page load of the sites these filters name.
 * Keep in step with the listener in src/background/service-worker.js.
 */
export const HEADER_RULE_ID_START = 2_000_000;

/** The response header each kind of filter appends to. */
export const HEADER_OF_KIND = Object.freeze({
  csp: 'content-security-policy',
  'inline-script': 'content-security-policy',
  'inline-font': 'content-security-policy',
});

/** Why a line with `$permissions=` is skipped, filter or exception. */
export const PERMISSIONS_REFUSED = 'permissions-modifier: not converted — a browser reads every Permissions-Policy line of a response as one dictionary '
  + 'whose last member wins, so an appended directive can relax the site\'s own, and one it cannot parse drops the whole header';

/**
 * The policy that stands for each "inline" request type.
 *
 * `*` does not cover `data:` and `blob:`, which is the point for fonts and
 * has to be undone for scripts: what is refused there is the script written
 * into the page, not the one loaded from a `blob:` URL, and not `eval`.
 */
export const INLINE_POLICIES = Object.freeze({
  'inline-script': "script-src * 'unsafe-eval' blob: data:",
  'inline-font': 'font-src *',
});

/** The kinds whose document is the one the request IS, for a frame too. */
const OWN_DOCUMENT_KINDS = new Set(['inline-script']);

export const isOwnDocumentKind = (kind) => OWN_DOCUMENT_KINDS.has(kind);

// ---------------------------------------------------------------------------
// Reading the option off the line
// ---------------------------------------------------------------------------

const HEADER_OPTION = /(?:^|,)(csp|permissions)(?:=|(?=,|$))/;
// A comma ends the value only where an option starts behind it: the same
// test the build applies to find where a line's options start.
// Whatever its case: a name the parser does not know has to reach the parser,
// which refuses the line, and not be read as more of the policy.
const NEXT_OPTION = /,(?=~?(?:[13]p|[a-z][a-z0-9-]*)(?:[=,]|$))/i;

/**
 * Take `csp[=…]` or `permissions=…` out of an option string.
 *
 * A policy holds spaces, semicolons and sometimes commas, so it cannot be
 * found by splitting the options at commas: its value runs to the next comma
 * that is followed by an option name, or to the end.
 *
 * @param {string} optionsStr what follows the `$` of a filter
 * @returns {{ rest: string, option: null | { name: 'csp'|'permissions', value: string|null, repeated: boolean } }}
 *   `rest` is the other options, ready for the ordinary parser. `value` is
 *   null when the option was written without one (`@@…$csp`). `repeated`
 *   says the line has a second such option, which no filter means.
 */
export function takeHeaderOption(optionsStr) {
  const found = HEADER_OPTION.exec(optionsStr);
  if (!found) return { rest: optionsStr, option: null };
  const nameStart = found.index + (optionsStr[found.index] === ',' ? 1 : 0);
  const nameEnd = nameStart + found[1].length;
  let value = null;
  let end = nameEnd;
  if (optionsStr[nameEnd] === '=') {
    const tail = optionsStr.slice(nameEnd + 1);
    const stop = NEXT_OPTION.exec(tail);
    const raw = stop ? tail.slice(0, stop.index) : tail;
    value = raw.trim();
    end = nameEnd + 1 + raw.length;
  }
  const before = optionsStr.slice(0, nameStart).replace(/,$/, '');
  const after = optionsStr.slice(end).replace(/^,/, '');
  const rest = [before, after].filter((part) => part !== '').join(',');
  return { rest, option: { name: found[1], value, repeated: HEADER_OPTION.test(rest) } };
}

/**
 * Why a policy cannot be written into a header rule, or null when it can.
 *
 * @param {string|null} value  what the line wrote after `csp=`
 */
export function headerValueProblem(value) {
  if (value === null || value === '') return 'the option has no value';
  // Chrome refuses a ruleset for one header value it cannot send.
  if (!/^[\x20-\x7E]+$/.test(value)) return 'the value is not printable ASCII';
  // A reporting directive in an injected policy would post the address of
  // every page the filter matches to a host the list names. Directive names
  // are matched without regard to case, as a browser reads them.
  if (/(?:^|[;,])\s*report-(?:uri|to)\b/i.test(value)) return 'the policy names a reporting endpoint';
  return null;
}

// ---------------------------------------------------------------------------
// Hosts and lists of them
// ---------------------------------------------------------------------------

const isUnder = (name, domain) => name === domain || name.endsWith(`.${domain}`);
const underAny = (name, domains) => domains.some((domain) => isUnder(name, domain));
const related = (a, b) => isUnder(a, b) || isUnder(b, a);
const union = (a, b) => [...new Set([...(a ?? []), ...b])];

/**
 * The hosts under an entry of both lists, as a list; null stands for "any
 * host". Each list means "this name or a subdomain of it", so two entries
 * share hosts only where one is under the other, and then the lower one is
 * what they share.
 */
function meet(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  const shared = [];
  for (const x of a) {
    for (const y of b) {
      if (!related(x, y)) continue;
      const lower = isUnder(x, y) ? x : y;
      if (!shared.includes(lower)) shared.push(lower);
    }
  }
  return shared;
}

const HOST_ANCHORED = /^\|\|([^/*?^:|]+)(.*)$/;
const HOSTNAME = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/;

/**
 * What a filter pattern says about the host of the requests it matches.
 *
 *   { kind: 'any' }      `*`, or nothing: every URL.
 *   { kind: 'host', host, whole }
 *                        `||host` followed by something that ends a host in a
 *                        URL. Every request it matches is to `host` or below.
 *                        `whole` when that is all the pattern says (`||host^`).
 *   { kind: 'unknown' }  anything else: a wildcard in the host (`||name.*`), a
 *                        host that goes on (`||name.`), a path, a regex.
 */
export function hostOfPattern(pattern) {
  if (pattern === '' || pattern === '*') return { kind: 'any' };
  const anchored = HOST_ANCHORED.exec(pattern);
  if (!anchored) return { kind: 'unknown' };
  const host = anchored[1].toLowerCase();
  const rest = anchored[2];
  if (!HOSTNAME.test(host) || rest === '' || !'^/:'.includes(rest[0])) return { kind: 'unknown' };
  return { kind: 'host', host, whole: rest === '^' };
}

// ---------------------------------------------------------------------------
// A filter, one frame type at a time
// ---------------------------------------------------------------------------

/**
 * @typedef {object} Half  one frame type of one header filter
 * @property {'main_frame'|'sub_frame'} type
 * @property {string|null} host  the host every request it matches is on or
 *   under, when the pattern says so (`hostOfPattern`)
 * @property {object} condition  its DNR condition, without `resourceTypes`
 */

/**
 * A filter's condition for a document that is its own context: a page, or
 * any document for `$inline-script`. The sites of `domain=` are the request's
 * own host there, and a party option has nothing to compare.
 */
function asOwnDocument(condition, host) {
  const { domainType, initiatorDomains, excludedInitiatorDomains, ...own } = condition;
  if (domainType === 'thirdParty') {
    return { reason: 'a document is never third-party to itself' };
  }
  if (initiatorDomains === undefined && excludedInitiatorDomains === undefined) return { condition: own };
  if (own.requestDomains !== undefined || own.excludedRequestDomains !== undefined) {
    // Both would have to go into the one pair of lists DNR has for the
    // request's host, where the longer entry decides and not the stricter.
    return { reason: '$domain= and $to= both name the document itself, and DNR has one list for it' };
  }
  if (initiatorDomains !== undefined) {
    if (host !== null && !initiatorDomains.some((site) => related(site, host))) {
      return { reason: 'the host in the pattern is not one of the sites in $domain=' };
    }
    own.requestDomains = [...initiatorDomains];
  }
  if (excludedInitiatorDomains !== undefined) own.excludedRequestDomains = [...excludedInitiatorDomains];
  return { condition: own };
}

/**
 * Split a filter into its halves.
 *
 * @param {object} filter
 * @param {object} filter.condition  the filter's DNR condition as the
 *   compiler writes it for a request from a page, without `resourceTypes`
 * @param {string} filter.pattern  the filter's pattern, as written
 * @param {string} filter.kind
 * @param {Array<'main_frame'|'sub_frame'>} filter.frameTypes
 * @returns {{ halves: Half[], reasons: string[] }}  `reasons` says why a
 *   frame type the filter names has no half
 */
export function frameHalves({ condition, pattern, kind, frameTypes }) {
  const where = hostOfPattern(pattern);
  const host = where.kind === 'host' ? where.host : null;
  const halves = [];
  const reasons = [];
  for (const type of frameTypes) {
    if (type === 'sub_frame' && !isOwnDocumentKind(kind)) {
      halves.push({ type, host, condition: structuredClone(condition) });
      continue;
    }
    const own = asOwnDocument(condition, host);
    if (own.reason) reasons.push(own.reason);
    else halves.push({ type, host, condition: own.condition });
  }
  return { halves, reasons };
}

/**
 * The same for an exception: per frame type, the request hosts and the
 * embedding sites it names. `hosts`/`sites` null means "any".
 *
 * @param {object} exception
 * @param {string} exception.pattern
 * @param {string} exception.kind
 * @param {Array<'main_frame'|'sub_frame'>} exception.frameTypes
 * @param {string[]|null} exception.sites  `domain=`
 * @param {string[]|null} exception.to  `to=`
 * @param {boolean|null} exception.thirdParty
 * @returns {{ unusable: string } | { halves: Array<{ type: string, hosts: string[]|null, sites: string[]|null, widened: boolean }> }}
 */
export function exceptionHalves({ pattern, kind, frameTypes, sites, to, thirdParty }) {
  const where = hostOfPattern(pattern);
  if (where.kind === 'unknown') {
    return { unusable: 'the pattern is not a whole host, or a host and a path: there is no host to leave out of a rule' };
  }
  const patternHosts = where.kind === 'host' ? [where.host] : null;
  const pathLost = where.kind === 'host' && !where.whole;
  const halves = [];
  for (const type of frameTypes) {
    const ownDocument = type === 'main_frame' || isOwnDocumentKind(kind);
    // A document is first-party to itself: a third-party exception is not about it.
    if (ownDocument && thirdParty === true) continue;
    let hosts = meet(patternHosts, to);
    let embeddedIn = sites;
    if (ownDocument) {
      hosts = meet(hosts, sites);
      embeddedIn = null;
    }
    if (hosts !== null && hosts.length === 0) continue; // it names no request at all
    halves.push({
      type,
      hosts,
      sites: embeddedIn,
      // The party of a frame is one more thing an exclusion list cannot say.
      widened: pathLost || (!ownDocument && thirdParty !== null),
    });
  }
  return { halves };
}

/** The lists a half's request host has to be under one entry of, each. */
function requestConstraints(half) {
  const lists = [];
  if (half.host !== null) lists.push([half.host]);
  if (half.condition.requestDomains !== undefined) lists.push(half.condition.requestDomains);
  return lists;
}

/**
 * Take `names` out of one pair of a condition's domain lists.
 *
 * Chromium lets the LONGER of two matching entries decide between the
 * included and the excluded list, and the excluded one only on a tie. An
 * exclusion therefore takes a host out only from under a shorter included
 * entry: an included entry that is itself under one of `names` has to go.
 *
 * @returns {null | { included: string[]|undefined, excluded: string[]|undefined, changed: boolean }}
 *   null when nothing is left for the rule to match
 */
function takeOut(included, excluded, names, alsoUnder = null) {
  if (alsoUnder !== null && underAny(alsoUnder, names)) return null;
  let kept = included;
  if (included !== undefined) {
    kept = included.filter((name) => !underAny(name, names));
    if (kept.length === 0) return null;
  }
  // Only what the rule can still reach needs naming.
  const reachable = names.filter((name) => (alsoUnder === null || isUnder(name, alsoUnder))
    && (kept === undefined || underAny(name, kept))
    && !(excluded ?? []).some((out) => isUnder(name, out)));
  return {
    included: kept,
    excluded: reachable.length > 0 ? union(excluded, reachable) : excluded,
    changed: reachable.length > 0 || (included !== undefined && kept.length !== included.length),
  };
}

const withLists = (condition, includedKey, excludedKey, { included, excluded }) => {
  const next = { ...condition };
  if (included === undefined) delete next[includedKey]; else next[includedKey] = included;
  if (excluded === undefined) delete next[excludedKey]; else next[excludedKey] = excluded;
  return next;
};

/**
 * Apply one exception to one half of a filter.
 *
 * @param {Half} half
 * @param {{ hosts: string[]|null, sites: string[]|null, widened: boolean }} exception
 *   the exception's half for the same frame type
 * @returns {{ effect: 'none' } | { effect: 'removed'|'narrowed', half: Half|null, widened: boolean }}
 */
export function narrowHalf(half, exception) {
  const { condition } = half;
  const constraints = requestConstraints(half);
  // Can they meet at all? "No" only where it is certain.
  if (exception.hosts !== null
    && constraints.some((list) => !list.some((name) => exception.hosts.some((host) => related(name, host))))) {
    return { effect: 'none' };
  }
  if (exception.sites !== null && condition.initiatorDomains !== undefined
    && !condition.initiatorDomains.some((name) => exception.sites.some((site) => related(name, site)))) {
    return { effect: 'none' };
  }

  if (exception.hosts === null && exception.sites === null) {
    return { effect: 'removed', half: null, widened: exception.widened };
  }

  // Which list to cut. An exception that names hosts AND sites is "these
  // hosts, on these sites"; an exclusion list can say one of the two. That is
  // exact when the other is already all the rule has: every site the rule
  // names is one of the exception's, or every host it reaches is.
  let cutSites = exception.hosts === null;
  let widened = exception.widened;
  if (exception.hosts !== null && exception.sites !== null) {
    const onlyTheseSites = condition.initiatorDomains !== undefined
      && condition.initiatorDomains.every((name) => underAny(name, exception.sites));
    const onlyTheseHosts = constraints.some((list) => list.every((name) => underAny(name, exception.hosts)));
    if (!onlyTheseSites && onlyTheseHosts) cutSites = true;
    else if (!onlyTheseSites) widened = true;
  }

  const cut = cutSites
    ? takeOut(condition.initiatorDomains, condition.excludedInitiatorDomains, exception.sites)
    : takeOut(condition.requestDomains, condition.excludedRequestDomains, exception.hosts, half.host);
  if (cut === null) return { effect: 'removed', half: null, widened };
  if (!cut.changed) return { effect: 'none' };
  const next = cutSites
    ? withLists(condition, 'initiatorDomains', 'excludedInitiatorDomains', cut)
    : withLists(condition, 'requestDomains', 'excludedRequestDomains', cut);
  return { effect: 'narrowed', half: { ...half, condition: next }, widened };
}

/**
 * The DNR conditions a filter's halves are written as: one for both frame
 * types where the two say the same, the page first otherwise.
 *
 * @param {Half[]} halves
 * @returns {object[]}
 */
export function conditionsOf(halves) {
  const ordered = [...halves].sort((a, b) => (a.type === b.type ? 0 : a.type === 'main_frame' ? -1 : 1));
  const conditions = [];
  const byText = new Map();
  for (const half of ordered) {
    const { urlFilter, regexFilter, isUrlFilterCaseSensitive, ...rest } = half.condition;
    // Case says something about a pattern only.
    const pattern = urlFilter !== undefined || regexFilter !== undefined
      ? { ...(urlFilter !== undefined && { urlFilter }), ...(regexFilter !== undefined && { regexFilter }), isUrlFilterCaseSensitive: isUrlFilterCaseSensitive === true }
      : {};
    const text = JSON.stringify([pattern, rest]);
    const same = byText.get(text);
    if (same) {
      same.resourceTypes.push(half.type);
      continue;
    }
    const written = { ...pattern, resourceTypes: [half.type], ...rest };
    byText.set(text, written);
    conditions.push(written);
  }
  return conditions;
}
