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
 * Both run at `document_start` in every top-level http(s) document the
 * allowlist does not cover; the relay passes the page's specs from the
 * GET_INIT_DATA reply to the boot (src/shared/scriptlet-channel.js). Frames
 * are not registered for (`allFrames: false`): the worker injects a frame
 * itself when its content script asks, exactly as it does without the flag
 * (src/shared/left-to-worker.js says why). A document the pair did not reach —
 * a registration still in flight, an update that cleared it — is covered by
 * the worker's fallback, so a registration that is late or missing costs
 * speed, never a scriptlet.
 *
 * THE TABLES, through `chrome.userScripts`, when the user has allowed user
 * scripts: one registration per table the compiler produced
 * (./scriptlet-tables.js), in the user-script world, each matching the hosts
 * it has rules for and made of three sources — the table's data,
 * `scriptlet-table.js`, and a cleanup. They hand the boot a top-level
 * document's specs at `document_start`, ahead of the worker's reply, and are
 * not registered for frames either. They are an accelerator:
 * without them, or with the API unavailable, the pair alone does what it did.
 * So whenever a table cannot be kept right — its rules cannot be compiled, its
 * exclusions cannot be applied — it is removed, never left as it was.
 *
 * Shaped like youtube-shield-sync.js: a factory over an injected `chrome`, and
 * syncs that are safe to run on every worker start. The pair and the tables
 * each have an in-flight chain of their own. The pair is two cheap calls, and
 * an allowlist change is answered when they have run. The tables can be a
 * compile of every rule and sixty registrations: that is started, and nobody
 * waits for it.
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
 *                exclusions, or — when the rules have changed since they were
 *                built, or when nothing is registered yet — a compile and a
 *                replace of exactly the tables whose content changed.
 *
 * Knowing what is registered without reading it back. `getScripts()` returns
 * each script with its code, and the tables are megabytes. So one more user
 * script is registered beside them, matching a host that cannot exist, whose
 * whole code is a comment: the ids of the tables, a hash of their exclusions,
 * which rules they were built from, and which compiler wrote them. It lives in the same store as what it
 * describes, so Chrome clearing user scripts on an update clears it too, and
 * a worker start reads that one script and nothing else.
 *
 * "Which rules" is two tokens kept in `store`, one for the lists' rules and
 * one for the user's own. A change to the rules moves its token at once
 * (`noteRulesChanged`: one small write, which the caller waits for), and the
 * stamp carries the tokens its tables were built from. So a sync needs no
 * telling: tables whose tokens are not the record's are behind, and are
 * compiled again — by this worker life, or, if it is stopped first or user
 * scripts were not allowed at that moment, by the next one that can reach
 * them. A rule the user deleted does not keep running from an old table.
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
import { TABLE_COMPILER, TABLE_ID_PREFIX, contentHash, isMatchPatternHost } from './scriptlet-tables.js';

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
// Which frames the tables are registered for, as their stamp says it. A stamp
// that says anything else, or nothing (a build that registered every frame),
// describes tables of another shape: they are replaced whole.
const TABLE_FRAMES = 'top';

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
 * @param {{get: () => ({pair?: true, tables?: true, src?: string, usr?: string, redo?: true}|null|undefined), set: (next: object|null) => Promise<void>, load?: () => Promise<object|null|undefined>}} [deps.store]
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
  // Three queues, so that nothing short waits behind something long. The pair
  // is two cheap calls and an allowlist change waits for it; the tables can be
  // a compile of every rule and sixty registrations, and nobody waits for
  // those; the record is one small write that both of them make.
  let pairChain = Promise.resolve();
  let tableChain = Promise.resolve();
  let recordChain = Promise.resolve();
  // What this worker life knows about the tables, for the options page.
  // `available`: null until asked, then whether `chrome.userScripts` answered.
  const tableStatus = { available: null, tables: 0 };
  // Latched only when the namespace itself is absent, or throws when read:
  // that does not change while a worker lives. A call that is rejected is not
  // latched; the next sync asks again.
  let tablesUnavailable = false;
  let tablesRemoved = false;
  // Is the pair registered, as far as this worker life has seen? null: not known.
  let pairKnown = null;

  // ---- the record -----------------------------------------------------------

  // Rules that changed without their token having been moved on the record:
  // it was not known then (and a never-enabled user is not charged a read to
  // find out), or the write failed. Held here for this worker life, and put on
  // the record by the next table sync that can.
  const owed = { src: false, usr: false };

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

  /**
   * Change the record. `false` or `undefined` strikes a field out; an empty
   * record is `null`. One change at a time: each reads the record as the one
   * before left it.
   * @param {object} changes
   * @param {((current: object) => boolean)|null} [onlyIf] asked when the
   *   change's turn comes; false leaves the record as it is
   */
  function record(changes, onlyIf = null) {
    const write = recordChain.then(async () => {
      const current = store.get();
      // Merging into "not known" would write a partial record over the stored
      // one, and lose whatever it said was registered.
      if (current === undefined) throw new Error('The record of what is registered is not known; it is not written over');
      if (onlyIf !== null && !onlyIf(current || {})) return;
      const next = { ...(current || {}), ...changes };
      for (const key of Object.keys(next)) {
        if (next[key] === false || next[key] === undefined) delete next[key];
      }
      await store.set(Object.keys(next).length === 0 ? null : next);
    });
    recordChain = write.catch(() => {});
    return write;
  }

  // ---- the pair -------------------------------------------------------------

  function buildRegistrations() {
    const shared = {
      matches: [...MATCHES],
      excludeMatches: allowlistExcludeMatches(getAllowlist()),
      runAt: 'document_start',
      // Top-level documents only. `sameShape` compares this, so a pair that a
      // build registered for every frame is replaced on the first sync.
      allFrames: false,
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
      allFrames: false,
    };
  }

  /** The record of what is registered: `{ ids, x, frames, c, src?, usr?, dropped? }`, or null when there is none. */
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
    const js = [{ code: `/*${JSON.stringify({ ...stamp, frames: TABLE_FRAMES, c: TABLE_COMPILER })}*/` }];
    if (exists) {
      await api.update([{ id: SCRIPTLET_TABLE_STAMP_ID, js }]);
    } else {
      await api.register([{ id: SCRIPTLET_TABLE_STAMP_ID, matches: [...STAMP_MATCHES], js, runAt: 'document_idle' }]);
    }
    tableStatus.tables = stamp.ids.length;
  }

  /**
   * The rules changed. Say so on the record, at once, and do no more: move the
   * token of the rules that changed (`usr` for the user's own, `src` for the
   * lists'), so that registered tables are known to be behind until a sync has
   * compiled them again. One small write, and none when no table is on record:
   * with the flag never stored and nothing registered, not one Chrome call.
   *
   * This is what a caller waits for inside the window that certifies a rule
   * change (the index rebuild's dirty marker, the user-filter apply). The
   * compile itself is started by `syncTables()` and waited for by nobody; a
   * worker stopped before it finishes finds the mismatch at its next start.
   *
   * Rejects only when that write fails, so that the caller does not certify a
   * change the tables would never hear of. A record that cannot even be read
   * is not a rejection: nothing is written over it, and the change is held in
   * memory for the next sync of this worker life that does know the record.
   *
   * @param {{userOnly?: boolean}} [options]
   */
  async function noteRulesChanged({ userOnly = false } = {}) {
    const which = userOnly ? 'usr' : 'src';
    const onRecord = getFlagState() === 'unset' ? store.get() : await knownRecord();
    if (onRecord === undefined) {
      owed[which] = true;
      return;
    }
    if (!onRecord?.tables) return; // nothing is registered, so nothing can be behind
    try {
      await record({ [which]: newToken() });
    } catch (err) {
      owed[which] = true; // this worker life keeps trying
      throw err;
    }
  }

  /**
   * Bring the tables in line: registered at all, built from the rules as they
   * are (the tokens say), carrying the exclusions of the day.
   */
  async function runTableSync() {
    const state = getFlagState();
    const onRecord = state === 'unset' ? store.get() : await knownRecord();
    // Not known is not "nothing on record": nothing is decided and nothing is
    // written.
    if (onRecord === undefined) return;
    if (owed.src || owed.usr) {
      // Taken before the write, so that a change noted meanwhile is not lost
      // with it; given back if the write fails.
      const due = { src: owed.src, usr: owed.usr };
      owed.src = false;
      owed.usr = false;
      if (onRecord?.tables) {
        const moved = {};
        if (due.src) moved.src = newToken();
        if (due.usr) moved.usr = newToken();
        try {
          await record(moved);
        } catch (err) {
          owed.src = owed.src || due.src;
          owed.usr = owed.usr || due.usr;
          throw err;
        }
      }
    }

    const wanted = state === 'on';
    const leftovers = state === 'off' || Boolean(onRecord?.tables);
    if (!wanted && !leftovers) return;

    if (tablesUnavailable) return; // no namespace in this worker life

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
        // Refused this time. Not latched: the next sync tries again.
        tableStatus.available = false;
        return;
      }
      const left = store.get();
      if (left?.tables || left?.src || left?.usr || left?.redo) {
        await record({ tables: false, src: false, usr: false, redo: false });
      }
      return;
    }

    let stamp;
    try {
      stamp = await readStamp(api);
    } catch {
      // The namespace is there and this call was refused. That is not its
      // absence, and it may be the one call that ever fails, so nothing is
      // latched: the next sync, or the next change to the rules, asks again.
      // (Latching here left the tables registered and unmaintained for the
      // rest of the worker life, a deleted rule still running from them.)
      tableStatus.available = false;
      return;
    }
    tableStatus.available = true;
    if (stamp !== null) tableStatus.tables = stamp.ids.length;
    // Tables registered by a build that kept no record: put them on it.
    if (stamp !== null && stamp.ids.length > 0 && !store.get()?.tables) await record({ tables: true });

    const excludeMatches = tableExcludeMatches();
    const x = contentHash(excludeMatches.join('\n'));
    let { src, usr } = store.get() || {};
    // Built from the rules as they are? Each token moves when its rules do.
    const listCurrent = stamp !== null && stamp.src === src;
    const userCurrent = stamp !== null && stamp.usr === usr;
    // Removed because its exclusions could not be applied, and they have
    // changed since: worth one more try.
    const retry = stamp !== null && stamp.dropped === true && stamp.x !== x;
    // A removal failed (`dropTables`, below): nothing vouches for what is
    // registered, not even its stamp, so it is replaced whole whatever the
    // tokens say.
    const unvouched = store.get()?.redo === true;
    // Registered for other frames than these (`TABLE_FRAMES`), or written by
    // another compiler than this one (`TABLE_COMPILER`; a stamp that names
    // none is from before the number was kept, which is compiler 1). Neither
    // is a change to the rules, so no token has moved, and still what is
    // registered is not what this build would register: it is replaced whole.
    // That is what gives an update its one recompile where Chrome did not
    // clear the user scripts itself.
    const otherBuild = stamp !== null
      && (stamp.frames !== TABLE_FRAMES || (stamp.c ?? 1) !== TABLE_COMPILER);

    /**
     * Fail closed. A table that cannot be kept right — rules that will not
     * compile, exclusions Chrome will not take — is removed, with a record
     * that says so, and the error goes to the caller. The late path serves
     * every frame meanwhile; the next change to the rules tries again.
     */
    const dropTables = async (err) => {
      try {
        await api.unregister();
        await writeStamp(api, { ids: [], x, src, usr, dropped: true }, { exists: false });
        if (unvouched) await record({ redo: false }); // a clean slate, and a stamp that says so
      } catch {
        // The tables may still be registered, some of them or all, under a
        // stamp that says they are current. Moving a token would only have
        // them compiled again and compared with that stamp, and a compile
        // that comes out the same would bless them. So the record says that
        // nothing vouches for them: the next sync that reaches the API
        // replaces them whole, or removes them.
        try {
          await record({ tables: true, redo: true });
        } catch { /* nothing more can be done from here; the error below is reported */ }
      }
      tableStatus.tables = 0;
      throw err;
    };

    if (stamp !== null && listCurrent && userCurrent && !retry && !unvouched && !otherBuild) {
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

    // On record, with the tokens the build will be stamped with, before a
    // table is registered.
    if (!store.get()?.tables || src === undefined || usr === undefined) {
      src = src ?? newToken();
      usr = usr ?? newToken();
      await record({ tables: true, src, usr });
    }

    // Only the user's table, if only the user's rules have moved and the rest
    // is known to be current.
    const onlyUser = stamp !== null && listCurrent && !userCurrent && stamp.dropped !== true && !unvouched && !otherBuild;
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
        await writeStamp(api, { ids: all.map((shard) => shard.id), x, src, usr }, { exists: false });
        if (unvouched) await record({ redo: false });
      } catch (err) {
        // A clean slate and a record of it, so the next worker start does not
        // compile everything again only to fail the same way.
        await dropTables(err);
      }
    };

    if (stamp === null || unvouched || otherBuild) {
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

    if (remove.length === 0 && add.length === 0 && !excludesMoved && stamp.dropped !== true) {
      // The rules changed and no table did: what is registered is what was
      // just compiled, and the stamp describes it already. So the record takes
      // the stamp's tokens back: one small storage write, and no write to the
      // megabytes of user scripts at all. Only if the rules have not changed
      // once more since this sync read the record: then the tokens stay
      // apart, and the sync that change started compiles again.
      await record({ src: stamp.src, usr: stamp.usr }, (now) => now.src === src && now.usr === usr);
      return;
    }

    try {
      if (remove.length > 0) await api.unregister({ ids: remove });
      if (add.length > 0) await api.register(add.map((shard) => tableRegistration(shard, excludeMatches)));
      if (excludesMoved) {
        const stay = wantedIds.filter((id) => registered.has(id));
        if (stay.length > 0) await api.update(stay.map((id) => ({ id, excludeMatches })));
      }
      // The stamp says which rules this is built from now.
      await writeStamp(api, { ids: wantedIds, x, src, usr }, { exists: true });
    } catch {
      // An id the record named was not registered, or one it did not name
      // was: a worker was stopped between the two writes. Replace everything.
      await replaceAll();
    }
  }

  // ---- entry points ---------------------------------------------------------

  const syncPair = () => {
    pairChain = pairChain.then(runSync).catch((err) => { reportError(err); });
    return pairChain;
  };
  const syncTables = () => {
    tableChain = tableChain.then(runTableSync).catch((err) => { reportError(err); });
    return tableChain;
  };

  return {
    /**
     * Bring the pair in line with the flag and the allowlist. Calls are run
     * one after another, each reading the state as it is when its turn comes,
     * so the last one requested decides. Never rejects: a failure is reported
     * and the next sync starts from a fresh query. It does not wait for the
     * tables: an allowlist change is answered when this has run.
     */
    sync: syncPair,
    /**
     * The same for the tables, on a queue of their own: registered, built from
     * the current rules, carrying the current exclusions. This is where a
     * compile happens, so a start-up path or a message handler starts it and
     * does not wait for it.
     */
    syncTables,
    /**
     * The rules changed: put that on record. A caller waits for this and
     * starts `syncTables()` after it, without waiting for that.
     */
    noteRulesChanged,
    /** Resolves when everything requested so far, and anything that requested in turn, has run. */
    settled: async () => {
      for (;;) {
        const seen = [pairChain, tableChain, recordChain];
        await Promise.all(seen);
        if (seen[0] === pairChain && seen[1] === tableChain && seen[2] === recordChain) return;
      }
    },
    pairRegistered,
    /** @returns {{available: boolean|null, tables: number}} */
    tableStatus: () => ({ ...tableStatus }),
    // Test-only handle (do not consume from production code):
    _buildRegistrations: buildRegistrations,
  };
}
