import {
  argAt, memoizePerInstance, proxyApply, toMatcher, toRegex, wrapInstanceGetter,
} from './shared-utils.js';

/**
 * trusted-replace-fetch-response.js
 *
 * Intercepts fetch() calls matching a URL pattern and replaces the response
 * body with a transformed version. Defeats anti-adblock checks that fetch
 * a script and inspect its content.
 *
 * Usage:
 *   example.com##+js(trusted-replace-fetch-response, adPlacements, no_ads, player?)
 *
 * Args (uBO order):
 *   1. pattern      - Text or /regex/ to find in the response body
 *   2. replacement  - Replacement text (empty string = remove)
 *   3. propsToMatch - URL pattern (string or /regex/); empty = match all
 */
/** The URL of a `fetch()` first argument: a string, a `Request`, or a `URL`. */
function requestUrl(input) {
  if (typeof input === 'string') return input;
  if (input == null) return '';
  if (typeof input.url === 'string') return input.url;
  // `fetch(new URL(…))` — the object has no `.url`; its string form is the href.
  try { return String(input); } catch { return ''; }
}

export function trustedReplaceFetchResponse(pattern, replacement = '', propsToMatch = '') {
  if (!pattern) return;

  // An empty propsToMatch means every fetch is a candidate (uBO parity).
  const matchUrl = propsToMatch ? toMatcher(propsToMatch) : () => true;

  const replace = async (context) => {
    // Exactly one request, whatever happens to it. `context.reflect()` *is*
    // the fetch: calling it again in a catch block — which this did — sent a
    // failed request a second time, POST bodies included. uBO hands back the
    // original promise instead, so the page sees the one real outcome.
    const pending = context.reflect();
    let response;
    try {
      response = await pending;
    } catch {
      return pending;
    }

    try {
      if (!response.ok) return response;

      // §5.38: there used to be a content-type allowlist here. uBO has no such
      // gate, and YouTube's `/youtubei/v1/player` response is served without a
      // usable `content-type` in some paths — every shipped
      // `trusted-replace-fetch-response` rule against it was skipped. Bodies
      // that are not text simply fail to match the pattern.
      //
      // Avoid buffering huge payloads into memory (uBO has no such guard, but
      // a declared multi-megabyte body is never a filter-list target).
      const length = parseInt(response.headers.get('content-length') || '0', 10);
      if (length > 5 * 1024 * 1024) return response;

      // Read a clone: an unchanged body must be handed back with its stream
      // still unread, exactly as uBO does.
      const text = await response.clone().text();
      const findRe = toRegex(pattern);
      const modified = text.replace(findRe, replacement);
      if (modified === text) return response;

      // When returning a NEW response from text, we MUST strip encoding/length headers
      // because the new payload is raw text, not the original (likely compressed) byte-stream.
      const headers = new Headers(response.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');

      return new Response(modified, {
        status: response.status,
        statusText: response.statusText,
        headers
      });
    } catch {
      // Reading or rebuilding the body failed. Only a clone was read, so the
      // response the network produced is still intact — return that.
      return response;
    }
  };

  proxyApply(window, 'fetch', (context) => {
    if (!matchUrl(requestUrl(argAt(context.callArgs, 0)))) return context.reflect();
    return replace(context);
  });
}

export function trustedReplaceXhrResponse(pattern, replacement = '', propsToMatch = '') {
  if (!pattern) return;

  // An empty propsToMatch means every request is a candidate (uBO parity).
  const matchUrl = propsToMatch ? toMatcher(propsToMatch) : () => true;
  const findRe = toRegex(pattern);
  const XHR = window.XMLHttpRequest;
  if (typeof XHR !== 'function') return;
  const intercepted = new WeakMap();

  // §4.22: interception lives entirely on the prototype now. The previous
  // `construct` trap assigned own `response`/`responseText` accessors to every
  // instance, and `Object.getOwnPropertyNames(new XMLHttpRequest())` is `[]`
  // on a real browser — a one-line detector. It also dropped `newTarget`, so
  // `class PageXHR extends XMLHttpRequest {}` produced instances that were not
  // `instanceof PageXHR`.
  proxyApply(XHR.prototype, 'open', (context) => {
    const { thisArg, callArgs } = context;
    if (matchUrl(String(argAt(callArgs, 1) ?? ''))) intercepted.set(thisArg, true);
    else intercepted.delete(thisArg);
    return context.reflect();
  });

  // Memoized per XHR — see memoizePerInstance(). Every read used to re-run the
  // replacement over the whole body.
  const replaceBody = memoizePerInstance((value) => {
    if (typeof value !== 'string') return value;
    return value.replace(findRe, replacement);
  });
  // The target check stays outside the memo: an XHR object can be re-opened
  // against another URL, and a cached verdict must not outlive the request it
  // was made for.
  const transform = (value, xhr) => (intercepted.get(xhr) === true ? replaceBody(value, xhr) : value);
  wrapInstanceGetter(XHR.prototype, 'responseText', transform);
  wrapInstanceGetter(XHR.prototype, 'response', transform);
}
