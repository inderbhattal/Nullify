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
 * it has rules for and made of three sources — the table's data,
 * `scriptlet-table.js`, and a cleanup. They hand the boot a frame's specs at
 * `document_start`, ahead of the worker's reply. They are an accelerator:
 * without them, or with the API unavailable, the pair alone does what it did.
 * So whenever a table cannot be kept right — its rules cannot be compiled, its
 * exclusions cannot be applied — it is removed, never left as it was.
 *
 * Shaped like youtube-shield-sync.js: a factory over an injected `chrome`, one
 * in-flight chain, and syncs that are safe to run on every worker start.
 *
 * WHAT MAY BE REGISTERED is written down (`store`) before anything is
 * registered, and struck out only after it has been unregistered. That record
 * is how a worker whose flag is no longer on — switched off, its key removed —
 * knows there is something to clean up, and how the service worker knows that
 * a frame may hold a live boot: it must then keep handing scriptlets over and
 * must not inject them itself (see `docStartHandsOver` there).
 *
 *   flag state   what a sync does
 *   'unset'      with nothing on record: nothing — not one Chrome call. The
 *                user never enabled the flag, so there is nothing of ours to
 *                find. With something on record: as 'off'.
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
 * whole code is a comment: the ids of the tables, a hash of their exclusions,
 * and which rules they were built from. It lives in the same store as what it
 * describes, so Chrome clearing user scripts on an update clears it too, and
 * a worker start reads that one script and nothing else.
 *
 * "Which rules" is a token kept in `store`. A rebuild that could not be done
 * when the rules changed (user scripts were not allowed at that moment) moves
 * the token, so the next sync that can reach the tables sees that they were
 * built from other rules and compiles them again. A rule the user deleted
 * does not keep running from an old table.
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
import { TABLE_ID_PREFIX, contentHash, isMatchPatternHost } from './scriptlet-tables.js';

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
// interpolated into one. The shape is not enough: `192.168.1.300` and
// `foo.123` have it and are not hosts, so each must also survive the URL
// parser unchanged (`isMatchPatternHost`). A name that fails can never be a
// frame's hostname, so leaving it out excludes nothing less.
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
    if (typeof host !== 'string' || !HOSTNAME.test(host) || !isMatchPatternHost(host)) continue;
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

/** A record kept in memory: what a test, or a caller with nothing to persist, gets. */
function memoryStore() {
  let value = null;
  return { get: () => value, set: async (next) => { value = next; } };
}

const freshToken = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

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
 * @param {{get: () => ({pair?: true, tables?: true, src?: string}|null|undefined), set: (next: object|null) => Promise<void>, load?: () => Promise<object|null|undefined>}} [deps.store]
 *   the persisted record of what may be registered. `get()` is synchronous and
 *   answers `undefined` while the record is not known — not read yet, or
 *   unreadable — and `null` when nothing is on record. `load()` reads it on
 *   demand and answers the same way. `set()` resolves once the record is
 *   stored. "Not known" is never treated as "nothing": nothing is written
 *   over a record that has not been read.
 * @param {() => string} [deps.newToken] a value never returned before
 */
export function createScriptletRegistration({
  chrome,
  runtimeAssetPath,
  getAllowlist,
  getFlagState,
  reportError = () => {},
  shieldMatches = [],
  loadTables = null,
  store = memoryStore(),
  newToken = freshToken,
}) {
  let chain = Promise.resolve();
  // What this worker life knows about the tables, for the options page.
  // `available`: null until asked, then whether `chrome.userScripts` answered.
  const tableStatus = { available: null, tables: 0 };
  let tablesUnavailable = false;
  let tablesRemoved = false;
  // Is the pair registered, as far as this worker life has seen? null: not known.
  let pairKnown = null;

  // ---- the record -----------------------------------------------------------

  // A rebuild was asked for while the record was not known and could not be
  // read without a Chrome call a never-enabled user must not pay. Taken up by
  // the next table sync that knows the record.
  let owedWhileUnknown = false;

  /**
   * The record, read on demand when the cache does not hold it yet.
   * @returns {Promise<object|null|undefined>} undefined: it cannot be read
   */
  async function knownRecord() {
    const cached = store.get();
    if (cached !== undefined || typeof store.load !== 'function') return cached;
    try {
      return await store.load();
    } catch {
      return undefined;
    }
  }

  /** Change the record. `false` strikes a field out; an empty record is `null`. */
  async function record(changes) {
    const current = store.get();
    // Merging into "not known" would write a partial record over the stored
    // one, and lose whatever it said was registered.
    if (current === undefined) throw new Error('The record of what is registered is not known; it is not written over');
    const next = { ...(current || {}), ...changes };
    for (const key of Object.keys(next)) {
      if (next[key] === false || next[key] === undefined) delete next[key];
    }
    await store.set(Object.keys(next).length === 0 ? null : next);
  }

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
    // A flag that was stored means there are calls to make anyway, so a record
    // that is not known yet is read. A user who never stored it is not charged
    // a read: what the start-up read found, or nothing.
    const onRecord = state === 'unset' ? store.get() : await knownRecord();
    const wanted = state === 'on';
    // Nothing is registered on a guess about what already is.
    if (wanted && onRecord === undefined) return;
    // Something of ours may be registered although the flag is not on: it was
    // switched off, or its key is gone and only the record remembers.
    const leftovers = state === 'off' || Boolean(onRecord?.pair);
    if (!wanted && !leftovers) return;

    const found = await chrome.scripting
      .getRegisteredContentScripts({ ids: SCRIPT_IDS })
      .catch(() => null);
    const existing = Array.isArray(found)
      ? new Map(found.filter((script) => SCRIPT_IDS.includes(script?.id)).map((script) => [script.id, script]))
      : null;

    if (!wanted) {
      await removeExisting(existing);
      // Struck from the record only when Chrome said what was there: after a
      // failed query the removal above is a best effort, and the next start
      // looks again.
      if (existing !== null) {
        pairKnown = false;
        if (store.get()?.pair) await record({ pair: false });
      }
      return;
    }

    // On record before anything is registered. If this cannot be stored,
    // nothing is registered, and the fallback serves every frame.
    if (!store.get()?.pair) await record({ pair: true });

    const wantedScripts = buildRegistrations();
    const shapeKept = existing !== null &&
      wantedScripts.every((registration) => sameShape(existing.get(registration.id), registration));

    if (shapeKept) {
      pairKnown = true;
      const excludesKept = wantedScripts.every((registration) =>
        sameSet(existing.get(registration.id).excludeMatches || [], registration.excludeMatches));
      if (excludesKept) return;

      if (typeof chrome.scripting.updateContentScripts === 'function') {
        try {
          await chrome.scripting.updateContentScripts(
            wantedScripts.map(({ id, excludeMatches }) => ({ id, excludeMatches }))
          );
          return;
        } catch (err) {
          // Not left with the exclusions it had: replaced whole, below.
          reportError(err);
        }
      }
    }

    // Anything else is replaced whole, and both together: a frame must never
    // have one of the two without the other. If the register is rejected the
    // pair is simply absent, which is safe: no boot, so no table runs, and the
    // worker injects every frame itself.
    pairKnown = null;
    await removeExisting(existing);
    await chrome.scripting.registerContentScripts(wantedScripts);
    pairKnown = true;
  }

  /**
   * Is the pair registered right now? For a worker that could not read its
   * flags or its record, and so cannot tell from them whether a frame may hold
   * a boot. One query per worker life once it has an answer.
   * @returns {Promise<boolean|null>} null when Chrome would not say
   */
  async function pairRegistered() {
    if (pairKnown !== null) return pairKnown;
    try {
      const found = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS });
      pairKnown = Array.isArray(found) && found.some((script) => SCRIPT_IDS.includes(script?.id));
      return pairKnown;
    } catch {
      return null;
    }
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

  /** The record of what is registered: `{ ids, x, src?, dropped? }`, or null when there is none. */
  async function readStamp(api) {
    const found = await api.getScripts({ ids: [SCRIPTLET_TABLE_STAMP_ID] });
    const code = found?.[0]?.js?.[0]?.code;
    if (typeof code !== 'string') return null;
    try {
      const stamp = JSON.parse(code.slice(2, -2));
      if (Array.isArray(stamp?.ids) && typeof stamp.x === 'string') return stamp;
    } catch { /* not ours, or cut short: treated as no record */ }
    return null;
  }

  async function writeStamp(api, stamp, { exists }) {
    const js = [{ code: `/*${JSON.stringify(stamp)}*/` }];
    if (exists) {
      await api.update([{ id: SCRIPTLET_TABLE_STAMP_ID, js }]);
    } else {
      await api.register([{ id: SCRIPTLET_TABLE_STAMP_ID, matches: [...STAMP_MATCHES], js, runAt: 'document_idle' }]);
    }
    tableStatus.tables = stamp.ids.length;
  }

  /**
   * The rules changed and the registered tables could not be brought along.
   * Move the token they were built from, so the next sync that can reach them
   * sees they are behind.
   */
  async function noteSkippedRebuild(rebuild) {
    if (rebuild && store.get()?.tables) await record({ src: newToken() });
  }

  /**
   * @param {{rebuild: boolean, userOnly: boolean}} options `rebuild`: the rules
   *   changed, compile them again. `userOnly`: only the user's own did.
   */
  async function runTableSync({ rebuild: asked, userOnly }) {
    const state = getFlagState();
    const onRecord = state === 'unset' ? store.get() : await knownRecord();
    if (onRecord === undefined) {
      // Not known is not "nothing on record": nothing is decided and nothing
      // is written. That the rules changed is remembered for the sync that
      // does know.
      if (asked) owedWhileUnknown = true;
      return;
    }
    const rebuild = asked || owedWhileUnknown;
    owedWhileUnknown = false;
    const wanted = state === 'on';
    const leftovers = state === 'off' || Boolean(onRecord?.tables);
    if (!wanted && !leftovers) return;

    if (tablesUnavailable) { // asked once per worker life
      await noteSkippedRebuild(rebuild);
      return;
    }

    // Read with care: before Chrome 138 the namespace itself throws when it is
    // touched without Developer mode. That is the same as its absence.
    let api;
    try {
      api = chrome.userScripts;
    } catch {
      api = undefined;
    }
    if (!api || loadTables === null) {
      // No permission in this Chrome, or the user has not allowed user
      // scripts: the pair carries on alone. Asked again at the next start.
      tablesUnavailable = true;
      tableStatus.available = false;
      await noteSkippedRebuild(rebuild);
      return;
    }

    if (!wanted) {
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
        await noteSkippedRebuild(rebuild);
        return;
      }
      if (onRecord?.tables || onRecord?.src) await record({ tables: false, src: false });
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
      await noteSkippedRebuild(rebuild);
      return;
    }
    tableStatus.available = true;
    if (stamp !== null) tableStatus.tables = stamp.ids.length;
    // Tables registered by a build that kept no record: put them on it.
    if (stamp !== null && stamp.ids.length > 0 && !onRecord?.tables) await record({ tables: true });

    const excludeMatches = tableExcludeMatches();
    const x = contentHash(excludeMatches.join('\n'));
    let src = onRecord?.src;
    // Built from the rules as they are? Not if a rebuild was skipped since.
    const current = stamp !== null && stamp.src === src;
    // Removed because its exclusions could not be applied, and they have
    // changed since: worth one more try.
    const retry = stamp !== null && stamp.dropped === true && stamp.x !== x;

    /**
     * Fail closed. A table that cannot be kept right — rules that will not
     * compile, exclusions Chrome will not take — is removed, with a record
     * that says so, and the error goes to the caller. The late path serves
     * every frame meanwhile; the next change to the rules tries again.
     */
    const dropTables = async (err) => {
      try {
        await api.unregister();
        await writeStamp(api, { ids: [], x, src, dropped: true }, { exists: false });
      } catch {
        // The tables may still be registered, with a stamp that says they are
        // current. Move the token they were built from, so that the next sync
        // that reaches the API does not take them for current and rebuilds or
        // removes them. (If it was only the stamp that could not be written,
        // the next start finds no stamp and starts over, which is the same.)
        try {
          src = newToken();
          await record({ tables: true, src });
        } catch { /* nothing more can be done from here; the error below is reported */ }
      }
      tableStatus.tables = 0;
      throw err;
    };

    if (!rebuild && current && !retry) {
      if (stamp.x === x) return; // the steady state: one small read, no write
      try {
        if (stamp.ids.length > 0) {
          await api.update(stamp.ids.map((id) => ({ id, excludeMatches })));
        }
        await writeStamp(api, { ...stamp, x }, { exists: true });
      } catch (err) {
        // A site the user has just paused must not keep its early scriptlets
        // because an update was rejected.
        await dropTables(err);
      }
      return;
    }

    // On record before a table is registered.
    if (!store.get()?.tables || src === undefined) {
      src = src ?? newToken();
      await record({ tables: true, src });
    }

    // Only the user's table, if that is all that changed and the rest is
    // known to be current.
    const onlyUser = rebuild && userOnly && current && stamp.dropped !== true;
    let shards;
    try {
      shards = await loadTables({ userOnly: onlyUser });
    } catch (err) {
      await dropTables(err);
    }

    /** Start from nothing. Also the repair when the record and the registry disagree. */
    const replaceAll = async () => {
      try {
        const all = onlyUser ? await loadTables({ userOnly: false }) : shards;
        await api.unregister();
        if (all.length > 0) await api.register(all.map((shard) => tableRegistration(shard, excludeMatches)));
        await writeStamp(api, { ids: all.map((shard) => shard.id), x, src }, { exists: false });
      } catch (err) {
        // A clean slate and a record of it, so the next worker start does not
        // compile everything again only to fail the same way.
        await dropTables(err);
      }
    };

    if (stamp === null) {
      await replaceAll();
      return;
    }

    const kept = onlyUser ? stamp.ids.filter((id) => !id.startsWith(USER_TABLE_ID_PREFIX)) : [];
    const wantedIds = [...kept, ...shards.map((shard) => shard.id)];
    const registered = new Set(stamp.ids);
    const wantedSet = new Set(wantedIds);
    const remove = stamp.ids.filter((id) => !wantedSet.has(id));
    const add = shards.filter((shard) => !registered.has(shard.id));
    const excludesMoved = stamp.x !== x;
    const recordMoved = stamp.src !== src || stamp.dropped === true;
    if (remove.length === 0 && add.length === 0 && !excludesMoved && !recordMoved) return;

    try {
      if (remove.length > 0) await api.unregister({ ids: remove });
      if (add.length > 0) await api.register(add.map((shard) => tableRegistration(shard, excludeMatches)));
      if (excludesMoved) {
        const stay = wantedIds.filter((id) => registered.has(id));
        if (stay.length > 0) await api.update(stay.map((id) => ({ id, excludeMatches })));
      }
      await writeStamp(api, { ids: wantedIds, x, src }, { exists: true });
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
    /** The same for the tables: is anything registered, is it current, are its exclusions? */
    syncTables: () => enqueue(() => runTableSync({ rebuild: false, userOnly: false })),
    /** The rules changed: compile the tables again and replace the ones that differ. */
    rebuildTables: ({ userOnly = false } = {}) => enqueue(() => runTableSync({ rebuild: true, userOnly })),
    /** Resolves when everything requested so far has run. */
    settled: () => chain,
    pairRegistered,
    /** @returns {{available: boolean|null, tables: number}} */
    tableStatus: () => ({ ...tableStatus }),
    // Test-only handle (do not consume from production code):
    _buildRegistrations: buildRegistrations,
  };
}
