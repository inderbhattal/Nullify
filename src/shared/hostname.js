/**
 * Hostname normalization helpers used by the allowlist and site-scoped lookups.
 */
import { ancestorDomains, isPublicSuffix } from './psl.js';

/**
 * `value` without the dots at its two ends.
 *
 * A loop, and not `value.replace(/^\.+|\.+$/g, '')`. On a run of dots that is
 * not at an end, that expression tries `\.+$` from every dot of the run and
 * fails each time: quadratic in the run, 3.5 s for 80,000 dots. The string is
 * a page's to choose (the host of an image's URL, a hostname a frame claims).
 */
function trimDots(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 46) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 46) end -= 1;
  return value.slice(start, end);
}

/**
 * Convert a user-entered hostname or URL-ish string into a canonical hostname.
 * We intentionally collapse `www.example.com` to `example.com` so allowlisting
 * the common host also covers the apex site.
 *
 * @param {string} input
 * @param {{ stripWww?: boolean }} [options]
 * @returns {string}
 */
export function normalizeHostname(input, { stripWww = true } = {}) {
  if (typeof input !== 'string') return '';

  let value = input.trim().toLowerCase();
  if (!value) return '';

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    ? value
    : `${value.startsWith('//') ? 'http:' : 'http://'}${value}`;

  try {
    const url = new URL(withScheme);
    value = url.hostname.toLowerCase();
  } catch {
    const cutoff = value.search(/[/?#]/);
    if (cutoff !== -1) value = value.slice(0, cutoff);
    value = value.replace(/^[^@]*@/, '');

    const colonCount = (value.match(/:/g) || []).length;
    if (colonCount === 1) {
      value = value.replace(/:\d+$/, '');
    }
  }

  value = trimDots(value);

  if (stripWww && value.startsWith('www.') && value.includes('.', 4)) {
    const stripped = value.slice(4);
    // Don't collapse www.<public-suffix> — e.g. `www.co.uk` must not become
    // the bare suffix `co.uk`, which would allowlist every site on that TLD.
    if (!isPublicSuffix(stripped)) {
      value = stripped;
    }
  }

  return value;
}

/**
 * Server-side validation for a single (already-normalized) allowlist entry
 * (REVIEW-2026-07 §4.8). `normalizeHostname` is a canonicalizer, not a
 * validator: it happily returns `com`, `co.uk`, or `foo bar`. A bare public
 * suffix that reaches the DNR builder becomes `||co.uk^` + allowAllRequests —
 * a TLD-wide blocking bypass that the matchers (which stop at public
 * suffixes) never report, so the UI keeps saying "Protected".
 *
 * Rules, per the review's prescription:
 *  - charset `/^[a-z0-9.-]+$/`, length ≤ 253, non-empty labels;
 *  - at least one dot (dotted-quad IPv4 literals therefore pass; IPv6
 *    literals contain ':' and fail the charset check — DNR `||<domain>^`
 *    anchors don't support them meaningfully anyway);
 *  - never a public suffix (`com`, `co.uk`, `netlify.app`, …).
 *
 * Callers should pass the output of `normalizeHostname`; raw user input is
 * accepted but not canonicalized here.
 *
 * @param {unknown} domain
 * @returns {boolean}
 */
export function isValidAllowlistDomain(domain) {
  if (typeof domain !== 'string' || !domain) return false;
  if (domain.length > 253) return false;
  if (!/^[a-z0-9.-]+$/.test(domain)) return false;
  // No empty labels ("a..b", ".a", "a.") and no oversized labels.
  const labels = domain.split('.');
  if (labels.some((label) => label.length === 0 || label.length > 63)) return false;
  if (!domain.includes('.')) return false;
  if (isPublicSuffix(domain)) return false;
  return true;
}

/**
 * Normalize and dedupe an allowlist array while preserving insertion order.
 *
 * @param {unknown} domains
 * @returns {string[]}
 */
export function normalizeAllowlist(domains) {
  const seen = new Set();
  const normalized = [];

  for (const domain of Array.isArray(domains) ? domains : []) {
    const value = normalizeHostname(domain);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
  }

  return normalized;
}

/**
 * The entity keys a rule lookup should consult for `hostname`, most specific
 * first: the hostname and each of its non-public ancestors with the public
 * suffix replaced by `*`.
 *
 *   www.google.co.uk  ->  ['www.google.*', 'google.*']
 *
 * This is uBO's "entity" scope (`google.*##+js(…)`): one rule for a site that
 * lives under many TLDs. Lists key such rules on the literal `name.*`, and the
 * lookups walked literal hostname ancestors only, so none of them could ever
 * match (REVIEW-2026-12 S1: 1,522 scriptlet rules and ~2,000 cosmetic
 * selectors).
 *
 * Empty for anything without a registrable name under a suffix: a bare public
 * suffix, a single-label host (`localhost`), an IP literal.
 *
 * @param {string} hostname
 * @returns {string[]}
 */
export function entityKeys(hostname) {
  const host = trimDots(String(hostname || '').trim().toLowerCase());
  if (!host || host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return [];
  const chain = [...ancestorDomains(host)];
  // A TLD the list does not name is still a public suffix (the list's implicit
  // `*` rule); the walk above yields it as a last, dot-less entry.
  if (chain.length !== 0 && !chain[chain.length - 1].includes('.')) chain.pop();
  if (chain.length === 0) return [];
  const registrable = chain[chain.length - 1];
  const dotIdx = registrable.indexOf('.');
  const suffixLength = registrable.length - dotIdx - 1;
  return chain.map((domain) => `${domain.slice(0, domain.length - suffixLength)}*`);
}

/**
 * Does a rule scoped to `domain` apply on `hostname`? `domain` is a literal
 * hostname (exact, or any subdomain of it) or an entity (`name.*`).
 *
 * @param {string} domain
 * @param {string} hostname
 * @returns {boolean}
 */
export function scopeCoversHostname(domain, hostname) {
  if (typeof domain !== 'string' || typeof hostname !== 'string' || !domain) return false;
  if (domain.endsWith('.*')) return entityKeys(hostname).includes(domain);
  return hostname === domain || hostname.endsWith(`.${domain}`);
}
