/**
 * allowlist-names.js — how the options page names the sites of its allowlist,
 * without the public-suffix table in its bundle.
 *
 * A site is named by `normalizeHostname` (src/shared/hostname.js): the host,
 * without a leading `www.` unless what follows the label is a public suffix.
 * The page used that function in three places, and imported the table, 84 KB
 * of source, for its one question. Here are the three, with the answer asked
 * of the worker (src/shared/hostname-asked.js). Each gives what the original
 * gave (tests/options-allowlist-names.test.mjs), and a name with no `www.`
 * label asks nothing.
 *
 * What happens when the worker does not answer differs, and is the reason
 * these are three functions and not one:
 *   - `typedSite` and `readAllowlistImport` reject. Nothing has been sent
 *     yet, and the page reports the failure as it reports any other.
 *   - `shownAllowlist` does not. The list is one the worker has just sent; a
 *     successful change must not be reported as a failure because the list
 *     could not be tidied for display.
 *
 * DOM-free, like import-export.js, so the tests drive it directly.
 */
import { normalizeAllowlistAsked, normalizeHostnameAsked } from '../shared/hostname-asked.js';
import { hostnameOf, uniqueHostnames } from '../shared/hostname-core.js';
import { withSuffixAnswers } from '../shared/suffix-answers.js';
import { parseAllowlistImport } from './import-export.js';

/**
 * The site an entry typed into "Add" names, or '' when it names none.
 *
 * @param {string} input
 * @param {(hosts: string[]) => Promise<Map<string, boolean>>} [ask] tests only
 * @returns {Promise<string>}
 */
export function typedSite(input, ask) {
  return normalizeHostnameAsked(input, ask);
}

/**
 * `parseAllowlistImport(text)` (import-export.js) for a file chosen with the
 * Allowlist's Import button: one question to the worker for the whole file,
 * and none for a file that is refused or has no `www.` line.
 *
 * @param {string} text
 * @param {(hosts: string[]) => Promise<Map<string, boolean>>} [ask] tests only
 */
export function readAllowlistImport(text, ask) {
  return withSuffixAnswers((isPublicSuffix) => parseAllowlistImport(text, isPublicSuffix), ask);
}

/**
 * A list the worker sent, as the page shows it: `normalizeAllowlist(list)`.
 *
 * The worker's entries are its own, normalized and validated by it, so for
 * nearly every list this asks nothing. Without an answer the entries are
 * shown as the worker sent them, less repeats.
 *
 * @param {unknown} list
 * @param {(hosts: string[]) => Promise<Map<string, boolean>>} [ask] tests only
 * @returns {Promise<string[]>} never rejects
 */
export async function shownAllowlist(list, ask) {
  try {
    return await normalizeAllowlistAsked(list, ask);
  } catch {
    return uniqueHostnames((Array.isArray(list) ? list : []).map((entry) => hostnameOf(entry)));
  }
}
