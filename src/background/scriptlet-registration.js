/**
 * Scriptlet registration — the content scripts behind `docStartScriptlets`.
 *
 * With the flag on, scriptlets no longer enter a page through five
 * `chrome.scripting.executeScript` round trips. Two content scripts are
 * registered instead, and always as a pair:
 *
 *   - `scriptlets-main.js`  the scriptlet boot, MAIN world
 *   - `scriptlet-relay.js`  its relay, isolated world
 *
 * Both run at `document_start` in every http(s) frame the allowlist does not
 * cover; the relay passes the page's specs from the GET_INIT_DATA reply to the
 * boot (src/shared/scriptlet-channel.js). A frame the pair did not reach — a
 * registration still in flight, an update that cleared it — is covered by the
 * worker's fallback, so a registration that is late or missing costs speed,
 * never a scriptlet.
 *
 * Shaped like youtube-shield-sync.js: a factory over an injected `chrome`, one
 * in-flight chain, and a sync that is safe to run on every worker start.
 *
 *   flag state   what a sync does
 *   'unset'      nothing — not one Chrome call. The user never stored the
 *                flag, so there is nothing of ours to find.
 *   'off'        the flag was stored and is now false: remove the pair if a
 *                flag-on life left it behind.
 *   'on'         one query; then nothing (unchanged), one update (only the
 *                allowlist moved), or a full replace of both scripts.
 *
 * Unlike the shield, nothing is injected into tabs that are already open: a
 * document that loaded before the pair existed already got its scriptlets
 * through the fallback.
 *
 * `matchOriginAsFallback` is not set, here or on the tables, and is not part
 * of this release. Everything the channel promises rests on our scripts
 * meeting before any page script has run. In an about:blank or srcdoc frame
 * that does not hold: the page that created the frame has a script on the
 * stack at that moment, and can reach a listener that is still waiting for its
 * partner. Covering those frames needs a design that has been run in a browser
 * first.
 */

export const SCRIPTLET_BOOT_SCRIPT_ID = 'nullify-scriptlet-boot';
export const SCRIPTLET_RELAY_SCRIPT_ID = 'nullify-scriptlet-relay';

const SCRIPT_IDS = [SCRIPTLET_BOOT_SCRIPT_ID, SCRIPTLET_RELAY_SCRIPT_ID];
const BOOT_FILE = 'scriptlets-main.js';
const RELAY_FILE = 'scriptlet-relay.js';

// Every http(s) document. Other schemes keep the fallback path.
const MATCHES = ['*://*/*'];

// What `isValidAllowlistDomain` admits, restated: a match pattern Chrome cannot
// parse makes it reject the whole registration, so nothing unexpected may be
// interpolated into one.
const HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * The allowlist as `excludeMatches`: each entry and its subdomains, which is
 * the coverage `isHostnameAllowedCached` gives it (`*.host` matches the host
 * itself too). Sorted and deduplicated so equal allowlists compare equal.
 *
 * One case is wider than the allowlist: a subdomain that sits below a public
 * suffix inside the entry (`x.s3.amazonaws.com` under `amazonaws.com`) is not
 * allowlisted but is excluded here. Such a frame simply has no boot, and the
 * worker's fallback injects it.
 *
 * @param {Iterable<string>} allowlist validated, normalized hostnames
 * @returns {string[]}
 */
export function allowlistExcludeMatches(allowlist) {
  const patterns = new Set();
  for (const host of allowlist || []) {
    if (typeof host !== 'string' || !HOSTNAME.test(host)) continue;
    patterns.add(IPV4.test(host) ? `*://${host}/*` : `*://*.${host}/*`);
  }
  return [...patterns].sort();
}

function sameSet(a = [], b = []) {
  if (a.length !== b.length) return false;
  // Chrome keeps patterns in a set of its own; the order it hands them back
  // in is not ours to rely on.
  const seen = new Set(a);
  return b.every((item) => seen.has(item));
}

/** Everything but `excludeMatches`. */
function sameShape(existing, wanted) {
  return Boolean(existing) &&
    sameSet(existing.matches || [], wanted.matches) &&
    sameSet(existing.js || [], wanted.js) &&
    existing.runAt === wanted.runAt &&
    existing.world === wanted.world &&
    existing.allFrames === wanted.allFrames &&
    existing.persistAcrossSessions === wanted.persistAcrossSessions;
}

export function createScriptletRegistration({
  chrome,
  runtimeAssetPath,
  getAllowlist,
  getFlagState,
  reportError = () => {},
}) {
  let chain = Promise.resolve();

  function buildRegistrations() {
    const shared = {
      matches: [...MATCHES],
      excludeMatches: allowlistExcludeMatches(getAllowlist()),
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true,
    };
    return [
      { id: SCRIPTLET_BOOT_SCRIPT_ID, ...shared, js: [runtimeAssetPath(BOOT_FILE)], world: 'MAIN' },
      { id: SCRIPTLET_RELAY_SCRIPT_ID, ...shared, js: [runtimeAssetPath(RELAY_FILE)], world: 'ISOLATED' },
    ];
  }

  /**
   * @param {Map<string, object>|null} existing by id, or null when the query
   *   failed and nothing is known. Chrome rejects an unregister naming an id
   *   it does not have, so then each id is tried on its own.
   */
  async function removeExisting(existing) {
    if (existing === null) {
      for (const id of SCRIPT_IDS) {
        await chrome.scripting.unregisterContentScripts({ ids: [id] }).catch(() => {});
      }
      return;
    }
    if (existing.size === 0) return;
    await chrome.scripting.unregisterContentScripts({ ids: [...existing.keys()] });
  }

  async function runSync() {
    const state = getFlagState();
    if (state !== 'on' && state !== 'off') return;

    const found = await chrome.scripting
      .getRegisteredContentScripts({ ids: SCRIPT_IDS })
      .catch(() => null);
    const existing = Array.isArray(found)
      ? new Map(found.filter((script) => SCRIPT_IDS.includes(script?.id)).map((script) => [script.id, script]))
      : null;

    if (state === 'off') {
      await removeExisting(existing);
      return;
    }

    const wanted = buildRegistrations();
    const shapeKept = existing !== null &&
      wanted.every((registration) => sameShape(existing.get(registration.id), registration));

    if (shapeKept) {
      const excludesKept = wanted.every((registration) =>
        sameSet(existing.get(registration.id).excludeMatches || [], registration.excludeMatches));
      if (excludesKept) return;

      if (typeof chrome.scripting.updateContentScripts === 'function') {
        await chrome.scripting.updateContentScripts(
          wanted.map(({ id, excludeMatches }) => ({ id, excludeMatches }))
        );
        return;
      }
    }

    // Anything else is replaced whole, and both together: a frame must never
    // have one of the two without the other.
    await removeExisting(existing);
    await chrome.scripting.registerContentScripts(wanted);
  }

  /**
   * Bring the registration in line with the flag and the allowlist. Calls are
   * run one after another, each reading the state as it is when its turn
   * comes, so the last one requested decides. Never rejects: a failure is
   * reported and the next sync starts from a fresh query.
   */
  function sync() {
    chain = chain.then(runSync).catch((err) => { reportError(err); });
    return chain;
  }

  return {
    sync,
    // Test-only handle (do not consume from production code):
    _buildRegistrations: buildRegistrations,
  };
}
