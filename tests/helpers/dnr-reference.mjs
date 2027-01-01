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
 *
 * Left out on purpose: `modifyHeaders` (several such rules apply at once),
 * response-header conditions, tab ids, and what `allowAllRequests` does to the
 * rest of its frame. A rule that needs one of them makes this throw instead of
 * answer.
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

/** The rule that decides what happens to `request`, or null when none matches. */
export function decidingRule(rules, request) {
  let winner = null;
  for (const rule of rules) {
    const rank = ACTION_ORDER.indexOf(rule.action.type);
    if (rank === -1) throw new Error(`dnr-reference: action ${rule.action.type} is not modelled`);
    if (!ruleMatches(rule, request)) continue;
    const priority = rule.priority ?? 1;
    if (winner === null || priority > winner.priority
      || (priority === winner.priority && rank < winner.rank)) winner = { rule, priority, rank };
  }
  return winner === null ? null : winner.rule;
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
