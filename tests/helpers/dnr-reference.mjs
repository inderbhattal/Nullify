/**
 * A reference matcher for declarativeNetRequest rules, for tests.
 *
 * Chrome is not here to ask, so a test that wants to know what a set of
 * compiled rules does to a request asks this instead. It implements what
 * Chrome documents and nothing cleverer, so that it can be read against
 * https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest :
 *
 *   - `urlFilter`: `||` anchors at the start of a label of the host, `|` at
 *     either end of the URL, `*` is any run of characters, and `^` is a
 *     separator, "anything except a letter, a digit, or one of `_`, `-`, `.`,
 *     or `%`", or the end of the URL. Case-insensitive unless
 *     `isUrlFilterCaseSensitive` is true.
 *   - `requestDomains` / `initiatorDomains` and their `excluded…` forms: a
 *     listed domain matches itself and its subdomains. The request's host is
 *     compared with a trailing dot taken off, as Chromium does (its own test
 *     has `domain.com` matching `http://domain.com.`). Where a host is under
 *     an entry of both lists, see `domainListsMatch`: this is the one place
 *     where the documentation is not what Chrome does.
 *   - `resourceTypes` / `excludedResourceTypes`: with neither, every type but
 *     `main_frame`; with only the excluded list, every type not in it.
 *   - `domainType`, `requestMethods` / `excludedRequestMethods`.
 *   - The rule with the highest priority decides; at equal priority
 *     allow, allowAllRequests, block, upgradeScheme, redirect, in that order.
 *   - Two rules that are still level (two redirects of one priority, say):
 *     the documentation says the order is not standardised and "can change
 *     between runs or browser versions". Chrome does have one, and tests
 *     that ask what the shipped rules do must get Chrome's answer, so it is
 *     followed here; see `chromiumChoice`. Where even Chromium's code leaves
 *     it open and the two rules would do different things, `decidingRule`
 *     throws instead of choosing.
 *
 *   - `modifyHeaders` rules decide nothing and are "handled later"
 *     (`headerActions`): if the request was not blocked or redirected, every
 *     matching one applies whose priority is higher than that of any matching
 *     `allow` or `allowAllRequests` rule. Modelled for response headers that
 *     are appended to, which is all the build writes.
 *
 * Left out on purpose: response-header conditions, tab ids, header rules that
 * set or remove, and what `allowAllRequests` does to the rest of its frame. A
 * rule that needs one of them makes this throw instead of answer.
 */

export const RESOURCE_TYPES = Object.freeze([
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport',
  'webbundle', 'other',
]);

const ACTION_ORDER = ['allow', 'allowAllRequests', 'block', 'upgradeScheme', 'redirect'];
const SEPARATOR = '(?:[^a-zA-Z0-9_.%-]|$)';
const patterns = new Map();

function urlFilterPattern(urlFilter, caseSensitive) {
  const key = `${caseSensitive ? 1 : 0}${urlFilter}`;
  let pattern = patterns.get(key);
  if (pattern) return pattern;
  let body = urlFilter;
  let head = '';
  let tail = '';
  if (body.startsWith('||')) {
    head = '^[a-z][a-z0-9+.-]*://(?:[^/?#:]*\\.)?';
    body = body.slice(2);
  } else if (body.startsWith('|')) {
    head = '^';
    body = body.slice(1);
  }
  if (body.endsWith('|')) {
    tail = '$';
    body = body.slice(0, -1);
  }
  const source = body
    .replace(/[.+?${}()[\]\\|]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\^/g, SEPARATOR);
  pattern = new RegExp(head + source + tail, caseSensitive ? '' : 'i');
  patterns.set(key, pattern);
  return pattern;
}

/**
 * A URL as the matcher sees it: its text without credentials, which are not
 * part of the host, and its host without the root dot.
 */
const parsedUrls = new Map();
function parsedUrl(url) {
  let parsed = parsedUrls.get(url);
  if (!parsed) {
    const { protocol, host, hostname, pathname, search, hash } = new URL(url);
    parsed = { spec: `${protocol}//${host}${pathname}${search}${hash}`, host: hostname.replace(/\.+$/, '') };
    parsedUrls.set(url, parsed);
  }
  return parsed;
}
const specOf = (url) => parsedUrl(url).spec;
const hostOf = (url) => parsedUrl(url).host;

export function urlFilterMatches(urlFilter, url, { caseSensitive = false } = {}) {
  return urlFilterPattern(urlFilter, caseSensitive).test(specOf(url));
}

/** The length of the longest entry of `domains` that is `host` or a parent of it, or 0. */
function longestMatch(domains, host) {
  let longest = 0;
  for (const domain of domains) {
    if ((host === domain || host.endsWith(`.${domain}`)) && domain.length > longest) longest = domain.length;
  }
  return longest;
}

/**
 * Whether a host passes a rule's included and excluded lists of one kind
 * (`requestDomains` with `excludedRequestDomains`, or the initiator pair).
 *
 * The documentation says of each excluded list that it "takes precedence over"
 * the included one. Chromium does something else, and this follows Chromium
 * (`DoesHostMatchDomainLists` in components/url_pattern_index/
 * url_pattern_index.cc): the LONGER match wins, and the excluded list only on
 * a tie. Its own unit test has a rule with `domain.com`, `~a.domain.com` and
 * `b.a.domain.com` matching `b.a.domain.com` and not `a.domain.com`. The two
 * readings part only when an included entry is below an excluded one.
 *
 * With no included list every host is in, and any excluded entry above the
 * host takes it out.
 *
 * @param {string} host
 * @param {string[] | undefined} included
 * @param {string[] | undefined} excluded
 */
export function domainListsMatch(host, included, excluded) {
  const reach = included === undefined ? 1 : longestMatch(included, host);
  if (reach === 0) return false;
  return excluded === undefined || longestMatch(excluded, host) < reach;
}

/** Same site, for hosts whose registrable domain is their last two labels. */
function sameSite(a, b) {
  const site = (url) => hostOf(url).split('.').slice(-2).join('.');
  return site(a) === site(b);
}

const UNSUPPORTED_CONDITIONS = ['responseHeaders', 'excludedResponseHeaders', 'tabIds', 'excludedTabIds'];

/**
 * @param {object} rule  a DNR rule
 * @param {{ url: string, type?: string, initiator?: string, method?: string }} request
 */
export function ruleMatches(rule, request) {
  const condition = rule.condition ?? {};
  for (const key of UNSUPPORTED_CONDITIONS) {
    if (condition[key] !== undefined) throw new Error(`dnr-reference: ${key} is not modelled`);
  }
  const { url, type = 'script', initiator = null, method = 'get' } = request;

  if (condition.resourceTypes !== undefined) {
    if (!condition.resourceTypes.includes(type)) return false;
  } else if (condition.excludedResourceTypes !== undefined) {
    if (condition.excludedResourceTypes.includes(type)) return false;
  } else if (type === 'main_frame') {
    return false;
  }

  if (condition.requestMethods !== undefined && !condition.requestMethods.includes(method)) return false;
  if (condition.excludedRequestMethods?.includes(method)) return false;

  if (condition.urlFilter !== undefined
    && !urlFilterMatches(condition.urlFilter, url, { caseSensitive: condition.isUrlFilterCaseSensitive === true })) return false;
  if (condition.regexFilter !== undefined) {
    const flags = condition.isUrlFilterCaseSensitive === true ? '' : 'i';
    if (!new RegExp(condition.regexFilter, flags).test(specOf(url))) return false;
  }

  if (!domainListsMatch(hostOf(url), condition.requestDomains, condition.excludedRequestDomains)) return false;

  // A request nothing initiated matches a rule that names no initiator, and
  // only such a rule, whatever the rule excludes (Chromium:
  // `DoesOriginMatchInitiatorDomainList`, for an opaque origin).
  if (initiator === null) {
    if (condition.initiatorDomains !== undefined) return false;
  } else if (!domainListsMatch(hostOf(initiator), condition.initiatorDomains, condition.excludedInitiatorDomains)) {
    return false;
  }

  if (condition.domainType !== undefined) {
    if (initiator === null) throw new Error('dnr-reference: a request needs an initiator to have a party');
    const firstParty = sameSite(url, initiator);
    if ((condition.domainType === 'firstParty') !== firstParty) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Rules that are level: same priority, same kind of action
// ---------------------------------------------------------------------------
//
// Read from Chromium's sources (main, January 2027); none of it is documented,
// and the documentation warns that it may change:
//
//   - Across rulesets the greater ruleset id wins, then the greater rule id
//     (`operator>` on `RequestAction`, which compares index priority, ruleset
//     id, rule id: extensions/browser/api/declarative_net_request/
//     request_action.cc). Static rulesets are numbered from 1 in the order of
//     the manifest (dnr_manifest_handler.cc), the dynamic ruleset is 0 and
//     the session ruleset -1 (extensions/common/api/declarative_net_request/
//     constants.h). So a later ruleset of the manifest beats an earlier one,
//     and any static ruleset beats the dynamic rules.
//   - Inside one ruleset, rules with a `regexFilter` are matched apart from
//     the rest. Each side names one rule, and of those two the greater rule
//     id wins (`RulesetMatcher::GetAction`, ruleset_matcher.cc).
//   - The rest are filed in an index under ONE five-character piece of their
//     pattern: when a rule is added, the first piece with an empty list, or
//     else the piece with the shortest list (`GetMostDistinctiveNGram`,
//     components/url_pattern_index/url_pattern_index.cc; `*` and `^` cut a
//     pattern into runs, and a piece does not cross a cut). A rule with no
//     such piece, which includes every rule without a `urlFilter`, goes on a
//     "fallback" list.
//   - A request's URL is walked five characters at a time; for each piece the
//     list filed under it yields its first matching rule, and between that
//     and the best so far the LATER one wins when they are level
//     (`get_max_priority_rule` returns `rhs` unless `lhs` is strictly
//     greater). The fallback list is asked last. So a fallback rule beats
//     every filed rule it is level with, and of two filed rules the one
//     whose piece comes later in the URL.
//   - Two level rules on ONE list (filed under the same piece, both fallback,
//     or both regex) are in the order `std::sort` by priority left them in,
//     which is not a stable sort. Nothing says which is first.

const NGRAM = 5;
const places = new WeakMap(); // rule → { set, layout } once it came through `inManifestOrder`
const layouts = new WeakMap(); // a ruleset's array of rules → how Chromium files them

/** The five-character pieces of `text`, in order; `cut` says which characters end a run. */
function* piecesOf(text, cut = null) {
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    if (cut !== null && cut.includes(text[i])) { run = 0; continue; }
    run += 1;
    if (run >= NGRAM) yield text.slice(i - NGRAM + 1, i + 1);
  }
}

/** Which index a rule is filed in: rules of different indexes never share a list. */
const indexOf = (rule) => (rule.action.type === 'allowAllRequests' || rule.action.type === 'modifyHeaders' ? rule.action.type : 'request');

/**
 * Where Chromium files each rule of one ruleset: `rule → piece`, null for the
 * fallback list. Built the way the index is, one rule after another.
 */
function layoutOf(rules) {
  let layout = layouts.get(rules);
  if (layout) return layout;
  layout = new Map();
  const sizes = new Map();
  for (const [position, rule] of rules.entries()) {
    const entry = { position, piece: null };
    layout.set(rule, entry);
    if (rule.condition?.regexFilter !== undefined) continue;
    // The pattern as it is stored: without its anchors, in lower case.
    const pattern = (rule.condition?.urlFilter ?? '').replace(/^\|\|?/, '').replace(/\|$/, '').toLowerCase();
    let fewest = Infinity;
    for (const piece of piecesOf(pattern, '*^')) {
      const key = `${indexOf(rule)} ${piece}`;
      const size = sizes.get(key) ?? 0;
      if (size < fewest) {
        fewest = size;
        entry.piece = piece;
        if (size === 0) break;
      }
    }
    if (entry.piece !== null) {
      const key = `${indexOf(rule)} ${entry.piece}`;
      sizes.set(key, (sizes.get(key) ?? 0) + 1);
    }
  }
  layouts.set(rules, layout);
  return layout;
}

/**
 * The rules of several rulesets as one list, each remembering its ruleset.
 * Pass them in the order the manifest declares them (the dynamic rules, if
 * any, first: their id is below every static one).
 *
 * @param {object[][]} rulesets
 * @returns {object[]}
 */
export function inManifestOrder(rulesets) {
  const all = [];
  for (const [set, rules] of rulesets.entries()) {
    const layout = layoutOf(rules);
    for (const rule of rules) {
      places.set(rule, { set, layout });
      all.push(rule);
    }
  }
  return all;
}

const sameAction = (a, b) => JSON.stringify(a.action) === JSON.stringify(b.action);

/**
 * Of rules that all match a request and are level, the one Chromium acts on.
 *
 * @param {object[]} level  the matching rules of the highest priority and kind
 * @param {object[]} rules  the list they were found in
 * @param {string} url
 * @returns {{ rule: object, open: object[] }}  `open` are the rules Chromium
 *   might act on instead, for all its code says (see the last point above)
 */
function chromiumChoice(level, rules, url) {
  const placeOf = (rule) => places.get(rule) ?? { set: 0, layout: layoutOf(rules) };
  const lastSet = Math.max(...level.map((rule) => placeOf(rule).set));
  const inSet = level.filter((rule) => placeOf(rule).set === lastSet);
  const { layout } = placeOf(inSet[0]);
  const byPosition = (a, b) => layout.get(a).position - layout.get(b).position;

  const regexes = inSet.filter((rule) => rule.condition?.regexFilter !== undefined).sort(byPosition);
  const others = inSet.filter((rule) => rule.condition?.regexFilter === undefined).sort(byPosition);
  const fallback = others.filter((rule) => layout.get(rule).piece === null);
  let list = fallback;
  if (fallback.length === 0 && others.length > 0) {
    // The list whose piece the walk over the URL reaches last.
    const spec = specOf(url).toLowerCase();
    const reached = (rule) => spec.lastIndexOf(layout.get(rule).piece);
    const last = Math.max(...others.map(reached));
    const piece = layout.get(others.find((rule) => reached(rule) === last)).piece;
    list = others.filter((rule) => layout.get(rule).piece === piece);
  }
  // One rule from each side; between the two, the greater rule id. Each side
  // names its first rule here, and might name any other rule of its list.
  const between = (one, other) => (one && other ? (one.id > other.id ? one : other) : (one ?? other));
  const rule = between(list[0] ?? null, regexes[0] ?? null);
  const possible = new Set();
  for (const one of list.length > 0 ? list : [null]) {
    for (const other of regexes.length > 0 ? regexes : [null]) possible.add(between(one, other));
  }
  possible.delete(rule);
  return { rule, open: [...possible] };
}

/**
 * The rule that decides what happens to `request`, or null when none matches.
 *
 * `rules` is one ruleset in file order, or several through `inManifestOrder`.
 * Throws when the choice between two level rules that act differently is one
 * Chromium's code leaves to the order of an unstable sort.
 */
export function decidingRule(rules, request) {
  let level = [];
  let best = null;
  for (const rule of rules) {
    if (rule.action.type === 'modifyHeaders') continue; // see `headerActions`
    const rank = ACTION_ORDER.indexOf(rule.action.type);
    if (rank === -1) throw new Error(`dnr-reference: action ${rule.action.type} is not modelled`);
    if (!ruleMatches(rule, request)) continue;
    const priority = rule.priority ?? 1;
    const order = best === null ? 1 : (priority - best.priority || best.rank - rank);
    if (order > 0) {
      best = { priority, rank };
      level = [rule];
    } else if (order === 0) {
      level.push(rule);
    }
  }
  if (level.length <= 1) return level[0] ?? null;
  const { rule, open } = chromiumChoice(level, rules, typeof request === 'string' ? request : request.url);
  const differing = open.filter((other) => !sameAction(other, rule));
  if (differing.length > 0) {
    throw new Error(`dnr-reference: rules #${rule.id} and #${differing.map((other) => other.id).join(', #')} are level for ${request.url} `
      + 'and on one list of Chromium\'s index, in an order nothing specifies; they act differently');
  }
  return rule;
}

/**
 * Every rule that is level with the deciding one for `request`, the deciding
 * one first: what a test looks at to say that a tie exists at all.
 */
export function levelRules(rules, request) {
  const deciding = decidingRule(rules, request);
  if (deciding === null) return [];
  const priority = deciding.priority ?? 1;
  return [deciding, ...rules.filter((rule) => rule !== deciding && rule.action.type === deciding.action.type
    && (rule.priority ?? 1) === priority && ruleMatches(rule, request))];
}

/**
 * What a set of rules does to one request: 'pass', 'block', 'upgrade', or
 * `redirect <what to>`.
 */
export function outcome(rules, request) {
  const rule = decidingRule(rules, typeof request === 'string' ? { url: request } : request);
  if (rule === null) return 'pass';
  switch (rule.action.type) {
    case 'block': return 'block';
    case 'upgradeScheme': return 'upgrade';
    case 'redirect': return `redirect ${JSON.stringify(rule.action.redirect)}`;
    default: return 'pass';
  }
}

/**
 * The response headers a set of rules appends to `request`, in the order
 * Chrome applies them: higher priority first. Empty when the request is
 * blocked or redirected, and for every header rule that does not outrank the
 * strongest matching `allow` / `allowAllRequests`.
 *
 * @param {object[]} rules
 * @param {{ url: string, type?: string, initiator?: string, method?: string }} request
 * @returns {Array<{ header: string, operation: string, value: string }>}
 */
export function headerActions(rules, request) {
  const deciding = decidingRule(rules, request);
  if (deciding !== null && ['block', 'redirect', 'upgradeScheme'].includes(deciding.action.type)) return [];
  let allowed = 0; // no priority is lower than 1
  const matching = [];
  for (const rule of rules) {
    const { type } = rule.action;
    if (type !== 'modifyHeaders' && type !== 'allow' && type !== 'allowAllRequests') continue;
    if (!ruleMatches(rule, request)) continue;
    const priority = rule.priority ?? 1;
    if (type !== 'modifyHeaders') {
      allowed = Math.max(allowed, priority);
      continue;
    }
    if (rule.action.requestHeaders !== undefined
      || !(rule.action.responseHeaders ?? []).every((info) => info.operation === 'append')) {
      throw new Error('dnr-reference: only header rules that append to a response header are modelled');
    }
    matching.push({ priority, headers: rule.action.responseHeaders });
  }
  return matching
    .filter((rule) => rule.priority > allowed)
    .sort((a, b) => b.priority - a.priority)
    .flatMap((rule) => rule.headers);
}
