#!/usr/bin/env node
/**
 * build-rules.mjs
 *
 * Downloads and compiles popular filter lists (EasyList, EasyPrivacy, uBO filters,
 * Peter Lowe's Blocklist, etc.) into Chrome MV3 declarativeNetRequest JSON rulesets.
 *
 * Also extracts cosmetic rules and scriptlet rules into separate JSON files consumed
 * by the content-script cosmetic engine.
 *
 * Usage:
 *   node scripts/build-rules.mjs            # Full build from the vendored snapshots
 *   node scripts/build-rules.mjs --sample   # Offline placeholder artifacts
 *
 * ---------------------------------------------------------------------------
 * DEVELOPER WORKFLOW — where the list text comes from
 * ---------------------------------------------------------------------------
 * This build does NOT touch the network. It compiles the fully-expanded list
 * snapshots committed under `scripts/filter-lists/`, and verifies each one
 * against the committed SRI lock (`scripts/filter-lists.lock.json`) first.
 *
 * To pick up upstream changes:
 *
 *   1. npm run refresh:lists     # fetch + expand upstream, rewrite the
 *                                # snapshots AND the lock together
 *   2. review `git diff scripts/filter-lists/` — this is the only moment
 *      upstream content enters the repo, and it is a reviewable text diff
 *   3. npm run build:rules       # recompile rules/ from the reviewed text
 *   4. commit snapshots + lock
 *
 * Why: the lock used to be verified against a LIVE fetch at build time, so
 * release builds raced upstream rotation — measured, 6 of 8 lists rotated
 * within ~48 h of a lock refresh, and since `rules/*.json` is gitignored every
 * tag build had to recompile from the network. The success window for a
 * release was minutes. Snapshots move that race to refresh time, which is
 * exactly when a human is looking at the diff (§4.6).
 *
 * VOLATILITY — `ubo-quick-fixes` (uAssets quick-fixes.txt) declares
 * `! Expires: 8 hours`, by far the shortest of anything we carry (the rest
 * declare 12 h–4 days and in practice rotate on the order of a day). That list
 * is where uBO lands same-day counter-moves against YouTube and Facebook, so a
 * vendored snapshot of it goes stale within a working day and a fresh
 * counter-move only reaches users on a release.
 *
 * That trade-off is deliberate, not an oversight. Vendoring costs freshness on
 * the STATIC DNR rules; fetching at build time cost releases outright (see
 * above). The mitigations are:
 *   - the cosmetic/scriptlet half of quick-fixes.txt — which is where nearly
 *     all of its YouTube machinery lives — is re-fetched by the service worker
 *     on its own 24 h update alarm (REMOTE_FILTER_LISTS), so users do get those
 *     without a release;
 *   - only the handful of network rules are release-bound;
 *   - `npm run refresh:lists` before a release keeps the snapshot within hours
 *     of upstream.
 * Anyone tempted to "fix" the staleness by reintroducing a build-time fetch
 * should read §4.6 first.
 */

import fs from 'fs';
import path from 'path';
import https from 'https';
import { createHash } from 'crypto';
import { fileURLToPath, domainToASCII } from 'url';
import {
  CORE_FILTER_SOURCE,
  shouldSkipDomainCosmeticSelector,
} from '../src/shared/core-filter-source.js';
import {
  splitDomainList,
  applyScriptletExceptions,
  evaluatePreprocessorCondition,
} from '../src/shared/filter-syntax.js';
import { isPublicSuffix } from '../src/shared/psl.js';
import {
  REDIRECT_NONE,
  REDIRECT_RESOURCE_DIR,
  parseRedirectValue,
  redirectFileForType,
  redirectResourcePath,
  resolveRedirectResource,
} from '../src/shared/redirect-resources.js';
import { cancellationCondition, isMatchAllPattern } from './redirect-exceptions.mjs';
import { buildBlockIndex, joinRedirectRule } from './redirect-rule-join.mjs';
import {
  equalParts,
  hostsBlockedOutright,
  isShippedSiteGroup,
  joinDomainType,
  listedHostsFor,
  siteGroupKey,
  siteGroupOf,
} from './redirect-rule-sites.mjs';
import {
  HEADER_OF_KIND,
  HEADER_RULE_ID_START,
  INLINE_POLICIES,
  PERMISSIONS_REFUSED,
  conditionsOf,
  exceptionHalves,
  frameHalves,
  headerValueProblem,
  hostOfPattern,
  narrowHalf,
  takeHeaderOption,
} from './header-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RULES_DIR = path.resolve(__dirname, '../rules');
const SAMPLE_MODE = process.argv.includes('--sample');
// Skip SRI verification — use with caution, only for development
const SKIP_SRI = process.argv.includes('--skip-sri');
// DEBUG flag for development logging — set to true to enable verbose logs
const DEBUG = process.env.DEBUG === 'true' || process.argv.includes('--verbose');
const log = DEBUG ? console.log.bind(console) : () => {};

// SRI hashes for remote filter lists — loaded from the committed lock file.
// The lock lives under scripts/ (not rules/) because rules/*.json is
// gitignored: the whole point of the lock is that it is committed and
// reviewed, so a build verifies against hashes that went through review
// rather than against whatever the CDN served last time.
const LOCK_FILE_PATH = path.join(__dirname, 'filter-lists.lock.json');
let FILTER_LIST_HASHES = {};
try {
  if (fs.existsSync(LOCK_FILE_PATH)) {
    FILTER_LIST_HASHES = JSON.parse(fs.readFileSync(LOCK_FILE_PATH, 'utf8'));
  }
} catch (err) {
  console.warn('[SRI] Could not parse filter-lists.lock.json:', err.message);
}

// Committed, fully-expanded snapshots of every upstream list. `build:rules`
// compiles from these and never fetches, so a release build cannot lose a race
// with upstream rotation (§4.6); `npm run refresh:lists` is the only thing that
// writes them, and it rewrites the SRI lock in the same pass so the two can
// never disagree.
const VENDORED_LISTS_DIR = path.join(__dirname, 'filter-lists');

function vendoredListPath(listId) {
  return path.join(VENDORED_LISTS_DIR, `${listId}.txt`);
}

function readVendoredList(listId) {
  const file = vendoredListPath(listId);
  if (!fs.existsSync(file)) {
    throw new Error(
      `no vendored snapshot at scripts/filter-lists/${listId}.txt — run ` +
      '`npm run refresh:lists` to fetch upstream, rewrite the snapshots and the ' +
      'SRI lock, then review and commit the diff');
  }
  return fs.readFileSync(file, 'utf8');
}

// NOTE: totalLimit must not exceed parts * MAX_PER_FILE — the shard writer
// emits at most that many rules, so any excess would vanish silently with no
// skip-log record (single-part lists used to declare 30000 against a 25000
// write capacity). effectiveListLimit() reconciles and the build logs any
// capping, but keep the declared numbers honest too.
const LIST_CONFIG = {
  'easylist': { parts: 4, totalLimit: 100000 },
  'easyprivacy': { parts: 3, totalLimit: 75000 },
  'ubo-filters': { parts: 2, totalLimit: 40000 },
  'annoyances': { parts: 1, totalLimit: 25000 },
  'malware': { parts: 1, totalLimit: 25000 },
  'ubo-unbreak': { parts: 1, totalLimit: 25000 },
  'anti-adblock': { parts: 1, totalLimit: 25000 },
  'ubo-cookie-annoyances': { parts: 1, totalLimit: 25000 },
  // quick-fixes.txt is ~500 lines and almost entirely cosmetic/scriptlet; it
  // has never yielded more than a few dozen DNR rules. A single shard with a
  // deliberately small ceiling keeps the declared budget honest (see the
  // effectiveListLimit note above) — if upstream ever grows it past 5000 the
  // smart-truncate log says so instead of the number quietly meaning nothing.
  'ubo-quick-fixes': { parts: 1, totalLimit: 5000 },
};

const MAX_PER_FILE = 25000;

/**
 * The number of rules a list can actually ship: the configured totalLimit,
 * clamped to what the shard writer can physically emit (parts * MAX_PER_FILE).
 */
function effectiveListLimit(config) {
  const parts = config.parts || 1;
  const capacity = parts * MAX_PER_FILE;
  return Math.min(config.totalLimit ?? capacity, capacity);
}

// ---------------------------------------------------------------------------
// Filter list sources
// ---------------------------------------------------------------------------
const FILTER_LISTS = [
  {
    id: 'easylist',
    url: 'https://easylist.to/easylist/easylist.txt',
    description: 'EasyList — Primary ad-blocking filter list',
  },
  {
    id: 'easyprivacy',
    url: 'https://easylist.to/easylist/easyprivacy.txt',
    description: 'EasyPrivacy — Tracker and analytics blocking',
  },
  {
    id: 'annoyances',
    url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/refs/heads/master/filters/annoyances.txt',
    description: 'uBO Annoyances — Popups, cookie banners, social overlays',
  },
  {
    id: 'malware',
    url: 'https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-online.txt',
    description: 'URLhaus Malicious URL Blocklist',
  },
  {
    id: 'ubo-filters',
    url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/refs/heads/master/filters/filters.txt',
    description: 'uBlock Origin default filters',
  },
  {
    id: 'ubo-unbreak',
    url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/refs/heads/master/filters/unbreak.txt',
    description: 'uBlock Origin unbreak list',
  },
  {
    id: 'anti-adblock',
    url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/refs/heads/master/filters/badware.txt',
    description: 'uBlock Origin Anti-Adblock / Badware Filters',
  },
  {
    id: 'ubo-cookie-annoyances',
    url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/refs/heads/master/filters/annoyances-cookies.txt',
    description: 'uBO Cookie Annoyances — Cookie banners and consent popups',
  },
  {
    id: 'ubo-quick-fixes',
    url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/quick-fixes.txt',
    // Where uBO lands its same-day YouTube/Facebook counter-moves — the
    // json-prune-fetch-response / json-prune-xhr-response rules on
    // /youtubei/v1/player, the trusted-json-edit-xhr-request request shaping
    // and the trusted-prevent-dom-bypass counters. None of that is in
    // filters.txt (`ubo-filters`), so without this list we ship none of it.
    // Declares `! Expires: 8 hours` — the most volatile list we carry; see the
    // VOLATILITY note in the file header for why we vendor it anyway.
    description: 'uBO Quick Fixes — same-day YouTube/Facebook counter-moves (Expires: 8 hours)',
  },
];

// ---------------------------------------------------------------------------
// HTTP fetch utility
// ---------------------------------------------------------------------------
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function fetchText(url, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'adblock-mv3-builder/1.0' } }, (res) => {
      if (REDIRECT_STATUS_CODES.has(res.statusCode)) {
        if (maxRedirects <= 0) return reject(new Error(`Redirect limit exceeded for ${url}`));
        const location = res.headers.location;
        // https only — a redirect that downgrades to http:// would let an
        // on-path attacker substitute list content that then gets hashed and
        // shipped. The initial URLs are all https; keep the whole chain there.
        if (!location || !location.startsWith('https://')) {
          return reject(new Error(`Invalid or non-https redirect location for ${url}`));
        }
        return fetchText(location, maxRedirects - 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    }).on('error', reject);
  });
}

/**
 * Verify fetched content against the pinned SRI hash.
 *
 * `content` must be the FULLY-EXPANDED list text (after !#include resolution
 * and preprocessor evaluation) — uBO lists carry most of their content in
 * includes, so hashing only the top-level file would verify almost nothing.
 *
 * A missing hash is a FAILURE, not a pass: the previous behaviour returned
 * `{ valid: true }` when no hash existed, and since the hash file was
 * gitignored and absent, SRI was dead code in every real build. Sample builds
 * never fetch, so they are unaffected; `--skip-sri` remains as an explicit,
 * logged dev override.
 *
 * Returns { valid: boolean, skipped?: boolean, error?: string }
 */
function verifySriHash(content, listId, hashes = FILTER_LIST_HASHES) {
  if (SKIP_SRI) {
    return { valid: true, skipped: true };
  }

  const hashInfo = hashes[listId];
  if (!hashInfo || !hashInfo.sha384) {
    return {
      valid: false,
      error: 'no pinned hash in scripts/filter-lists.lock.json — run `npm run refresh:lists` to rewrite the snapshots and the lock together, review the diff, and commit it',
    };
  }

  const expectedPrefix = 'sha384-';
  if (!hashInfo.sha384.startsWith(expectedPrefix)) {
    return { valid: false, error: `Invalid hash format (expected ${expectedPrefix}...)` };
  }

  const expectedHash = hashInfo.sha384.slice(expectedPrefix.length);
  const actualHash = createHash('sha384').update(content).digest('base64');

  if (actualHash !== expectedHash) {
    return {
      valid: false,
      error: `SRI hash mismatch! Expected ${expectedHash.slice(0, 24)}..., got ${actualHash.slice(0, 24)}...`,
    };
  }

  return { valid: true };
}

/**
 * Fetch a filter list and recursively resolve !#include directives.
 * uBlock Origin's filter lists are split across many sub-files.
 *
 * Only `npm run refresh:lists` calls this: the build compiles committed
 * snapshots and never fetches. SRI is computed over the RETURN VALUE of the
 * top-level call (the fully-expanded text) — verifying only the top-level
 * fetch let every !#include sub-file bypass verification entirely.
 */
async function fetchAndExpand(url, depth = 0, fetchImpl = fetchText) {
  // Both failure modes below used to fail OPEN (return '' / skip the include),
  // which quietly narrowed the very text the SRI hash covers: a persistent 404
  // on one sub-file is skipped identically when the lock is generated and when
  // the build runs, so a truncated corpus hashes consistently and ships
  // "verified". An on-path attacker who can break one sub-file URL achieves
  // silent content removal despite SRI. Fail closed instead (§5.10).
  if (depth > 5) {
    throw new Error(`!#include nesting deeper than 5 levels at ${url} — refusing to silently truncate the list`);
  }
  const text = await fetchImpl(url);
  const baseUrl = url.slice(0, url.lastIndexOf('/') + 1);
  const lines = [];

  // Simple state machine for !#if / !#else / !#endif
  // We assume we are in a 'chromium' environment
  const stack = [true];

  for (const line of text.split('\n')) {
    const trimmed = line.trim();

    // 1. Handle conditionals
    if (trimmed.startsWith('!#if')) {
      const condition = trimmed.slice(4).trim();
      const isTrue = evaluatePreprocessorCondition(condition);
      stack.push(isTrue && stack[stack.length - 1]);
      continue;
    }
    if (trimmed.startsWith('!#else')) {
      // Guard the empty stack the way !#endif already does: a stray !#else
      // would otherwise push `!undefined && undefined` — falsy — and silently
      // drop the entire remainder of the list.
      if (stack.length <= 1) continue;
      const prev = stack.pop();
      const parent = stack[stack.length - 1];
      stack.push(!prev && parent);
      continue;
    }
    if (trimmed.startsWith('!#endif')) {
      stack.pop();
      if (stack.length === 0) stack.push(true); // safety
      continue;
    }

    // Skip if current branch is inactive
    if (!stack[stack.length - 1]) continue;

    // 2. Handle includes
    const m = trimmed.match(/^!#include\s+(.+)$/);
    if (m) {
      const includePath = m[1].trim();
      const includeUrl = includePath.startsWith('http') ? includePath : baseUrl + includePath;
      try {
        lines.push(await fetchAndExpand(includeUrl, depth + 1, fetchImpl));
      } catch (e) {
        throw new Error(
          `!#include ${includeUrl} failed: ${e.message} — refusing to build from a ` +
          'truncated list, because the SRI hash would cover the truncation and ship it as verified');
      }
    } else {
      lines.push(line);
    }
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// ABP / EasyList filter parser
// Supports: network rules, cosmetic rules, scriptlet rules, exception rules
// ---------------------------------------------------------------------------

const RESOURCE_TYPE_MAP = {
  script: 'script',
  image: 'image',
  stylesheet: 'stylesheet',
  object: 'object',
  xmlhttprequest: 'xmlhttprequest',
  subdocument: 'sub_frame',
  document: 'main_frame',
  websocket: 'websocket',
  media: 'media',
  font: 'font',
  ping: 'ping',
  other: 'other',
  // uBO/ABP aliases. Without these the option is unrecognised, and since
  // unrecognised options now drop the rule, a missing alias costs real
  // coverage rather than silently widening the rule as it used to.
  xhr: 'xmlhttprequest',
  css: 'stylesheet',
  frame: 'sub_frame',
  doc: 'main_frame',
  beacon: 'ping',
  'object-subrequest': 'object',
};

/**
 * Options that are safe to ignore: dropping them cannot make the emitted rule
 * match anything the filter author did not intend.
 *
 * Everything not listed here and not handled explicitly in `parseOptions`
 * drops the whole rule. That direction matters — the previous default was to
 * ignore unknown options and ship the remainder, which emitted a *broader*
 * rule than was written: `$badfilter` (cancel this filter) became an active
 * block, a bare `$removeparam` (strip all query params) became a hard block of
 * the domain, and `$denyallow=` lost the exclusion that kept a CDN reachable.
 */
const IGNORABLE_OPTIONS = new Set([
  // NOT here: `inline-script` and `inline-font`. They used to be, as "cannot
  // be expressed", and the rest of the line shipped: `||host^$inline-script`
  // as a block of every request to the host. They are request types of their
  // own, which parseOptions records and parseLine turns into header filters
  // (scripts/header-rules.mjs).
  // NOT here: `empty` and `mp4`. They are redirect shorthands, and were
  // ignored only while there was no resource library; parseOptions maps them.
  // NOT here: `all`. It used to be, on the reasoning that ignoring it yields
  // "every type except main_frame", which is narrower — but the document IS
  // the point of `||host^$all` on badware.txt (§4.1). parseOptions maps it.
]);

let ruleIdCounter = 1;
let exceptionIdCounter = 1000000;
// Header rules neither block nor allow; see HEADER_RULE_ID_START.
let headerIdCounter = HEADER_RULE_ID_START;

function nextId(isException = false) { 
  return isException ? exceptionIdCounter++ : ruleIdCounter++; 
}

/**
 * Parse scriptlet argument string, respecting quoted commas.
 * e.g. "set-constant, ads.enabled, false"  →  ['set-constant', 'ads.enabled', 'false']
 *      "json-prune, 'a, b', 'x'"           →  ['json-prune', 'a, b', 'x']
 */
// Strips a *matched* surrounding quote pair only. Stripping first and last
// independently mangles an argument that legitimately ends in a quote, such as
// uBO's `trusted-set, document.visibilityState, json:"visible"`.
function finalizeScriptletArg(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if ((first === "'" || first === '"') && trimmed[trimmed.length - 1] === first) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

// Must stay behaviourally identical to `parseScriptletArgs` in
// src/shared/filter-parser.js and `parse_scriptlet_args` in
// wasm-core/src/lib.rs — the parity suite asserts it. `\,` is an escaped
// comma that uBO unescapes rather than a separator, and a quote opens quoted
// mode only when a matching close exists later; getting either wrong shreds
// the shipped YouTube rules into the wrong number of arguments.
function parseScriptletArgs(str) {
  const args = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];

    if (ch === '\\') {
      if (str[i + 1] === ',') { current += ','; i++; continue; }
      current += '\\';
      continue;
    }

    if (ch === "'" || ch === '"') {
      if (quote === ch) quote = null;
      else if (quote === null && str.indexOf(ch, i + 1) !== -1) quote = ch;
      current += ch;
      continue;
    }

    if (ch === ',' && quote === null) {
      args.push(finalizeScriptletArg(current));
      current = '';
      continue;
    }

    current += ch;
  }

  if (current.trim()) args.push(finalizeScriptletArg(current));
  return args;
}

// Sentinel return values so callers distinguish "ignore silently" from
// "skipped for a documented reason".
const SKIP_SILENT = { skip: true, reason: null };
function skip(reason) { return { skip: true, reason }; }

/**
 * One hostname scope of a cosmetic-scope exception (`@@…$generichide`), or ''
 * when the text is not something a hostname list can hold.
 *
 * Two shapes are accepted: a literal hostname, and uBO's entity form `name.*`
 * — the name under every public suffix, which is how unbreak.txt excepts the
 * streaming and link-shortener sites that hop between TLDs. The entity is
 * kept as written; `scopeCoversHostname` (src/shared/hostname.js) resolves it
 * against the public suffix list at lookup time. A `*` anywhere else is a URL
 * wildcard, which is still refused rather than widened.
 *
 * Kept identical in scripts/build-rules.mjs and src/shared/filter-parser.js:
 * the shared vectors in tests/fixtures/filter-vectors.mjs assert both.
 */
function normalizeCosmeticScopeDomain(domain) {
  const normalized = String(domain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!normalized || normalized.includes('/') || normalized.includes(':')) return '';
  const isEntity = normalized.endsWith('.*');
  const host = isEntity ? normalized.slice(0, -2) : normalized;
  if (!host || host.includes('*') || host.endsWith('.')) return '';
  // An entity's name may be a single label (`pahe.*`); a literal needs a dot.
  if (isEntity) return normalized;
  if (!host.includes('.') && host !== 'localhost') return '';
  return normalized;
}

function extractCosmeticScopeExceptionDomains(pattern) {
  const value = String(pattern || '').trim();
  if (!value) return [];

  if (value.startsWith('||')) {
    // `||name.*^` is the entity form: the wildcard is the whole last label
    // and nothing but the separator follows. Anything else carrying a `*`
    // (`||ads*.example.com^`, `||name.*/path`) is a URL wildcard and falls
    // through to the literal reading, which refuses it.
    const match = /^\|\|([^/*?^|]+\.\*)\^?$/.exec(value)
      || /^\|\|([^/*?^|]+)/.exec(value);
    const domain = normalizeCosmeticScopeDomain(match?.[1]);
    return domain ? [domain] : [];
  }

  if (value.startsWith('|http://') || value.startsWith('|https://')) {
    try {
      const url = new URL(value.slice(1));
      const domain = normalizeCosmeticScopeDomain(url.hostname);
      return domain ? [domain] : [];
    } catch {
      return [];
    }
  }

  const plain = value.replace(/\^$/, '');
  if (/^[a-z0-9.-]+$/i.test(plain)) {
    const domain = normalizeCosmeticScopeDomain(plain);
    return domain ? [domain] : [];
  }

  return [];
}

function dedupeDomains(domains) {
  return [...new Set((domains || []).map(normalizeCosmeticScopeDomain).filter(Boolean))];
}

/**
 * An ABP option list always begins with an option name: `script`,
 * `~third-party`, `domain=`… — or one of the two digit-first party
 * shorthands, `3p`/`1p` (§7.1). The letter-first rule alone never split
 * `||host^$3p`, so 415 corpus lines shipped as a urlFilter carrying the
 * literal text `$3p`, which matches nothing — 56 of them exceptions. The
 * shorthand must be followed by `,`, `=` or the end, so a `$1` inside a
 * `replace=` value or a `$1proxy` path stays part of the pattern. Mirrors
 * the Rust compiler's `looks_like_option_list`.
 */
const OPTION_LIST_HEAD = /^~?(?:[13]p|[a-z][a-z0-9-]*)(?:[=,]|$)/;

/**
 * Split a filter line into its pattern and its `$options`, returning
 * `[pattern, optionsStr]`.
 *
 * Neither delimiter can be located by itself, which is what made the earlier
 * attempts wrong in both directions:
 *
 *  - `$` occurs inside a regex pattern as an anchor (`/…\.gif$/`) and inside
 *    option VALUES (`replace=/a$/b/`), so `lastIndexOf('$')` mis-splits.
 *  - `/` occurs inside a regex escaped and in character classes, and option
 *    values are themselves slash-delimited (`replace=/video\.maxPop/0/`,
 *    `header=server:/^openresty\//`), so neither `endsWith('/')` nor a
 *    left-to-right scan for the closing delimiter is safe. A plain path
 *    pattern such as `/theme/002/js/app.js?2.0|$script,1p,replace=/x/0/`
 *    starts and ends with a slash while being no kind of regex.
 *
 * So find the OPTIONS first, by scanning `$` right to left for one whose tail
 * actually looks like an option list, and only then ask whether what remains
 * is a `/regex/` literal. Every `$` inside a regex body or an option value
 * fails the option-list test and is skipped.
 */
function splitPatternAndOptions(rawRule) {
  // `i >= 0` because the separator legitimately sits at index 0 in the
  // empty-pattern form uBO uses for scope-only exceptions:
  // `@@$generichide,domain=example.com`.
  for (let i = rawRule.length - 1; i >= 0; i--) {
    if (rawRule[i] !== '$' || (i > 0 && rawRule[i - 1] === '\\')) continue;
    const tail = rawRule.slice(i + 1);
    if (tail === '' || !OPTION_LIST_HEAD.test(tail)) continue;
    return [rawRule.slice(0, i), tail];
  }
  return [rawRule, ''];
}

/**
 * The host a line names when the line is nothing but a host, or null.
 *
 * The malware list writes the hosts and addresses it lists one to a line:
 * `1.92.101.221`, `bad.example.com`. uBlock Origin, which it is written for,
 * reads a line that is only a hostname, with no option on it, as `||host^`.
 * Read the ABP way, as text to look for anywhere in the URL, the address
 * above also matches `21.92.101.221`, and the name any URL that mentions it.
 *
 * "Only a host" is kept narrow, so that a substring filter is never taken
 * for one:
 *   - an IPv4 address written as four decimal numbers, each 0 to 255 with no
 *     leading zero (uBO reads an address as a hostname only when its last
 *     number has two digits or more; to the list they are all addresses);
 *   - or a name of two labels or more, each starting and ending with a letter
 *     or a digit, whose last label is a suffix the public suffix list has.
 * `adsbygoogle.js` and `pixel.gif` are therefore not hosts, and neither is
 * `host.example`: nothing is registered under those endings. `.zip`, `.mov`,
 * `.sh` and `.pl` are suffixes, so a line that is only `setup.zip` is a host;
 * a filter for such a file is written with something else on it (`/setup.zip`).
 *
 * This is the one definition of it. `parseLine` rewrites such a line to
 * `||host^`, and everything after it (`$badfilter` keys, the limit, the merge
 * into `requestDomains`) sees only that spelling.
 */
const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_ADDRESS = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);
const HOST_LINE_LABEL = '[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?';
const HOST_LINE_NAME = new RegExp(`^(?:${HOST_LINE_LABEL}\\.)+([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$`);

function hostLineOf(text) {
  if (typeof text !== 'string' || text.length > 253) return null;
  if (IPV4_ADDRESS.test(text)) return text;
  const name = text.toLowerCase();
  const match = HOST_LINE_NAME.exec(name);
  if (!match || !isPublicSuffix(match[1])) return null;
  return name;
}

/**
 * The host a filter names when its line is a host line: a host with nothing
 * else on it, or with `$badfilter` and nothing else, which is the line that
 * cancels a host line.
 *
 * What such a `$badfilter` cancels is what it cancels in uBO, which these
 * lists are written for:
 *   - A name, or an address whose last number has two digits or more, is a
 *     hostname to uBO whether it is written `host` or `||host^`. They are one
 *     filter: either spelling with `$badfilter` cancels either spelling.
 *   - An address whose last number has one digit is text to uBO when it is
 *     alone on its line (`HOST_LINE_UBO_TEXT`), and a hostname only when it
 *     is written `||address^`. They are two filters there, so they are two
 *     here (`canonicalNetworkKey`), although both compile to the same rule:
 *       - `5.6.7.8$badfilter` cancels the line `5.6.7.8`, and the address is
 *         no longer blocked;
 *       - it does not cancel a filter written `||5.6.7.8^`, and
 *         `||5.6.7.8^$badfilter` does not cancel the line.
 *     uBO's unbreak list relies on that: `2.87.160.7$badfilter` followed by
 *     `||2.87.160.7^` cancels the malware list's line and blocks the address
 *     itself. Were the two one filter, the pair would cancel its own second
 *     line and leave the address unblocked.
 */
const HOST_LINE_UBO_TEXT = /\.\d$/;
function hostLineIn(pattern, optionsStr) {
  return optionsStr === '' || optionsStr.trim() === 'badfilter' ? hostLineOf(pattern) : null;
}

/**
 * The header filters a line's `inline-script` / `inline-font` stand for: one
 * each, over the line's own pattern and scope (scripts/header-rules.mjs).
 */
function inlineHeaderLines(pattern, options, exception) {
  const lines = [];
  for (const [flag, kind] of [['inlineScript', 'inline-script'], ['inlineFont', 'inline-font']]) {
    if (!options[flag]) continue;
    lines.push({
      type: exception ? 'header-exception' : 'header-modifier',
      pattern,
      options,
      exception,
      // An exception names the type, not a policy.
      header: { kind, value: exception ? null : INLINE_POLICIES[kind] },
    });
  }
  return lines;
}

/**
 * A line that carries `csp`: a filter that adds a response header, or an
 * exception to such filters. Neither is ever a network rule. A line that
 * carries `permissions=` is neither: see `PERMISSIONS_REFUSED`.
 */
function headerLine({ name, value }, pattern, options, exception) {
  if (name === 'permissions') return skip(PERMISSIONS_REFUSED);
  const clash = options.redirect !== null ? 'redirect='
    : options.redirectRule !== null ? 'redirect-rule='
      : options.removeparam !== null ? 'removeparam='
        : options.popup ? 'popup'
          : (options.inlineScript || options.inlineFont) ? 'inline-script or inline-font'
            : options.cosmeticScopeException ? 'a cosmetic scope'
              : null;
  if (clash !== null) {
    return skip(`header-modifier-unsupported: $${name} with ${clash} on one line is not a filter on documents`);
  }
  if (exception) {
    // The value only says which filters' policy is excepted; none, all of them.
    return { type: 'header-exception', pattern, options, exception: true, header: { kind: name, value: value === '' ? null : value } };
  }
  const problem = headerValueProblem(value);
  if (problem !== null) return skip(`header-modifier-value: $${name}: ${problem}`);
  return { type: 'header-modifier', pattern, options, exception: false, header: { kind: name, value } };
}

/**
 * Parse a single filter line into a structured rule object.
 * Returns a rule, SKIP_SILENT (comment/blank), or `{ skip, reason }`.
 *
 * A network filter that also names `inline-script` or `inline-font` is two
 * filters from one line: the result carries the header filters as
 * `companions`, and `parseFilterList` files each where it belongs.
 */
function parseLine(line) {
  const parsed = parseLineAlone(line);
  if (parsed.type === 'network' && (parsed.options.inlineScript || parsed.options.inlineFont)) {
    parsed.companions = inlineHeaderLines(parsed.pattern, parsed.options, parsed.exception);
  }
  return parsed;
}

function parseLineAlone(line) {
  line = line.trim();

  if (!line || line.startsWith('!') || line.startsWith('[')) return SKIP_SILENT;
  if (line.startsWith('@@#')) return SKIP_SILENT;

  // Scriptlet exception: example.com#@#+js(name). Tested before the scriptlet
  // branch — `#@#+js(` contains `#+js(`, so the ordinary scriptlet patterns
  // would otherwise claim (or, for the `#@#` cosmetic branch below, mangle) it.
  const scriptletExceptionMatch = line.match(/^([^#|/?^]*)#@#\+js\((.+)\)$/);
  if (scriptletExceptionMatch) {
    const [, domains, scriptletStr] = scriptletExceptionMatch;
    const [name] = parseScriptletArgs(scriptletStr);
    return {
      type: 'scriptlet-exception',
      ...splitDomainList(domains),
      name: (name || '').trim(),
    };
  }

  const scriptletMatch = line.match(/^([^#|/?^]*)##\+js\((.+)\)$/) ||
                         line.match(/^([^#|/?^]*)#\+js\((.+)\)$/);
  if (scriptletMatch) {
    const [, domains, scriptletStr] = scriptletMatch;
    const args = parseScriptletArgs(scriptletStr);
    const [name, ...rest] = args;
    return {
      type: 'scriptlet',
      ...splitDomainList(domains),
      name: name.trim(),
      args: rest,
    };
  }

  const abpExtMatch = line.match(/^([^#|/?^]*)#\?#(.+)$/);
  if (abpExtMatch) {
    const [, domains, selector] = abpExtMatch;
    return {
      type: 'cosmetic',
      ...splitDomainList(domains),
      selector,
      exception: false,
    };
  }

  const cosmeticMatch = line.match(/^([^#|/?^]*)##(.+)$/);
  if (cosmeticMatch) {
    const [, domains, selector] = cosmeticMatch;
    return {
      type: 'cosmetic',
      ...splitDomainList(domains),
      selector,
      exception: false,
    };
  }

  const cosmeticExceptionMatch = line.match(/^([^#|/?^]*)#@#(.+)$/);
  if (cosmeticExceptionMatch) {
    const [, domains, selector] = cosmeticExceptionMatch;
    return {
      type: 'cosmetic',
      ...splitDomainList(domains),
      selector,
      exception: true,
    };
  }

  const isException = line.startsWith('@@');
  const rawRule = isException ? line.slice(2) : line;

  const [writtenPattern, writtenOptions] = splitPatternAndOptions(rawRule);
  // A line that is only a host names that host (see `hostLineOf`).
  const lineHost = hostLineIn(writtenPattern, writtenOptions);
  const pattern = lineHost === null ? writtenPattern : `||${lineHost}^`;

  // `csp=` and `permissions=` come off first: their value is a policy, with
  // commas of its own, and the option parser splits at commas.
  // (Most lines have neither word in them; nothing is allocated for those.)
  let optionsStr = writtenOptions;
  let headerOption = null;
  if (writtenOptions.includes('csp') || writtenOptions.includes('permissions')) {
    ({ rest: optionsStr, option: headerOption } = takeHeaderOption(writtenOptions));
  }
  if (headerOption?.repeated) {
    return skip(`header-modifier-unsupported: $${headerOption.name} with a second header option on one line is not a filter on documents`);
  }

  const options = parseOptions(optionsStr);
  if (options === null) {
    const offending = lastUnsupportedOption;
    lastUnsupportedOption = null;
    return skip(`unsupported-option: ${offending} — dropping the rule rather than shipping it broadened`);
  }

  // A header filter, or an exception to header filters. The exception must
  // not go on from here: as a network exception it would be an `allow` of
  // everything it matches, where the list asked for no injected policy.
  if (headerOption !== null) return headerLine(headerOption, pattern, options, isException);

  if (isException && options.cosmeticScopeExceptions.length > 0) {
    const domains = dedupeDomains([
      ...extractCosmeticScopeExceptionDomains(pattern),
      ...options.initiatorDomains,
    ]);
    if (domains.length === 0) {
      return skip('cosmetic-scope-exception: unsupported domain pattern');
    }
    return {
      type: 'cosmetic-scope-exception',
      domains,
      scopes: options.cosmeticScopeExceptions,
      pattern,
    };
  }

  // Backstop for the cosmetic-classification branches above. A line carrying a
  // cosmetic separator that reached this point was not recognised by any of
  // them; shipping it as a network rule produces a urlFilter containing the
  // whole filter line, which matches nothing and burns static-rule budget.
  if (pattern.includes('##') || pattern.includes('#@#')) {
    return skip('cosmetic-line-in-network-path: unrecognised cosmetic syntax, not a URL pattern');
  }

  // `inline-script` or `inline-font` with no request type beside it: the
  // line is a header filter and nothing else. It used to lose the option and
  // ship the rest, which for `||host^$inline-script` is a block of every
  // request to the host, and for the `@@` form an allow of every one.
  if ((options.inlineScript || options.inlineFont)
    && options.resourceTypes.length === 0 && !options.all && !options.popup) {
    const [first, ...others] = inlineHeaderLines(pattern, options, isException);
    return others.length > 0 ? { ...first, companions: others } : first;
  }

  // `@@…$redirect-rule` (and `@@…$redirect=`, which uBO reads the same way)
  // does not allow the request: it withholds the stand-in and leaves the
  // request blocked. It is a directive about OTHER filters' redirects, which
  // may sit in another list, so it is resolved against the whole corpus by
  // the build (see `prepareRedirectException`) and never converts by itself.
  // Compiled as an ordinary exception it would be a network allow.
  // (With `$badfilter` the line cancels such an exception instead; the build
  // resolves that in the same pass, `resolveRedirectExceptions`.)
  if (isException && (options.redirect !== null || options.redirectRule !== null)) {
    return { type: 'redirect-exception', pattern, options };
  }

  // uBO applies `redirect-rule=` only when some OTHER filter blocks the
  // request; on its own it does nothing. DNR cannot express that
  // conditionality, and the previous conversion emitted an unconditional
  // redirect — rewriting requests that nothing would have blocked.
  //
  // What the other filters block is known at build time, though. The
  // host-anchored form is handed to the build, which emits it as a redirect
  // only where a shipped block rule covers the same URL
  // (scripts/redirect-rule-join.mjs); on its own it still compiles to
  // nothing. The site-wide form (`*$script,redirect-rule=…,domain=…`) asks
  // for a stand-in for whatever is blocked on a site: the build joins it to
  // the hosts each ruleset file blocks outright
  // (scripts/redirect-rule-sites.mjs). A pattern that is neither has no join.
  // (With `$badfilter` the line is a directive that cancels such a filter;
  // the build resolves those in the same pass.)
  if (options.redirectRule !== null) {
    if (pattern.startsWith('||')) {
      return { type: 'redirect-rule', pattern, options, exception: false };
    }
    if (isMatchAllPattern(pattern)) {
      return { type: 'redirect-rule-site', pattern, options, exception: false };
    }
    return skip('redirect-rule-unsupported: uBO applies redirect-rule= only when another filter blocks; DNR cannot express the conditionality, so emitting an unconditional redirect over-applies');
  }

  // DNR's queryTransform.removeParams takes LITERAL parameter names. uBO's
  // other two forms mean something this pipeline cannot express, and both were
  // being emitted verbatim with dead semantics (§5.30):
  //  - `$removeparam=~keep` means "strip every parameter EXCEPT keep"; the
  //    emitted rule stripped a parameter literally named `~keep`;
  //  - `$removeparam=/re/` matches parameter NAMES by regex; the emitted rule
  //    stripped a parameter literally named `/re/`;
  //  - `$removeparam=` (empty value) means "strip everything", and with no
  //    value the removeparam branch was falsy, so the rule fell through to a
  //    hard BLOCK of the URL — broader than what was written.
  // Dropping what we cannot express is this pipeline's own rule.
  if (options.removeparam !== null) {
    if (options.removeparam === '') {
      return skip('removeparam-all: $removeparam= with no value means "strip every query parameter"; DNR removeParams needs literal names, and the fallthrough emitted a hard block instead');
    }
    if (options.removeparam.startsWith('~')) {
      return skip('removeparam-negation: $removeparam=~x means "strip everything except x" upstream; DNR removeParams can only name the parameters to strip, so the emitted rule stripped a parameter literally called "~x"');
    }
    if (options.removeparam.startsWith('/')) {
      return skip('removeparam-regex: $removeparam=/re/ matches parameter names by regex; DNR removeParams takes literal names only, so the emitted rule stripped a parameter literally called "/re/"');
    }
  }

  // ABP $popup matches only script-opened popup windows; DNR has no popup
  // concept, so the closest conversion is a main_frame block. That is
  // acceptable for a rule anchored to a dedicated popup/ad domain, but for a
  // broad pattern (`/r.php?u=https`, `.com/smartpop/`) it turns ordinary
  // link clicks into full-page ERR_BLOCKED_BY_CLIENT. uBO Lite drops $popup
  // entirely under DNR; we keep only the ||domain^-anchored form.
  if (options.popup && !isException && !/^\|\|[a-z0-9.-]+\^?$/i.test(pattern)) {
    return skip('popup-broad-pattern: $popup only converts safely for ||domain^-anchored patterns; a broad pattern would block ordinary navigations, not just popups');
  }

  return {
    type: 'network',
    pattern,
    options,
    exception: isException,
    ...(lineHost !== null && { hostLine: true }),
    ...(lineHost !== null && HOST_LINE_UBO_TEXT.test(lineHost) && { textToUbo: true }),
  };
}

/**
 * Options that scope *cosmetic* filtering, mapped to their canonical name.
 *
 * uBO accepts a short spelling for each, and the lists this project fetches
 * use them heavily (unbreak.txt ships a whole `$ghide` section). Only the long
 * forms were recognised, so the short ones fell through to the network path
 * and became `allow` rules at a priority above every block — turning "do not
 * apply generic cosmetics here" into "disable all blocking on this domain".
 * Downstream matching is by canonical name, so aliases must normalise rather
 * than pass through.
 */
/** Set by `parseOptions` when it bails, so the skip reason can name the option. */
let lastUnsupportedOption = null;

/** The verbs DNR's `requestMethods` accepts (lowercase). */
const DNR_REQUEST_METHODS = new Set([
  'connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put', 'other',
]);

/**
 * `$header=` → `responseHeaders` needs Chrome ≥ 128 and the manifest floor is
 * 120, so the arm is implemented behind a build flag and stays off until the
 * floor decision (REMEDIATION §4.1 open question). Read per call, not at
 * module load, so a test can flip it.
 */
function headerConditionsEnabled() {
  return process.env.NULLIFY_ENABLE_HEADER_CONDITIONS === '1'
    || process.argv.includes('--enable-header-conditions');
}

/**
 * Split a `|`-delimited domain value into `{included, excluded}` by its `~`
 * prefix. An entry that is exactly `~` would become an empty-string domain
 * — Chrome rejects the whole rule at index time — so it refuses the option
 * (returns null, naming it) rather than silently dropping the entry, which
 * would ship the rule without the exclusion the author wrote. Mirrors the
 * Rust compiler's `split_domain_list`.
 */
function splitScopedDomainValue(key, value) {
  const included = [];
  const excluded = [];
  for (const entry of value.split('|')) {
    const trimmed = entry.trim();
    if (trimmed === '') continue;
    if (trimmed.startsWith('~')) {
      const host = trimmed.slice(1);
      if (host === '') {
        lastUnsupportedOption = `${key}=~ (empty exclusion entry)`;
        return null;
      }
      excluded.push(host);
    } else {
      included.push(trimmed);
    }
  }
  return { included, excluded };
}

/**
 * uBO's `$header=name[:[~]value]` → one DNR `HeaderInfo`. A `/regex/` value
 * has no DNR form (values are urlFilter-style patterns, plain text matching
 * as a substring — the same reading uBO gives a literal value), so it is
 * refused rather than shipped unconditional.
 */
function parseHeaderCondition(value) {
  const colon = value.indexOf(':');
  const name = (colon === -1 ? value : value.slice(0, colon)).trim().toLowerCase();
  if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) return null;
  if (colon === -1) return { header: name };
  let headerValue = value.slice(colon + 1);
  const negated = headerValue.startsWith('~');
  if (negated) headerValue = headerValue.slice(1);
  if (headerValue === '' || headerValue.startsWith('/')) return null;
  return negated
    ? { header: name, excludedValues: [headerValue] }
    : { header: name, values: [headerValue] };
}

const COSMETIC_SCOPE_OPTIONS = new Map([
  ['generichide', 'generichide'],
  ['ghide', 'generichide'],
  ['elemhide', 'elemhide'],
  ['ehide', 'elemhide'],
  ['specifichide', 'specifichide'],
  ['shide', 'specifichide'],
  ['genericblock', 'genericblock'],
]);

/**
 * Parse option string into a structured options object.
 * Returns null if the rule uses an option we choose not to handle.
 */
function parseOptions(optionsStr) {
  const options = {
    resourceTypes: [],
    excludedResourceTypes: [],
    initiatorDomains: [],
    excludedInitiatorDomains: [],
    requestDomains: [],
    excludedRequestDomains: [],
    requestMethods: [],
    excludedRequestMethods: [],
    responseHeaders: [],
    thirdParty: null, // null=any, true=3rd-party, false=1st-party
    redirect: null,
    redirectRule: null,
    removeparam: null,
    important: false,
    badfilter: false,
    matchCase: false,
    popup: false,
    all: false,
    // `inline-script` / `inline-font`: request types no network rule has.
    // parseLine makes a header filter of each (scripts/header-rules.mjs).
    inlineScript: false,
    inlineFont: false,
    // §5.6 — `document`/`doc` is the ONLY type the line names. Settled after
    // the loop; networkFilterToDNR reads it on `@@` lines.
    documentException: false,
    cosmeticScopeExceptions: [],
  };

  if (!optionsStr) return options;

  let namesDocument = false;
  for (let opt of optionsStr.split(',')) {
    opt = opt.trim();
    const negated = opt.startsWith('~');
    const optName = negated ? opt.slice(1) : opt;

    // `$~domain=x` is not a form uBO accepts; read as un-negated it scoped
    // the rule TO x instead of excluding it (§7.7a). The same holds for
    // every `key=` option, so refuse them all, as the Rust compiler does.
    if (negated && optName.includes('=')) {
      lastUnsupportedOption = `~${optName.slice(0, optName.indexOf('=') + 1)}`;
      return null;
    }

    if (RESOURCE_TYPE_MAP[optName]) {
      if (negated) {
        options.excludedResourceTypes.push(RESOURCE_TYPE_MAP[optName]);
      } else {
        options.resourceTypes.push(RESOURCE_TYPE_MAP[optName]);
        if (optName === 'document' || optName === 'doc') namesDocument = true;
      }
    } else if (optName === 'third-party' || optName === '3p') {
      options.thirdParty = negated ? false : true;
    } else if (optName === 'first-party' || optName === '1p') {
      options.thirdParty = negated ? true : false;
    } else if (optName.startsWith('domain=') || optName.startsWith('from=')) {
      // `$from=` is `$domain=` under its newer uBO name (§4.2). An entry
      // that is exactly `~` refuses the option (§7.7b — it used to ship an
      // empty-string domain Chrome rejects at index time, losing the whole
      // rule silently), and a value that resolves to nothing refuses it too
      // rather than shipping the rule unscoped.
      const key = optName.slice(0, optName.indexOf('='));
      const lists = splitScopedDomainValue(key, optName.slice(key.length + 1));
      if (!lists) return null;
      if (lists.included.length === 0 && lists.excluded.length === 0) {
        lastUnsupportedOption = `${key}= (empty)`;
        return null;
      }
      options.initiatorDomains.push(...lists.included);
      options.excludedInitiatorDomains.push(...lists.excluded);
    } else if (/^(?:to|denyallow|method|header)=/.test(optName)) {
      // §4.2 — the four modifiers DNR expresses one-to-one. Each fails
      // closed the way the Rust compiler does: a value that resolves to
      // nothing would ship the rule without the scope it asked for.
      const eqIdx = optName.indexOf('=');
      const key = optName.slice(0, eqIdx);
      const value = optName.slice(eqIdx + 1);
      if (key === 'to') {
        // Destination scoping → requestDomains; `~` entries → excludedRequestDomains.
        const lists = splitScopedDomainValue(key, value);
        if (!lists) return null;
        if (lists.included.length === 0 && lists.excluded.length === 0) {
          lastUnsupportedOption = 'to= (empty)';
          return null;
        }
        options.requestDomains.push(...lists.included);
        options.excludedRequestDomains.push(...lists.excluded);
      } else if (key === 'denyallow') {
        // "Block, except requests TO these hosts" → excludedRequestDomains.
        // uBO defines no `~` form for it.
        const lists = splitScopedDomainValue(key, value);
        if (!lists) return null;
        if (lists.excluded.length > 0 || lists.included.length === 0) {
          lastUnsupportedOption = 'denyallow= (empty or negated entry)';
          return null;
        }
        options.excludedRequestDomains.push(...lists.included);
      } else if (key === 'method') {
        // `$method=get|~post` → requestMethods / excludedRequestMethods,
        // lower-cased; a verb DNR does not know refuses the line.
        let any = false;
        for (const entry of value.split('|')) {
          const trimmed = entry.trim();
          if (trimmed === '') continue;
          const verbNegated = trimmed.startsWith('~');
          const verb = (verbNegated ? trimmed.slice(1) : trimmed).toLowerCase();
          if (!DNR_REQUEST_METHODS.has(verb)) {
            lastUnsupportedOption = `method=${verb}`;
            return null;
          }
          any = true;
          const target = verbNegated ? options.excludedRequestMethods : options.requestMethods;
          if (!target.includes(verb)) target.push(verb);
        }
        if (!any) {
          lastUnsupportedOption = 'method= (empty)';
          return null;
        }
      } else if (!headerConditionsEnabled()) {
        // `header=` without the flag: dropped and counted, as before.
        lastUnsupportedOption = optName;
        return null;
      } else {
        const headerInfo = parseHeaderCondition(value);
        if (!headerInfo) {
          lastUnsupportedOption = `${optName} (regex or empty header value has no DNR form)`;
          return null;
        }
        options.responseHeaders.push(headerInfo);
      }
    } else if (optName === 'important') {
      options.important = true;
    } else if (optName === 'all') {
      // Every resource type INCLUDING main_frame (§4.1). Resolved to the
      // concrete set in networkFilterToDNR, after every type option is seen.
      options.all = true;
    } else if (optName === 'badfilter') {
      // Pass-1 marker for the two-pass suppression in parseFilterList. The
      // rule itself must never ship; it exists to cancel its base form.
      options.badfilter = true;
    } else if (optName === 'match-case') {
      options.matchCase = !negated;
    } else if (optName.startsWith('redirect=') || optName.startsWith('redirect-rule=')
        || (optName === 'redirect-rule' && !negated)) {
      // uBO resource names are usually simple, but the value side can contain
      // '=' for base64-encoded fallbacks — slice past the FIRST '=' rather
      // than splitting, which would truncate anything after a second '='.
      // redirect-rule= is kept separate: it is conditional on another filter
      // blocking, which DNR cannot express, so parseLine skips those rules.
      // A bare `redirect-rule` has no value: on an exception it means "every
      // redirect", which is the only place the lists write it.
      const eqIdx = optName.indexOf('=');
      const value = eqIdx >= 0 ? optName.slice(eqIdx + 1) : '';
      if (optName.startsWith('redirect-rule')) options.redirectRule = value;
      else options.redirect = value;
    } else if (optName === 'empty' && !negated) {
      // uBO: `$empty` is `$redirect=empty`.
      options.redirect = 'empty';
    } else if (optName === 'mp4' && !negated) {
      // uBO: `$mp4` is `$media,redirect=noopmp4-1s`.
      options.redirect = 'noopmp4-1s';
      if (!options.resourceTypes.includes('media')) options.resourceTypes.push('media');
    } else if (optName.startsWith('removeparam=')) {
      options.removeparam = optName.slice(12);
    } else if (optName === 'popup') {
      options.popup = true;
      options.resourceTypes.push('main_frame');
    } else if (optName === 'inline-script' || optName === 'inline-font') {
      // A request type of its own: the scripts (or fonts) written into the
      // document. Named, it is a header filter beside whatever else the line
      // says; negated, it leaves out a type no network rule reaches anyway.
      if (!negated) options[optName === 'inline-script' ? 'inlineScript' : 'inlineFont'] = true;
    } else if (COSMETIC_SCOPE_OPTIONS.has(optName)) {
      // Cosmetic-scope exception hints — we no longer flip `important`
      // here. Setting the priority-bumped important flag used to mask real
      // cosmetic exception rules at DNR priority 5.
      options.cosmeticScopeException = true;
      if (!negated) options.cosmeticScopeExceptions.push(COSMETIC_SCOPE_OPTIONS.get(optName));
    } else if (!IGNORABLE_OPTIONS.has(optName)) {
      // Fail closed. An option we do not understand may be the one that
      // narrows the rule, so shipping the remainder over-blocks.
      lastUnsupportedOption = optName;
      return null;
    }
  }

  // §5.6 — on an exception, `$document` standing alone asks for more than its
  // type (see the action in networkFilterToDNR). `$popup` pushes `main_frame`
  // too and only ever meant "do not block this navigation"; a second type
  // (`$document,subdocument`), a negated one or `$all` makes the line an
  // ordinary typed allow.
  options.documentException = namesDocument
    && !options.popup
    && !options.all
    && options.excludedResourceTypes.length === 0
    && options.resourceTypes.every((type) => type === 'main_frame');

  return options;
}

/**
 * Detect nested quantifiers that cause exponential backtracking.
 * Patterns like (a+)+, (a*)+, (a+)*, (a*)*, (a+){2,}, etc. are dangerous.
 * Returns { safe: boolean, pattern?: string } — if not safe, pattern describes the issue.
 */
function detectNestedQuantifiers(pattern) {
  // Look for quantifier followed by quantifier (possibly with intermediate chars)
  // Quantifiers: * + ? {n} {n,} {n,m}
  const quantChar = '[*+?]';
  const quantGroup = '\\{\\d+(?:,\\d*)?\\}';

  // Pattern 1: (...)X where X is a quantifier and inside has quantifiable content
  // e.g., (a+)+, (ab*)*, ([0-9]+){2,}
  const nestedQuantRe = new RegExp(
    `(\\([^()]*(${quantChar}|${quantGroup})[^()]*\\)(${quantChar}|${quantGroup}))`,
    'g'
  );
  if (nestedQuantRe.test(pattern)) {
    return { safe: false, pattern: 'nested-quantifier' };
  }

  // Pattern 2: Adjacent quantifiers on same token: a*a+, a+a*, a{2,}a*, etc.
  const adjacentQuantRe = new RegExp(
    `(${quantChar}|${quantGroup})\\s*\\w*\\s*(${quantChar}|${quantGroup})`
  );
  if (adjacentQuantRe.test(pattern)) {
    return { safe: false, pattern: 'adjacent-quantifiers' };
  }

  return { safe: true };
}

/**
 * Estimate RE2 NFA instruction cost for a regex pattern.
 *
 * RE2 compiles to a Thompson NFA and never backtracks. Character classes
 * compile to per-RANGE byte-range instructions (so `[0-9a-z]` is 2
 * instructions, not 36, and `.` is one range, not 256 alternatives), and
 * `*`/`+` add a split instruction around the body rather than unrolling it.
 * Only BOUNDED quantifiers (`{n}`, `{n,m}`) unroll — those keep their upper
 * bound as a multiplier. The previous estimator costed `.` at 256 and
 * `*`/`+` at ×10, so any pattern containing `.*` blew the 500 budget: the
 * skip logs showed ~100 valid regex rules dropped with claimed costs like
 * 25617, against only 39 kept.
 */
/**
 * Instruction cost of matching "any character" under UTF-8.
 *
 * RE2 compiles a codepoint-spanning matcher (`.`, or a negated class) into an
 * alternation over 1-, 2-, 3- and 4-byte sequences rather than a single byte
 * range. Calibrated against the patterns Chrome actually refused at load.
 */
const UTF8_SPAN_COST = 5;

/**
 * Instruction budget for one regex rule.
 *
 * Chrome compiles `regexFilter` with RE2 under a 2KB memory cap and silently
 * skips the rule at ruleset-load time if it does not fit, logging to
 * chrome://extensions where nobody sees it. That cap buys far fewer
 * instructions than it sounds like: RE2 builds both a forward and a reverse
 * program, so a 79-character mostly-literal pattern can exceed it.
 *
 * Calibrated by bisection against what Chrome actually refused, over three
 * load cycles. The boundary is sharp and low: patterns scoring 85 and 86 were
 * refused, while 82 loaded. `nyaa\.land\/static\/[a-z0-9]{32}\.jpg$` is only
 * 38 characters and does not fit -- `{32}` of a two-range class unrolls to 64
 * instructions, doubled again by the reverse program.
 *
 * The budget sits at 80 rather than on the observed 82/85 boundary: this is a
 * model of RE2's compiler, not RE2, and sitting exactly on the edge means any
 * modelling error in an untested pattern shape ships a rule Chrome will drop.
 * One known-good rule is a cheap premium. Erring low costs little either way --
 * a rule we drop is recorded in rules/skipped/ and auditable, whereas a rule
 * Chrome drops is lost just as completely and silently.
 */
const MAX_REGEX_NFA_COST = 80;

function estimateRegexNfaCost(pattern) {
  let cost = 0;
  let i = 0;

  while (i < pattern.length) {
    if (pattern[i] === '[') {
      // Character class — cost = number of ranges, the unit RE2 compiles to.
      let j = i + 1;
      let negated = false;
      if (j < pattern.length && pattern[j] === '^') { negated = true; j++; }
      if (j < pattern.length && pattern[j] === ']') j++;
      while (j < pattern.length && pattern[j] !== ']') j++;
      const content = pattern.slice(i + (negated ? 2 : 1), j);
      let ranges = 0;
      for (let k = 0; k < content.length; k++) {
        if (content[k] === '\\') { ranges++; k++; continue; }
        if (k + 2 < content.length && content[k + 1] === '-') {
          ranges++;
          k += 2;
        } else { ranges++; }
      }
      // A negated class matches the complement, which under UTF-8 spans the
      // multi-byte space — RE2 emits the same byte-sequence alternation `.`
      // gets, not one extra range.
      const classCost = Math.max(1, ranges) + (negated ? UTF8_SPAN_COST : 0);
      i = j + 1;
      const [mult, next] = getQuantMult(pattern, i);
      cost += classCost * mult;
      i = next;
    } else if (pattern[i] === '\\' && i + 1 < pattern.length) {
      const ch = pattern[i + 1];
      // Shorthand classes by range count: \d = 1 range, \w = 4 (0-9A-Z_a-z),
      // \s = 3 (tab-CR, space, NBSP-ish), negations approximated the same.
      const shSize = ch === 'd' || ch === 'D' ? 2
                   : ch === 'w' || ch === 'W' ? 5
                   : ch === 's' || ch === 'S' ? 4
                   : ch === 'b' || ch === 'B' ? 2 : 1;
      i += 2;
      const [mult, next] = getQuantMult(pattern, i);
      cost += shSize * mult;
      i = next;
    } else if (pattern[i] === '.') {
      // Chrome runs RE2 over UTF-8, where `.` is not one byte-range but an
      // alternation covering 1- to 4-byte sequences. Costing it at 1 is what
      // let `.{100,}` patterns through to be rejected at load.
      i++;
      const [mult, next] = getQuantMult(pattern, i);
      cost += UTF8_SPAN_COST * mult;
      i = next;
    } else if (pattern[i] === '(' || pattern[i] === ')') {
      // Group bookkeeping (capture instructions) — cheap.
      cost++;
      i++;
    } else {
      cost++;
      const [mult, next] = getQuantMult(pattern, i + 1);
      cost += mult - 1;
      i = next;
    }
  }

  return cost;
}

/** Parse the quantifier at position i, returning [multiplier, nextIndex]. */
function getQuantMult(pattern, i) {
  if (i >= pattern.length) return [1, i];
  if (pattern[i] === '{') {
    // Handle {n}, {n,m}, and {n,} (open-ended — use lower bound as multiplier)
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
    if (m) {
      const lower = parseInt(m[1], 10);
      // m[2] is undefined for {n}, "" for {n,}, a number string for {n,m}
      const upper = m[2] !== undefined
        ? (m[2] === '' ? lower : parseInt(m[2], 10))
        : lower;
      return [upper, i + m[0].length];
    }
  }
  // `*` and `+` wrap the body in a split/loop pair — the body is NOT
  // unrolled by RE2, so the cost is body + O(1), modelled as ×2.
  if (pattern[i] === '+' || pattern[i] === '*') return [2, i + 1];
  if (pattern[i] === '?') return [1, i + 1];
  return [1, i];
}

// ---------------------------------------------------------------------------
// Safe Path Guard — prevents blocking critical infrastructure
// ---------------------------------------------------------------------------
const CRITICAL_SAFE_PATHS = [
  'youtube.com/youtubei/v1/player',
  'youtube.com/youtubei/v1/next',
  'youtube.com/youtubei/v1/browse',
  'youtube.com/youtubei/v1/log_event',
  'youtube.com/api/stats/',
  'googlevideo.com/videoplayback',
  'accounts.google.com/',
  'login.microsoftonline.com',
  'aexp-static.com',
];

// Drop reporter: populated by buildDNRRules, read by parseFilterList caller
// so every networkFilterToDNR/convertPatternToUrlFilter rejection is
// recorded with the original line and a human-readable reason.
let _currentDropSink = null;
function reportDrop(reason, pattern) {
  if (_currentDropSink) _currentDropSink.push({ reason, pattern });
}

function isUnsafeGlobalFragmentImageRedirect(pattern, options, exception) {
  if (exception || options.redirect === null) return false;
  if (options.important) return false;
  if (options.thirdParty !== null) return false;
  if (options.resourceTypes.length !== 1 || options.resourceTypes[0] !== 'image') return false;
  if (options.excludedResourceTypes.length > 0) return false;
  if (options.initiatorDomains.length > 0 || options.excludedInitiatorDomains.length > 0) return false;
  if (options.requestDomains.length > 0 || options.excludedRequestDomains.length > 0) return false;
  if (options.requestMethods.length > 0 || options.excludedRequestMethods.length > 0) return false;
  return /^\*\.(?:png|gif|jpe?g|svg)#$/.test(pattern);
}

/**
 * Normalise a `$domain=` list into what Chrome accepts for
 * `initiatorDomains` / `excludedInitiatorDomains`: lowercase, ASCII
 * (punycode), no empty entries.
 *
 * Chrome validates these at ruleset INDEXING time and rejects the whole rule
 * — so `$domain=foo.com|` (which parses to `["foo.com", ""]`), a stray
 * `$domain=Example.COM`, or `$domain=bücher.de` costs the entire filter, not
 * just the offending entry. Nothing upstream trips this today; one typo would.
 *
 * Returns `{ domains, unencodable }`. `unencodable` holds entries
 * `domainToASCII` could not encode at all; callers decide whether losing them
 * narrows the rule (fine) or widens it (drop the rule).
 */
function normalizeDomainList(domains) {
  const normalized = [];
  const unencodable = [];
  for (const raw of domains) {
    const trimmed = String(raw ?? '').trim();
    // An empty entry is pure upstream noise — dropping it changes no scope.
    if (trimmed === '') continue;
    const ascii = domainToASCII(trimmed.toLowerCase());
    if (!ascii) {
      unencodable.push(trimmed);
      continue;
    }
    if (!normalized.includes(ascii)) normalized.push(ascii);
  }
  return { domains: normalized, unencodable };
}

const DOMAIN_SCOPE_INITIATOR = { option: '$domain=', field: 'initiatorDomain', tag: 'domain' };
const DOMAIN_SCOPE_REQUEST = { option: '$to=/$denyallow=', field: 'requestDomain', tag: 'request-domain' };

/**
 * Resolve one side of a domain scope (initiator or request) to what the
 * DNR schema accepts, or report why the rule cannot ship.
 *
 * Wildcard entity domains (`gmx.*`) are invalid DNR domains — Chrome rejects
 * the whole rule at ruleset indexing. The bundled PSL is a curated stop-list
 * (membership predicate only), not an enumerable TLD set suitable for entity
 * expansion, so these entries cannot be expanded. Then normalise what is
 * left to the schema (§5.29). Both steps fail closed in each direction:
 *  - an EXCLUSION we cannot honour (wildcard or unencodable) would over-apply
 *    the rule → drop the rule;
 *  - a POSITIVE entry we cannot honour only narrows the rule → drop the
 *    entry; if none remain the rule would become unscoped → drop the rule.
 */
function resolveDomainScope(positive, excluded, pattern, scope) {
  if (excluded.some((d) => d.includes('*'))) {
    reportDrop(`wildcard-${scope.tag}-exclusion: ~entity.* in ${scope.option} cannot be expressed in DNR; dropping the rule rather than shipping it over-applied`, pattern);
    return null;
  }
  let domains = positive;
  if (domains.some((d) => d.includes('*'))) {
    domains = domains.filter((d) => !d.includes('*'));
    if (domains.length === 0) {
      reportDrop(`wildcard-${scope.tag}-only: entity.* is invalid as a DNR ${scope.field} and no PSL entity expansion is available`, pattern);
      return null;
    }
  }
  const normalizedExcluded = normalizeDomainList(excluded);
  if (normalizedExcluded.unencodable.length > 0) {
    reportDrop(`invalid-${scope.tag}-exclusion: ~${normalizedExcluded.unencodable[0]} is not encodable as an ASCII domain; dropping the rule rather than shipping it over-applied`, pattern);
    return null;
  }
  const normalizedPositive = normalizeDomainList(domains);
  if (domains.length > 0 && normalizedPositive.domains.length === 0) {
    reportDrop(`invalid-${scope.tag}-only: every ${scope.option} entry is empty or not encodable as an ASCII domain; dropping the rule rather than shipping it unscoped`, pattern);
    return null;
  }
  return { domains: normalizedPositive.domains, excluded: normalizedExcluded.domains };
}

/**
 * Convert a parsed network filter into a DNR rule object.
 * Returns null if conversion is not possible (reason is reported via reportDrop).
 */
/**
 * Resource types applied to security-list rules that name no type of their own.
 * Enumerated rather than left implicit precisely because omitting the field
 * excludes `main_frame`.
 */
const SECURITY_LIST_RESOURCE_TYPES = [
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font',
  'object', 'xmlhttprequest', 'ping', 'media', 'websocket', 'other',
];

/** Lists whose rules block malicious hosts outright, so navigations must match. */
const SECURITY_LIST_IDS = new Set(['malware']);

/**
 * DNR priority bands for statically compiled rules, lowest to highest.
 *
 * Everything above these is hand-maintained or runtime:
 *   1000    system-unbreak allows (rules/system-unbreak.json)
 *   1100    system-unbreak blocks that must beat a co-matching 1000 allow
 *   100000  the user allowlist's `allowAllRequests` — above every shipped
 *           rule, so "trust this site" always wins
 * `assertStaticRulePriorityBands` enforces that on every build.
 *
 * REDIRECT sits above BLOCK because at EQUAL priority DNR resolves
 * allow > block > redirect — so a co-matching EasyList block would defeat
 * every $redirect= stub and hard-block where uBO serves a working
 * placeholder, causing exactly the breakage the redirect exists to prevent.
 * One band up, the redirect wins over plain blocks while still losing to
 * every allow. $removeparam redirects intentionally stay in the BLOCK band:
 * if a URL is both blocked and param-stripped, blocking must win.
 */
const DNR_PRIORITY = {
  BLOCK: 1,
  REDIRECT: 2,
  ALLOW: 3,
  IMPORTANT_BLOCK: 4,
  IMPORTANT_REDIRECT: 5,
  IMPORTANT_ALLOW: 6,
};

/**
 * uBO's `redirect=<name>:N` ranks redirects that compete for one request:
 * the lists give a specific stand-in (`fuckadblock.js-3.2.0:5`) a rank so it
 * wins over a site-wide `*$script,redirect=noopjs,domain=…`. With every
 * redirect at one priority, which of two Chrome picks is unspecified.
 *
 * There is no free number inside a band, so a ranked redirect (N > 0) is
 * written ONE priority higher — the number its allow band has. That is safe
 * because of the same tie-break the bands rely on: at equal priority DNR
 * prefers allow, then block, then redirect. So a ranked redirect still loses
 * to every exception of its importance, beats every unranked redirect and
 * plain block below it, and loses to the block that withholds it. Two tiers
 * only: ranks are not ordered among themselves (5 against 10), and a negative
 * rank is treated as none.
 */
const RANKED_REDIRECT_STEP = 1;

// ---------------------------------------------------------------------------
// $redirect= — which file, in which form, for which request types
// ---------------------------------------------------------------------------

const REDIRECT_RESOURCES_DIR = path.resolve(__dirname, '..', REDIRECT_RESOURCE_DIR);

/**
 * The largest stand-in that is written into a rule as a `data:` URL. Above
 * it the inline form is an empty body of the same type: an XHR for a 14 KB
 * SDK is not something a page does, and 27 typeless filters name that SDK.
 */
const MAX_INLINE_REDIRECT_BYTES = 8192;

/**
 * Request types answered inline rather than from the package.
 *
 * `XMLHttpRequest.responseURL` and `Response.url` report where a redirect
 * ended, so an extension path there hands the page a `chrome-extension://`
 * URL to look at. uBO redirects XHR to a `data:` URL for the same reason;
 * every other type keeps the original URL wherever a page can read it.
 */
const INLINE_REDIRECT_TYPES = new Set(['xmlhttprequest']);

const inlineRedirectUrls = new Map();

/** A resource file as a `data:` URL: its bytes, or nothing when it is large. */
function inlineRedirectUrl(file) {
  if (!inlineRedirectUrls.has(file)) {
    const { mime } = resolveRedirectResource(file);
    const bytes = fs.readFileSync(path.join(REDIRECT_RESOURCES_DIR, file));
    const inline = bytes.length > 0 && bytes.length <= MAX_INLINE_REDIRECT_BYTES;
    inlineRedirectUrls.set(file, `data:${mime}${inline ? `;base64,${bytes.toString('base64')}` : ','}`);
  }
  return inlineRedirectUrls.get(file);
}

function redirectTargetFor(resource, type) {
  const file = redirectFileForType(resource, type);
  return INLINE_REDIRECT_TYPES.has(type)
    ? { url: inlineRedirectUrl(file) }
    : { extensionPath: redirectResourcePath(file) };
}

/**
 * How one `$redirect=` filter spreads over request types: a list of
 * `{ typeFields, redirect }`, the general case first.
 *
 * A filter that names types is compiled for exactly those — minus the
 * navigation, which is never sent to a stand-in. A filter that names none
 * answers every type, as it does in uBO; that takes an exclusion list,
 * because a DNR condition with neither list leaves `main_frame` out by
 * default and one with an exclusion list does not.
 */
function redirectVariants(resource, includedTypes, excludedTypes) {
  const variants = [];
  const add = (type) => {
    const redirect = redirectTargetFor(resource, type);
    const key = JSON.stringify(redirect);
    const same = variants.find((v) => v.key === key);
    if (same) same.typeFields.resourceTypes.push(type);
    else variants.push({ key, typeFields: { resourceTypes: [type] }, redirect });
  };

  if (includedTypes.length > 0) {
    for (const type of includedTypes) {
      if (type !== 'main_frame') add(type);
    }
    return variants;
  }

  const special = [...INLINE_REDIRECT_TYPES, ...Object.keys(resource.byType ?? {})];
  const general = {
    key: null,
    typeFields: { excludedResourceTypes: [...new Set([...excludedTypes, 'main_frame', ...special])] },
    redirect: { extensionPath: redirectResourcePath(resource.name) },
  };
  for (const type of special) {
    if (!excludedTypes.includes(type)) add(type);
  }
  return [general, ...variants];
}

/**
 * What a `@@…$redirect-rule` line asks for, in the shape
 * `cancellationCondition` (scripts/redirect-exceptions.mjs) reads — or
 * `{ unusable: reason }` when it cannot be honoured.
 *
 * Each refusal errs toward leaving the redirect in place: an exception this
 * build cannot write down exactly is not applied at all, rather than applied
 * to more requests than it names.
 */
function prepareRedirectException(parsed) {
  const { pattern, options } = parsed;
  if (isMatchAllPattern(pattern)) {
    return { unusable: 'redirect-exception-wildcard: excepts every URL, which would take one block rule per redirect this build emits' };
  }
  const { token } = parseRedirectValue(options.redirectRule ?? options.redirect ?? '');
  let resourceName = null;
  if (token !== '') {
    resourceName = resolveRedirectResource(token)?.name ?? null;
    if (resourceName === null) {
      return { unusable: `redirect-exception-unknown-resource: "${token}" is not a resource in src/shared/redirect-resources.js` };
    }
  }
  if (options.responseHeaders.length > 0) {
    return { unusable: 'redirect-exception-header: a $header= condition on a redirect exception is not translated' };
  }

  // Domain lists: an entity (`name.*`) is not a DNR domain. Dropping a
  // POSITIVE one only narrows the exception; an EXCLUDED one cannot be
  // dropped without applying the exception where it says not to.
  const domainSide = (positive, excluded, label) => {
    if (excluded.some((d) => d.includes('*'))) return { unusable: `redirect-exception-entity: ~entity.* in ${label} cannot be expressed` };
    const literal = positive.filter((d) => !d.includes('*'));
    if (positive.length > 0 && literal.length === 0) return { unusable: `redirect-exception-entity: only entity.* entries in ${label}` };
    const included = normalizeDomainList(literal);
    const left = normalizeDomainList(excluded);
    if (included.unencodable.length > 0 || left.unencodable.length > 0) {
      return { unusable: `redirect-exception-domain: an entry of ${label} is not encodable as an ASCII domain` };
    }
    return {
      domains: included.domains.length > 0 ? included.domains : null,
      excluded: left.domains.length > 0 ? left.domains : null,
    };
  };
  const initiator = domainSide(options.initiatorDomains, options.excludedInitiatorDomains, '$domain=');
  if (initiator.unusable) return initiator;
  const request = domainSide(options.requestDomains, options.excludedRequestDomains, '$to=');
  if (request.unusable) return request;

  const included = options.all
    ? []
    : options.resourceTypes.filter((t) => !options.excludedResourceTypes.includes(t));
  if (!options.all && options.resourceTypes.length > 0 && included.length === 0) {
    return { unusable: 'redirect-exception-types: every included type is also excluded' };
  }

  // The pattern as a urlFilter, for when the exception is the narrower of the
  // two; a pattern that does not convert can still be the wider one.
  let urlFilter = null;
  if (!(pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 1)) {
    const sink = _currentDropSink;
    _currentDropSink = null;
    try {
      urlFilter = convertPatternToUrlFilter(pattern);
    } finally {
      _currentDropSink = sink;
    }
  }

  return {
    pattern,
    urlFilter,
    resourceName,
    types: included.length > 0 ? included : null,
    excludedTypes: included.length === 0 && options.excludedResourceTypes.length > 0
      ? [...options.excludedResourceTypes]
      : null,
    thirdParty: options.thirdParty,
    initiatorDomains: initiator.domains,
    excludedInitiatorDomains: initiator.excluded,
    requestDomains: request.domains,
    excludedRequestDomains: request.excluded,
    requestMethods: options.requestMethods.length > 0 ? [...options.requestMethods] : null,
    excludedRequestMethods: options.excludedRequestMethods.length > 0 ? [...options.excludedRequestMethods] : null,
    // How many block rules this exception produced, across every list.
    matches: 0,
  };
}

/**
 * Convert a parsed network filter into its DNR rules.
 *
 * Most filters are one rule. A `$redirect=` filter can be several: its
 * request types may need different targets (see `redirectVariants`), and each
 * redirect it emits may be followed by block rules that withhold it where a
 * `@@…$redirect-rule` exception applies (`conversionOptions.redirectExceptions`).
 *
 * Returns `[]` if conversion is not possible; the reason goes to reportDrop.
 */
function networkFilterToDNRRules(parsed, conversionOptions = {}) {
  return convertNetworkFilter(parsed, conversionOptions) ?? [];
}

/** The first rule `networkFilterToDNRRules` emits, or null. */
function networkFilterToDNR(parsed, conversionOptions = {}) {
  return networkFilterToDNRRules(parsed, conversionOptions)[0] ?? null;
}

function convertNetworkFilter(parsed, conversionOptions = {}) {
  if (parsed.type !== 'network') return null;

  const { pattern, options, exception } = parsed;

  // $badfilter rules are pass-1 directives consumed by parseFilterList's
  // suppression pass; converting one would ship the very rule it cancels.
  if (options.badfilter) {
    reportDrop('badfilter-directive: consumed by two-pass suppression, never shipped as a rule', pattern);
    return null;
  }

  // `$domain=` / `$from=`: see resolveDomainScope for the two-direction rule.
  const initiatorScope = resolveDomainScope(
    options.initiatorDomains, options.excludedInitiatorDomains, pattern, DOMAIN_SCOPE_INITIATOR);
  if (!initiatorScope) return null;
  const initiatorDomains = initiatorScope.domains;
  const excludedInitiatorDomains = initiatorScope.excluded;

  // `$to=` / `$denyallow=` (§4.2): the same two-direction rule, on the
  // request side. A bare public suffix (`$to=com`) is kept: DNR accepts it
  // syntactically and it can only narrow the rule (REVIEW §9 on whether
  // Chrome honours it).
  const requestScope = resolveDomainScope(
    options.requestDomains, options.excludedRequestDomains, pattern, DOMAIN_SCOPE_REQUEST);
  if (!requestScope) return null;
  const requestDomains = requestScope.domains;
  const excludedRequestDomains = requestScope.excluded;

  // `||co.uk^` with no `$domain=` scope is as broad as `||com^`. Checked here
  // rather than in convertPatternToUrlFilter because only this scope knows
  // whether the rule is site-scoped.
  if (initiatorDomains.length === 0 && isUnscopedPublicSuffixAnchor(pattern)) {
    reportDrop('urlFilter: unscoped anchor on a public suffix — would match every domain registered under it', pattern);
    return null;
  }

  const lowerPattern = pattern.toLowerCase();
  for (const safePath of CRITICAL_SAFE_PATHS) {
    if (lowerPattern.includes(safePath)) {
      if (exception) { reportDrop(`critical-safe-path-exception: ${safePath} (already covered by allow rule)`, pattern); return null; }
      if (!options.important) {
        reportDrop(`critical-safe-path-block: ${safePath} (blocking would break extension/browser core flow)`, pattern);
        return null;
      }
    }
  }

  let urlFilter = null;
  let regexFilter = null;

  const patternBlacklist = [
    '://www.*.com/*.css|',
    'www.*.com/*.css',
  ];
  if (patternBlacklist.includes(pattern)) {
    reportDrop('upstream-blacklist: known broken/overly-broad pattern', pattern);
    return null;
  }

  // Chromium DNR matches against the full request URL, including fragments.
  // Legacy global sprite-killer rules such as `*.svg#$image,redirect-rule=1x1.gif`
  // are therefore too broad here and break modern app icon/sprite assets.
  if (isUnsafeGlobalFragmentImageRedirect(pattern, options, exception)) {
    reportDrop('unsafe-global-fragment-image-redirect: too broad under Chromium DNR fragment matching', pattern);
    return null;
  }

  if (pattern.startsWith('/') && pattern.endsWith('/')) {
    regexFilter = pattern.slice(1, -1);

    if (/\(\?[=!]|\(\?<[=!]|\\[1-9]|\(\?>|[*+?]\+|\(\?\(|\\k</.test(regexFilter)) {
      reportDrop('regex: uses RE2-unsupported syntax (lookaround/backref/possessive/named-backref)', pattern);
      return null;
    }
    if (/[^\x00-\x7F]/.test(regexFilter)) {
      reportDrop('regex: contains non-ASCII — DNR requires ASCII-only', pattern);
      return null;
    }
    if (regexFilter.length > 256) {
      reportDrop(`regex: source length ${regexFilter.length} > 256 (Chrome RE2 2KB program budget)`, pattern);
      return null;
    }

    // Check for nested/adjacent quantifiers (exponential backtracking risk)
    const nestedQuantCheck = detectNestedQuantifiers(regexFilter);
    if (!nestedQuantCheck.safe) {
      reportDrop(`regex: ${nestedQuantCheck.pattern} — exponential backtracking risk`, pattern);
      return null;
    }

    let quantProduct = 1;
    const quantRe4 = /\{(\d+)(?:,(\d+))?\}/g;
    let qm4;
    while ((qm4 = quantRe4.exec(regexFilter)) !== null) {
      quantProduct *= parseInt(qm4[2] ?? qm4[1], 10);
      if (quantProduct > 500) {
        reportDrop(`regex: quantifier product ${quantProduct} > 500 (nested-quantifier blowup)`, pattern);
        return null;
      }
    }

    const nfaCost = estimateRegexNfaCost(regexFilter);
    if (nfaCost > MAX_REGEX_NFA_COST) {
      reportDrop(`regex: estimated NFA cost ${nfaCost} > ${MAX_REGEX_NFA_COST} instructions (exceeds Chrome 2KB RE2 budget)`, pattern);
      return null;
    }

    try { new RegExp(regexFilter); } catch (e) {
      reportDrop(`regex: invalid JS regex syntax (${e.message})`, pattern);
      return null;
    }
  } else if (pattern === '' || pattern === '*') {
    // `*$script,3p,domain=x.com` is "every third-party script on x.com": a
    // condition with NO urlFilter (§4.2). With nothing to scope it, the same
    // line would match every request — that form keeps being dropped. The
    // scope test mirrors the Rust compiler's: a type set (`$all` included),
    // initiator domains, request domains or a party constraint; a type
    // EXCLUSION or a denyallow/method alone does not narrow it to a site.
    const scoped = options.all
      || options.resourceTypes.length > 0
      || initiatorDomains.length > 0
      || requestDomains.length > 0
      || options.thirdParty !== null;
    if (!scoped) {
      reportDrop('urlFilter: empty or matches-everything ("*") with nothing to scope it', pattern);
      return null;
    }
  } else {
    urlFilter = convertPatternToUrlFilter(pattern);
    if (!urlFilter) return null; // convertPatternToUrlFilter calls reportDrop itself
  }

  // `$all` is every type INCLUDING the document, on every list — the
  // navigation is what `||host^$all` on badware.txt exists to stop (§4.1).
  // An explicit type alongside it is contradictory; uBO keeps the superset,
  // so we do too. On an exception this is a plain `allow` over the same set
  // — `allowAllRequests` is `$document`'s job, not `$all`'s.
  // `$popup,document` names the navigation twice. A list with a type in it
  // twice is not a list Chrome is documented to accept, and it made the rule
  // differ from every other rule that means the same thing.
  const includedTypes = options.all ? [...SECURITY_LIST_RESOURCE_TYPES] : [...new Set(options.resourceTypes)];
  // DNR wants ONE of the two type lists; a type in both is rejected at
  // index time and the whole rule is lost (§7.7c). With an include set,
  // emit include minus exclude; if nothing is left the line asks for
  // nothing. An exclusion with no include set stays excludedResourceTypes.
  let resourceTypes = includedTypes;
  let excludedResourceTypes = [...new Set(options.excludedResourceTypes)];
  if (includedTypes.length > 0 && excludedResourceTypes.length > 0) {
    resourceTypes = includedTypes.filter((t) => !excludedResourceTypes.includes(t));
    if (resourceTypes.length === 0) {
      reportDrop('resource-types: every included type is also excluded — the rule matches nothing', pattern);
      return null;
    }
    excludedResourceTypes = [];
  }

  // §5.6 — uBO's `@@…$document` switches filtering off for the whole matching
  // page, not just for its navigation request. DNR's word for that is
  // `allowAllRequests` on the frame, which Chrome accepts on main_frame and
  // sub_frame only — the pair the runtime allowlist writes. Two shapes keep
  // the plain `allow` they always had, because DNR would read them as
  // something the author did not write:
  //  - `$domain=`/`$from=` and `$1p`/`$3p`. uBO tests both against the page
  //    itself; DNR tests them against whoever STARTED the navigation, so
  //    `@@*$document,domain=x.com` would un-filter every page x.com links to,
  //    and `$3p` — never true of a page in uBO — is true of every typed URL.
  //    (`$to=`/`$denyallow=` are the frame's own host in both; they carry.)
  //  - no pattern and no `$to=`: nothing names the page, so the rule would
  //    switch the blocker off everywhere.
  const allowsWholeFrame = exception && options.documentException
    && (urlFilter !== null || regexFilter !== null || requestDomains.length > 0)
    && initiatorDomains.length === 0 && excludedInitiatorDomains.length === 0
    && options.thirdParty === null;

  // What a `$redirect=` filter serves in place of the request:
  //  - a resource: one redirect rule per target (see redirectVariants);
  //  - `none`: uBO's "block, and let no stand-in answer" — a block placed in
  //    the redirect band, where at equal priority it outranks a redirect;
  //  - a name the table does not have: there is nothing to serve, but in uBO
  //    `$redirect=x` is a block AND a stand-in for it, and the block does not
  //    depend on the stand-in. The filter compiles as the plain block it is
  //    without its option — in the block band, so that a stand-in some other
  //    filter offers for the same request can still answer — and the missing
  //    name goes to the skip log. Emitting nothing would let the request
  //    through.
  // `:N`, uBO's rank among redirects competing for one request, is read off
  // the name here and applied to the priority below (RANKED_REDIRECT_STEP).
  let redirectResource = null;
  let redirectRank = 0;
  let standInMissing = false;
  if (!exception && options.redirect !== null) {
    const { token, priority } = parseRedirectValue(options.redirect);
    redirectRank = priority;
    if (token !== REDIRECT_NONE) {
      redirectResource = resolveRedirectResource(token);
      if (!redirectResource) {
        reportDrop(`redirect-unknown-resource: "${token}" is not a resource in src/shared/redirect-resources.js; the filter ships as a plain block`, pattern);
        standInMissing = true;
      }
    }
  }

  // Build condition. Everything but the request types is the same for every
  // rule one filter emits, so the types are passed in.
  const conditionWith = (typeFields) => {
    const condition = {};

    if (urlFilter) condition.urlFilter = urlFilter;
    if (regexFilter) condition.regexFilter = regexFilter;

    // ABP/uBO filters are case-insensitive unless $match-case; DNR's historical
    // default was case-SENSITIVE (Chrome <118), so EasyList's `/adframe.` never
    // matched `.../AdFrame.js`. State it explicitly in both directions rather
    // than relying on the version-dependent default.
    condition.isUrlFilterCaseSensitive = options.matchCase === true;

    Object.assign(condition, typeFields);

    if (initiatorDomains.length > 0) {
      condition.initiatorDomains = [...initiatorDomains];
    }
    if (excludedInitiatorDomains.length > 0) {
      condition.excludedInitiatorDomains = [...excludedInitiatorDomains];
    }
    if (requestDomains.length > 0) {
      condition.requestDomains = [...requestDomains];
    }
    if (excludedRequestDomains.length > 0) {
      condition.excludedRequestDomains = [...excludedRequestDomains];
    }
    if (options.requestMethods.length > 0) {
      condition.requestMethods = [...options.requestMethods];
    }
    if (options.excludedRequestMethods.length > 0) {
      condition.excludedRequestMethods = [...options.excludedRequestMethods];
    }
    if (options.responseHeaders.length > 0) {
      condition.responseHeaders = options.responseHeaders;
    }
    if (options.thirdParty === true) {
      condition.domainType = 'thirdParty';
    } else if (options.thirdParty === false) {
      condition.domainType = 'firstParty';
    }
    return condition;
  };

  // uBO ordering: a plain exception beats a plain block, but an $important
  // block beats that exception — overriding exceptions is the whole point of
  // $important, and the anti-circumvention lists depend on it. The previous
  // scheme (block 1, important 2, exception 3) let the exception always win,
  // so $important was inert. `allowAllRequests` from the user allowlist sits
  // far above all of these at priority 100000, and system-unbreak at
  // 1000/1100 — see DNR_PRIORITY and assertStaticRulePriorityBands.
  // $redirect= stubs sit one band above the blocks of the same importance so
  // a co-matching block cannot defeat them (see DNR_PRIORITY); $removeparam
  // stays in the block band so a co-matching block wins the tie.
  // A `$document` exception's `allowAllRequests` (§5.6) is an exception like
  // any other: same two allow bands, so an $important block still beats it.
  const blockPriority = options.important ? DNR_PRIORITY.IMPORTANT_BLOCK : DNR_PRIORITY.BLOCK;
  let rulePriority;
  if (exception) {
    rulePriority = options.important ? DNR_PRIORITY.IMPORTANT_ALLOW : DNR_PRIORITY.ALLOW;
  } else if (options.redirect !== null && !standInMissing) {
    rulePriority = (options.important ? DNR_PRIORITY.IMPORTANT_REDIRECT : DNR_PRIORITY.REDIRECT)
      + (redirectRank > 0 ? RANKED_REDIRECT_STEP : 0);
  } else {
    rulePriority = blockPriority;
  }

  if (redirectResource) {
    const variants = redirectVariants(redirectResource, resourceTypes, excludedResourceTypes);
    const rules = variants.map(({ typeFields, redirect }) => ({
      id: nextId(false),
      priority: rulePriority,
      condition: conditionWith(typeFields),
      action: { type: 'redirect', redirect },
    }));

    // The navigation. A redirect to a packaged file must never answer one —
    // the tab would land on a page of ours — but the filter still blocks it:
    // where it names the document (`$doc`, `$all`, `$popup`), and on a
    // security list, whose typeless filters exist to stop a navigation
    // (`coverDocuments`). A plain block, so an exception beats it as it
    // beats the filter in uBO.
    const blocksNavigation = resourceTypes.includes('main_frame')
      || (resourceTypes.length === 0 && conversionOptions.coverDocuments
        && !excludedResourceTypes.includes('main_frame'));
    const navigation = blocksNavigation
      ? [{
        id: nextId(false),
        priority: blockPriority,
        condition: conditionWith({ resourceTypes: ['main_frame'] }),
        action: { type: 'block' },
      }]
      : [];

    // Where a `@@…$redirect-rule` exception applies, a block at the SAME
    // priority takes the request away from the redirect and leaves it
    // blocked (scripts/redirect-exceptions.mjs).
    const withheld = [];
    for (const redirectException of conversionOptions.redirectExceptions ?? []) {
      for (const rule of rules) {
        const condition = cancellationCondition({
          condition: rule.condition,
          pattern,
          resourceName: redirectResource.name,
          // A joined `$redirect-rule=` takes its band from the block it
          // stands on and carries its own `$important` separately.
          important: options.redirectImportant ?? options.important,
        }, redirectException);
        if (!condition) continue;
        redirectException.matches += 1;
        withheld.push({ id: nextId(false), priority: rule.priority, condition, action: { type: 'block' } });
      }
    }
    return [...rules, ...navigation, ...withheld];
  }

  const typeFields = {};
  if (allowsWholeFrame) {
    typeFields.resourceTypes = ['main_frame', 'sub_frame'];
  } else if (resourceTypes.length > 0) {
    typeFields.resourceTypes = resourceTypes;
  } else if (conversionOptions.coverDocuments && !exception) {
    // A DNR condition with no resourceTypes matches every type EXCEPT
    // main_frame. For a malicious-URL list that silently removes the one case
    // that matters — the user navigating to the URL — so pin the full set.
    // Only applies where the filter author named no type of their own.
    typeFields.resourceTypes = [...SECURITY_LIST_RESOURCE_TYPES];
  }
  if (excludedResourceTypes.length > 0) {
    typeFields.excludedResourceTypes = excludedResourceTypes;
  }

  // Build action
  let action;
  if (allowsWholeFrame) {
    action = { type: 'allowAllRequests' };
  } else if (exception) {
    action = { type: 'allow' };
  } else if (options.removeparam) {
    action = {
      type: 'redirect',
      redirect: {
        transform: {
          queryTransform: {
            removeParams: [options.removeparam],
          },
        },
      },
    };
  } else {
    // A plain block — and `$redirect=none`, which is one in the redirect band.
    action = { type: 'block' };
  }

  return [{
    id: nextId(exception),
    priority: rulePriority,
    condition: conditionWith(typeFields),
    action,
  }];
}

// Common public TLDs — a ||TLD^ pattern matches EVERY domain with that TLD,
// which is far too broad (e.g. ||com^ blocks all of *.com). Reject them.
const KNOWN_TLDS = new Set([
  'com','net','org','gov','edu','mil','int','io','co','cc','tv','biz','info',
  'pro','me','name','mobi','app','dev','xyz','ai','ly','us','uk','de','fr',
  'it','es','nl','be','at','ch','se','no','fi','dk','pl','cz','sk','hu','ro',
  'bg','hr','si','rs','ru','ua','by','md','ge','am','az','kz','cn','jp','kr',
  'tw','hk','sg','my','id','ph','th','vn','au','nz','ca','br','in','mx','za',
  'eg','ng','ke','tz','gh','cm','ma','dz','tn','sd','et','eu','ar','cl',
  'pe','ve','ec','gt','hn','sv','cr','pa','cu','do','tt','bb','jm','bz',
]);

/**
 * True when the pattern is nothing but an anchor on a MULTI-label public
 * suffix (`||co.uk^`, `||com.br^`).
 *
 * The bare-TLD guard below only catches single labels, and widening it to
 * "anything whose first label is a TLD name" is what dropped 1,907 legitimate
 * filters (§4.3). Callers apply this only to rules that carry no `$domain=`
 * scope: `||cloudfront.net^$domain=a.example|b.example` is a deliberate,
 * narrow rule and there are several live ones, while an UNSCOPED block on a
 * whole public suffix matches every site under it.
 */
function isUnscopedPublicSuffixAnchor(pattern) {
  const m = /^\|\|([^|/*?^:]+)\^?$/.exec(pattern);
  if (!m) return false;
  const host = m[1].toLowerCase().replace(/\.+$/, '');
  return host.includes('.') && isPublicSuffix(host);
}

/** Convert ABP-style URL pattern to DNR urlFilter */
function convertPatternToUrlFilter(pattern) {
  const original = pattern;
  if (!pattern || pattern === '*') { reportDrop('urlFilter: empty or matches-everything ("*")', original); return null; }

  // No percent-decoding. Chrome matches urlFilter against the canonicalized
  // URL, which is still percent-encoded, so decoding produced filters
  // containing literal spaces that could never match — and turned valid ASCII
  // patterns like %D0%B0 into non-ASCII, which the guard below then dropped.

  if (pattern.length < 2) { reportDrop('urlFilter: pattern too short (<2 chars)', original); return null; }
  if (/[^\x00-\x7F]/.test(pattern)) { reportDrop('urlFilter: non-ASCII — Chrome DNR requires ASCII', original); return null; }
  if (pattern.startsWith('||*')) { reportDrop('urlFilter: ||* is invalid — wildcard cannot immediately follow domain anchor', original); return null; }
  if (pattern.indexOf('||', 1) !== -1) { reportDrop('urlFilter: || must only appear at pattern start', original); return null; }
  if (pattern === '||' || pattern === '|' || pattern === '^') { reportDrop('urlFilter: degenerate anchor-only pattern', original); return null; }

  if (pattern.startsWith('||')) {
    // Capture the WHOLE host portion, not just its first label. The previous
    // `[^.|/*?^]+` stopped at the first dot, so any pattern whose first
    // SUBDOMAIN label collided with a TLD name (`app`, `dev`, `tv`, `cc`,
    // `co`, `me`, `in`, …) was rejected as "anchors on TLD" despite anchoring
    // on a full multi-label host: 1,907 valid filters on a live corpus,
    // including `||app.adjust.com^`, `||app.link/_r?` and 35 `@@` exceptions
    // — 16 of them in unbreak.txt, so EasyPrivacy's block shipped while the
    // exception written to unbreak it was deleted.
    // A trailing dot is the root-label spelling of the same host, so `||com.`
    // is every bit as broad as `||com^`.
    const hostMatch = /^\|\|([^|/*?^:]+)/.exec(pattern);
    const host = hostMatch ? hostMatch[1].toLowerCase().replace(/\.+$/, '') : '';
    if (host && !host.includes('.') && KNOWN_TLDS.has(host)) {
      reportDrop(`urlFilter: ||${host}^ anchors on a bare TLD — would match every .${host} domain`, original);
      return null;
    }
  }

  return pattern;
}

// ---------------------------------------------------------------------------
// Main processing pipeline
// ---------------------------------------------------------------------------

/**
 * Canonical form of a parsed network filter for $badfilter matching.
 *
 * ABP semantics: `X$badfilter` cancels the filter whose text is `X` (with the
 * badfilter option removed). Matching is done on the parsed, normalised form
 * rather than raw text so option order and `domain=` list order do not defeat
 * the comparison. The badfilter flag itself is deliberately excluded.
 */
function canonicalNetworkKey(parsed) {
  const o = parsed.options;
  return JSON.stringify({
    p: parsed.pattern,
    e: !!parsed.exception,
    rt: [...o.resourceTypes].sort(),
    ert: [...o.excludedResourceTypes].sort(),
    id: [...o.initiatorDomains].sort(),
    eid: [...o.excludedInitiatorDomains].sort(),
    rd: [...o.requestDomains].sort(),
    xrd: [...o.excludedRequestDomains].sort(),
    rm: [...o.requestMethods].sort(),
    xrm: [...o.excludedRequestMethods].sort(),
    rh: o.responseHeaders,
    tp: o.thirdParty,
    r: o.redirect,
    rp: o.removeparam,
    imp: !!o.important,
    mc: o.matchCase === true,
    pop: o.popup === true,
    all: o.all === true,
    // A bare address uBO reads as text is not the filter `||address^` to a
    // `$badfilter`, though it compiles to the same rule (see `hostLineIn`).
    ...(parsed.textToUbo === true && { text: true }),
    // `X$script,badfilter` is not the filter `X$script,inline-script`.
    ...(o.inlineScript === true && { is: true }),
    ...(o.inlineFont === true && { if: true }),
  });
}

/**
 * Two-pass $badfilter suppression (prior review 4.1).
 *
 * Pass 1 collects the canonical forms of every `$badfilter` rule; pass 2
 * suppresses base rules whose canonical form matches. This replaces the
 * fail-closed interim behaviour (dropping `$badfilter` lines as unsupported),
 * which kept the badfilter itself from shipping as a block but left the rule
 * it was written to cancel fully active.
 *
 * Scope: `badfilterKeys` may be supplied by the caller to suppress against the
 * WHOLE corpus rather than one list. This matters because the primary consumer
 * of the feature targets other lists: unbreak.txt ships 204 `$badfilter`
 * entries, **none** of which match a rule in unbreak.txt itself while 34 exactly
 * match live EasyList/EasyPrivacy rules (`||sumo.com^`, `||exoclick.com^`,
 * `/ga_setup.js`, …). Per-list scope therefore delivered ~0% of the feature to
 * the list that exists to use it. uBO scopes to the enabled lists; corpus-wide
 * is the closest static approximation and errs toward fewer broken sites.
 *
 * Always returns the list's OWN badfilter keys so a two-phase build can union
 * them across lists before the suppressing pass.
 */
function applyBadfilterSuppression(networkRules, badfilterKeys = null) {
  const listBadfilterKeys = new Set();
  const baseRules = [];
  for (const rule of networkRules) {
    if (rule.options?.badfilter) listBadfilterKeys.add(canonicalNetworkKey(rule));
    else baseRules.push(rule);
  }
  const badKeys = badfilterKeys || listBadfilterKeys;
  if (badKeys.size === 0) {
    return { rules: baseRules, suppressed: [], badfilterKeys: listBadfilterKeys };
  }

  const kept = [];
  const suppressed = [];
  for (const rule of baseRules) {
    if (badKeys.has(canonicalNetworkKey(rule))) suppressed.push(rule);
    else kept.push(rule);
  }
  return { rules: kept, suppressed, badfilterKeys: listBadfilterKeys };
}

/**
 * Parse a complete filter list text into categorized rule sets.
 * Also collects full skip records: every non-blank/non-comment line
 * that parseLine rejects is recorded with the reason.
 */
function parseFilterList(text) {
  const networkRules = [];
  const cosmeticRules = [];
  const cosmeticExceptions = [];
  const genericCosmeticExceptionDomains = [];
  const scriptletRules = [];
  const scriptletExceptions = [];
  // `@@…$redirect-rule` lines, with their text: they act on other filters'
  // redirects — usually another list's — so the build resolves them once
  // every list is parsed (`resolveRedirectExceptions`). Until then they are
  // neither rules nor skips.
  const redirectExceptions = [];
  // Host-anchored `$redirect-rule=` lines, with their text: each becomes a
  // redirect only if a block rule that ships — in any list — covers it, so
  // the build resolves them once every list's rules are final.
  const redirectRuleCandidates = [];
  // Site-wide `$redirect-rule=` lines (`*$script,redirect-rule=…,domain=…`),
  // with their text: each is joined, with the others of its group, to the
  // hosts every ruleset file blocks outright, once the files are cut.
  const redirectRuleSiteCandidates = [];
  // `$csp=`, `$inline-script`, `$inline-font` lines and the
  // `@@` lines against them, with their text. They block nothing and an
  // exception to them allows nothing, so they are kept out of the network
  // rules; the build compiles them once every list is parsed, because an
  // exception narrows filters in any list (`resolveHeaderFilters`).
  const headerFilters = [];
  const headerExceptions = [];
  const skippedRecords = []; // [{ reason, line }]
  // Lines that were only a host or an address, read as `||host^`.
  let hostLines = 0;

  for (const line of text.split('\n')) {
    const parsed = parseLine(line);
    if (!parsed || parsed.skip) {
      if (parsed && parsed.skip && parsed.reason) {
        skippedRecords.push({ reason: parsed.reason, line: line.trim() });
      }
      continue;
    }

    // (Tested before anything is allocated: this runs for every line of
    // every list, and a few dozen of them are header lines.)
    if (parsed.companions !== undefined || parsed.type === 'header-modifier' || parsed.type === 'header-exception') {
      for (const header of [parsed, ...(parsed.companions ?? [])]) {
        if (header.type === 'header-modifier') headerFilters.push({ parsed: header, line: line.trim() });
        else if (header.type === 'header-exception') headerExceptions.push({ parsed: header, line: line.trim() });
      }
    }

    if (parsed.type === 'network') {
      networkRules.push(parsed);
      if (parsed.hostLine) hostLines += 1;
    } else if (parsed.type === 'redirect-exception') {
      redirectExceptions.push({ parsed, line: line.trim() });
    } else if (parsed.type === 'redirect-rule') {
      redirectRuleCandidates.push({ parsed, line: line.trim() });
    } else if (parsed.type === 'redirect-rule-site') {
      redirectRuleSiteCandidates.push({ parsed, line: line.trim() });
    } else if (parsed.type === 'cosmetic-scope-exception') {
      if (parsed.scopes.includes('generichide') || parsed.scopes.includes('elemhide')) {
        genericCosmeticExceptionDomains.push(...parsed.domains);
      }
    } else if (parsed.type === 'cosmetic') {
      if (parsed.exception) cosmeticExceptions.push(parsed);
      else cosmeticRules.push(parsed);
    } else if (parsed.type === 'scriptlet') {
      scriptletRules.push(parsed);
    } else if (parsed.type === 'scriptlet-exception') {
      scriptletExceptions.push(parsed);
    }
  }

  // Two-pass $badfilter suppression: badfilter rules never ship, and the base
  // rules they cancel are removed with a skip record for the log. The full
  // build then runs a second, corpus-wide pass over `networkRules` using the
  // union of every list's `badfilterKeys` (see buildFromVendoredLists).
  const {
    rules: survivingNetworkRules,
    suppressed,
    badfilterKeys,
  } = applyBadfilterSuppression(networkRules);
  for (const rule of suppressed) {
    skippedRecords.push({
      reason: 'badfilter-suppressed: cancelled by a matching $badfilter rule in this list',
      line: rule.pattern,
    });
  }

  return {
    networkRules: survivingNetworkRules,
    hostLines,
    badfilterKeys,
    cosmeticRules,
    cosmeticExceptions,
    genericCosmeticExceptionDomains: dedupeDomains(genericCosmeticExceptionDomains),
    scriptletRules,
    scriptletExceptions,
    redirectExceptions,
    redirectRuleCandidates,
    redirectRuleSiteCandidates,
    headerFilters,
    headerExceptions,
    skippedRecords,
  };
}

/**
 * Resolve every list's host-anchored `$redirect-rule=` lines against the
 * block rules the corpus ships (scripts/redirect-rule-join.mjs).
 *
 * Nothing is added to any list here. A filter that some block rule covers is
 * recorded AGAINST that block rule, and `buildDNRRules` emits it directly
 * after the rule, in the rule's own list: a ruleset file can be switched off
 * at run time, and the redirect must go when the block it stands on goes.
 * A filter no block covers goes to its list's skip log now; one whose joins
 * all fail to ship is logged by `reportUnshippedRedirectRules` afterwards.
 *
 * @param {Array<{ parsed: object, networkRules: object[] }>} lists  one entry
 *   per list, `networkRules` being what the list ships (after `$badfilter`
 *   suppression and truncation).
 * @returns {{ joined: Map<object, Array<{ rule: object, candidate: object }>>,
 *             candidates: Array<{ line: string, source: object, shipped: number }>,
 *             skipped: number }}
 *   `joined` maps a parsed block rule to the `$redirect=` filters that stand
 *   on it — pass it to `buildDNRRules` as `joinedRedirects`. `candidates` has
 *   one record per joined filter; `shipped` counts the DNR rules it became.
 *   `skipped` counts the filters that were not joined, and logged here.
 */
function resolveRedirectRuleCandidates(lists) {
  const keyOf = (parsed) => `${canonicalNetworkKey(parsed)}\n${parsed.options.redirectRule}`;

  // `X$badfilter` cancels the filter X wherever it is written, as it does for
  // every other network filter. The directive itself is never a candidate.
  const cancelledBy = new Map(); // key → the lists holding a directive for it
  for (const entry of lists) {
    for (const { parsed } of entry.parsed.redirectRuleCandidates ?? []) {
      if (!parsed.options.badfilter) continue;
      const key = keyOf(parsed);
      if (!cancelledBy.has(key)) cancelledBy.set(key, new Set());
      cancelledBy.get(key).add(entry);
    }
  }

  const asked = lists.flatMap((entry) => (entry.parsed.redirectRuleCandidates ?? []).map(({ parsed }) => parsed));
  const index = buildBlockIndex(lists.flatMap((entry) => entry.networkRules), asked);
  const joined = new Map();
  const candidates = [];
  let skipped = 0;
  for (const entry of lists) {
    for (const { parsed, line } of entry.parsed.redirectRuleCandidates ?? []) {
      if (parsed.options.badfilter) continue;
      const cancelling = cancelledBy.get(keyOf(parsed));
      if (cancelling) {
        entry.parsed.skippedRecords.push({
          reason: cancelling.has(entry)
            ? 'badfilter-suppressed: cancelled by a matching $badfilter rule in this list'
            : 'badfilter-suppressed-cross-list: cancelled by a matching $badfilter rule in another shipped list',
          line,
        });
        skipped += 1;
        continue;
      }
      const result = joinRedirectRule(index, parsed);
      if (result.skip) {
        entry.parsed.skippedRecords.push({ reason: result.skip, line });
        skipped += 1;
        continue;
      }
      const candidate = { line, source: entry.parsed, shipped: 0 };
      candidates.push(candidate);
      for (const { block, rule } of result.joins) {
        if (!joined.has(block)) joined.set(block, []);
        joined.get(block).push({ rule, candidate });
      }
    }
  }
  return { joined, candidates, skipped };
}

/**
 * Close the books on `resolveRedirectRuleCandidates` once every list is
 * compiled: a filter that was joined to a block but became no DNR rule — the
 * block did not convert, or the redirect did not — is logged in its own list.
 *
 * @returns {{ emitted: number, skipped: number }} joined filters that ship,
 *   and joined filters that do not.
 */
function reportUnshippedRedirectRules(candidates) {
  let emitted = 0;
  let skipped = 0;
  for (const candidate of candidates) {
    if (candidate.shipped > 0) {
      emitted += 1;
      continue;
    }
    skipped += 1;
    candidate.source.skippedRecords.push({
      reason: 'redirect-rule-not-shipped: a block rule covers this URL, but that block or the redirect itself did not convert to a DNR rule',
      line: candidate.line,
    });
  }
  return { emitted, skipped };
}

// ---------------------------------------------------------------------------
// Site-wide `$redirect-rule=` → one redirect per ruleset file, over the hosts
// that file blocks outright (scripts/redirect-rule-sites.mjs)
// ---------------------------------------------------------------------------

/**
 * Room kept in every ruleset file for the site-wide join, which is appended
 * once the file has been cut: it depends on what the cut left in the file.
 * It is one rule per party and 10,000 hosts, a handful per file; the build
 * fails rather than write more than this.
 */
const SITE_JOIN_ROOM = 64;

/** The rules the join wrote, and the shields written for it: `assertSiteJoinsYield` tells them from stand-ins. */
const siteJoinRules = new WeakSet();
const siteShieldRules = new WeakSet();

const isUnderName = (name, domain) => name === domain || name.endsWith(`.${domain}`);
const literalDomains = (names) => normalizeDomainList(names.filter((name) => !name.includes('*'))).domains;
/** Whether a filter's type options reach a request type. */
const optionsReach = (options, type) => !options.excludedResourceTypes.includes(type)
  && (options.all || options.resourceTypes.length === 0 || options.resourceTypes.includes(type));

/**
 * Take `names` out of a group's sites: a site at or under one of them is no
 * longer joined, and a name under a site that stays is one the join rules
 * exclude (`excludedInitiatorDomains`).
 */
function leaveSitesOut(group, names) {
  group.sites = group.sites.filter((site) => !names.some((name) => isUnderName(site, name)));
  for (const name of names) {
    if (group.sites.some((site) => name !== site && isUnderName(name, site)) && !group.excludedSites.includes(name)) group.excludedSites.push(name);
  }
}

/**
 * `@@*$script,redirect-rule,domain=site`: no stand-in on that site at all.
 *
 * For the `$redirect=` filters that is "a block for each redirect this build
 * emits" and stays refused (`redirect-exception-wildcard`, logged when the
 * exceptions are collected). For the join it is nothing but the site taken
 * out of the list. An exception narrower than a site (a party, a method, a
 * `to=`, a `~site`) is not applied as if it were the whole site.
 */
function applySiteWideExceptions(group, parsedLists) {
  for (const list of parsedLists) {
    for (const { parsed, line } of list.redirectExceptions ?? []) {
      const { pattern, options } = parsed;
      if (options.badfilter || !isMatchAllPattern(pattern)) continue;
      // Only one that `resolveRedirectExceptions` kept and could not apply.
      const record = list.skippedRecords.find((entry) => entry.line === line && entry.reason.startsWith('redirect-exception-wildcard'));
      if (!record) continue;
      const { token } = parseRedirectValue(options.redirectRule ?? options.redirect ?? '');
      if (token !== '' && resolveRedirectResource(token)?.name !== group.resource.name) continue;
      if (!group.types.every((type) => optionsReach(options, type))) continue;
      if (options.thirdParty !== null || options.excludedInitiatorDomains.length > 0
        || options.requestDomains.length > 0 || options.excludedRequestDomains.length > 0
        || options.requestMethods.length > 0 || options.excludedRequestMethods.length > 0
        || options.responseHeaders.length > 0) continue;
      const sites = literalDomains(options.initiatorDomains);
      if (options.initiatorDomains.length > 0 && sites.length === 0) continue; // entities only: no site to take out
      if (sites.length === 0) group.sites = []; // on every site
      else leaveSitesOut(group, sites);
      group.siteExceptions += 1;
      record.reason = 'redirect-exception-site-wide: applied to the site-wide redirect-rule join, by leaving its sites out of it; '
        + 'a stand-in that a $redirect= filter serves there is not withheld, which would take a block rule for each one';
    }
  }
}

/**
 * Keep a group's join clear of the `$redirect=` stand-ins it would be level
 * with, and return the filters that have to be written once more for it.
 *
 * The join is a redirect in the band of every unranked stand-in, and between
 * two redirects of one priority DNR promises nothing (Chromium gives it to
 * the rule without a urlFilter, which is the join). A stand-in that serves
 * something else than the join does must keep its requests, so for each such
 * filter, in any list, that can answer a request of the group's types on a
 * joined site:
 *
 *   - anchored on a host (or limited by `to=`): the join leaves that host
 *     out (`group.yieldHosts`);
 *   - limited to sites by `domain=`: those sites are not joined;
 *   - neither — `/prebid-ads.js$script,redirect=prebid-ads.js`, a path on
 *     any host and any site — there is nothing the join could leave out.
 *     The filter is compiled a second time, for the joined sites and with a
 *     rank, which puts it one band up: where its lists would have put it had
 *     they ranked it against a site-wide `noopjs` (`RANKED_REDIRECT_STEP`).
 *     That copy (a "shield") follows its filter into the filter's own file.
 *
 * A shield is level with the ranked stand-ins and above a `redirect=none`
 * block of the plain band. It and the join both keep off the hosts such a
 * filter names WHOLE; for a URL that two filters with a path both name, the
 * shield may answer where a ranked stand-in answered before. That is the one
 * thing here that is not exact.
 *
 * A ranked stand-in is a band above the join, an `$important` one further
 * up, and `redirect=none` is a block, which beats a redirect it is level
 * with: none of those can lose a request to it.
 *
 * @returns {Map<object, object[]>} parsed filter → its shields
 */
function standInsToYieldTo(group, parsedLists) {
  const sameAnswer = (resource) => group.types.every((type) =>
    JSON.stringify(redirectTargetFor(resource, type)) === JSON.stringify(redirectTargetFor(group.resource, type)));
  const sites = [];
  const unshieldable = []; // filters on every site with no host: [parsed, token]
  const whole = new Set(); // hosts a ranked stand-in or a `redirect=none` names whole
  for (const list of parsedLists) {
    for (const parsed of list.networkRules) {
      const { options, pattern } = parsed;
      if (parsed.exception || options.redirect === null || options.badfilter || options.important) continue;
      if (!group.types.some((type) => optionsReach(options, type))) continue;
      const { token, priority: rank } = parseRedirectValue(options.redirect);
      const where = hostOfPattern(pattern);
      if (rank > 0 || token === REDIRECT_NONE) {
        if (where.kind === 'host' && where.whole) whole.add(where.host);
        continue;
      }
      const resource = resolveRedirectResource(token);
      if (!resource || sameAnswer(resource)) continue; // a plain block, or the answer the join gives
      // The sites it is limited to. Entity entries are never written; a
      // filter with nothing else is no rule at all.
      const own = literalDomains(options.initiatorDomains);
      if (options.initiatorDomains.length > 0 && own.length === 0) continue;
      const met = own.filter((name) => group.sites.some((site) => isUnderName(site, name) || isUnderName(name, site)));
      if (own.length > 0 && met.length === 0) continue; // on no joined site
      const to = literalDomains(options.requestDomains);
      if (where.kind === 'host') group.yieldHosts.add(where.host);
      else if (to.length > 0) for (const host of to) group.yieldHosts.add(host);
      else if (own.length > 0) sites.push(...met);
      else unshieldable.push([parsed, token]);
    }
  }
  if (sites.length > 0) leaveSitesOut(group, sites);
  for (const host of whole) group.yieldHosts.add(host);

  const shields = new Map();
  for (const [parsed, token] of unshieldable) {
    const { options } = parsed;
    const on = group.sites.filter((site) => !options.excludedInitiatorDomains.some((out) => isUnderName(site, out)));
    if (on.length === 0) continue;
    shields.set(parsed, [{
      ...parsed,
      options: {
        ...options,
        resourceTypes: [...group.types],
        excludedResourceTypes: [],
        all: false,
        initiatorDomains: on,
        excludedInitiatorDomains: [...options.excludedInitiatorDomains, ...group.excludedSites],
        excludedRequestDomains: [...new Set([...options.excludedRequestDomains, ...whole])],
        redirect: `${token}:1`,
      },
    }]);
    group.shields += 1;
  }
  return shields;
}

/**
 * Sort every list's site-wide `$redirect-rule=` filters into the groups the
 * build joins (`SHIPPED_SITE_GROUPS`), and log the rest in their own lists.
 *
 * A group's sites are those of all its filters, from every list: which lists
 * are on is not known at build time, and the rule stands in the file of the
 * blocks, not of the filter (see the module). Sites a `@@*$…redirect-rule`
 * exception names are then taken out, and so is whatever a `$redirect=`
 * stand-in needs the join to keep clear of (`standInsToYieldTo`).
 *
 * Call it after `resolveRedirectExceptions`, as the build does.
 *
 * @param {Array<{ redirectRuleSiteCandidates?: object[], redirectExceptions?: object[], networkRules: object[], skippedRecords: object[] }>} parsedLists
 * @returns {{ groups: object[], shields: Map<object, object[]>, filters: { total: number, grouped: number, skipped: number } }}
 *   each group: `{ key, types, party, resource, sites, excludedSites,
 *   yieldHosts, members, … }` and counters that `joinSiteRedirects` fills in
 *   as the files are joined. `shields` goes to `buildDNRRules` as
 *   `conversionOptions.siteShields`.
 */
function resolveSiteRedirectRules(parsedLists) {
  const keyOf = (parsed) => `${canonicalNetworkKey(parsed)}\n${parsed.options.redirectRule}`;

  // `X$badfilter` cancels the filter X wherever it is written.
  const cancelledBy = new Map(); // key → the lists holding a directive for it
  for (const list of parsedLists) {
    for (const { parsed } of list.redirectRuleSiteCandidates ?? []) {
      if (!parsed.options.badfilter) continue;
      const key = keyOf(parsed);
      if (!cancelledBy.has(key)) cancelledBy.set(key, new Set());
      cancelledBy.get(key).add(list);
    }
  }

  const groups = new Map();
  const filters = { total: 0, grouped: 0, skipped: 0 };
  for (const list of parsedLists) {
    for (const { parsed, line } of list.redirectRuleSiteCandidates ?? []) {
      if (parsed.options.badfilter) continue;
      filters.total += 1;
      const refuse = (reason) => {
        list.skippedRecords.push({ reason, line });
        filters.skipped += 1;
      };
      const cancelling = cancelledBy.get(keyOf(parsed));
      if (cancelling) {
        refuse(cancelling.has(list)
          ? 'badfilter-suppressed: cancelled by a matching $badfilter rule in this list'
          : 'badfilter-suppressed-cross-list: cancelled by a matching $badfilter rule in another shipped list');
        continue;
      }
      const { token, priority: rank } = parseRedirectValue(parsed.options.redirectRule);
      const resource = token === '' ? null : resolveRedirectResource(token);
      const placed = siteGroupOf(parsed.options, resource, rank);
      if (placed.skip) {
        refuse(placed.skip);
        continue;
      }
      // An entity (`name.*`) is not a DNR domain; the sites that are spelled
      // out still get their stand-ins.
      const domains = literalDomains(parsed.options.initiatorDomains);
      if (domains.length === 0) {
        refuse('redirect-rule-site-entity-only: every site it names is an entity (name.*) or cannot be encoded, and DNR has no entity scope');
        continue;
      }
      if (!isShippedSiteGroup(placed.group)) {
        refuse('redirect-rule-site-group-not-built: every group of site-wide redirect-rule filters repeats each file\'s blocked hosts, '
          + 'about 2.5 MB of rules a group; only the groups in SHIPPED_SITE_GROUPS (scripts/redirect-rule-sites.mjs) are built');
        continue;
      }
      const key = siteGroupKey(placed.group);
      if (!groups.has(key)) {
        groups.set(key, {
          ...placed.group, key, resource, sites: new Set(), excludedSites: [], yieldHosts: new Set(), members: [],
          named: 0, siteExceptions: 0, shields: 0, rules: 0, withheld: 0, hosts: 0, bytes: 0, files: 0,
        });
      }
      const group = groups.get(key);
      for (const site of domains) group.sites.add(site);
      group.members.push({ line, source: list });
      filters.grouped += 1;
    }
  }

  const shields = new Map();
  for (const group of groups.values()) {
    group.sites = [...group.sites].sort();
    group.named = group.sites.length;
    applySiteWideExceptions(group, parsedLists);
    for (const [parsed, copies] of standInsToYieldTo(group, parsedLists)) shields.set(parsed, [...(shields.get(parsed) ?? []), ...copies]);
    group.excludedSites.sort();
  }
  return { groups: [...groups.values()], shields, filters };
}

/**
 * The site-wide stand-ins for one ruleset file: for each group, redirect
 * rules over the hosts `fileRules` block outright, and a block wherever a
 * `@@…$redirect-rule` exception withholds the stand-in.
 *
 * `fileRules` are the file's rules as it was cut. What is returned goes into
 * that same file and nowhere else: each rule names a host only because a
 * block rule of this file blocks it.
 *
 * @param {object[]} fileRules
 * @param {{ groups: object[] }} siteRedirects  from `resolveSiteRedirectRules`
 * @param {{ redirectExceptions?: object[] }} [corpus]
 * @returns {object[]} the rules to append
 */
function joinSiteRedirects(fileRules, siteRedirects, { redirectExceptions = [] } = {}) {
  const added = [];
  const lastTwoLabels = (host) => host.split('.').slice(-2).join('.');
  for (const group of siteRedirects.groups) {
    if (group.sites.length === 0) continue;
    // Plain blocks only. Over an `$important` block the stand-in would sit in
    // the band of the `$important` stand-ins, with those to keep clear of.
    const blocked = hostsBlockedOutright(fileRules, {
      types: group.types,
      bareHostOf: (rule) => mergeableHostOf(rule),
      bands: [DNR_PRIORITY.BLOCK],
    });
    const priority = DNR_PRIORITY.REDIRECT;
    const siteSuffixes = new Set(group.sites.map(lastTwoLabels));
    const yieldHosts = [...group.yieldHosts];
    const own = [];
    // One target per request type (an XHR is answered inline): `redirectVariants`.
    for (const { typeFields, redirect } of redirectVariants(group.resource, group.types, [])) {
      for (const entry of blocked) {
        const domainType = joinDomainType(entry.party, group.party);
        if (domainType === undefined) continue;
        let hosts = entry.hosts;
        // A block for first-party requests only is stood on where the host
        // can be first-party to a joined site, which takes the same site.
        if (domainType === 'firstParty') hosts = hosts.filter((host) => siteSuffixes.has(lastTwoLabels(host)));
        // A host a stand-in is anchored on, or a host under it, is not named.
        if (yieldHosts.length > 0) hosts = hosts.filter((host) => !yieldHosts.some((name) => isUnderName(host, name)));
        if (hosts.length === 0) continue;
        const scope = {
          initiatorDomains: [...group.sites],
          ...(group.excludedSites.length > 0 && { excludedInitiatorDomains: [...group.excludedSites] }),
          resourceTypes: [...typeFields.resourceTypes],
          ...(domainType !== null && { domainType }),
        };
        for (const part of equalParts(hosts, MAX_HOSTS_PER_MERGED_RULE)) {
          // …and one under a named host is excluded by name.
          const named = new Set(part);
          const excluded = yieldHosts.filter((name) => {
            for (let dot = name.indexOf('.'); dot !== -1; dot = name.indexOf('.', dot + 1)) {
              if (named.has(name.slice(dot + 1))) return true;
            }
            return false;
          });
          const rule = {
            id: nextId(false),
            priority,
            condition: { requestDomains: part, ...(excluded.length > 0 && { excludedRequestDomains: excluded }), ...scope },
            action: { type: 'redirect', redirect },
          };
          siteJoinRules.add(rule);
          own.push(rule);
          group.hosts += part.length;
        }

        // Where an exception withholds the stand-in, a block at the SAME
        // priority takes the request back (scripts/redirect-exceptions.mjs).
        // The redirect is, host for host, `||host^$…,redirect-rule=…,domain=sites`,
        // and is compared with the exception as that filter: the block is
        // never wider than the redirect, and there is none for a host this
        // file does not block. An exception on a host ABOVE blocked hosts
        // reaches each of them (`listedHostsFor`).
        const listed = new Set(hosts);
        for (const redirectException of redirectExceptions) {
          for (const reached of listedHostsFor(redirectException.pattern, listed)) {
            const exception = reached.pattern === null
              ? redirectException
              : { ...redirectException, pattern: reached.pattern, urlFilter: reached.pattern };
            const condition = cancellationCondition({
              condition: { urlFilter: `||${reached.host}^`, isUrlFilterCaseSensitive: false, ...scope },
              pattern: `||${reached.host}^`,
              resourceName: group.resource.name,
              important: group.important,
            }, exception);
            if (!condition) continue;
            redirectException.matches += 1;
            own.push({ id: nextId(false), priority, condition, action: { type: 'block' } });
            group.withheld += 1;
          }
        }
      }
    }
    if (own.length > 0) {
      group.files += 1;
      group.rules += own.length;
      group.bytes += own.reduce((sum, rule) => sum + JSON.stringify(rule).length + 2, 0);
    }
    added.push(...own);
  }
  if (added.length > SITE_JOIN_ROOM) {
    throw new Error(`the site-wide redirect-rule join wants ${added.length} rules in one ruleset file; ${SITE_JOIN_ROOM} are kept free for it (SITE_JOIN_ROOM)`);
  }
  return added;
}

/**
 * Cut one list's rules into its files, with the site-wide stand-ins of each
 * file appended to it: room for them is left in every file, and each file's
 * are made from the blocks the cut put in that file.
 *
 * @returns {{ shards: object[][], overflow: number, joined: number }}
 */
function cutIntoFiles(rules, parts, tied, siteRedirects, corpus = {}) {
  const room = siteRedirects.groups.some((group) => group.sites.length > 0) ? SITE_JOIN_ROOM : 0;
  const { shards, overflow } = sliceIntoShards(rules, parts, MAX_PER_FILE - room, tied);
  let joined = 0;
  for (const shard of shards) {
    const own = joinSiteRedirects(shard, siteRedirects, corpus);
    shard.push(...own);
    joined += own.length;
  }
  return { shards, overflow, joined };
}

/**
 * The last word on the join, said about the rules as they will be written:
 * no rule of it can be level with a stand-in that answers differently.
 *
 * `standInsToYieldTo` arranges that from the filters' text. This looks at
 * what came out, every ruleset together, and throws for a redirect of the
 * join's priority that serves something else, reaches a request type of a
 * join rule, and is neither kept apart from it (by the hosts it names or the
 * sites it is limited to) nor shielded by a copy one band up in its own file.
 * A build that cannot show that is not written.
 *
 * @param {object[][]} files  every ruleset file's rules
 */
function assertSiteJoinsYield(files) {
  const joins = files.flatMap((rules) => rules.filter((rule) => siteJoinRules.has(rule)));
  if (joins.length === 0) return 0;
  const named = new Map(joins.map((join) => [join, new Set(join.condition.requestDomains)]));
  const reach = (condition, type) => (condition.resourceTypes ? condition.resourceTypes.includes(type) : !(condition.excludedResourceTypes ?? ['main_frame']).includes(type));
  const related = (a, b) => isUnderName(a, b) || isUnderName(b, a);
  /** Whether `join` can answer a request to `host` (or to a name under it). */
  const joinReaches = (join, host) => {
    if ((join.condition.excludedRequestDomains ?? []).some((out) => isUnderName(host, out))) return false;
    const names = named.get(join);
    for (let name = host; ;) {
      if (names.has(name)) return true;
      const dot = name.indexOf('.');
      if (dot === -1) break;
      name = name.slice(dot + 1);
    }
    return join.condition.requestDomains.some((name) => name.endsWith(`.${host}`));
  };
  let checked = 0;
  for (const rules of files) {
    for (const rule of rules) {
      if (rule.action.type !== 'redirect' || rule.action.redirect.transform || siteJoinRules.has(rule) || siteShieldRules.has(rule)) continue;
      const c = rule.condition;
      const hosts = c.urlFilter === undefined && c.regexFilter === undefined
        ? (c.requestDomains ?? null)
        : (() => { const where = hostOfPattern(c.urlFilter ?? '/regex/'); return where.kind === 'host' ? [where.host] : (c.requestDomains ?? null); })();
      for (const join of joins) {
        if (join.priority !== rule.priority || JSON.stringify(join.action) === JSON.stringify(rule.action)) continue;
        if (!join.condition.resourceTypes.some((type) => reach(c, type))) continue;
        checked += 1;
        if (c.domainType !== undefined && join.condition.domainType !== undefined && c.domainType !== join.condition.domainType) continue;
        if (c.initiatorDomains !== undefined && !c.initiatorDomains.some((site) =>
          join.condition.initiatorDomains.some((joined) => related(site, joined))
          && !(join.condition.excludedInitiatorDomains ?? []).some((out) => isUnderName(site, out)))) continue;
        if (hosts !== null && !hosts.some((host) => joinReaches(join, host))) continue;
        const shielded = rules.some((other) => siteShieldRules.has(other) && other.priority === rule.priority + RANKED_REDIRECT_STEP
          && other.condition.urlFilter === c.urlFilter && other.condition.regexFilter === c.regexFilter
          && JSON.stringify(other.action) === JSON.stringify(rule.action)
          && join.condition.initiatorDomains.every((site) => other.condition.initiatorDomains.includes(site)
            || (c.excludedInitiatorDomains ?? []).some((out) => isUnderName(site, out))));
        if (shielded) continue;
        throw new Error(`the site-wide redirect-rule join (rule ${join.id}) is level with the stand-in rule ${rule.id} `
          + `(${c.urlFilter ?? c.regexFilter ?? 'no pattern'} → ${JSON.stringify(rule.action.redirect)}) and could answer its requests; `
          + 'see standInsToYieldTo in scripts/build-rules.mjs');
      }
    }
  }
  return checked;
}

/**
 * Close the books on the site-wide join once every file is written: the
 * filters of a group that found no blocked host in any file are logged.
 *
 * @returns {{ filters: number, unshipped: number, rules: number, withheld: number, hosts: number, bytes: number, files: number }}
 */
function reportSiteRedirectRules(siteRedirects) {
  const totals = { filters: 0, unshipped: 0, rules: 0, withheld: 0, hosts: 0, bytes: 0, files: 0 };
  for (const group of siteRedirects.groups) {
    totals.rules += group.rules;
    totals.withheld += group.withheld;
    totals.hosts += group.hosts;
    totals.bytes += group.bytes;
    totals.files = Math.max(totals.files, group.files);
    if (group.rules > 0) {
      totals.filters += group.members.length;
      continue;
    }
    totals.unshipped += group.members.length;
    for (const { line, source } of group.members) {
      source.skippedRecords.push({
        reason: group.sites.length === 0
          ? 'redirect-rule-site-no-site-left: every site of its group is one an exception, or a stand-in of another filter, takes out of the join'
          : 'redirect-rule-site-no-block: no ruleset file blocks a host outright for the requests it answers, so it has nothing to stand on',
        line,
      });
    }
  }
  return totals;
}

/**
 * Sort a corpus's `@@…$redirect-rule` lines into the ones the compiler can
 * apply and the ones it cannot, which go to their list's skip log now.
 * A line that also carries `$badfilter` is a directive, not an exception:
 * it cancels the exception it spells out, in whichever list that is.
 *
 * @param {Array<{ skippedRecords: object[], redirectExceptions: object[] }>} parsedLists
 * @returns {Array<object>} prepared exceptions for `conversionOptions.redirectExceptions`,
 *   each carrying `source` (`{ skippedRecords, line }`) so that one which ends
 *   up matching no redirect can be reported too (`reportUnmatchedRedirectExceptions`).
 */
function resolveRedirectExceptions(parsedLists) {
  // uBO reads `@@…$redirect=x` as `@@…$redirect-rule=x`, so the two spellings
  // are one exception and a `$badfilter` written with either cancels both.
  const keyOf = ({ pattern, options }) => {
    const key = canonicalNetworkKey({ pattern, options: { ...options, redirect: null } });
    return `${key}\n${options.redirectRule ?? options.redirect}`;
  };

  // `X$badfilter` cancels the exception X wherever it is written, as it does
  // for every other filter. The directive is never an exception itself: read
  // as one, it would withhold the stand-in it was written to give back.
  const cancelledBy = new Map(); // key → the lists holding a directive for it
  for (const parsed of parsedLists) {
    for (const { parsed: exception } of parsed.redirectExceptions ?? []) {
      if (!exception.options.badfilter) continue;
      const key = keyOf(exception);
      if (!cancelledBy.has(key)) cancelledBy.set(key, new Set());
      cancelledBy.get(key).add(parsed);
    }
  }

  const usable = [];
  for (const parsed of parsedLists) {
    for (const { parsed: exception, line } of parsed.redirectExceptions ?? []) {
      if (exception.options.badfilter) continue;
      const cancelling = cancelledBy.get(keyOf(exception));
      if (cancelling) {
        parsed.skippedRecords.push({
          reason: cancelling.has(parsed)
            ? 'badfilter-suppressed: cancelled by a matching $badfilter rule in this list'
            : 'badfilter-suppressed-cross-list: cancelled by a matching $badfilter rule in another shipped list',
          line,
        });
        continue;
      }
      const prepared = prepareRedirectException(exception);
      if (prepared.unusable) {
        parsed.skippedRecords.push({ reason: prepared.unusable, line });
        continue;
      }
      usable.push({ ...prepared, source: { skippedRecords: parsed.skippedRecords, line } });
    }
  }
  return usable;
}

/**
 * After every list is compiled: an exception that withheld nothing was
 * written against a redirect this build does not ship. Say so in its own
 * list's skip log rather than letting the line vanish.
 */
function reportUnmatchedRedirectExceptions(redirectExceptions) {
  let unmatched = 0;
  for (const exception of redirectExceptions) {
    if (exception.matches > 0) continue;
    unmatched += 1;
    exception.source.skippedRecords.push({
      reason: 'redirect-exception-unmatched: no redirect this build emits overlaps it, so there is nothing to withhold',
      line: exception.source.line,
    });
  }
  return unmatched;
}

// ---------------------------------------------------------------------------
// $csp=, $inline-script, $inline-font → modifyHeaders rules
// ---------------------------------------------------------------------------
//
// What these filters mean, why they are `modifyHeaders` rules in the block
// band, and how an exception is applied without ever being an `allow`, is in
// scripts/header-rules.mjs. This is the part that needs the rest of the
// compiler: the pattern and the scope of such a filter are an ordinary
// filter's and are converted as one, the rules are numbered here, and every
// line that does not become a rule is accounted for in its list's skip log.

const FRAME_TYPES = ['main_frame', 'sub_frame'];

/**
 * The kinds of document a header line is about.
 *
 * On a `$csp=` line the types are the line's own: `$doc`
 * or `$frame` choose one, none means both. `inline-script` and `inline-font`
 * ARE the line's type for this purpose, and a type beside them belongs to the
 * network filter the line also is.
 */
function headerFrameTypes({ header, options }) {
  if (header.kind === 'inline-script' || header.kind === 'inline-font') return [...FRAME_TYPES];
  const left = FRAME_TYPES.filter((type) => !options.excludedResourceTypes.includes(type));
  if (options.all || options.resourceTypes.length === 0) return left;
  return left.filter((type) => options.resourceTypes.includes(type));
}

/**
 * The DNR condition of a header filter's pattern and scope, without request
 * types — or the reason it has none.
 *
 * Asked of the converter, with a stand-in filter for frames: everything it
 * checks for a block (a pattern Chrome would refuse, an anchor on a public
 * suffix, an entity in a domain list, a regex too costly to ship) holds for a
 * header rule on the same requests. The stand-in's rule is not kept and the
 * id it took is given back.
 */
function headerBaseCondition({ pattern, options }) {
  const standIn = {
    type: 'network',
    pattern,
    exception: false,
    // (`redirect=` belongs to the network filter a line with `inline-script`
    // beside a request type also is; a header filter has no use for it.)
    options: {
      ...options,
      resourceTypes: ['sub_frame'],
      excludedResourceTypes: [],
      all: false,
      badfilter: false,
      redirect: null,
      redirectRule: null,
      removeparam: null,
    },
  };
  const drops = [];
  const sink = _currentDropSink;
  const ids = [ruleIdCounter, exceptionIdCounter];
  _currentDropSink = drops;
  let rules;
  try {
    rules = convertNetworkFilter(standIn);
  } finally {
    _currentDropSink = sink;
    [ruleIdCounter, exceptionIdCounter] = ids;
  }
  if (!rules || rules.length !== 1 || rules[0].action.type !== 'block') {
    return { reason: drops[0]?.reason ?? 'the pattern and scope do not convert to a DNR condition' };
  }
  const { resourceTypes: _frames, ...condition } = rules[0].condition;
  return { condition };
}

/**
 * A `@@…$csp` line as the hosts and sites it names, per frame type — or
 * `{ unusable }`. A scope this cannot write down exactly in the direction
 * that matters is refused: an exception applied to more than it names takes
 * a policy off documents nobody excepted.
 */
function prepareHeaderException(parsed) {
  const { pattern, options, header } = parsed;
  const positive = (names, excluded, label) => {
    // "Everywhere but there" would have to be turned inside out.
    if (excluded.length > 0) return { unusable: `header-exception-scope: ~entries in ${label} cannot be written as an exclusion from a rule` };
    const literal = names.filter((name) => !name.includes('*'));
    if (names.length > 0 && literal.length === 0) return { unusable: `header-exception-scope: only entity.* entries in ${label}, and DNR has no entity scope` };
    const { domains, unencodable } = normalizeDomainList(literal);
    if (unencodable.length > 0) return { unusable: `header-exception-scope: an entry of ${label} is not encodable as an ASCII domain` };
    return { domains: domains.length > 0 ? domains : null, entities: names.length - literal.length, named: names.length };
  };
  const sites = positive(options.initiatorDomains, options.excludedInitiatorDomains, '$domain=');
  if (sites.unusable) return sites;
  const to = positive(options.requestDomains, options.excludedRequestDomains, '$to=');
  if (to.unusable) return to;
  if (options.requestMethods.length > 0 || options.excludedRequestMethods.length > 0 || options.responseHeaders.length > 0) {
    return { unusable: 'header-exception-scope: a $method= or $header= condition on an exception is not translated' };
  }
  const shape = exceptionHalves({
    pattern,
    kind: header.kind,
    frameTypes: headerFrameTypes(parsed),
    sites: sites.domains,
    to: to.domains,
    thirdParty: options.thirdParty,
  });
  if (shape.unusable) return { unusable: `header-exception-pattern: ${shape.unusable}` };
  // Entity entries (`name.*`) cannot be written and are left out: the
  // exception is applied for the sites that are spelled out, and says so.
  return { halves: shape.halves, entities: sites.entities + to.entities, named: sites.named + to.named };
}

/**
 * Compile every list's header filters, with every list's exceptions applied.
 *
 * Corpus-wide for the reason `$badfilter` and `@@…$redirect-rule` are: the
 * lists that write the exceptions are not the lists that write the filters.
 * Which lists the user has switched on is not known here; an exception from
 * a list that is off still applies, which errs toward injecting less.
 *
 * Nothing is returned for a line that did not become a rule; its reason is
 * pushed to its own list's `skippedRecords`.
 *
 * @param {Array<{ headerFilters?: object[], headerExceptions?: object[], skippedRecords: object[] }>} parsedLists
 * @returns {{ rules: Map<object, object[]>, tied: Set<object>, lineOf: Map<object, string>,
 *             filters: { total: number, emitted: number, partial: number },
 *             exceptions: { total: number, applied: number, widened: number, unmatched: number, unusable: number, partial: number } }}
 *   `partial` counts the lines that became rules for less than they name (an
 *   entity among their sites, or one frame type that cannot be written);
 *   each has a `header-…-partial` record in its list's skip log.
 *   `rules` maps each parsed list to the DNR rules its header filters became,
 *   in list order. `tied` holds every rule but the first of one filter: they
 *   go in the same ruleset file (`sliceIntoShards`). `lineOf` is the line each
 *   rule came from.
 */
function resolveHeaderFilters(parsedLists) {
  const keyOf = (parsed) => `${canonicalNetworkKey(parsed)}\n${parsed.header.kind}\n${parsed.header.value ?? ''}`;
  const linesOf = (parsed) => [...(parsed.headerFilters ?? []), ...(parsed.headerExceptions ?? [])];

  // `X$badfilter` cancels the line X wherever it is written. The directive
  // is neither a filter nor an exception.
  const cancelledBy = new Map(); // key → the lists holding a directive for it
  for (const list of parsedLists) {
    for (const { parsed } of linesOf(list)) {
      if (!parsed.options.badfilter) continue;
      const key = keyOf(parsed);
      if (!cancelledBy.has(key)) cancelledBy.set(key, new Set());
      cancelledBy.get(key).add(list);
    }
  }
  /** Whether a line is out of the build: a directive, or cancelled by one (logged here). */
  const cancelled = (list, parsed, line) => {
    if (parsed.options.badfilter) return true;
    const cancelling = cancelledBy.get(keyOf(parsed));
    if (!cancelling) return false;
    list.skippedRecords.push({
      reason: cancelling.has(list)
        ? 'badfilter-suppressed: cancelled by a matching $badfilter rule in this list'
        : 'badfilter-suppressed-cross-list: cancelled by a matching $badfilter rule in another shipped list',
      line,
    });
    return true;
  };

  const counts = { total: 0, applied: 0, widened: 0, unmatched: 0, unusable: 0, partial: 0 };
  const exceptions = [];
  for (const list of parsedLists) {
    for (const { parsed, line } of list.headerExceptions ?? []) {
      if (cancelled(list, parsed, line)) continue;
      counts.total += 1;
      const prepared = prepareHeaderException(parsed);
      if (prepared.unusable) {
        counts.unusable += 1;
        list.skippedRecords.push({ reason: prepared.unusable, line });
        continue;
      }
      if (prepared.entities > 0) {
        counts.partial += 1;
        list.skippedRecords.push({
          reason: `header-exception-partial: ${prepared.entities} of the ${prepared.named} sites it names are entities (name.*), which DNR cannot name; it is applied for the other ${prepared.named - prepared.entities} only`,
          line,
        });
      }
      exceptions.push({ kind: parsed.header.kind, value: parsed.header.value, halves: prepared.halves, list, line, narrowed: 0, widened: 0 });
    }
  }

  const rules = new Map();
  const tied = new Set();
  const lineOf = new Map();
  const filters = { total: 0, emitted: 0, partial: 0 };
  for (const list of parsedLists) {
    const listRules = [];
    const seen = new Set();
    for (const { parsed, line } of list.headerFilters ?? []) {
      if (cancelled(list, parsed, line)) continue;
      filters.total += 1;
      const refuse = (reason) => list.skippedRecords.push({ reason, line });

      const frameTypes = headerFrameTypes(parsed);
      if (frameTypes.length === 0) {
        refuse('header-modifier-no-document: the types the line names are not a page or a frame, and a policy is added to documents only');
        continue;
      }
      // A policy for every document there is, from one line of a list: the
      // converter takes a request type for a scope, and a header filter's
      // type is not one it was given. It has to name a host or a site.
      if (isMatchAllPattern(parsed.pattern)
        && parsed.options.initiatorDomains.length === 0 && parsed.options.requestDomains.length === 0) {
        refuse('header-modifier-unscoped: no pattern and no site — it would add its policy to every page and frame');
        continue;
      }
      const base = headerBaseCondition(parsed);
      if (base.reason) {
        refuse(`header-modifier-not-converted: ${base.reason}`);
        continue;
      }
      const split = frameHalves({ condition: base.condition, pattern: parsed.pattern, kind: parsed.header.kind, frameTypes });
      let { halves } = split;
      if (halves.length === 0) {
        refuse(`header-modifier-matches-nothing: ${split.reasons[0]}`);
        continue;
      }

      // An `$important` filter is one an exception does not reach.
      for (const exception of parsed.options.important ? [] : exceptions) {
        if (exception.kind !== parsed.header.kind) continue;
        if (exception.value !== null && exception.value !== parsed.header.value) continue;
        halves = halves.flatMap((half) => {
          const against = exception.halves.find((candidate) => candidate.type === half.type);
          if (!against) return [half];
          const result = narrowHalf(half, against);
          if (result.effect === 'none') return [half];
          exception.narrowed += 1;
          if (result.widened) exception.widened += 1;
          return result.half === null ? [] : [result.half];
        });
      }
      if (halves.length === 0) {
        refuse('header-modifier-excepted: every document it names is one a header exception covers');
        continue;
      }

      const priority = parsed.options.important ? DNR_PRIORITY.IMPORTANT_BLOCK : DNR_PRIORITY.BLOCK;
      const action = {
        type: 'modifyHeaders',
        responseHeaders: [{
          header: HEADER_OF_KIND[parsed.header.kind],
          operation: 'append',
          value: parsed.header.value,
        }],
      };
      const own = [];
      for (const condition of conditionsOf(halves)) {
        const key = JSON.stringify([priority, condition, action]);
        if (seen.has(key)) continue;
        seen.add(key);
        own.push({ id: headerIdCounter++, priority, condition, action });
      }
      if (own.length === 0) {
        refuse('header-modifier-duplicate: another line of this list compiles to the same rules');
        continue;
      }
      filters.emitted += 1;
      // Converted, but for less than the line names: say so, with the count.
      // (Each of these errs toward adding the policy to fewer documents.)
      const named = parsed.options.initiatorDomains.length + parsed.options.requestDomains.length;
      const entities = [...parsed.options.initiatorDomains, ...parsed.options.requestDomains].filter((name) => name.includes('*')).length;
      const partial = [];
      if (entities > 0) {
        partial.push(`${entities} of the ${named} sites it names are entities (name.*), which DNR cannot name; the policy is added on the other ${named - entities} only`);
      }
      if (split.reasons.length > 0) {
        partial.push(`it is written for ${split.halves.map((half) => (half.type === 'main_frame' ? 'pages' : 'frames')).join(' and ')} only: ${split.reasons[0]}`);
      }
      if (partial.length > 0) {
        filters.partial += 1;
        list.skippedRecords.push({ reason: `header-modifier-partial: ${partial.join('; ')}`, line });
      }
      for (const [index, rule] of own.entries()) {
        listRules.push(rule);
        lineOf.set(rule, line);
        if (index > 0) tied.add(rule);
      }
    }
    rules.set(list, listRules);
  }

  for (const exception of exceptions) {
    if (exception.narrowed === 0) {
      counts.unmatched += 1;
      exception.list.skippedRecords.push({
        reason: 'header-exception-unmatched: no header rule this build emits can meet it, so there is nothing to take out',
        line: exception.line,
      });
      continue;
    }
    counts.applied += 1;
    if (exception.widened === 0) continue;
    counts.widened += 1;
    exception.list.skippedRecords.push({
      reason: 'header-exception-widened: applied, but to more than it names — DNR can leave a host or an embedding site out of a rule, not a path, a party, or one host on one site',
      line: exception.line,
    });
  }

  return { rules, tied, lineOf, filters, exceptions: counts };
}

/** Action types that carve an exception out of some other rule. */
const EXCEPTION_ACTION_TYPES = new Set(['allow', 'allowAllRequests']);

/**
 * Order rules so that every enabled prefix of shards is self-consistent.
 *
 * Filter lists put their `@@` exceptions after the blocks those exceptions
 * carve out of, and sharding slices in array order — so all 578 EasyList
 * exceptions landed in easylist_3.json, which the manifest ships disabled.
 * Whenever only the leading shards were enabled (fresh install before
 * applyRulesets completes, or the budget-constrained fallback path), the
 * result was 50,000 live block rules with none of their false-positive
 * escapes.
 *
 * Exceptions are a tiny fraction of any list, so hoisting them costs nothing.
 * Partitioning rather than sorting keeps the operation stable, which keeps
 * builds deterministic.
 */
function orderRulesForSharding(dnrRules) {
  const exceptions = [];
  const rest = [];
  for (const rule of dnrRules) {
    (EXCEPTION_ACTION_TYPES.has(rule.action?.type) ? exceptions : rest).push(rule);
  }
  return [...exceptions, ...rest];
}

// ---------------------------------------------------------------------------
// Bare `||host^` filters → shared `requestDomains` rules
// ---------------------------------------------------------------------------
//
// Four rules in five that the lists compile to are `||host^` and nothing
// else. As a `urlFilter` rule each costs some 200 bytes of JSON and one unit
// of Chrome's static-rule allowance, of which an extension is guaranteed only
// 30,000. A `requestDomains` entry means the same thing, "this host or a
// subdomain of it" (uBO Lite compiles its hostname filters this way), so
// filters that differ in nothing but the host share one rule.
//
// What is equivalent, and so what is merged:
//   - the filter is exactly `||host^`: the host or a subdomain, then a
//     separator or the end of the URL. On any scheme and any port that is
//     precisely "the request's host is `host` or under it". Without the `^`
//     (`||ads.example` also matches `ads.example.evil.test`), with a path, a
//     wildcard or an end anchor, it says something else and keeps its rule;
//   - `host` is a plain DNS hostname of two labels or more, decided by its
//     letters alone. Addresses, single labels, underscores, the root-dot
//     spelling and punycode labels are a few hundred filters and stay as
//     they are;
//   - the rule is a plain block or a plain exception, matched without regard
//     to case, and not already limited by request domain;
//   - everything else the filter asks for (its band, resource types, party,
//     initiator sites, methods, response headers) rides along unchanged: only
//     hosts whose rules agree on all of it share a rule.
//
// Not merged, whatever its shape: a rule that is not the only rule of its
// filter, and a block that a `$redirect-rule=` is joined to. Both are kept in
// place by `tied`, and the redirect has to stay directly behind its block.
//
// The one difference, and it is a fact, not a guess: Chromium takes a
// trailing dot off the request's host before it compares it with
// `requestDomains` (its own unit test has `domain.com` matching
// `http://domain.com.`), and `^` in a urlFilter does not match a dot. So a
// merged block also blocks its host in the root-dot spelling, `ads.example.`,
// which `||ads.example^` let through. It is the same server and a spelling
// pages do not use, so this blocks only what the filter's author meant to
// block. What must not happen is an excepted host being blocked there because
// its exception did not follow, so a bare host exception always takes this
// form too, even alone in its group. An exception with a path keeps its
// urlFilter and does not cover the root-dot spelling of that path.

/**
 * The most hosts one merged rule names.
 *
 * Chrome documents no limit on a `requestDomains` list and uBO Lite ships
 * far longer ones, so this is not about what Chrome accepts. It bounds what is
 * lost if Chrome ever refuses one: a rule that fails to index is dropped
 * whole, and with it every host in it. The cost of the cap is a handful of
 * extra rules per list.
 */
const MAX_HOSTS_PER_MERGED_RULE = 10000;

/**
 * How many hosts a group needs before it is written in the other form.
 *
 * A block alone in its group gains nothing from it and keeps the rule it
 * has. An exception is different: it has to match the same spellings of its
 * host as the merged block it is written against (see the note above), so
 * every bare host exception is converted, however few share its conditions.
 */
const MIN_HOSTS_TO_MERGE = Object.freeze({ block: 2, allow: 1, allowAllRequests: 1 });

const BARE_HOST_FILTER = /^\|\|([^|/*?^:]+)\^$/;
const MERGEABLE_HOSTNAME = /^(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;
// A last label that is a number in decimal or in `0x` hex makes the whole
// host an IPv4 address to a URL parser (`192.0.2.7`, but also `1.2.3` and
// `0x7f.1`): what a request to it is compared against is the address in its
// canonical form, not these letters.
const NUMERIC_LAST_LABEL = /^(?:\d+|0x[0-9a-f]*)$/;
// A punycode label is a valid name or not according to IDNA tables, which
// differ between parsers and between versions of one parser. Whether such a
// host merges must not depend on the Node that runs the build, so it never
// does: the filter keeps its urlFilter rule, which is right either way.
const PUNYCODE_LABEL = /(?:^|\.)xn--/;

/**
 * The host of a DNR rule that is a bare `||host^` block or exception and may
 * move into a `requestDomains` rule, or null. See the note above for each
 * refusal. Decided by string checks only: the same answer on every platform.
 *
 * @param {{ condition: object, action: object }} rule
 * @returns {string|null} the host, lower-cased
 */
function mergeableHostOf(rule) {
  const { condition, action } = rule ?? {};
  if (!action || !Object.hasOwn(MIN_HOSTS_TO_MERGE, action.type) || Object.keys(action).length !== 1) return null;
  if (typeof condition?.urlFilter !== 'string') return null;
  // `$match-case` on a host filter can only ever match a lower-case host, and
  // not a host the filter wrote in capitals. Not the same rule; leave it.
  if (condition.isUrlFilterCaseSensitive !== false) return null;
  if (condition.regexFilter !== undefined
    || condition.requestDomains !== undefined
    || condition.excludedRequestDomains !== undefined) return null;

  const match = BARE_HOST_FILTER.exec(condition.urlFilter);
  if (!match) return null;
  const host = match[1].toLowerCase();
  if (host.length > 253 || !MERGEABLE_HOSTNAME.test(host)) return null;
  if (PUNYCODE_LABEL.test(host)) return null;
  if (NUMERIC_LAST_LABEL.test(host.slice(host.lastIndexOf('.') + 1))) return null;
  return host;
}

/**
 * Replace the bare host rules among `dnrRules` with `requestDomains` rules.
 *
 * A group is the hosts whose rules share an action, a band and every other
 * condition. It becomes as few rules as the cap allows, of equal size, each
 * standing in the place, and under the id, of the first host in it; the rules
 * around keep their order. Reusing that id keeps a block below the range the
 * compiler gives to exceptions, which is how the service worker's statistics
 * tell the two apart.
 *
 * @param {object[]} dnrRules one list's rules, in order
 * @param {object} options
 * @param {Set<object>} options.eligible the rules that are the whole of their
 *   filter and carry no joined redirect; nothing else is considered
 * @param {object[]} [options.droppedRecords] receives a record for a host
 *   that was already in its group
 * @returns {{ rules: object[], merged: Set<object>, hosts: number }}
 */
function mergeHostBlocks(dnrRules, { eligible, droppedRecords = [] }) {
  const groups = new Map();
  for (const rule of dnrRules) {
    if (!eligible.has(rule)) continue;
    const host = mergeableHostOf(rule);
    if (host === null) continue;
    const { urlFilter: _urlFilter, isUrlFilterCaseSensitive: _caseSensitive, ...rest } = rule.condition;
    // The action is part of the key: a ranked `$redirect=none` block and a
    // plain exception share a band.
    const key = JSON.stringify([rule.action.type, rule.priority, rest]);
    let group = groups.get(key);
    if (!group) {
      group = { rest, members: [], placed: new Set(), duplicates: [] };
      groups.set(key, group);
    }
    if (group.placed.has(host)) {
      // `||Ads.example^` after `||ads.example^`: one host, written twice.
      group.duplicates.push(rule);
    } else {
      group.placed.add(host);
      group.members.push({ rule, host });
    }
  }

  // member rule → the merged rule that stands in its place, or null when the
  // host went into a rule that already stands somewhere earlier.
  const replacement = new Map();
  const merged = new Set();
  let hosts = 0;
  for (const group of groups.values()) {
    const { members } = group;
    if (members.length < MIN_HOSTS_TO_MERGE[members[0].rule.action.type]) continue;
    for (const rule of group.duplicates) {
      droppedRecords.push({
        reason: 'dedup: duplicate of another DNR rule (same condition+priority+action)',
        pattern: rule.condition.urlFilter,
      });
      replacement.set(rule, null);
    }
    // As few rules as the cap allows, equal to within one host: 10,001 hosts
    // are rules of 5,001 and 5,000, not a full one and a rule of one.
    const parts = Math.ceil(members.length / MAX_HOSTS_PER_MERGED_RULE);
    const smaller = Math.floor(members.length / parts);
    const larger = members.length % parts; // this many rules hold one host more
    let current = null;
    let started = 0;
    let nextStart = 0;
    for (const [index, { rule, host }] of members.entries()) {
      if (index === nextStart) {
        nextStart += smaller + (started < larger ? 1 : 0);
        started += 1;
        current = {
          id: rule.id,
          priority: rule.priority,
          condition: { requestDomains: [], ...structuredClone(group.rest) },
          action: { type: rule.action.type },
        };
        merged.add(current);
        replacement.set(rule, current);
      } else {
        replacement.set(rule, null);
      }
      current.condition.requestDomains.push(host);
      hosts += 1;
    }
  }

  const rules = [];
  for (const rule of dnrRules) {
    if (!replacement.has(rule)) {
      rules.push(rule);
      continue;
    }
    const standIn = replacement.get(rule);
    if (standIn !== null) rules.push(standIn);
  }
  return { rules, merged, hosts };
}

/**
 * The options every list is converted with, in the build and in the tests
 * that check what the build ships: one place, so a test cannot quietly
 * convert some other way.
 *
 * @param {string} listId
 * @param {{ redirectExceptions?: object[], joinedRedirects?: Map<object, object[]> }} corpus
 *   what was resolved across all the lists before any is converted
 */
function conversionOptionsFor(listId, { redirectExceptions, joinedRedirects, siteShields } = {}) {
  return {
    coverDocuments: SECURITY_LIST_IDS.has(listId),
    redirectExceptions,
    joinedRedirects,
    // `$redirect=` filters to compile once more for the site-wide join
    // (`standInsToYieldTo`): parsed filter → its ranked, site-scoped copies.
    siteShields,
    mergeHostBlocks: true,
  };
}

/**
 * Convert parsed network rules to DNR rules, deduplicate, and return.
 * Populates `droppedRecords` with every rejection + dedup drop.
 *
 * Returned with them is `tied`: the rules that must stay in the same file as
 * the rule before them (`sliceIntoShards`). One filter can be several rules
 * — a `$redirect=` has one per target, and a block wherever an exception
 * withholds it — and every one after the first is tied, because a file that
 * ships without the others would apply half a filter.
 *
 * `conversionOptions.joinedRedirects` (see `resolveRedirectRuleCandidates`)
 * maps a parsed block rule to the `$redirect-rule=` filters that stand on
 * it. Their rules are emitted directly after the block's own — and only if
 * the block did become a rule here — and are tied as well.
 * A tied rule is deduplicated against the others behind the same block and
 * against nothing else: a look-alike elsewhere in the list may end up in a
 * different file, and each has to be present where its own file is enabled.
 *
 * With `conversionOptions.mergeHostBlocks`, the bare `||host^` blocks and
 * exceptions are then merged into `requestDomains` rules (`mergeHostBlocks`, above), and
 * `hostMerge` says which rules those are and how many hosts they hold.
 * Without it every filter keeps a rule of its own, as before.
 */
function buildDNRRules(networkRules, conversionOptions = {}) {
  const dnrRules = [];
  const seen = new Set();
  const droppedRecords = [];
  const tied = new Set();
  // Rules that are the whole of their filter and have no redirect joined to
  // them: the only ones a host merge may take out of their place.
  const standsAlone = new Set();
  const joinedRedirects = conversionOptions.joinedRedirects;

  const prevSink = _currentDropSink;
  _currentDropSink = droppedRecords;

  /**
   * Convert one filter and keep what `seenKeys` has not seen; returns the
   * rules kept, and how many were duplicates.
   */
  const emit = (parsed, seenKeys = seen) => {
    const kept = [];
    let duplicates = 0;
    for (const rule of networkFilterToDNRRules(parsed, conversionOptions)) {
      // The key must include priority and the FULL action payload. Keying on
      // action.type alone collapsed `$removeparam=utm_source` with
      // `$removeparam=utm_medium` (both `redirect`), so only the first
      // parameter was ever stripped; omitting priority collapsed `||y.com^`
      // with `||y.com^$important`, silently discarding the important flag.
      const key = JSON.stringify({
        uf: rule.condition.urlFilter || rule.condition.regexFilter,
        rt: rule.condition.resourceTypes,
        et: rule.condition.excludedResourceTypes,
        id: rule.condition.initiatorDomains,
        eid: rule.condition.excludedInitiatorDomains,
        rd: rule.condition.requestDomains,
        xrd: rule.condition.excludedRequestDomains,
        rm: rule.condition.requestMethods,
        xrm: rule.condition.excludedRequestMethods,
        rh: rule.condition.responseHeaders,
        dt: rule.condition.domainType,
        cs: rule.condition.isUrlFilterCaseSensitive,
        p: rule.priority,
        a: rule.action,
      });
      if (seenKeys.has(key)) {
        droppedRecords.push({ reason: 'dedup: duplicate of another DNR rule (same condition+priority+action)', pattern: parsed.pattern });
        duplicates += 1;
        continue;
      }
      seenKeys.add(key);

      dnrRules.push(rule);
      kept.push(rule);
    }
    return { kept, duplicates };
  };

  try {
    for (const parsed of networkRules) {
      const own = emit(parsed).kept;
      // Whatever else one filter compiled to stays in the file of its first
      // rule: the second target of a `$redirect=`, and above all the blocks
      // that withhold it where a `@@…$redirect-rule` exception applies.
      for (let i = 1; i < own.length; i++) tied.add(own[i]);
      // A stand-in the site-wide join cannot keep clear of is written once
      // more, a band up and for the joined sites; the copy goes where the
      // filter goes, and is withheld by the same exceptions.
      for (const shield of (own.length > 0 && conversionOptions.siteShields?.get(parsed)) || []) {
        for (const rule of emit(shield).kept) {
          tied.add(rule);
          siteShieldRules.add(rule);
        }
      }
      const standingOn = joinedRedirects?.get(parsed);
      if (own.length === 1 && !standingOn) standsAlone.add(own[0]);
      // A block that was dropped, or was a duplicate of one emitted earlier
      // (possibly into an earlier file), is not here to stand on. The twin
      // of a duplicate covers the same URLs and carries its own join.
      if (!standingOn || !own.some((rule) => rule.action.type === 'block')) continue;
      const behindThisBlock = new Set();
      for (const { rule: redirectFilter, candidate } of standingOn) {
        const { kept, duplicates } = emit(redirectFilter, behindThisBlock);
        for (const rule of kept) tied.add(rule);
        // A duplicate here is the same rule behind the same block: shipped.
        candidate.shipped += kept.length + duplicates;
      }
    }
  } finally {
    _currentDropSink = prevSink;
  }

  if (!conversionOptions.mergeHostBlocks) {
    return { dnrRules, droppedRecords, tied, hostMerge: { rules: new Set(), hosts: 0 } };
  }
  const { rules, merged, hosts } = mergeHostBlocks(dnrRules, { eligible: standsAlone, droppedRecords });
  return { dnrRules: rules, droppedRecords, tied, hostMerge: { rules: merged, hosts } };
}

/**
 * Cut one list's ordered rules into its ruleset files: `parts` of them, at
 * most `max` rules each, never opening a file with a rule in `tied`.
 *
 * Each file is a ruleset Chrome enables on its own — the manifest ships only
 * the first shard of the large lists enabled, and the budget fallback stops
 * wherever the static-rule allowance runs out. A redirect that stands on a
 * block rule (`buildDNRRules`) must therefore be in that rule's file, so a
 * cut that would separate them is made before the block instead.
 *
 * @returns {{ shards: object[][], overflow: number }}  `overflow` is the
 *   number of rules left over after the last file.
 */
function sliceIntoShards(rules, parts, max, tied = new Set()) {
  const shards = [];
  let start = 0;
  for (let i = 0; i < parts; i++) {
    const limit = Math.min(start + max, rules.length);
    let end = limit;
    while (end > start && end < rules.length && tied.has(rules[end])) end -= 1;
    // A run of tied rules longer than a file cannot be kept whole.
    if (end === start) end = limit;
    shards.push(rules.slice(start, end));
    start = end;
  }
  return { shards, overflow: rules.length - start };
}

function buildSourceBundleFallback(parsed) {
  const sourceCosmetic = {
    generic: [],
    domainSpecific: {},
    exceptions: {},
    genericExcludedDomains: dedupeDomains(parsed.genericCosmeticExceptionDomains),
  };
  const addException = (domain, selector) => {
    if (!sourceCosmetic.exceptions[domain]) sourceCosmetic.exceptions[domain] = [];
    sourceCosmetic.exceptions[domain].push(selector);
  };

  const cosmeticRules = [...(parsed.cosmeticRules || []), ...(parsed.cosmeticExceptions || [])];
  for (const r of cosmeticRules) {
    // A `~domain` exclusion becomes an exception entry for that domain. Lookup
    // already collects exceptions across the ancestor walk and subtracts them,
    // which is exactly what an exclusion means — and it needs no new field in
    // the bundle, the IndexedDB schema, the WASM serializer or the content
    // engine. Without this, hoisting `~` out of `domains` would make a
    // pure-negation rule apply everywhere *including* the excluded site.
    const excluded = r.excludedDomains || [];

    if (r.domains.length === 0) {
      if (r.exception) continue;
      sourceCosmetic.generic.push(r.selector);
      // "everywhere except these".
      for (const d of excluded) addException(d, r.selector);
    } else {
      for (const d of r.domains) {
        if (shouldSkipDomainCosmeticSelector(d, r.selector)) continue;
        if (r.exception) {
          addException(d, r.selector);
        } else {
          if (!sourceCosmetic.domainSpecific[d]) sourceCosmetic.domainSpecific[d] = [];
          sourceCosmetic.domainSpecific[d].push(r.selector);
        }
      }
      // Scoped rules carry their exclusions too: the lookup walk reaches the
      // excluded subdomain through its parent, so the exception cancels it.
      if (!r.exception) {
        for (const d of excluded) addException(d, r.selector);
      }
    }
  }
  sourceCosmetic.generic = [...new Set(sourceCosmetic.generic)];
  for (const [domain, selectors] of Object.entries(sourceCosmetic.domainSpecific)) {
    sourceCosmetic.domainSpecific[domain] = [...new Set(selectors)];
  }
  for (const [domain, selectors] of Object.entries(sourceCosmetic.exceptions)) {
    sourceCosmetic.exceptions[domain] = [...new Set(selectors)];
  }

  const sourceScriptlets = [];
  const scriptletSeen = new Set();
  for (const rule of parsed.scriptletRules) {
    const key = `${rule.name}|${(rule.domains || []).join(',')}|${(rule.args || []).join('\u0001')}`;
    if (scriptletSeen.has(key)) continue;
    scriptletSeen.add(key);
    sourceScriptlets.push(rule);
  }

  return {
    cosmetic: sourceCosmetic,
    scriptlets: applyScriptletExceptions(sourceScriptlets, parsed.scriptletExceptions),
  };
}

function createEmptySourceBundle() {
  return {
    cosmetic: { generic: [], domainSpecific: {}, exceptions: {}, genericExcludedDomains: [] },
    scriptlets: [],
  };
}

function mergeParsedCosmeticScopeExceptions(sourceBundle, parsed) {
  const cosmetic = sourceBundle?.cosmetic;
  if (!cosmetic) return sourceBundle;
  cosmetic.genericExcludedDomains = dedupeDomains([
    ...(cosmetic.genericExcludedDomains || []),
    ...(parsed.genericCosmeticExceptionDomains || []),
  ]);
  return sourceBundle;
}

function pruneDeniedCosmeticSelectors(sourceBundle) {
  const cosmetic = sourceBundle?.cosmetic;
  if (!cosmetic) return sourceBundle;

  for (const bucketName of ['domainSpecific', 'exceptions']) {
    const bucket = cosmetic[bucketName] || {};
    for (const [domain, selectors] of Object.entries(bucket)) {
      bucket[domain] = (selectors || [])
        .filter((selector) => !shouldSkipDomainCosmeticSelector(domain, selector));
      if (bucket[domain].length === 0) delete bucket[domain];
    }
  }

  return sourceBundle;
}

function collectExpectedRulesetFiles() {
  const files = [];
  for (const list of FILTER_LISTS) {
    const config = LIST_CONFIG[list.id] || { parts: 1 };
    for (let i = 0; i < config.parts; i++) {
      const suffix = i === 0 ? '' : `_${i + 1}`;
      files.push(`${list.id}${suffix}.json`);
    }
  }
  return files;
}


function groupByReason(records, keyField) {
  const groups = new Map();
  for (const r of records) {
    const bucket = groups.get(r.reason) || [];
    bucket.push(r[keyField]);
    groups.set(r.reason, bucket);
  }
  return groups;
}

/**
 * Write a full, untruncated log of every skipped/dropped line for `listId`.
 * Each entry lists the reason and the exact source line — nothing is cut
 * so engineers can reproduce and triage individual filters.
 */
function writeSkipLog(listId, { parseSkips, dnrDrops, truncatedCount }, outDir = RULES_DIR) {
  const skipLogDir = path.join(outDir, 'skipped');
  fs.mkdirSync(skipLogDir, { recursive: true });
  const lines = [];
  lines.push(`# Skip log for ${listId}`);
  lines.push(`# generated ${new Date().toISOString()}`);
  lines.push(`# parse-skips: ${parseSkips.length}  dnr-drops: ${dnrDrops.length}  smart-truncate-dropped: ${truncatedCount}`);
  lines.push('');

  lines.push(`## Parse-time skips (parseLine rejected)`);
  const parseGroups = groupByReason(parseSkips, 'line');
  for (const [reason, entries] of parseGroups) {
    lines.push(`\n### ${reason}  (${entries.length})`);
    for (const entry of entries) lines.push(entry);
  }

  lines.push(`\n## DNR conversion drops (networkFilterToDNR / convertPatternToUrlFilter / dedup)`);
  const dnrGroups = groupByReason(dnrDrops, 'pattern');
  for (const [reason, entries] of dnrGroups) {
    lines.push(`\n### ${reason}  (${entries.length})`);
    for (const entry of entries) lines.push(entry);
  }

  if (truncatedCount > 0) {
    lines.push(`\n## Smart-truncate`);
    lines.push(`${truncatedCount} rules dropped because list exceeded configured totalLimit (see LIST_CONFIG).`);
    lines.push(`Individual lines not recorded: smartTruncate operates on already-parsed rules ranked by scoreNetworkRule.`);
  }

  const outPath = path.join(skipLogDir, `${listId}.log`);
  fs.writeFileSync(outPath, lines.join('\n'));
}

function printSkipSummary(listId, parseSkips, dnrDrops, truncatedCount) {
  if (parseSkips.length === 0 && dnrDrops.length === 0 && truncatedCount === 0) return;
  log(`   📝 Skip summary for ${listId} (full log: rules/skipped/${listId}.log)`);
}

/**
 * Promote a fully-staged build into rules/ with a DIRECTORY-granularity swap.
 *
 * The build used to wipe rules/ up front and write into it as it went, so one
 * flaky CDN removed the previously-good rulesets and threw before writing new
 * ones — instantly breaking any loaded developer extension (Chrome silently
 * ignores missing static rulesets). Everything is now written to a staging
 * directory first; only after every list has parsed, compiled and passed
 * budget verification does this swap run.
 *
 * The swap itself used to be delete-then-rename per file in directory order
 * (§5.27): a crash mid-sequence left rules/ MIXED-GENERATION, which breaks the
 * exceptions-hoisted "every enabled prefix is self-consistent" guarantee and
 * leaves a stale ruleset-counts.json that the service worker's budget fallback
 * trusts. Everything the new generation needs — including hand-maintained
 * files carried over from the target — is assembled inside the staging
 * directory first, so promotion is two renames of whole directories. A crash
 * between them leaves the previous generation intact at `rules.old-*` and no
 * half-swapped rules/ for the SW to trust.
 */
function commitStagedRules(stagingDir, targetDir = RULES_DIR) {
  fs.mkdirSync(targetDir, { recursive: true });

  const generatedFiles = new Set([
    ...collectExpectedRulesetFiles(),
    'ruleset-counts.json',
    'cosmetic-rules.json',
    'scriptlet-rules.json',
    'filter-sources.json',
    'filter-sources.version.json',
  ]);

  const stagedNames = new Set(fs.readdirSync(stagingDir).map((name) => name));

  // Carry hand-maintained content (system-unbreak.json, anything a human put
  // in rules/) into the staging directory so the swapped-in generation is
  // complete. COPY rather than move: until the rename succeeds the target must
  // remain a valid previous generation. Generated files this build did not
  // regenerate are deliberately not carried, so a shrinking output set leaves
  // no phantom shards behind. `skipped/` is replaced wholesale when the build
  // produced one, and carried over otherwise.
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (stagedNames.has(entry.name)) continue;
    if (entry.isFile() && generatedFiles.has(entry.name)) continue;
    fs.cpSync(path.join(targetDir, entry.name), path.join(stagingDir, entry.name), {
      recursive: true,
    });
  }

  // Keep the directory's own permissions — the staging dir is mkdtemp'd 0700.
  try {
    fs.chmodSync(stagingDir, fs.statSync(targetDir).mode & 0o7777);
  } catch { /* best effort; a mode mismatch must not fail a good build */ }

  const retiredDir = `${targetDir}.old-${process.pid}-${Date.now()}`;
  fs.renameSync(targetDir, retiredDir);
  try {
    fs.renameSync(stagingDir, targetDir);
  } catch (err) {
    // Put the previous generation back rather than leaving no rules/ at all.
    fs.renameSync(retiredDir, targetDir);
    throw err;
  }
  fs.rmSync(retiredDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Priority bands, static vs runtime
// ---------------------------------------------------------------------------

/**
 * Priority the service worker gives its `allowAllRequests` allowlist rules.
 * Must stay in sync with `DNR_ALLOWLIST_PRIORITY` in
 * src/background/service-worker.js — the whole point is that the user's
 * "trust this site" control outranks EVERY shipped rule. It previously sat at
 * 500, below the four hand-maintained system-unbreak blocks at 1100, so
 * allowlisting a DataDome-protected site still blocked `datadome.co` and the
 * CAPTCHA loop persisted with no user-level escape (§4.5).
 */
const RUNTIME_ALLOWLIST_PRIORITY = 100000;

/** Band for hand-maintained system-unbreak rules. */
const SYSTEM_UNBREAK_PRIORITY = 1000;
/**
 * Reserved for a system-unbreak BLOCK that has to beat a co-matching
 * system-unbreak allow at 1000 (`youtubei/v1/ad_break` inside the
 * `youtubei/v1/*` allow). Nothing else may sit here: a block at this priority
 * with no allow to override is just an unreviewable magic number.
 */
const SYSTEM_UNBREAK_OVERRIDE_PRIORITY = 1100;

const ALLOW_ACTION_TYPES = new Set(['allow', 'allowAllRequests']);

/**
 * Assert the priority bands the build documents are actually true on disk.
 *
 * Two invariants:
 *  1. No static rule may carry a priority ≥ the runtime allowlist priority
 *     unless its action is an allow. A static BLOCK up there would silently
 *     override the user allowlist, which is the §4.5 failure.
 *  2. Hand-maintained system-unbreak rules stay inside their documented band,
 *     and the override slot is only used by a block that an allow in the same
 *     file would otherwise permit.
 */
function assertStaticRulePriorityBands(rulesDirOverride = null) {
  const manifestPath = path.resolve(__dirname, '../manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const resources = manifest?.declarative_net_request?.rule_resources || [];
  const projectRoot = path.resolve(__dirname, '..');
  const violations = [];

  for (const entry of resources) {
    let abs = path.resolve(projectRoot, entry.path);
    if (rulesDirOverride) {
      const staged = path.join(rulesDirOverride, path.basename(entry.path));
      if (fs.existsSync(staged)) abs = staged;
    }
    let rules;
    try {
      rules = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch {
      continue; // verifyManifestRuleResourcePaths already covers missing files
    }
    if (!Array.isArray(rules)) continue;

    for (const rule of rules) {
      const priority = rule?.priority ?? 1;
      if (priority >= RUNTIME_ALLOWLIST_PRIORITY && !ALLOW_ACTION_TYPES.has(rule?.action?.type)) {
        violations.push(
          `  - ${entry.id} rule ${rule?.id}: priority ${priority} ≥ runtime allowlist priority ` +
          `${RUNTIME_ALLOWLIST_PRIORITY} with action "${rule?.action?.type}" — it would override the user allowlist`
        );
      }
    }

    // 3. A compiled header rule sits in a block band and nowhere else. Chrome
    //    applies one only above every matching allow, so a header rule in or
    //    over the allow band would add its policy to a page an exception, or
    //    `@@…$document`, was written to leave alone. And its id is in the
    //    range the service worker's statistics know as "modified, not
    //    blocked" — which nothing else may be in.
    if (entry.id !== 'system-unbreak') {
      for (const rule of rules) {
        const isHeaderRule = rule?.action?.type === 'modifyHeaders';
        if ((rule?.id >= HEADER_RULE_ID_START) !== isHeaderRule) {
          violations.push(
            `  - ${entry.id} rule ${rule?.id}: ids from ${HEADER_RULE_ID_START} are for modifyHeaders rules and for nothing else ` +
            `(action "${rule?.action?.type}")`
          );
        }
        if (!isHeaderRule) continue;
        const priority = rule?.priority ?? 1;
        if (priority !== DNR_PRIORITY.BLOCK && priority !== DNR_PRIORITY.IMPORTANT_BLOCK) {
          violations.push(
            `  - ${entry.id} rule ${rule.id}: a modifyHeaders rule at priority ${priority}; it belongs in a block band ` +
            `(${DNR_PRIORITY.BLOCK} or ${DNR_PRIORITY.IMPORTANT_BLOCK}), below the allows that must switch it off`
          );
        }
        const types = rule.condition?.resourceTypes;
        if (!Array.isArray(types) || types.length === 0 || !types.every((type) => FRAME_TYPES.includes(type))) {
          violations.push(`  - ${entry.id} rule ${rule.id}: a modifyHeaders rule must name main_frame, sub_frame or both`);
        }
      }
    }

    if (entry.id !== 'system-unbreak') continue;

    const baseAllows = rules.filter((r) =>
      (r?.priority ?? 1) === SYSTEM_UNBREAK_PRIORITY && ALLOW_ACTION_TYPES.has(r?.action?.type));
    for (const rule of rules) {
      const priority = rule?.priority ?? 1;
      if (priority !== SYSTEM_UNBREAK_PRIORITY && priority !== SYSTEM_UNBREAK_OVERRIDE_PRIORITY) {
        violations.push(
          `  - system-unbreak rule ${rule?.id}: priority ${priority} is outside the documented band ` +
          `(${SYSTEM_UNBREAK_PRIORITY} = system-unbreak, ${SYSTEM_UNBREAK_OVERRIDE_PRIORITY} = override a co-matching allow)`
        );
        continue;
      }
      if (priority !== SYSTEM_UNBREAK_OVERRIDE_PRIORITY) continue;
      const urlFilter = rule?.condition?.urlFilter || '';
      const overridesAnAllow = baseAllows.some((allow) => {
        const allowFilter = (allow?.condition?.urlFilter || '').replace(/\*+$/, '');
        return allowFilter.length > 0 && urlFilter.startsWith(allowFilter);
      });
      if (!overridesAnAllow) {
        violations.push(
          `  - system-unbreak rule ${rule?.id} (${urlFilter}): priority ${SYSTEM_UNBREAK_OVERRIDE_PRIORITY} is reserved for blocks ` +
          `that must beat a co-matching allow at ${SYSTEM_UNBREAK_PRIORITY}; use ${SYSTEM_UNBREAK_PRIORITY}`
        );
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Static rule priority band violations:\n${violations.join('\n')}\n` +
      `Static rules live in ${DNR_PRIORITY.BLOCK}–${DNR_PRIORITY.IMPORTANT_ALLOW}, system-unbreak in ` +
      `${SYSTEM_UNBREAK_PRIORITY}–${SYSTEM_UNBREAK_OVERRIDE_PRIORITY}, and the runtime allowlist at ` +
      `${RUNTIME_ALLOWLIST_PRIORITY} above everything.`
    );
  }
  log(`✅ static rule priority bands verified (runtime allowlist reserved at ${RUNTIME_ALLOWLIST_PRIORITY})`);
}

/**
 * Assert every rule_resources[].path referenced by manifest.json exists on disk.
 * Prevents shipping a build where the manifest references a shard that was
 * never generated — Chrome silently ignores missing rulesets at load time,
 * which is how the first-install bug slipped through in 3.4.0.
 */
function verifyManifestRuleResourcePaths() {
  const manifestPath = path.resolve(__dirname, '../manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const resources = manifest?.declarative_net_request?.rule_resources || [];
  const projectRoot = path.resolve(__dirname, '..');
  const missing = [];
  for (const entry of resources) {
    const abs = path.resolve(projectRoot, entry.path);
    if (!fs.existsSync(abs)) missing.push(entry.path);
  }
  if (missing.length > 0) {
    throw new Error(
      `Manifest references rule_resources that do not exist on disk:\n  - ${missing.join('\n  - ')}\n` +
      `Regenerate with \`npm run build:rules\` or remove the entries from manifest.json.`
    );
  }
  log(`✅ manifest rule_resources verified (${resources.length} paths)`);
}

// Chrome MV3 DNR static-ruleset limits. Sourced from
// https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest#property-MAX_NUMBER_OF_STATIC_RULES_PER_RULESET
// These are absolute caps; exceeding them causes the entire ruleset to be
// silently rejected on extension load. Assert at build time so we fail the
// CI build instead of shipping a broken extension.
const DNR_LIMITS = {
  RULES_PER_RULESET: 30000,
  REGEX_RULES_PER_RULESET: 1000,
  GUARANTEED_MINIMUM_ENABLED: 30000,
};

/**
 * What the build says about Chrome's static-rule allowance.
 *
 * An extension is guaranteed GUARANTEED_MINIMUM_STATIC_RULES enabled rules.
 * Past that it draws on a pool shared with every other extension, and a
 * ruleset that does not fit is not enabled. Whether the lists fit is decided
 * by the lists and moves with every refresh, so it is not an assertion
 * anywhere: it is printed, with the margin, every time the rules are built.
 *
 * @param {{ enabledSum: number, totalSum: number }} counts rules in the
 *   rulesets the manifest enables, and in all of them
 * @returns {{ lines: string[], warnings: string[] }}
 */
function describeStaticRuleBudget({ enabledSum, totalSum }) {
  const guaranteed = DNR_LIMITS.GUARANTEED_MINIMUM_ENABLED;
  const margin = (count) => (count <= guaranteed ? `${guaranteed - count} to spare` : `${count - guaranteed} over`);
  const lines = [
    `     ─ against the ${guaranteed} static rules Chrome guarantees an extension — `
    + `enabled by default: ${enabledSum} (${margin(enabledSum)}), every ruleset: ${totalSum} (${margin(totalSum)})`,
  ];
  const warnings = [];
  if (enabledSum > guaranteed) {
    warnings.push(
      `enabled-by-default sum (${enabledSum}) exceeds GUARANTEED_MINIMUM_STATIC_RULES (${guaranteed}). ` +
      `On a constrained Chrome profile (no global pool headroom), some rulesets may be silently dropped. ` +
      `Run chrome.declarativeNetRequest.getAvailableStaticRuleCount() in the SW inspector to confirm headroom on target machines.`
    );
  }
  if (totalSum > guaranteed) {
    warnings.push(
      `every ruleset together (${totalSum}) exceeds GUARANTEED_MINIMUM_STATIC_RULES (${guaranteed}). ` +
      `With every list switched on, ${totalSum - guaranteed} rules come out of the pool Chrome shares between extensions; ` +
      `when that pool has no room the service worker leaves the lowest-priority rulesets off.`
    );
  }
  return { lines, warnings };
}

function verifyDnrBudget(rulesDirOverride = null) {
  const manifestPath = path.resolve(__dirname, '../manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const resources = manifest?.declarative_net_request?.rule_resources || [];
  const projectRoot = path.resolve(__dirname, '..');

  // Hard violations cause a build failure — these are absolute Chrome caps
  // that, when exceeded, result in silent ruleset rejection at install.
  const hardViolations = [];
  // Soft warnings are surfaced but do not fail the build. The enabled-sum
  // exceeding GUARANTEED_MINIMUM_STATIC_RULES is informational: the guarantee
  // is a floor every extension receives unconditionally, not a ceiling. The
  // actual ceiling is GLOBAL_STATIC_RULE_LIMIT (reported at runtime via
  // chrome.declarativeNetRequest.getAvailableStaticRuleCount()), which on
  // current Chrome is high enough that extensions routinely ship enabled-sum
  // well above the guaranteed minimum without issue.
  let enabledSum = 0;
  let totalSum = 0;
  let enabledRegexSum = 0;
  const lines = [];

  for (const entry of resources) {
    let abs = path.resolve(projectRoot, entry.path);
    // When verifying a staged (not yet committed) build, prefer the staged
    // copy of each ruleset; hand-maintained files fall back to the repo copy.
    if (rulesDirOverride) {
      const staged = path.join(rulesDirOverride, path.basename(entry.path));
      if (fs.existsSync(staged)) abs = staged;
    }
    let rules = [];
    try {
      rules = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (!Array.isArray(rules)) rules = [];
    } catch {
      // verifyManifestRuleResourcePaths already covers missing files; skip
      continue;
    }
    const regexCount = rules.filter((r) => r?.condition?.regexFilter).length;
    if (rules.length > DNR_LIMITS.RULES_PER_RULESET) {
      hardViolations.push(
        `  - ${entry.id}: ${rules.length} rules > ${DNR_LIMITS.RULES_PER_RULESET} per-ruleset cap`
      );
    }
    if (regexCount > DNR_LIMITS.REGEX_RULES_PER_RULESET) {
      hardViolations.push(
        `  - ${entry.id}: ${regexCount} regex rules > ${DNR_LIMITS.REGEX_RULES_PER_RULESET} per-ruleset cap`
      );
    }
    totalSum += rules.length;
    if (entry.enabled) {
      enabledSum += rules.length;
      enabledRegexSum += regexCount;
    }
    lines.push(`     ${entry.enabled ? '●' : '○'} ${entry.id.padEnd(24)} ${String(rules.length).padStart(6)} rules / ${String(regexCount).padStart(4)} regex`);
  }

  const budget = describeStaticRuleBudget({ enabledSum, totalSum });
  const warnings = budget.warnings;

  log('\n📊 DNR rule budget:');
  for (const line of lines) log(line);
  log(`     ─ enabled-by-default total: ${enabledSum} rules / ${enabledRegexSum} regex (per-ruleset caps: ${DNR_LIMITS.RULES_PER_RULESET} / ${DNR_LIMITS.REGEX_RULES_PER_RULESET})`);
  for (const line of budget.lines) log(line);

  if (hardViolations.length > 0) {
    throw new Error(
      `DNR budget violations detected — Chrome will silently drop these rulesets at install:\n${hardViolations.join('\n')}\n` +
      `Fix by sharding into more files or tightening per-list limits in LIST_CONFIG.`
    );
  }
  for (const w of warnings) log(`⚠️  ${w}`);
  log('✅ DNR per-ruleset budget verified');
}

/**
 * A ruleset file: one rule to a line, nothing between the tokens.
 *
 * Chrome parses every enabled ruleset when the extension is installed or
 * updated, and these files are most of the package. Indented, a third of
 * their bytes were spaces. A line per rule keeps them readable enough to grep
 * and to diff, which one long line would not be.
 *
 * @param {object[]} rules
 * @returns {string}
 */
function serializeRuleset(rules) {
  if (rules.length === 0) return '[]\n';
  return `[\n${rules.map((rule) => JSON.stringify(rule)).join(',\n')}\n]\n`;
}

function writeBuildOutputs({ rulesetOutputs, cosmeticRules, scriptletRules, filterSources }, outDir = RULES_DIR) {
  fs.mkdirSync(outDir, { recursive: true });

  // Per-ruleset rule counts — previously hardcoded in service-worker.js and
  // drifted from reality after every filter-list refresh. Emit the actual
  // compiled counts so the SW can load them at runtime instead of guessing.
  const rulesetCounts = {};
  for (const [filename, rules] of Object.entries(rulesetOutputs)) {
    const outPath = path.join(outDir, filename);
    fs.writeFileSync(outPath, serializeRuleset(rules));
    log(`✅ ${filename} — ${rules.length} DNR rules written`);
    const rulesetId = filename.replace(/\.json$/, '');
    rulesetCounts[rulesetId] = rules.length;
  }

  // system-unbreak.json is hand-maintained, not generated, but its count
  // belongs in ruleset-counts.json too so the SW never has to guess it.
  try {
    const systemUnbreak = JSON.parse(fs.readFileSync(path.join(RULES_DIR, 'system-unbreak.json'), 'utf8'));
    if (Array.isArray(systemUnbreak)) rulesetCounts['system-unbreak'] = systemUnbreak.length;
  } catch { /* optional — absent in exotic layouts */ }

  const countsPath = path.join(outDir, 'ruleset-counts.json');
  fs.writeFileSync(countsPath, JSON.stringify(rulesetCounts, null, 2));
  log(`✅ ruleset-counts.json — ${Object.keys(rulesetCounts).length} entries`);

  const cosmeticsPath = path.join(outDir, 'cosmetic-rules.json');
  fs.writeFileSync(cosmeticsPath, JSON.stringify(cosmeticRules, null, 2));
  log(`\n✅ cosmetic-rules.json — ${cosmeticRules.generic.length} generic + ${Object.keys(cosmeticRules.domainSpecific).length} domain-specific`);

  const scriptletsPath = path.join(outDir, 'scriptlet-rules.json');
  fs.writeFileSync(scriptletsPath, JSON.stringify(scriptletRules, null, 2));
  log(`✅ scriptlet-rules.json — ${scriptletRules.length} rules`);

  const filterSourcesPath = path.join(outDir, 'filter-sources.json');
  fs.writeFileSync(filterSourcesPath, JSON.stringify(filterSources, null, 2));
  log(`✅ filter-sources.json — ${Object.keys(filterSources).length} list sources`);
  log(`✅ filter-sources.version.json — sha256 ${writeFilterSourcesVersion(outDir).sha256.slice(0, 12)}…`);
}

/**
 * Write the version record for the filter-sources.json that is in `dir`:
 * its SHA-256 and its size, as rules/filter-sources.version.json.
 *
 * The service worker has to know on every start whether the packaged sources
 * are the ones its index was built from. It used to find out by fetching the
 * 7 MB file, parsing it, writing it back out as a string and hashing that.
 * It now reads this record instead (`loadPackagedSourcesDigest` in
 * src/background/service-worker.js). The file is read back here rather than
 * passed in as text, so what is hashed is what is on disk; and the record is
 * one of the generated files `commitStagedRules` never carries over, so a
 * build cannot ship new sources beside an old record.
 *
 * @param {string} dir the directory the build is writing into
 * @returns {{sha256: string, bytes: number}} the record written
 */
export function writeFilterSourcesVersion(dir) {
  const bytes = fs.readFileSync(path.join(dir, 'filter-sources.json'));
  const record = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  fs.writeFileSync(path.join(dir, 'filter-sources.version.json'), `${JSON.stringify(record)}\n`);
  return record;
}

function buildSampleRulesetOutputs() {
  const outputs = {};
  for (const filename of collectExpectedRulesetFiles()) {
    outputs[filename] = [];
  }

  outputs['easylist.json'] = [
    {
      id: 1,
      priority: 1,
      action: { type: 'block' },
      condition: {
        urlFilter: '||ads.example^',
        resourceTypes: ['script', 'image', 'sub_frame', 'xmlhttprequest'],
      },
    },
  ];
  outputs['easyprivacy.json'] = [
    {
      id: 1,
      priority: 1,
      action: { type: 'block' },
      condition: {
        urlFilter: '||tracker.example^',
        resourceTypes: ['script', 'xmlhttprequest', 'image'],
      },
    },
  ];
  outputs['annoyances.json'] = [
    {
      id: 1,
      priority: 1,
      action: { type: 'block' },
      condition: {
        urlFilter: '||consent.example^',
        resourceTypes: ['sub_frame', 'script'],
      },
    },
  ];

  return outputs;
}

/**
 * When the vendored snapshot of `listId` was taken, from the SRI lock's
 * per-list `generatedAt` (written by `npm run refresh:lists` alongside the
 * hash); `null` when the lock does not know the list. Reuses the lock object
 * already parsed for SRI verification.
 */
function generatedAtFor(listId, lock = FILTER_LIST_HASHES) {
  return lock[listId]?.generatedAt ?? null;
}

/**
 * Stamp every packaged source bundle with its snapshot's `generatedAt` (§4.5,
 * D2). The SW's freshness model reads it from `filter-sources.json` before
 * `db.putBulkFilterSources` (which copies only `cosmetic`/`scriptlets`), so
 * without it the runtime can only guess a list's age from the build date.
 * `null` is stamped explicitly so "unknown" is distinguishable from a bundle
 * built before the field existed.
 */
function stampGeneratedAt(filterSources, lock = FILTER_LIST_HASHES) {
  for (const [id, bundle] of Object.entries(filterSources)) {
    bundle.generatedAt = generatedAtFor(id, lock);
  }
  return filterSources;
}

function buildSampleFilterSources(lock = FILTER_LIST_HASHES) {
  const sampleBundle = {
    cosmetic: generateSampleCosmeticRules(),
    scriptlets: generateSampleScriptletRules(),
  };

  return stampGeneratedAt(Object.fromEntries(FILTER_LISTS.map(({ id }, index) => [
    id,
    index === 0 ? sampleBundle : createEmptySourceBundle(),
  ])), lock);
}

function writeSampleOutputs(outDir = RULES_DIR, { lock = FILTER_LIST_HASHES } = {}) {
  log('🧪 Generating sample rule artifacts (offline mode)...\n');

  writeBuildOutputs({
    rulesetOutputs: buildSampleRulesetOutputs(),
    cosmeticRules: generateSampleCosmeticRules(),
    scriptletRules: generateSampleScriptletRules(),
    filterSources: buildSampleFilterSources(lock),
  }, outDir);

  log('\n🎉 Sample build complete!');
}

// ---------------------------------------------------------------------------
// Sample rules generator (for development without internet access)
// ---------------------------------------------------------------------------

function generateSampleCosmeticRules() {
  return {
    generic: [
      '.ad', '.ads', '.ad-block', '.ad-container', '.ad-banner', '.ad-unit',
      '.ad-wrapper', '.adsbygoogle', '.advertisement', '.advertisements',
      '.advertising', '.banner-ads', '.display-ads', '#ad', '#ads',
      '#ad-container', '#ad-banner', '#advertisement', '#sidebar-ad',
      '.sponsored', '.sponsor', '[id^="ad_"]', '[class^="ad_"]',
      '[id*="advertisement"]', '[class*="advertisement"]',
      '#google_ads_iframe_*', '.google-ad', '#carbonads', '.carbon-ads',
      // Cookie banners
      '#cookie-banner', '.cookie-banner', '.cookie-notice', '#gdpr-banner',
      '.gdpr-notice', '.privacy-banner', '#privacy-notice',
      // Newsletter popups
      '.newsletter-overlay', '.newsletter-popup', '#newsletter-modal',
      // Social share bars
      '.social-share-bar', '.social-floating', '.addthis_toolbox',
    ],
    domainSpecific: {
      'google.com': [
        'div[data-text-ad]',
        'div[data-ad-block]',
        '.commercial-unit-desktop-top',
        '.commercial-unit-desktop-rhs',
        '#tads',
        '#tadsb',
        '#res .g .psli',
        '#res .g .pslt',
        '#center_col .mitem',
        '.commercial-unit-mobile-top',
        '.commercial-unit-mobile-bottom',
        '.mod > ._e4b',
        'div[data-pcu]',
        'div[data-hveid] > div:has(div[data-pcu])',
        '#media_result_grouping',
        '.mnr-c > .O9S7Ff',
        '.pla-unit-container',
        '.pla-unit',
      ],
      'youtube.com': [
        '.ytd-promoted-video-renderer',
        '.ytd-ad-slot-renderer',
        'ytd-action-companion-ad-renderer',
        'ytd-display-ad-renderer',
        'ytd-video-masthead-ad-v3-renderer',
        '#masthead-ad',
        '.ytp-ad-module',
      ],
      'reddit.com': [
        '.promotedlink', '[data-promoted="true"]', '.ad-result',
        '[data-adtype]', '.ad-container--reddit',
      ],
      'facebook.com': [
        '._7jyg._7jyi', '._5jmm._3ah0',
        '[data-pagelet="AdsFeedUnit"]',
      ],
      'twitter.com': [
        '[data-testid="placementTracking"]',
        '[data-testid="UserCell"] + [data-testid="UserCell"]',
      ],
      'x.com': [
        '[data-testid="placementTracking"]',
      ],
      'cnn.com': [
        // Physical removal — defeats inline style !important overrides by CNN's JS
        '.ad-slot-header:remove()',
        // Ad slot wrappers (all variants)
        'div.ad-slot-header',
        '.ad-slot',
        '.ad-slot-header',
        '[class*="ad-slot"]',
        '.ad-slot__wrapper',
        '.ad-slot__ad-wrapper',
        '.ad-slot-dynamic',
        '.ad-slot-header__wrapper',
        '[class*="banner-ad"]',
        '[data-ad-format]',
        // Generic ad containers
        '.ad-container',
        '.el__ad',
        '.cnn-ad',
        '.commercialContent',
        '.ad-feedback-link',
        '.ad-feedback__modal',
        '.zn-body__paragraph--sponsored',
        // ID-based
        '#ad-slot-header',
        '#js-outbrain-rightrail-ads-module',
        '#partner-zone',
        '#sponsored-outbrain-1',
        // Zone/stack ads (new CNN layout)
        '.stack__ads',
        '.zone__ads',
        '[data-zone-label="Paid Partner Content"]',
        '[data-zone-label="PAID PARTNER CONTENT"]',
        // Products/affiliate content
        '.featured-product__card',
        '.product-offer-card-container_related-products',
      ],
      'greenhouse.io': [
        'section:has(h2:has-text(Featured Jobs))',
        '.featured-jobs',
        '.job-post:has(.featured)',
        '.featured',
      ],
      'greenhouse.com': [
        '#api-v1-tracking',
        '.tracking-pixel',
      ],
      'nytimes.com': [
        '.ad-container', '.ad-unit-wrapper', '#dfp-ad-top',
        '[id^="dfp-ad"]', '.nytd-ads-wrapper',
      ],
      'forbes.com': [
        '.fbs-ad', '.fbs-ad--slot', '[data-ad-unit]',
      ],
      'dailymail.co.uk': [
        '.article-text .sponsored-links', '.mol-ads-below-module',
        '[data-mol-fe-page-type="ad"]',
      ],
    },
    genericExcludedDomains: [],
  };
}

function generateSampleScriptletRules() {
  return [
    { domains: ['example.com'], name: 'abort-on-property-read', args: ['_sp_'] },
    { domains: ['somesite.com'], name: 'set-constant', args: ['adblockEnabled', 'false'] },
  ];
}

// ---------------------------------------------------------------------------
// Smart rule selection (used when a filter list exceeds the DNR rule limit)
// ---------------------------------------------------------------------------

/**
 * The host a filter names as a whole, or null: `||host^`. A line that is
 * nothing but a hostname or an address is that filter by the time it gets
 * here (`hostLineOf`, in `parseLine`); a line that only looks like one,
 * `adsbygoogle.js`, is not.
 */
const WHOLE_HOST_ANCHORED = /^\|\|([^/*?^]+)\^?$/;
function wholeHostOf(pattern) {
  const match = WHOLE_HOST_ANCHORED.exec(pattern);
  return match ? match[1] : null;
}

/**
 * Score a parsed network rule by its expected coverage breadth.
 * Higher score = block more traffic = keep when budget is tight.
 *
 * Tiers:
 *   10000 — Exception (allow) rules: must keep to prevent false positives
 *    500  — !important flag
 *    300  — Domain-only anchor (||domain.com^ covers all paths/types)
 *    150  — Domain anchor with path (||domain.com/path)
 *    100  — No resource-type restriction (matches every request type)
 *     80  — Non-anchored double-pipe (covers subdomains too)
 *     50  — No initiator/request domain restrictions
 *     50  — 3+ resource types listed
 *     20  — Generic substring / other pattern
 *    -10  — Third-party-only restriction (reduces coverage)
 *    -30  — Regex rule (narrow, Chrome NFA budget is tight)
 */
function scoreNetworkRule(rule) {
  const { pattern, options, exception } = rule;
  let score = 0;

  if (exception) return 10000;                 // Always keep allow rules
  if (options.important) score += 500;

  // Pattern breadth
  if (wholeHostOf(pattern) !== null) {
    score += 300;                              // A whole host (broadest)
  } else if (pattern.startsWith('||')) {
    score += 150;                              // Domain anchor + path
  } else if (pattern.startsWith('|https://') || pattern.startsWith('|http://')) {
    score += 50;
  } else {
    score += 20;                               // Generic / substring
  }

  // Resource-type breadth
  if (options.resourceTypes.length === 0) {
    score += 100;
  } else if (options.resourceTypes.length >= 3) {
    score += 50;
  } else {
    score += 10;
  }

  // Domain restriction breadth
  if (options.initiatorDomains.length === 0 && options.requestDomains.length === 0) {
    score += 50;
  }

  // Penalties
  if (options.thirdParty !== null && options.thirdParty !== undefined) score -= 10;
  if (pattern.startsWith('/') && pattern.endsWith('/')) score -= 30;

  return score;
}

// --- What a whole-host filter covers -----------------------------------------
//
// Over its limit, a list does not spend room on a path filter when a filter
// on the whole host already blocks everything the path filter would. "Already
// blocks everything" is a claim about the rules the two compile to, so that is
// where it is decided: the host filter's block rule must match every request
// the path filter's rules match, and at no lower a priority. Then, whatever
// else is in the ruleset, the path filter's rules are never the ones that
// decide, and leaving them out changes nothing.
//
// A path that is `$important` under a plain host filter is therefore not
// covered (another band: it still blocks where an exception allows the host),
// nor is one that redirects or strips a parameter (another action), nor one
// that reaches a request the host filter does not (a navigation, another
// party, a site the host filter is kept off).

/** The types a DNR condition reaches: the ones it names, or all but the ones it leaves out. */
function typeReachOf(condition) {
  if (condition.resourceTypes !== undefined) return { only: new Set(condition.resourceTypes) };
  // With neither list a rule matches everything but a navigation; with only
  // the excluded list, everything that is not in it.
  return { allBut: new Set(condition.excludedResourceTypes ?? ['main_frame']) };
}

function typesCover(broad, narrow) {
  const b = typeReachOf(broad);
  const n = typeReachOf(narrow);
  if (b.only) return n.only !== undefined && [...n.only].every((type) => b.only.has(type));
  if (n.only) return [...n.only].every((type) => !b.allBut.has(type));
  return [...b.allBut].every((type) => n.allBut.has(type));
}

const isUnder = (name, domains) => domains.some((domain) => name === domain || name.endsWith(`.${domain}`));
const sameList = (a, b) => (a === undefined || b === undefined
  ? a === b
  : a.length === b.length && a.every((name, index) => name === b[index]));

/**
 * Whether every host that passes `narrow`'s included and excluded lists of
 * one kind (the initiator's, or the request's) passes `broad`'s too.
 *
 * Chrome's documentation says an excluded list "takes precedence over" the
 * included one. Chromium does not do that: of the entries a host is under,
 * the longest decides, and the excluded one only on a tie
 * (`DoesHostMatchDomainLists`, components/url_pattern_index). A rule that
 * names `sub.a.example` and excludes `a.example` therefore does match
 * `sub.a.example`, and a rule that is merely kept off `a.example` does not
 * cover it. So:
 *   - the same two lists on both sides are the same test;
 *   - where `broad` names hosts, `narrow` must name hosts too, each under
 *     one of them;
 *   - where `broad` is kept off hosts, a `narrow` that names hosts must name
 *     none above or below one of those (then no host it matches is under
 *     one), and a `narrow` that names none must itself be kept off every one
 *     of them, or off a parent.
 */
function domainListsCover(broadIn, broadOut, narrowIn, narrowOut) {
  if (sameList(broadIn, narrowIn) && sameList(broadOut, narrowOut)) return true;
  if (broadIn !== undefined && !(narrowIn !== undefined && narrowIn.every((name) => isUnder(name, broadIn)))) return false;
  if (broadOut === undefined) return true;
  if (narrowIn !== undefined) {
    return narrowIn.every((name) => !isUnder(name, broadOut) && !broadOut.some((out) => isUnder(out, [name])));
  }
  return narrowOut !== undefined && broadOut.every((name) => isUnder(name, narrowOut));
}

const WHOLE_HOST_URL_FILTER = /^\|\|([^/*?^|]+)\^?$/;
/**
 * Whether `broad`, a filter on a whole host, matches every URL `narrow` does:
 * `narrow` is anchored on the same host and goes on with a character that
 * ends a host in a URL. (`||host*` and `||host.evil.example` go on past it.)
 * A case-sensitive `broad` is not trusted to: a host is lower case in a URL,
 * and `||Host^$match-case` matches none.
 */
function urlFilterCovers(broad, narrow) {
  if (typeof broad.urlFilter !== 'string' || typeof narrow.urlFilter !== 'string') return false;
  if (broad.isUrlFilterCaseSensitive === true) return false;
  const whole = WHOLE_HOST_URL_FILTER.exec(broad.urlFilter.toLowerCase());
  if (!whole) return false;
  const start = `||${whole[1]}`;
  const under = narrow.urlFilter.toLowerCase();
  return under.startsWith(start) && under.length > start.length && '/^:'.includes(under[start.length]);
}

const CONDITIONS_COMPARED = new Set([
  'urlFilter', 'isUrlFilterCaseSensitive', 'resourceTypes', 'excludedResourceTypes', 'domainType',
  'initiatorDomains', 'excludedInitiatorDomains', 'requestDomains', 'excludedRequestDomains',
  'requestMethods', 'excludedRequestMethods',
]);

/** Whether block rule `broad` blocks every request block rule `narrow` blocks, at no lower a priority. */
function blockRuleCovers(broad, narrow) {
  if (broad.action.type !== 'block' || narrow.action.type !== 'block') return false;
  if (broad.priority < narrow.priority) return false;
  const b = broad.condition;
  const n = narrow.condition;
  // A condition on the broad rule that is not compared below is a way for it
  // to be the narrower of the two.
  if (!Object.keys(b).every((key) => CONDITIONS_COMPARED.has(key))) return false;
  return urlFilterCovers(b, n)
    && typesCover(b, n)
    && (b.domainType === undefined || b.domainType === n.domainType)
    && domainListsCover(b.initiatorDomains, b.excludedInitiatorDomains, n.initiatorDomains, n.excludedInitiatorDomains)
    && domainListsCover(b.requestDomains, b.excludedRequestDomains, n.requestDomains, n.excludedRequestDomains)
    && (b.requestMethods === undefined
      || (n.requestMethods !== undefined && n.requestMethods.every((method) => b.requestMethods.includes(method))))
    && (b.excludedRequestMethods === undefined
      || (n.excludedRequestMethods !== undefined && b.excludedRequestMethods.every((method) => n.excludedRequestMethods.includes(method))));
}

/** The host a host-anchored pattern starts with, whatever follows it. */
const ANCHORED_HOST = /^\|\|([^/*?^:|]+)/;

/**
 * Trim `networkRules` (parsed ABP objects) to at most `limit` entries
 * using three passes:
 *
 *  1. Early dedup — drop a filter that says exactly what an earlier one said
 *     (`canonicalNetworkKey`, the form `$badfilter` is matched on), so repeats
 *     do not take up the limit.
 *
 *  2. Rank — exceptions first, then the filters that name a whole host or
 *     address, then everything else; within each, by coverage breadth (see
 *     scoreNetworkRule). A host is worth more than any one path under some
 *     other host, and since bare hosts share `requestDomains` rules it is
 *     also nearly free: a list over its limit keeps all of them and fills
 *     what is left with paths. Among paths that score the same the hosts
 *     take turns, each in the list's own order: the malware list is sorted by
 *     name and nearly all of it is files under two code-hosting domains, so
 *     in list order one of those took every place from its own on and the
 *     hosts sorted after it got none.
 *
 *  3. Subsumption filter — once a whole-host filter (||domain.com^) is kept,
 *     a filter anchored under the same host (||domain.com/specific/path) is
 *     skipped when the host filter covers it (see `blockRuleCovers`).
 *
 * `conversionOptions` are the list's (`conversionOptionsFor`): what a filter
 * covers depends on what it compiles to, and on the malware list a filter
 * without types reaches the navigation too.
 */
function smartTruncate(networkRules, limit, conversionOptions = {}) {
  // Pass 1: early ABP-level dedup. Two filters can only say the same thing if
  // they have the same pattern, so the full key is worked out only where a
  // pattern repeats: on the list this runs on, that is almost nowhere, and a
  // key for each of several hundred thousand filters was most of the pass.
  const timesWritten = new Map();
  for (const r of networkRules) timesWritten.set(r.pattern, (timesWritten.get(r.pattern) ?? 0) + 1);
  const abpSeen = new Set();
  networkRules = networkRules.filter(r => {
    if (timesWritten.get(r.pattern) === 1) return true;
    const key = canonicalNetworkKey(r);
    if (abpSeen.has(key)) return false;
    abpSeen.add(key);
    return true;
  });
  log(`   🔍 After early dedup: ${networkRules.length} rules`);

  if (networkRules.length <= limit) return networkRules;

  // Pass 2: rank. Each rule is scored once, not once per comparison: the list
  // this runs on is the one with several hundred thousand filters. Among the
  // filters that are neither exceptions nor whole hosts, a host's first filter
  // is in the first round, its second in the second, and so on.
  const rounds = new Map();
  const ranked = networkRules.map((rule) => {
    const tier = rule.exception ? 0 : (wholeHostOf(rule.pattern) !== null ? 1 : 2);
    const host = tier === 2 ? ANCHORED_HOST.exec(rule.pattern)?.[1].toLowerCase() : undefined;
    const round = host === undefined ? 0 : (rounds.get(host) ?? 0);
    if (host !== undefined) rounds.set(host, round + 1);
    return { rule, tier, score: scoreNetworkRule(rule), round };
  });
  ranked.sort((a, b) => a.tier - b.tier || b.score - a.score || a.round - b.round);
  networkRules = ranked.map(({ rule }) => rule);

  // Pass 3: subsumption. What a filter compiles to is asked of the converter,
  // with the ids it hands out put back: nothing here is shipped.
  const compiledFor = (rule) => {
    const ids = [ruleIdCounter, exceptionIdCounter];
    try {
      return networkFilterToDNRRules(rule, { coverDocuments: conversionOptions.coverDocuments === true });
    } finally {
      [ruleIdCounter, exceptionIdCounter] = ids;
    }
  };
  // host -> the block rules of the whole-host filters kept so far
  const hostBlocks = new Map();
  const selected = [];

  for (const r of networkRules) {
    if (selected.length >= limit) break;

    // (An exception compiles to no block rule: it neither covers nor is covered.)
    const host = ANCHORED_HOST.exec(r.pattern)?.[1].toLowerCase();
    if (host !== undefined) {
      if (wholeHostOf(r.pattern) !== null) {
        const blocks = compiledFor(r).filter((rule) => rule.action.type === 'block');
        if (blocks.length > 0) hostBlocks.set(host, [...(hostBlocks.get(host) ?? []), ...blocks]);
      } else if (hostBlocks.has(host)) {
        const blocks = hostBlocks.get(host);
        // (A filter that compiles to nothing is covered too: it blocks nothing.)
        if (compiledFor(r).every((rule) => blocks.some((block) => blockRuleCovers(block, rule)))) continue;
      }
    }

    selected.push(r);
  }

  return selected;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
async function main() {
  fs.mkdirSync(RULES_DIR, { recursive: true });

  // Stage everything into a sibling temp dir and swap only on success — a
  // failed fetch/parse/verify leaves the previous good rules/ untouched
  // (§5.48). Same parent dir so renameSync never crosses a filesystem.
  const stagingDir = fs.mkdtempSync(path.join(path.dirname(RULES_DIR), '.rules-staging-'));

  try {
    if (SAMPLE_MODE) {
      writeSampleOutputs(stagingDir);
      assertStaticRulePriorityBands(stagingDir);
      commitStagedRules(stagingDir);
      verifyManifestRuleResourcePaths();
      return;
    }

    await buildFromVendoredLists(stagingDir);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

/**
 * §5.14 — the production build's output must not depend on whether a WASM
 * artifact happens to be present. With the artifact, filter-sources.json
 * comes from `parse_filter_source`; without it, from the JS fallback — and
 * when the files were simply absent nothing was even logged — so two
 * developers could ship different bundles from the same snapshots. Refuse
 * instead; CI always builds the artifact first (build.yml). The sample build
 * packages fixtures without consulting the parser, so it is exempt.
 */
function assertRustParserAvailable(ready, { sampleMode = false } = {}) {
  if (ready || sampleMode) return;
  throw new Error('Rust parser unavailable — run `npm run build:wasm` before `npm run build:rules`');
}

/**
 * What one list ships, settled before anything is converted: its filters
 * without those another list's `$badfilter` cancels, cut to the list's limit.
 * The build's second phase, and the step a test of "what the build ships" has
 * to apply too.
 *
 * @param {string} listId
 * @param {{ networkRules: object[] }} parsed
 * @param {Set<string>} corpusBadfilterKeys every list's `$badfilter` keys
 */
function shippedNetworkRules(listId, parsed, corpusBadfilterKeys) {
  const config = LIST_CONFIG[listId] || { parts: 1, totalLimit: MAX_PER_FILE };
  const { rules: unsuppressed, suppressed: crossListSuppressed } =
    applyBadfilterSuppression(parsed.networkRules, corpusBadfilterKeys);
  // Clamp the configured limit to what the shards can physically hold —
  // a totalLimit above parts*MAX_PER_FILE used to let up to 5,000 rules
  // vanish at the shard writer with no skip-log record (§5.47).
  const limit = effectiveListLimit(config);
  const beforeLimit = unsuppressed.length;
  const networkRules = beforeLimit > limit
    ? smartTruncate(unsuppressed, limit, conversionOptionsFor(listId))
    : unsuppressed;
  return {
    config,
    limit,
    networkRules,
    crossListSuppressed,
    beforeLimit,
    truncatedCount: beforeLimit - networkRules.length,
  };
}

async function buildFromVendoredLists(stagingDir) {
  let rustSourceParserReady = false;
  let parseFilterSourceWithRust = null;
  try {
    const wasmJsPath = path.resolve(__dirname, '../src/shared/wasm/nullify_core.js');
    const wasmPath = path.resolve(__dirname, '../src/shared/wasm/nullify_core_bg.wasm');
    if (fs.existsSync(wasmJsPath) && fs.existsSync(wasmPath)) {
      const wasmModule = await import('../src/shared/wasm/nullify_core.js');
      await wasmModule.default({ module_or_path: fs.readFileSync(wasmPath) });
      const fn = wasmModule.parse_filter_source;
      if (typeof fn === 'function') {
        parseFilterSourceWithRust = fn;
        rustSourceParserReady = true;
      } else {
        console.warn('⚠️  WASM loaded but parse_filter_source export missing — the artifact is stale.');
      }
    }
  } catch (err) {
    console.warn(`⚠️  Rust source parser failed to load: ${err.message}`);
  }
  assertRustParserAvailable(rustSourceParserReady, { sampleMode: SAMPLE_MODE });

  const allCosmeticRules = JSON.parse(JSON.stringify(CORE_FILTER_SOURCE.cosmetic));
  const allScriptletRules = JSON.parse(JSON.stringify(CORE_FILTER_SOURCE.scriptlets));
  const filterSources = {};
  const rulesetOutputs = {};
  const failures = [];

  // -------------------------------------------------------------------------
  // Phase 1 — load, verify and parse every list.
  //
  // Nothing is compiled yet: `$badfilter` has to be resolved across the whole
  // corpus before any list is converted (§4.4), because the list that actually
  // uses the feature (unbreak.txt) writes its badfilters against OTHER lists'
  // rules. Parsing all eight first is also what makes the build deterministic
  // — the text comes from committed snapshots, not the network (§4.6).
  // -------------------------------------------------------------------------
  log('📂 Loading vendored filter lists...\n');

  const loadedLists = [];
  for (const list of FILTER_LISTS) {
    try {
      const text = readVendoredList(list.id);

      // SRI over the FULLY-EXPANDED text: includes carry most uBO content,
      // so hashing only the top-level file would verify almost nothing. The
      // hash now certifies that the committed snapshot is the text that was
      // reviewed when the lock was refreshed.
      const verification = verifySriHash(text, list.id);
      if (!verification.valid) {
        throw new Error(`[SRI] ${verification.error}`);
      } else if (verification.skipped) {
        console.warn(`[SRI] ${list.id}: verification skipped via --skip-sri flag`);
      } else {
        log(`[SRI] ${list.id}: snapshot verified`);
      }

      const parsed = parseFilterList(text);
      log(`   Parsed ${list.id}: ${parsed.networkRules.length} network, ${parsed.cosmeticRules.length} cosmetic, ${parsed.scriptletRules.length} scriptlets, ${parsed.skippedRecords.length} skipped`);
      if (parsed.hostLines > 0) {
        log(`   🏷️  ${list.id}: ${parsed.hostLines} lines that are only a host or an address, read as ||host^`);
      }
      loadedLists.push({ list, text, parsed });
    } catch (err) {
      failures.push(list.id);
      console.error(`❌ Failed to load ${list.id}: ${err.message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`Failed to load filter lists: ${failures.join(', ')}`);
  }

  const corpusBadfilterKeys = new Set();
  for (const { parsed } of loadedLists) {
    for (const key of parsed.badfilterKeys) corpusBadfilterKeys.add(key);
  }
  log(`\n🚫 ${corpusBadfilterKeys.size} distinct $badfilter directives collected corpus-wide\n`);

  // `@@…$redirect-rule` works the same way: unbreak.txt writes its exceptions
  // against redirects that other lists define.
  const redirectExceptions = resolveRedirectExceptions(loadedLists.map(({ parsed }) => parsed));
  log(`↩️  ${redirectExceptions.length} redirect exceptions collected corpus-wide\n`);

  // Skip logs are written once every list is compiled: whether a redirect
  // exception matched anything is only known then.
  const skipLogs = [];

  // -------------------------------------------------------------------------
  // Phase 2 — settle what each list ships: suppress corpus-wide, then trim.
  //
  // For every list before any is converted, because a `$redirect-rule=`
  // filter is resolved against the block rules that ship in ANY list, and
  // that set has to be final first.
  // -------------------------------------------------------------------------
  const shipped = [];
  for (const { list, text, parsed } of loadedLists) {
    try {
      // Phase-1 already removed what this list's own badfilters cancel; this
      // removes what every OTHER list's badfilters cancel, then applies the
      // list's limit.
      const { config, limit, networkRules, crossListSuppressed, beforeLimit, truncatedCount } =
        shippedNetworkRules(list.id, parsed, corpusBadfilterKeys);
      for (const rule of crossListSuppressed) {
        parsed.skippedRecords.push({
          reason: 'badfilter-suppressed-cross-list: cancelled by a matching $badfilter rule in another shipped list',
          line: rule.pattern,
        });
      }
      if (crossListSuppressed.length > 0) {
        log(`   🚫 ${list.id}: ${crossListSuppressed.length} rules cancelled by another list's $badfilter`);
      }
      if ((config.totalLimit ?? limit) > limit) {
        console.warn(`   ⚠️  ${list.id}: totalLimit ${config.totalLimit} exceeds shard capacity ${limit} (${config.parts || 1} × ${MAX_PER_FILE}); using ${limit}`);
      }
      if (beforeLimit > limit) {
        log(`   ⚠️  Rule count (${beforeLimit}) exceeds limit for ${list.id}: smart selection kept ${networkRules.length}, host and address lines first (${truncatedCount} trimmed by smartTruncate)`);
      }

      shipped.push({ list, text, parsed, config, networkRules, truncatedCount });
    } catch (err) {
      failures.push(list.id);
      console.error(`❌ Failed to process ${list.id}: ${err.message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`Failed to compile filter lists: ${failures.join(', ')}`);
  }

  // Which host-anchored `$redirect-rule=` filters have a shipped block rule
  // behind them, and which rule: each is compiled directly after that rule.
  const redirectRules = resolveRedirectRuleCandidates(shipped);

  // `$csp=` and its kin: compiled here, for every list at once, because an
  // exception in one list narrows the filters of another. They block nothing
  // and stand on no other rule, so nothing above had to be settled first.
  const headerRules = resolveHeaderFilters(shipped.map(({ parsed }) => parsed));

  // Site-wide `$redirect-rule=` filters, sorted into the groups that are
  // built. Their rules are made per ruleset file, below, once each is cut.
  const siteRedirects = resolveSiteRedirectRules(shipped.map(({ parsed }) => parsed));

  // -------------------------------------------------------------------------
  // Phase 3 — compile each list.
  // -------------------------------------------------------------------------
  for (const { list, text, parsed, config, networkRules, truncatedCount } of shipped) {
    try {
      let sourceBundle = null;
      if (rustSourceParserReady) {
        try {
          sourceBundle = parseFilterSourceWithRust(text);
        } catch (err) {
          // The WASM side throws a JSON string, not an Error, when it refuses
          // its input (`input_too_large` past 16 MiB): say what it said.
          const reason = err instanceof Error ? err.message : String(err);
          console.warn(`   ⚠️  Rust parse_filter_source failed for ${list.id} (${reason}); using JS fallback.`);
        }
      }
      if (!sourceBundle) sourceBundle = buildSourceBundleFallback(parsed);
      sourceBundle = mergeParsedCosmeticScopeExceptions(sourceBundle, parsed);
      sourceBundle = pruneDeniedCosmeticSelectors(sourceBundle);
      // §4.5: when this snapshot was taken, for the SW's freshness model.
      sourceBundle.generatedAt = generatedAtFor(list.id);

      const { dnrRules, droppedRecords, tied, hostMerge } = buildDNRRules(networkRules, conversionOptionsFor(list.id, {
        redirectExceptions,
        joinedRedirects: redirectRules.joined,
        siteShields: siteRedirects.shields,
      }));
      if (hostMerge.hosts > 0) {
        log(`   🧩 ${list.id}: ${hostMerge.hosts} bare hosts (blocks and exceptions) written as ${hostMerge.rules.size} requestDomains rules`);
      }

      // A security list that cannot block a navigation is not doing its job.
      // Fail the build rather than shipping one silently, the way the malware
      // ruleset shipped 5,888 rules that could only match subresources.
      if (SECURITY_LIST_IDS.has(list.id) && dnrRules.length > 0) {
        const blocksNavigation = dnrRules.some((r) =>
          r.action.type === 'block' && r.condition.resourceTypes?.includes('main_frame'));
        if (!blocksNavigation) {
          throw new Error(
            `${list.id}: security ruleset has ${dnrRules.length} rules but none block main_frame — ` +
            'navigations to listed malicious URLs would not be stopped');
        }
      }

      // Split and stage rules for a single final write. Exceptions first —
      // see orderRulesForSharding — and a redirect that stands on a block
      // rule in that rule's file — see sliceIntoShards. The list's header
      // rules come right behind its exceptions: they are few, and in the
      // first file they are on whenever the list is. The rules of one header
      // filter are tied to each other like those of any filter.
      const ownHeaderRules = headerRules.rules.get(parsed) ?? [];
      if (ownHeaderRules.length > 0) {
        log(`   🧾 ${list.id}: ${ownHeaderRules.length} modifyHeaders rules from its $csp= / $inline-script filters`);
      }
      const shardable = orderRulesForSharding([...ownHeaderRules, ...dnrRules]);
      // The site-wide stand-ins come last: each file's are made from the
      // blocks that ended up in that file, and go into it (`cutIntoFiles`).
      const { shards, overflow: capacityOverflow, joined: siteJoined } = cutIntoFiles(
        shardable, config.parts || 1,
        ownHeaderRules.length > 0 ? new Set([...tied, ...headerRules.tied]) : tied,
        siteRedirects, { redirectExceptions });
      if (siteJoined > 0) {
        log(`   ↪️  ${list.id}: ${siteJoined} rules for site-wide $redirect-rule= filters, over the hosts its files block outright`);
      }

      // Belt and braces for §5.47: anything beyond shard capacity would
      // vanish at the writer, so record it rather than losing it silently.
      // (The pre-conversion clamp counts filters. A list at its limit can
      // still land here: a `$redirect=` filter converts to more than one
      // rule, and a joined `$redirect-rule=` adds rules after the clamp.)
      if (capacityOverflow > 0) {
        console.warn(`   ⚠️  ${list.id}: ${capacityOverflow} rules exceed shard capacity and will be dropped`);
      }

      skipLogs.push({
        listId: list.id,
        parseSkips: parsed.skippedRecords,
        dnrDrops: droppedRecords,
        truncatedCount,
        capacityOverflow,
      });

      for (let i = 0; i < config.parts; i++) {
        const chunk = shards[i] ?? [];
        const suffix = i === 0 ? '' : `_${i + 1}`;
        rulesetOutputs[`${list.id}${suffix}.json`] = chunk;
        log(`✅ ${list.id}${suffix}.json — ${chunk.length} DNR rules staged`);
      }
      log('');

      filterSources[list.id] = sourceBundle;

      // Merge cosmetic/scriptlet rules
      for (const selector of sourceBundle.cosmetic?.generic || []) {
        allCosmeticRules.generic.push(selector);
      }
      for (const [domain, selectors] of Object.entries(sourceBundle.cosmetic?.domainSpecific || {})) {
        if (!allCosmeticRules.domainSpecific[domain]) allCosmeticRules.domainSpecific[domain] = [];
        allCosmeticRules.domainSpecific[domain].push(...selectors);
      }
      if (!allCosmeticRules.genericExcludedDomains) allCosmeticRules.genericExcludedDomains = [];
      allCosmeticRules.genericExcludedDomains.push(...(sourceBundle.cosmetic?.genericExcludedDomains || []));
      for (const rule of sourceBundle.scriptlets || []) {
        allScriptletRules.push(rule);
      }
    } catch (err) {
      failures.push(list.id);
      console.error(`❌ Failed to process ${list.id}: ${err.message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`Failed to compile filter lists: ${failures.join(', ')}`);
  }

  const unmatchedExceptions = reportUnmatchedRedirectExceptions(redirectExceptions);
  log(`↩️  redirect exceptions: ${redirectExceptions.length - unmatchedExceptions} applied, ${unmatchedExceptions} matched no shipped redirect\n`);
  {
    const { filters, exceptions } = headerRules;
    const written = [...headerRules.rules.values()].reduce((sum, rules) => sum + rules.length, 0);
    log(`🧾 header filters ($csp=, $inline-script, $inline-font): ${filters.emitted} of ${filters.total} written as ${written} modifyHeaders rules, `
      + `${filters.partial} of them for less than the line names; `
      + `exceptions: ${exceptions.applied} of ${exceptions.total} applied by narrowing those rules (${exceptions.widened} to more than they name, ${exceptions.partial} in part), `
      + `${exceptions.unmatched} met no rule, ${exceptions.unusable} could not be written\n`);
  }
  {
    // Said of the rules as they will be written, every file together: no
    // rule of the join can be level with a stand-in that answers differently.
    const compared = assertSiteJoinsYield(Object.values(rulesetOutputs));
    const site = reportSiteRedirectRules(siteRedirects);
    const { filters, groups } = siteRedirects;
    const sum = (key) => groups.reduce((total, group) => total + (typeof group[key] === 'number' ? group[key] : group[key].length ?? group[key].size), 0);
    log(`↪️  $redirect-rule= (site-wide): ${site.filters} of ${filters.total} joined, for ${sum('sites')} of the ${sum('named')} sites they name — `
      + `${site.rules - site.withheld} redirects in ${site.files} ruleset files, naming the ${site.hosts} hosts those files block outright, `
      + `and ${site.withheld} blocks for exceptions: ${(site.bytes / 1e6).toFixed(2)} MB of rules; `
      + `${filters.skipped} are of a group that is not built or cannot be written, ${site.unshipped} found no blocked host`);
    log(`   kept clear of the $redirect= stand-ins it would be level with: ${sum('yieldHosts')} hosts left out, `
      + `${sum('named') - sum('sites')} sites not joined (${sum('siteExceptions')} site-wide exceptions applied), ${sum('shields')} filters written once more a band up; `
      + `${compared} pairs of a join rule and a stand-in checked in what was written\n`);
  }
  const joinedRedirectRules = reportUnshippedRedirectRules(redirectRules.candidates);
  log(`↪️  $redirect-rule= (host-anchored): ${joinedRedirectRules.emitted} of ${redirectRules.candidates.length + redirectRules.skipped} emitted, each next to a shipped block that covers it; ${redirectRules.skipped} have no such block, ${joinedRedirectRules.skipped} did not convert\n`);
  for (const { listId, parseSkips, dnrDrops, truncatedCount, capacityOverflow } of skipLogs) {
    writeSkipLog(listId, {
      parseSkips,
      dnrDrops,
      truncatedCount: truncatedCount + capacityOverflow,
    }, stagingDir);
    printSkipSummary(listId, parseSkips, dnrDrops, truncatedCount);
  }

  // Deduplicate generic selectors
  allCosmeticRules.generic = [...new Set(allCosmeticRules.generic)];
  // Deduplicate domain-specific
  for (const d of Object.keys(allCosmeticRules.domainSpecific)) {
    allCosmeticRules.domainSpecific[d] = [...new Set(allCosmeticRules.domainSpecific[d])];
  }
  allCosmeticRules.genericExcludedDomains = dedupeDomains(allCosmeticRules.genericExcludedDomains);

  writeBuildOutputs({
    rulesetOutputs,
    cosmeticRules: allCosmeticRules,
    scriptletRules: allScriptletRules,
    filterSources,
  }, stagingDir);

  // Verify the STAGED build before promoting it; only a build that passes
  // budget and priority-band checks ever replaces the previous good rules/.
  verifyDnrBudget(stagingDir);
  assertStaticRulePriorityBands(stagingDir);
  commitStagedRules(stagingDir);
  verifyManifestRuleResourcePaths();

  log('\n🎉 Build complete!');
}

export {
  parseLine,
  hostLineOf,
  splitPatternAndOptions,
  estimateRegexNfaCost,
  MAX_REGEX_NFA_COST,
  networkFilterToDNR,
  networkFilterToDNRRules,
  prepareRedirectException,
  resolveRedirectExceptions,
  reportUnmatchedRedirectExceptions,
  resolveRedirectRuleCandidates,
  reportUnshippedRedirectRules,
  resolveHeaderFilters,
  HEADER_RULE_ID_START,
  resolveSiteRedirectRules,
  joinSiteRedirects,
  cutIntoFiles,
  assertSiteJoinsYield,
  reportSiteRedirectRules,
  SITE_JOIN_ROOM,
  sliceIntoShards,
  mergeableHostOf,
  mergeHostBlocks,
  conversionOptionsFor,
  shippedNetworkRules,
  smartTruncate,
  blockRuleCovers,
  describeStaticRuleBudget,
  serializeRuleset,
  MAX_HOSTS_PER_MERGED_RULE,
  SECURITY_LIST_IDS,
  MAX_INLINE_REDIRECT_BYTES,
  RANKED_REDIRECT_STEP,
  buildSourceBundleFallback,
  orderRulesForSharding,
  parseFilterList,
  applyBadfilterSuppression,
  buildDNRRules,
  verifySriHash,
  fetchAndExpand,
  effectiveListLimit,
  commitStagedRules,
  assertStaticRulePriorityBands,
  vendoredListPath,
  writeSampleOutputs,
  stampGeneratedAt,
  assertRustParserAvailable,
  VENDORED_LISTS_DIR,
  RUNTIME_ALLOWLIST_PRIORITY,
  SYSTEM_UNBREAK_PRIORITY,
  SYSTEM_UNBREAK_OVERRIDE_PRIORITY,
  DNR_PRIORITY,
  FILTER_LISTS,
  LIST_CONFIG,
  MAX_PER_FILE,
};

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error('Build failed:', err);
    process.exit(1);
  });
}
