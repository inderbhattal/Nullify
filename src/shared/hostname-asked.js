/**
 * hostname-asked.js — `normalizeHostname` and `normalizeAllowlist` for a page
 * that does not carry the public-suffix table.
 *
 * The popup shows and allowlists the site of the current tab; the options
 * page adds, lists and imports allowlist entries. All of that goes through
 * `normalizeHostname`, which drops a leading `www.` unless what follows is a
 * public suffix, and for that one question both pages imported the table:
 * 84 KB of source, 94 % of the popup's bundle.
 *
 * These are the same two functions with the table's answer asked of the
 * worker. They are built from the very pieces hostname.js is built from
 * (hostname-core.js) and run on the worker's own `isPublicSuffix`, so they
 * resolve to exactly what the originals return
 * (src/shared/hostname-asked.test.mjs). A name with no `www.` label asks
 * nothing and sends nothing. They reject when the worker does not answer: a
 * caller must not mistake "could not ask" for a name.
 */
import { hostnameOf, uniqueHostnames, withoutWww } from './hostname-core.js';
import { withSuffixAnswers } from './suffix-answers.js';

/**
 * `normalizeHostname(input)` (src/shared/hostname.js).
 *
 * @param {unknown} input
 * @param {(hosts: string[]) => Promise<Map<string, boolean>>} [ask] tests only
 * @returns {Promise<string>}
 */
export function normalizeHostnameAsked(input, ask) {
  return withSuffixAnswers((isPublicSuffix) => withoutWww(hostnameOf(input), isPublicSuffix), ask);
}

/**
 * `normalizeAllowlist(domains)` (src/shared/hostname.js), in one question
 * however long the list.
 *
 * @param {unknown} domains
 * @param {(hosts: string[]) => Promise<Map<string, boolean>>} [ask] tests only
 * @returns {Promise<string[]>}
 */
export function normalizeAllowlistAsked(domains, ask) {
  const list = Array.isArray(domains) ? domains : [];
  return withSuffixAnswers(
    (isPublicSuffix) => uniqueHostnames(list.map((domain) => withoutWww(hostnameOf(domain), isPublicSuffix))),
    ask,
  );
}
