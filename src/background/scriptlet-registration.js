/**
 * Scriptlet registration — everything `docStartScriptlets` registers with
 * Chrome.
 *
 * With the flag on, scriptlets no longer enter a page through five
 * `chrome.scripting.executeScript` round trips. Two kinds of registration
 * replace them.
 *
 * THE PAIR, through `chrome.scripting`, always together:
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
 * THE TABLES, through `chrome.userScripts`, when the user has allowed user
 * scripts: one registration per table the compiler produced
 * (./scriptlet-tables.js), in the user-script world, each matching the hosts
 * it has rules for and made
 * of three sources — the table's data, `scriptlet-table.js`, and a cleanup.
 * They hand the boot a frame's specs at `document_start`, ahead of the
 * worker's reply. They are an accelerator: without them, or with the API
 * unavailable, the pair alone does what it did.
 *
 * Shaped like youtube-shield-sync.js: a factory over an injected `chrome`, one
 * in-flight chain, and syncs that are safe to run on every worker start.
 *
 *   flag state   what a sync does
 *   'unset'      nothing — not one Chrome call. The user never stored the
 *                flag, so there is nothing of ours to find.
 *   'off'        the flag was stored and is now false: remove the pair and
 *                every table a flag-on life left behind.
 *   'on'         the pair: one query; then nothing (unchanged), one update
 *                (only the allowlist moved), or a full replace of both.
 *                the tables: one small read; then nothing, one update of the
 *                exclusions, or — when told the rules changed, or when nothing
 *                is registered yet — a compile and a replace of exactly the
 *                tables whose content changed.
 *
 * Knowing what is registered without reading it back. `getScripts()` returns
 * each script with its code, and the tables are megabytes. So one more user
 * script is registered beside them, matching a host that cannot exist, whose
 * whole code is a comment: the ids of the tables and a hash of their
 * exclusions. It lives in the same store as what it describes, so Chrome
 * clearing user scripts on an update clears it too, and a worker start reads
 * that one script and nothing else.
 *
 * Unlike the shield, nothing is injected into tabs that are already open: a
 * document that loaded before the registrations existed already got its
 * scriptlets through the fallback.
 *
 * `matchOriginAsFallback` is not set, here or on the tables, and is not part
 * of this release. Everything the channel promises rests on our scripts
 * meeting before any page script has run. In an about:blank or srcdoc frame
 * that does not hold: the page that created the frame has a script on the
 * stack at that moment, and can reach a listener that is still waiting for its
 * partner. Covering those frames needs a design that has been run in a browser
 * first.
 */

import { TABLE_CLEANUP_SOURCE } from '../shared/scriptlet-channel.js';
import { TABLE_ID_PREFIX, contentHash } from './scriptlet-tables.js';

export const SCRIPTLET_BOOT_SCRIPT_ID = 'nullify-scriptlet-boot';
export const SCRIPTLET_RELAY_SCRIPT_ID = 'nullify-scriptlet-relay';
export const SCRIPTLET_TABLE_STAMP_ID = 'nullify-scriptlet-table-stamp';

const SCRIPT_IDS = [SCRIPTLET_BOOT_SCRIPT_ID, SCRIPTLET_RELAY_SCRIPT_ID];
const BOOT_FILE = 'scriptlets-main.js';
const RELAY_FILE = 'scriptlet-relay.js';
const TABLE_FILE = 'scriptlet-table.js';

// The world the tables run in: the user-script world, not the page's. A table
// holds rules for many hosts, the user's own rules for other sites among them,
// and in the page's world a page that had prepared the realm (a same-origin
// parent can, before our scripts run) could read all of it. The runtime speaks
// to the boot only through events on the document, so it needs nothing from
// the page's world; what crosses is the delivery for this frame's hostname.
// Chrome documents this world as exempt from the page's CSP.
const TABLE_WORLD = 'USER_SCRIPT';

// Every http(s) document. Other schemes keep the fallback path.
const MATCHES = ['*://*/*'];
// `.invalid` is reserved (RFC 2606): no document will ever match it.
const STAMP_MATCHES = ['*://stamp.invalid/*'];
const USER_TABLE_ID_PREFIX = `${TABLE_ID_PREFIX}user-`;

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

/**
 * @param {object} deps
 * @param {typeof chrome} deps.chrome
 * @param {(file: string) => string} deps.runtimeAssetPath
 * @param {() => Iterable<string>} deps.getAllowlist
 * @param {() => 'on'|'off'|'unset'} deps.getFlagState
 * @param {(err: Error) => void} [deps.reportError]
 * @param {string[]} [deps.shieldMatches] match patterns no table may run on:
 *   the YouTube shield's hosts, which keep the late path in this release
 * @param {(options: {userOnly: boolean}) => Promise<Array<{id: string, matches: string[], code: string}>>} [deps.loadTables]
 *   compile the tables from the rules as they are now; without it there are no tables
 */
export function createScriptletRegistration({
  chrome,
  runtimeAssetPath,
  getAllowlist,
  getFlagState,
  reportError = () => {},
  shieldMatches = [],
  loadTables = null,
}) {
  let chain = Promise.resolve();
  // What this worker life knows about the tables, for the options page.
  // `available`: null until asked, then whether `chrome.userScripts` answered.
  const tableStatus = { available: null, tables: 0 };
  let tablesUnavailable = false;
  let tablesRemoved = false;

  // ---- the pair -------------------------------------------------------------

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

  // ---- the tables -----------------------------------------------------------

  /** Where no table may run: the allowlist, and the shield's hosts. */
  function tableExcludeMatches() {
    return [...new Set([...allowlistExcludeMatches(getAllowlist()), ...shieldMatches])].sort();
  }

  function tableRegistration(shard, excludeMatches) {
    return {
      id: shard.id,
      matches: shard.matches,
      excludeMatches,
      js: [{ code: shard.code }, { file: runtimeAssetPath(TABLE_FILE) }, { code: TABLE_CLEANUP_SOURCE }],
      runAt: 'document_start',
      world: TABLE_WORLD,
      allFrames: true,
    };
  }

  /** The record of what is registered: `{ ids, x }`, or null when there is none. */
  async function readStamp(api) {
    const found = await api.getScripts({ ids: [SCRIPTLET_TABLE_STAMP_ID] });
    const code = found?.[0]?.js?.[0]?.code;
    if (typeof code !== 'string') return null;
    try {
      const record = JSON.parse(code.slice(2, -2));
      if (Array.isArray(record?.ids) && typeof record.x === 'string') return record;
    } catch { /* not ours, or cut short: treated as no record */ }
    return null;
  }

  async function writeStamp(api, record, { exists }) {
    const js = [{ code: `/*${JSON.stringify(record)}*/` }];
    if (exists) {
      await api.update([{ id: SCRIPTLET_TABLE_STAMP_ID, js }]);
    } else {
      await api.register([{ id: SCRIPTLET_TABLE_STAMP_ID, matches: [...STAMP_MATCHES], js, runAt: 'document_idle' }]);
    }
    tableStatus.tables = record.ids.length;
  }

  /**
   * @param {{rebuild: boolean, userOnly: boolean}} options `rebuild`: the rules
   *   changed, compile them again. `userOnly`: only the user's own did.
   */
  async function runTableSync({ rebuild, userOnly }) {
    const state = getFlagState();
    if (state !== 'on' && state !== 'off') return;
    if (tablesUnavailable) return; // asked once per worker life

    const api = chrome.userScripts;
    if (!api || loadTables === null) {
      // No permission in this Chrome, or the user has not allowed user
      // scripts: the pair carries on alone. Asked again at the next start.
      tablesUnavailable = true;
      tableStatus.available = false;
      return;
    }

    if (state === 'off') {
      if (tablesRemoved) return;
      try {
        // Every user script this extension has is one of these.
        await api.unregister();
        tablesRemoved = true;
        tableStatus.available = true;
        tableStatus.tables = 0;
      } catch {
        tablesUnavailable = true;
        tableStatus.available = false;
      }
      return;
    }

    let stamp;
    try {
      stamp = await readStamp(api);
    } catch {
      // Present but refusing: the "Allow User Scripts" toggle (or, before
      // Chrome 138, Developer mode) is off.
      tablesUnavailable = true;
      tableStatus.available = false;
      return;
    }
    tableStatus.available = true;
    if (stamp !== null) tableStatus.tables = stamp.ids.length;

    const excludeMatches = tableExcludeMatches();
    const x = contentHash(excludeMatches.join('\n'));

    if (!rebuild && stamp !== null) {
      if (stamp.x === x) return; // the steady state: one small read, no write
      if (stamp.ids.length > 0) {
        await api.update(stamp.ids.map((id) => ({ id, excludeMatches })));
      }
      await writeStamp(api, { ids: stamp.ids, x }, { exists: true });
      return;
    }

    const onlyUser = userOnly && stamp !== null;
    const shards = await loadTables({ userOnly: onlyUser });

    /** Start from nothing. Also the repair when the record and the registry disagree. */
    const replaceAll = async () => {
      const all = onlyUser ? await loadTables({ userOnly: false }) : shards;
      try {
        await api.unregister();
        if (all.length > 0) await api.register(all.map((shard) => tableRegistration(shard, excludeMatches)));
        await writeStamp(api, { ids: all.map((shard) => shard.id), x }, { exists: false });
      } catch (err) {
        // Leave a clean slate and a record of it, so the next worker start
        // does not compile everything again only to fail the same way. The
        // next change to the rules tries afresh.
        try {
          await api.unregister();
          await writeStamp(api, { ids: [], x }, { exists: false });
        } catch { /* reported below; the next start will find no record */ }
        tableStatus.tables = 0;
        throw err;
      }
    };

    if (stamp === null) {
      await replaceAll();
      return;
    }

    const kept = onlyUser ? stamp.ids.filter((id) => !id.startsWith(USER_TABLE_ID_PREFIX)) : [];
    const wanted = [...kept, ...shards.map((shard) => shard.id)];
    const registered = new Set(stamp.ids);
    const wantedSet = new Set(wanted);
    const remove = stamp.ids.filter((id) => !wantedSet.has(id));
    const add = shards.filter((shard) => !registered.has(shard.id));
    const excludesMoved = stamp.x !== x;
    if (remove.length === 0 && add.length === 0 && !excludesMoved) return;

    try {
      if (remove.length > 0) await api.unregister({ ids: remove });
      if (add.length > 0) await api.register(add.map((shard) => tableRegistration(shard, excludeMatches)));
      if (excludesMoved) {
        const stay = wanted.filter((id) => registered.has(id));
        if (stay.length > 0) await api.update(stay.map((id) => ({ id, excludeMatches })));
      }
      await writeStamp(api, { ids: wanted, x }, { exists: true });
    } catch {
      // An id the record named was not registered, or one it did not name
      // was: a worker was stopped between the two writes. Replace everything.
      await replaceAll();
    }
  }

  // ---- entry points ---------------------------------------------------------

  const enqueue = (work) => {
    chain = chain.then(work).catch((err) => { reportError(err); });
    return chain;
  };

  return {
    /**
     * Bring the pair in line with the flag and the allowlist. Calls are run
     * one after another, each reading the state as it is when its turn comes,
     * so the last one requested decides. Never rejects: a failure is reported
     * and the next sync starts from a fresh query.
     */
    sync: () => enqueue(runSync),
    /** The same for the tables: is anything registered, and are its exclusions current? */
    syncTables: () => enqueue(() => runTableSync({ rebuild: false, userOnly: false })),
    /** The rules changed: compile the tables again and replace the ones that differ. */
    rebuildTables: ({ userOnly = false } = {}) => enqueue(() => runTableSync({ rebuild: true, userOnly })),
    /** Resolves when everything requested so far has run. */
    settled: () => chain,
    /** @returns {{available: boolean|null, tables: number}} */
    tableStatus: () => ({ ...tableStatus }),
    // Test-only handle (do not consume from production code):
    _buildRegistrations: buildRegistrations,
  };
}
