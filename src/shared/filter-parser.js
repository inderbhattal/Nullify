/**
 * filter-parser.js
 *
 * Lightweight ABP/EasyList parser for use in the service worker.
 * Only extracts cosmetic rules and scriptlet rules — network/DNR rules
 * are compiled at build time and remain static.
 */

import { splitDomainList, evaluatePreprocessorCondition } from './filter-syntax.js';

/**
 * Trim one argument and strip a *matched* surrounding quote pair.
 *
 * Stripping the first and last quote independently mangles any argument that
 * legitimately ends in a quote — uBO ships
 * `trusted-set, document.visibilityState, json:"visible"`, which became
 * `json:"visible` and then failed to JSON.parse.
 */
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

/**
 * Parse scriptlet argument string, respecting quoted and escaped commas.
 * e.g. "set-constant, ads.enabled, false" → ['set-constant', 'ads.enabled', 'false']
 *
 * Must stay behaviourally identical to `parse_scriptlet_args` in
 * wasm-core/src/lib.rs and to the copy in scripts/build-rules.mjs; the parity
 * suite asserts it. Two rules that are easy to get wrong, both of which we did:
 *
 *  - `\,` is an escaped comma, not a separator, and uBO unescapes it. Splitting
 *    on it shredded the shipped `trusted-replace-xhr-response` rule carrying
 *    `{2\,4}` into five arguments.
 *  - A quote only opens quoted mode when a matching close exists later.
 *    Otherwise an unpaired quote leaves the state open and every subsequent
 *    comma stops splitting, merging the rest of the line into one argument.
 */
function parseScriptletArgs(str) {
  const args = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];

    if (ch === '\\') {
      if (str[i + 1] === ',') {
        current += ',';
        i++;
        continue;
      }
      // Any other escape is data: both characters survive so regex
      // arguments stay intact.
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
 * Options that scope *cosmetic* filtering, mapped to their canonical name.
 *
 * §4.7 — this is the same table as `COSMETIC_SCOPE_OPTIONS` in
 * scripts/build-rules.mjs and must stay identical to it; the parity suite in
 * tests/parser-parity.test.mjs asserts that. uBO accepts a short spelling for
 * each and the lists this project fetches use them heavily — unbreak.txt ships
 * a whole `$ghide` section. Recognising only the long forms made every
 * short-alias line parse to `null` at runtime, so the domains uBO explicitly
 * excepts from generic hiding kept getting generic cosmetics applied. The
 * build script learned this and the runtime did not, which is precisely the
 * build-vs-runtime divergence the parity suite exists to catch.
 *
 * Downstream matching is by canonical name, so aliases normalise rather than
 * pass through.
 */
export const COSMETIC_SCOPE_OPTIONS = new Map([
  ['generichide', 'generichide'],
  ['ghide', 'generichide'],
  ['elemhide', 'elemhide'],
  ['ehide', 'elemhide'],
  ['specifichide', 'specifichide'],
  ['shide', 'specifichide'],
  ['genericblock', 'genericblock'],
]);

function parseCosmeticScopeException(line) {
  if (!line.startsWith('@@')) return null;
  const rawRule = line.slice(2);
  const dollarPos = rawRule.lastIndexOf('$');
  if (dollarPos === -1 || rawRule.endsWith('$')) return null;

  const pattern = rawRule.slice(0, dollarPos);
  const optionTokens = rawRule.slice(dollarPos + 1)
    .split(',')
    .map((option) => option.trim());
  const scopes = [];
  for (const option of optionTokens) {
    // A negated scope (`~generichide`) asks for the opposite and is not a
    // scope exception; the build parser skips it the same way.
    if (option.startsWith('~')) continue;
    const canonical = COSMETIC_SCOPE_OPTIONS.get(option);
    if (canonical) scopes.push(canonical);
  }

  if (scopes.length === 0) return null;
  const optionDomains = optionTokens
    .filter((option) => option.startsWith('domain='))
    .flatMap((option) => option.slice(7).split('|'))
    .filter((domain) => !domain.startsWith('~'));
  const domains = dedupeDomains([
    ...extractCosmeticScopeExceptionDomains(pattern),
    ...optionDomains,
  ]);
  if (domains.length === 0) return null;

  return {
    type: 'cosmetic-scope-exception',
    domains,
    scopes,
    pattern,
  };
}

/**
 * Parse a single filter line. Returns a rule object or null if not a
 * cosmetic/scriptlet rule (or if the line is a comment/blank/network rule).
 *
 * Exported for the cross-engine parity suite: this parser and the build-time
 * one in scripts/build-rules.mjs must classify identically, and the only way
 * to keep that true is to assert it.
 */
export function parseLine(line) {
  line = line.trim();
  if (!line || line.startsWith('!') || line.startsWith('[') ||
    line.startsWith('%') || line.startsWith('@@#')) return null;

  const scopeException = parseCosmeticScopeException(line);
  if (scopeException) return scopeException;

  // Only consider cosmetic/scriptlet separators — bare '#' can appear in
  // network URL patterns (fragment identifiers) and must not misclassify.
  const hasCosmeticSep = line.includes('##') || line.includes('#@#') ||
    line.includes('#?#') || line.includes('#+js(') || line.includes('##+js(');
  if (!hasCosmeticSep) return null; // Network rule — skip

  // Scriptlet exception: example.com#@#+js(name)
  // Must be tested BEFORE the scriptlet branch: `#@#+js(` contains the
  // substring `#+js(`, so a plain `includes` check claims it first and the
  // line becomes a cosmetic exception whose selector is `+js(name)` — which
  // matches no hide rule, so the scriptlet keeps running on a site the list
  // explicitly excepted.
  const scriptletExceptionMatch = line.match(/^([^#]*)#@#\+js\((.+)\)$/);
  if (scriptletExceptionMatch) {
    const [, domains, scriptletStr] = scriptletExceptionMatch;
    const [name] = parseScriptletArgs(scriptletStr);
    return {
      type: 'scriptlet-exception',
      ...splitDomainList(domains),
      name: (name || '').trim(),
    };
  }

  // Scriptlet: example.com##+js(name, args)
  if (line.includes('##+js(') || line.includes('#+js(')) {
    const match = line.match(/^([^#]*)#(?:#\+js\(|\+js\()(.+)\)$/);
    if (match) {
      const [, domains, scriptletStr] = match;
      const args = parseScriptletArgs(scriptletStr);
      const [name, ...rest] = args;
      return {
        type: 'scriptlet',
        ...splitDomainList(domains),
        name: name.trim(),
        args: rest,
      };
    }
  }

  // Cosmetic exception: example.com#@#.selector
  if (line.includes('#@#')) {
    const idx = line.indexOf('#@#');
    const domains = line.slice(0, idx);
    const selector = line.slice(idx + 3);
    return {
      type: 'cosmetic',
      ...splitDomainList(domains),
      selector,
      exception: true,
    };
  }

  // ABP extended CSS (#?#) — treat as cosmetic
  if (line.includes('#?#')) {
    const idx = line.indexOf('#?#');
    const domains = line.slice(0, idx);
    const selector = line.slice(idx + 3);
    return {
      type: 'cosmetic',
      ...splitDomainList(domains),
      selector,
      exception: false,
    };
  }

  // Cosmetic hide: ##.selector or example.com##.selector
  if (line.includes('##')) {
    const idx = line.indexOf('##');
    const domains = line.slice(0, idx);
    const selector = line.slice(idx + 2);
    return {
      type: 'cosmetic',
      ...splitDomainList(domains),
      selector,
      exception: false,
    };
  }

  return null; // Network rule or unsupported — skip
}

/**
 * Parse a full filter list text, extracting only cosmetic + scriptlet rules.
 * Returns { cosmeticRules, scriptletRules }.
 */
export function parseFilterList(text) {
  const cosmeticRules = [];
  const scriptletRules = [];
  const scriptletExceptions = [];
  const genericCosmeticExceptionDomains = [];

  for (const line of text.split('\n')) {
    const parsed = parseLine(line);
    if (!parsed) continue;
    if (parsed.type === 'cosmetic') cosmeticRules.push(parsed);
    else if (parsed.type === 'scriptlet') scriptletRules.push(parsed);
    else if (parsed.type === 'scriptlet-exception') scriptletExceptions.push(parsed);
    else if (
      parsed.type === 'cosmetic-scope-exception' &&
      (parsed.scopes.includes('generichide') || parsed.scopes.includes('elemhide'))
    ) {
      genericCosmeticExceptionDomains.push(...parsed.domains);
    }
  }

  return {
    cosmeticRules,
    scriptletRules,
    scriptletExceptions,
    genericCosmeticExceptionDomains: dedupeDomains(genericCosmeticExceptionDomains),
  };
}

// A hung or hostile CDN must not stall the service worker or OOM its small
// heap: bound every list fetch in time and bytes (§5.10 / prior 2.6).
const LIST_FETCH_TIMEOUT_MS = 30_000;

/**
 * Aggregate byte ceiling for one `fetchAndExpand` call — the list itself plus
 * every `!#include` it pulls in, at every depth, combined.
 *
 * §5.9 — this used to be a *per-request* 25 MB cap while `!#include` sub-fetches
 * ran in parallel to depth 5, so a hostile list could hold N x 25 MB in the
 * service worker at once and still pass every individual check. It also sat
 * above `MAX_FILTER_SOURCE_BYTES` in wasm-core/src/lib.rs (16 MB), so a list
 * between the two caps downloaded fine and was then rejected wholesale at
 * ingestion with a single console line — the worst of both. One shared budget,
 * aligned to the Rust ingestion cap, fixes both: text that survives this
 * function is text the core will actually accept.
 *
 * The budget bounds *fetched* bytes, which bounds the joined result too: the
 * expansion only ever drops lines (preprocessor branches, include directives)
 * and substitutes already-budgeted text for them, so the return value can
 * never be larger than the bytes paid for. Keep in sync with
 * `MAX_FILTER_SOURCE_BYTES`.
 */
export const LIST_FETCH_MAX_BYTES = 16 * 1024 * 1024;

/** A mutable byte budget shared by one expansion tree. */
function createFetchBudget(limit = LIST_FETCH_MAX_BYTES) {
  return { limit, used: 0 };
}

function spendBudget(budget, bytes, url) {
  budget.used += bytes;
  if (budget.used > budget.limit) {
    throw new Error(`Filter list exceeds the ${budget.limit} byte budget at ${url}`);
  }
}

async function fetchTextBounded(url, budget) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIST_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {cache: 'no-store', signal: controller.signal});
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    if (url.startsWith('https:') && res.url && !res.url.startsWith('https:')) {
      throw new Error(`Insecure redirect for ${url} -> ${res.url}`);
    }
    if (!res.body?.getReader) {
      // Environments without streaming (tests): cap after the fact.
      const text = await res.text();
      spendBudget(budget, text.length, url);
      return text;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      received += value.byteLength;
      // Charge the shared budget as bytes arrive, not at the end: concurrent
      // sub-fetches must contend for the same ceiling while they are still
      // streaming, or the cap is only enforced after the memory is committed.
      try {
        spendBudget(budget, value.byteLength, url);
      } catch (err) {
        controller.abort();
        throw err;
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`Timeout after ${LIST_FETCH_TIMEOUT_MS}ms fetching ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve an `!#include` target against the list that declared it.
 *
 * Returns null when the include must not be fetched. §5.9: the old test was
 * `includePath.startsWith('http')`, which accepted a plaintext `http://`
 * sub-file inside an HTTPS list. That walks straight past the redirect guard
 * in `fetchTextBounded` — no redirect is involved — and hands an on-path
 * attacker edit rights over part of a corpus the user believes is fetched
 * securely. An include may never be less secure than the list that names it.
 */
function resolveIncludeUrl(includePath, parentUrl, baseUrl) {
  const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(includePath);
  const includeUrl = isAbsolute ? includePath : baseUrl + includePath;
  if (parentUrl.toLowerCase().startsWith('https:') &&
      !includeUrl.toLowerCase().startsWith('https:')) {
    return null;
  }
  return includeUrl;
}

const INCLUDE_RE = /^!#include\s+(.+)$/;
/** How many leading lines of a list are treated as its header. */
const EXPIRES_HEADER_LINES = 50;
const EXPIRES_RE = /^!\s*Expires:\s*(\d+)\s*(hours?|days?|minutes?)/i;

/**
 * Plan §7.9(c) — keep the top-level list's `! Expires:` header where
 * `parseExpiresHeader` looks for it. The service worker scans the first
 * EXPIRES_HEADER_LINES of the text `fetchAndExpand` returns, i.e. AFTER
 * expansion, so an `!#include` above the header pushed it out of that window
 * (null → the 24 h default). Moving the header ahead of the first include
 * that precedes it keeps it inside the window: every line before that include
 * is a plain line and expands to exactly itself. A header that no include
 * precedes is left where it is, so a list without includes expands
 * byte-for-byte as before. Comment lines carry no rule, and both engines skip
 * them wherever they sit, so the reorder changes nothing that is parsed.
 */
function hoistExpiresHeader(lines) {
  const limit = Math.min(lines.length, EXPIRES_HEADER_LINES);
  let firstInclude = -1;
  for (let i = 0; i < limit; i++) {
    const trimmed = lines[i].trim();
    if (EXPIRES_RE.test(trimmed)) {
      if (firstInclude !== -1) lines.splice(firstInclude, 0, ...lines.splice(i, 1));
      return;
    }
    if (firstInclude === -1 && INCLUDE_RE.test(trimmed)) firstInclude = i;
  }
}

/**
 * Fetch a filter list URL and expand any !#include directives.
 * Uses the browser fetch() API (available in service workers).
 *
 * §4.3 (2026-09): every include failure below THROWS. This used to return ''
 * for the include and let the rest of the list through, so a 404/429 on one
 * sub-file (raw.githubusercontent.com rate-limits) stored the surviving
 * fraction over a good list and reported the list as updated — the runtime
 * half of the fail-open the build closed in 2026-08 §5.10. The per-list
 * `try/catch` in the service worker's `fetchAndStoreRemoteFilterSources`
 * turns the throw into "keep the previous source, don't report this list".
 *
 * Plan §7.9(c): the `! Expires:` header the caller reads off the result is
 * the top-level list's own. An included file's `! Expires:` lines are dropped
 * (they are comments; nothing else reads them), so one landing inside the
 * scanned window can neither override the list's header nor stand in for a
 * missing one, and the top-level header is hoisted above any include that
 * precedes it — see `hoistExpiresHeader`.
 */
export async function fetchAndExpand(url, depth = 0, budget = createFetchBudget()) {
  if (depth > 5) {
    throw new Error(`Include depth exceeded (more than 5 levels) at ${url} — refusing to silently truncate the list`);
  }
  const text = await fetchTextBounded(url, budget);

  const baseUrl = url.slice(0, url.lastIndexOf('/') + 1);
  const lines = [];
  const stack = [true];

  for (const line of text.split('\n')) {
    const trimmed = line.trim();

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
      if (stack.length === 0) stack.push(true);
      continue;
    }

    if (!stack[stack.length - 1]) continue;
    if (depth > 0 && EXPIRES_RE.test(trimmed)) continue; // §7.9(c): not this list's header
    lines.push(line);
  }

  if (depth === 0) hoistExpiresHeader(lines);

  const expandedLines = await Promise.all(lines.map(async (line) => {
    const m = line.trim().match(INCLUDE_RE);
    if (m) {
      const includePath = m[1].trim();
      const includeUrl = resolveIncludeUrl(includePath, url, baseUrl);
      if (includeUrl === null) {
        throw new Error(`Refusing insecure include ${includePath} in ${url}`);
      }
      try {
        return await fetchAndExpand(includeUrl, depth + 1, budget);
      } catch (e) {
        throw new Error(`!#include ${includeUrl} failed: ${e.message}`);
      }
    }
    return line;
  }));

  return expandedLines.join('\n');
}

/**
 * Read a list's `! Expires: N hours|days|minutes` header.
 *
 * Returns the interval in minutes, or `null` when the first 50 lines carry no
 * parseable header. Consumed by the per-list refresh cadence (Track A2a):
 * quick-fixes.txt declares `8 hours`, EasyList `4 days`.
 */
export function parseExpiresHeader(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const lines = text.split('\n', EXPIRES_HEADER_LINES);
  for (const line of lines) {
    const m = line.trim().match(EXPIRES_RE);
    if (!m) continue;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit.startsWith('hour')) return n * 60;
    if (unit.startsWith('day')) return n * 24 * 60;
    return n;
  }
  return null;
}
