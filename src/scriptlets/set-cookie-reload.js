import { isSafeCookieValue, writeCookie } from './set-cookie.js';

/** set-cookie-reload.js — Set cookie and reload the page if cookie wasn't already set. */
export function setCookiePath(name, value, path) {
  if (!name) return;
  // §5.23: uBO's `set-cookie-reload` is `set-cookie` with `reload, 1`, so it
  // carries the same trust boundary. Without this gate it would be a way for
  // an untrusted list to write the arbitrary values `set-cookie` now refuses.
  if (isSafeCookieValue(value ?? '') === false) return;

  // …and the same writer. This scriptlet used to build the cookie string
  // itself: the name went through the VALUE grammar, which allows `=`, so
  // `set-cookie-reload, sessionid=attacker, 1` stored a cookie named
  // `sessionid` holding `attacker=1`; and the path was interpolated as given,
  // so `/; domain=.example.co.uk; max-age=1` appended attributes. The value
  // gate above was therefore not a boundary at all. `writeCookie` encodes a
  // name outside the token grammar and refuses any path but `/` (or `none`).
  //
  // `dontOverwrite` keeps what this scriptlet has always done with a cookie
  // that is already there, whatever it holds: leave it, and do not reload.
  // `false` covers that, a refused path, and a write that did not read back
  // (cookies blocked, or the browser rejected it) — reloading for any of
  // those changes nothing and is where a loop would start.
  const expires = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toUTCString();
  const written = writeCookie({
    trusted: false,
    name: String(name),
    value: String(value ?? ''),
    expires,
    path: path === undefined || path === null ? '' : String(path),
    options: { dontOverwrite: true, reload: true },
  });
  if (!written) return;

  // The loop guard. A cookie that reads back here can still be gone on the
  // next load — a server that resets it on every response, a browser that
  // partitions it away — and readback alone would then reload forever (which
  // is what uBO, guarding on readback alone, does).
  //
  // Two bounds, and a reload needs both:
  //
  //  1. The document's own navigation type. A reload is only ever issued from
  //     a document that was not itself reached by one, so two can never
  //     follow each other. It needs no storage, so it still holds when the
  //     page wipes its storage on every load.
  //  2. A per-tab marker for this cookie. Without it a cookie that never
  //     survives costs a second load on EVERY navigation, and a site that
  //     redirects when the cookie is missing (/article -> /consent -> back,
  //     each hop a fresh "navigate" document) reloads without end.
  //
  // The marker has to outlive the reload, and nothing a MAIN-world script can
  // reach does that without the page being able to see it. So it stays in
  // sessionStorage, as before — but the key was
  // `__nullify_reload_guard__<name>=<value>`, which named the blocker and the
  // cookie to any script on the origin. It is now a hash: stable for the
  // cookie, and saying nothing about what wrote it or why.
  if (isReloadedDocument()) return;
  if (!armReloadMarker(String(name), String(value ?? ''))) return;
  try { window.location.reload(); } catch { /* navigation blocked */ }
}

/**
 * Was this document reached by a reload?
 *
 * Answers `true` when it cannot tell. The only caller uses this to decide
 * whether reloading is safe, and "unknown" must never be read as "go ahead".
 */
function isReloadedDocument() {
  try {
    const entry = performance.getEntriesByType('navigation')[0];
    if (entry && typeof entry.type === 'string') return entry.type === 'reload';
    // Deprecated, still shipped: 0 navigate, 1 reload, 2 back/forward.
    const legacy = performance.navigation;
    if (legacy && typeof legacy.type === 'number') return legacy.type === 1;
  } catch { /* Performance API unavailable */ }
  return true;
}

/**
 * Arm this tab's marker for one cookie.
 *
 * @returns {boolean} true only when the marker was absent and is now really
 *   there. False when it was already armed (this tab has had its reload),
 *   and false when it cannot be armed or does not read back — storage
 *   blocked, quota exhausted. An unarmed marker bounds nothing, so the caller
 *   must not reload on the strength of it.
 */
function armReloadMarker(name, value) {
  const key = reloadMarkerKey(name, value);
  try {
    if (sessionStorage.getItem(key) !== null) return false;
    sessionStorage.setItem(key, '1');
    return sessionStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

/**
 * The marker's key: two 32-bit FNV-1a hashes of `name=value` (different
 * offsets), in base 36 behind an underscore. Deterministic, so the next
 * document in the tab computes the same key; opaque, so a script listing
 * sessionStorage learns neither the cookie nor who set the entry.
 */
function reloadMarkerKey(name, value) {
  const text = `${name}=${value}`;
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x811c9dc5) + i;
  }
  return `_${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}
