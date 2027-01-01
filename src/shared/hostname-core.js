/**
 * hostname-core.js — the part of hostname handling that needs no table.
 *
 * `normalizeHostname` (hostname.js) asks the public-suffix table one question,
 * and only about a host that starts with `www.`. To answer it hostname.js
 * imports psl.js, 84 KB of source, and so does every bundle that imports
 * hostname.js.
 *
 * This module is everything else:
 *   - `hostnameOf`      what a typed or URL-ish string names. It is
 *                       `normalizeHostname(input, { stripWww: false })`.
 *   - `withoutWww`      the `www.` rule, with the table's answer passed in.
 *   - `restAfterWww`    the one host that rule asks the table about.
 *   - `uniqueHostnames` the allowlist's de-duplication.
 *   - `trimDots`        the dots at a name's ends, in linear time.
 * It imports nothing, so a bundle that needs a hostname and not the table's
 * answer imports this and stays small, and one that needs the answer and has
 * no table gets it where it can and passes it in. hostname.js is built out of
 * these functions and the table: there is one implementation either way
 * (src/shared/hostname-core.test.mjs).
 */

/**
 * Convert a user-entered hostname or URL-ish string into a hostname: trimmed,
 * lower-cased, without scheme, credentials, port, path or surrounding dots.
 * A leading `www.` is kept.
 *
 * @param {unknown} input
 * @returns {string} '' when `input` names no host
 */
export function hostnameOf(input) {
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

  return trimDots(value);
}

/**
 * `value` without the dots at its two ends.
 *
 * A loop, and not `value.replace(/^\.+|\.+$/g, '')`. On a run of dots that is
 * not at an end, that expression tries `\.+$` from every dot of the run and
 * fails each time: quadratic in the run, 3.5 s for 80,000 dots. The string is
 * a page's to choose (the host of an image's URL, a hostname a frame claims).
 *
 * @param {string} value
 * @returns {string}
 */
export function trimDots(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 46) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 46) end -= 1;
  return value.slice(start, end);
}

/**
 * What follows `host`'s leading `www.` label, or null when it has none that
 * could be dropped (`www.com` has no name left below the label).
 *
 * This is the only host `withoutWww` asks the table about, so it is also what
 * a caller without the table has to ask the worker.
 *
 * @param {string} host as `hostnameOf` returns it
 * @returns {string|null}
 */
export function restAfterWww(host) {
  return host.startsWith('www.') && host.includes('.', 4) ? host.slice(4) : null;
}

/**
 * `host` without its leading `www.` label, so that `www.example.com` and
 * `example.com` are one site. The label stays when what is left would be a
 * public suffix: `www.co.uk` must not become `co.uk`, which would allowlist
 * every site under it.
 *
 * @param {string} host as `hostnameOf` returns it
 * @param {(host: string) => boolean} isPublicSuffix the table's answer
 * @returns {string}
 */
export function withoutWww(host, isPublicSuffix) {
  const rest = restAfterWww(host);
  return rest !== null && !isPublicSuffix(rest) ? rest : host;
}

/**
 * `hostnames` without the empty ones and the repeats, first occurrence first.
 *
 * @param {string[]} hostnames
 * @returns {string[]}
 */
export function uniqueHostnames(hostnames) {
  const seen = new Set();
  const unique = [];
  for (const value of hostnames) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}
