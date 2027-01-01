/**
 * redirect-exceptions.mjs — "do not answer this one with a stand-in".
 *
 * uBO reads `@@||host/path$script,redirect-rule,domain=site` as: on `site`,
 * a request to that URL which is blocked stays blocked — the stand-in a
 * `$redirect=` filter would have served is withheld. The lists write these
 * for the sites a stand-in breaks.
 *
 * DNR has no such action, but it has an ordering: at EQUAL priority a block
 * beats a redirect. So for a redirect rule R and an exception E, a block rule
 * whose condition is the overlap of the two, at R's own priority, takes the
 * request away from R and leaves it blocked — which is what uBO does with it.
 * Because the block's condition is never wider than R's, it cannot block
 * anything R would not have redirected, and it loses to every allow R loses
 * to.
 *
 * The overlap is worked out syntactically, at build time, from the two
 * filters' texts. That is an approximation and it is deliberately one-sided:
 * one of the two has to be shown to match EVERY URL the other matches — the
 * narrower one is then the overlap — and where neither can be, nothing is
 * emitted and the redirect stands (the exception is reported as unmatched in
 * the skip log). A looser comparison is not safe in either direction: taken
 * wide on the exception's side it blocks a URL the redirect never matched,
 * which is a request no filter blocks.
 *
 * Pure functions over plain data; no imports. `scripts/build-rules.mjs`
 * prepares the exceptions (`prepareRedirectException`) and calls
 * `cancellationCondition` for each redirect rule it emits.
 */

// What ABP's `^` separator stands for: anything but a letter, a digit, or
// one of `_ - . %` — or the end of the URL.
const SEPARATOR = '(?:[^\\w\\-.%]|$)';

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Is this pattern text a `/regex/` literal? Those are compared by text only. */
const isRegexPattern = (pattern) => pattern.length > 1 && pattern.startsWith('/') && pattern.endsWith('/');

/** `*`, or nothing at all: the pattern that matches every URL. */
export const isMatchAllPattern = (pattern) => pattern === '' || pattern === '*';

/**
 * An ABP network pattern as a RegExp over a lower-cased URL, or null for a
 * `/regex/` literal. A trailing `*` says nothing and is dropped; a trailing
 * `^` is kept — `…/ads^` and `…/ads` are different filters, and `||ads.com^`
 * read without its `^` would match `ads.community.org`.
 */
const regExpCache = new Map();
function patternToRegExp(pattern) {
  if (!regExpCache.has(pattern)) regExpCache.set(pattern, compilePattern(pattern));
  return regExpCache.get(pattern);
}

function compilePattern(pattern) {
  if (isRegexPattern(pattern)) return null;
  let body = pattern.toLowerCase().replace(/\*+$/, '');
  let prefix = '';
  let suffix = '';
  if (body.startsWith('||')) {
    prefix = '^[a-z][a-z0-9+.-]*://(?:[^/?#]*\\.)?';
    body = body.slice(2);
  } else if (body.startsWith('|')) {
    prefix = '^';
    body = body.slice(1);
  }
  if (body.endsWith('|')) {
    suffix = '$';
    body = body.slice(0, -1);
  }
  const source = body.split('').map((ch) => {
    if (ch === '*') return '.*';
    if (ch === '^') return SEPARATOR;
    return escapeRegex(ch);
  }).join('');
  return new RegExp(prefix + source + suffix);
}

/** One URL `pattern` matches: `*` standing for `wildcard`, `^` for `separator`. */
function fillPattern(pattern, wildcard, separator) {
  let body = pattern.toLowerCase().replace(/\|$/, '');
  let url;
  if (body.startsWith('||')) {
    url = `https://${body.slice(2)}`;
  } else if (body.startsWith('|')) {
    url = body.slice(1);
  } else {
    // A plain substring can sit anywhere, on any host.
    body = body.startsWith('/') ? body : `/${body}`;
    url = `https://unrelated.invalid${body}`;
  }
  return url.replaceAll('*', wildcard).replaceAll('^', separator);
}

/**
 * Does `re` match EVERY URL `pattern` matches? Answered from sample URLs —
 * the ones that tell patterns apart at their edges: a wildcard standing for
 * two different texts, each separator as a slash and as a `?`, a trailing
 * separator as the end of the URL too, and — unless the pattern is anchored
 * at its end — each of those again with more URL after it, since a pattern
 * that does not end the URL matches every continuation of what it matched.
 */
function matchesAllOf(re, pattern) {
  if (isRegexPattern(pattern) || isMatchAllPattern(pattern)) return false;
  const text = pattern.replace(/\*+$/, '');
  const open = !text.endsWith('|');
  const wildcards = text.includes('*') ? ['aa', 'zz9'] : [''];
  // `||host…` matches on any scheme and on any subdomain of the host, so each
  // sample is tried the other way round as well.
  const origins = text.startsWith('||')
    ? [(url) => url, (url) => url.replace(/^https:\/\//, 'http://x7.')]
    : [(url) => url];
  for (const wildcard of wildcards) {
    const samples = [fillPattern(text, wildcard, '/'), fillPattern(text, wildcard, '?')];
    const ends = text.endsWith('^') ? [fillPattern(text.slice(0, -1), wildcard, '/')] : [];
    for (const onOrigin of origins) {
      for (const sample of samples) {
        const url = onOrigin(sample);
        if (!re.test(url)) return false;
        if (open && !re.test(`${url}q7`)) return false;
      }
      for (const sample of ends) {
        if (!re.test(onOrigin(sample))) return false;
      }
    }
  }
  return true;
}

/**
 * Does pattern `a` match every URL pattern `b` matches?
 *
 * Answered from the texts alone, and "no" whenever it cannot be shown:
 *  - `a` matches everything;
 *  - the two are the same text (a trailing `*` aside);
 *  - `a`, as a regular expression, matches the URLs `b` is built around,
 *    at their edges as well (see `matchesAllOf`).
 *
 * Both callers act on the answer for every URL `b` matches — one rewrites
 * those requests on the strength of `a` blocking them, the other blocks them
 * on the strength of `a` redirecting them — so there is no looser mode: a
 * trailing `^` counts, and `…/ads^` does not cover `…/ads`.
 */
export function patternCovers(a, b) {
  if (isMatchAllPattern(a)) return true;
  if (isMatchAllPattern(b)) return false;
  const trim = (p) => p.toLowerCase().replace(/\*+$/, '');
  if (trim(a) === trim(b)) return true;
  const re = patternToRegExp(a);
  if (!re) return false;
  return matchesAllOf(re, b.toLowerCase());
}

/** Is `host` the domain `domain` or one of its subdomains? */
const hostWithin = (host, domain) => host === domain || host.endsWith(`.${domain}`);

/**
 * The hosts both lists agree on, where either list may name a parent of an
 * entry in the other. `null` means "no constraint" on that side.
 */
function intersectDomains(ruleDomains, exceptionDomains) {
  if (!ruleDomains) return exceptionDomains;
  if (!exceptionDomains) return ruleDomains;
  const out = [];
  for (const domain of exceptionDomains) {
    if (ruleDomains.some((r) => hostWithin(domain, r)) && !out.includes(domain)) out.push(domain);
  }
  for (const domain of ruleDomains) {
    if (exceptionDomains.some((e) => hostWithin(domain, e)) && !out.includes(domain)) out.push(domain);
  }
  return out;
}

/**
 * `||host…` → the host text, when the host is spelled out in full and ends
 * there (at `/`, `^`, `?`, `:`, `|` or the end of the pattern); null for any
 * other pattern. Remembered per pattern.
 */
const anchoredHosts = new Map();
function anchoredHostOf(pattern) {
  let host = anchoredHosts.get(pattern);
  if (host === undefined) {
    const match = /^\|\|([a-z0-9.-]+)(?:[/^?:|]|$)/i.exec(pattern);
    host = match ? match[1].toLowerCase() : null;
    anchoredHosts.set(pattern, host);
  }
  return host;
}

/** Could a filter anchored on host text `a` match a URL on host `b`? Only from the start of a label. */
const hostStartsLabelOf = (a, b) => b.startsWith(a) || b.includes(`.${a}`);

/**
 * Can these two patterns have a URL in common — as far as their hosts say?
 *
 * A corpus pairs every redirect with every exception, and nearly all of
 * those pairs are two filters anchored on two unrelated hosts. For one to
 * cover the other (with or without a trailing `^` added to either), the
 * covering filter's host text has to sit at a label boundary of the other's:
 * `example.com` in `cdn.example.com`, or `ads.com` at the start of
 * `ads.community.org`. Where neither does, the answer is no, and it costs two
 * string searches instead of four pattern comparisons.
 *
 * True — "compare them properly" — whenever a host is not spelled out.
 */
export function hostsCanOverlap(a, b) {
  const hostA = anchoredHostOf(a);
  if (hostA === null) return true;
  const hostB = anchoredHostOf(b);
  if (hostB === null) return true;
  return hostStartsLabelOf(hostA, hostB) || hostStartsLabelOf(hostB, hostA);
}

/** Does a pattern stop at its last character, with no `^`, `|` or `*` to say what may follow? */
const endsOpen = (pattern) => !/[\^|*]$/.test(pattern);

/**
 * The URLs a redirect's filter and an exception have in common, as the URL
 * condition of the block rule: `{ urlFilter: null }` when the exception is at
 * least as wide (the rule's own condition stands), `{ urlFilter }` when the
 * overlap is narrower than the rule and can be written as a `urlFilter`,
 * null when no overlap can be shown.
 *
 * One of the two has to match every URL of the other (`patternCovers`), with
 * one allowance. Lists write the same script as `…/lib.js` in one filter and
 * `…/lib.js^` in another, and then neither covers the other: the first also
 * matches `…/lib.json`, the second does not. The open one ended in a
 * separator is a pattern inside both, and that is the overlap.
 */
function computeUrlOverlap(rulePattern, ruleUrlFilter, exception) {
  if (patternCovers(exception.pattern, rulePattern)) return { urlFilter: null };
  if (exception.urlFilter) {
    if (patternCovers(rulePattern, exception.pattern)) return { urlFilter: exception.urlFilter };
    if (endsOpen(exception.pattern) && patternCovers(rulePattern, `${exception.pattern}^`)) {
      return { urlFilter: `${exception.urlFilter}^` };
    }
  }
  if (ruleUrlFilter && endsOpen(rulePattern) && patternCovers(exception.pattern, `${rulePattern}^`)) {
    return { urlFilter: `${ruleUrlFilter}^` };
  }
  return null;
}

/** `computeUrlOverlap`, remembered per pair of filters — lists repeat both. */
const overlapCache = new Map();
function urlOverlap(rule, exception) {
  if (!hostsCanOverlap(rule.pattern, exception.pattern)) return null;
  const ruleUrlFilter = rule.condition.urlFilter ?? null;
  const key = `${rule.pattern}\n${ruleUrlFilter ?? ''}\n${exception.pattern}\n${exception.urlFilter ?? ''}`;
  let overlap = overlapCache.get(key);
  if (overlap === undefined) {
    overlap = computeUrlOverlap(rule.pattern, ruleUrlFilter, exception);
    overlapCache.set(key, overlap);
  }
  return overlap;
}

const nonEmpty = (list) => (Array.isArray(list) && list.length > 0 ? list : null);
const union = (a = [], b = []) => [...new Set([...a, ...b])];

/**
 * The condition of the block rule that withholds redirect rule `rule` where
 * exception `exception` applies, or null when the two do not overlap (or the
 * overlap cannot be written as one DNR condition).
 *
 * @param {object} rule       `{ condition, pattern, resourceName, important }`
 *   — the DNR condition just emitted for a redirect, the filter's own ABP
 *   pattern, and the canonical name of the resource it serves.
 * @param {object} exception  as returned by `prepareRedirectException`:
 *   `{ pattern, urlFilter, resourceName, types, excludedTypes, thirdParty,
 *      initiatorDomains, excludedInitiatorDomains, requestDomains,
 *      excludedRequestDomains, requestMethods, excludedRequestMethods }`,
 *   lists null when the exception does not constrain that side.
 */
export function cancellationCondition(rule, exception) {
  // An $important redirect is not undone by an ordinary exception.
  if (rule.important) return null;
  // `redirect-rule=<name>` excepts that resource only; a bare `redirect-rule`
  // excepts them all.
  if (exception.resourceName !== null && exception.resourceName !== rule.resourceName) return null;

  // --- URL ----------------------------------------------------------------
  // Decided before anything is copied: nearly every pair of filters is about
  // different URLs, and this runs for each redirect against each exception.
  const overlap = urlOverlap(rule, exception);
  if (overlap === null) return null;
  const condition = structuredClone(rule.condition);
  if (overlap.urlFilter !== null) {
    delete condition.regexFilter;
    condition.urlFilter = overlap.urlFilter;
  }

  // --- request types ------------------------------------------------------
  if (exception.types) {
    const wanted = exception.types;
    let types;
    if (condition.resourceTypes) {
      types = condition.resourceTypes.filter((t) => wanted.includes(t));
    } else {
      const excluded = condition.excludedResourceTypes ?? [];
      types = wanted.filter((t) => t !== 'main_frame' && !excluded.includes(t));
    }
    if (types.length === 0) return null;
    condition.resourceTypes = types;
    delete condition.excludedResourceTypes;
  } else if (exception.excludedTypes) {
    if (condition.resourceTypes) {
      const types = condition.resourceTypes.filter((t) => !exception.excludedTypes.includes(t));
      if (types.length === 0) return null;
      condition.resourceTypes = types;
    } else {
      condition.excludedResourceTypes = union(condition.excludedResourceTypes, exception.excludedTypes);
    }
  }

  // --- first/third party ----------------------------------------------------
  if (exception.thirdParty !== null) {
    const wanted = exception.thirdParty ? 'thirdParty' : 'firstParty';
    if (condition.domainType && condition.domainType !== wanted) return null;
    condition.domainType = wanted;
  }

  // --- where the request comes from, and where it goes ------------------------
  for (const [field, excludedField] of [
    ['initiatorDomains', 'excludedInitiatorDomains'],
    ['requestDomains', 'excludedRequestDomains'],
  ]) {
    const excluded = union(condition[excludedField], exception[excludedField] ?? []);
    let domains = intersectDomains(nonEmpty(condition[field]), exception[field]);
    if (domains) {
      // An entry both named and excluded is excluded; do not ship it.
      domains = domains.filter((d) => !excluded.some((x) => hostWithin(d, x)));
      if (domains.length === 0) return null;
      condition[field] = domains;
    }
    if (excluded.length > 0) condition[excludedField] = excluded;
  }

  // --- methods ----------------------------------------------------------------
  if (exception.requestMethods) {
    const methods = condition.requestMethods
      ? condition.requestMethods.filter((m) => exception.requestMethods.includes(m))
      : exception.requestMethods;
    if (methods.length === 0) return null;
    condition.requestMethods = [...methods];
    if (condition.excludedRequestMethods) {
      condition.requestMethods = condition.requestMethods.filter((m) => !condition.excludedRequestMethods.includes(m));
      if (condition.requestMethods.length === 0) return null;
      delete condition.excludedRequestMethods;
    }
  }
  if (exception.excludedRequestMethods) {
    if (condition.requestMethods) {
      condition.requestMethods = condition.requestMethods.filter((m) => !exception.excludedRequestMethods.includes(m));
      if (condition.requestMethods.length === 0) return null;
    } else {
      condition.excludedRequestMethods = union(condition.excludedRequestMethods, exception.excludedRequestMethods);
    }
  }

  return condition;
}
