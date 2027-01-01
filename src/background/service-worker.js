/**
 * service-worker.js
 *
 * The background service worker for AdBlock MV3.
 *
 * Responsibilities:
 *  - On install/startup: initialize storage, load cosmetic/scriptlet rules
 *  - Manage dynamic DNR rules (user filters, per-site exceptions)
 *  - Track blocked-request counts per tab
 *  - Respond to messages from content scripts (provide scriptlets, cosmetic rules)
 *  - Schedule periodic filter-list update checks (alarms)
 *  - Manage per-site allowlist
 *  - Apply WebRTC/privacy settings
 */

// DEBUG flag for development logging — set via chrome.storage.local for runtime control
// Checked synchronously at load time; changes require service worker restart
const DEBUG = false;
const log = DEBUG ? console.log.bind(console) : () => {};
const warn = console.warn.bind(console);

// Structured error reporting — collects critical failures for diagnostics
const errorReport = {
  critical: [],
  warnings: [],
  lastError: null,
};

function reportError(context, error, options = { fatal: false }) {
  const entry = {
    context,
    message: error?.message || String(error),
    stack: error?.stack,
    timestamp: Date.now(),
    fatal: options.fatal,
  };
  errorReport.lastError = entry;
  if (options.fatal) {
    errorReport.critical.push(entry);
    console.error(`[Nullify] CRITICAL: ${context} — ${entry.message}`);
  } else {
    errorReport.warnings.push(entry);
    warn(`[Nullify] ${context} — ${entry.message}`);
  }
  // Keep only last 100 entries per category
  if (errorReport.critical.length > 100) errorReport.critical.shift();
  if (errorReport.warnings.length > 100) errorReport.warnings.shift();
}

// Configurable constants — defaults can be overridden via storage
// Single source of truth for tunables — every consumer reads CONFIG.* directly
// (see docs/REVIEW-2026-07.md §5.7: the previous shadow consts drifted from
// these entries, and two entries had no consumer at all).
const CONFIG = {
  BLOOM_FILL_THRESHOLD: 0.5,        // Rebuild bloom filter when fill ratio exceeds this
  BLOOM_BITS_PER_ITEM: 10,          // Bits per item for ~1% false positive rate
  DOMAIN_RULES_CACHE_MAX: 100,      // Max entries in LRU domain rules cache
  PAGE_BUNDLE_DB_MAX: 250,          // Page bundles kept in IndexedDB by a pruning pass
  PAGE_BUNDLE_DB_PRUNE_BATCH: 50,   // How far past that the store may run before a pass is started
  EARLY_CSS_REPLY_WAIT_MS: 250,     // How long a page reply waits for the early sheet's insertCSS to be answered
  STATS_QUIET_INTERVAL_MS: 250,     // `quietStats`: one badge update per tab and one session copy of the counters per this long
  FILTER_UPDATE_INTERVAL_MINUTES: 1440,  // 24 hours — also the ceiling for a list's declared Expires
  FILTER_EXPIRES_FLOOR_MINUTES: 120,     // §4.5 (A2a) — floor for a list's declared Expires
  ACTIVE_INDEX_REBUILD_STALL_MS: 120_000, // §5.4 — release a rebuild that never settles
};

import {
  getStorage,
  getStorageBulk,
  getStorageBulkOrEmpty,
  getStorageOrDefault,
  setStorage as writeStorage,
  StorageKeys,
  StorageReadError,
} from '../shared/storage.js';
import {RulesDB} from '../shared/db.js';
import {BloomFilter, BLOOM_MIN_BITS} from '../shared/bloom.js';
import {fetchAndExpand, parseFilterList, parseExpiresHeader, COSMETIC_SCOPE_OPTIONS} from '../shared/filter-parser.js';
import {
  entityKeys, isValidAllowlistDomain, normalizeAllowlist, normalizeHostname, scopeCoversHostname,
} from '../shared/hostname.js';
import { ancestorDomains, isPublicSuffix, lookupDomains } from '../shared/psl.js';
import { answerSuffixQuestion } from '../shared/suffix-answers.js';
import { encodeBinaryRules } from '../shared/rule-transport.js';
import { isSelfContainedSelector } from '../shared/css-self-contained.js';
import { applyScriptletExceptions } from '../shared/filter-syntax.js';
import {
  PROC_OPS,
  PROC_OP_ALIASES,
  isProceduralSelector,
  NATIVE_FUNCTIONAL_PSEUDO_CLASSES,
} from '../shared/proc-ops.js';
import { createYouTubeShieldSync } from './youtube-shield-sync.js';
import { createScriptletRegistration } from './scriptlet-registration.js';
import { compileScriptletTables } from './scriptlet-tables.js';
import { splitStyleRules } from './style-rules.js';
import {
  EARLY_RUN_MAX_CHARS, EARLY_RUN_MAX_ENTRIES, encodeScriptletSpec, encodeScriptletSpecs,
} from '../shared/scriptlet-channel.js';
import { KNOWN_SCRIPTLET_NAMES } from '../shared/scriptlet-names.js';
import { buildPersonas, detectChromeMajor } from '../shared/personas.js';
import {
  COSMETIC_SELECTOR_DENYLIST,
  CORE_FILTER_SOURCE,
  shouldSkipDomainCosmeticSelector,
  shouldSkipGenericCosmeticForHostname,
} from '../shared/core-filter-source.js';
import { initWasmFromUrl } from '../shared/wasm-loader.js';
import init, {
  BloomFilter as WasmBloom,
  KeywordMatcher,
  AllowlistMatcher,
  compile_active_filter_index,
  build_allowlist_rules,
  build_css_from_selectors,
  build_page_bundle,
  compile_user_filters,
  parse_filter_source,
  plan_selector_rules_json,
  serialize_rules_to_binary_from_json,
  resolve_entity,
  is_semantic_ad,
  BloomFilter as WasmBloomClass
} from '../shared/wasm/nullify_core.js';

// Remote filter list sources (cosmetic + scriptlet rules only; DNR rules are static)
const REMOTE_FILTER_LISTS = [
  { id: 'easylist',    url: 'https://easylist.to/easylist/easylist.txt' },
  { id: 'easyprivacy', url: 'https://easylist.to/easylist/easyprivacy.txt' },
  { id: 'ubo-filters', url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt' },
  { id: 'ubo-unbreak', url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/unbreak.txt' },
  { id: 'annoyances',  url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/annoyances.txt' },
  // In NETWORK_ONLY_LIST_IDS: URLhaus is a pure URL blocklist — no cosmetic or scriptlet
  // line in it. Its rules ship as static DNR; the runtime refresh, which keeps
  // only cosmetic/scriptlet rules, has nothing to take from it. Fetching it
  // anyway downloaded up to 16 MB of a ~33 MB file on every refresh, failed
  // the byte budget, logged an error, and (having stored no meta) retried on
  // the next alarm.
  { id: 'malware',     url: 'https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-online.txt' },
  { id: 'anti-adblock',url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/badware.txt' },
  { id: 'ubo-cookie-annoyances', url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/annoyances-cookies.txt' },
  // quick-fixes.txt: uBO's same-day counter-moves. It declares
  // `! Expires: 8 hours`, so the runtime refresh below is the ONLY path by
  // which a fresh YouTube counter-move reaches an installed user without a
  // release — the vendored snapshot compiled into rules/ubo-quick-fixes.json
  // covers only its handful of network rules.
  { id: 'ubo-quick-fixes', url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/quick-fixes.txt' },
];
const REMOTE_FILTER_LIST_IDS = REMOTE_FILTER_LISTS.map((list) => list.id);
/** The lists the runtime refresh actually downloads. */
const NETWORK_ONLY_LIST_IDS = new Set(['malware']);
const REFRESHABLE_FILTER_LISTS = REMOTE_FILTER_LISTS.filter((list) => !NETWORK_ONLY_LIST_IDS.has(list.id));
const ALL_KNOWN_LIST_IDS = [
  'system-unbreak',
  ...REMOTE_FILTER_LIST_IDS,
];

function runtimeAssetPath(filename) {
  const serviceWorkerPath = chrome.runtime.getManifest?.()?.background?.service_worker || '';
  return serviceWorkerPath.startsWith('dist/') ? `dist/${filename}` : filename;
}

function runtimeAssetCandidates(filename) {
  const primary = runtimeAssetPath(filename);
  const fallback = primary.startsWith('dist/') ? filename : `dist/${filename}`;
  return [...new Set([primary, fallback])].map((path) => ({
    path,
    url: chrome.runtime.getURL(path),
  }));
}

/**
 * Is this failure "the binary does not belong to this JavaScript"?
 *
 * The wasm-bindgen glue is compiled into this bundle; the `.wasm` it drives is
 * a separate file read from disk when the worker starts. Rebuild `dist/`
 * without reloading the extension and Chrome keeps running the old worker
 * script next to a new binary whose import names no longer match:
 *
 *   LinkError: WebAssembly.instantiate(): Import #17 "./nullify_core_bg.js"
 *   "__wbg_now_…": function import requires a callable
 *
 * (REVIEW-2026-12 W1.) The generic "failed to initialize" report said nothing
 * about why or what to do; this failure has exactly one remedy, so the message
 * names it.
 */
function isWasmBuildMismatch(err) {
  const WA = globalThis.WebAssembly;
  if (WA && (err instanceof WA.LinkError || err instanceof WA.CompileError)) return true;
  return /LinkError|CompileError|function import requires a callable|expected magic word/i
    .test(`${err?.name || ''} ${err?.message || ''}`);
}

async function initWasmFromRuntimeAsset(initFn, filename) {
  const failures = [];
  for (const candidate of runtimeAssetCandidates(filename)) {
    try {
      await initWasmFromUrl(initFn, candidate.url);
      return candidate;
    } catch (err) {
      if (isWasmBuildMismatch(err)) {
        // No point trying the other path: it is the same build on disk.
        throw new Error(
          `${candidate.path} does not match this build's JavaScript ` +
          `(${err?.name || 'Error'}: ${err?.message || String(err)}). ` +
          'The extension\'s files changed on disk after it was loaded — ' +
          'reload the extension from chrome://extensions.'
        );
      }
      failures.push(`${candidate.path}: ${err?.message || String(err)}`);
    }
  }
  throw new Error(`Failed to initialize ${filename}; tried ${failures.join('; ')}`);
}

const db = new RulesDB();
let bloom = null;
let wasmReady = false;
let wasmReadyPromise = null;  // Promise that resolves when WASM is ready
let trackerMatcher = null;
// Stateful WASM objects — built once, never rebuilt unless data changes.
let allowlistMatcher = null;  // AllowlistMatcher: O(1) allowlist checks

const trackerKeywordsCsv = [
  'telemetry', 'analytics', 'tracking', 'pixel', 'beacon', 'metrics',
  'collect', 'segment', 'mixpanel', 'hotjar', 'amplitude', 'doubleclick',
  'googletagmanager', 'facebook.com/tr', 'fbevents', 'clickid', 'utm_'
].join(',');

// ---- Memory Cache (High Performance) ----
let cachedSettings = null;

// ── The worker's own copy of three storage keys ──────────────────────────
// GET_INIT_DATA read `settings` and the user's scriptlet rules from
// chrome.storage.local for every frame of every page, and the user's cosmetic
// rules for every first visit: storage round-trips each reply waited for, to
// fetch values nothing but this worker writes. `storedOrDefault` answers from
// the copy kept here instead.
//
// A copy is right for as long as every write replaces it, and that is not left
// to each call site: `setStorage` below is the only way this file writes
// storage, and no other file writes it at all
// (tests/sw-harness/sw-stored-copies.test.mjs fails when that stops being
// true). There is deliberately no `chrome.storage.onChanged` listener doing
// this job: it would be handed the old and the new value of every write the
// worker makes, the per-page statistics and the 200 KB filter among them.
const MEMORY_BACKED_KEYS = new Set([
  StorageKeys.SETTINGS,
  StorageKeys.USER_SCRIPTLET_RULES,
  StorageKeys.USER_COSMETIC_RULES,
]);
// key -> the value as storage holds it (null when the key is not stored). A
// key that is missing here is one the worker does not know the value of.
const storedCopies = new Map();

/**
 * Write one key to chrome.storage.local, and replace the worker's copy of it.
 * Every storage write in this file goes through here.
 *
 * The copy is taken before the write goes out and put in place once it has
 * landed. Taken before, because storage takes the value when it is handed
 * over: a caller that changes its object while the write is out changes
 * neither. Put in place after, because a write that is refused (quota) leaves
 * storage as it was, and then the copy as well.
 */
function setStorage(key, value) {
  // The filter the start read is not the stored one any more.
  if (key === StorageKeys.BLOOM_FILTER) bloomReadAtStart = null;
  // A key without a copy goes straight to the writer: the writer's own
  // promise, settled when it always was. An async function around every write
  // puts one more step between each write and whatever its caller does next,
  // and that is enough to swap two Chrome calls whose order is pinned.
  if (!MEMORY_BACKED_KEYS.has(key)) return writeStorage(key, value);
  return writeAndKeepCopy(key, value);
}

async function writeAndKeepCopy(key, value) {
  const copy = storableCopy(value);
  await writeStorage(key, value);
  if (copy) storedCopies.set(key, copy.value);
  else storedCopies.delete(key);
}

/**
 * What storage will hold for `value`, as `{ value }`: what a read would
 * return, not the caller's object. Null when that cannot be said here, which
 * is `undefined` (storage does not write it at all) and anything JSON cannot
 * carry. The worker then has no copy, and asks storage.
 */
function storableCopy(value) {
  try {
    return { value: JSON.parse(JSON.stringify(value)) };
  } catch {
    return null;
  }
}

/**
 * Take a value that a storage read returned for a copy the worker does not
 * have yet. A copy it has is never replaced by a read: the worker is the only
 * writer, so its copy is the latest write, and a read can be answered after a
 * write that was made later than it.
 */
function noteStoredValueRead(key, value) {
  if (MEMORY_BACKED_KEYS.has(key) && !storedCopies.has(key)) storedCopies.set(key, value ?? null);
}

/**
 * `getStorageOrDefault(key, fallback)` for a key in MEMORY_BACKED_KEYS,
 * answered from the worker's copy.
 *
 * Without a copy (the start-up read failed, or a caller got here before it was
 * answered) storage is asked, as it always was. That read is lenient for the
 * caller, which gets `fallback` when it fails, and strict for the copy: only a
 * value storage actually returned is kept, so a failed read is asked again.
 *
 * What is returned is the copy itself. Callers read it; none may change it.
 */
async function storedOrDefault(key, fallback = null) {
  if (storedCopies.has(key)) return storedCopies.get(key) ?? fallback;
  try {
    noteStoredValueRead(key, await getStorage(key));
  } catch (err) {
    if (err instanceof StorageReadError) return fallback;
    throw err;
  }
  return storedCopies.get(key) ?? fallback;
}

/**
 * `getStorage(key)` for a key in MEMORY_BACKED_KEYS: the worker's copy when it
 * has one, and a strict read when it does not, which throws StorageReadError
 * as `getStorage` does. For the callers that must tell "not stored" from "not
 * read" because they write on the strength of the answer. A copy only ever
 * comes from a read that succeeded or a write that landed, so it can stand in
 * for one.
 */
async function storedStrict(key) {
  if (storedCopies.has(key)) return storedCopies.get(key);
  const value = await getStorage(key);
  noteStoredValueRead(key, value);
  return storedCopies.has(key) ? storedCopies.get(key) : value;
}

// ── Readings a start takes once ────────────────────────────────────────────
// A worker start used to read the stored filter twice (once only to see
// whether there is one: 120 KB each time) and the dynamic rules twice. The
// first reader now leaves what it read for the second, under two conditions
// that keep this from ever serving something stale: every write of the key
// (or of the rules) drops the reading, and the start drops whatever is left
// when it is done, so nothing is held for the life of the worker.

// A reading is also not kept when a write was issued while the read was out:
// the answer is then from before the write, and would arrive after the write
// had already dropped whatever was there to drop.

// The stored filter as stage 1 found it, for `loadBloomFilter` in stage 2:
// `{ data }`. Only a filter that was found is left here: "nothing stored" and
// "the read failed" look the same to the lenient read, and then stage 2 asks
// again. While stage 1's read is out this holds a mark, `{ out: true }`; a
// write of the filter clears it like any reading (`setStorage`), and the
// answer is kept only if the mark is still there.
let bloomReadAtStart = null;
// The dynamic rules as the start's allowlist check read them, for the privacy
// rules' comparison that follows. `{ rules }`.
let dynamicRulesReadAtStart = null;
// Counts `updateDynamicRules` calls, so a reading that was out while one was
// issued is never kept.
let dynamicRuleWrites = 0;
// `updateDynamicRules` calls that Chrome has not answered yet. A reading asked
// for while one is out is not kept either: nothing in Chrome's documentation
// says that a read is answered after every write issued before it, so the
// worker does not rely on it. If Chrome does answer out of that order, the
// reading is simply not handed on, and the comparison reads for itself as it
// always did.
let dynamicRuleWritesOut = 0;
// True until the start's background setup has settled: later reads are not
// kept for anyone.
let startReadingsWanted = true;

/**
 * Every write of dynamic rules in this file goes through here, and no other
 * file writes them (tests/sw-harness/sw-start-readings.test.mjs fails when
 * that stops being true): a reading taken before a write is dropped by it.
 * Not `async`: the caller gets Chrome's own promise, issued in the same turn.
 */
function updateDynamicRules(options) {
  dynamicRuleWrites++;
  dynamicRulesReadAtStart = null;
  dynamicRuleWritesOut++;
  const answered = () => { dynamicRuleWritesOut--; };
  let sent;
  try {
    sent = chrome.declarativeNetRequest.updateDynamicRules(options);
  } catch (err) {
    answered();
    throw err;
  }
  // Counted back in on the side: what the caller gets is Chrome's promise.
  Promise.resolve(sent).then(answered, answered);
  return sent;
}

let cachedAllowlist = new Set();
let cachedGenericCss = null;
let cachedGenericProceduralRules = [];
// Generic selectors that at least one site excepts. They are kept OUT of the
// shared generic sheet and applied per page instead — see
// publishGenericCosmetics().
let cachedGenericExceptionProne = [];
let cachedGenericCosmeticExcludedDomains = [];
let domainRulesCache = new Map(); // hostname -> packaged page bundle (LRU, max 100 entries)
const _inFlightRules = new Map();
const YOUTUBE_SHIELD_SCRIPT_ID = 'nullify-youtube-shield';
const YOUTUBE_SHIELD_TARGETS = [
  { hostname: 'youtube.com', pattern: '*://youtube.com/*' },
  { hostname: 'www.youtube.com', pattern: '*://www.youtube.com/*' },
  { hostname: 'm.youtube.com', pattern: '*://m.youtube.com/*' },
  { hostname: 'music.youtube.com', pattern: '*://music.youtube.com/*' },
];
let _youtubeShieldSync = null;
function getYouTubeShieldSync() {
  if (_youtubeShieldSync) return _youtubeShieldSync;
  _youtubeShieldSync = createYouTubeShieldSync({
    chrome,
    isHostnameAllowed: isHostnameAllowedCached,
    runtimeAssetPath,
    scriptId: YOUTUBE_SHIELD_SCRIPT_ID,
    targets: YOUTUBE_SHIELD_TARGETS,
    // §5.18 (A2g) — the function, not its result: the module reads the flag
    // once per sync, and this worker's cache fills after start-up and can
    // change while the worker lives. F2 defaults this to `() => false`, so
    // without this line the flag reads as true everywhere and changes nothing.
    isFeatureEnabled,
  });
  return _youtubeShieldSync;
}
async function syncYouTubeShieldRegistration() {
  return getYouTubeShieldSync().syncRegistration();
}

// `docStartScriptlets` — the scriptlet boot and its relay as registered
// content scripts (./scriptlet-registration.js). Lazy for the same reason as
// the shield sync above. The three-way state is what keeps a user who never
// stored the flag at exactly the Chrome calls they had before it existed:
// 'unset' syncs are no-ops, and only a stored `false` goes looking for a
// registration an earlier flag-on life may have left.
let _scriptletRegistration = null;
// What may be registered, as stored under DOC_START_REGISTERED and read with
// the rest of the memory cache. `docStartRecordKnown` is false until that read
// has succeeded once in this worker life: a failed read is "not known", which
// is not the same as "nothing registered".
let cachedDocStartRecord = null;
let docStartRecordKnown = false;
// Set as soon as a frame may hold a live boot, and never cleared in a worker
// life: documents that loaded before a clean-up keep their boot.
let docStartHandsOverThisLife = false;

/**
 * `docStartScriptlets` — which way does a top-level document get its
 * scriptlets? (A frame is always injected: see GET_INIT_DATA.)
 *
 * true: in the GET_INIT_DATA reply, for the registered boot to run, with
 * SCRIPTLETS_UNDELIVERED as the fallback. false: the worker injects them
 * before it replies, as it always has.
 *
 * The invariant this guards: the worker injects into a frame only when no boot
 * can have run a table there, because the injection has a double-execution
 * guard of its own and would run those specs a second time. So the answer
 * follows what is (or was, in this worker life) registered, not the flag
 * alone: a flag switched off, or whose key was removed, leaves the pair in
 * place until the clean-up has run, and pages loaded before that keep it.
 * When neither the flags nor the record could be read, Chrome is asked.
 */
async function docStartHandsOver() {
  if (docStartHandsOverThisLife) return true;
  if (isFeatureEnabled('docStartScriptlets') || cachedDocStartRecord?.pair) {
    docStartHandsOverThisLife = true;
    return true;
  }
  if (docStartRecordKnown) return false; // read, and nothing of ours is registered
  const registered = await getScriptletRegistration().pairRegistered();
  if (registered === false) return false;
  docStartHandsOverThisLife = true; // registered, or Chrome would not say
  return true;
}

/**
 * The id of the document a message came from, for an injection that must
 * reach that document and no other. Chrome has given every sender one since
 * 106; without one (nothing the floor of 130 produces) the injection names
 * the frame, as before.
 */
function senderDocumentId(sender) {
  return typeof sender?.documentId === 'string' && sender.documentId !== '' ? sender.documentId : null;
}

function docStartFlagState() {
  if (isFeatureEnabled('docStartScriptlets')) return 'on';
  return hasStoredFeatureFlag('docStartScriptlets') ? 'off' : 'unset';
}
function getScriptletRegistration() {
  if (_scriptletRegistration) return _scriptletRegistration;
  _scriptletRegistration = createScriptletRegistration({
    chrome,
    runtimeAssetPath,
    getAllowlist: () => cachedAllowlist,
    getFlagState: docStartFlagState,
    reportError: (err) => reportError('scriptlet:registration', err),
    // The shield's hosts keep the late path in this release: there a table's
    // scriptlets and the shield would both hook `JSON.parse` and `fetch` at
    // document_start, in an order Chrome does not promise.
    shieldMatches: YOUTUBE_SHIELD_TARGETS.map((target) => target.pattern),
    loadTables: loadScriptletTables,
    store: {
      get: () => (docStartRecordKnown ? cachedDocStartRecord : undefined),
      // On demand, for a caller that runs before the memory cache is read (the
      // index rebuild in the first stage of start-up does). A failed read
      // leaves the record not known, and nothing is then written over it.
      load: async () => {
        if (docStartRecordKnown) return cachedDocStartRecord;
        let stored;
        try {
          stored = await getStorage(StorageKeys.DOC_START_REGISTERED);
        } catch (err) {
          reportError('scriptlet:record', err);
          return undefined;
        }
        if (!docStartRecordKnown) {
          cachedDocStartRecord = stored ?? null;
          docStartRecordKnown = true;
          if (cachedDocStartRecord?.pair) docStartHandsOverThisLife = true;
        }
        return cachedDocStartRecord;
      },
      set: async (next) => {
        await setStorage(StorageKeys.DOC_START_REGISTERED, next);
        cachedDocStartRecord = next;
        docStartRecordKnown = true;
        if (next?.pair) docStartHandsOverThisLife = true;
      },
    },
  });
  return _scriptletRegistration;
}
async function syncScriptletRegistration() {
  return getScriptletRegistration().sync();
}

/**
 * The scriptlet tables, compiled from the rules as they are now: the active
 * index, read back from IndexedDB so a table can never hold what a lookup
 * would not find, and the user's own rules. Reached only with the flag on and
 * `chrome.userScripts` answering.
 */
async function loadScriptletTables({ userOnly }) {
  const userRules = await getStorageOrDefault(StorageKeys.USER_SCRIPTLET_RULES, []);
  if (userOnly) {
    const { shards, stats } = compileScriptletTables({ userRules, mayRun: mayRunScriptlet });
    noteScriptletTableBound(stats, true);
    return shards;
  }
  const listRules = await db.getAllScriptletRules();
  // The scopes of the lists' cosmetic rules: hosts the lists name, under which
  // an entity-scoped scriptlet (`name.*`) can be entered as well. Keys only,
  // from the store the same rebuild wrote.
  //
  // A read that fails is not fatal: the tables are compiled without those
  // hosts, and stamped current like any others. Fewer hosts get an entity
  // rule early until the rules next change, the reply still brings it, and
  // the failure is in the error report.
  //
  // A read that never answers is another matter, and this one is no different
  // from the rules read above it: neither has a timeout, so the table chain
  // waits for the rest of this worker's life. Nothing else waits on that
  // chain but GET_SCRIPTLET_PATH_STATUS, which then does not answer either;
  // the options page shows its line only once it has one. It ought to say
  // that it does not know yet. It does not: the line has no such state today.
  const knownHosts = await db.getAllCosmeticHostnames().catch((err) => {
    reportError('scriptlet:tableHosts', err);
    return [];
  });
  const { shards, stats } = compileScriptletTables({ listRules, userRules, knownHosts, mayRun: mayRunScriptlet });
  noteScriptletTableBound(stats, false);
  return shards;
}

// What the last compile of each kind of table left to the late path at the
// compiler's bound (`MAX_ENTITY_WORK` in scriptlet-tables.js), in this worker
// life: null until that kind has been compiled. The lists' tables and the
// user's are counted apart there, and the user's is often compiled alone.
const scriptletTableBound = { lists: null, user: null };

/**
 * Keep what a compile counted at its bound, for GET_SCRIPTLET_PATH_STATUS, and
 * leave an entry in the error report when it met the bound: the rules it left
 * out still run, by the late path, but later than the user may think.
 */
function noteScriptletTableBound(stats, userOnly) {
  const user = stats.userCapped;
  const lists = stats.entityCapped + stats.exclusionCapped - user;
  scriptletTableBound.user = user;
  if (!userOnly) scriptletTableBound.lists = lists;
  const met = userOnly ? user : lists + user;
  if (met > 0) {
    reportError('scriptlet:tableBound', new Error(
      `The scriptlet-table compile met its bound: ${met} ${userOnly ? 'of the user\'s ' : ''}entries were left to the late path`));
  }
}
/**
 * Is anything registered, built from the rules as they are, and are its
 * exclusions current? One small read when nothing changed; a compile of every
 * rule and sixty registrations on a first flag-on start. So no caller waits
 * for it: every call site starts it with `void`.
 */
function syncScriptletTables() {
  return getScriptletRegistration().syncTables();
}
/**
 * The rules changed. What the caller waits for is one small write, and only
 * when tables are registered: the record's token moves, which says that they
 * were built from other rules than these. So this sits inside the index
 * rebuild's dirty window and the user-filter apply, before the markers that
 * certify them are written: if that write fails this rejects, and the marker
 * stays unwritten. With the flag never stored it makes no call at all.
 *
 * The compile is started here and waited for by nobody: the tables are an
 * accelerator, and until they are rebuilt every frame is still served through
 * the pair or the fallback. A worker stopped before it finishes finds at its
 * next start that the stamp's token is not the record's, and compiles then.
 * It is not started before the memory cache has been read: the tables'
 * exclusions come from the allowlist in it, and that read starts a sync of its
 * own when it is done.
 */
async function rebuildScriptletTables(options) {
  const registration = getScriptletRegistration();
  try {
    await registration.noteRulesChanged(options);
  } finally {
    // Also after a note that failed: the sync tries the same write again, so
    // this worker life can still make the change good. `void`: the dropped
    // promise is meant, and failures are reported by the module.
    if (allowlistCacheTrusted) void registration.syncTables();
  }
}

function setCachedDomainRules(hostname, bundle) {
  // Evict oldest entry when at capacity (Map preserves insertion order)
  if (domainRulesCache.size >= CONFIG.DOMAIN_RULES_CACHE_MAX) {
    domainRulesCache.delete(domainRulesCache.keys().next().value);
  }
  domainRulesCache.set(hostname, bundle);
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const ALARM_FILTER_UPDATE = 'filter-list-update';
const ALARM_STATS_CLEANUP = 'stats-cleanup';
const STATS_CLEANUP_INTERVAL_MINUTES = 30;
// Bump to force one active-index rebuild and invalidate every persisted page
// bundle on the first start after an update. 3 → 4 (REVIEW-2026-09 §3.2/§3.3,
// A1c): release 1 shipped fixed compilers (B1, C1a/C1b, A1b) with unchanged
// vendored snapshots, so without the bump the hash — and every cached cssText
// carrying what the pre-fix engines emitted — would have survived the update.
// 4 → 5 (REVIEW-2026-12 Y1/C1): generic selectors that any site excepts moved
// out of the shared generic sheet into the page bundles. Stored generic CSS and
// page bundles from 4 still carry `revert` exception rules, so they must be
// rebuilt rather than reused.
const RULE_DATA_SCHEMA_VERSION = 5;

// ---------------------------------------------------------------------------
// Feature flags (REMEDIATION-2026-09 §2 conventions). One storage key,
// `StorageKeys.FEATURE_FLAGS` (`{[name]: boolean}`), read leniently: a failed
// or absent read yields the defaults below. A flag ships OFF in the release
// that introduces it and ON in the next — a one-line flip here.
//
// All five below shipped OFF in v4.9.0/v4.10.0 and are ON as of the release
// after v4.11.1 (REVIEW-2026-12): nothing ever wrote the storage key, so until
// the flip none of these fixes ran for any user. A stored `false` still
// switches one off.
//
// `isFeatureEnabled` is synchronous so the paths that consume a flag never
// await storage. The cache is filled once by `ensureFeatureFlagsLoaded()`
// (stage 1 of every boot, before the rule-data merge that consumes it) and
// re-read by `refreshMemoryCache()` on every wake.
// ---------------------------------------------------------------------------
const FEATURE_DEFAULTS = Object.freeze({
  refreshCadenceV2: true, // §4.5 — A2a: Expires-driven refresh cadence
  rulesetDeltaApply: true, // §5.1 — A2b: apply only the static-ruleset delta
  privacyRulesDiff: true, // §5.2 — A2c: write only the privacy rules that changed
  singleCssInjection: true, // §5.11 — A2f: report the early CSS so the content script can skip its copy
  shieldNoReinject: true, // §5.18 — F2/A2g: do not re-inject an unchanged shield registration
  // Release 3 — scriptlets reach a page through a registered document_start
  // boot and the GET_INIT_DATA reply, not through executeScript. OFF for the
  // release that introduces it.
  docStartScriptlets: false,
  // Item 13 — scriptlets added after the YouTube shield was last tuned are not
  // dispatched on the shield's hosts until this is on (SHIELD_HELD_SCRIPTLETS).
  shieldHostNewScriptlets: false,
  // A matched request no longer costs four Chrome calls: the badge, the
  // session copy of the counters and the logger broadcast are paced (see
  // "Statistics without a call per request"). OFF for the release that
  // introduces it.
  quietStats: false,
  // The three browser privacy controls are written when what they should be
  // differs from what this browser session's workers last got Chrome to
  // accept, not on every worker start (`applyBrowserControlsOnChange`). OFF
  // for the release that introduces it.
  privacyApplyOnChange: false,
  // The user's network rules are replaced by one `updateDynamicRules` call,
  // which Chrome applies whole or not at all, in place of a removal followed
  // by an add for every fifty rules (`_applyUserFiltersNow`). OFF for the
  // release that introduces it.
  userFiltersOneUpdate: false,
  // A scriptlet injection names the document that asked for it, not the frame
  // that document was in (`injectionTarget`). OFF for the release that
  // introduces it.
  injectByDocument: false,
  // Cosmetic stealth, part 1 — a rule that is a plain selector with a
  // trailing `:style(…)` is written into the page's user-origin sheet, and
  // the procedural engine no longer applies it as inline styles
  // (./style-rules.js). OFF for the release that introduces it.
  declarativeStyleRules: false,
  // Cosmetic stealth, part 2 — the procedural engine hides an element by
  // setting an attribute whose name is drawn per document, and the rule that
  // answers to it rides in the user-origin sheet (`injectEarlyCss`), instead
  // of writing an inline style. OFF for the release that introduces it.
  attributeHides: false,
});
let cachedFeatureFlags = { ...FEATURE_DEFAULTS };
// The stored object as read, before defaults are applied: the only place that
// tells "never set" from "set to its default".
let cachedStoredFeatureFlags = null;
let _featureFlagsPromise = null;

/** Same rule as storage.js `getFeatureFlag`: only a stored boolean overrides a default. */
function normalizeFeatureFlags(stored) {
  const flags = { ...FEATURE_DEFAULTS };
  if (stored && typeof stored === 'object') {
    for (const name of Object.keys(FEATURE_DEFAULTS)) {
      if (typeof stored[name] === 'boolean') flags[name] = stored[name];
    }
  }
  return flags;
}

function isFeatureEnabled(name) {
  return cachedFeatureFlags[name] === true;
}

/** Has the user (or a release checklist) stored a value for this flag at all? */
function hasStoredFeatureFlag(name) {
  return typeof cachedStoredFeatureFlags?.[name] === 'boolean';
}

function ensureFeatureFlagsLoaded() {
  if (!_featureFlagsPromise) {
    _featureFlagsPromise = getStorageOrDefault(StorageKeys.FEATURE_FLAGS, null)
      .then((stored) => {
        cachedFeatureFlags = normalizeFeatureFlags(stored);
        cachedStoredFeatureFlags = stored;
      })
      .catch((err) => {
        _featureFlagsPromise = null;
        throw err;
      });
  }
  return _featureFlagsPromise;
}

// Load config from storage with fallback to defaults
async function loadConfig() {
  const stored = await getStorageBulk([
    StorageKeys.BLOOM_FILL_THRESHOLD,
  ]).catch(() => ({}));

  if (typeof stored[StorageKeys.BLOOM_FILL_THRESHOLD] === 'number') {
    CONFIG.BLOOM_FILL_THRESHOLD = stored[StorageKeys.BLOOM_FILL_THRESHOLD];
  }
}

let bundledRuleDataVersionPromise = null;
let activeRuleDataVersion = null;

function getDefaultEnabledRulesets() {
  return {
    easylist: true,
    easyprivacy: true,
    annoyances: true,
    malware: true,
    'ubo-filters': true,
    'ubo-unbreak': true,
    'system-unbreak': true,
    'anti-adblock': true,
    'ubo-cookie-annoyances': true,
    'ubo-quick-fixes': true,
  };
}

function normalizeEnabledRulesetsMap(raw = {}) {
  const defaults = getDefaultEnabledRulesets();
  const normalized = { ...defaults };
  for (const listId of Object.keys(defaults)) {
    if (raw[listId] === false) normalized[listId] = false;
    else if (raw[listId] === true) normalized[listId] = true;
  }
  normalized['system-unbreak'] = true;
  return normalized;
}

function cloneFilterSource(source) {
  return {
    cosmetic: {
      generic: [...(source?.cosmetic?.generic || [])],
      domainSpecific: Object.fromEntries(
        Object.entries(source?.cosmetic?.domainSpecific || {}).map(([domain, selectors]) => [
          domain,
          [...(selectors || [])],
        ])
      ),
      exceptions: Object.fromEntries(
        Object.entries(source?.cosmetic?.exceptions || {}).map(([domain, selectors]) => [
          domain,
          [...(selectors || [])],
        ])
      ),
      genericExcludedDomains: [...(source?.cosmetic?.genericExcludedDomains || [])],
    },
    scriptlets: (source?.scriptlets || []).map((rule) => ({
      ...rule,
      domains: [...(rule.domains || [])],
      args: [...(rule.args || [])],
    })),
  };
}

function appendSelectorsByDomain(target, source = {}) {
  for (const [domain, selectors] of Object.entries(source)) {
    if (!target[domain]) target[domain] = [];
    target[domain].push(...(selectors || []).filter(
      (selector) => !shouldSkipDomainCosmeticSelector(domain, selector)
    ));
  }
}

function normalizeGeneratedDomain(domain) {
  return String(domain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
}

function dedupeGeneratedDomains(domains) {
  return [...new Set((domains || []).map(normalizeGeneratedDomain).filter(Boolean))];
}

function collectGenericCosmeticExcludedDomains(sources) {
  return dedupeGeneratedDomains(
    (sources || []).flatMap((source) => source?.cosmetic?.genericExcludedDomains || [])
  );
}

function dedupeScriptlets(rules) {
  const seen = new Set();
  return (rules || []).filter((rule) => {
    const key = `${rule.name}|${(rule.domains || []).join(',')}|${(rule.args || []).join('\u0001')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildSourceBundleFromParsed(parsed) {
  const cosmetic = {
    generic: [],
    domainSpecific: {},
    exceptions: {},
    genericExcludedDomains: dedupeGeneratedDomains(parsed?.genericCosmeticExceptionDomains),
  };

  const addException = (domain, selector) => {
    if (!cosmetic.exceptions[domain]) cosmetic.exceptions[domain] = [];
    cosmetic.exceptions[domain].push(selector);
  };

  for (const rule of parsed?.cosmeticRules || []) {
    if (!rule?.selector) continue;

    // `~domain` exclusions ride the existing per-domain exception map: lookup
    // already gathers exceptions across the ancestor walk and subtracts them,
    // which is precisely what an exclusion means. Mirrors the build-time
    // builder in scripts/build-rules.mjs — the two must agree.
    const excluded = rule.excludedDomains || [];

    if (rule.domains.length === 0) {
      if (!rule.exception) {
        cosmetic.generic.push(rule.selector);
        for (const domain of excluded) addException(domain, rule.selector);
      }
      continue;
    }

    for (const domain of rule.domains) {
      if (shouldSkipDomainCosmeticSelector(domain, rule.selector)) continue;
      if (rule.exception) {
        addException(domain, rule.selector);
      } else {
        if (!cosmetic.domainSpecific[domain]) cosmetic.domainSpecific[domain] = [];
        cosmetic.domainSpecific[domain].push(rule.selector);
      }
    }

    if (!rule.exception) {
      for (const domain of excluded) addException(domain, rule.selector);
    }
  }

  cosmetic.generic = [...new Set(cosmetic.generic)];
  for (const [domain, selectors] of Object.entries(cosmetic.domainSpecific)) {
    cosmetic.domainSpecific[domain] = [...new Set(selectors)];
  }
  for (const [domain, selectors] of Object.entries(cosmetic.exceptions)) {
    cosmetic.exceptions[domain] = [...new Set(selectors)];
  }

  return {
    cosmetic,
    scriptlets: applyScriptletExceptions(
      dedupeScriptlets(parsed?.scriptletRules || []),
      parsed?.scriptletExceptions,
    ),
  };
}

function mergeFilterSources(listSources) {
  const mergedCosmetic = cloneFilterSource(CORE_FILTER_SOURCE).cosmetic;
  const mergedScriptlets = [...CORE_FILTER_SOURCE.scriptlets];

  for (const source of listSources) {
    mergedCosmetic.generic.push(...(source?.cosmetic?.generic || []));
    appendSelectorsByDomain(mergedCosmetic.domainSpecific, source?.cosmetic?.domainSpecific);
    appendSelectorsByDomain(mergedCosmetic.exceptions, source?.cosmetic?.exceptions);
    mergedCosmetic.genericExcludedDomains.push(...(source?.cosmetic?.genericExcludedDomains || []));
    mergedScriptlets.push(...(source?.scriptlets || []));
  }

  const generic = [...new Set((mergedCosmetic.generic || []).filter(Boolean))];
  const genericSet = new Set(generic);
  const domainSpecific = {};

  for (const [domain, selectors] of Object.entries(mergedCosmetic.domainSpecific || {})) {
    const deduped = [...new Set((selectors || []).filter((selector) => selector && !genericSet.has(selector)))];
    if (deduped.length > 0) {
      domainSpecific[domain] = deduped;
    }
  }

  for (const [domain, selectors] of Object.entries(mergedCosmetic.exceptions || {})) {
    if (!domainSpecific[domain]) domainSpecific[domain] = [];
    const seen = new Set(domainSpecific[domain]);
    for (const selector of selectors || []) {
      const prefixed = '__exception__' + selector;
      if (!seen.has(prefixed)) {
        seen.add(prefixed);
        domainSpecific[domain].push(prefixed);
      }
    }
  }

  Object.keys(domainSpecific).forEach((domain) => {
    if (domainSpecific[domain].length === 0) delete domainSpecific[domain];
  });

  return {
    cosmetic: {
      generic,
      domainSpecific,
      genericExcludedDomains: dedupeGeneratedDomains(mergedCosmetic.genericExcludedDomains),
    },
    scriptlets: dedupeScriptlets(mergedScriptlets),
  };
}

function foldDomainExceptionsIntoRules(domainSpecific = {}, exceptions = {}) {
  const merged = {};

  for (const [domain, selectors] of Object.entries(domainSpecific || {})) {
    const deduped = [...new Set((selectors || []).filter(
      (selector) => selector && !shouldSkipDomainCosmeticSelector(domain, selector)
    ))];
    if (deduped.length > 0) merged[domain] = deduped;
  }

  for (const [domain, selectors] of Object.entries(exceptions || {})) {
    if (!merged[domain]) merged[domain] = [];
    const seen = new Set(merged[domain]);
    for (const selector of selectors || []) {
      if (!selector) continue;
      const prefixed = '__exception__' + selector;
      if (seen.has(prefixed)) continue;
      seen.add(prefixed);
      merged[domain].push(prefixed);
    }
  }

  return merged;
}

function hashString(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `rv${RULE_DATA_SCHEMA_VERSION}-${(hash >>> 0).toString(16)}`;
}

/**
 * The version of the rule data this build carries: the schema number, the
 * built-in source, the selector denylist and the packaged filter sources.
 * `ensureRuleDataReady` compares it with the stored stamp on every worker
 * start, before the worker can answer a page.
 *
 * The packaged sources enter it as their digest, the SHA-256 of
 * rules/filter-sources.json, and as nothing else. The rules build writes that
 * digest beside the file, and reading it is what a start normally costs:
 * fetching, parsing, re-serialising and hashing the sources themselves (7 MB
 * in a release) took 40 ms of a 43 ms start. When the record cannot be read
 * the worker takes the digest from the sources' bytes, which is the same
 * value by construction. So one package has one version however its digest
 * was come by: a record whose read failed once is not an update, and neither
 * is a package built without one.
 *
 * Rejects when the sources cannot be read either. There is then no version,
 * and a start without one changes nothing (`runRuleDataReadyPass`).
 */
async function computeBundledRuleDataVersion() {
  if (!bundledRuleDataVersionPromise) {
    bundledRuleDataVersionPromise = (async () => {
      const packagedDigest = (await loadPackagedSourcesDigest()) ?? (await digestPackagedSources());
      return hashString(JSON.stringify({
        schema: RULE_DATA_SCHEMA_VERSION,
        core: CORE_FILTER_SOURCE,
        cosmeticSelectorDenylist: COSMETIC_SELECTOR_DENYLIST,
        packagedDigest,
      }));
    })().catch((err) => {
      bundledRuleDataVersionPromise = null;
      throw err;
    });
  }
  return bundledRuleDataVersionPromise;
}

// The procedural operator list, `isProceduralSelector` and the native
// functional pseudo-class allowlist come from src/shared/proc-ops.js (§3.2,
// 2026-09): this file used to keep a hand-copied list that drifted (`others`
// and the `-abp-*` aliases were missing), so on the WASM-down path those
// selectors passed the CSS gate as "CSS" and were emitted as declarations no
// browser matches. `tests/wasm-parity.test.mjs` pins the shared list equal to
// the Rust core's `PROC_OP_NAMES`.

/**
 * Depth-aware scan for the first procedural operator in a selector string.
 */
/**
 * §7.5 — a selector whose argument never closed. The engine returns this and
 * the plan is dropped; the worker used to slice anyway, which turned
 * `div:has-text(Ad` into `:has-text(A)` — a different, perfectly valid rule
 * (§5.20). Both copies run on the WASM-down path, so they have to agree.
 */
const MALFORMED = Symbol('malformed-procedural-selector');

/**
 * Build a css plan step, recording how the fragment attaches to the element
 * the previous step produced (§4.12) — the engine's `makeCssStep`, which its
 * executor already reads (`step.kind`). Plans built here carried no `kind` at
 * all, so every continuation fell into the executor's compound branch and
 * `div:has-text(x) span` matched a div that was itself a span.
 */
function makeCssStep(rawSelector) {
  const trimmed = rawSelector.trim();
  let kind = 'compound';
  if (trimmed.startsWith('>')) kind = 'child';
  else if (/^[+~]/.test(trimmed)) kind = 'sibling';
  else if (/^\s/.test(rawSelector)) kind = 'descendant';
  return { type: 'css', kind, selector: trimmed };
}

function extractFirstOp(selector) {
  let depth = 0;

  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth--; continue; }
    if (ch !== ':' || depth !== 0) continue;

    for (const op of PROC_OPS) {
      // Case-insensitive, like `isProceduralSelector`, the engine and the Rust
      // matcher: `DIV:Has-Text(x)` must plan here too, not fall through as
      // CSS the gate then refuses (§3.2).
      const argStart = i + 1 + op.length + 1; // skip ':op('
      if (selector.slice(i + 1, argStart).toLowerCase() === op + '(') {
        const base = selector.slice(0, i).trimEnd();

        let d = 1, j = argStart;
        while (j < selector.length && d > 0) {
          if (selector[j] === '(') d++;
          else if (selector[j] === ')') d--;
          j++;
        }

        // §7.5 — the argument never closed. Slicing anyway silently drops the
        // last character and ships a different rule; fail closed instead.
        if (d > 0) return MALFORMED;

        const arg = selector.slice(argStart, j - 1);
        // §7.5/§4.12 — raw: the leading whitespace (or lack of it) is what
        // distinguishes a descendant continuation from a compound one.
        const rest = selector.slice(j);
        return { base, op, arg, rest };
      }
    }
  }

  const nativePseudos = [':has(', ':not(', ':is(', ':where('];
  for (const pseudo of nativePseudos) {
    const idx = selector.indexOf(pseudo);
    if (idx !== -1) {
      let d = 1, j = idx + pseudo.length;
      while (j < selector.length && d > 0) {
        if (selector[j] === '(') d++;
        else if (selector[j] === ')') d--;
        j++;
      }
      if (d > 0) return MALFORMED; // unterminated `:has(` etc. — §7.5
      const inner = selector.slice(idx + pseudo.length, j - 1);
      if (isProceduralSelector(inner)) {
        const base = selector.slice(0, idx).trimEnd();
        const op = pseudo.slice(1, -1);
        const arg = inner;
        const rest = selector.slice(j); // raw — §7.5/§4.12, see above
        return { base, op, arg, rest };
      }
    }
  }

  return null;
}

/**
 * Pre-parses a procedural selector into an execution plan.
 */
function parseProceduralPlan(selector) {
  const plan = [];
  let remaining = selector;

  while (remaining && remaining.trim()) {
    const firstOp = extractFirstOp(remaining);
    // §7.5 — one malformed step drops the whole rule, like the engine.
    if (firstOp === MALFORMED) return null;
    if (!firstOp) {
      plan.push(makeCssStep(remaining));
      break;
    }

    if (firstOp.base) {
      plan.push(makeCssStep(firstOp.base));
    }
    
    // Canonical uBO name, like the engine's planner: `:-abp-has()` plans as
    // `has`, so every step is one `_applyOp` implements.
    plan.push({ type: 'op', op: PROC_OP_ALIASES[firstOp.op] ?? firstOp.op, arg: firstOp.arg });
    remaining = firstOp.rest;
  }
  
  return plan;
}


// DNR rule ID ranges (avoid collisions between categories)
const DNR_USER_RULES_START = 900_000;
const DNR_ALLOWLIST_START = 990_000;

// ---------------------------------------------------------------------------
// DNR priority bands. One scale is shared by static rules, dynamic user-filter
// rules and the runtime rules this worker writes, with ties broken by action
// precedence (allow > block > redirect) rather than by ruleset — so every
// producer has to agree on the numbers.
//
//   1..6      static + user filters (DNR_PRIORITY in scripts/build-rules.mjs
//             and compile_user_filters in wasm-core/src/lib.rs)
//   100       this worker's privacy/header rules (§5.31)
//   1000/1100 hand-maintained system-unbreak allows/blocks
//   100000    the user allowlist (§4.5)
// ---------------------------------------------------------------------------

/**
 * §4.2 — bands for the JS user-filter fallback compiler
 * (`parseSimpleNetworkRule`). These MUST equal `DNR_PRIORITY` in
 * scripts/build-rules.mjs: a user's plain block competes directly with a
 * list's plain allow, and any disagreement inverts the result across the seam.
 * The fallback expresses no `$important`, so only the two plain bands appear.
 */
const DNR_USER_FILTER_PRIORITY = {
  BLOCK: 1,
  ALLOW: 3,
};

/**
 * §4.5 — the user allowlist must outrank every shipped rule, including the
 * hand-maintained `system-unbreak` blocks at 1100. "Trust this site" that
 * loses to a shipped block is a control that silently does not work.
 */
const DNR_ALLOWLIST_PRIORITY = 100_000;

/**
 * §5.31 — privacy/header hardening sits in its own band above the static
 * range: a filter-list exception says "don't ad-block this site", not "stop
 * stripping Referer and spoofing my User-Agent here". Still below the
 * allowlist, which is the user's own explicit opt-out.
 */
const DNR_PRIVACY_PRIORITY = 100;

function classifyAndPlanSelectors(selectors) {
  const cleanSelectors = selectors
    .filter((selector) => typeof selector === 'string')
    .map((selector) => selector.trim())
    .filter(Boolean);

  if (wasmReady) {
    try {
      return JSON.parse(plan_selector_rules_json(JSON.stringify(cleanSelectors)));
    } catch (err) {
      console.error('[Nullify] WASM selector planning failed:', err);
    }
  }

  const cssSelectors = [];
  const proceduralRules = [];
  for (const selector of cleanSelectors) {
    if (isProceduralSelector(selector)) {
      // §7.5 — a malformed selector yields no plan at all; drop the rule
      // rather than ship `plan: null` or a truncated parse of it.
      const plan = parseProceduralPlan(selector);
      if (plan) proceduralRules.push({ selector, plan });
    } else {
      cssSelectors.push(selector);
    }
  }

  return { cssSelectors, proceduralRules };
}

function hasBalancedSelectorDelimiters(selector) {
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote = null;
  let escaped = false;

  for (const ch of selector) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === '\'') {
      quote = ch;
    } else if (ch === '[') {
      // Nested attribute selectors are invalid unless the inner bracket is quoted.
      if (bracketDepth > 0) return false;
      bracketDepth++;
    } else if (ch === ']') {
      if (bracketDepth === 0) return false;
      bracketDepth--;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      if (parenDepth === 0) return false;
      parenDepth--;
    } else if (ch === '{' || ch === '}') {
      return false;
    }
  }

  return !quote && bracketDepth === 0 && parenDepth === 0;
}

// Mirrors the Rust `KNOWN_PSEUDO_ELEMENTS` / `starts_with_ident_char`.
const KNOWN_PSEUDO_ELEMENTS = [
  '::before', '::after', '::first-line', '::first-letter',
  '::selection', '::backdrop', '::placeholder', '::marker',
  '::cue', '::slotted', '::part', '::file-selector-button',
];

/**
 * True when `ch` can continue a CSS identifier, i.e. would make a preceding
 * pseudo-element name a *different*, unknown name: ASCII alphanumerics, `-`,
 * `_`, an escape, and any non-ASCII character (CSS idents admit U+0080+).
 */
function isIdentChar(ch) {
  return ch !== undefined && ch !== '' && (/[A-Za-z0-9_\-\\]/.test(ch) || ch.charCodeAt(0) > 0x7f);
}

function hasInvalidUniversalUsage(selector) {
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote = null;
  let escaped = false;
  // The character immediately preceding the current one, unfiltered — needed
  // to tell the second colon of a `::` pair from a pseudo-class colon.
  let prev = null;

  for (let i = 0; i < selector.length; i++) {
    const ch = selector.charAt(i);
    const prevChar = prev;
    prev = ch;

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      continue;
    }
    if (ch === ']') {
      bracketDepth--;
      if (bracketDepth < 0) return true;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      parenDepth--;
      if (parenDepth < 0) return true;
      continue;
    }

    if (ch === '*' && bracketDepth === 0 && parenDepth === 0) {
      // §7.5 — `*` continues an identifier only when it IMMEDIATELY follows
      // one, which is the rule Rust uses (2026-08 §4.35). Walking back past
      // whitespace read `div *` — an ordinary descendant universal — as
      // `div*` and refused it, so every list rule using one was dropped on
      // the WASM-down path.
      const prev = i > 0 ? selector.charAt(i - 1) : null;
      if (prev && /[A-Za-z0-9_\-)\]]/.test(prev)) {
        return true;
      }

      // Validate what follows * — reject malformed selectors
      let next = null;
      for (let j = i + 1; j < selector.length; j++) {
        const nc = selector.charAt(j);
        if (!/\s/.test(nc)) {
          next = nc;
          break;
        }
      }
      if (next && !/[A-Za-z0-9#.\[:>+~,]/.test(next)) {
        return true;
      }
    }

    // Pseudo-element safety: reject a double colon followed by an unknown
    // pseudo-element. A bare prefix match is not a match: `::before2` and
    // `::first-line-x` start with a known name yet name a pseudo-element that
    // does not exist, so the browser discards the declaration. Require the
    // character after the name to be one that cannot continue an identifier
    // (`(` for `::part(x)`, a combinator, a comma, `[`/`:`, or end of input).
    // Names are ASCII case-insensitive: `::BEFORE` is valid CSS. Mirrors the
    // Rust gate exactly (§3.2).
    if (ch === ':' && selector.charAt(i + 1) === ':') {
      const rest = selector.slice(i);
      const known = KNOWN_PSEUDO_ELEMENTS.some((p) =>
        rest.length >= p.length &&
        rest.slice(0, p.length).toLowerCase() === p &&
        !isIdentChar(rest.charAt(p.length))
      );
      if (!known) {
        return true; // Unknown pseudo-element — could be bypass attempt
      }
      continue;
    }

    // Pseudo-class safety (§3.2): a single-colon *functional* pseudo-class
    // must be one a browser knows. `div:others(.x)` — a uBO operator missing
    // from this file's old hand-copied list — passed here as if it were CSS
    // and was emitted; with the Rust joiner it was joined with up to 149
    // legitimate selectors and the browser discarded the whole declaration.
    //
    // Outside brackets and quotes only (`[data-x=":bogus("]` is data), at ANY
    // paren depth (`:not(:bogus(x))` is as invalid as `:bogus(x)`), and never
    // the second colon of a `::` pair. Procedural operators never reach this
    // function (the caller checks isProceduralSelector first), so their names
    // are absent from the allowlist by design. Non-functional pseudo-classes
    // (`:hover`) are not gated — accepted residual.
    if (ch === ':' && bracketDepth === 0 && prevChar !== ':') {
      // Identifier: `[A-Za-z_-][A-Za-z0-9_-]*`.
      let j = i + 1;
      while (j < selector.length) {
        const c = selector.charAt(j);
        const ident = /[A-Za-z_\-]/.test(c) || (j > i + 1 && /[0-9]/.test(c));
        if (!ident) break;
        j++;
      }
      if (j === i + 1) continue;
      if (selector.charAt(j) === '(') {
        const name = selector.slice(i + 1, j).toLowerCase();
        if (!NATIVE_FUNCTIONAL_PSEUDO_CLASSES.has(name)) {
          return true;
        }
      }
    }
  }

  return false;
}

function isSafeCssSelector(selector) {
  if (typeof selector !== 'string') return false;
  const trimmed = selector.trim();
  // Code review R2 — a `/*` opens a comment that swallows every rule after it
  // in the sheet (the next hide, the exception CSS). Mirrors is_css_safe_selector.
  return !!trimmed &&
    !trimmed.includes('/*') &&
    !trimmed.includes('{') &&
    !trimmed.includes('}') &&
    !trimmed.includes(';') &&
    !isProceduralSelector(trimmed) &&
    hasBalancedSelectorDelimiters(trimmed) &&
    !hasInvalidUniversalUsage(trimmed) &&
    // Whatever the checks above let through, what is written into a sheet
    // must end where it says it ends (see `writableSelectors`).
    isSelfContainedSelector(trimmed);
}

/**
 * The selectors of `list` that may be handed to a CSS builder: every
 * procedural one (those go to the engine, not into a sheet), and every plain
 * one that is self-contained as a rule's selector
 * (src/shared/css-self-contained.js).
 *
 * The builders join up to 150 selectors into one rule and the rules into one
 * sheet, and their own gate, here and in the Rust core, balanced brackets and
 * quotes without reading the text as a style sheet is read. A selector with a
 * form feed inside a quoted attribute value passed it: to a browser the
 * string ends at the form feed, and the quote meant to close it opens one
 * that runs to the end of the sheet. A selector that ended in a backslash
 * escaped the comma or the brace written after it. Either cost the page every
 * rule that followed, and nothing said so.
 *
 * Checked here, before either builder, so that both paths write the same
 * sheets. A selector that is refused costs its own rule and nothing else.
 * Every selector in the vendored lists passes
 * (src/shared/css-self-contained.test.mjs), so the sheets built from them
 * are byte for byte what they were. Returns `list` itself when nothing is
 * refused.
 */
function writableSelectors(list) {
  if (!Array.isArray(list)) return [];
  const kept = list.filter((selector) => typeof selector !== 'string'
    || isProceduralSelector(selector)
    || isSelfContainedSelector(selector.trim()));
  return kept.length === list.length ? list : kept;
}

function buildCssFromSelectorList(selectors, declarations) {
  const uniqueSelectors = [...new Set(
    (selectors || [])
      .filter((selector) => isSafeCssSelector(selector))
      .map((selector) => selector.trim())
  )];

  return uniqueSelectors
    .map((selector) => `${selector} { ${declarations} }`)
    .join('\n');
}

// Test-only seam (see tests/sw-harness), like _compileUserFiltersOverride:
// lets the harness run the real `build_page_bundle`, which never initializes
// in Node. Never set in production.
let _pageBundleBuilderOverride = null;
// Same, for `build_css_from_selectors`: the path WASM takes when it is ready
// but `build_page_bundle` throws.
let _cssBuilderOverride = null;

/**
 * `cssChunkSize` is how many CSS selectors share one rule. A browser drops a
 * whole rule for one selector it cannot parse, so selectors that must not
 * void each other are built at 1 (PICKER-2026-09 SW3).
 */
/**
 * An exception (`site#@#selector`, a `~site` exclusion, a user `#@#`) is
 * honored by leaving the selector OUT of the hide CSS — never by a rule that
 * un-hides it (REVIEW-2026-12 Y1/C1). The previous design injected
 * `selector { display: revert !important }` from the USER origin. `revert`
 * there does not mean "ignore our hide rule"; it rolls the property back to
 * the user-agent default and discards the *site's own* CSS along with ours.
 * On YouTube that forced the player's ad container (`.video-ads`, hidden by
 * YouTube's stylesheet whenever no ad is playing) to `display:block`, which
 * the shield then read as a running ad. `exceptionCss` is kept in the bundle
 * shape, always empty; `rules.exceptions` still reaches the procedural engine.
 */
function buildPageBundle(givenRules, cssChunkSize = 150) {
  const rawRules = {
    generic: writableSelectors(givenRules.generic),
    domainSpecific: writableSelectors(givenRules.domainSpecific),
    exceptions: givenRules.exceptions,
  };
  const buildWithWasm = _pageBundleBuilderOverride || (wasmReady ? build_page_bundle : null);
  if (buildWithWasm) {
    try {
      const bundle = buildWithWasm(
        rawRules.generic,
        rawRules.domainSpecific,
        rawRules.exceptions || [],
        cssChunkSize
      );
      // The core still computes a `revert` sheet for the exception list; it is
      // never applied. The subtraction inside it is what honors an exception.
      if (bundle && typeof bundle === 'object') bundle.exceptionCss = '';
      return bundle;
    } catch (err) {
      console.error('[Nullify] WASM page bundle build failed:', err);
    }
  }

  const exceptions = [...new Set(
    (rawRules.exceptions || [])
      .filter((selector) => isSafeCssSelector(selector))
      .map((selector) => selector.trim())
  )];
  const exceptionSet = new Set(exceptions);
  const activeSelectors = [
    ...(rawRules.generic || []),
    ...(rawRules.domainSpecific || []),
  ].filter((selector) => typeof selector === 'string' && selector.trim() && !exceptionSet.has(selector));

  const planned = classifyAndPlanSelectors(activeSelectors.filter((selector) => isProceduralSelector(selector) || isSafeCssSelector(selector)));
  const proceduralRules = planned.proceduralRules || [];
  const cssSelectors = planned.cssSelectors || [];

  const rules = {
    generic: [],
    domainSpecific: proceduralRules,
    exceptions,
  };

  const buildCssWithWasm = _cssBuilderOverride || (wasmReady ? build_css_from_selectors : null);
  const cssText = cssSelectors.length > 0
    ? (buildCssWithWasm
        ? buildCssWithWasm(cssSelectors.join('\n'), '', cssChunkSize)
        : buildCssFromSelectorList(cssSelectors, 'display: none !important; visibility: hidden !important;'))
    : '';

  let cosmeticRulesBinary = null;
  if (wasmReady) {
    try {
      cosmeticRulesBinary = serialize_rules_to_binary_from_json(
        JSON.stringify([]),
        JSON.stringify(proceduralRules.map((rule) => JSON.stringify(rule))),
        JSON.stringify(exceptions)
      );
    } catch (err) {
      console.error('[Nullify] WASM page bundle serialization failed:', err);
    }
  }

  return {
    rules,
    cssText,
    exceptionCss: '',
    cosmeticRulesBinary,
  };
}

const EXCEPTION_RULE_PREFIX = '__exception__';

/**
 * Every selector that some page excepts: list `#@#` rules and `~domain`
 * exclusions (both stored as `__exception__`-prefixed entries in the per-domain
 * rule map) plus the user's own exceptions.
 */
function collectExceptionSelectors(domainRuleMap, userCosmeticRules) {
  const selectors = new Set();
  const add = (selector) => {
    if (typeof selector === 'string' && selector.trim()) selectors.add(selector.trim());
  };
  for (const rules of Object.values(domainRuleMap || {})) {
    for (const rule of rules || []) {
      if (typeof rule === 'string' && rule.startsWith(EXCEPTION_RULE_PREFIX)) {
        add(rule.slice(EXCEPTION_RULE_PREFIX.length));
      }
    }
  }
  for (const selector of userCosmeticRules?.genericExceptions || []) add(selector);
  for (const list of Object.values(userCosmeticRules?.domainExceptions || {})) {
    for (const selector of list || []) add(selector);
  }
  return selectors;
}

/** The user's exception selectors, in a stable order, for change detection. */
function userExceptionSelectorList(userCosmeticRules) {
  return [...collectExceptionSelectors(null, userCosmeticRules)].sort();
}

/**
 * Split the generic selectors into the shared sheet and the "exception-prone"
 * remainder, build the shared sheet, and persist both.
 *
 * The shared generic sheet is one stylesheet inserted into every page, so a
 * selector in it cannot be left out for one site. Any generic selector that
 * some site excepts is therefore removed from it here and handed to
 * `getCosmeticBundleForPage`, which adds it to each page's own CSS unless that
 * page excepts it. With the vendored lists that is a few hundred of ~13,900
 * generic selectors, so every page bundle carries them.
 *
 * The user's exceptions are part of the split, and the list of them the split
 * was computed with is stored alongside it: `_applyUserFiltersNow` compares
 * against that to decide whether an edit needs the split redone.
 */
async function publishGenericCosmetics(genericSelectors, domainRuleMap) {
  // Lenient: an unreadable user-rule store only means the user's exceptions
  // are not part of this split; the next user-filter apply redoes it.
  const userCosmeticRules = await getStorageOrDefault(StorageKeys.USER_COSMETIC_RULES, {});
  const excepted = collectExceptionSelectors(domainRuleMap, userCosmeticRules);

  const shared = [];
  const exceptionProne = [];
  for (const selector of genericSelectors || []) {
    if (typeof selector !== 'string') continue;
    (excepted.has(selector.trim()) ? exceptionProne : shared).push(selector);
  }

  const genericBundle = buildPageBundle({ generic: shared, domainSpecific: [], exceptions: [] });
  cachedGenericCss = genericBundle.cssText || null;
  cachedGenericProceduralRules = genericBundle.rules?.domainSpecific || [];
  cachedGenericExceptionProne = exceptionProne;

  await Promise.all([
    setStorage(StorageKeys.GENERIC_CSS, cachedGenericCss || ''),
    setStorage(StorageKeys.GENERIC_PROCEDURAL_RULES, cachedGenericProceduralRules),
    setStorage(StorageKeys.GENERIC_EXCEPTION_PRONE, {
      selectors: exceptionProne,
      userExceptions: userExceptionSelectorList(userCosmeticRules),
    }),
  ]);
}

function normalizeStoredBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') return null;
  // `declarativeStyleRules` — the bundle's second set of rules has a binary
  // copy of its own, stored the same way.
  if (bundle.sheet && typeof bundle.sheet === 'object') {
    const sheet = normalizeStoredBundle(bundle.sheet);
    if (sheet !== bundle.sheet) return normalizeStoredBundle({ ...bundle, sheet });
  }

  if (bundle.cosmeticRulesBinary instanceof Uint8Array || bundle.cosmeticRulesBinary == null) {
    return bundle;
  }
  if (bundle.cosmeticRulesBinary instanceof ArrayBuffer) {
    return {
      ...bundle,
      cosmeticRulesBinary: new Uint8Array(bundle.cosmeticRulesBinary),
    };
  }
  if (Array.isArray(bundle.cosmeticRulesBinary)) {
    return {
      ...bundle,
      cosmeticRulesBinary: new Uint8Array(bundle.cosmeticRulesBinary),
    };
  }
  return bundle;
}

async function loadPackagedFilterSources() {
  try {
    const url = chrome.runtime.getURL('rules/filter-sources.json');
    return await (await fetch(url)).json();
  } catch {
    return null;
  }
}

// SHA-256 as lowercase hex: the only thing `loadPackagedSourcesDigest` believes.
const PACKAGED_SOURCES_DIGEST_SHAPE = /^[0-9a-f]{64}$/;

/**
 * The digest of rules/filter-sources.json, from the record the rules build
 * writes beside it (`writeFilterSourcesVersion` in scripts/build-rules.mjs).
 * A hundred bytes, read instead of the file they describe.
 *
 * @returns {Promise<string|null>} null when the record cannot be read or does
 *   not hold a digest. A file that is missing and a read that failed look
 *   alike from here, so null says nothing about the package: the caller takes
 *   the same digest from the sources (`digestPackagedSources`).
 */
async function loadPackagedSourcesDigest() {
  try {
    const url = chrome.runtime.getURL('rules/filter-sources.version.json');
    const response = await fetch(url);
    if (response?.ok === false) return null;
    const digest = (await response.json())?.sha256;
    return typeof digest === 'string' && PACKAGED_SOURCES_DIGEST_SHAPE.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

/**
 * The SHA-256 of rules/filter-sources.json as it is packaged, as lowercase
 * hex: what the record beside it holds, taken from the file itself. The bytes
 * are hashed as they are fetched and never parsed.
 *
 * Rejects when the file cannot be read: without its sources nothing can be
 * said about the package, and "no sources" must not pass for a package of its
 * own with a version of its own.
 *
 * @returns {Promise<string>}
 */
async function digestPackagedSources() {
  const response = await fetch(chrome.runtime.getURL('rules/filter-sources.json'));
  if (response?.ok === false) throw new Error('rules/filter-sources.json could not be read');
  const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// §4.5 (REVIEW-2026-09, A2a; flag `refreshCadenceV2`) — per-list refresh
// metadata in StorageKeys.FILTER_LISTS_META:
//   `{[listId]: {fetchedAt, expiresMinutes, schemaVersion}}`
// `expiresMinutes` is the list's own `! Expires:` header (null when absent),
// clamped both ways when consumed so `Expires: 7 days` still refreshes daily
// and `Expires: 1 hour` does not hammer the mirror. `schemaVersion` records
// which parser produced the stored copy, so a bundle from the previous
// release's engine never survives a schema bump (see ensureRuleDataReady).
// ---------------------------------------------------------------------------

function clampExpiresMinutes(expiresMinutes) {
  const declared = Number.isFinite(expiresMinutes) && expiresMinutes > 0
    ? expiresMinutes
    : CONFIG.FILTER_UPDATE_INTERVAL_MINUTES;
  return Math.min(
    CONFIG.FILTER_UPDATE_INTERVAL_MINUTES,
    Math.max(CONFIG.FILTER_EXPIRES_FLOOR_MINUTES, declared)
  );
}

/**
 * The stored per-list meta (`{}` when never written), or `null` when the read
 * failed. §3.1: it feeds a write, so a failed read must not degrade to "no
 * list has meta" — callers fall back to today's behavior instead (fetch
 * every list, packaged copy wins, write nothing).
 */
async function readFilterListsMeta() {
  let stored;
  try {
    stored = await getStorage(StorageKeys.FILTER_LISTS_META);
  } catch (err) {
    if (!(err instanceof StorageReadError)) throw err;
    reportError('filterListsMeta:storageRead', err);
    return null;
  }
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
}

/** Is this list's stored copy still inside its (clamped) Expires window? */
function isListWithinExpiresWindow(entry, now) {
  if (!entry || typeof entry.fetchedAt !== 'number') return false;
  // Meta from another schema describes a copy the update boot has replaced.
  if (entry.schemaVersion !== RULE_DATA_SCHEMA_VERSION) return false;
  return entry.fetchedAt + clampExpiresMinutes(entry.expiresMinutes) * 60_000 > now;
}

/** clamp(min over the remote lists of (expiresMinutes ?? 1440), 120, 1440). */
function filterUpdatePeriodMinutes(meta) {
  let shortest = CONFIG.FILTER_UPDATE_INTERVAL_MINUTES;
  for (const list of REFRESHABLE_FILTER_LISTS) {
    const declared = meta?.[list.id]?.expiresMinutes;
    if (Number.isFinite(declared) && declared > 0) shortest = Math.min(shortest, declared);
  }
  return clampExpiresMinutes(shortest);
}

/**
 * Refresh the remote lists. `force` (the options page's "Update All") ignores
 * each list's Expires window; the alarm passes false. Under the flag the
 * result also carries the merged meta (or `null` when it could not be read)
 * so the caller can re-derive the alarm period without a second read.
 */
async function fetchAndStoreRemoteFilterSources({ force = false } = {}) {
  const sourceBundles = {};
  let fetchedAny = false;
  // §5.3 — which lists actually refreshed, so CHECK_FILTER_UPDATES can name
  // them instead of claiming a blanket success.
  const updatedLists = [];
  const cadenceV2 = isFeatureEnabled('refreshCadenceV2');
  const meta = cadenceV2 ? await readFilterListsMeta() : null;
  const skippedFresh = [];
  const fetchedMeta = {};

  for (const list of REFRESHABLE_FILTER_LISTS) {
    if (meta && !force && isListWithinExpiresWindow(meta[list.id], Date.now())) {
      skippedFresh.push(list.id);
      continue;
    }
    try {
      log(`[AdBlock] Fetching ${list.id} source bundle...`);
      const text = await fetchAndExpand(list.url);
      const parsed = parseFilterList(text);
      const sourceBundle = wasmReady
        ? parse_filter_source(text)
        : buildSourceBundleFromParsed(parsed);
      if (sourceBundle?.cosmetic) {
        sourceBundle.cosmetic.genericExcludedDomains = dedupeGeneratedDomains([
          ...(sourceBundle.cosmetic.genericExcludedDomains || []),
          ...(parsed.genericCosmeticExceptionDomains || []),
        ]);
      }
      sourceBundles[list.id] = sourceBundle;
      updatedLists.push(list.id);
      fetchedAny = true;
      if (cadenceV2) {
        fetchedMeta[list.id] = {
          fetchedAt: Date.now(),
          expiresMinutes: parseExpiresHeader(text),
          schemaVersion: RULE_DATA_SCHEMA_VERSION,
        };
      }
    } catch (err) {
      console.error(`[AdBlock] Failed to fetch ${list.id}:`, err.message);
    }
  }

  if (!fetchedAny) return { updated: false, updatedLists: [], skippedFresh, meta };
  await db.putBulkFilterSources(sourceBundles);
  // Meta is written AFTER the sources it describes: a kill in between leaves
  // the new copy without meta, which only costs one extra fetch next time.
  // A failed meta read (null) writes nothing — the merge would be a
  // read-that-feeds-a-write over an unknown base (§3.1).
  let mergedMeta = meta;
  if (meta) {
    mergedMeta = { ...meta, ...fetchedMeta };
    await setStorage(StorageKeys.FILTER_LISTS_META, mergedMeta);
  }
  return { updated: true, updatedLists, skippedFresh, meta: mergedMeta };
}

// §3.2 — the active-index rebuild is a destructive clear followed by a
// repopulation spanning five IndexedDB transactions and three storage writes.
// Nothing in the persisted state distinguishes "rebuilt" from "cleared and
// then killed": `hasFilterSources()` stays true (the sources store is not
// cleared), the OLD bloom filter survives, and RULE_DATA_VERSION hashes the
// bundled sources, not the DB contents — so startup sees a healthy index and
// every cosmetic/scriptlet lookup silently returns nothing.
//
// The marker closes that gap: it is written BEFORE the clear and removed only
// after the last write, so any interruption anywhere in between leaves proof
// behind for the next startup.
const RULE_INDEX_STATE_KEY = 'ruleIndexState';
const RULE_INDEX_BUILDING = 'building';

/** True when a previous rebuild started and never finished. */
async function isRuleIndexInterrupted() {
  const marker = await getStorageOrDefault(RULE_INDEX_STATE_KEY, null);
  return marker?.state === RULE_INDEX_BUILDING;
}

async function rebuildActiveRuleIndexFromStoredSources() {
  // §7.4(b) — this read used to degrade to `{}`, and `{}` normalizes to
  // "every list on", so one transient fault silently rebuilt the index WITH
  // the lists the user had turned off and left them there until the next
  // rebuild. Chrome's own enabled set is the better answer: it is what the
  // user's last successful toggle actually applied.
  let storedEnabledRulesets;
  try {
    storedEnabledRulesets = (await getStorage(StorageKeys.ENABLED_RULESETS)) || {};
  } catch (err) {
    if (!(err instanceof StorageReadError)) throw err;
    reportError('ruleIndex:enabledRulesetsRead', err);
    storedEnabledRulesets = await getEffectiveEnabledRulesetsMap();
  }
  const enabledMap = normalizeEnabledRulesetsMap(storedEnabledRulesets);
  const storedSources = await db.getAllFilterSources();
  const sourceMap = new Map(storedSources.map((entry) => [entry.listId, entry]));
  const activeSources = REMOTE_FILTER_LIST_IDS
    .filter((listId) => enabledMap[listId] !== false)
    .map((listId) => sourceMap.get(listId))
    .filter(Boolean);
  const genericCosmeticExcludedDomains = collectGenericCosmeticExcludedDomains([
    CORE_FILTER_SOURCE,
    ...activeSources,
  ]);

  let compiled = null;
  if (wasmReady) {
    try {
      compiled = compile_active_filter_index(CORE_FILTER_SOURCE, activeSources, 100);
    } catch (err) {
      console.error('[Nullify] WASM active index compilation failed:', err);
    }
  }

  const merged = compiled || mergeFilterSources(activeSources);
  cachedGenericCosmeticExcludedDomains = genericCosmeticExcludedDomains;

  // §3.2 — mark the index dirty BEFORE the destructive clear. Everything from
  // here to the marker removal below is the window in which an SW kill, a
  // browser quit or a putBulk* quota rejection leaves an empty index behind.
  await setStorage(RULE_INDEX_STATE_KEY, {
    state: RULE_INDEX_BUILDING,
    version: activeRuleDataVersion || null,
  });

  await db.clearActiveRules();

  const bloomHosts = Array.isArray(compiled?.bloomHosts)
    ? compiled.bloomHosts
    : [
        ...Object.keys(merged.cosmetic.domainSpecific || {}),
        ...merged.scriptlets.flatMap((rule) => rule.domains || []),
        '',
      ];
  const totalDomains = Math.max(bloomHosts.length, 1);
  const newBloom = wasmReady
    ? new WasmBloom(Math.max(totalDomains * CONFIG.BLOOM_BITS_PER_ITEM, BLOOM_MIN_BITS), 4)
    : BloomFilter.forCapacity(totalDomains);

  await db.putBulkCosmeticRules(merged.cosmetic.domainSpecific || {});

  await db.putBulkScriptletRules(merged.scriptlets);
  for (const hostname of bloomHosts) {
    newBloom.add(hostname || '');
  }

  bloom = newBloom;

  // Bloom filter fill-ratio monitoring — rebuild with larger size if saturated
  if (wasmReady && typeof bloom.fill_ratio === 'function') {
    const ratio = bloom.fill_ratio();
    if (ratio > CONFIG.BLOOM_FILL_THRESHOLD) {
      console.warn(`[Nullify] Bloom filter saturated (fill ratio: ${ratio.toFixed(2)}). Rebuilding with 2x capacity...`);
      const largerBloom = new WasmBloom(Math.max(totalDomains * 20, BLOOM_MIN_BITS), 4);
      for (const hostname of bloomHosts) {
        largerBloom.add(hostname || '');
      }
      bloom = largerBloom;
      log(`[Nullify] Bloom filter rebuilt. New fill ratio: ${bloom.fill_ratio().toFixed(2)}`);
    }
  }

  let bloomData;
  if (wasmReady) {
    try {
      bloomData = bloom.serialize_to_json();
    } catch (err) {
      console.error('[Nullify] WASM bloom serialize failed:', err);
      bloomData = bloom.serialize(); // Fallback to JS serialization
    }
  } else {
    bloomData = bloom.serialize();
  }
  await setStorage(StorageKeys.BLOOM_FILTER, bloomData);

  await publishGenericCosmetics(
    merged.cosmetic.generic || [],
    merged.cosmetic.domainSpecific || {}
  );
  await setStorage(
    StorageKeys.GENERIC_COSMETIC_EXCLUDED_DOMAINS,
    cachedGenericCosmeticExcludedDomains
  );

  domainRulesCache.clear();
  _inFlightRules.clear();
  await db.clearPageBundles();

  // `docStartScriptlets` — the tables are a second copy of the scriptlet
  // index. Inside the same dirty window they are put on record as behind it
  // (one small write, and only when any are registered); compiling them is
  // started and not waited for. A worker stopped before this line leaves the
  // marker set, and the next start repairs the index and says so again; one
  // stopped after it finds the tables behind at its next start.
  await rebuildScriptletTables();

  // §3.2 — last statement: the index is now fully repopulated, so clear the
  // dirty marker. A rebuild that throws leaves it set on purpose, and the next
  // startup repairs the index.
  await setStorage(RULE_INDEX_STATE_KEY, null);
  return true;
}

// All active-index rebuilds are serialized through one in-flight chain (§5.3):
// concurrent rebuilds interleave their clear/repopulate phases, and a page
// bundle computed against half-cleared stores must not be persisted — the
// rebuild's final clearPageBundles() may already have run, and the version
// check would then accept the poisoned record indefinitely. The depth counter
// goes up at enqueue time so lookups started before the rebuild also skip
// persistence.
let _activeIndexRebuildChain = Promise.resolve();
let _activeIndexRebuildDepth = 0;
// §5.4 — monotonic counter bumped when a rebuild is queued AND when it
// releases. Any lookup that spans a rebuild boundary sees a different value at
// persist time than it captured at lookup start, which is what the live
// in-flight check could not detect: a lookup that *started* before the rebuild
// and *resolved* after it was computed against pre-clear state.
let _activeIndexRebuildGeneration = 0;

// How many writers of the scriptlet store have started and not finished: an
// index rebuild from the moment it is queued until its own promise settles,
// and the legacy ingest while it runs. This is not the depth counter above.
// The stall timer lets that one go for a rebuild that has hung, so that page
// bundles can be persisted again; a rebuild that hung may still be writing,
// and may still finish. One that never settles leaves this above zero for the
// worker's life, which costs what it always cost: the store is asked.
let _scriptletStoreWriters = 0;

// What `indexHasGenericScriptlets` last learnt of the index that is there
// now: `{ answer: Promise<boolean> }`, or null when nothing is known.
let _genericScriptletProbe = null;

/** A writer of the scriptlet store starts: nothing learnt of the store describes it any more. */
function scriptletStoreWriterStarted() {
  _scriptletStoreWriters += 1;
  _genericScriptletProbe = null;
}

function scriptletStoreWriterDone() {
  _scriptletStoreWriters -= 1;
}

function isActiveIndexRebuildInFlight() {
  return _activeIndexRebuildDepth > 0;
}

function currentRebuildGeneration() {
  return _activeIndexRebuildGeneration;
}

// ── How many rebuilds one request can cause ──────────────────────────────
// A rebuild that outlasts its limit stops holding the queue up (§5.4), so the
// next one starts beside it. Two rebuilds writing side by side can leave the
// store from one list and the filter from another, whichever way they
// interleave, and the only thing that mends that is a rebuild that runs alone.
// Such a repair must not be able to cause another, or a device on which every
// rebuild outlasts the limit rebuilds for as long as the worker lives, emptying
// the active rules and the page bundles each time. So:
//   - a rebuild is timed from the moment its body starts, not from when it
//     was queued: one that only waited behind a slow one is not slow;
//   - a repair is wanted when a rebuild ends that did not run alone, and is
//     no longer wanted once any rebuild has run alone from start to end;
//   - the repair is queued only when nothing is running and nothing is
//     waiting. It is then first in the queue, so its body starts alone, and
//     the only thing that can start beside it later is a rebuild asked for
//     from outside, after it;
//   - hence every repair is preceded by a request from outside that came
//     after the repair before it. That is also enforced, with a counter: a
//     repair uses up the requests made since the last one, and is not queued
//     when there were none.
// n requests therefore cause at most 2n rebuilds whatever the timings, and a
// request that nothing overlaps causes exactly one, however slow it is.

// The bodies that are running: `{ overlapped }`, true once another body has
// been running at the same time.
const _rebuildBodies = new Set();
// Rebuilds that are queued and whose body has not started.
let _rebuildsWaiting = 0;
// Two bodies have run side by side, and none has run alone since.
let _rebuildRepairWanted = false;
// Rebuilds asked for from outside the queue since the last repair was queued.
let _rebuildRequestsSinceRepair = 0;

function rebuildBodySettled(body) {
  _rebuildBodies.delete(body);
  // One that ran alone leaves the index as a single rebuild made it, whatever
  // went on before. One that did not may have written over another's work.
  _rebuildRepairWanted = body.overlapped;
  if (!_rebuildRepairWanted || _rebuildBodies.size > 0 || _rebuildsWaiting > 0) return;
  _rebuildRepairWanted = false;
  if (_rebuildRequestsSinceRepair === 0) {
    // By the reasoning above this cannot happen. If it does, the bound holds
    // and the index waits for the next request or the next worker.
    reportError('activeIndexRebuild:repairNotRepeated',
      new Error('rebuilds overlapped with no request since the last repair; not rebuilding again'));
    return;
  }
  _rebuildRequestsSinceRepair = 0;
  // Not waited for: nobody asked for this rebuild, and it reports its own end.
  void enqueueActiveIndexRebuild().catch((err) => reportError('activeIndexRebuild:afterOverlap', err));
}

function queueActiveIndexRebuild() {
  _rebuildRequestsSinceRepair += 1;
  return enqueueActiveIndexRebuild();
}

function enqueueActiveIndexRebuild() {
  _activeIndexRebuildDepth++;
  _activeIndexRebuildGeneration++;
  scriptletStoreWriterStarted();
  _rebuildsWaiting += 1;

  // The limit in force when the rebuild was asked for.
  const stallMs = CONFIG.ACTIVE_INDEX_REBUILD_STALL_MS;
  const body = { overlapped: false };
  let released = false;
  let stallTimer = null;
  const release = () => {
    if (released) return;
    released = true;
    if (stallTimer !== null) { clearTimeout(stallTimer); stallTimer = null; }
    _activeIndexRebuildDepth--;
    _activeIndexRebuildGeneration++;
  };
  let moveOn;
  const unstick = new Promise((resolve) => { moveOn = resolve; });

  const run = _activeIndexRebuildChain
    .catch(() => {})
    .then(() => {
      _rebuildsWaiting -= 1;
      if (_rebuildBodies.size > 0) {
        body.overlapped = true;
        for (const other of _rebuildBodies) other.overlapped = true;
      }
      _rebuildBodies.add(body);
      // §5.4 — the depth counter was decremented only in `.finally()`, so a
      // rebuild that never settles (a hung IndexedDB transaction) pinned it
      // above zero forever: page-bundle persistence stayed disabled and every
      // future queued rebuild sat behind a chain link that never resolved.
      // Time-box it, from here, where it starts.
      stallTimer = setTimeout(() => {
        stallTimer = null;
        reportError(
          'activeIndexRebuild:stalled',
          new Error(`active index rebuild exceeded ${stallMs}ms`)
        );
        release();
        moveOn();
      }, stallMs);
      // Node (test harness) only: a pending stall timer must not hold the
      // process open. `unref` does not exist on Chrome's numeric timer ids.
      stallTimer?.unref?.();
      return rebuildActiveRuleIndexFromStoredSources();
    })
    // Not in `release`: the stall timer calls that too, for a rebuild that
    // may still be writing.
    .finally(scriptletStoreWriterDone)
    .finally(release)
    .finally(() => rebuildBodySettled(body));

  // The chain advances on whichever comes first, so a stuck rebuild cannot
  // block the queue permanently either.
  _activeIndexRebuildChain = Promise.race([run.catch(() => {}), unstick]);
  return run;
}

async function ensureFilterSourcesReady() {
  if (await db.hasFilterSources()) return true;

  const packaged = await loadPackagedFilterSources();
  if (packaged && Object.keys(packaged).length > 0) {
    await db.putBulkFilterSources(packaged);
    return true;
  }

  // Nothing is stored, so every list is stale by definition.
  return (await fetchAndStoreRemoteFilterSources({ force: true })).updated;
}

/**
 * §4.5 (A2a) item 5 — an update boot used to `putBulkFilterSources(packaged)`
 * over every stored list, rolling each runtime refresh back to the release
 * snapshot. Keep a list's runtime copy only when its meta proves the copy is
 * from THIS schema and fresher than the packaged one (D2's `generatedAt`
 * stamp); everything else gets the packaged copy — an absent stamp or absent
 * meta means packaged wins, exactly as before. Meta describing a replaced copy
 * is dropped so the +1 min refresh the install handler arms fetches it again
 * instead of trusting a window that no longer describes what is stored.
 */
async function mergePackagedSourcesOnUpdate(packaged) {
  const meta = await readFilterListsMeta();
  const storedIds = new Set((await db.getAllFilterSources()).map((entry) => entry.listId));
  const toWrite = {};
  const kept = [];
  const replacedWithMeta = [];

  for (const [listId, source] of Object.entries(packaged)) {
    const entry = meta?.[listId];
    const generatedAt = Date.parse(source?.generatedAt);
    const keep = !!entry &&
      storedIds.has(listId) &&
      entry.schemaVersion === RULE_DATA_SCHEMA_VERSION &&
      typeof entry.fetchedAt === 'number' &&
      Number.isFinite(generatedAt) &&
      entry.fetchedAt > generatedAt;
    if (keep) {
      kept.push(listId);
    } else {
      toWrite[listId] = source;
      if (entry) replacedWithMeta.push(listId);
    }
  }

  if (Object.keys(toWrite).length > 0) {
    await db.putBulkFilterSources(toWrite);
  }
  if (kept.length > 0) {
    log(`[AdBlock] Update boot kept the fresher runtime copy of: ${kept.join(', ')}`);
  }
  if (meta && replacedWithMeta.length > 0) {
    const next = { ...meta };
    for (const listId of replacedWithMeta) delete next[listId];
    await setStorage(StorageKeys.FILTER_LISTS_META, next).catch((err) => {
      reportError('filterListsMeta:write', err);
    });
  }
}

// §5.2 (REVIEW-2026-09, A2c) — `onInstalled` and the module-load
// `startInitialization()` both run the pass below, and on a fresh install they
// interleave: both read an absent bloom filter before either writes one, so
// the full active-index rebuild ran TWICE for one install (two
// `ruleIndexState=building` writes). Memoize it for the worker's life, the
// shape `_criticalPromise` uses. A rejection clears the memo so the next
// caller retries rather than inheriting a failure; the lenient
// StorageReadError branch inside deliberately keeps its result for this SW
// life, which is what its own comment already promised.
let _ruleDataReadyPromise = null;

function ensureRuleDataReady() {
  if (!_ruleDataReadyPromise) {
    _ruleDataReadyPromise = runRuleDataReadyPass().catch((err) => {
      _ruleDataReadyPromise = null;
      throw err;
    });
  }
  return _ruleDataReadyPromise;
}

async function runRuleDataReadyPass() {
  // The flags gate the merge below, and this is the first consumer on every
  // boot path (stage 1 runs before refreshMemoryCache).
  await ensureFeatureFlagsLoaded();
  // §3.1 (REVIEW-2026-09) — BLOOM_FILTER only decides whether the derived
  // index is (re)built, which is idempotent, so a failed read may degrade to
  // "absent". RULE_DATA_VERSION feeds `putBulkFilterSources` — a destructive
  // rewrite of the stored sources — so an unknown version must not read as
  // "changed": report and leave the index alone for this SW life (the boot
  // continues; the next wake retries).
  // Stage 2 loads this same filter a moment from now (`loadBloomFilter`), so
  // what is read here is left for it, unless the filter was written while the
  // read was out (see `bloomReadAtStart`).
  const bloomReadOut = startReadingsWanted ? { out: true } : null;
  if (bloomReadOut) bloomReadAtStart = bloomReadOut;
  const existingBloom = await getStorageOrDefault(StorageKeys.BLOOM_FILTER, null);
  if (bloomReadOut && bloomReadAtStart === bloomReadOut) {
    bloomReadAtStart = existingBloom ? { data: existingBloom } : null;
  }
  let storedRuleDataVersion;
  try {
    storedRuleDataVersion = await getStorage(StorageKeys.RULE_DATA_VERSION);
  } catch (err) {
    if (!(err instanceof StorageReadError)) throw err;
    reportError('ensureRuleDataReady:storageRead', err);
    activeRuleDataVersion = (await computeBundledRuleDataVersion().catch(() => null)) || null;
    return false;
  }
  const bundledRuleDataVersion = await computeBundledRuleDataVersion().catch(() => null);
  activeRuleDataVersion = bundledRuleDataVersion || storedRuleDataVersion || null;
  const hadSources = await db.hasFilterSources();
  let sourcesReady = hadSources;

  const ruleDataChanged = !!bundledRuleDataVersion && storedRuleDataVersion !== bundledRuleDataVersion;
  // §3.2 — a surviving "building" marker means the last rebuild was cut short,
  // so the index stores are (partly) empty even though the bloom filter and
  // the version both look current. Treat it exactly like a rule-data change
  // for the rebuild decision. It deliberately does NOT re-seed the packaged
  // sources: those are intact, and overwriting them would roll back a remote
  // list refresh that had already landed.
  const indexInterrupted = await isRuleIndexInterrupted();

  if (ruleDataChanged) {
    const packaged = await loadPackagedFilterSources();
    if (packaged && Object.keys(packaged).length > 0) {
      if (isFeatureEnabled('refreshCadenceV2')) {
        await mergePackagedSourcesOnUpdate(packaged);
      } else {
        await db.putBulkFilterSources(packaged);
      }
      sourcesReady = true;
    }
  }

  if (!sourcesReady) {
    sourcesReady = await ensureFilterSourcesReady();
  }

  if (sourcesReady) {
    if (!existingBloom || !hadSources || ruleDataChanged || indexInterrupted) {
      if (indexInterrupted) {
        reportError(
          'ruleIndex:interruptedRebuild',
          new Error('previous active-index rebuild did not complete; rebuilding')
        );
      }
      await queueActiveIndexRebuild();
      if (bundledRuleDataVersion) {
        await setStorage(StorageKeys.RULE_DATA_VERSION, bundledRuleDataVersion);
      }
    }
    return true;
  }

  if (!existingBloom || ruleDataChanged) {
    await ingestLegacyRules();
    if (bundledRuleDataVersion) {
      await setStorage(StorageKeys.RULE_DATA_VERSION, bundledRuleDataVersion);
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Install / startup
// ---------------------------------------------------------------------------
// Re-registers the context menu idempotently. Chrome throws
// "Cannot create item with duplicate id" if `create` runs twice with the
// same id — onInstalled AND onStartup both fire during update, so we must
// wipe first.
function registerContextMenus() {
  chrome.contextMenus.removeAll(() => {
    const removeErr = chrome.runtime.lastError;
    if (removeErr && !/No matching/i.test(removeErr.message || '')) {
      reportError('contextMenus:removeAll', new Error(removeErr.message));
    }
    chrome.contextMenus.create({
      id: 'nullify-block-element',
      title: 'Block element...',
      contexts: ['all'],
    }, () => {
      const createErr = chrome.runtime.lastError;
      if (!createErr) return;
      // Duplicate-id can happen if a prior removeAll silently failed. Try once
      // more after an explicit remove of the known id.
      if (/duplicate/i.test(createErr.message || '')) {
        chrome.contextMenus.remove('nullify-block-element', () => {
          void chrome.runtime.lastError;
          chrome.contextMenus.create({
            id: 'nullify-block-element',
            title: 'Block element...',
            contexts: ['all'],
          }, () => {
            const retryErr = chrome.runtime.lastError;
            if (retryErr) reportError('contextMenus:create:retry', new Error(retryErr.message));
          });
        });
      } else {
        reportError('contextMenus:create', new Error(createErr.message));
      }
    });
  });
}

chrome.runtime.onInstalled.addListener(async (details) => {
  registerContextMenus();

  try {
    if (details.reason === 'install') {
      await initializeDefaults();
    }
    if (details.reason === 'update') {
      // §3.3 (REVIEW-2026-09, A1c) — dynamic DNR rules persist across updates
      // and ensureBackgroundSetup skips applyUserFilters when the stored text
      // equals USER_FILTERS_APPLIED, so user filters compiled by the pre-fix
      // compiler would stay live until the user next edits the text. Clear
      // the marker BEFORE background setup so the stored text is recompiled
      // with the fixed compiler (one DNR write per update, the same write an
      // edit triggers). Non-fatal: a failed clear must not derail the update
      // boot; the next edit recompiles anyway.
      await setStorage(StorageKeys.USER_FILTERS_APPLIED, '').catch((err) => {
        reportError('onInstalled:clearUserFiltersApplied', err);
      });
    }

    await ensureRuleDataReady();
    if (details.reason === 'update' && isFeatureEnabled('refreshCadenceV2')) {
      await rearmFilterUpdateAlarmAfterUpdate();
    }
    await Promise.all([
      refreshMemoryCache(), // Fill RAM cache for speed
      ensureStatsRestored(),
    ]);
    await ensureBackgroundSetup();
    await refreshAllBadges();
  } catch (err) {
    reportError('onInstalled handler', err, { fatal: true });
  }
});

/**
 * §4.5 (A2a) item 2 — an extension update is the one moment the stored lists
 * may just have been rolled back to the release snapshot, so refresh within
 * a minute. Recreating an alarm of the same name replaces it. This runs from
 * the install handler only, never from ensureBackgroundSetup, so the 2026-08
 * §4.5 "never reschedule on start" rule stands.
 */
async function rearmFilterUpdateAlarmAfterUpdate() {
  const periodInMinutes = filterUpdatePeriodMinutes(await readFilterListsMeta());
  void chrome.alarms.create(ALARM_FILTER_UPDATE, { delayInMinutes: 1, periodInMinutes });
}

// ---- Startup Orchestration (Speed Optimized) ----
let _criticalReady = false;
let _criticalPromise = null;
let _backgroundSetupPromise = null;

function ensureBackgroundSetup() {
  if (_backgroundSetupPromise) return _backgroundSetupPromise;

  _backgroundSetupPromise = (async () => {
    // Load user config overrides before any other initialization
    await loadConfig();
    // Defaults must be persisted BEFORE applyRulesets reads ENABLED_RULESETS.
    // initializeDefaults is idempotent (returns early if SETTINGS exists).
    await initializeDefaults();
    // Load the compiled per-ruleset rule counts before applyRulesets so
    // budget-fallback decisions use fresh numbers, not the stale literals.
    await loadRulesetCountsFromBuild();

    // §3.1 — lenient on purpose: this is a read-only decision (equal strings
    // ⇒ skip the apply, nothing written). A failed read degrades to
    // "'' === ''" ⇒ skip, exactly as before; a strict rejection here would
    // fail the whole background setup for that SW life.
    const data = await getStorageBulkOrEmpty([
      StorageKeys.USER_FILTERS,
      StorageKeys.USER_FILTERS_APPLIED,
      StorageKeys.USER_FILTERS_APPLIED_ENGINE,
    ]);
    const userFilters = data[StorageKeys.USER_FILTERS] || '';
    const appliedUserFilters = data[StorageKeys.USER_FILTERS_APPLIED] || '';
    // Filters last compiled by the JS fallback are a degraded copy: it drops
    // `$domain`/`$important` lines and every `##+js()` line. The "applied"
    // marker alone would keep that copy forever, so redo the apply the first
    // time the real compiler is available again (REVIEW-2026-12 W5). A failed
    // read leaves the engine key absent, which reads as "not the fallback":
    // the lenient skip above is unchanged.
    const compiledByFallback =
      data[StorageKeys.USER_FILTERS_APPLIED_ENGINE] === USER_FILTER_ENGINE_FALLBACK;
    const needsApply =
      userFilters !== appliedUserFilters ||
      (compiledByFallback && isUserFilterCompilerAvailable() && userFilters.trim() !== '');

    await Promise.all([
      needsApply
        ? applyUserFilters(userFilters)
        : Promise.resolve({ network: 0, cosmetic: 0 }),
      applyPrivacySettings(),
      applyRulesets(),
      scheduleFilterUpdateAlarm(),
    ]);
  })().catch((err) => {
    _backgroundSetupPromise = null;
    reportError('Background setup', err, { fatal: true });
  }).finally(() => {
    // The start is over: what it read for its own later steps is let go.
    startReadingsWanted = false;
    bloomReadAtStart = null;
    dynamicRulesReadAtStart = null;
  });

  return _backgroundSetupPromise;
}

/**
 * PICKER-2026-09 SW4 — MV3 opens `chrome.storage.local` to content scripts
 * by default, and this worker trusts `userFilters`, `userCosmeticRules`,
 * `userScriptletRules` and `allowlist` from it: a compromised renderer could
 * write them directly, never meeting the APPEND_USER_FILTER gate. No content
 * bundle touches chrome.storage (content, youtube-shield and scriptlets-world
 * were checked, source graph and built bundle), so the area is restricted to
 * the extension's own pages and this worker. Requested before anything reads
 * storage, never awaited, and a Chrome without the API, or one that refuses,
 * only loses the restriction: the failure is reported, startup goes on.
 */
function restrictStorageToTrustedContexts() {
  const setAccessLevel = chrome.storage?.local?.setAccessLevel;
  if (typeof setAccessLevel !== 'function') return;
  try {
    Promise.resolve(setAccessLevel.call(chrome.storage.local, { accessLevel: 'TRUSTED_CONTEXTS' }))
      .catch((err) => reportError('storage:setAccessLevel', err));
  } catch (err) {
    reportError('storage:setAccessLevel', err);
  }
}

function startInitialization() {
  if (_criticalPromise) return _criticalPromise;

  _criticalPromise = (async () => {
    restrictStorageToTrustedContexts();

    // Stage 0: Initialize WASM
    try {
      wasmReadyPromise = initWasmFromRuntimeAsset(init, 'nullify_core_bg.wasm');
      await wasmReadyPromise;
      wasmReady = true;

      // Initialize tracker detector using string-based interface
      trackerMatcher = new KeywordMatcher(trackerKeywordsCsv);
      // Pre-build stateful objects — these never need rebuilding unless data changes.
      rebuildAllowlistMatcher();

      log('[Nullify] WASM Core initialized');
    } catch (err) {
      reportError('WASM initialization', err, { fatal: true });
      // Continue without WASM — JS fallbacks will be used
    }

    // Stage 1: Ensure the active rule index exists and is list-aware.
    await ensureRuleDataReady();

    // Stage 2: Critical data for responding to content scripts
    await Promise.all([
      loadBloomFilter(),
      refreshMemoryCache(),
      ensureStatsRestored(),
    ]);
    _criticalReady = true;
    refreshAllBadges().catch(err => console.error('[Nullify] Badge refresh failed:', err));

    // Stage 3: Background tasks (non-blocking for messages)
    ensureBackgroundSetup().catch(err => console.error('[Nullify] Background startup failed:', err));

  })().catch((err) => {
    reportError('Critical startup', err, { fatal: true });
  });

  return _criticalPromise;
}

// Ensure startup begins immediately
void startInitialization();

chrome.runtime.onStartup.addListener(() => {
  registerContextMenus();
  void startInitialization();
});

/** Rebuild the AllowlistMatcher after any allowlist mutation. */
function rebuildAllowlistMatcher() {
  if (!wasmReady) return;
  if (allowlistMatcher) { allowlistMatcher.free(); allowlistMatcher = null; }
  if (cachedAllowlist.size > 0) {
    allowlistMatcher = new AllowlistMatcher(Array.from(cachedAllowlist).join(','));
  }
}

// All allowlist mutations are serialized through one in-flight promise chain
// (the youtube-shield-sync.js pattern). Two overlapping rebuilds otherwise
// both snapshot getDynamicRules() before either writes, and the second batch
// reuses the same DNR_ALLOWLIST_START ids → Chrome rejects it (§4.7).
let _allowlistOpChain = Promise.resolve();

function enqueueAllowlistOp(op) {
  const run = _allowlistOpChain.catch(() => {}).then(op);
  _allowlistOpChain = run.catch(() => {});
  return run;
}

/**
 * §7.9 — the same serialization for the two DNR appliers. Both are reachable
 * from `ensureBackgroundSetup` AND from a message handler, and both decide
 * what to write from a snapshot they take themselves, so two overlapping runs
 * invert "last toggle wins": the second run's snapshot can predate the first
 * run's write, it therefore computes an empty delta and issues nothing, and
 * the first run's older intent lands and stays until the next worker start.
 * One chain each — they share no rule ids and must not wait on each other,
 * and neither applier calls the other, so a chain can never await itself.
 * Each op re-reads storage, so the last op enqueued applies the final state.
 */
function makeOpChain() {
  let chain = Promise.resolve();
  return (op) => {
    const run = chain.catch(() => {}).then(op);
    chain = run.catch(() => {});
    return run;
  };
}

const enqueueRulesetOp = makeOpChain();
const enqueuePrivacyOp = makeOpChain();

/**
 * Rebuild allowlist state atomically — ensures DNR rules, matcher, and
 * dependent caches stay in sync. Internal: callers must go through
 * rebuildAllowlistState (or another enqueueAllowlistOp op) so rebuilds
 * never overlap.
 */
// §3.1 (REVIEW-2026-09) — false until `cachedAllowlist` has been populated
// from a read that actually succeeded: refreshMemoryCache's bulk read, or a
// mutation (allowSite/disallowSite/addAllowlistDomains read storage strictly
// and repopulate the cache in _rebuildAllowlistStateNow). Diagnostic only:
// `isHostnameAllowedCached` is unchanged (a page load on an allowlisted site
// during a degraded SW life is filtered, which is the safe direction).
let allowlistCacheTrusted = false;

async function _rebuildAllowlistStateNow(allowlist) {
  // §4.8 choke point: nothing that fails write-side validation may ever be
  // stored or become a DNR allowAllRequests rule — even via legacy persisted
  // state or a code path that skipped partitionAllowlistInput.
  const normalizedAllowlist = partitionAllowlistInput(allowlist).valid;
  cachedAllowlist = new Set(normalizedAllowlist);
  // The list came from a strict read inside the op (or a successful refresh),
  // so the cache is trustworthy again even after a degraded boot.
  allowlistCacheTrusted = true;
  await setStorage(StorageKeys.ALLOWLIST, normalizedAllowlist);
  await rebuildAllowlistRules(normalizedAllowlist);
  rebuildAllowlistMatcher();
  // Dependent caches must be cleared AFTER DNR rules are updated
  domainRulesCache.clear();
  await syncYouTubeShieldRegistration();
  // `docStartScriptlets` — what an allowlist change waits for is the pair's
  // exclusions: with no boot on the paused host, a table there delivers to
  // nobody. The tables' own exclusions are an update of every table, so they
  // follow without being waited for; if Chrome will not take them the tables
  // are removed, as before. `void` marks the dropped promise as meant, and
  // failures are reported by the registration module itself.
  await syncScriptletRegistration();
  void syncScriptletTables();
}

/** Serialized entry point for full allowlist state rebuilds. */
function rebuildAllowlistState(normalizedAllowlist) {
  return enqueueAllowlistOp(() => _rebuildAllowlistStateNow(normalizedAllowlist));
}

// YouTube shield sync is implemented in ./youtube-shield-sync.js. The factory
// is instantiated lazily on first call so isHostnameAllowedCached and
// runtimeAssetPath are guaranteed to exist as module-level fns by then.

async function refreshMemoryCache() {
  let data;
  try {
    data = await getStorageBulk([
      StorageKeys.SETTINGS,
      StorageKeys.ALLOWLIST,
      StorageKeys.GENERIC_CSS,
      StorageKeys.GENERIC_PROCEDURAL_RULES,
      StorageKeys.GENERIC_EXCEPTION_PRONE,
      StorageKeys.GENERIC_COSMETIC_EXCLUDED_DOMAINS,
      StorageKeys.FEATURE_FLAGS,
      // One more key in a read every start already makes, so that a user who
      // never enabled `docStartScriptlets` learns "nothing is registered"
      // without a Chrome call of its own.
      StorageKeys.DOC_START_REGISTERED,
      // The user's rules, which the page path answers from memory
      // (`storedOrDefault`): two more keys here, and no read per frame.
      StorageKeys.USER_SCRIPTLET_RULES,
      StorageKeys.USER_COSMETIC_RULES,
      // What the flags that keep a record were last seen as ("Records kept
      // for a flag"): one more key again, and for a user who never stored a
      // flag nothing beyond it.
      StorageKeys.FLAGS_SEEN,
    ]);
  } catch (err) {
    if (!(err instanceof StorageReadError)) throw err;
    // §3.1 — a failed read is NOT an empty allowlist. The old code fed `[]`
    // into the §4.7 reconcile below, which then deleted every stored entry and
    // every DNR allow rule with no user action and nothing reported. Skip the
    // normalization check, the reconcile AND the shield sync (on a cold worker
    // `cachedAllowlist` is empty, so a sync would compute `excludeMatches: []`
    // and re-inject the shield into an allowlisted YouTube tab). Leave every
    // cache as it was; the boot continues and a later wake retries the read.
    reportError('refreshMemoryCache:storageRead', err);
    allowlistCacheTrusted = false;
    // Nor is it known what the record flags were last seen as.
    await noteRecordFlags(undefined, { read: false });
    return;
  }

  cachedSettings = data[StorageKeys.SETTINGS];
  for (const key of MEMORY_BACKED_KEYS) noteStoredValueRead(key, data[key]);
  // Lenient by construction: an absent or malformed value is the defaults,
  // and the failed-read branch above leaves the previous cache in place.
  cachedFeatureFlags = normalizeFeatureFlags(data[StorageKeys.FEATURE_FLAGS]);
  cachedStoredFeatureFlags = data[StorageKeys.FEATURE_FLAGS];
  // The flags are what they will be for this refresh: settle what the records
  // kept for them are worth. Started here and waited for at the end, so that
  // nothing below moves by a turn.
  const recordFlagsSettling = noteRecordFlags(data[StorageKeys.FLAGS_SEEN]);
  // Read once in a worker life. After that this worker is the record's only
  // writer, and what it wrote is newer than a read made before the write: on
  // an install or an update two of these refreshes overlap, and the one
  // answered last can be holding the older copy.
  if (!docStartRecordKnown) {
    cachedDocStartRecord = data[StorageKeys.DOC_START_REGISTERED] ?? null;
    docStartRecordKnown = true;
  }
  // Before the sync below can clean anything up: pages that are already open
  // may hold the boot this record speaks of.
  if (cachedDocStartRecord?.pair) docStartHandsOverThisLife = true;
  const rawAllowlist = data[StorageKeys.ALLOWLIST] || [];
  // §4.8: validation applies to stored state too — a legacy allowlist entry
  // like `co.uk` (persisted before write-side validation existed) must be
  // scrubbed on startup, not resurrected into a TLD-wide DNR allow rule.
  const normalizedAllowlist = partitionAllowlistInput(rawAllowlist).valid;
  cachedAllowlist = new Set(normalizedAllowlist);
  allowlistCacheTrusted = true;
  let allowlistStateRebuilt = false;

  const needsNormalization =
    rawAllowlist.length !== normalizedAllowlist.length ||
    rawAllowlist.some((domain, index) => domain !== normalizedAllowlist[index]);

  // Reconcile the DNR allow rules against the stored allowlist UNCONDITIONALLY
  // on startup (§4.7): a previous rebuildAllowlistState could have persisted
  // the storage write and then died (SW kill / updateDynamicRules throw)
  // before the allowAllRequests rules landed. The stored list is already
  // normalized in that case, so a normalization-only check never repairs it.
  const writesBeforeRead = dynamicRuleWrites;
  const noWriteOut = dynamicRuleWritesOut === 0;
  const existingDynamicRules = await chrome.declarativeNetRequest
    .getDynamicRules()
    .catch(() => null);
  // The privacy rules are compared with the dynamic rules a moment from now
  // (`commitPrivacyRulePlan`): this reading serves, unless a write was still
  // unanswered when it was asked for, or was issued while it was out. Any
  // write after it drops it (`updateDynamicRules`).
  if (startReadingsWanted && Array.isArray(existingDynamicRules) && noWriteOut && writesBeforeRead === dynamicRuleWrites) {
    dynamicRulesReadAtStart = { rules: existingDynamicRules };
  }
  const dnrAllowRuleCount = Array.isArray(existingDynamicRules)
    ? existingDynamicRules.filter((rule) => rule.id >= DNR_ALLOWLIST_START).length
    : normalizedAllowlist.length; // read failed — assume in sync, don't churn

  // Sync DNR state BEFORE rebuilding the in-memory matcher.
  // If we rebuilt the matcher first, content scripts could observe one
  // allowlist state while DNR still enforced the previous one.
  if (needsNormalization || dnrAllowRuleCount !== normalizedAllowlist.length) {
    await rebuildAllowlistState(normalizedAllowlist);
    allowlistStateRebuilt = true;
  } else {
    // Ensure matcher is built even if no change
    rebuildAllowlistMatcher();
  }

  const genericCss = data[StorageKeys.GENERIC_CSS];
  if (typeof genericCss === 'string' && genericCss.length > 0) {
    cachedGenericCss = genericCss;
  } else {
    cachedGenericCss = null;
  }
  cachedGenericProceduralRules = Array.isArray(data[StorageKeys.GENERIC_PROCEDURAL_RULES])
    ? data[StorageKeys.GENERIC_PROCEDURAL_RULES]
    : [];
  const exceptionProne = data[StorageKeys.GENERIC_EXCEPTION_PRONE]?.selectors;
  cachedGenericExceptionProne = Array.isArray(exceptionProne) ? exceptionProne : [];
  cachedGenericCosmeticExcludedDomains = Array.isArray(data[StorageKeys.GENERIC_COSMETIC_EXCLUDED_DOMAINS])
    ? data[StorageKeys.GENERIC_COSMETIC_EXCLUDED_DOMAINS]
    : [];

  domainRulesCache.clear();
  if (!allowlistStateRebuilt) {
    await syncYouTubeShieldRegistration();
    await syncScriptletRegistration();
    // Not awaited: on a first flag-on start this compiles every table, and
    // start-up must not wait for an accelerator. Failures are reported by the
    // registration module itself. `void` marks the dropped promise as meant.
    void syncScriptletTables();
  }
  await recordFlagsSettling;
}

/**
 * True when the filter matches nothing at all.
 *
 * Both deserializers now degrade to an EMPTY filter, rather than throwing,
 * when a stored payload fails validation. `BloomFilter.deserialize` does so on
 * an unknown `format` tag. Since the wasm-core parity pass,
 * `deserialize_from_json` does so on a payload with no `format` tag, which is
 * exactly the shape every wasm-produced legacy blob has. Degrading is the
 * right call; silently *continuing* with the result is not, and neither
 * deserializer can tell the caller which happened.
 *
 * Engine-agnostic: WASM filters expose `fill_ratio()`, the JS class exposes
 * its bitset. Bails out at the first set bit, so the populated case is O(1)
 * and only the (about-to-be-rebuilt) empty case walks the whole bitset.
 */
function isBloomEmpty(filter) {
  if (!filter) return true;
  if (typeof filter.fill_ratio === 'function') {
    try {
      return filter.fill_ratio() === 0;
    } catch {
      return false; // can't tell — don't force a rebuild on a guess
    }
  }
  const bits = filter.bitset;
  if (!bits || typeof bits.length !== 'number') return false;
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] !== 0) return false;
  }
  return true;
}

/**
 * §3.2, second door — a bloom that loads empty while the filter sources are
 * populated is a dead index, and nothing else notices.
 *
 * `ensureRuleDataReady` decides whether to rebuild from what is *in storage*
 * (a bloom key exists, the version matches, no interrupt marker), so a stored
 * payload that deserializes to nothing sails through it. `checkBloomFillRatio`
 * only fires above the saturation threshold, and an empty filter's ratio is 0.
 * The result is that `bloom.has(d)` returns false for every domain: every
 * domain-specific cosmetic and every scriptlet is dead until some unrelated
 * change happens to trigger a rebuild — up to 24 hours, and silently.
 */
async function ensureLoadedBloomUsable() {
  if (!isBloomEmpty(bloom)) return false;

  let hasSources = false;
  try {
    hasSources = await db.hasFilterSources();
  } catch {
    return false;
  }
  if (!hasSources) return false; // genuinely nothing indexed yet — not a fault

  reportError(
    'bloom:emptyWithSources',
    new Error('stored bloom filter deserialized to an empty filter while filter sources are populated; rebuilding index')
  );
  try {
    await queueActiveIndexRebuild();
  } catch (err) {
    reportError('bloom:emptyWithSources:rebuild', err, { fatal: true });
  }
  return true;
}

async function loadBloomFilter() {
  // What stage 1 read, unless the filter has been written since (an index
  // rebuild in stage 1 does that), in which case it is read here as before.
  const atStart = bloomReadAtStart && 'data' in bloomReadAtStart ? bloomReadAtStart : null;
  bloomReadAtStart = null;
  const data = atStart ? atStart.data : await getStorageOrDefault(StorageKeys.BLOOM_FILTER, null);
  if (data) {
    try {
      if (typeof data === 'string') {
        if (wasmReady) {
          bloom = WasmBloom.deserialize_from_json(data);
          checkBloomFillRatio(bloom);
        } else {
          if (await db.hasFilterSources()) {
            await queueActiveIndexRebuild();
          } else {
            await ingestLegacyRules();
          }
          return;
        }
      } else if (wasmReady) {
        // Data is a raw object, but WASM needs a JSON string
        bloom = WasmBloom.deserialize_from_json(JSON.stringify(data));
        checkBloomFillRatio(bloom);
      } else {
        bloom = BloomFilter.deserialize(data);
      }
    } catch (err) {
      console.error('[AdBlock] Failed to deserialize Bloom Filter:', err);
      bloom = wasmReady ? new WasmBloom(256 * 1024, 4) : new BloomFilter(256 * 1024, 4);
    }
  } else {
    bloom = wasmReady ? new WasmBloom(256 * 1024, 4) : new BloomFilter(256 * 1024, 4);
  }

  await ensureLoadedBloomUsable();
}

function checkBloomFillRatio(bloomFilter) {
  if (!wasmReady || typeof bloomFilter.fill_ratio !== 'function') return;
  const ratio = bloomFilter.fill_ratio();
  // Use WASM fill_threshold if available, otherwise fall back to CONFIG
  const threshold = (typeof WasmBloomClass.fill_threshold === 'function')
    ? WasmBloomClass.fill_threshold()
    : CONFIG.BLOOM_FILL_THRESHOLD;
  if (ratio > threshold) {
    console.warn(`[Nullify] Loaded Bloom filter is saturated (fill ratio: ${ratio.toFixed(2)}). Schedule rebuild...`);
    queueActiveIndexRebuild().catch(err => {
      console.error('[Nullify] Bloom filter rebuild failed:', err);
    });
  }
}

/**
 * Fetch latest rules and index them into IndexedDB.
 * This keeps the Service Worker's memory usage low by not holding rules in RAM.
 */
async function ingestLegacyRules() {
  // The scriptlet store is emptied and refilled below, outside the rebuild chain.
  scriptletStoreWriterStarted();
  try {
    // 1. Ingest Cosmetic Rules
    const cosUrl = chrome.runtime.getURL('rules/cosmetic-rules.json');
    const cosData = await (await fetch(cosUrl)).json();

    // 2. Ingest Scriptlet Rules
    const scriptUrl = chrome.runtime.getURL('rules/scriptlet-rules.json');
    const scriptData = await (await fetch(scriptUrl)).json();

    log(`[AdBlock] Indexing ${cosData.generic?.length || 0} generic and ${Object.keys(cosData.domainSpecific || {}).length} domain-specific cosmetic rules...`);
    
    // Wipe and rebuild index
    await db.clear();

    // Size the Bloom Filter for actual domain count (CONFIG.BLOOM_BITS_PER_ITEM bits/item → ~1% FP rate)
    const domainSpecificRules = foldDomainExceptionsIntoRules(
      cosData.domainSpecific || {},
      cosData.exceptions || {}
    );

    const domainCount = Object.keys(domainSpecificRules).length +
      (scriptData || []).reduce((n, r) => n + (r.domains?.length || 0), 0) + 1; // +1 for generic ''

    const newBloom = wasmReady
      ? new WasmBloom(Math.max(domainCount * CONFIG.BLOOM_BITS_PER_ITEM, BLOOM_MIN_BITS), 4)
      : BloomFilter.forCapacity(domainCount);

    if (Object.keys(domainSpecificRules).length > 0) {
      await db.putBulkCosmeticRules(domainSpecificRules);
      for (const hostname of Object.keys(domainSpecificRules)) {
        newBloom.add(hostname);
      }
    }

    if (scriptData) {
      await db.putBulkScriptletRules(scriptData);
      for (const rule of scriptData) {
        if (rule.domains) {
          for (const d of rule.domains) newBloom.add(d);
        }
      }
    }

    // Always add empty string to mark presence of generic rules
    newBloom.add('');

    // Save Bloom Filter
    bloom = newBloom;
    if (wasmReady) {
      await setStorage(StorageKeys.BLOOM_FILTER, bloom.serialize_to_json());
    } else {
      await setStorage(StorageKeys.BLOOM_FILTER, bloom.serialize());
    }

    await publishGenericCosmetics(cosData.generic || [], domainSpecificRules);
    cachedGenericCosmeticExcludedDomains = dedupeGeneratedDomains(cosData.genericExcludedDomains);
    await setStorage(
      StorageKeys.GENERIC_COSMETIC_EXCLUDED_DOMAINS,
      cachedGenericCosmeticExcludedDomains
    );

    await setStorage(StorageKeys.COSMETIC_RULES_VERSION, Date.now());
    await rebuildScriptletTables();
    log('[AdBlock] Rule indexing and Bloom Filter build complete');
  } catch (err) {
    console.error('[AdBlock] Failed to ingest rules:', err);
  } finally {
    scriptletStoreWriterDone();
  }
}

// ---------------------------------------------------------------------------
// Context Menu — Quick Access to Picker
// ---------------------------------------------------------------------------

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'nullify-block-element' && tab?.id) {
    // §4.24 — `{frameId: 0}` is mandatory. The content script runs in ALL
    // frames, so an unaddressed sendMessage reaches every iframe on the page
    // and each one builds its own full-viewport capture-phase overlay. `keydown`
    // does not cross frame boundaries, so ESC dismisses only the focused frame's
    // and the rest persist for the life of the page, swallowing every click in
    // their region. The picker belongs to the top frame only.
    chrome.tabs.sendMessage(tab.id, { type: 'ACTIVATE_PICKER' }, { frameId: 0 }).catch(() => {
      // Tab might not have content script loaded yet
    });
  }
});


// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------
async function initializeDefaults() {
  // §3.1 (REVIEW-2026-09) — this runs on EVERY worker start (ensureBackgroundSetup),
  // not only from onInstalled. A failed SETTINGS read used to look like a
  // fresh profile and rewrote ALLOWLIST=[], USER_FILTERS='' and the stats over
  // the user's state. Only a read that SUCCEEDED and found nothing may write
  // defaults; a failed read is reported and re-attempted on the next start.
  // Not rethrown: at the ensureBackgroundSetup call site that would abort
  // privacy rules, rulesets and the update alarm for this SW life.
  // Answered from the worker's copy when the start has read the settings
  // already, which is every start but an install's: a copy is a read that
  // succeeded (`storedStrict`), so the rule above holds.
  let existing;
  try {
    existing = await storedStrict(StorageKeys.SETTINGS);
  } catch (err) {
    if (!(err instanceof StorageReadError)) throw err;
    reportError('initializeDefaults:storageRead', err);
    return;
  }
  if (existing) return;

  await setStorage(StorageKeys.SETTINGS, {
    blockWebRTC: true,
    upgradeInsecureRequests: true,
    blockHyperlinkAuditing: true,
    showBadge: true,
    blockThirdPartyCookies: false,
    fingerprintProtection: false,
    stripTrackingHeaders: true,
    enhancedStealth: false,
    stealthPersona: 'default',
    cacheProtection: true,
    referrerControl: true,
    enabled: true,
  });

  await setStorage(StorageKeys.ALLOWLIST, []);
  await rebuildAllowlistRules([]);
  await setStorage(StorageKeys.USER_FILTERS, '');
  await setStorage(StorageKeys.USER_FILTERS_APPLIED, '');
  await setStorage(StorageKeys.TAB_STATS, {});
  await setStorage(StorageKeys.TOTAL_BLOCKED_TODAY, 0);
  await setStorage(StorageKeys.TOTAL_BLOCKED_DATE, getCurrentDayStamp());
  await setStorage(StorageKeys.FILTER_LISTS_META, {});

  // Enabled/disabled rulesets
  await setStorage(StorageKeys.ENABLED_RULESETS, getDefaultEnabledRulesets());

  log('[AdBlock] Defaults initialized');
}

// ---------------------------------------------------------------------------
// Privacy settings
// ---------------------------------------------------------------------------
// §7.9 — serialized: two concurrent UPDATE_SETTINGS otherwise let the second
// run snapshot the dynamic rules before the first run's write lands, so it
// diffs to nothing and the first run's older intent is final (measured with
// `privacyRulesDiff` on: settings say the persona is off while rule 820000
// keeps spoofing the UA). Internal: callers go through applyPrivacySettings.
function applyPrivacySettings() {
  return enqueuePrivacyOp(_applyPrivacySettingsNow);
}

async function _applyPrivacySettingsNow() {
  // Everything below is decided by flags (`privacyApplyOnChange`,
  // `privacyRulesDiff`), so it does not start before they have been read, and
  // what the record flags were last seen as (`recordFlagsReady`). For the
  // start's own apply that has long happened. A settings change that arrives
  // while the worker is still starting reads those two keys itself, one
  // call, and is applied then: it does not wait for the start, which may be
  // building the index for seconds, or be stuck.
  await recordFlagsReady();
  // Strict read (REVIEW-2026-12): everything below treats an absent key as
  // "on" (`!== false`), so a FAILED read used to look like factory defaults —
  // one transient storage fault re-added every header/upgrade/referrer rule
  // the user had switched off, dropped their persona rule and re-set the
  // browser privacy controls, while the stored settings (and so the options
  // page) still said off. A failed read now changes nothing; the rules already
  // in place stay as they are and the next start or settings change retries.
  // From the worker's copy where it has one (`storedStrict`): the start has
  // read the settings by then, and UPDATE_SETTINGS has just written them.
  let settings;
  try {
    settings = (await storedStrict(StorageKeys.SETTINGS)) || {};
  } catch (err) {
    if (!(err instanceof StorageReadError)) throw err;
    reportError('applyPrivacySettings:storageRead', err);
    return;
  }

  if (isFeatureEnabled('privacyApplyOnChange')) await applyBrowserControlsOnChange(settings);
  else await applyBrowserControls(settings);

  // §5.2 (A2c) — flag `privacyRulesDiff`. Dynamic rules persist across worker
  // lives, but the six writers below rewrote theirs on every start: six
  // updateDynamicRules calls per wake on a profile where nothing had changed.
  // With the flag on they only state their desired rules here and one diffed
  // batch is issued at the end; with it off each writer issues exactly the
  // call it issued before.
  const plan = isFeatureEnabled('privacyRulesDiff') ? [] : null;

  // Update header stripping rules
  await applyHeaderRules(settings.stripTrackingHeaders !== false, plan);

  // Upgrade insecure requests where possible.
  await applyUpgradeSchemeRules(settings.upgradeInsecureRequests !== false, plan);

  // Update stealth rules (CSP stripping)
  await applyStealthRules(plan);

  // Update persona rules
  await applyPersonaRules(settings.stealthPersona || 'default', plan);

  // Update cache protection rules
  await applyCacheProtectionRules(settings.cacheProtection !== false, plan);

  // Update referrer control rules
  await applyReferrerControlRules(settings.referrerControl !== false, plan);

  if (plan) await commitPrivacyRulePlan(plan);
}

/**
 * The three browser privacy controls, written unconditionally: what every
 * worker start and every settings change did before `privacyApplyOnChange`,
 * and still does with that flag off.
 */
async function applyBrowserControls(settings) {
  // No record may outlive a write it did not see.
  await dropPrivacyRecord();

  // Block WebRTC IP leaks
  if (chrome.privacy?.network?.webRTCIPHandlingPolicy) {
    if (settings.blockWebRTC !== false) {
      await chrome.privacy.network.webRTCIPHandlingPolicy.set({
        value: 'disable_non_proxied_udp',
      });
    } else {
      await chrome.privacy.network.webRTCIPHandlingPolicy.clear({});
    }
  }

  // Block hyperlink auditing (ping attribute)
  if (chrome.privacy?.websites?.hyperlinkAuditingEnabled) {
    if (settings.blockHyperlinkAuditing !== false) {
      await chrome.privacy.websites.hyperlinkAuditingEnabled.set({ value: false });
    } else {
      await chrome.privacy.websites.hyperlinkAuditingEnabled.clear({});
    }
  }

  // Block third-party cookies (thirdPartyCookiesAllowed removed in Chrome 112)
  //
  // Off means "leave the browser's own setting alone", exactly like the two
  // controls above — so it releases control with `clear()`. It used to call
  // `set({ value: true })` on every worker start, which FORCED third-party
  // cookies on and overrode a user who blocks them in Chrome's settings
  // (REVIEW-2026-12 P1).
  const thirdPartyCookies = chrome.privacy?.websites?.thirdPartyCookiesAllowed;
  if (thirdPartyCookies) {
    await new Promise((resolve) => {
      try {
        if (settings.blockThirdPartyCookies === true) {
          thirdPartyCookies.set({ value: false }, () => { void chrome.runtime.lastError; resolve(); });
        } else if (typeof thirdPartyCookies.clear === 'function') {
          thirdPartyCookies.clear({}, () => { void chrome.runtime.lastError; resolve(); });
        } else {
          resolve();
        }
      } catch {
        resolve();
      }
    });
  }
}

// ── The browser controls, written on change (`privacyApplyOnChange`) ───────
// `chrome.privacy` settings are kept by Chrome. Settings set in the regular
// scope "are stored to disk and remain in place until they are cleared by the
// governing extension, or the governing extension is disabled or uninstalled"
// (chrome.types, "Scope and lifecycle"). Writing all three again on every
// worker start, some thirty seconds after the last event, repeats what Chrome
// already holds.
//
// With the flag on, what was last written is on record and a control is
// written only when what it should be differs from the record. What the
// record can be trusted across decides where it is kept:
//
//   - storage.session, so it is gone when the browser restarts and when the
//     extension is reloaded, updated, or disabled and enabled again. Those are
//     exactly the moments after which Chrome may no longer hold what was set,
//     and the first worker after each of them writes all three as before.
//   - A control is recorded only once Chrome has accepted the write, so a
//     write that failed is made again by the next start.
//   - Another extension, or a policy, taking the setting over is not a reason
//     to write again. Chrome gives it to the most recently installed
//     extension and to policy above any extension (chrome.types, Precedence),
//     and a second `set` from here changes neither; when they let go, the
//     value this extension set is in force again without a call. `get()`
//     reports who is in control (`levelOfControl`), and nothing it could
//     answer changes what should be written, so it is not asked.
//   - The user cannot change a setting this extension controls (Chrome's own
//     page shows it as managed by the extension), and one this extension has
//     cleared is the user's to set and is left alone here.
//   - A write the record did not see makes it wrong, and the unconditional
//     path makes such writes. So the two never mix. Which path runs is
//     decided only once the flag has been read (`_applyPrivacySettingsNow`
//     waits for it: a settings change that starts the worker used to be
//     applied before that, the unconditional way, and the next one was then
//     compared with a record that no longer said what Chrome held). The
//     unconditional path drops the record before it writes
//     (`dropPrivacyRecord`). And a record kept while the flag was on is
//     removed by the first worker start that finds the flag off, before
//     anything is applied ("Records kept for a flag"): after on, off, on, the
//     worker starts from no record and writes all three.
//
// The record says what was asked for, not that it was asked: settings that
// changed without an apply (a worker stopped between the two) differ from it
// and are written.
const PRIVACY_APPLIED_KEY = 'nullify:privacyApplied';
// control -> 'set' | 'clear', as last accepted by Chrome in this browser
// session. Null until the record has been read in this worker life.
let privacyApplied = null;
// Does this worker life have reason to think storage.session holds a record:
// it read one, wrote one, or failed to remove one.
let privacyRecordStored = false;

/**
 * The unconditional path is about to write the controls. Whatever the
 * on-change path had on record is void from here: in memory at once, and in
 * storage.session where a record may be. With the flag never switched on
 * there is none, and this is two assignments and no call.
 */
async function dropPrivacyRecord() {
  privacyApplied = null;
  recordVoid.privacyApplyOnChange = true;
  if (!privacyRecordStored) return;
  try {
    await chrome.storage.session.remove(PRIVACY_APPLIED_KEY);
    privacyRecordStored = false;
  } catch { /* still there: tried again before the next unconditional write */ }
}

/**
 * What each control should be asked, in the order they are written:
 * `[control, 'set' | 'clear', write, mayFail]`. The same decisions as
 * `applyBrowserControls`; tests/sw-harness/sw-privacy-on-change.test.mjs
 * compares the calls of the two for every combination of the settings.
 */
function browserControlsFor(settings) {
  const controls = [];
  const webRtc = chrome.privacy?.network?.webRTCIPHandlingPolicy;
  if (webRtc) {
    controls.push(settings.blockWebRTC !== false
      ? ['webRTC', 'set', () => webRtc.set({ value: 'disable_non_proxied_udp' }), false]
      : ['webRTC', 'clear', () => webRtc.clear({}), false]);
  }
  const auditing = chrome.privacy?.websites?.hyperlinkAuditingEnabled;
  if (auditing) {
    controls.push(settings.blockHyperlinkAuditing !== false
      ? ['hyperlinkAuditing', 'set', () => auditing.set({ value: false }), false]
      : ['hyperlinkAuditing', 'clear', () => auditing.clear({}), false]);
  }
  // Callback form, as above (thirdPartyCookiesAllowed went away in Chrome
  // 112). A failure here never stopped the apply and does not now; it is only
  // no longer invisible to the record.
  const cookies = chrome.privacy?.websites?.thirdPartyCookiesAllowed;
  if (cookies) {
    const ask = (method, details) => new Promise((resolve, reject) => {
      cookies[method](details, () => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || 'thirdPartyCookiesAllowed refused'));
        else resolve();
      });
    });
    if (settings.blockThirdPartyCookies === true) {
      controls.push(['thirdPartyCookies', 'set', () => ask('set', { value: false }), true]);
    } else if (typeof cookies.clear === 'function') {
      controls.push(['thirdPartyCookies', 'clear', () => ask('clear', {}), true]);
    }
  }
  return controls;
}

async function applyBrowserControlsOnChange(settings) {
  if (!privacyApplied) {
    // A record this worker life does not believe is not asked for: it starts
    // from nothing, writes every control and puts that on record.
    const stored = recordVoid.privacyApplyOnChange ? null : (await readSessionNotes())?.[PRIVACY_APPLIED_KEY];
    const believed = Boolean(stored) && typeof stored === 'object' && !Array.isArray(stored);
    // Still unset: nothing else assigns it, and privacy ops run one at a time.
    privacyApplied = believed ? { ...stored } : {};
    if (believed) privacyRecordStored = true;
  }
  let moved = false;
  try {
    for (const [control, wanted, write, mayFail] of browserControlsFor(settings)) {
      if (privacyApplied[control] === wanted) continue;
      // Not known to hold either value while the write is out, or if it fails.
      delete privacyApplied[control];
      moved = true;
      try {
        await write();
      } catch (err) {
        if (!mayFail) throw err;
        continue;
      }
      privacyApplied[control] = wanted;
    }
  } finally {
    // Also after a write that threw: what was accepted before it is on
    // record, and the control that failed is not.
    if (moved) {
      try {
        await chrome.storage.session.set({ [PRIVACY_APPLIED_KEY]: { ...privacyApplied } });
        privacyRecordStored = true;
      } catch { /* not recorded: the next worker writes the controls again */ }
    }
  }
}

/**
 * §5.2 — a privacy writer's one side effect. With a `plan` (flag on) the
 * intent is collected for `commitPrivacyRulePlan`; without one the call is
 * byte-for-byte the write the writer issued before, `addRules` key included
 * only where it passed one.
 */
async function emitPrivacyRules(plan, removeRuleIds, addRules) {
  if (plan) {
    plan.push({ removeRuleIds, addRules: addRules || [] });
    return;
  }
  await updateDynamicRules(
    addRules ? { removeRuleIds, addRules } : { removeRuleIds }
  );
}

/**
 * §5.2 — compare rule bodies independently of key order: `getDynamicRules()`
 * returns Chrome's ordering, not ours. Arrays keep their order — both sides
 * are produced by the writers above, so an order difference is a real one.
 */
function stablePrivacyRuleJson(rule) {
  return JSON.stringify(rule, (key, value) => (
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]]))
      : value
  ));
}

/**
 * §5.2 — one updateDynamicRules for the whole privacy band, carrying only the
 * ids whose body differs from what Chrome already holds, plus the ids that
 * must go. Steady state ⇒ no call at all. Removals apply before additions
 * within a call, so an id that changed may appear in both lists.
 *
 * The comparison is deliberately exact: if a future Chrome returned a
 * normalized rule that never compares equal, every start would write the
 * whole band — today's behavior — whereas a subset comparison could accept a
 * stale rule left by an older release as equal and never replace it.
 *
 * `applyPrivacySettings` is also reached from UPDATE_SETTINGS, so a snapshot
 * that cannot be read falls back to writing every privacy rule: skipping the
 * write would leave the setting the user just toggled unapplied.
 *
 * Accepted with the flag: one batch is all-or-nothing, so a rule Chrome
 * refuses now sheds the other five instead of only itself. These six bodies
 * are code-defined constants, not compiled filter output, and the flag ships
 * OFF for a release — but it is the reason to watch the first soak.
 */
async function commitPrivacyRulePlan(plan) {
  const ownedIds = plan.flatMap((entry) => entry.removeRuleIds);
  const desired = new Map();
  for (const entry of plan) {
    for (const rule of entry.addRules) desired.set(rule.id, rule);
  }

  // The start's own reading when it is still good (see "Readings a start
  // takes once"): nothing has written dynamic rules since it was taken.
  const atStart = dynamicRulesReadAtStart;
  dynamicRulesReadAtStart = null;
  const snapshot = atStart ? atStart.rules : await chrome.declarativeNetRequest.getDynamicRules().catch((err) => {
    console.warn('[AdBlock] Could not read dynamic rules; writing every privacy rule:', err?.message || err);
    return null;
  });
  if (!snapshot) {
    await updateDynamicRules({
      removeRuleIds: ownedIds,
      addRules: [...desired.values()],
    });
    return;
  }

  const existing = new Map(snapshot.map((rule) => [rule.id, rule]));
  const removeRuleIds = [];
  const addRules = [];
  for (const id of ownedIds) {
    const wanted = desired.get(id);
    const held = existing.get(id);
    if (!wanted) {
      if (held) removeRuleIds.push(id);
      continue;
    }
    if (held && stablePrivacyRuleJson(held) === stablePrivacyRuleJson(wanted)) continue;
    if (held) removeRuleIds.push(id);
    addRules.push(wanted);
  }

  if (removeRuleIds.length === 0 && addRules.length === 0) return;
  await updateDynamicRules({ removeRuleIds, addRules });
}

const DNR_HEADER_RULES_START = 800_000;
const DNR_STEALTH_RULES_START = 810_000;
const DNR_HTTPS_RULES_START = 815_000;

/** Apply DNR rules to strip tracking headers (Referer, Set-Cookie). */
async function applyHeaderRules(enabled, plan = null) {
  const ruleIds = [DNR_HEADER_RULES_START, DNR_HEADER_RULES_START + 1];

  if (!enabled) {
    await emitPrivacyRules(plan, ruleIds);
    return;
  }

  // Security domains that MUST see original headers to pass human verification
  const excludedDomains = [
    'px-cloud.net', 'perimeterx.net', 'cloudflare.com', 'hcaptcha.com', 
    'google.com', 'gstatic.com', 'recaptcha.net', 'akamai.com'
  ];

  const rules = [
    {
      id: DNR_HEADER_RULES_START,
      priority: DNR_PRIVACY_PRIORITY,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'referer', operation: 'remove' }]
      },
      condition: {
        domainType: 'thirdParty',
        resourceTypes: ['script', 'xmlhttprequest', 'other'],
        excludedRequestDomains: excludedDomains
      }
    },
    {
      id: DNR_HEADER_RULES_START + 1,
      priority: DNR_PRIVACY_PRIORITY,
      action: {
        type: 'modifyHeaders',
        responseHeaders: [{ header: 'set-cookie', operation: 'remove' }]
      },
      condition: {
        domainType: 'thirdParty',
        resourceTypes: ['script', 'xmlhttprequest', 'other'],
        excludedRequestDomains: excludedDomains
      }
    }
  ];

  await emitPrivacyRules(plan, ruleIds, rules);
}

/** Clear the legacy CSP-stripping rule. Enhanced stealth now runs in MAIN world. */
async function applyStealthRules(plan = null) {
  const ruleId = DNR_STEALTH_RULES_START;
  await emitPrivacyRules(plan, [ruleId]);
}

/** Upgrade HTTP requests to HTTPS. */
async function applyUpgradeSchemeRules(enabled, plan = null) {
  const ruleId = DNR_HTTPS_RULES_START;

  if (!enabled) {
    await emitPrivacyRules(plan, [ruleId]);
    return;
  }

  const rules = [{
    id: ruleId,
    priority: DNR_PRIVACY_PRIORITY,
    action: { type: 'upgradeScheme' },
    condition: {
      urlFilter: '|http://',
      excludedRequestDomains: ['localhost', '127.0.0.1', '0.0.0.0']
    }
  }];

  await emitPrivacyRules(plan, [ruleId], rules);
}

/**
 * Apply DNR rules to spoof User-Agent and Client Hints.
 *
 * §5.9 — the table used to be a literal here, frozen at Chrome 122, with a
 * second copy in the MAIN-world persona-spoof scriptlet. A `user-agent` and
 * `sec-ch-ua` claiming a two-year-old Chrome is a beacon rather than
 * camouflage, and the two copies could disagree. Both now come from
 * `src/shared/personas.js`, built from the running browser's major.
 *
 * Built HERE rather than at module scope on purpose: the major is then read
 * when a rule is written, so a browser update is picked up by the next apply
 * instead of being frozen at worker-evaluation time, and nothing has to stub
 * `navigator` before this file is imported. `detectChromeMajor` never throws
 * — start-up is not a place to discover a hostile navigator.
 */
async function applyPersonaRules(personaId, plan = null) {
  const ruleId = DNR_PERSONA_RULES_START;
  const persona = buildPersonas(detectChromeMajor())[personaId];

  if (!persona || personaId === 'default') {
    await emitPrivacyRules(plan, [ruleId]);
    return;
  }

  const rules = [{
    id: ruleId,
    priority: DNR_PRIVACY_PRIORITY,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'user-agent', operation: 'set', value: persona.ua },
        { header: 'sec-ch-ua', operation: 'set', value: persona.chUA },
        { header: 'sec-ch-ua-platform', operation: 'set', value: `"${persona.platform}"` },
        { header: 'sec-ch-ua-mobile', operation: 'set', value: '?0' }
      ]
    },
    condition: { resourceTypes: ['main_frame', 'sub_frame', 'script', 'xmlhttprequest', 'other'] }
  }];

  await emitPrivacyRules(plan, [ruleId], rules);
}

/** Strip ETag and Last-Modified to prevent cache-based tracking. */
async function applyCacheProtectionRules(enabled, plan = null) {
  const ruleId = DNR_CACHE_RULES_START;

  if (!enabled) {
    await emitPrivacyRules(plan, [ruleId]);
    return;
  }

  const rules = [{
    id: ruleId,
    priority: DNR_PRIVACY_PRIORITY,
    action: {
      type: 'modifyHeaders',
      responseHeaders: [
        { header: 'etag', operation: 'remove' },
        { header: 'last-modified', operation: 'remove' }
      ]
    },
    condition: {
      domainType: 'thirdParty',
      resourceTypes: ['script', 'xmlhttprequest', 'other']
    }
  }];

  await emitPrivacyRules(plan, [ruleId], rules);
}

/** Enforce strict Referrer-Policy. */
async function applyReferrerControlRules(enabled, plan = null) {
  const ruleId = DNR_REFERRER_RULES_START;

  if (!enabled) {
    await emitPrivacyRules(plan, [ruleId]);
    return;
  }

  const rules = [{
    id: ruleId,
    priority: DNR_PRIVACY_PRIORITY,
    action: {
      type: 'modifyHeaders',
      responseHeaders: [
        { header: 'referrer-policy', operation: 'set', value: 'strict-origin-when-cross-origin' }
      ]
    },
    condition: { resourceTypes: ['main_frame', 'sub_frame'] }
  }];

  await emitPrivacyRules(plan, [ruleId], rules);
}

const DNR_PERSONA_RULES_START = 820_000;
const DNR_CACHE_RULES_START = 830_000;
const DNR_REFERRER_RULES_START = 840_000;


// ---------------------------------------------------------------------------
// Alarms — periodic filter list updates
// ---------------------------------------------------------------------------
async function scheduleFilterUpdateAlarm() {
  // Only create the alarms when absent (§4.5). ensureBackgroundSetup runs on
  // every SW start; a clear+create here pushed the 24h filter alarm out by
  // another 24h on each wake, so with the 30-minute stats alarm guaranteeing
  // regular wakes it could never fire.
  if (!(await chrome.alarms.get(ALARM_FILTER_UPDATE))) {
    // Derive the initial delay from the last successful check so a user whose
    // alarm was lost (e.g. by the pre-fix clear) catches up instead of
    // waiting another full interval.
    const lastCheck = await getStorageOrDefault(StorageKeys.LAST_UPDATE_CHECK, null);
    // §4.5 (A2a, flag refreshCadenceV2) item 1 — a profile that has never
    // checked (a fresh install) refreshes within a minute instead of a full
    // interval from now, and the period follows the shortest declared
    // Expires among the stored lists (1440 when none is recorded).
    await ensureFeatureFlagsLoaded();
    const cadenceV2 = isFeatureEnabled('refreshCadenceV2');
    const periodInMinutes = cadenceV2
      ? filterUpdatePeriodMinutes(await readFilterListsMeta())
      : CONFIG.FILTER_UPDATE_INTERVAL_MINUTES;
    let delayInMinutes = cadenceV2 ? 1 : periodInMinutes;
    if (typeof lastCheck === 'number' && lastCheck > 0 && lastCheck <= Date.now()) {
      const elapsedMinutes = (Date.now() - lastCheck) / 60000;
      delayInMinutes = Math.max(1, periodInMinutes - elapsedMinutes);
    }
    void chrome.alarms.create(ALARM_FILTER_UPDATE, {
      delayInMinutes,
      periodInMinutes,
    });
  }

  if (!(await chrome.alarms.get(ALARM_STATS_CLEANUP))) {
    void chrome.alarms.create(ALARM_STATS_CLEANUP, {
      delayInMinutes: STATS_CLEANUP_INTERVAL_MINUTES,
      periodInMinutes: STATS_CLEANUP_INTERVAL_MINUTES,
    });
  }
}

// §7.9(a) — an alarm is one of the events that WAKES a terminated worker, so
// this listener used to run against a worker whose rule-data pass had not
// happened yet: stage 1's packaged snapshot write and this refresh's downloads
// interleaved, and whichever landed second overwrote the other — one refresh
// cycle lost, and on an update boot that is the cycle whose whole job is to
// replace the snapshot the update just rolled back. Gate on `_criticalPromise`
// the way the message dispatcher does (§3.1): the work is deferred, never
// dropped. The promise is returned so the harness can await the work; Chrome
// ignores a listener's return value.
chrome.alarms.onAlarm.addListener((alarm) => {
  const run = _criticalReady || !_criticalPromise
    ? handleAlarm(alarm)
    : _criticalPromise.then(() => handleAlarm(alarm));
  // §5.6 — a listener body's failure is otherwise an unhandled rejection while
  // GET_ERROR_REPORT goes on describing a healthy extension.
  return run.catch((err) => reportError(`alarm:${alarm?.name}`, err));
});

async function handleAlarm(alarm) {
  if (alarm.name === ALARM_FILTER_UPDATE) {
    await checkFilterListUpdates({ force: false });
  } else if (alarm.name === ALARM_STATS_CLEANUP) {
    await cleanupTabStats();
  }
}

async function cleanupTabStats() {
  const activeTabs = await chrome.tabs.query({});
  const activeTabIds = new Set(activeTabs.map(t => t.id));

  let changed = false;
  for (const tabId of Array.from(tabStats.keys())) {
    if (!activeTabIds.has(tabId)) {
      tabStats.delete(tabId);
      changed = true;
    }
  }
  if (changed) await persistTabStats();
}

let _filterUpdateInProgress = false;

/**
 * Refresh every remote filter list and rebuild the active index.
 *
 * §5.3 — returns a status the caller can render honestly:
 *   `{ok: true,  updatedLists: [...]}`  — at least one list refreshed
 *   `{ok: false, error, updatedLists: []}` — nothing refreshed (offline), or a
 *                                            check was already running.
 * `{ok:true}` on total failure told the options page "done", and the page then
 * read a LAST_UPDATE_CHECK that was never written.
 */
async function checkFilterListUpdates({ force = false } = {}) {
  if (_filterUpdateInProgress) {
    log('[AdBlock] Filter update already in progress, skipping.');
    return {
      ok: false,
      error: 'A filter list update is already in progress',
      inProgress: true,
      updatedLists: [],
    };
  }
  _filterUpdateInProgress = true;

  try {
    await ensureFeatureFlagsLoaded();
    log('[AdBlock] Refreshing per-list cosmetic/scriptlet sources...');
    const { updated, updatedLists, skippedFresh, meta } =
      await fetchAndStoreRemoteFilterSources({ force });
    if (!updated) {
      if (skippedFresh.length > 0 && skippedFresh.length === REFRESHABLE_FILTER_LISTS.length) {
        // Alarm path only (force never skips): nothing was due, nothing failed.
        log('[AdBlock] Every filter list is inside its Expires window; nothing to refresh');
        return { ok: true, updatedLists: [], skippedFresh };
      }
      console.warn('[AdBlock] No filter sources were refreshed');
      return {
        ok: false,
        error: 'No filter lists could be downloaded — check your connection',
        updatedLists: [],
      };
    }

    await queueActiveIndexRebuild();
    const checkedAt = Date.now();
    await setStorage(StorageKeys.LAST_UPDATE_CHECK, checkedAt);
    // §4.5 (A2a) item 4 — `meta` is non-null only under the flag (and only
    // when it could be read), so the flag-off path never touches the alarm.
    if (meta) await reconcileFilterUpdateAlarmPeriod(meta);
    log('[AdBlock] Filter source update complete');
    return { ok: true, updatedLists, lastUpdateCheck: checkedAt };
  } finally {
    _filterUpdateInProgress = false;
  }
}

/**
 * §4.5 (A2a) item 4 — the alarm period follows the shortest declared Expires
 * among the lists (clamped to [120, 1440]). Recreate the alarm only when the
 * period actually changes: a create resets the countdown, and an unchanged
 * period must leave the alarm alone.
 */
async function reconcileFilterUpdateAlarmPeriod(meta) {
  const periodInMinutes = filterUpdatePeriodMinutes(meta);
  const alarm = await chrome.alarms.get(ALARM_FILTER_UPDATE);
  if (alarm && alarm.periodInMinutes === periodInMinutes) return;
  void chrome.alarms.create(ALARM_FILTER_UPDATE, { delayInMinutes: periodInMinutes, periodInMinutes });
  log(`[AdBlock] Filter update period is now ${periodInMinutes} min`);
}

// ---------------------------------------------------------------------------
// Tab stats tracking — count blocked requests per tab
// ---------------------------------------------------------------------------
const tabStats = new Map(); // tabId → { blocked: number, url: string }
let totalBlockedToday = 0;
let totalBlockedDate = getCurrentDayStamp();

function getCurrentDayStamp(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeTabStatsEntry(entry, fallbackUrl = '') {
  return {
    blocked: Math.max(0, Number(entry?.blocked) || 0),
    trackers: Math.max(0, Number(entry?.trackers) || 0),
    url: typeof entry?.url === 'string' ? entry.url : fallbackUrl,
  };
}

function ensureTabStatsEntry(tabId, url = '') {
  if (tabId == null || tabId < 0) return null;

  const stats = normalizeTabStatsEntry(tabStats.get(tabId), url);
  if (url) stats.url = url;
  tabStats.set(tabId, stats);
  return stats;
}

function rollDailyBlockedTotalIfNeeded() {
  const today = getCurrentDayStamp();
  if (totalBlockedDate === today) return false;

  totalBlockedDate = today;
  totalBlockedToday = 0;
  return true;
}

function incrementDailyBlockedTotal(count = 1) {
  const increment = Math.max(0, Number(count) || 0);
  if (increment === 0) return;

  rollDailyBlockedTotalIfNeeded();
  totalBlockedToday += increment;
}

function resetTabStats(tabId, url = '') {
  if (tabId == null || tabId < 0) return;

  tabStats.set(tabId, { blocked: 0, trackers: 0, url });
  updateBadge(tabId);
  schedulePersistTabStats();
}

// In-flight counters are mirrored to chrome.storage.session on every change
// (§5.9): the 1.5s local-storage debounce means an SW kill inside the window
// silently drops those counts. storage.session survives SW kills but not a
// browser restart — exactly the lifetime the in-flight snapshot needs.
const SESSION_STATS_KEY = 'nullify:inFlightStats';

function snapshotStatsForSession() {
  const obj = {};
  for (const [tabId, stats] of tabStats) {
    obj[tabId] = stats;
  }
  return {
    tabStats: obj,
    totalBlockedToday,
    totalBlockedDate,
  };
}

function mirrorStatsToSession() {
  // §4.14 — mirroring memory that predates the restore writes zeros over the
  // very snapshot the restore prefers. Defer instead of dropping: the restore
  // never clobbers counters already in memory, so replaying afterwards is
  // both safe and lossless.
  if (!_statsRestoreDone) {
    ensureStatsRestored().then(mirrorStatsToSession, () => { });
    return;
  }
  if (isFeatureEnabled('quietStats')) {
    mirrorStatsIfChanged();
    return;
  }
  // Written without looking at what was written last, so nothing is known
  // about the session copy any more (`mirrorStatsIfChanged`).
  _mirroredStatsJson = null;
  try {
    chrome.storage.session
      ?.set({ [SESSION_STATS_KEY]: snapshotStatsForSession() })
      ?.catch?.(() => { });
  } catch { /* storage.session unavailable — nothing to mirror to */ }
}

async function readSessionStatsSnapshot() {
  try {
    const data = await chrome.storage.session?.get(SESSION_STATS_KEY);
    const snapshot = data?.[SESSION_STATS_KEY];
    return snapshot && typeof snapshot === 'object' ? snapshot : null;
  } catch {
    return null;
  }
}

// §4.14 — `tabs.onRemoved` (and CONTENT_BLOCKED, and resetTabStats) wake a
// terminated worker and reach the persist path while `tabStats` is still
// empty, overwriting the stored counters AND the session mirror with zeros.
// The restore depends on nothing but chrome.storage, so it does not belong
// behind WASM init and the rule index in stage 2 of `_criticalPromise`: it
// gets its own promise, started at module load, and every writer waits on it.
let _statsRestorePromise = null;
let _statsRestoreDone = false;
// §3.1 — every writer re-attempts a failed restore; report the fault once per
// episode (reset by the next successful restore) rather than per attempt.
let _statsReadFaultReported = false;

function ensureStatsRestored() {
  if (!_statsRestorePromise) {
    _statsRestorePromise = restorePersistedStats().catch((err) => {
      if (err instanceof StorageReadError) {
        // §3.1 (REVIEW-2026-09) — a failed read is "unknown", not "zero". The
        // old code restored 0 from the empty result and wrote it back over the
        // stored day total (the §4.14 zeroing, through a different door).
        // Leave the restore undone and drop the promise so the next writer
        // re-attempts it; persistTabStats writes nothing until it succeeds.
        if (!_statsReadFaultReported) {
          reportError('restorePersistedStats:storageRead', err);
          _statsReadFaultReported = true;
        }
        _statsRestorePromise = null;
        return;
      }
      // Any other failure must not wedge the writers forever — report it and
      // let persistence resume against whatever is in memory.
      reportError('restorePersistedStats', err);
      _statsRestoreDone = true;
    });
  }
  return _statsRestorePromise;
}

async function restorePersistedStats() {
  const data = await getStorageBulk([
    StorageKeys.TAB_STATS,
    StorageKeys.TOTAL_BLOCKED_TODAY,
    StorageKeys.TOTAL_BLOCKED_DATE,
  ]);
  // The session mirror is newer than the debounced local copy whenever both
  // exist (it is written on every increment) — its entries win per tab, but
  // local-only tabs are kept: an early resetTabStats in this SW life may
  // have overwritten the mirror before this restore ran.
  const sessionSnapshot = await readSessionStatsSnapshot();

  const localStats = data[StorageKeys.TAB_STATS];
  const storedStats = {
    ...(localStats && typeof localStats === 'object' ? localStats : {}),
    ...(sessionSnapshot?.tabStats && typeof sessionSnapshot.tabStats === 'object'
      ? sessionSnapshot.tabStats
      : {}),
  };
  if (storedStats && typeof storedStats === 'object') {
    for (const [key, val] of Object.entries(storedStats)) {
      const tabId = Number(key);
      if (!Number.isInteger(tabId) || tabId < 0) continue;
      // Never clobber a tabId already tracked in memory (§5.2): the
      // navigation that woke this SW may have already reset that tab's
      // stats and counted new blocks before this restore ran.
      if (tabStats.has(tabId)) continue;
      tabStats.set(tabId, normalizeTabStatsEntry(val));
    }
  }

  const today = getCurrentDayStamp();
  const localTotal = data[StorageKeys.TOTAL_BLOCKED_DATE] === today
    ? Math.max(0, Number(data[StorageKeys.TOTAL_BLOCKED_TODAY]) || 0)
    : 0;
  const sessionTotal = sessionSnapshot?.totalBlockedDate === today
    ? Math.max(0, Number(sessionSnapshot?.totalBlockedToday) || 0)
    : 0;
  totalBlockedDate = today;
  // max() keeps the restore idempotent (it runs from both onInstalled and
  // startInitialization) and preserves any increments counted before it ran.
  totalBlockedToday = Math.max(totalBlockedToday, localTotal, sessionTotal);

  // Set BEFORE the write-back below: persistTabStats waits on the restore, and
  // the restore's own write must not wait on itself.
  _statsRestoreDone = true;
  _statsReadFaultReported = false;

  if (
    data[StorageKeys.TOTAL_BLOCKED_DATE] !== totalBlockedDate ||
    data[StorageKeys.TOTAL_BLOCKED_TODAY] !== totalBlockedToday
  ) {
    await persistTabStats();
  }
}

// Kick the restore off at module load — before any listener can fire.
void ensureStatsRestored();

// ---------------------------------------------------------------------------
// Statistics without a call per request (`quietStats`)
// ---------------------------------------------------------------------------
// On an unpacked install every matched network rule reaches the listener
// below, and each one used to cost four Chrome calls: the badge text, the
// badge colour, a write of every tab's counters to storage.session, and a
// broadcast to a logger that is almost never open. With the flag on:
//
//   - the session copy is written once for a burst of changes
//     (`scheduleStatsMirror`), and not at all when it would store what it
//     already holds (`mirrorStatsIfChanged`);
//   - a tab's badge is updated at once, then at most once per
//     STATS_QUIET_INTERVAL_MS while its count keeps moving, and only with a
//     text Chrome is not already showing; the colour is set once in a worker
//     life, for every tab at the same time (`updateBadgeQuietly`);
//   - nothing is broadcast, and nothing is worked out for a broadcast, unless
//     a logger page has said that it is reading (`publishLoggerEvent`).
//
// With the flag off none of this runs: every call is the one made before.
// The flag is known a few milliseconds into a worker life (stage 1 of the
// start reads it). The requests matched before that, the one that woke the
// worker among them, are handled the old way: nothing is lost, and the pacing
// begins with the first request after.

// The session copy as it was last handed to storage.session by
// `mirrorStatsIfChanged` in this worker life, as JSON. Null when that is not
// known: nothing written yet, a write refused, or one made the old way since.
let _mirroredStatsJson = null;
// The one pending write of the session copy.
let _mirrorTimer = null;

/**
 * The session copy, written once for a burst instead of once per change. The
 * first change starts the timer; the write it makes carries every change made
 * up to that moment, and the next change after it starts another.
 *
 * What a stopped worker loses (§5.9 is about exactly this). Chrome stops an
 * idle worker thirty seconds after its last event, and this timer is far
 * shorter, so a worker that is stopped for being idle has written everything.
 * A worker that is stopped abruptly (a crash, the extension reloaded or
 * updated) loses the counts of the last STATS_QUIET_INTERVAL_MS before the
 * stop at most, and nothing older: every change is in storage.session at most
 * that long after it was made.
 */
function scheduleStatsMirror() {
  if (_mirrorTimer) return;
  _mirrorTimer = setTimeout(() => {
    _mirrorTimer = null;
    mirrorStatsToSession();
  }, CONFIG.STATS_QUIET_INTERVAL_MS);
}

/**
 * Write the session copy unless storage.session already holds exactly this.
 * Compared as JSON rather than tracked by a "dirty" mark, so that a counter
 * changed by a path nobody thought to mark is still written. Only reached
 * once the restore is done (`mirrorStatsToSession`).
 */
function mirrorStatsIfChanged() {
  if (_mirrorTimer) {
    clearTimeout(_mirrorTimer);
    _mirrorTimer = null;
  }
  const snapshot = snapshotStatsForSession();
  const json = JSON.stringify(snapshot);
  if (json === _mirroredStatsJson) return;
  _mirroredStatsJson = json;
  const forget = () => { if (_mirroredStatsJson === json) _mirroredStatsJson = null; };
  try {
    const written = chrome.storage.session?.set({ [SESSION_STATS_KEY]: snapshot });
    if (written?.catch) written.catch(forget);
    else if (!written) forget();
  } catch {
    forget(); // storage.session unavailable — nothing to mirror to
  }
}

let _persistTimeout = null;
function schedulePersistTabStats() {
  // The session mirror is written immediately — an SW kill before the
  // debounced local write then loses nothing (§5.9). With `quietStats` it is
  // written once per burst; `scheduleStatsMirror` says what that can lose.
  if (isFeatureEnabled('quietStats')) scheduleStatsMirror();
  else mirrorStatsToSession();
  if (_persistTimeout) clearTimeout(_persistTimeout);
  _persistTimeout = setTimeout(() => {
    void persistTabStats();
    _persistTimeout = null;
  }, 1500);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStats.delete(tabId);
  clearEarlyCssForTab(tabId); // §5.11
  forgetBadge(tabId, { closed: true });

  // Delete again after the restore: closing a tab is one of the events that
  // wakes a terminated worker, and the restore would otherwise resurrect the
  // closed tab's entry from storage before the write-back (§4.14).
  ensureStatsRestored()
    .then(() => {
      tabStats.delete(tabId);
      return persistTabStats();
    })
    .catch(() => { });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' && !tabStats.has(tabId)) {
    resetTabStats(tabId, changeInfo.url || tab?.url || '');
  }
});

// §4.25 — `onRuleMatchedDebug` (and the declarativeNetRequestFeedback
// permission) only function in unpacked/developer-mode installs. In the packed
// CRX the event object is undefined, no listener registers, and every
// network-side counter (tabStats.blocked, trackers, badge, logger network
// events) silently stays at 0. Feature-detect once and expose the result via
// GET_INIT_DATA / GET_TAB_STATS / GET_DAILY_BLOCKED_TOTAL as
// `networkStatsAvailable`, so the UI can label the counters honestly
// ("requires developer mode") instead of showing a misleading zero.
const networkStatsAvailable =
  typeof chrome.declarativeNetRequest?.onRuleMatchedDebug?.addListener === 'function';

if (networkStatsAvailable) chrome.declarativeNetRequest.onRuleMatchedDebug.addListener((info) => {
  const { request, rule } = info;

  // 1. Determine action from ID ranges (new robust system)
  let actionLabel = 'block';

  const id = rule.ruleId;
  const ruleset = rule.rulesetId || '';

  // Static rulesets the compiler writes are numbered by what a rule does:
  // header rules (`$csp=`, `$inline-script`) from 2,000,000, exceptions from
  // 1,000,000, and everything that blocks or redirects below
  // (HEADER_RULE_ID_START in scripts/header-rules.mjs). A header rule matches
  // on every load of a page it names and blocks nothing, so it is not counted.
  if (id >= 2000000) {
    actionLabel = 'modify';
  } else if (id >= 1000000) {
    actionLabel = 'allow';
  } 
  // Rulesets that are not numbered that way. `ubo-unbreak` and `anti-adblock`
  // used to be listed here as allow-only; both are compiled, both hold blocks,
  // and their ids say which is which.
  else if (['system-unbreak', '_allowlist'].some(r => ruleset.includes(r))) {
    actionLabel = 'allow';
  }
  // Handle Dynamic Rules categorization
  else if (ruleset === '_dynamic') {
    if (id >= 990000) {
      actionLabel = 'allow';
    } else if (id === DNR_HTTPS_RULES_START) {
      actionLabel = 'upgrade';
    } else if (id >= 800000 && id < 900000) {
      actionLabel = 'modify';
    }
  }

  if (request.tabId >= 0 && actionLabel === 'block') {
    const stats = ensureTabStatsEntry(request.tabId, request.url);
    stats.blocked++;
    incrementDailyBlockedTotal();

    // Classify as tracker if from privacy/malware lists OR matches tracker keywords
    const isTracker = (ruleset === 'easyprivacy' || ruleset === 'malware') ||
      (trackerMatcher?.matches(request.url));
    if (isTracker) {
      stats.trackers++;
    }

    updateBadge(request.tabId);
    schedulePersistTabStats();
  }

  // Broadcast to Logger. What the row needs is worked out only when it is
  // about to be sent: the URL parse, the entity lookup and a second run of
  // the tracker matcher are the cost of a broadcast nobody may be reading.
  publishLoggerEvent((timestamp) => {
    let entity = '';
    try {
      const hostname = normalizeHostname(new URL(request.url).hostname);
      entity = wasmReady ? resolve_entity(hostname) : '';
    } catch {}

    return {
      type: 'network',
      action: actionLabel,
      isTracker: actionLabel === 'block' && (
        ruleset === 'easyprivacy' ||
        ruleset === 'malware' ||
        !!trackerMatcher?.matches(request.url)
      ),
      url: request.url,
      method: request.method,
      resourceType: request.type,
      rulesetId: rule.rulesetId,
      ruleId: rule.ruleId,
      entity,
      timestamp,
    };
  });
});

function broadcastLoggerEvent(event) {
  // Send to all open extension pages (options, popup)
  chrome.runtime.sendMessage({
    type: 'LOGGER_EVENT',
    payload: event,
  }).catch(() => { }); // Ignore if no one is listening
}

// ── Who is reading the logger (`quietStats`) ───────────────────────────────
// The logger is a tab of the options page. When the page opens it says so
// (LOGGER_SUBSCRIBE, with an id of its own), when it closes it says that
// (LOGGER_UNSUBSCRIBE), and it answers every LOGGER_EVENT with its id
// (src/options/logger-link.js). The worker broadcasts only while a page is on
// record, and keeps the record in storage.session, which outlives a worker
// and not the browser session: the next worker reads it and goes on.
//
// A page can go without saying so (a crash, a discarded tab, a message lost
// in the unload). The answer is the check: the first event nobody answers
// ends the subscription, so a vanished page costs the events of one message
// round trip and nothing after. An event sent before the latest hello proves
// nothing about the page that said it, and is not counted (`loggerHello`).
//
// Three states: pages on record (send), none (send nothing, work out
// nothing), and no record at all, which is the first worker life of a browser
// session with the flag on, or a record that could not be read. Then one event
// is sent as a question, the ones behind it are held, and its answer decides.
// While the record is still being read, events are held as well.
const LOGGER_PAGES_KEY = 'nullify:loggerPages';
// What the logger view keeps (options.js, `maxEvents`): an older held event
// would be pushed out of the view by the newer ones behind it.
const LOGGER_HELD_MAX = 1000;
const LOGGER_PAGES_MAX = 8;
const loggerPages = new Set();
let loggerPagesKnown = false;   // has this worker life read the record, or been told by a page?
let loggerUndecided = false;    // there was no record to read
let loggerQuestionOut = false;  // an event is out as the question
let loggerHello = 0;            // counts LOGGER_SUBSCRIBE messages
let loggerHeld = [];            // [{ at, make }] waiting for the record or for the answer
let loggerRowsBuilt = 0;        // how many rows were worked out (tests)
let _loggerRecordRead = null;

let _sessionNotesPromise = null;
/**
 * What earlier worker lives of this browser session left in storage.session
 * for this one, read once in a worker life and only when something asks.
 * Never rejects: what cannot be read is null.
 */
function readSessionNotes() {
  if (!_sessionNotesPromise) {
    _sessionNotesPromise = (async () => {
      try {
        const data = await chrome.storage.session.get([LOGGER_PAGES_KEY, PRIVACY_APPLIED_KEY]);
        return data && typeof data === 'object' ? data : null;
      } catch {
        return null;
      }
    })();
  }
  return _sessionNotesPromise;
}

// ── Records kept for a flag, and the value they were kept under ────────────
// `quietStats` keeps a record in storage.session that the next worker
// believes: who is reading the logger. Such a record is true only for as long
// as every worker since it was written ran with the flag on. A worker with
// the flag off broadcasts to everyone, is told nothing and records nothing,
// so a record that sat through one describes another time: after on, off, on
// in one browser session it said "nobody is reading" to a logger that had
// been opened in between.
//
// So the value each such flag had at the last worker start is itself on
// record, in storage.local under FLAGS_SEEN, which the start-up read of the
// memory cache carries at no call of its own. A start that finds a flag
// switched differently removes the record kept under the other value before
// anything acts on it, and only then notes the new value. With no flag ever
// stored there is nothing to compare and nothing is written or removed.
//
// The order is such that a worker stopped half way never leaves a record that
// will be believed: turning off, the note goes first and the record second;
// turning on, the record goes first and the note last. Where the start-up
// read failed the last value is not known: the record is removed and not
// believed in this worker life, and the note is left for a start that can
// read it. A flag whose value changes within a worker life (a later refresh
// of the memory cache reads it differently) is dealt with the same way.
// `privacyApplyOnChange` keeps one as well: what the browser's privacy
// controls were last told. A worker with that flag off writes the controls
// without looking at the record or touching it, so the same holds.
const RECORD_KEYS = { quietStats: LOGGER_PAGES_KEY, privacyApplyOnChange: PRIVACY_APPLIED_KEY };
// flag -> what this worker life forgets with the record.
const RECORD_RESETS = {
  quietStats: () => resetLoggerRecord(),
  privacyApplyOnChange: () => { privacyApplied = null; privacyRecordStored = false; },
};
// flag -> true once this worker life has stopped believing what
// storage.session holds for it: it starts from nothing and writes its own.
const recordVoid = {};
// flag -> the value this worker life last settled (absent before the first).
const recordFlagSettled = {};
// FLAGS_SEEN as this worker life read or wrote it; null while not known.
let recordFlagsSeen = null;
// Has this worker life been handed the flags and what they were last seen as,
// or been told that they could not be read? From then on there is nothing
// left to read for (`recordFlagsReady`).
let recordFlagsNoted = false;
let _recordFlagsChain = Promise.resolve();

/**
 * The flags have just been read (`refreshMemoryCache`): compare them with
 * what they were last seen as. One comparison at a time. Never rejects: a
 * step that fails leaves the distrust in place and is reported.
 */
function noteRecordFlags(seenStored, { read = true } = {}) {
  recordFlagsNoted = true;
  _recordFlagsChain = _recordFlagsChain
    .then(() => settleRecordFlags(seenStored, read))
    .catch((err) => { reportError('recordFlags', err); });
  return _recordFlagsChain;
}

async function settleRecordFlags(seenStored, read) {
  if (read && recordFlagsSeen === null) {
    recordFlagsSeen = seenStored && typeof seenStored === 'object' && !Array.isArray(seenStored)
      ? { ...seenStored }
      : {};
  }
  const turnedOn = [];
  const turnedOff = [];
  for (const flag of Object.keys(RECORD_KEYS)) {
    const on = isFeatureEnabled(flag);
    // What it was: as this life settled it, else as the last start noted it,
    // else not known, which is a change whichever way the flag is now.
    const was = flag in recordFlagSettled
      ? recordFlagSettled[flag]
      : (recordFlagsSeen ? recordFlagsSeen[flag] === true : null);
    recordFlagSettled[flag] = on;
    if (was !== on) (on ? turnedOn : turnedOff).push(flag);
  }
  const changed = [...turnedOn, ...turnedOff];
  if (changed.length === 0) return;
  for (const flag of changed) {
    recordVoid[flag] = true;
    RECORD_RESETS[flag]();
  }
  const note = async (flags, value) => {
    if (!recordFlagsSeen) return true; // never read: left for a start that can read it
    const next = { ...recordFlagsSeen };
    for (const flag of flags) {
      if (value) next[flag] = true;
      else delete next[flag];
    }
    try {
      await setStorage(StorageKeys.FLAGS_SEEN, next);
      recordFlagsSeen = next;
      return true;
    } catch (err) {
      reportError('recordFlags:note', err);
      return false;
    }
  };
  if (turnedOff.length > 0) await note(turnedOff, false);
  let removed = true;
  try {
    await chrome.storage.session.remove(changed.map((flag) => RECORD_KEYS[flag]));
  } catch (err) {
    removed = false;
    // The privacy record may still be there: the unconditional path tries
    // again before it writes (`dropPrivacyRecord`).
    if (changed.includes('privacyApplyOnChange')) privacyRecordStored = true;
    reportError('recordFlags:remove', err);
  }
  // Only a record that is gone may be followed by "this flag is on": with the
  // note unwritten, the next start does all of this again.
  if (turnedOn.length > 0 && removed) await note(turnedOn, true);
}

/**
 * Resolves once this worker life knows what its record flags' records are
 * worth: the flags have been read, and what they were last seen as, and the
 * two have been compared (`settleRecordFlags`). Whatever believes a record,
 * or chooses a path by a record flag, waits for this first. Never rejects.
 *
 * It waits for those two keys of storage.local and for nothing else. Not for
 * the start: the start's critical stages include the rule-data pass and, on
 * the first start after an install or an update, the index build, which
 * takes seconds and can hang on a stuck IndexedDB transaction. A settings
 * change that arrived during that waited for all of it, with every flag
 * unset, before it was applied; before there were record flags it was
 * applied at once.
 *
 * So: where the start's own read of the memory cache has delivered the two
 * keys (or has failed to), there is nothing to wait for but a comparison
 * that may be running. Where it has not yet, they are read here, in one
 * call, and compared; the start's read of the same keys, when it comes,
 * finds the comparison made and changes nothing. That read is the whole
 * cost: for a user who never stored a flag, the earliest settings change of
 * a worker life makes one read it did not make before, and no other call.
 */
async function recordFlagsReady() {
  // Delivered already: nothing is read, and this is the two turns it was
  // when it waited for a start that had long finished, so that the order of
  // an ordinary start's calls is the recorded one.
  await (recordFlagsNoted ? null : readRecordFlagsNow());
  await _recordFlagsChain;
}

let _recordFlagsOwnRead = null;

/**
 * The two keys, read ahead of the start. A read that fails is what a failed
 * start-up read is: the flags stay as they are, and no record is believed
 * (`settleRecordFlags` with nothing read). Never rejects.
 */
function readRecordFlagsNow() {
  if (!_recordFlagsOwnRead) {
    _recordFlagsOwnRead = (async () => {
      let data = null;
      try {
        data = await getStorageBulk([StorageKeys.FEATURE_FLAGS, StorageKeys.FLAGS_SEEN]);
      } catch (err) {
        if (!(err instanceof StorageReadError)) throw err;
        reportError('recordFlags:storageRead', err);
      }
      // The start's own read came in while this one was out: its comparison stands.
      if (recordFlagsNoted) return;
      if (!data) {
        await noteRecordFlags(undefined, { read: false });
        return;
      }
      // The flags as stored, which is what the start's reads will make them.
      cachedFeatureFlags = normalizeFeatureFlags(data[StorageKeys.FEATURE_FLAGS]);
      cachedStoredFeatureFlags = data[StorageKeys.FEATURE_FLAGS];
      await noteRecordFlags(data[StorageKeys.FLAGS_SEEN]);
    })().catch((err) => { reportError('recordFlags:ownRead', err); });
  }
  return _recordFlagsOwnRead;
}

let loggerRecordEpoch = 0;

/** The flag changed, or its record is not to be believed: forget who was reading. */
function resetLoggerRecord() {
  loggerRecordEpoch++;
  _loggerRecordRead = null;
  loggerPages.clear();
  loggerPagesKnown = false;
  loggerUndecided = false;
  loggerQuestionOut = false;
  const held = loggerHeld;
  loggerHeld = [];
  if (held.length === 0) return;
  if (isFeatureEnabled('quietStats')) {
    // Still held, now for the question that a missing record asks.
    loggerHeld = held;
    void readLoggerRecord(); // never rejects
  } else {
    // The flag went off with rows waiting: everyone is sent everything again.
    for (const { at, make } of held) broadcastLoggerEvent(make(at));
  }
}

function readLoggerRecord() {
  if (!_loggerRecordRead) {
    const epoch = loggerRecordEpoch;
    _loggerRecordRead = recordFlagsReady()
      .then(() => (recordVoid.quietStats ? null : readSessionNotes()))
      .then((notes) => {
        // Forgotten meanwhile (`resetLoggerRecord`), or a page has said hello.
        if (epoch !== loggerRecordEpoch || loggerPagesKnown) return;
        const stored = recordVoid.quietStats ? undefined : notes?.[LOGGER_PAGES_KEY];
        if (Array.isArray(stored)) {
          for (const id of stored) if (isLoggerPageId(id)) rememberLoggerPage(id);
        } else {
          loggerUndecided = true;
        }
        loggerPagesKnown = true;
        releaseHeldLoggerEvents();
      })
      .catch((err) => { reportError('logger:record', err); });
  }
  return _loggerRecordRead;
}

const isLoggerPageId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 64;

function rememberLoggerPage(id) {
  loggerPages.delete(id);
  loggerPages.add(id);
  while (loggerPages.size > LOGGER_PAGES_MAX) loggerPages.delete(loggerPages.values().next().value);
}

function storeLoggerPages() {
  try {
    // A write that is refused is made good by the answers: see the states above.
    return Promise.resolve(chrome.storage.session.set({ [LOGGER_PAGES_KEY]: [...loggerPages] })).catch(() => { });
  } catch {
    return Promise.resolve();
  }
}

/**
 * Hand a row to the logger, if one is reading. `make(timestamp)` builds the
 * row and is called only for a row that is sent. With `quietStats` off it is
 * called at once and the row is broadcast, as it always was.
 */
function publishLoggerEvent(make) {
  if (!isFeatureEnabled('quietStats')) {
    broadcastLoggerEvent(make(Date.now()));
    return;
  }
  const at = Date.now();
  if (!loggerPagesKnown) {
    holdLoggerEvent(at, make);
    void readLoggerRecord(); // never rejects; `releaseHeldLoggerEvents` is its end
    return;
  }
  if (loggerPages.size > 0) {
    sendLoggerEvent(at, make);
  } else if (loggerUndecided) {
    if (loggerQuestionOut) {
      holdLoggerEvent(at, make);
    } else {
      loggerQuestionOut = true;
      sendLoggerEvent(at, make);
    }
  }
}

function holdLoggerEvent(at, make) {
  loggerHeld.push({ at, make });
  if (loggerHeld.length > LOGGER_HELD_MAX) loggerHeld.shift();
}

function releaseHeldLoggerEvents() {
  if (!loggerPagesKnown || loggerHeld.length === 0) return;
  const held = loggerHeld;
  loggerHeld = [];
  if (loggerPages.size > 0) {
    for (const { at, make } of held) sendLoggerEvent(at, make);
  } else if (loggerUndecided) {
    // The oldest goes out as the question (unless one is out); the rest wait for its answer.
    loggerHeld = held;
    if (!loggerQuestionOut) {
      loggerQuestionOut = true;
      const { at, make } = loggerHeld.shift();
      sendLoggerEvent(at, make);
    }
  }
  // Nobody is reading: the held rows are dropped, unbuilt.
}

function sendLoggerEvent(at, make) {
  const hello = loggerHello;
  loggerRowsBuilt++;
  let payload;
  try {
    payload = make(at);
  } catch (err) {
    // A row that cannot be built says nothing about who is reading. If it was
    // to be the question, the next row is.
    loggerQuestionOut = false;
    reportError('logger:row', err);
    return;
  }
  let sent;
  try {
    sent = chrome.runtime.sendMessage({ type: 'LOGGER_EVENT', payload });
  } catch (err) {
    sent = Promise.reject(err);
  }
  Promise.resolve(sent).then(
    (answer) => loggerAnswered(hello, isLoggerPageId(answer?.logger) ? answer.logger : null),
    () => loggerAnswered(hello, null), // no extension page is open at all
  );
}

function loggerAnswered(hello, id) {
  if (id) {
    const news = !loggerPages.has(id) || loggerUndecided;
    rememberLoggerPage(id);
    loggerUndecided = false;
    loggerQuestionOut = false;
    if (news) {
      void storeLoggerPages(); // never rejects
      releaseHeldLoggerEvents();
    }
    return;
  }
  // Sent before the latest hello: it may have left before that page listened.
  if (hello !== loggerHello) return;
  if (loggerPages.size === 0 && !loggerUndecided) return;
  loggerPages.clear();
  loggerUndecided = false;
  loggerQuestionOut = false;
  loggerHeld = [];
  void storeLoggerPages(); // never rejects
}

/**
 * A logger page says that it reads. The answer says whether that made it a
 * subscriber: only a page that was told `subscribed: true` says goodbye
 * (src/options/logger-link.js), so with the flag off a closing options page
 * sends nothing, as before there was anything to say.
 *
 * With the flag off this waits for what the start does anyway and makes no
 * call of its own. With it on, the pages already on record are read first: a
 * hello that starts a worker must not replace the record of a logger that
 * has been reading in another tab all along.
 */
async function subscribeLogger(id) {
  await recordFlagsReady();
  if (!isFeatureEnabled('quietStats')) return { ok: true, subscribed: false };
  if (!loggerPagesKnown) await readLoggerRecord();
  loggerHello++;
  rememberLoggerPage(id);
  loggerPagesKnown = true;
  loggerUndecided = false;
  loggerQuestionOut = false;
  releaseHeldLoggerEvents();
  await storeLoggerPages();
  return { ok: true, subscribed: true };
}

async function unsubscribeLogger(id) {
  await recordFlagsReady();
  if (!isFeatureEnabled('quietStats')) return { ok: true };
  if (!loggerPagesKnown) await readLoggerRecord();
  if (loggerPages.delete(id)) await storeLoggerPages();
  return { ok: true };
}

async function refreshAllBadges() {
  const tabs = await chrome.tabs.query({});
  // `quietStats` — this is the pass that puts every badge right, so it does
  // not take the worker's word for what is showing.
  badgeTextShown.clear();
  for (const tab of tabs) {
    if (tab.id != null) updateBadge(tab.id);
  }
}

// ── The badge (`quietStats`) ───────────────────────────────────────────────
// What this worker life last asked Chrome to show on a tab, for as long as
// nothing has cleared it since. A tab that is not in the map is one whose
// badge is not known, and is set. Chrome drops a tab's own badge text when the
// tab commits a new document, so the entry goes with the commit
// (`forgetBadge` in `handleCommitted`); a worker that restarts knows nothing
// and sets every tab once (`refreshAllBadges`).
const badgeTextShown = new Map(); // tabId -> text
// The colour never changes and is the same on every tab, so it is set as the
// extension's default, without a tab: nothing a tab does can clear that, and
// one call in a worker life is enough.
let badgeColourSet = false;
const badgeTimers = new Map(); // tabId -> the pause after an update
const badgeDue = new Set(); // tabs whose count moved during their pause

function badgeTextFor(tabId) {
  if (cachedSettings?.showBadge === false) return '';
  const count = tabStats.get(tabId)?.blocked || 0;
  return count > 999 ? '999+' : count > 0 ? String(count) : '';
}

/**
 * Show a tab's count now, then leave its badge alone for
 * STATS_QUIET_INTERVAL_MS; a count that moves meanwhile is shown when the
 * pause ends. A page that gets a hundred requests blocked while it loads has
 * its badge set a few times, not a hundred. The last value always arrives:
 * the pause is far shorter than the thirty seconds Chrome gives an idle
 * worker, and a worker stopped abruptly has every badge put right by the next
 * one (`refreshAllBadges`).
 */
function updateBadgeQuietly(tabId) {
  if (badgeTimers.has(tabId)) {
    badgeDue.add(tabId);
    return;
  }
  showBadge(tabId);
  badgeTimers.set(tabId, setTimeout(() => {
    badgeTimers.delete(tabId);
    if (badgeDue.delete(tabId)) updateBadgeQuietly(tabId);
  }, CONFIG.STATS_QUIET_INTERVAL_MS));
}

function showBadge(tabId) {
  const text = badgeTextFor(tabId);
  if (text && !badgeColourSet) {
    badgeColourSet = true;
    chrome.action.setBadgeBackgroundColor({ color: '#E74C3C' }).catch(() => { badgeColourSet = false; });
  }
  if (badgeTextShown.get(tabId) === text) return;
  badgeTextShown.set(tabId, text);
  chrome.action.setBadgeText({ text, tabId }).catch(() => {
    // Not shown after all (the tab is gone, as a rule): not known any more.
    if (badgeTextShown.get(tabId) === text) badgeTextShown.delete(tabId);
  });
}

/** The tab's badge is no longer what this worker set: the tab committed a new document, or closed. */
function forgetBadge(tabId, { closed = false } = {}) {
  badgeTextShown.delete(tabId);
  if (!closed) return;
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.delete(tabId);
  badgeDue.delete(tabId);
}

function updateBadge(tabId) {
  if (tabId == null || tabId < 0) return; // ignore non-tab requests (tabId = -1)

  if (isFeatureEnabled('quietStats')) {
    updateBadgeQuietly(tabId);
    return;
  }

  // Set the old way (the flag is off, or not read yet): what the paced path
  // believes this tab shows is no longer known to be so.
  badgeTextShown.delete(tabId);

  if (cachedSettings?.showBadge === false) {
    chrome.action.setBadgeText({ text: '', tabId }).catch(() => { });
    return;
  }

  const stats = tabStats.get(tabId);
  const count = stats?.blocked || 0;
  const text = count > 999 ? '999+' : count > 0 ? String(count) : '';

  chrome.action.setBadgeText({ text, tabId }).catch(() => { });
  chrome.action.setBadgeBackgroundColor({ color: '#E74C3C', tabId }).catch(() => { });
}

async function persistTabStats() {
  // §4.14 — never write a snapshot of memory that predates the restore.
  if (!_statsRestoreDone) {
    await ensureStatsRestored();
    // §3.1 — the restore's read failed: memory is still un-restored, so a
    // persist from here would write zeros. Write nothing; retry next time.
    if (!_statsRestoreDone) return;
  }
  const snapshot = snapshotStatsForSession();
  mirrorStatsToSession();
  await Promise.all([
    setStorage(StorageKeys.TAB_STATS, snapshot.tabStats),
    setStorage(StorageKeys.TOTAL_BLOCKED_TODAY, snapshot.totalBlockedToday),
    setStorage(StorageKeys.TOTAL_BLOCKED_DATE, snapshot.totalBlockedDate),
  ]).catch(() => { });
}

// ---------------------------------------------------------------------------
// Dynamic rules management
// ---------------------------------------------------------------------------

/**
 * Parse cosmetic (##) and exception (#@#) rules from a user filter text.
 * Returns a structure matching the cosmetic-rules.json shape, plus exceptions.
 */
function parseUserCosmeticRules(text) {
  const generic = [];
  const domainSpecific = {};
  const genericExceptions = [];
  const domainExceptions = {};

  for (const line of (text || '').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('!') || t.startsWith('[')) continue;

    // Exception first
    const exIdx = t.indexOf('#@#');
    if (exIdx !== -1 && !t.slice(0, exIdx).includes('#')) {
      const domain = t.slice(0, exIdx).trim();
      const sel = t.slice(exIdx + 3).trim();
      if (!sel) continue;
      if (domain) {
        (domainExceptions[domain] = domainExceptions[domain] || []).push(sel);
      } else {
        genericExceptions.push(sel);
      }
      continue;
    }

    // Scriptlet — skip (handled separately)
    if (t.includes('##+js(')) continue;

    const cosIdx = t.indexOf('##');
    if (cosIdx !== -1) {
      const domain = t.slice(0, cosIdx).trim();
      const sel = t.slice(cosIdx + 2).trim();
      if (!sel) continue;
      if (domain) {
        (domainSpecific[domain] = domainSpecific[domain] || []).push(sel);
      } else {
        generic.push(sel);
      }
    }
  }

  return { generic, domainSpecific, genericExceptions, domainExceptions };
}

// User-filter mutations are serialized through one in-flight promise chain
// (§4.6): two overlapping applyUserFilters runs both snapshot
// getDynamicRules() before either writes, so the second one's addRules reuses
// ids the first just claimed and Chrome rejects the batch.
let _userFilterOpChain = Promise.resolve();

function enqueueUserFilterOp(op) {
  const run = _userFilterOpChain.catch(() => {}).then(op);
  _userFilterOpChain = run.catch(() => {});
  return run;
}

// Test-only seam (see tests/sw-harness): lets the harness simulate "WASM
// compiled successfully and produced zero rules" — unreachable otherwise in
// Node, where the WASM module never initializes. Never set in production.
let _compileUserFiltersOverride = null;

/**
 * Compile user filters via the WASM compiler. Returns the compiled bundle, or
 * `null` when WASM is unavailable or threw — the ONLY cases in which the JS
 * fallback may run (§5.14). "WASM succeeded with zero rules" is a legitimate
 * outcome (e.g. the critical-path guard deliberately dropped every line) and
 * must not be resurrected by the less careful JS parser.
 */
// Which compiler produced the stored user-filter state (REVIEW-2026-12 W5).
const USER_FILTER_ENGINE_WASM = 'wasm';
const USER_FILTER_ENGINE_FALLBACK = 'js';

/** True when the real (WASM) user-filter compiler can be called. */
function isUserFilterCompilerAvailable() {
  return !!(_compileUserFiltersOverride || wasmReady);
}

// How long a user-filter apply waits for a WASM init that is still in flight.
// The binary is a local extension file, so this is normally a few
// milliseconds; the bound only stops a wedged init from wedging every save.
const WASM_INIT_WAIT_MS = 5000;

/**
 * Let an in-flight WASM init finish before compiling user filters.
 *
 * A message that WAKES the worker (the picker's save, Apply on the options
 * page) is dispatched while the async init is still fetching the binary. The
 * compile then found `wasmReady === false`, took the JS fallback — which drops
 * every `$domain=`/`$third-party`/`$important` line and every `##+js()` line
 * — and certified the result as applied. Never rejects: a failed init simply
 * leaves the fallback as the only compiler, as before.
 */
async function waitForWasmInitSettled() {
  if (wasmReady || !wasmReadyPromise) return;
  let timer;
  await Promise.race([
    wasmReadyPromise.then(() => {}, () => {}),
    new Promise((resolve) => { timer = setTimeout(resolve, WASM_INIT_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  // `wasmReady` is set by the continuation of the same promise in
  // startInitialization; yield once so that continuation has run.
  await Promise.resolve();
}

function compileUserFiltersViaWasm(filtersText) {
  const compileFn = _compileUserFiltersOverride || (wasmReady ? compile_user_filters : null);
  if (!compileFn) return null;
  try {
    return compileFn(filtersText || '', DNR_USER_RULES_START) || null;
  } catch (err) {
    console.error('[Nullify] WASM user filter compilation failed:', err);
    return null;
  }
}

/** A compiled DNR rule's meaning, without its id (Code review R8). */
function dnrRuleKey(rule) {
  return JSON.stringify([rule?.priority, rule?.action, rule?.condition]);
}

/** The DNR rules one line compiles to, by the compiler the full apply used. */
function compileLineAlone(line, useWasm) {
  if (useWasm) return compileUserFiltersViaWasm(line)?.dnrRules || [];
  const rule = parseSimpleNetworkRule(line, DNR_USER_RULES_START);
  return rule ? [rule] : [];
}

/**
 * PICKER-2026-09 SW2 — the skipped entries a reply may carry.
 *
 * APPEND_USER_FILTER is SENDER_ANY, so its reply reaches a renderer, and the
 * rest of My Filters is private from renderers (REVIEW-2026-08 §4.19). An
 * append recompiles every stored line, though, so its reply listed up to 20
 * of the user's own dropped lines: compiler drops since REVIEW-2026-09 §3.3
 * routed them here, and the WASM-down fallback's drops once it reported them.
 * The picker needs only its own line's entry (PK1: `skippedRules.find((s) =>
 * s.line === rule.trim())`), which the 20-entry cap could also push out of the
 * list. So an APPEND reply carries exactly that entry or none. The options
 * page's reply (extension pages only, no appended line) keeps the first 20.
 */
function skippedRulesForReply(skipped, appendedLine) {
  if (appendedLine === undefined) return skipped.slice(0, 20);
  const own = skipped.find((s) => s.line === appendedLine);
  return own ? [own] : [];
}

/**
 * Apply user-defined filters as dynamic DNR rules + cosmetic rules.
 * Internal: callers go through applyUserFilters / setAndApplyUserFilters /
 * appendUserFilterLine so runs never overlap.
 *
 * Returns `{network, cosmetic}` counts on success, or `{error}` when the DNR
 * write failed — in which case USER_FILTERS_APPLIED is NOT updated, so the
 * next startup retries the apply instead of skipping it forever (§4.6).
 * `appendedLine` is APPEND_USER_FILTER's line: the reply then lists that
 * line's own skipped entry and nothing else (see skippedRulesForReply).
 */
async function _applyUserFiltersNow(filtersText, { appendedLine } = {}) {
  const lines = (filtersText || '').split('\n').filter(Boolean);
  let newRules = [];
  let cosmeticRules = { generic: [], domainSpecific: {}, exceptions: [] };
  let userScriptlets = [];
  // §3.3 (REVIEW-2026-09) — lines the compiler refused because their options
  // cannot be expressed in DNR (B1: `$removeparam`, `$csp`, …). They ride the
  // same skip channel as preflight rejections so the options page says the
  // line was dropped instead of "Applied 0 network rules".
  let droppedLines = [];

  await waitForWasmInitSettled();
  const compiled = compileUserFiltersViaWasm(filtersText);
  const wasmSucceeded = compiled !== null;
  if (wasmSucceeded) {
    newRules = compiled.dnrRules || [];
    cosmeticRules = compiled.cosmeticRules || cosmeticRules;
    userScriptlets = compiled.scriptletRules || [];
    droppedLines = Array.isArray(compiled.droppedLines) ? compiled.droppedLines : [];
  } else if (lines.length > 0) {
    // JS fallback — only on actual WASM failure/unavailability (§5.14).
    let id = DNR_USER_RULES_START;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('!')) continue;
      const rule = parseSimpleNetworkRule(trimmed, id++);
      if (rule) {
        newRules.push(rule);
      } else if (!/^(?:\[|%|@@#)/.test(trimmed)
        && !['##', '#@#', '#?#', '#+js('].some((marker) => trimmed.includes(marker))) {
        // PICKER-2026-09 SW2 — a network line this parser cannot express
        // (`$domain=`, `$3p`, `$object`, …) vanished here with no record, so
        // the reply said nothing was wrong. Report it as the compiler reports
        // its own drops, and only a line the compiler reads as a network rule,
        // by its own tests: `should_skip_filter_line` skips a line starting
        // `[`, `%` or `@@#` (and `!` or blank, skipped above), a `#+js(` line
        // goes to the scriptlet branch, and a line holding `##`, `#@#` or
        // `#?#` is cosmetic. What this parser compiles is unchanged.
        droppedLines.push({ line: trimmed, reason: 'unsupported by the fallback compiler (WASM unavailable)' });
      }
    }
  }

  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const userRuleIds = existing
    .filter((r) => r.id >= DNR_USER_RULES_START && r.id < DNR_ALLOWLIST_START)
    .map((r) => r.id);

  // §4.16 — bound the batch BEFORE any DNR round-trip. A 2 MB paste (under the
  // text cap) compiles to ~150k rules; unbounded, that is 150k sequential
  // `updateDynamicRules` calls with the op chain held, and the worker is killed
  // long before it converges — then the next wake re-enters the same loop.
  // Ids are checked here too: `compile_user_filters` numbers from
  // DNR_USER_RULES_START with no ceiling, so past ~90k rules the ids cross into
  // the allowlist range, where the user-filter cleanup can no longer reclaim
  // them and `rebuildAllowlistRules` will happily delete them.
  const budgeted = [];
  let overBudgetCount = 0;
  let outOfRangeCount = 0;
  for (const rule of newRules) {
    if (!Number.isInteger(rule?.id) ||
        rule.id < DNR_USER_RULES_START ||
        rule.id >= DNR_ALLOWLIST_START) {
      outOfRangeCount++;
      continue;
    }
    if (budgeted.length >= MAX_USER_FILTERS_DNR_RULES) {
      overBudgetCount++;
      continue;
    }
    budgeted.push(rule);
  }

  // §4.15 — `updateDynamicRules` is all-or-nothing, so one bad line (IDN
  // urlFilter, non-RE2 regex) used to zero out the ENTIRE user ruleset.
  // Pre-validate what we can, then add in chunks and retry per-rule so a
  // rejection only drops the offending rule.
  const { vetted, skipped: preflightSkipped } = await preflightUserDnrRules(budgeted);
  // Compile-stage drops come first: they are the earliest failure, and
  // `id: null` + `line` is the shape the options page renders as the line
  // text (no DNR id was ever assigned).
  const skipped = droppedLines.map((dropped) => ({
    id: null,
    reason: typeof dropped?.reason === 'string' ? dropped.reason : 'unsupported line',
    line: typeof dropped?.line === 'string' ? dropped.line : '',
  }));
  skipped.push(...preflightSkipped);
  if (outOfRangeCount > 0) {
    skipped.push({
      id: null,
      reason: `${outOfRangeCount} rule(s) outside the user id range [${DNR_USER_RULES_START}, ${DNR_ALLOWLIST_START})`,
    });
  }
  if (overBudgetCount > 0) {
    skipped.push({
      id: null,
      reason: `${overBudgetCount} rule(s) over the ${MAX_USER_FILTERS_DNR_RULES}-rule dynamic budget`,
    });
  }

  let appliedNetworkRules = 0;
  const appliedIds = new Set();

  // `userFiltersOneUpdate` — the removal and every add in one call.
  //
  // The steps below are a removal of every user rule, then an add for each
  // fifty rules: three calls for a hundred rules. A worker that is stopped
  // between them leaves the user with none of their network rules, or with
  // the first fifty, hundred, ... of them. Where the text was changed the
  // next worker start sees that the applied marker is not the text and
  // applies again. Where the same text was applied again (saved unchanged
  // from the options page) the marker already is the text, nothing applies
  // again, and the rules stay missing until the user next edits their
  // filters. Blocking rules and the user's own `@@` exceptions alike.
  //
  // One call cannot leave that: Chrome applies an `updateDynamicRules` whole
  // or not at all, removals before additions. A worker stopped before Chrome
  // has taken the call leaves the old rules live; stopped after, the new
  // ones. Nothing in between exists.
  //
  // A batch Chrome refuses (a rule the preflight above could not vet, or no
  // room left) changes nothing, so the old rules are still live, and which
  // rule was at fault is found the way it always was: by the steps below,
  // with the window they have. That is the one case left with a window, and
  // it needs a rule Chrome refuses.
  //
  // And nothing to remove with nothing to add is no call at all: a filter
  // text with no network line, which is every picker save of a user who has
  // none, used to send an empty removal.
  let replacedAtOnce = false;
  if (isFeatureEnabled('userFiltersOneUpdate')) {
    if (userRuleIds.length === 0 && vetted.length === 0) {
      replacedAtOnce = true;
    } else {
      try {
        await updateDynamicRules({ removeRuleIds: userRuleIds, addRules: vetted });
        replacedAtOnce = true;
        appliedNetworkRules = vetted.length;
        for (const rule of vetted) appliedIds.add(rule.id);
      } catch {
        // Refused whole. The steps below say which rule, and report it.
      }
    }
  }
  // What the steps still have to add: everything, unless the one call did it.
  const pending = replacedAtOnce ? [] : vetted;

  // Clear the existing user-range IDs first. If even the removal fails, old
  // rules stay active; report failure to the caller instead of recording
  // success — storage and DNR must not diverge silently.
  if (!replacedAtOnce) {
    try {
      await updateDynamicRules({ removeRuleIds: userRuleIds });
    } catch (err) {
      reportError('userFilters:updateDynamicRules', err);
      return { error: `Failed to apply user filters: ${err?.message || String(err)}` };
    }
  }

  for (let i = 0; i < pending.length; i += USER_RULE_ADD_CHUNK) {
    const chunk = pending.slice(i, i + USER_RULE_ADD_CHUNK);
    try {
      await updateDynamicRules({ addRules: chunk });
      appliedNetworkRules += chunk.length;
      for (const rule of chunk) appliedIds.add(rule.id);
    } catch (chunkErr) {
      // §4.16 — classify before retrying. "This rule is malformed" is worth
      // isolating rule-by-rule; "the dynamic ruleset is full" is not — every
      // subsequent call fails identically, so the per-rule retry degenerates
      // into 50 guaranteed failures per chunk and never converges. Stop.
      if (isDnrCapacityError(chunkErr)) {
        const remaining = pending.length - i;
        skipped.push({
          id: chunk[0]?.id ?? null,
          reason: `dynamic rule capacity reached — ${remaining} rule(s) not applied: ${chunkErr?.message || String(chunkErr)}`,
        });
        break;
      }
      // Chunk rejected — isolate the offender(s) by retrying rule-by-rule.
      for (const rule of chunk) {
        try {
          await updateDynamicRules({ addRules: [rule] });
          appliedNetworkRules += 1;
          appliedIds.add(rule.id);
        } catch (ruleErr) {
          if (isDnrCapacityError(ruleErr)) {
            const remaining = pending.length - i - chunk.indexOf(rule);
            skipped.push({
              id: rule.id,
              reason: `dynamic rule capacity reached — ${remaining} rule(s) not applied: ${ruleErr?.message || String(ruleErr)}`,
            });
            i = pending.length; // stop the outer loop too
            break;
          }
          skipped.push({ id: rule.id, reason: ruleErr?.message || String(ruleErr) });
        }
      }
    }
  }
  // Code review R8 — a cut after compilation (budget, id range, preflight, a
  // per-rule rejection, a capacity stop) is reported by id or in aggregate,
  // never with a `line`. The appended rule is last in the batch, so it is the
  // first cut. For APPEND, find the appended line's own rules (compiled
  // alone, matched by content: an identical rule from another line is its
  // effect too) and, if none went live, report it with its line.
  // (A line the compiler already dropped has no rules, so it is never re-reported.)
  if (appendedLine !== undefined) {
    const own = new Set(compileLineAlone(appendedLine, wasmSucceeded).map(dnrRuleKey));
    const mine = newRules.filter((rule) => own.has(dnrRuleKey(rule)));
    if (mine.length > 0 && !mine.some((rule) => appliedIds.has(rule.id))) {
      const budgetedIds = new Set(budgeted.map((rule) => rule.id));
      const rule = mine[mine.length - 1];
      const reason = !budgetedIds.has(rule.id)
        ? (skipped.find((s) => s.id === null && !s.line
          && (rule.id >= DNR_USER_RULES_START && rule.id < DNR_ALLOWLIST_START ? /budget/ : /range/).test(s.reason))
          ?.reason ?? 'not applied')
        : (skipped.find((s) => mine.some((m) => m.id === s.id))?.reason
          ?? skipped.find((s) => /capacity/.test(s.reason))?.reason ?? 'not applied');
      skipped.push({ id: null, line: appendedLine, reason });
    }
  }
  // Honest total: every compiled rule that is not live in DNR, whether it was
  // truncated, out of range, rejected by preflight or lost to a capacity stop
  // — plus every line the compiler dropped before a rule existed (§3.3).
  const skippedNetworkTotal = newRules.length - appliedNetworkRules + droppedLines.length;
  if (skippedNetworkTotal > 0) {
    reportError(
      'userFilters:skippedRules',
      new Error(`${skippedNetworkTotal} user filter rule(s) skipped: ${skipped
        .slice(0, 5)
        .map((s) => `${s.id == null && s.line ? s.line : `#${s.id}`} ${s.reason}`)
        .join('; ')}`)
    );
  }

  if (!wasmSucceeded) {
    cosmeticRules = parseUserCosmeticRules(filtersText);
  } else if (
    (!cosmeticRules.generic?.length && !Object.keys(cosmeticRules.domainSpecific || {}).length &&
    !cosmeticRules.genericExceptions?.length && !Object.keys(cosmeticRules.domainExceptions || {}).length &&
    !userScriptlets.length && lines.length > 0)
  ) {
    cosmeticRules = parseUserCosmeticRules(filtersText);
  }

  await setStorage(StorageKeys.USER_COSMETIC_RULES, cosmeticRules);
  await setStorage(StorageKeys.USER_SCRIPTLET_RULES, userScriptlets);

  // CRITICAL: Clear memory caches so the next page load picks up the new rules immediately
  domainRulesCache.clear();
  _inFlightRules.clear();
  await db.clearPageBundles();

  // A user exception for a generic list selector can only be honored by
  // taking that selector out of the shared generic sheet, which is decided
  // when the index is built (publishGenericCosmetics). Compare against the
  // exception list the current split was built with — not against the
  // previous user filters — so an apply interrupted before this point is
  // repaired by the next one. Edits that leave the exception set alone (the
  // common case, and every picker save) skip the rebuild entirely.
  const builtSplit = await getStorageOrDefault(StorageKeys.GENERIC_EXCEPTION_PRONE, null);
  const builtWith = Array.isArray(builtSplit?.userExceptions) ? builtSplit.userExceptions : [];
  const wanted = userExceptionSelectorList(cosmeticRules);
  const splitIsStale =
    builtWith.length !== wanted.length || builtWith.some((selector, i) => selector !== wanted[i]);
  if (splitIsStale && (await db.hasFilterSources().catch(() => false))) {
    await queueActiveIndexRebuild();
  }

  // `docStartScriptlets` — the user's table is put on record as behind their
  // rules; compiling it is started and not waited for. This can reject (the
  // record could not be written), so it stands after everything that must
  // happen once the new rules are stored, the cache clears above among them,
  // and only the applied marker stands behind it: an apply cut short here is
  // applied again.
  await rebuildScriptletTables({ userOnly: true });

  // §4.15 — the marker is written LAST, after every piece of state it
  // certifies. It is the sole guard that lets startup skip the re-apply, so a
  // worker kill or a StorageQuotaError between the scriptlet store and here
  // must leave it unwritten: the user's new `##+js(...)` line would otherwise
  // be dead forever, and persisted page bundles would keep serving the
  // previous user cosmetic rules (their version key does not change on a
  // user-filter edit).
  // The engine is recorded before the marker it qualifies: "applied" must
  // never be readable without knowing which compiler it refers to (W5).
  await setStorage(
    StorageKeys.USER_FILTERS_APPLIED_ENGINE,
    wasmSucceeded ? USER_FILTER_ENGINE_WASM : USER_FILTER_ENGINE_FALLBACK
  );
  await setStorage(StorageKeys.USER_FILTERS_APPLIED, filtersText || '');

  const totalDomainSpecificRules = Object.values(cosmeticRules.domainSpecific || {})
    .reduce((sum, rules) => sum + (rules?.length || 0), 0);

  const counts = {
    network: appliedNetworkRules,
    cosmetic: (cosmeticRules.generic?.length || 0) + totalDomainSpecificRules,
    // §4.15 — per-rule skip report so the UI can say "N lines were dropped"
    // instead of pretending everything applied. Capped: reasons are for
    // display, not a full audit log.
    // Counted as "compiled but not live", so truncation, id-range drops,
    // preflight rejections and capacity stops are all included.
    skippedNetwork: skippedNetworkTotal,
    skippedRules: skippedRulesForReply(skipped, appendedLine),
  };

  log(`[AdBlock] Applied user filters: ${counts.network} network, ${counts.cosmetic} cosmetic, ${counts.skippedNetwork} skipped`);
  return counts;
}

// §4.15 — chunk size for dynamic-rule adds. Small enough that a rejected
// chunk's per-rule retry is cheap, large enough to keep call count low for
// multi-thousand-rule user lists.
const USER_RULE_ADD_CHUNK = 50;

/**
 * §4.16 — is this `updateDynamicRules` rejection about capacity rather than
 * about one malformed rule?
 *
 * Chrome's wording for the dynamic-rule ceiling has changed across versions
 * ("exceeds the maximum number of dynamic rules", "rule count exceeded",
 * quota), so match the family loosely. Getting it wrong in the false-negative
 * direction only costs a per-rule retry pass; in the false-positive direction
 * it drops the tail of a legitimate batch, so keep the pattern anchored on
 * capacity words, never on the generic "invalid rule".
 */
function isDnrCapacityError(err) {
  const message = String(err?.message ?? err ?? '');
  return /quota|maximum number|rule count|too many rules|exceeds? the (maximum|limit)|MAX_NUMBER_OF/i
    .test(message);
}

function isAsciiOnly(str) {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/**
 * §4.15 — validate compiled user DNR rules before handing them to Chrome.
 * Chrome requires `urlFilter` to be ASCII and `regexFilter` to be
 * RE2-compatible; the WASM compiler forwards patterns verbatim. Rules that
 * fail are returned in `skipped` (with a reason) instead of poisoning the
 * whole batch. `isRegexSupported` is feature-detected: where unavailable,
 * regex rules pass through and the chunked add isolates any rejection.
 */
async function preflightUserDnrRules(rules) {
  const vetted = [];
  const skipped = [];
  for (const rule of rules) {
    const condition = rule?.condition || {};
    if (typeof condition.urlFilter === 'string' && !isAsciiOnly(condition.urlFilter)) {
      skipped.push({ id: rule.id, reason: 'non-ASCII urlFilter (Chrome requires punycode/percent-encoding)' });
      continue;
    }
    if (typeof condition.regexFilter === 'string') {
      if (!isAsciiOnly(condition.regexFilter)) {
        skipped.push({ id: rule.id, reason: 'non-ASCII regexFilter' });
        continue;
      }
      if (!(await isRegexFilterSupported(condition.regexFilter, condition.isCaseSensitive === true))) {
        skipped.push({ id: rule.id, reason: 'regexFilter not supported by RE2' });
        continue;
      }
    }
    vetted.push(rule);
  }
  return { vetted, skipped };
}

async function isRegexFilterSupported(regex, isCaseSensitive) {
  const check = chrome.declarativeNetRequest?.isRegexSupported;
  if (typeof check !== 'function') return true; // packed-API drift: let the chunked add decide
  try {
    const result = await check.call(chrome.declarativeNetRequest, { regex, isCaseSensitive });
    return result?.isSupported !== false;
  } catch {
    return true;
  }
}

/** Serialized re-apply of already-stored user filters (startup path). */
function applyUserFilters(filtersText) {
  return enqueueUserFilterOp(() => _applyUserFiltersNow(filtersText));
}

/** Serialized store + apply (SET_USER_FILTERS path). */
function setAndApplyUserFilters(filtersText) {
  return enqueueUserFilterOp(async () => {
    await setStorage(StorageKeys.USER_FILTERS, filtersText);
    return _applyUserFiltersNow(filtersText);
  });
}

/**
 * Atomically append one filter line to the stored user filters and run the
 * same apply path as SET_USER_FILTERS. The read-modify-write happens inside
 * the chained op so concurrent appends cannot drop one another's line.
 */
function appendUserFilterLine(line) {
  return enqueueUserFilterOp(async () => {
    const current = (await getStorage(StorageKeys.USER_FILTERS)) || '';
    const trimmedLine = line.trim();
    const next = current
      ? (current.endsWith('\n') ? current + trimmedLine : `${current}\n${trimmedLine}`)
      : trimmedLine;
    if (utf8ByteLength(next) > MAX_USER_FILTERS_BYTES) {
      return { error: `User filters exceed ${MAX_USER_FILTERS_BYTES} byte limit` };
    }
    await setStorage(StorageKeys.USER_FILTERS, next);
    return _applyUserFiltersNow(next, { appendedLine: trimmedLine });
  });
}

// ---------------------------------------------------------------------------
// PICKER-2026-09 SW1 — the renderer-facing trust gate on APPEND_USER_FILTER.
//
// APPEND_USER_FILTER is SENDER_ANY and the element picker is its only sender,
// yet it checked nothing about what the line MEANT: a compromised renderer
// could write `@@||bank.example^`, `||x^$important`, `##+js(...)` or `##body`
// into My Filters. A denylist cannot close that. The privileged shapes are
// open-ended, and a JS test does not read the line the way the compiler does:
// a leading U+0085 fails `startsWith('@@')`, then Rust's `str::trim` strips it
// and compiles a live allow rule.
//
// So this is an ALLOWLIST of the two shapes the picker emits, tested on the
// line exactly as the compiler will read it:
//  1. First, JS `trim()` and Rust's `str::trim` must agree on where the line
//     starts and ends. They disagree on exactly U+0085 (only Rust strips it)
//     and U+FEFF (only JS does), so a line with either at an edge is refused.
//     Otherwise the rest of the gate reads the trimmed line, which is what
//     `appendUserFilterLine` stores and the compiler compiles. That line may
//     hold no control, line/paragraph separator or lone surrogate (Rust gets
//     U+FFFD for one), and may not end in an odd run of backslashes: the last
//     one escapes whatever comes next, be it the space the trim removed
//     (`#ad\ ` is not `#ad\`) or the comma that joins the next selector.
//  2. No extended-syntax marker anywhere. The compiler does not go by the
//     FIRST marker: it tests `#@#`, `#?#` and `+js(` before `##`, so
//     `example.com##div:has-text(x#@#y)` compiles as an exception and
//     `##.x,bank.example#?#body` hides bank.example's body. Refusing every
//     `#@` `#?` `#$` `#%` `#+` leaves `##` as the only marker a line can hold.
//  3. Then a cosmetic hide or a `||host` block, as below — nothing else.
//     No scope (hide hostname, `||` host, `domain=`) may reach past one
//     site: user cosmetic rules are looked up by walking every parent domain
//     with no suffix stop, and DNR's `||` anchors at any label, so `com##div`
//     hides on every .com site and `1##.login-form` on every x.x.x.1 host
//     (router and NAS admin pages). A scope may not be a public suffix, and
//     one whose last label is a number must be a whole IPv4 address. The
//     picker scopes to the page's own host, which is neither unless the page
//     sits on a listed suffix itself (`github.io`), where a saved rule would
//     blanket the suffix too.
// The options page (SET_USER_FILTERS, extension pages only) keeps full syntax.
// ---------------------------------------------------------------------------
const PICKER_RUST_SPACE = /^\p{White_Space}$/u;
const PICKER_LINE_INTERIOR = /[\p{Cc}\p{Cs}\u{2028}\u{2029}]/u;
const PICKER_EXTENDED_MARKER = /#[@?$%+]/;
// The picker's own hostname (the page's host less `www.`) for a scoped hide
// or `domain=`: ASCII lowercase labels, no wildcard, list or negation.
const PICKER_HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
// The longest a hostname can be (253 characters as written).
const MAX_HOSTNAME_LENGTH = 253;
// A last label the URL parser reads as a number (WHATWG "ends in a number":
// decimal, or `0x` hex), and the dotted quad it then serializes the host as.
// The parser yields no other numeric-tailed host, so nothing it produces is
// refused.
const PICKER_NUMERIC_TAIL = /(?:^|\.)(?:\d+|0x[0-9a-f]*)\.?$/;
const PICKER_IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
// `||` + the resource host PK2a validates (`[a-z0-9.-]`, or a bracketed IPv6
// literal), then `^`, or a path made only of what a WHATWG pathname keeps
// literally less the metacharacters PK2a truncates at (`$ ^ | *`) with an
// optional closing `^`; then an optional `$` option list.
const PICKER_NETWORK_LINE =
  /^\|\|([a-z0-9.-]+|\[[0-9a-f:]+\])(?:\^|\/[\w!%&'()+,\-.:;=@[\]~/]*\^?)(?:\$(.+))?$/;
// Option TOKENS (never substrings: `||x/important.png^` is not `$important`),
// exact and lowercase; `domain=` is handled on its own. The resource types
// PK2a maps, the rest of the plain types, and the party/case modifiers.
const PICKER_NETWORK_OPTIONS = new Set([
  'image', 'subdocument', 'media', 'object',
  'script', 'stylesheet', 'font', 'xmlhttprequest', 'ping', 'websocket', 'other',
  '3p', '1p', 'third-party', 'first-party', 'match-case',
]);
// Every procedural operator except the two the picker generates, matched as
// the planners match them (`:name(`, ASCII case-insensitive, at any depth).
// Built from the shared list, so an operator added there is refused here.
const PICKER_REFUSED_PROC_OP = new RegExp(`:(?:${PROC_OPS
  .filter((op) => op !== 'has-text' && op !== 'upward')
  .map((op) => op.replace(/[-.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|')})\\(`, 'i');
// `:has-text(/…/)` is the engine's regex form: `/.*/` matches every element.
const PICKER_HAS_TEXT_REGEX = /:has-text\(\s*\//i;
// At the top level, `:scope` and (CSS Nesting) a bare `&` are the root element.
const PICKER_DOCUMENT_ROOTS = new Set(['html', 'head', 'body', '*', ':root', ':scope', '&']);
const PICKER_CSS_ESCAPE = /\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([^\n\r\f]))/g;

/** Rust's `str::trim`: strips every White_Space code point (all in the BMP). */
function rustTrim(text) {
  let start = 0;
  let end = text.length;
  while (start < end && PICKER_RUST_SPACE.test(text[start])) start++;
  while (end > start && PICKER_RUST_SPACE.test(text[end - 1])) end--;
  return text.slice(start, end);
}

/** Would a rule scoped to `host` reach past one site? See 3. above. */
function isPickerScopeTooBroad(host) {
  // Longer than a hostname can be: not a host to block, and no scope.
  return host.length > MAX_HOSTNAME_LENGTH
    || isPublicSuffix(host)
    || (PICKER_NUMERIC_TAIL.test(host) && !PICKER_IPV4.test(host))
    // Code review R10 — the list's implicit `*` rule: a single label it does
    // not know (`lan`, `local`, `corp`, `home`) is a suffix all the same, so
    // `lan##.login-form` reached every *.lan router page. `localhost` too:
    // every *.localhost is loopback. A bracketed IPv6 literal is one host.
    || isPickerSingleLabel(host);
}

/**
 * Its trailing dots aside, has `host` no dot? Counted by hand:
 * `host.replace(/\.+$/, '')` is quadratic in a run of dots that is not at the
 * end, and a renderer chooses the `||` host of an APPEND_USER_FILTER line.
 */
function isPickerSingleLabel(host) {
  if (host.startsWith('[')) return false;
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 46) end -= 1;
  return end === 0 || host.lastIndexOf('.', end - 1) === -1;
}

/**
 * Split a selector list at its top-level commas: not inside parentheses,
 * brackets or quotes, and not escaped. `div:has-text(Mind, Body, Spirit)` is
 * one selector, and so is `[title="a, body"]`.
 */
function splitPickerSelectorList(selector) {
  const members = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '\\') {
      i++;
    } else if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[') {
      depth++;
    } else if ((ch === ')' || ch === ']') && depth > 0) {
      depth--;
    } else if (ch === ',' && depth === 0) {
      members.push(selector.slice(start, i));
      start = i + 1;
    }
  }
  members.push(selector.slice(start));
  return members;
}

/**
 * Is one top-level member of a selector list a bare document root? CSS reads
 * `BODY`, `\62 ody` and `*|body` as `body`, so this does too. It stops those
 * spellings only: `:is(body)`, `:where(html)`, `body:first-child` and plain
 * generics (`##div`) still blank a page. That is the recorded residual, since
 * a renderer can append anything the picker could.
 */
function isPickerDocumentRoot(member) {
  const name = member
    .replace(PICKER_CSS_ESCAPE, (_, hex, ch) => (hex
      ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff))
      : ch))
    .trim()
    .replace(/^\*?\|/, '')
    .toLowerCase();
  return PICKER_DOCUMENT_ROOTS.has(name);
}

/**
 * The APPEND_USER_FILTER gate: may a renderer append this line? True only for
 * the picker's two shapes, read as both trims read the line —
 *  - a cosmetic hide `[hostname]##selector`, where the selector is not a
 *    scriptlet (`+js(`), not a uBO HTML filter (leading `^`), holds no CSS
 *    comment, is not a bare document root, uses no procedural operator but
 *    `:has-text()` and `:upward()` (native `:has()` is CSS), and never the
 *    `:has-text(/regex/)` form;
 *  - a network block `||host^` or `||host/path[^]`, optionally followed by
 *    `$` and distinct tokens from PICKER_NETWORK_OPTIONS plus at most one
 *    `domain=<hostname>`.
 * Neither's hostname, host or `domain=` may reach past one site.
 * Pure: no storage, no chrome.* — the harness calls it directly.
 */
function isPickerSafeUserFilterLine(rawLine) {
  if (typeof rawLine !== 'string') return false;
  const line = rawLine.trim();
  if (!line || line !== rustTrim(rawLine)) return false;
  if (PICKER_LINE_INTERIOR.test(line)) return false;
  let backslashes = 0;
  while (backslashes < line.length && line[line.length - 1 - backslashes] === '\\') backslashes++;
  if (backslashes % 2 === 1) return false;
  if (PICKER_EXTENDED_MARKER.test(line)) return false;

  if (line.startsWith('||')) {
    // The network alphabet has no `#`; refused outright as well, so no widening
    // of it can let through `||[x,bank.example##body]^`, which the compiler
    // reads as a hide on bank.example.
    if (line.includes('#')) return false;
    const match = PICKER_NETWORK_LINE.exec(line);
    if (!match || isPickerScopeTooBroad(match[1])) return false;
    if (match[2] === undefined) return true;
    const seen = new Set();
    let domains = 0;
    for (const token of match[2].split(',')) {
      if (seen.has(token)) return false;
      seen.add(token);
      if (token.startsWith('domain=')) {
        const value = token.slice('domain='.length);
        if (++domains > 1 || !PICKER_HOSTNAME.test(value) || isPickerScopeTooBroad(value)) return false;
      } else if (!PICKER_NETWORK_OPTIONS.has(token)) {
        return false;
      }
    }
    return true;
  }

  const separator = line.indexOf('##');
  if (separator === -1) return false;
  const domain = line.slice(0, separator);
  if (domain && (!PICKER_HOSTNAME.test(domain) || isPickerScopeTooBroad(domain))) return false;
  const selector = line.slice(separator + 2);
  const trimmed = selector.trim();
  if (!trimmed || trimmed.startsWith('+js(') || trimmed.startsWith('^')) return false;
  if (selector.includes('/*')) return false;
  if (splitPickerSelectorList(selector).some(isPickerDocumentRoot)) return false;
  if (PICKER_REFUSED_PROC_OP.test(selector)) return false;
  if (PICKER_HAS_TEXT_REGEX.test(selector)) return false;
  return true;
}

// §5.6 — the ONLY `$options` this parser can express in DNR. Anything absent
// from this map makes the whole line unrepresentable, and the line is dropped.
const SIMPLE_RULE_RESOURCE_TYPES = {
  script: 'script', image: 'image', stylesheet: 'stylesheet',
  xmlhttprequest: 'xmlhttprequest', document: 'main_frame',
  subdocument: 'sub_frame', font: 'font', media: 'media',
  websocket: 'websocket', ping: 'ping', other: 'other',
};

// §5.6 — options that scope *cosmetic* filtering. An `@@…$ghide` line is a
// generic-hide exception, not a network allow; emitting `{action: allow}` for
// it switched off network blocking for the whole domain (§3.3's blanket-allow
// shape, verbatim). Recognized here purely so the line can be refused.
//
// Shared with the runtime parser rather than restated: a scope option this set
// misses becomes a network allow, which is the failure this guard exists to
// prevent, so a second hand-kept copy is the wrong shape for it.
const SIMPLE_RULE_COSMETIC_SCOPE_OPTIONS = COSMETIC_SCOPE_OPTIONS;

/**
 * Parse a simple ABP-style network rule into a DNR rule object.
 *
 * ONLY used on the WASM-down path for user filters; `compile_user_filters` is
 * the real parser. Sprint 3 unified three parsers behind fail-closed unknown-
 * modifier handling and left this one out, so `$badfilter` became an active
 * block, `$removeparam` became a plain domain block, `@@…$ghide` became a
 * blanket network allow and `$important` was silently downgraded — i.e. a
 * user's filters meant different things depending on whether WASM had
 * initialized. It now refuses anything it cannot represent exactly (§5.6).
 *
 * Fail-closed is the recoverable direction here: a dropped rule under-blocks
 * and is visible to the user, where a mis-parsed one silently over-blocks or
 * (worse, for an `@@` line) silently disables blocking.
 */
/**
 * §7.3 — find the `$` that starts the option list the way the build parser's
 * `splitPatternAndOptions` does, and for the same reasons: `$` is a regex
 * anchor and appears inside option values, so `lastIndexOf('$')` mis-splits.
 * Scan right to left, skip an escaped `\$`, and require the tail to look like
 * an option list.
 *
 * The head is matched case-INSENSITIVELY, which is where this deliberately
 * parts company with the build. `5.6: parseSimpleNetworkRule refuses every
 * option it cannot express` pins `$Script, image` as a script+image rule
 * ("like uBO's"), while the build's own head is lowercase-only and leaves
 * `$SCRIPT` in the pattern. Both cannot be right; until that is decided the
 * runtime keeps the behavior its tests pin, and the divergence is pinned as
 * well (`7.3: option-name case is the one divergence left`). Everything else
 * here mirrors scripts/build-rules.mjs `splitPatternAndOptions` (Track D's).
 */
const SIMPLE_RULE_OPTION_LIST_HEAD = /^~?(?:[13]p|[a-z][a-z0-9-]*)(?:[=,]|$)/i;

function splitSimpleRuleOptions(pattern) {
  for (let i = pattern.length - 1; i >= 0; i--) {
    if (pattern[i] !== '$' || (i > 0 && pattern[i - 1] === '\\')) continue;
    const tail = pattern.slice(i + 1);
    if (tail === '' || !SIMPLE_RULE_OPTION_LIST_HEAD.test(tail)) continue;
    return [pattern.slice(0, i), tail];
  }
  return [pattern, ''];
}

function parseSimpleNetworkRule(line, id) {
  const isException = line.startsWith('@@');
  const pattern = isException ? line.slice(2) : line;

  if (!pattern || pattern.length < 3) return null;
  if (pattern.includes('##') || pattern.includes('#@#') || pattern.includes('##+js')) return null;

  const [rawUrlFilter, optionsStr] = splitSimpleRuleOptions(pattern);
  let urlFilter = rawUrlFilter;
  let resourceTypes = null;

  // §5.6 — a trailing `$` with nothing after it is an option list the user
  // wrote and this parser could not read, so it keeps failing closed. The
  // build leaves it in the pattern; being STRICTER than the build is always
  // allowed, and `emit_runtime ⇒ emit_build` (§7.3) still holds.
  if (!optionsStr && /(^|[^\\])\$$/.test(rawUrlFilter)) return null;

  if (optionsStr) {
    const types = [];

    for (const raw of optionsStr.split(',')) {
      // Lowercased: §5.6 pins option matching as case-insensitive. See the
      // note on SIMPLE_RULE_OPTION_LIST_HEAD — the build disagrees, and that
      // is the one §7.3 shape left open rather than silently decided here.
      const option = raw.trim().toLowerCase();

      // A cosmetic-scope option means the line is not a network rule at all.
      // Never translate it into an `allow`.
      if (SIMPLE_RULE_COSMETIC_SCOPE_OPTIONS.has(option)) return null;

      const resourceType = SIMPLE_RULE_RESOURCE_TYPES[option];
      if (resourceType) {
        types.push(resourceType);
        continue;
      }

      // Everything else — `$important`, `$badfilter`, `$removeparam`, `$csp`,
      // `$redirect`, `$domain=`, `$third-party`, `~`-negated types, an empty
      // token from a trailing comma, or a bare `$` that was really part of the
      // URL pattern — changes the rule's meaning in a way this parser does not
      // implement. Drop the line rather than emit a rule that means something
      // else. `$domain=`/`$third-party` in particular NARROW a filter, so
      // ignoring them broadens a block (over-blocks) or an allow (silently
      // stops blocking).
      return null;
    }

    if (types.length > 0) resourceTypes = types;
  }

  urlFilter = urlFilter.trim();
  // §7.3 — a pattern made only of anchors and wildcards has no literal content
  // to match on. `||$script` used to emit `urlFilter: "||"`, which matches
  // nothing; the build refuses `||`, `|` and `^` outright. A bare `*` is the
  // browser-wide form the build expresses by dropping the urlFilter entirely —
  // refusing it here is the safe direction for a line the user typed.
  if (!urlFilter || !/[^|^*]/.test(urlFilter)) return null;

  const condition = { urlFilter };
  if (resourceTypes) condition.resourceTypes = resourceTypes;

  return {
    id,
    priority: isException ? DNR_USER_FILTER_PRIORITY.ALLOW : DNR_USER_FILTER_PRIORITY.BLOCK,
    condition,
    action: { type: isException ? 'allow' : 'block' },
  };
}

/**
 * §4.8 — server-side allowlist validation. Normalizes, dedupes, then splits
 * entries into `valid` (storable) and `rejected` (public suffixes, bare TLDs,
 * malformed hostnames). Every allowlist write path routes through this so a
 * `||co.uk^` allowAllRequests rule can never reach DNR, regardless of which
 * UI surface (or import file) supplied the entry.
 */
function partitionAllowlistInput(domains) {
  const valid = [];
  const rejected = [];
  for (const domain of normalizeAllowlist(domains)) {
    (isValidAllowlistDomain(domain) ? valid : rejected).push(domain);
  }
  return { valid, rejected };
}

/**
 * Read the authoritative allowlist from storage, validated (§4.8).
 *
 * §3.1 — every read-modify-write of the allowlist MUST start here, never from
 * `cachedAllowlist`. That cache is populated in stage 2 of `_criticalPromise`;
 * a message that reaches a freshly-woken worker before then sees an empty set,
 * and composing a "new" list from it silently deletes every stored entry.
 * Storage is the only source of truth that survives an SW kill.
 */
async function readStoredAllowlist() {
  return partitionAllowlistInput((await getStorage(StorageKeys.ALLOWLIST)) || []).valid;
}

/** Add a site to the per-site allowlist (disable blocking for domain). */
async function allowSite(domain) {
  const normalizedDomain = normalizeHostname(domain);
  if (!normalizedDomain || !isValidAllowlistDomain(normalizedDomain)) {
    return await readStoredAllowlist();
  }

  // Read-modify-write happens INSIDE the chained op so two concurrent adds
  // can't both snapshot the same base list and drop one another's entry — and
  // reads from STORAGE, not the memory cache, so a cold worker cannot compose
  // the new list from an empty set (§3.1).
  return enqueueAllowlistOp(async () => {
    const stored = await readStoredAllowlist();
    if (stored.includes(normalizedDomain)) {
      return stored;
    }
    const newAllowlist = stored.concat(normalizedDomain);
    await _rebuildAllowlistStateNow(newAllowlist);
    return newAllowlist;
  });
}

/**
 * Merge additional domains into the authoritative stored allowlist (union)
 * and rebuild dependent state. Serialized through the allowlist op chain.
 */
async function addAllowlistDomains(domains) {
  if (!Array.isArray(domains)) {
    throw new Error('ADD_ALLOWLIST_DOMAINS requires a domains array');
  }
  const { valid: additions, rejected } = partitionAllowlistInput(domains);

  return enqueueAllowlistOp(async () => {
    const stored = partitionAllowlistInput((await getStorage(StorageKeys.ALLOWLIST)) || []).valid;
    const merged = normalizeAllowlist([...stored, ...additions]);
    const changed =
      merged.length !== stored.length ||
      merged.some((entry, index) => entry !== stored[index]);
    if (changed) {
      await _rebuildAllowlistStateNow(merged);
    }
    return { allowlist: merged, rejected };
  });
}

/** Remove a site from the allowlist. */
async function disallowSite(domain) {
  const normalizedDomain = normalizeHostname(domain);
  if (!normalizedDomain) return await readStoredAllowlist();

  // §3.1 — same rule as allowSite: compose from stored state. Against an empty
  // memory cache the old code reported success for a removal it never made.
  return enqueueAllowlistOp(async () => {
    const stored = await readStoredAllowlist();
    if (!stored.includes(normalizedDomain)) {
      return stored;
    }
    const newAllowlist = stored.filter((entry) => entry !== normalizedDomain);
    await _rebuildAllowlistStateNow(newAllowlist);
    return newAllowlist;
  });
}

/**
 * §4.5 — stamp the allowlist band on rules from EITHER builder.
 *
 * The band is this worker's contract, not the compiler's: `build_allowlist_rules`
 * (wasm-core) carries its own priority literal, so without this the effective
 * priority silently depends on WASM health — the same user action would outrank
 * `system-unbreak`'s blocks with WASM down and lose to them with WASM up.
 */
function applyAllowlistPriorityBand(rules) {
  for (const rule of rules) {
    rule.priority = DNR_ALLOWLIST_PRIORITY;
  }
  return rules;
}

/** Rebuild DNR allow-all-requests rules from allowlist. */
async function rebuildAllowlistRules(allowlist) {
  // §4.8 backstop: this is the last stop before allowAllRequests rules reach
  // DNR — a public-suffix entry here would disable blocking for a whole TLD.
  const normalizedAllowlist = partitionAllowlistInput(allowlist).valid;
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const allowlistRuleIds = existing
    .filter((r) => r.id >= DNR_ALLOWLIST_START)
    .map((r) => r.id);

  let newRules;
  if (wasmReady) {
    try {
      newRules = build_allowlist_rules(normalizedAllowlist, DNR_ALLOWLIST_START);
    } catch (err) {
      console.error('[Nullify] WASM allowlist rule build failed:', err);
    }
  }

  if (!newRules) {
    // JS fallback — runs exactly when WASM init failed. It MUST emit the same
    // object the Rust builder does (`build_allowlist_rules`): Chrome rejects an
    // `allowAllRequests` rule that does not declare resourceTypes limited to
    // main_frame/sub_frame (§4.1), and a rejected batch means storage says
    // "allowlisted" while DNR keeps blocking.
    newRules = normalizedAllowlist.map((domain, i) => ({
      id: DNR_ALLOWLIST_START + i,
      priority: DNR_ALLOWLIST_PRIORITY,
      condition: {
        urlFilter: `||${domain}^`,
        resourceTypes: ['main_frame', 'sub_frame'],
      },
      action: { type: 'allowAllRequests' },
    }));
  }

  applyAllowlistPriorityBand(newRules);

  await updateDynamicRules({
    removeRuleIds: allowlistRuleIds,
    addRules: newRules,
  });
}

// ---------------------------------------------------------------------------
// Ruleset Groups (for split filter lists)
// ---------------------------------------------------------------------------
const RULESET_GROUPS = {
  'easylist': ['easylist', 'easylist_2', 'easylist_3', 'easylist_4'],
  'easyprivacy': ['easyprivacy', 'easyprivacy_2', 'easyprivacy_3'],
  'ubo-filters': ['ubo-filters', 'ubo-filters_2'],
};

// Static DNR rule counts for packaged rulesets. Populated at startup from
// `rules/ruleset-counts.json`, which `scripts/build-rules.mjs` emits. The
// literal defaults below are a frozen-in-time fallback if the build
// artifact is missing; they will drift, but keep budget checks working.
let RULESET_RULE_COUNTS = {
  // Keep in sync with rules/ruleset-counts.json (the authoritative build
  // artifact loaded just below) — e.g. system-unbreak gained a scoped-gstatic
  // rule (18 → 19). The large lists fell to one file each when bare
  // `||host^` filters began to share `requestDomains` rules: a stale number
  // here that is too high makes the budget fallback skip a ruleset that fits.
  'system-unbreak': 19,
  'ubo-unbreak': 1504,
  'anti-adblock': 1220,
  'malware': 9023,
  'ubo-filters': 3770,
  'ubo-filters_2': 0,
  'ubo-cookie-annoyances': 51,
  'ubo-quick-fixes': 25,
  'annoyances': 173,
  'easyprivacy': 9012,
  'easyprivacy_2': 0,
  'easyprivacy_3': 0,
  'easylist': 4022,
  'easylist_2': 0,
  'easylist_3': 0,
  'easylist_4': 0,
};

async function loadRulesetCountsFromBuild() {
  try {
    const url = chrome.runtime.getURL('rules/ruleset-counts.json');
    const res = await fetch(url);
    if (!res.ok) return;
    const counts = await res.json();
    if (counts && typeof counts === 'object') {
      RULESET_RULE_COUNTS = counts;
    }
  } catch (err) {
    console.warn('[Nullify] ruleset-counts.json load failed, using defaults:', err?.message || err);
  }
}

// Stability/safety lists first, then core blockers, then niche lists. Under
// tight static-rule budgets we prioritize ad blocking before tracker blocking,
// so every EasyList shard is attempted before any EasyPrivacy shard. §5.1 —
// with `rulesetDeltaApply` on the sequential fallback orders only the shards
// it still has to enable, so that holds among those: a shard Chrome already
// has enabled is left alone rather than re-attempted in its priority slot.
const RULESET_ENABLE_PRIORITY = [
  'system-unbreak',
  'ubo-unbreak',
  // Tens of rules, not thousands, and they are the counter-moves that keep
  // YouTube/Facebook working this week — cheap to keep and expensive to drop,
  // so it sits above the bulk lists in the budget fallback order.
  'ubo-quick-fixes',
  'easylist',
  'easylist_2',
  'easylist_3',
  'easylist_4',
  'malware',
  'ubo-filters',
  'anti-adblock',
  'annoyances',
  'ubo-cookie-annoyances',
  'ubo-filters_2',
  'easyprivacy',
  'easyprivacy_2',
  'easyprivacy_3',
];

/**
 * Get all underlying DNR ruleset IDs for a given list ID (UI-level ID).
 */
function getRulesetIdsForList(listId) {
  return RULESET_GROUPS[listId] || [listId];
}

function orderRulesetIdsByPriority(rulesetIds) {
  const priority = new Map(RULESET_ENABLE_PRIORITY.map((id, index) => [id, index]));
  return [...rulesetIds].sort((a, b) => {
    const aPriority = priority.get(a) ?? Number.MAX_SAFE_INTEGER;
    const bPriority = priority.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (aPriority !== bPriority) return aPriority - bPriority;
    return a.localeCompare(b);
  });
}

/**
 * Return the set of ruleset IDs that this extension actually declares in its
 * manifest. Used to filter out stale/unknown IDs before calling
 * chrome.declarativeNetRequest.updateEnabledRulesets, which rejects the whole
 * batch if any ID is unknown.
 */
function getManifestRulesetIds() {
  const rulesetIds = new Set();
  try {
    const manifest = chrome.runtime.getManifest();
    const resources = manifest?.declarative_net_request?.rule_resources || [];
    for (const resource of resources) {
      if (resource?.id) rulesetIds.add(resource.id);
    }
  } catch (err) {
    console.warn('[AdBlock] Failed to read manifest ruleset IDs:', err);
  }
  return rulesetIds;
}

// Boot-time invariant: every ruleset declared in the manifest must have an
// explicit slot in RULESET_ENABLE_PRIORITY, otherwise it falls to the lowest
// priority during budget fallback and silently loses to its peers. Run once
// at module load so misconfigurations fail loudly in dev rather than silently
// in production. See docs/REVIEW.md §6.3.
(function validateRulesetPriorityAgainstManifest() {
  const manifestIds = getManifestRulesetIds();
  if (manifestIds.size === 0) return; // pre-test or build environment
  const priorityIds = new Set(RULESET_ENABLE_PRIORITY);
  const missing = [...manifestIds].filter((id) => !priorityIds.has(id));
  const unknown = RULESET_ENABLE_PRIORITY.filter((id) => !manifestIds.has(id));
  if (missing.length === 0 && unknown.length === 0) return;
  const detail = `missing=[${missing.join(',')}] unknown=[${unknown.join(',')}]`;
  reportError(
    'rulesetPriority:mismatch',
    new Error(`RULESET_ENABLE_PRIORITY does not match manifest: ${detail}`),
    { fatal: true }
  );
})();

/**
 * Run the sequential priority fallback: disable everything, then enable
 * rulesets one at a time in priority order, stopping at Chrome's static rule
 * limit. Returns the list of IDs that could not be enabled.
 *
 * §5.1 — with `deltaOnly` (flag `rulesetDeltaApply`) the caller passes the
 * delta against getEnabledRulesets() and there is no reset: only
 * `disableRulesetIds` is disabled, so a ruleset that is already enabled is
 * never touched and no wake passes through a moment with every list off.
 */
async function applyRulesetsSequentially(enableRulesetIds, disableRulesetIds, { deltaOnly = false } = {}) {
  // Reset our static rulesets so budget checks start from a clean slate.
  const resetRulesetIds = deltaOnly
    ? disableRulesetIds
    : [...new Set(enableRulesetIds.concat(disableRulesetIds))];
  try {
    if (!deltaOnly || resetRulesetIds.length > 0) {
      await chrome.declarativeNetRequest.updateEnabledRulesets({
        disableRulesetIds: resetRulesetIds,
      });
    }
  } catch (resetErr) {
    console.warn('[AdBlock] Reset before sequential fallback failed:', resetErr);
  }

  const prioritizedRulesetIds = orderRulesetIdsByPriority(enableRulesetIds);
  const skippedRulesetIds = [];
  let availableStaticRuleCount = await chrome.declarativeNetRequest
    .getAvailableStaticRuleCount()
    .catch(() => Number.MAX_SAFE_INTEGER);

  for (const id of prioritizedRulesetIds) {
    const estimatedRuleCount = RULESET_RULE_COUNTS[id] ?? 0;
    if (estimatedRuleCount > 0 && estimatedRuleCount > availableStaticRuleCount) {
      skippedRulesetIds.push(id);
      continue;
    }

    try {
      await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: [id] });
      availableStaticRuleCount = await chrome.declarativeNetRequest
        .getAvailableStaticRuleCount()
        .catch(() => availableStaticRuleCount);
    } catch (seqErr) {
      // Log every failure — previously only rule-limit errors were
      // recorded, which silently hid missing/malformed ruleset errors.
      console.warn(`[AdBlock] Enable ruleset "${id}" failed:`, seqErr?.message || seqErr);
      skippedRulesetIds.push(id);
    }
  }

  return skippedRulesetIds;
}

/** Apply all enabled static rulesets, respecting Chrome's global rule count limits. */
// §7.9 — serialized: the options page flips a card optimistically and leaves
// the control live, so a list clicked off and straight back on runs this twice
// at once. Unserialized, the second run's getEnabledRulesets() snapshot can
// predate the first run's write. Then the delta comes out empty, nothing is
// sent, and the first run's disable is final. Storage, the effective map and
// the options toggle all say ON while the ruleset is OFF in Chrome. Internal:
// callers go through applyRulesets.
function applyRulesets() {
  return enqueueRulesetOp(_applyRulesetsNow);
}

async function _applyRulesetsNow() {
  // §7.4(c) — a failed read here used to reject out of `ensureBackgroundSetup`
  // and be reported as a FATAL error for the whole background setup, for
  // something narrow and recoverable. Skip the apply instead: static rulesets
  // persist across worker lives, so leaving them alone keeps the user's last
  // applied state, whereas degrading the read to `{}` would enable every list
  // the user turned off — the §3.1 shape. The effective map is returned so the
  // caller reports what Chrome is actually enforcing rather than what was
  // asked for.
  let storedEnabledRulesets;
  try {
    storedEnabledRulesets = (await getStorage(StorageKeys.ENABLED_RULESETS)) || {};
  } catch (err) {
    if (!(err instanceof StorageReadError)) throw err;
    reportError('applyRulesets:storageRead', err);
    return getEffectiveEnabledRulesetsMap();
  }
  const enabledMap = normalizeEnabledRulesetsMap(storedEnabledRulesets);

  const manifestRulesetIds = getManifestRulesetIds();
  const enableRulesetIds = [];
  const disableRulesetIds = [];
  const unknownRulesetIds = [];

  // Derived from ALL_KNOWN_LIST_IDS — a re-declared literal here silently
  // drifted from it, so newly added lists were never enabled (§5.7).
  for (const listId of ALL_KNOWN_LIST_IDS) {
    const rulesets = getRulesetIdsForList(listId);
    for (const rulesetId of rulesets) {
      // Filter out IDs that the manifest no longer declares. Passing an
      // unknown ID to updateEnabledRulesets rejects the entire batch, which
      // historically caused every ruleset to stay disabled on fresh install.
      if (manifestRulesetIds.size > 0 && !manifestRulesetIds.has(rulesetId)) {
        unknownRulesetIds.push(rulesetId);
        continue;
      }

      if (enabledMap[listId] === true || listId === 'system-unbreak') {
        enableRulesetIds.push(rulesetId);
      } else {
        disableRulesetIds.push(rulesetId);
      }
    }
  }

  if (unknownRulesetIds.length > 0) {
    console.warn('[AdBlock] Skipping ruleset IDs not declared in manifest:', unknownRulesetIds.join(', '));
  }

  // §5.1 — flag `rulesetDeltaApply`. The unconditional batch below re-sends
  // every ruleset on every SW start, and while it keeps failing (the shared
  // static pool stays short for as long as another DNR extension holds it)
  // the sequential fallback reset — disabled — all of them first: a window of
  // zero network blocking on every wake. Under the flag only the difference
  // against what Chrome already has enabled is applied: no call at all on a
  // steady-state wake, and nothing that is already enabled is ever touched.
  // `toDisable` is drawn from `disableRulesetIds`, so it can only hold a list
  // the user turned off: never `system-unbreak` (always wanted above), and
  // `ubo-unbreak` only on the user's own toggle. A snapshot that cannot be
  // read falls back to the unconditional batch — never skip an apply.
  let deltaOnly = false;
  let toEnable = enableRulesetIds;
  let toDisable = disableRulesetIds;
  // What Chrome has enabled, for as long as nothing below has changed it. On
  // a start where nothing is to be done this one reading also serves the log
  // line and the map this returns: they used to ask twice more.
  let enabledNow = null;
  if (isFeatureEnabled('rulesetDeltaApply')) {
    try {
      const alreadyEnabledIds = await chrome.declarativeNetRequest.getEnabledRulesets();
      const alreadyEnabled = new Set(alreadyEnabledIds);
      toEnable = enableRulesetIds.filter((id) => !alreadyEnabled.has(id));
      toDisable = disableRulesetIds.filter((id) => alreadyEnabled.has(id));
      deltaOnly = true;
      enabledNow = alreadyEnabledIds;
    } catch (snapshotErr) {
      console.warn('[AdBlock] Could not read enabled rulesets; applying the full set:', snapshotErr?.message || snapshotErr);
    }
  }

  try {
    // 1. Try batch operation first (most efficient)
    if (!deltaOnly || toEnable.length > 0 || toDisable.length > 0) {
      enabledNow = null; // about to change
      await chrome.declarativeNetRequest.updateEnabledRulesets({
        enableRulesetIds: toEnable,
        disableRulesetIds: toDisable,
      });
    }
  } catch (err) {
    // 2. Fall back to the sequential per-ruleset path for ANY error —
    // previously only rule-limit errors triggered the fallback, so a single
    // unknown/malformed ruleset would cause every other list to stay off.
    const isRuleLimitError = err?.message?.includes('exceeds the rule count limit');
    if (isRuleLimitError) {
      console.warn('[AdBlock] Batch enable failed due to rule limit. Falling back to sequential priority loading.');
    } else {
      console.warn('[AdBlock] Batch enable failed; falling back to sequential loading:', err?.message || err);
    }

    const skippedRulesetIds = await applyRulesetsSequentially(toEnable, toDisable, { deltaOnly });

    if (skippedRulesetIds.length > 0) {
      console.warn('[AdBlock] Skipped rulesets during sequential fallback:', skippedRulesetIds.join(', '));
    }
  }

  if (!enabledNow) {
    try {
      enabledNow = await chrome.declarativeNetRequest.getEnabledRulesets();
    } catch (err) {
      console.warn('[AdBlock] Failed to read enabled static rulesets:', err);
    }
  }
  if (enabledNow) log('[AdBlock] Enabled static rulesets:', enabledNow.join(', '));

  // Without a reading (the read just failed) the map asks once more itself.
  return getEffectiveEnabledRulesetsMap(enabledNow);
}

// Debounced cosmetic index rebuild — toggling several rulesets in quick
// succession (e.g. from the options UI) would otherwise trigger one full
// rebuild per toggle. Trailing-edge so the final state is always applied.
const REBUILD_DEBOUNCE_MS = 150;
let _rebuildIndexTimer = null;
let _rebuildIndexPromise = null;
let _rebuildIndexResolve = null;

function scheduleActiveIndexRebuild() {
  if (!_rebuildIndexPromise) {
    _rebuildIndexPromise = new Promise((resolve) => {
      _rebuildIndexResolve = resolve;
    });
  }
  if (_rebuildIndexTimer) clearTimeout(_rebuildIndexTimer);
  _rebuildIndexTimer = setTimeout(async () => {
    _rebuildIndexTimer = null;
    const resolve = _rebuildIndexResolve;
    _rebuildIndexPromise = null;
    _rebuildIndexResolve = null;
    try {
      if (await ensureFilterSourcesReady()) {
        await queueActiveIndexRebuild();
      }
    } catch (err) {
      // §3.2 — a failed rebuild leaves the index empty and every cosmetic and
      // scriptlet lookup dead. console.error kept GET_ERROR_REPORT reporting a
      // healthy extension; this is the one caller that can surface it.
      reportError('activeIndexRebuild:scheduled', err, { fatal: true });
    } finally {
      resolve?.();
    }
  }, REBUILD_DEBOUNCE_MS);
  return _rebuildIndexPromise;
}

/**
 * Enable or disable a static ruleset (or group) by ID. Serialized store +
 * apply, the shape `setAndApplyUserFilters` uses.
 *
 * §7.9 — the read-modify-write below used to sit outside the chain, so two
 * toggles of DIFFERENT lists at once lost one of them: each read the whole
 * map, changed its own key in its own copy, and the later write clobbered the
 * earlier one's. The user's click came back on by itself, with no error.
 * Inside the op it reads the map after the previous toggle has written it.
 * Calls `_applyRulesetsNow` rather than `applyRulesets` because this IS the
 * ruleset op — going through the wrapper would make the chain await itself.
 */
function setRulesetEnabled(rulesetId, enabled) {
  return enqueueRulesetOp(async () => {
    const meta = normalizeEnabledRulesetsMap(
      (await getStorage(StorageKeys.ENABLED_RULESETS)) || {}
    );
    meta[rulesetId] = enabled;
    await setStorage(StorageKeys.ENABLED_RULESETS, meta);

    const enabledMap = await _applyRulesetsNow();
    void scheduleActiveIndexRebuild();
    return enabledMap;
  });
}

/** @param {string[]|null} [enabledIds] what Chrome has enabled, when the caller has just read it */
async function getEffectiveEnabledRulesetsMap(enabledIds = null) {
  const activeRulesets = new Set(enabledIds ?? await chrome.declarativeNetRequest.getEnabledRulesets().catch(() => []));
  const effective = normalizeEnabledRulesetsMap({});

  for (const listId of ALL_KNOWN_LIST_IDS) {
    if (listId === 'system-unbreak') {
      effective[listId] = true;
      continue;
    }

    const rulesetIds = getRulesetIdsForList(listId);
    const enabledCount = rulesetIds.filter((id) => activeRulesets.has(id)).length;

    if (enabledCount === 0) effective[listId] = false;
    else if (enabledCount === rulesetIds.length) effective[listId] = true;
    else effective[listId] = 'partial';
  }

  return effective;
}

// ---------------------------------------------------------------------------
// Scriptlet injection
// ---------------------------------------------------------------------------

// Per-SW-session capability key the scriptlet bundle registers itself under.
// We don't expose this key to the page via any fixed name, and the registry
// property is installed non-enumerable + non-configurable so page scripts
// can't enumerate or shadow it. A page could still reach the bundle by
// guessing the key, but the 128-bit nonce makes that infeasible.
const SCRIPTLET_REGISTRY_KEY = (() => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return '__n_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
})();

// ---------------------------------------------------------------------------
// §5.25 — the trust boundary for privileged scriptlets
// ---------------------------------------------------------------------------
//
// uBO marks a handful of scriptlets `requiresTrust` and refuses any filter that
// names one unless the filter came from a trusted source. Nothing enforced that
// here. `trusted-set-constant` parses a value as JSON and installs the result
// at an arbitrary `window` path; `trusted-replace-fetch-response` rewrites
// arbitrary response bodies. Both were reachable from ANY filter the user could
// be induced to add — including, critically, through `APPEND_USER_FILTER`,
// which is SENDER_ANY. That made it a privilege escalation from a compromised
// renderer: append one line, get arbitrary code semantics injected into the
// MAIN world of the next page load.
//
// The gate lives here, at spec-build time, because this is the only layer that
// knows where a spec came from. Filtering in the page would be too late (the
// spec has already crossed into the renderer) and filtering at ingest would
// lose the distinction between a subscribed list and the user's own filters.
//
// The name set MIRRORS `TRUSTED_SCRIPTLETS` in src/scriptlets/index.js
// (registry keys, aliases included) rather than importing it: that module
// eagerly imports every scriptlet implementation and installs a MAIN-world
// global at load, so importing it would pull the entire scriptlet corpus into
// the service-worker bundle. tests/sw-harness/sw-scriptlet-trust.test.mjs pins
// the two lists against each other so they cannot drift.
const TRUSTED_ONLY_SCRIPTLETS = new Set([
  'trusted-set-constant', 'tsc', 'trusted-set',
  'trusted-click-element', 'tce',
  'trusted-edit-inbound-object', 'trusted-prevent-dom-bypass',
  'trusted-replace-argument', 'trusted-suppress-native-method',
  'trusted-replace-fetch-response', 'trfr', 'trusted-rpfr',
  'trusted-replace-xhr-response', 'trxr',
  'trusted-set-cookie', 'trusted-set-cookie-reload',
  'trusted-set-local-storage-item', 'trusted-set-session-storage-item',
  // uBO's `replace-node-text`/`rpnt` are aliases of the *trusted* scriptlet:
  // the replacement text is written straight into a <script> node.
  'trusted-replace-node-text', 'trusted-rpnt', 'replace-node-text', 'rpnt',
]);

/**
 * Filter-list sources whose rules may invoke a `requiresTrust` scriptlet.
 *
 * Today that is every list this extension ships or subscribes to — all curated
 * (uAssets, EasyList, malware-filter) — plus the built-in `system-unbreak`.
 * The set exists so that adding a custom-list subscription later is a
 * *deliberate* trust decision rather than an accidental one.
 */
const TRUSTED_FILTER_LIST_IDS = new Set(ALL_KNOWN_LIST_IDS);

/**
 * Scriptlet-dispatch diagnostics (§5.22, §5.25).
 *
 * `unknown` is the miss counter the page bundle keeps — 20.4% of the shipped
 * corpus names scriptlets with no implementation, and until now nothing in the
 * worker, popup, options page or build read `getUnknownScriptlets()`, so a
 * coverage regression was invisible in production. `refusedUntrusted` counts
 * specs this gate dropped, and `heldOnShieldHosts` the specs not dispatched
 * beside the YouTube shield (SHIELD_HELD_SCRIPTLETS): a rule that is held back
 * must not do nothing without a trace. All three surface through
 * GET_ERROR_REPORT.
 *
 * Bounded: a hostile page cannot make either map grow without limit.
 */
const MAX_SCRIPTLET_DIAGNOSTIC_KEYS = 200;
const scriptletDiagnostics = {
  unknown: new Map(),           // name -> misses observed in pages
  refusedUntrusted: new Map(),  // name -> specs refused by the trust gate
  heldOnShieldHosts: new Map(), // name -> specs held back on the shield's hosts
};
// REVIEW-2026-09 §5.4 — CHECK_SEMANTIC_AD counters. `attempted` counts texts
// that passed validation and reached the engine call; `refused` counts the
// ones the cap turned away. Plain totals, not per-key maps: the text itself is
// renderer-controlled and must never become a diagnostic key. `refused`
// climbing is the only signal that something is sending oversized text, which
// is otherwise a silent defense.
let semanticChecksAttempted = 0;
let semanticChecksRefused = 0;
// Injections Chrome refused because the document they named was gone by then
// (`injectionTargetGone`). A plain total: nothing about the page is kept.
// Like the maps above it lives as long as the worker does and is emptied by
// CLEAR_ERROR_REPORT, so it is read soon after what it is to measure.
let scriptletInjectionsPastTheirDocument = 0;

function bumpScriptletDiagnostic(map, name, count) {
  const key = typeof name === 'string' ? name.slice(0, 100) : String(name).slice(0, 100);
  const increment = Number.isFinite(count) && count > 0 ? Math.min(Math.floor(count), 1e6) : 1;
  if (!map.has(key) && map.size >= MAX_SCRIPTLET_DIAGNOSTIC_KEYS) return;
  map.set(key, (map.get(key) || 0) + increment);
}

function scriptletDiagnosticsSnapshot() {
  const toObject = (map) => Object.fromEntries(map);
  const total = (map) => [...map.values()].reduce((sum, n) => sum + n, 0);
  return {
    unknown: toObject(scriptletDiagnostics.unknown),
    unknownTotal: total(scriptletDiagnostics.unknown),
    refusedUntrusted: toObject(scriptletDiagnostics.refusedUntrusted),
    refusedUntrustedTotal: total(scriptletDiagnostics.refusedUntrusted),
    heldOnShieldHosts: toObject(scriptletDiagnostics.heldOnShieldHosts),
    heldOnShieldHostsTotal: total(scriptletDiagnostics.heldOnShieldHosts),
    semanticChecksAttempted,
    semanticChecksRefused,
    injectionsPastTheirDocument: scriptletInjectionsPastTheirDocument,
  };
}

/**
 * May a rule from `origin` invoke a trust-gated scriptlet?
 *
 * `origin` is `'user'` for the user's own filter text (SET_USER_FILTERS and the
 * renderer-reachable APPEND_USER_FILTER) and `'list'` for the compiled index
 * built from subscribed filter lists.
 *
 * FOLLOW-UP (cross-file): the index stores scriptlet rules merged across lists
 * with no per-rule provenance — `mergeFilterSources` and wasm-core's
 * `compile_active_filter_index` both flatten them — so `rule.listId` is absent
 * today and a list rule is trusted by virtue of being in the curated index. The
 * `listId` branch is live for the moment ingestion starts tagging rules, and
 * fails closed for any id not in TRUSTED_FILTER_LIST_IDS. Tagging requires
 * changes in src/shared/db.js and wasm-core, which are outside this pass.
 */
function isTrustedScriptletSource(rule, origin) {
  if (origin !== 'list') return false;
  const listId = rule?.listId;
  if (listId === undefined || listId === null) return true;
  return TRUSTED_FILTER_LIST_IDS.has(listId);
}

/**
 * The trust gate as one question: may a rule from `origin` run at all? Asked
 * here for every page lookup, and by the scriptlet-table compiler for every
 * rule it is about to put where no lookup will see it (`docStartScriptlets`).
 */
function mayRunScriptlet(rule, origin) {
  return !TRUSTED_ONLY_SCRIPTLETS.has(rule?.name) || isTrustedScriptletSource(rule, origin);
}

/** Drop specs naming a trust-gated scriptlet that `origin` may not invoke. */
function filterTrustedScriptlets(rules, origin) {
  const allowed = [];
  for (const rule of rules) {
    if (mayRunScriptlet(rule, origin)) {
      allowed.push(rule);
      continue;
    }
    bumpScriptletDiagnostic(scriptletDiagnostics.refusedUntrusted, rule?.name, 1);
  }
  return allowed;
}

/**
 * Scriptlets that did not exist when the YouTube shield was last tested beside
 * the rest of the bundle (plan item 13, first leg; aliases included). The
 * shield's hosts are where a new hook costs most and where nothing here can
 * check it, so a rule naming one of these is not dispatched on them until
 * `shieldHostNewScriptlets` is on. Elsewhere they are scriptlets like any
 * other.
 */
const SHIELD_HELD_SCRIPTLETS = new Set([
  'noeval-if', 'prevent-eval-if',
  'prevent-bab', 'nobab', 'bab-defuser',
  'trusted-suppress-native-method',
  'trusted-replace-argument',
  'nowebrtc',
]);

/**
 * Everything one frame is to run: the rules that matched its hostname, plus
 * the scriptlets the user's settings add to a top frame. Shared by
 * GET_INIT_DATA and the `docStartScriptlets` fallback so the two can never
 * disagree about a frame.
 */
function frameScriptlets({ hostname, settings, isTopFrame, scriptletRules, countHeld = true }) {
  const youtubeHostnames = new Set(YOUTUBE_SHIELD_TARGETS.map(t => t.hostname));
  // The one gate for scriptlets held back beside the shield: every way a
  // frame's scriptlets leave the worker (injected before the reply, handed
  // over in it, injected by the fallback) is built from this list.
  const scriptletsToRun = youtubeHostnames.has(hostname) && !isFeatureEnabled('shieldHostNewScriptlets')
    ? scriptletRules.filter((rule) => {
      if (!SHIELD_HELD_SCRIPTLETS.has(rule?.name)) return true;
      // Once for a frame: the fallback goes over the list the reply was built from.
      if (countHeld) bumpScriptletDiagnostic(scriptletDiagnostics.heldOnShieldHosts, rule.name, 1);
      return false;
    })
    : [...scriptletRules];

  if (!youtubeHostnames.has(hostname) && isTopFrame && settings.fingerprintProtection === true) {
    scriptletsToRun.push({ name: 'fingerprint-noise', args: [] });
    scriptletsToRun.push({ name: 'battery-spoof', args: [] });
  }
  if (isTopFrame && settings.enhancedStealth === true) {
    scriptletsToRun.push({ name: 'bot-stealth', args: [settings.stealthPersona || 'default'] });
  }
  if (isTopFrame && settings.stealthPersona && settings.stealthPersona !== 'default') {
    scriptletsToRun.push({ name: 'persona-spoof', args: [settings.stealthPersona] });
  }
  return scriptletsToRun;
}

/**
 * `docStartScriptlets` — drop specs naming a scriptlet the bundle does not
 * have, counting each miss when asked to.
 *
 * On the executeScript path the page bundle counts these and
 * `executeScriptlets` carries the counters back (§5.22). The document-start
 * boot sends nothing back, so the worker counts them itself, from the same
 * names (src/shared/scriptlet-names.js is pinned against the registry), and
 * spares the page the dead entries.
 */
function knownScriptletsOnly(specs, { count }) {
  const known = [];
  for (const spec of specs) {
    if (KNOWN_SCRIPTLET_NAMES.has(spec?.name)) {
      known.push(spec);
    } else if (count) {
      bumpScriptletDiagnostic(scriptletDiagnostics.unknown, spec?.name, 1);
    }
  }
  return known;
}

/**
 * `docStartScriptlets` — the specs a frame's boot reports having run from
 * tables, out of a SCRIPTLETS_UNDELIVERED message. Everything here is
 * renderer-supplied: each entry must be a string holding a JSON list of
 * `[name, args]` pairs, within the bounds a relay keeps to. Anything else is
 * read as "nothing ran", which is what a frame with no boot reports.
 *
 * @returns {Set<string>|null} encoded specs to leave out of the injection;
 *   null when the report says it is not known what ran
 */
function earlyRunFromReport(payload) {
  if (payload?.ranUnknown === true) return null;
  const ran = new Set();
  const told = payload?.ran;
  if (!Array.isArray(told) || told.length > EARLY_RUN_MAX_ENTRIES) return ran;
  let chars = 0;
  for (const text of told) {
    if (typeof text !== 'string') return ran;
    chars += text.length;
  }
  if (chars > EARLY_RUN_MAX_CHARS) return ran;
  for (const text of told) {
    let pairs;
    try {
      pairs = JSON.parse(text);
    } catch {
      continue;
    }
    if (!Array.isArray(pairs)) continue;
    for (const pair of pairs) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Array.isArray(pair[1])) continue;
      ran.add(encodeScriptletSpec({ name: pair[0], args: pair[1] }));
    }
  }
  return ran;
}

/**
 * Inject scriptlets into a tab/frame via chrome.scripting.executeScript
 * in the MAIN world — this allows intercepting window-level properties.
 *
 * Only a name and its arguments cross into the page. A stored rule also
 * carries every domain it is scoped to and excluded from — the user's own
 * rules for other sites among them — and the injected function runs where the
 * page can replace the array iterator and read whatever is walked with it.
 */
async function injectScriptlets(tabId, frameId, scriptletRules, documentId = null) {
  if (!scriptletRules || scriptletRules.length === 0) return;

  try {
    const registryReady = await ensureScriptletRegistry(tabId, frameId, documentId);
    if (!registryReady) return;

    const specs = scriptletRules.map((rule) => ({
      name: rule.name,
      args: Array.isArray(rule.args) ? rule.args : [],
    }));
    const [{ result: diagnostics = null } = {}] = await chrome.scripting.executeScript({
      target: injectionTarget(tabId, frameId, documentId),
      world: 'MAIN',
      injectImmediately: true,
      func: executeScriptlets,
      args: [SCRIPTLET_REGISTRY_KEY, specs],
    });

    // §5.22 — pull the page bundle's unknown-name counters back across the
    // injection boundary. This is the only channel that exists: the bundle
    // runs in the page's MAIN world and cannot message the worker.
    recordUnknownScriptletsFromPage(diagnostics);
  } catch (err) {
    if (!injectionTargetGone(err, documentId)) {
      reportError('scriptlet:inject', err);
    }
  }
}

/**
 * Where an injection goes.
 *
 * Every injection is the answer to a message from one document, and it is
 * five `executeScript` calls behind several awaits. Named by frame, one that
 * loses a race with a reload or a redirect lands in whatever document the
 * frame holds by then: the old page's scriptlets run in the new page, and
 * after a navigation to another site, one site's scriptlets run on the other.
 * Named by document (`documentIds`), the call reaches that document or none:
 * Chrome refuses it when the document is gone, which `injectionTargetGone`
 * takes for what it is.
 *
 * By document (`documentId` given), always, for the two injections the
 * document-start path makes into a top-level document: the fallback after a
 * hand-over nobody took, and a document that said it is left to the worker.
 * The next document in that tab has a registered boot of its own, which runs
 * its own specs and shares no guard with the injected bundle, so an injection
 * by frame id that lost the race would run them there a second time.
 *
 * On the path that injects every document (`docStartScriptlets` off, and
 * every frame under it) the flag `injectByDocument` decides. Off, which is
 * how it ships, that path names the frame exactly as it always has: those
 * arguments do not move until the flag does. On, it names the document too.
 * The flag is there because the one way this can go wrong is silent and
 * reaches every user: should Chrome not find a live document by the id its
 * sender carried, the page runs without its scriptlets and nothing says so
 * but the counter below.
 *
 * By frame also wherever there is no document id to name. Chrome has put one
 * on every sender since 106 and the floor is 130, so that is a sender this
 * worker did not get from Chrome (`senderDocumentId`).
 */
function injectionTarget(tabId, frameId, documentId) {
  return documentId === null ? { tabId, frameIds: [frameId] } : { tabId, documentIds: [documentId] };
}

/**
 * Did an injection fail only because what it was meant for is no longer
 * there? Then there is nothing to do and nothing to report. A frame that is
 * gone has always been quiet. A named document that is gone, or whose tab is,
 * is the very race the name is there for: a quiet no-op.
 */
function injectionTargetGone(err, documentId) {
  const message = err?.message;
  if (message?.includes('No frame with id')) return true;
  if (documentId === null) return false;
  // Counted, because it is quiet: named by frame, this injection would have
  // reached whatever document took this one's place (GET_ERROR_REPORT,
  // `scriptlets.injectionsPastTheirDocument`). A tab that closed is quiet too
  // and is not counted: nothing took its place.
  if (message?.includes('No document with id') === true) {
    scriptletInjectionsPastTheirDocument += 1;
    return true;
  }
  return message?.includes('No tab with id') === true;
}

/**
 * Fold a page's `{name: missCount}` report into the worker's counters.
 * Everything here is renderer-supplied, so shapes are validated, not trusted.
 */
function recordUnknownScriptletsFromPage(report) {
  const unknown = report?.unknown;
  if (!unknown || typeof unknown !== 'object' || Array.isArray(unknown)) return;
  for (const [name, count] of Object.entries(unknown)) {
    if (typeof count !== 'number') continue;
    bumpScriptletDiagnostic(scriptletDiagnostics.unknown, name, count);
  }
}

// TODO(REVIEW-2026-07 §4.24 fix 3 / §5.38): the real fix for the seed→load
// gap is registering the scriptlet bundle via
// `chrome.scripting.registerContentScripts({ world: 'MAIN', runAt:
// 'document_start' })`, so it executes before any page script and no boot-key
// round-trips exist at all. Until then the layered mitigations below
// (non-configurable seed, key-shape validation in the bundle, strict registry
// verification before specs are handed over) only raise the bar — a page
// specifically targeting Nullify can still forge the registry shape.

/**
 * §4.24 layered fix 2 — strict registry verification, run in the MAIN world
 * both for the "already registered?" fast path and after the bundle loads.
 * When the page pre-claims `window[key]` with a non-configurable descriptor,
 * the bundle's own defineProperty throws and it refuses to register — but the
 * page's object remains at the key. The old `reg && typeof reg.run ===
 * 'function'` check happily handed such a spy the full per-site scriptlet
 * spec list. Require the exact descriptor + object shape the bundle produces:
 * non-configurable/non-enumerable/non-writable data property (no accessor
 * spies) whose value is a frozen object whose own keys are drawn from a fixed
 * allowlist and always include `run`.
 *
 * §5.22 — that allowlist gained one optional member, `getUnknownScriptlets`,
 * so the bundle can hand its miss counters back through `executeScriptlets`.
 * This does not weaken the check: a forged registry could always satisfy the
 * one-key shape, so admitting a second *named, function-typed* key grants an
 * attacker nothing new. The substance of the gate — frozen, non-configurable,
 * non-writable, no accessors, no unexpected keys — is unchanged.
 */
function verifyScriptletRegistry(key) {
  try {
    const desc = Object.getOwnPropertyDescriptor(window, key);
    if (!desc) return false;
    if (desc.configurable !== false || desc.enumerable !== false) return false;
    // Accessor descriptors have no `value`/`writable` — reject getter spies.
    if (!('value' in desc) || desc.writable !== false) return false;
    const reg = desc.value;
    if (!reg || typeof reg.run !== 'function') return false;
    if (!Object.isFrozen(reg)) return false;
    // Index loops, not `includes`/`every`: this runs in the page's world, where
    // every Array.prototype method is the page's to replace.
    const ownKeys = Reflect.ownKeys(reg);
    let hasRun = false;
    for (let i = 0; i < ownKeys.length; i++) {
      const k = ownKeys[i];
      if (k === 'run') hasRun = true;
      else if (k !== 'getUnknownScriptlets') return false;
      if (typeof reg[k] !== 'function') return false;
    }
    return hasRun;
  } catch {
    return false;
  }
}

function seedBootKey(key) {
  // Use defineProperty, NOT `globalThis.x = key`. A plain assignment to the
  // fixed-named boot property fires any setter the page pre-installed on it,
  // leaking the capability key (page could then call window[key].run(...) with
  // attacker-chosen args). defineProperty never invokes setters. Non-enumerable
  // keeps it out of Object.keys.
  //
  // §4.24 layered fix 1: configurable MUST be false. With configurable:true a
  // page polling the seed→load gap could not just read the key but REDEFINE
  // the property to a forged key, permanently killing scriptlets for itself
  // (and worse, pre-claim the real key for a spy registry). The bundle no
  // longer deletes the boot property; a frozen non-enumerable random string
  // left on the global is harmless. Returns false if the page pre-claimed the
  // name with an incompatible descriptor, so the caller skips the bundle.
  try {
    Object.defineProperty(globalThis, '__nullifyBootKey', {
      value: key,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    return false;
  }
  return globalThis.__nullifyBootKey === key;
}

async function ensureScriptletRegistry(tabId, frameId, documentId = null) {
  try {
    const [{ result: ready = false } = {}] = await chrome.scripting.executeScript({
      target: injectionTarget(tabId, frameId, documentId),
      world: 'MAIN',
      injectImmediately: true,
      func: verifyScriptletRegistry,
      args: [SCRIPTLET_REGISTRY_KEY],
    });

    if (ready === true) return true;

    const [{ result: seeded = false } = {}] = await chrome.scripting.executeScript({
      target: injectionTarget(tabId, frameId, documentId),
      world: 'MAIN',
      injectImmediately: true,
      func: seedBootKey,
      args: [SCRIPTLET_REGISTRY_KEY],
    });

    // Page hijacked the boot-key property with a non-configurable descriptor.
    // Don't load the bundle — it would register the dispatcher under an
    // attacker-controlled key. No scriptlets this run; safer than a leak.
    if (!seeded) return false;

    await chrome.scripting.executeScript({
      target: injectionTarget(tabId, frameId, documentId),
      world: 'MAIN',
      injectImmediately: true,
      files: [runtimeAssetPath('scriptlets-world.js')],
    });

    // §4.24 layered fix 2: never trust the load. If the page pre-claimed
    // `window[key]` during the seed→load gap, the bundle refused to register
    // and the object sitting at the key is page-controlled — verify the
    // registry's exact shape before any specs are ever handed to it.
    const [{ result: verified = false } = {}] = await chrome.scripting.executeScript({
      target: injectionTarget(tabId, frameId, documentId),
      world: 'MAIN',
      injectImmediately: true,
      func: verifyScriptletRegistry,
      args: [SCRIPTLET_REGISTRY_KEY],
    });

    return verified === true;
  } catch (err) {
    if (!injectionTargetGone(err, documentId)) {
      reportError('scriptlet:bootstrap', err);
    }
    return false;
  }
}

/**
 * This function runs in the MAIN world of the page. The registry is looked
 * up under a specific per-session key the page does not know and cannot
 * enumerate (property is non-enumerable). Unknown registries are ignored.
 */
function executeScriptlets(key, specs) {
  const registry = window[key];
  if (!registry || typeof registry.run !== 'function') return null;

  // An index loop: `for…of` walks Array.prototype[Symbol.iterator], which is
  // the page's to replace, and would hand it each spec.
  for (let i = 0; i < specs.length; i++) {
    try {
      registry.run(specs[i].name, specs[i].args);
    } catch { }
  }

  // §5.22 — hand the bundle's unknown-name counters back to the worker as this
  // injection's result. The bundle counts every dispatch that resolved to no
  // implementation; without this readback a 20% miss rate is invisible outside
  // a debugger. Optional and best-effort: a bundle without the accessor (or a
  // page that broke it) simply reports nothing.
  try {
    if (typeof registry.getUnknownScriptlets === 'function') {
      const unknown = registry.getUnknownScriptlets();
      if (unknown && typeof unknown === 'object') return { unknown };
    }
  } catch { }
  return null;
}

// ---------------------------------------------------------------------------
// Message bus
// ---------------------------------------------------------------------------
// Messages only ever come from this extension's own pages + content scripts.
// Reject anything else up front rather than dispatching it into the handler
// (defense in depth against accidental `externally_connectable` regressions
// or malformed traffic from compromised renderers).
const MAX_USER_FILTERS_BYTES = 2 * 1024 * 1024;   // 2 MB text cap
const MAX_USER_FILTERS_DNR_RULES = 10_000;        // dynamic DNR budget guard

/**
 * §5.5 — the cap is a BYTE budget and must be measured in bytes.
 *
 * This worker compared `raw.length`, i.e. UTF-16 code units, while
 * `src/options/messaging.js` and `wasm-core/src/lib.rs` both count UTF-8
 * bytes. A large non-ASCII list (Cyrillic, CJK — every one of those is 2-3
 * UTF-8 bytes per code unit) therefore passed this check and threw inside
 * Rust. `compileUserFiltersViaWasm` catches that throw and returns `null`,
 * which is indistinguishable from "WASM unavailable" — so the naive JS
 * fallback ran over the whole blob with none of the critical-path guards the
 * Rust compiler applies. Counting bytes here makes the three enforcers agree.
 */
function utf8ByteLength(text) {
  return new TextEncoder().encode(text ?? '').length;
}
// §5.2 — upper bound on one CONTENT_BLOCKED report. The cosmetic engine sends
// a count per observer batch; anything past this is a compromised renderer
// inflating the badge, not a page with a million ad slots.
const MAX_CONTENT_BLOCKED_COUNT = 1_000;
// §5.4 — UTF-16 units, the unit `String.length` counts. The Rust cap is
// 4096 BYTES and one UTF-16 unit is at most 3 UTF-8 bytes, so 1024 here can
// never produce a string the Rust side refuses (lib.rs asserts this).
const MAX_SEMANTIC_TEXT_LENGTH = 1024;

// ---------------------------------------------------------------------------
// Sender privilege classes (REVIEW.md §2.3, REVIEW-2026-07 §6 row 2.3).
//
// `sender.id === chrome.runtime.id` also holds for OUR content scripts running
// inside arbitrary (potentially compromised) renderers, so it is NOT a
// privilege boundary. Destructive/privileged handlers additionally require the
// sender to be one of our extension pages (popup/options — `sender.url` on the
// chrome-extension:// origin of this extension).
//
// Declarative map: message type → required sender class. Every handled type
// MUST have an entry; unlisted types fail closed to SENDER_EXTENSION_PAGE, so
// a future handler added without classification is unreachable from content
// scripts rather than silently exposed to them.
// ---------------------------------------------------------------------------
const SENDER_ANY = 'any';                         // content scripts + extension pages (payload still validated)
const SENDER_EXTENSION_PAGE = 'extension-page';   // extension pages only

// §5.33 — six handlers were removed in this pass because nothing in
// src/content, src/popup or src/options called them (re-verified by grep at
// HEAD, not taken from the review): SET_SETTINGS, SET_ALLOWLIST,
// GET_COSMETIC_RULES, GET_NOISE, GET_ANONYMIZED_STATS and
// FORCE_CLEAN_ALL_DYNAMIC_RULES. Two of them (GET_COSMETIC_RULES, GET_NOISE)
// were SENDER_ANY, i.e. renderer-reachable attack surface maintained for no
// consumer; GET_COSMETIC_RULES additionally leaked the user's own per-site
// cosmetic filters for any claimed hostname (§4.19). The remaining four were
// whole-object writers and destructive operations with live, narrower
// replacements (UPDATE_SETTINGS, ADD_ALLOWLIST_DOMAINS).
const MESSAGE_SENDER_POLICY = {
  // Content-script critical path + picker/error reporting.
  GET_INIT_DATA: SENDER_ANY,          // §4.19: hostname derived from sender.url
  CONTENT_BLOCKED: SENDER_ANY,        // §4.13: payload validated in the handler
  APPEND_USER_FILTER: SENDER_ANY,     // element picker; single validated line
  REPORT_CONTENT_ERROR: SENDER_ANY,
  CHECK_SEMANTIC_AD: SENDER_ANY,
  // docStartScriptlets: "no boot took this frame's specs". Carries nothing the
  // worker acts on; the frame is the sender's own and the specs are recomputed.
  SCRIPTLETS_UNDELIVERED: SENDER_ANY,
  // "Is this host a public suffix?", so that the element picker, the popup
  // and the options page need not carry the table. The answer is the public
  // list's and says nothing about the user.
  ARE_PUBLIC_SUFFIXES: SENDER_ANY,

  // Extension pages only — settings/allowlist/filter/ruleset writers, bulk
  // readers of user data, diagnostics, and destructive operations.
  // §5.3 — these two were SENDER_ANY while only the popup ever called them
  // (popup.js:92,133,194; re-verified by grep at HEAD across src/, not taken
  // from the review). IS_SITE_ALLOWED answered for any hostname the caller
  // named, so a compromised renderer had a yes/no oracle over the user's
  // allowlist; GET_TAB_STATS needed the §5.4 guard to stop the same renderer
  // enumerating tab ids and reading every open tab's URL.
  IS_SITE_ALLOWED: SENDER_EXTENSION_PAGE,
  GET_TAB_STATS: SENDER_EXTENSION_PAGE,
  GET_SETTINGS: SENDER_EXTENSION_PAGE,
  UPDATE_SETTINGS: SENDER_EXTENSION_PAGE,
  GET_ALLOWLIST: SENDER_EXTENSION_PAGE,
  ALLOW_SITE: SENDER_EXTENSION_PAGE,
  DISALLOW_SITE: SENDER_EXTENSION_PAGE,
  ADD_ALLOWLIST_DOMAINS: SENDER_EXTENSION_PAGE,
  GET_USER_FILTERS: SENDER_EXTENSION_PAGE,
  SET_USER_FILTERS: SENDER_EXTENSION_PAGE,
  SET_RULESET_ENABLED: SENDER_EXTENSION_PAGE,
  GET_ENABLED_RULESETS: SENDER_EXTENSION_PAGE,
  GET_DAILY_BLOCKED_TOTAL: SENDER_EXTENSION_PAGE,
  CHECK_FILTER_UPDATES: SENDER_EXTENSION_PAGE,
  GET_ERROR_REPORT: SENDER_EXTENSION_PAGE,
  GET_SCRIPTLET_PATH_STATUS: SENDER_EXTENSION_PAGE, // options page: is the early path in use?
  LOGGER_SUBSCRIBE: SENDER_EXTENSION_PAGE,   // `quietStats`: the logger page is open
  LOGGER_UNSUBSCRIBE: SENDER_EXTENSION_PAGE, // and is closing
  CLEAR_ERROR_REPORT: SENDER_EXTENSION_PAGE,
};

/**
 * Message types that must not be answered from a half-initialized worker:
 * they read or mutate state that `refreshMemoryCache()` / `restorePersistedStats()`
 * populate in stage 2 of `_criticalPromise` (§3.1).
 */
const NEEDS_CRITICAL_CACHE = new Set([
  'IS_SITE_ALLOWED',
  'GET_ALLOWLIST',
  'ALLOW_SITE',
  'DISALLOW_SITE',
  'ADD_ALLOWLIST_DOMAINS',
  'GET_TAB_STATS',
  'GET_DAILY_BLOCKED_TOTAL',
  'GET_INIT_DATA',
  'SCRIPTLETS_UNDELIVERED', // reads the allowlist, like GET_INIT_DATA
  // Reads the flag and the registration's state: answered from a worker that
  // has not loaded its flags yet, the options page was told "flag unset".
  'GET_SCRIPTLET_PATH_STATUS',
]);

/**
 * §7.4(a) — one shared retry of the memory caches, not one per waiting
 * message: a re-read also re-runs the §4.7 DNR allowlist reconcile, so four
 * messages arriving together must not issue four of them. A retry that fails
 * again is swallowed — the handler then answers from the caches as they are,
 * exactly as it did before this gate existed.
 */
let _cacheRetryPromise = null;

function retryMemoryCaches() {
  if (!_cacheRetryPromise) {
    _cacheRetryPromise = refreshMemoryCache()
      .catch((err) => { reportError('refreshMemoryCache:retry', err); })
      .finally(() => { _cacheRetryPromise = null; });
  }
  return _cacheRetryPromise;
}

async function whenCriticalCachesUsable() {
  if (!_criticalReady && _criticalPromise) await _criticalPromise;
  if (!allowlistCacheTrusted) await retryMemoryCaches();
}

/** True when the message came from one of our own extension pages. */
function isExtensionPageSender(sender) {
  return typeof sender?.url === 'string' &&
    sender.url.startsWith(chrome.runtime.getURL(''));
}

/**
 * §4.19 — the hostname a content-script message is answered for must be
 * derived from the sender, never taken from the payload.
 *
 * `GET_INIT_DATA` is SENDER_ANY and used to trust `payload.hostname`
 * verbatim. Two consequences, both reachable from any compromised renderer:
 *
 *   - Disclosure. The reply folds in the user's OWN per-site cosmetic filters
 *     (`USER_COSMETIC_RULES`, keyed by domain). Claiming hostnames one at a
 *     time enumerated the user's private filter list for sites they never
 *     opened in that renderer.
 *   - Allowlist bypass. `isAllowed` was computed from the CLAIM, while
 *     `injectScriptlets` targets the real `sender.tab.id`/`frameId`. A page on
 *     an allowlisted host could claim an unlisted hostname and have scriptlets
 *     injected into itself — and vice versa, claim an allowlisted hostname to
 *     get `isAllowed: true` and suppress its own cosmetic filtering.
 *
 * §5.4 applied exactly this fix to `GET_TAB_STATS` (payload.tabId honored only
 * for extension pages) and stopped there.
 *
 * Extension pages have no `sender.tab`; they are trusted and keep the payload.
 * `about:blank` / `about:srcdoc` / `data:` frames yield no usable hostname
 * from `sender.url` — they inherit their parent's origin, and the content
 * script sends the hostname it computed from that parent — so those fall back
 * to the payload. That fallback grants nothing: such a frame's `sender.url`
 * is unforgeable-but-useless, and the claim is all that exists.
 */
/**
 * The hostname a page's rules are looked up under: the page's real hostname,
 * `www.` label included (REVIEW-2026-12 Y2).
 *
 * `normalizeHostname` strips a leading `www.` by default. That is right for
 * the allowlist, where "example.com" is meant to cover the site however it is
 * reached, and it is what `isHostnameAllowedCached` applies to whatever it is
 * given. It is wrong for rule lookup. Filter lists scope rules to the exact
 * host — `www.youtube.com##+js(…)` — and every lookup walks from the page's
 * hostname up through its parents. Starting that walk at `youtube.com` skips
 * the `www.youtube.com` key entirely: on www.youtube.com 34 list scriptlet
 * rules applied on paper and 1 was ever delivered. Starting at the real
 * hostname visits both keys.
 */
function ruleLookupHostname(input) {
  const hostname = normalizeHostname(input, { stripWww: false });
  // No document is served from a name longer than a hostname can be, and a
  // renderer chooses this string (`payload.hostname` of a frame that has no
  // URL of its own). Every lookup made with it walks the name label by label.
  return hostname.length > MAX_HOSTNAME_LENGTH ? '' : hostname;
}

function hostnameFromSenderUrl(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    return ruleLookupHostname(new URL(url).hostname);
  } catch {
    return '';
  }
}

function resolveRequestHostname(sender, claimed) {
  const claimedHostname = ruleLookupHostname(claimed);
  if (!sender?.tab) return claimedHostname;
  return hostnameFromSenderUrl(sender.url) || claimedHostname;
}

/**
 * §4.14 — the error reply shape. `code` is present only when the failure
 * carried one (`StorageReadError.code === 'READ_FAILED'`), so the options page
 * and the popup can say "nothing was changed" for exactly that failure and
 * keep their own sentence for every other.
 */
function errorResponse(err) {
  const message = err?.message || String(err);
  return err?.code ? { error: message, code: err.code } : { error: message };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) {
    sendResponse({ error: 'foreign sender rejected' });
    return false;
  }
  if (!message || typeof message.type !== 'string') {
    sendResponse({ error: 'malformed message' });
    return false;
  }
  if (MESSAGE_SENDER_POLICY[message.type] !== SENDER_ANY && !isExtensionPageSender(sender)) {
    sendResponse({ error: `${message.type}: extension-page sender required` });
    return false;
  }

  // For content-script critical-path messages, ensure caches are ready first.
  // Non-critical messages (stats, settings UI) don't need to wait.
  //
  // §3.1 — EVERY allowlist reader and writer belongs here. The writers now
  // compose from storage rather than from `cachedAllowlist`, so this gate is
  // defense in depth rather than the fix; the readers (`GET_ALLOWLIST`,
  // `IS_SITE_ALLOWED`) genuinely need the cache to be populated or they answer
  // "not allowlisted" for a site the user has allowlisted.
  const needsCache = NEEDS_CRITICAL_CACHE.has(message.type);

  // §7.4(a) — waiting for `_criticalPromise` is not enough on its own.
  // `refreshMemoryCache` marks the allowlist cache untrusted when ITS read
  // failed and deliberately leaves every cache as it was (§3.1), and nothing
  // consulted that flag: on a worker that booted through a read fault
  // `cachedAllowlist` is empty, so every site the user allowlisted answered
  // "not allowlisted" — cosmetic CSS injected into a protected page and the
  // shield injected into an allowlisted YouTube tab, for the life of the
  // worker. Retry the read before answering.
  const run = needsCache && !(_criticalReady && allowlistCacheTrusted)
    ? whenCriticalCachesUsable().then(() => handleMessage(message, sender))
    : handleMessage(message, sender);

  run.then(sendResponse).catch((err) => {
    // §4.11 — the catch-all used to answer `{error}` and log nothing, so a
    // handler that threw (a rejected `getCosmeticBundleForPage`, say) left
    // GET_ERROR_REPORT describing a perfectly healthy extension while every
    // page got zero cosmetic rules. The response shape is the caller's
    // problem; the failure being *invisible* was ours.
    reportError(`message:${message.type}`, err);
    // §4.14 — carry the error's `code` (StorageReadError's `READ_FAILED`) to
    // the caller. Chrome's wording is the same for every failing API, so the
    // code is the only way an extension page can tell "the read failed and
    // nothing was written" from a failure that happened after a write landed.
    sendResponse(errorResponse(err));
  });
  return true;
});

async function handleMessage(message, sender) {
  const { type, payload } = message;

  switch (type) {
    case 'GET_INIT_DATA': {
      // §4.19 — resolved from `sender.url` for content scripts. Deliberately
      // the FIRST thing this handler does: every read below (allowlist check,
      // cosmetic bundle, scriptlet specs) and the injection target must all
      // agree on one hostname, and `getCosmeticBundleForPage` snapshots the
      // rebuild generation on entry, so the hostname has to be settled before
      // it is called.
      const hostname = resolveRequestHostname(sender, payload?.hostname);
      const [isAllowed, settings, cosmeticBundle, scriptletRules] = await Promise.all([
        isHostnameAllowedCached(hostname),
        storedOrDefault(StorageKeys.SETTINGS, {}),
        getCosmeticBundleForPage(hostname),
        getScriptletRulesForPage(hostname),
      ]);

      const isTopFrame = (sender.frameId || 0) === 0;

      // `docStartScriptlets` — with the flag on the specs of a top-level
      // document travel in this reply and the content script hands them to
      // the registered boot: no executeScript, and the reply no longer waits
      // behind five of them. The same holds while a boot may still be
      // registered although the flag is not on (`docStartHandsOver`).
      //
      // Top-level documents only. The pair and the tables are registered with
      // `allFrames: false`, and each of them does nothing in a frame even
      // where a registration says otherwise (src/shared/left-to-worker.js). So
      // a frame holds no boot that could have run anything: it is injected
      // right here, exactly as without the flag, its reply carries no
      // `scriptlets` field, and nothing is asked about what is registered on
      // its account.
      //
      // A top-level document can say the same of itself (`payload.declined`:
      // a window its opener could have prepared, a page being prerendered).
      // Its content script asks the question the relay asks, in the relay's
      // world and by the same function, so when it says so that relay has
      // said nothing and no boot has run anything: the injection here is the
      // only run. The field comes from a renderer. A false "yes" buys what
      // every document gets without the flag, an injection into the sender's
      // own frame; anything but `true` is the hand-over it had coming.
      const handsOver = isTopFrame && (await docStartHandsOver());
      const declined = handsOver && payload?.declined === true;
      const docStart = handsOver && !declined;
      let handedOver = '';

      if (!isAllowed && sender.tab?.id) {
        const scriptletsToRun = frameScriptlets({ hostname, settings, isTopFrame, scriptletRules });
        if (scriptletsToRun.length > 0) {
          if (docStart) {
            handedOver = encodeScriptletSpecs(knownScriptletsOnly(scriptletsToRun, { count: true }));
          } else {
            // A declined top-level document is injected by document, not by
            // frame (`injectionTarget`). Everything else here is the path that
            // injects every document: it names the frame as it always has,
            // and with `injectByDocument` on, the document that asked.
            await injectScriptlets(sender.tab.id, sender.frameId || 0, scriptletsToRun,
              declined || isFeatureEnabled('injectByDocument') ? senderDocumentId(sender) : null);
          }
        }
      }

      // §5.11 (A2f) — flag `singleCssInjection`. Reported only under the
      // flag, so with it off the content script injects its own sheet exactly
      // as before.
      //
      // When the insertion for this document is still out, its answer is
      // waited for (`earlyCssAnswered`). Everything else this handler needs
      // is in memory for most frames, so without the wait it would usually
      // say "not applied" a moment before the sheet landed, send the sheet,
      // and have the content script add the second copy the flag is there to
      // remove. The insertion was started at the commit, before this request;
      // the wait runs beside the work above, not after it.
      //
      // Not when the reply carries scriptlets. Those are the reason a page
      // wants this reply early, and insertCSS is answered only once the page's
      // main thread has taken it: holding them for the sheet's sake would let
      // the page's own scripts run first, which is what handing them over in
      // the reply is there to prevent. Such a reply says what is true when it
      // is ready, and where that is "not applied" the frame gets the sheet
      // twice.
      let earlyCssApplied = null;
      if (isFeatureEnabled('singleCssInjection')) {
        const documentId = senderDocumentId(sender);
        const out = documentId === null ? undefined : earlyCssPending.get(documentId);
        if (out && handedOver !== '') {
          earlyCssReplies.notHeld += 1;
        } else if (out) {
          earlyCssReplies.waited += 1;
          if (!(await earlyCssAnswered(out))) earlyCssReplies.gaveUp += 1;
        }
        earlyCssApplied = isEarlyCssApplied(documentId);
        if (earlyCssApplied) earlyCssReplies.applied += 1;
        else earlyCssReplies.notApplied += 1;
      }

      // This reply goes to every frame of every page, so it holds what the
      // content script reads and nothing else (`main` in content-main.js and
      // `resolvePageRules`; tests/sw-harness/sw-init-reply.test.mjs keeps the
      // two in step). It used to carry `settings`, `networkStatsAvailable`
      // and a `sanitizedUrl` that cost a WASM call per frame, none of which
      // was read there.
      // `declarativeStyleRules` — with the document's sheet confirmed in, and
      // its translated `:style()` rules in it, the procedural rules travel
      // without them; otherwise all of them, as always (`rulesForDocument`).
      const engineRules = rulesForDocument(cosmeticBundle, senderDocumentId(sender), earlyCssApplied);
      let responseData = {
        isAllowed,
        cosmeticRules: engineRules.rules,
      };
      // The content script adds this sheet only when the early one did not
      // apply. When it did, the same CSS is already in the frame, and the
      // sheet (6 KB for a host with no rules of its own) does not travel to be
      // dropped on arrival.
      if (earlyCssApplied !== true) {
        responseData.cssText = cosmeticBundle.cssText || '';
      }
      responseData.genericProceduralRules =
        shouldSkipGenericCosmeticForHostname(hostname, cachedGenericCosmeticExcludedDomains)
          ? []
          : cachedGenericProceduralRules;
      if (earlyCssApplied !== null) {
        responseData.earlyCssApplied = earlyCssApplied;
      }
      // `attributeHides` — the name this document's engine hides by. Told
      // only from the record of this document's own token insertion, which
      // is made when Chrome has fulfilled it: the rule that answers to the
      // name is then in the document, whatever became of the sheet. Every
      // other reply says nothing, and the engine then hides with an inline
      // style as it always has.
      if (isFeatureEnabled('attributeHides')) {
        const hideToken = hideTokenOf(senderDocumentId(sender));
        if (hideToken !== null) {
          responseData.hideToken = hideToken;
          hideTokenCounts.told += 1;
        }
      }

      // Present only under the flag, so with it off the reply is byte-for-byte
      // what it was. Always a string: empty means "nothing to run here".
      if (docStart) {
        responseData.scriptlets = handedOver;
      }

      if (wasmReady && !isAllowed && engineRules.cosmeticRulesBinary) {
        try {
          // Base64, not the raw Uint8Array: runtime messages are JSON-
          // serialized, so a typed array reaches the content script as a plain
          // object with no `.buffer` and the decode throws. `cosmeticRules` is
          // deliberately left in place as the fallback.
          responseData.cosmeticRulesBinary =
            encodeBinaryRules(engineRules.cosmeticRulesBinary);
        } catch (err) {
          console.error('[Nullify] Rule serialization failed:', err);
        }
      }

      return responseData;
    }
    case 'GET_TAB_STATS': {
      // §5.4 honored payload.tabId only for extension pages, because a
      // renderer could otherwise enumerate tab ids and read every open tab's
      // URL. §5.3 moved this type to SENDER_EXTENSION_PAGE, so the gate above
      // has already refused every renderer and the remaining callers are our
      // own pages, which are entitled to ask about any tab. The old guard also
      // required `!sender.tab`, which would have scoped an extension page
      // opened in a TAB (the options page) to its own stats — not what an
      // extension page asking for a tab id means.
      return { ...normalizeTabStatsEntry(tabStats.get(payload?.tabId)), networkStatsAvailable };
    }
    case 'GET_DAILY_BLOCKED_TOTAL': {
      if (rollDailyBlockedTotalIfNeeded()) {
        await persistTabStats();
      }
      return { total: totalBlockedToday, networkStatsAvailable };
    }
    case 'GET_SETTINGS':
      return getStorageOrDefault(StorageKeys.SETTINGS, {});
    case 'UPDATE_SETTINGS': {
      // Partial merge — safe when multiple UI surfaces (popup + options)
      // may be editing settings concurrently. §5.33: the whole-object
      // SET_SETTINGS writer is gone. It had no caller (options.js carries a
      // comment explaining that it deliberately does not use it), and a
      // replace composed from one tab's possibly-stale DOM silently clobbers
      // concurrent edits made in the other surface.
      // §7.9 — the merge is a read-modify-write and used to run outside the
      // chain, so two writes of DIFFERENT keys at once lost one of them
      // (`stealthPersona` came back undefined, the choice discarded, with no
      // error). Serialized store + apply, the shape setAndApplyUserFilters
      // uses; `_applyPrivacySettingsNow` because this IS the privacy op.
      // The read stays strict: a failed read must not merge onto `{}` and
      // write that over the user's settings (§3.1).
      const merged = await enqueuePrivacyOp(async () => {
        const current = (await getStorage(StorageKeys.SETTINGS)) || {};
        const next = { ...current, ...(payload || {}) };
        await setStorage(StorageKeys.SETTINGS, next);
        cachedSettings = next;
        await _applyPrivacySettingsNow();
        return next;
      });
      await refreshAllBadges();
      return { ok: true, settings: merged };
    }
    case 'GET_ALLOWLIST':
      return Array.from(cachedAllowlist);
    case 'ALLOW_SITE': {
      const domain = normalizeHostname(payload.domain);
      if (!domain) return { ok: false };
      // §4.8 — reject public suffixes / bare TLDs server-side, with an error
      // the UI can show; silently "succeeding" here would report a TLD as
      // protected while DNR carries an allow-everything rule.
      if (!isValidAllowlistDomain(domain)) {
        return {
          ok: false,
          error: `"${domain}" is not a valid allowlist domain`,
          rejected: [domain],
        };
      }
      const allowlist = await allowSite(domain);
      return { ok: true, allowlist };
    }
    case 'DISALLOW_SITE': {
      const domain = normalizeHostname(payload.domain);
      if (!domain) return { ok: false };
      const allowlist = await disallowSite(domain);
      return { ok: true, allowlist };
    }
    // §5.33 — SET_ALLOWLIST (replace the entire allowlist) is deleted. No
    // caller: the options page's import path uses ADD_ALLOWLIST_DOMAINS
    // precisely because a replace composed from a stale read can wipe entries
    // added elsewhere (§3.1's failure mode). Both share
    // `partitionAllowlistInput`, so the §4.8 public-suffix rejection is
    // unchanged and still reported through the `rejected` array.
    case 'ADD_ALLOWLIST_DOMAINS': {
      if (!Array.isArray(payload?.domains) ||
          payload.domains.some((domain) => typeof domain !== 'string')) {
        return { error: 'ADD_ALLOWLIST_DOMAINS requires a domains array of strings' };
      }
      try {
        const { allowlist, rejected } = await addAllowlistDomains(payload.domains);
        return { ok: true, allowlist, rejected };
      } catch (err) {
        return errorResponse(err);
      }
    }
    case 'IS_SITE_ALLOWED': {
      return { allowed: isHostnameAllowedCached(normalizeHostname(payload.domain)) };
    }
    case 'ARE_PUBLIC_SUFFIXES':
      // Not in NEEDS_CRITICAL_CACHE: the table is part of this bundle, so a
      // worker woken by the question answers it before anything is loaded.
      return answerSuffixQuestion(payload, isPublicSuffix);
    case 'GET_USER_FILTERS':
      return { filters: (await getStorage(StorageKeys.USER_FILTERS)) || '' };
    case 'SET_USER_FILTERS': {
      const raw = typeof payload?.filters === 'string' ? payload.filters : '';
      // Cap raw text at 2 MB so a pasted/imported blob cannot exhaust the
      // service worker's heap or block the filter compiler indefinitely.
      // §5.5 — bytes, not UTF-16 code units: see utf8ByteLength.
      if (utf8ByteLength(raw) > MAX_USER_FILTERS_BYTES) {
        return { error: `User filters exceed ${MAX_USER_FILTERS_BYTES} byte limit` };
      }
      const counts = await setAndApplyUserFilters(raw);
      if (counts?.error) return { error: counts.error };
      // §4.16 — the budget is now enforced inside the apply (rules past it are
      // truncated before any DNR round-trip), so this is the honesty channel
      // for it: say the list was cut rather than reporting a clean success.
      if (counts && counts.network >= MAX_USER_FILTERS_DNR_RULES && counts.skippedNetwork > 0) {
        return {
          ...counts,
          warning: `Only the first ${MAX_USER_FILTERS_DNR_RULES} network rules were applied (${counts.skippedNetwork} dropped)`,
        };
      }
      return counts;
    }
    case 'APPEND_USER_FILTER': {
      const line = payload?.line;
      if (typeof line !== 'string' || !line.trim()) {
        return { error: 'APPEND_USER_FILTER requires a non-empty filter line' };
      }
      if (line.includes('\n') || line.includes('\r')) {
        return { error: 'APPEND_USER_FILTER accepts a single line' };
      }
      if (utf8ByteLength(line) > MAX_USER_FILTERS_BYTES) {
        return { error: `User filters exceed ${MAX_USER_FILTERS_BYTES} byte limit` };
      }
      // PICKER-2026-09 SW1 — any renderer can send this; admit only the
      // picker's own shapes (see isPickerSafeUserFilterLine).
      if (!isPickerSafeUserFilterLine(line)) {
        return { error: 'This rule type cannot be added from the page picker; add it in the options page instead.' };
      }
      const result = await appendUserFilterLine(line);
      if (result?.error) return { error: result.error };
      // Code review R9 — this reply reaches a renderer. `network`, `cosmetic`
      // and `skippedNetwork` described all of My Filters: its size, and (the
      // compiler dedupes) whether a line was already there. The picker needs
      // only its own line's skipped entry; the options page's SET_USER_FILTERS
      // reply keeps the counts.
      return { ok: true, counts: { skippedRules: result.skippedRules } };
    }
    // §5.5 — RUN_SCRIPTLETS and GET_SCRIPTLET_RULES are deliberately gone:
    // they had no caller anywhere in src/content, src/popup or src/options,
    // ignored the allowlist, and accepted arbitrary scriptlet names/args from
    // any renderer. Scriptlet injection happens exclusively through
    // GET_INIT_DATA, which gates on the allowlist.
    //
    // §5.33/§4.19 — GET_COSMETIC_RULES joins them. Same story: no caller
    // anywhere, SENDER_ANY, and it answered for a caller-supplied hostname,
    // so any renderer could read the user's own per-site cosmetic filters for
    // every site they had ever written one for. The content script gets its
    // bundle from GET_INIT_DATA, which now derives the hostname from the
    // sender and gates on the allowlist.
    case 'SET_RULESET_ENABLED': {
      const enabledMap = await setRulesetEnabled(payload.rulesetId, payload.enabled);
      return { ok: true, enabledMap };
    }
    case 'GET_ENABLED_RULESETS':
      return await getEffectiveEnabledRulesetsMap();

    // §5.33 — GET_NOISE and GET_ANONYMIZED_STATS are deleted. Neither had a
    // caller. GET_NOISE was SENDER_ANY and handed any renderer an oracle over
    // the worker's CSPRNG-seeded Gaussian generator; the fingerprint-noise
    // scriptlet generates its own noise in-page. GET_ANONYMIZED_STATS returned
    // the entire cross-tab stats store (every tab's URL) with differential-
    // privacy noise applied to the counters only — the URLs were never
    // anonymized, and no surface displayed either.

    case 'CHECK_SEMANTIC_AD': {
      // §5.4 — renderer-supplied text, and this type is SENDER_ANY. The cap
      // belongs HERE rather than only in Rust: wasm-bindgen copies the whole
      // string into linear memory BEFORE `is_semantic_ad` runs, so the Rust
      // cap (MAX_SEMANTIC_TEXT_BYTES) refuses the scan but cannot prevent the
      // copy or the permanent heap growth it causes. The content engine never
      // sends more than 400 characters (cosmetic-engine.js:1084), so this is
      // 2.5x the largest legitimate payload; 1024 UTF-16 units is at most
      // 3072 UTF-8 bytes, so nothing forwarded here can hit the 4096-byte
      // Rust cap. Refused quietly with `false`, never an error: a renderer
      // must not be able to turn this into an error-report entry per call.
      const text = payload?.text;
      if (typeof text !== 'string' || text.length === 0 || text.length > MAX_SEMANTIC_TEXT_LENGTH) {
        semanticChecksRefused++;
        return { isAd: false };
      }
      semanticChecksAttempted++;
      return { isAd: wasmReady ? is_semantic_ad(text) : false };
    }

    // §5.33 — FORCE_CLEAN_ALL_DYNAMIC_RULES is deleted. It deleted every
    // dynamic rule the worker owns (the whole allowlist and every user filter)
    // and had no caller in any surface. §5.1 had to repair it in the previous
    // pass precisely because nothing exercised it: it wiped the user-filter
    // rules and left USER_FILTERS_APPLIED set, so the startup short-circuit
    // meant they never came back. Unreachable destructive code that silently
    // rots is worse than no recovery hatch; the allowlist and user filters are
    // both rebuilt from storage on the paths that actually run.

    case 'CHECK_FILTER_UPDATES': {
      // §5.3 — report what actually happened. `{ok:true}` on a total fetch
      // failure made "Update All" a silent no-op offline, and made the options
      // page render a `lastUpdateCheck` the SW never wrote.
      // "Update All" ignores each list's Expires window (§4.5, A2a).
      return await checkFilterListUpdates({ force: true });
    }
    case 'SCRIPTLETS_UNDELIVERED': {
      // `docStartScriptlets` — a content script got specs in its reply and no
      // boot took them: the pair is not registered yet, an update cleared it,
      // the frame's scheme is not http(s), or an injection failed. Inject the
      // way the flag-off path does.
      //
      // The message is a trigger and nothing else. The frame is the sender's
      // own (`sender.tab.id`/`frameId`), the hostname is derived from
      // `sender.url` exactly as GET_INIT_DATA derives it, and the specs are
      // recomputed here: nothing in the payload is run. With the flag off this
      // same injection is what GET_INIT_DATA performs for any content script
      // that asks, so a hostile renderer gains no capability it did not have.
      //
      // `payload.ran` is what the frame's boot says it had already run from
      // tables. Those specs are left out, by their encoded form; the list can
      // take specs away from the injection and can add nothing to it.
      // Top-level documents only: a frame was injected when it asked, and has
      // no relay whose delivery could have failed.
      if (!sender.tab?.id || (sender.frameId || 0) !== 0 || !(await docStartHandsOver())) return { ok: false };
      const ranEarly = earlyRunFromReport(payload);
      // Not known what ran: inject nothing rather than run a spec twice.
      if (ranEarly === null) return { ok: true };
      const hostname = resolveRequestHostname(sender, payload?.hostname);
      const [isAllowed, settings, scriptletRules] = await Promise.all([
        isHostnameAllowedCached(hostname),
        storedOrDefault(StorageKeys.SETTINGS, {}),
        getScriptletRulesForPage(hostname),
      ]);
      if (isAllowed) return { ok: false };
      // GET_INIT_DATA already counted this frame's unknown names; leaving them
      // out here keeps the page bundle from reporting them a second time.
      const scriptletsToRun = knownScriptletsOnly(
        frameScriptlets({ hostname, settings, isTopFrame: (sender.frameId || 0) === 0, scriptletRules, countHeld: false }),
        { count: false }
      ).filter((spec) => !ranEarly.has(encodeScriptletSpec(spec)));
      if (scriptletsToRun.length > 0) {
        // Into the document that reported, and no other (`injectionTarget`).
        await injectScriptlets(sender.tab.id, sender.frameId || 0, scriptletsToRun, senderDocumentId(sender));
      }
      return { ok: true };
    }

    case 'REPORT_CONTENT_ERROR': {
      // Content-script init failures used to die in a bare `.catch(() => {})`.
      // Funnel them here so GET_ERROR_REPORT reflects a broken content side
      // instead of showing a healthy extension.
      const host = typeof payload?.hostname === 'string' ? payload.hostname.slice(0, 253) : 'unknown';
      const detail = typeof payload?.message === 'string' ? payload.message.slice(0, 500) : 'unknown';
      reportError(`content:${host}`, new Error(detail));
      return { ok: true };
    }
    case 'GET_SCRIPTLET_PATH_STATUS': {
      // Read-only, for the options page: the flag as this worker sees it, and
      // what `chrome.userScripts` answered when this worker asked.
      const flag = docStartFlagState();
      if (flag !== 'on') return { flag };
      await getScriptletRegistration().settled();
      // `capped`: what the compiles of this worker life left out at their
      // bound. Absent when that is nothing, or when nothing was compiled.
      const capped = (scriptletTableBound.lists ?? 0) + (scriptletTableBound.user ?? 0);
      return { flag, ...getScriptletRegistration().tableStatus(), ...(capped > 0 ? { capped } : {}) };
    }

    case 'GET_ERROR_REPORT': {
      // Return structured error report for diagnostics
      return {
        lastError: errorReport.lastError,
        criticalCount: errorReport.critical.length,
        warningCount: errorReport.warnings.length,
        critical: errorReport.critical.slice(-20),
        warnings: errorReport.warnings.slice(-20),
        // §5.22/§5.25 — scriptlet dispatch health. `unknown` is the page
        // bundle's own miss counter, which had no consumer anywhere until now;
        // `refusedUntrusted` is what the trust gate dropped.
        scriptlets: scriptletDiagnosticsSnapshot(),
        // Page replies under `singleCssInjection`, since this worker started:
        // how many could say the early sheet was applied (only those save the
        // frame a second copy), how many found the insertion still out and
        // waited for it, how many of those gave up waiting, and how many found
        // it out and were not held because they carried scriptlets.
        earlyCss: { ...earlyCssReplies },
        // What the early sheets of this worker life came to: insertions
        // Chrome fulfilled and refused, and the bytes handed to it, for
        // top-level documents and for every other frame; and how often the
        // sheet's text had to be put together (`earlySheetText`). A browser
        // run reads here how many frames a real page costs, and what each is
        // handed.
        earlySheets: {
          top: { ...earlySheetsHandedOver.top },
          other: { ...earlySheetsHandedOver.other },
          joins: earlySheetJoins,
        },
        // `attributeHides` — insertions of a document's token rule that
        // Chrome fulfilled and refused, and how many replies told a token.
        // Those insertions name a document; `refused` is where a browser run
        // sees whether Chrome takes that for every kind of frame.
        hideTokens: { ...hideTokenCounts },
      };
    }
    case 'CLEAR_ERROR_REPORT': {
      errorReport.critical = [];
      errorReport.warnings = [];
      errorReport.lastError = null;
      scriptletDiagnostics.unknown.clear();
      scriptletDiagnostics.refusedUntrusted.clear();
      scriptletDiagnostics.heldOnShieldHosts.clear();
      scriptletInjectionsPastTheirDocument = 0;
      return { ok: true };
    }
    case 'CONTENT_BLOCKED': {
      // §4.13 — this payload comes straight from a content script inside a
      // potentially compromised renderer, and `action` used to flow into the
      // logger UI's innerHTML unescaped. Validate shape server-side before
      // counting or broadcasting; reject rather than coerce so a poisoned
      // renderer can't smuggle markup through the logger event stream.
      const action = payload?.action ?? 'hide';
      if (action !== 'hide' && action !== 'remove') {
        return { error: 'CONTENT_BLOCKED: invalid action' };
      }
      if (payload?.selector != null &&
          (typeof payload.selector !== 'string' || payload.selector.length > 1024)) {
        return { error: 'CONTENT_BLOCKED: invalid selector' };
      }
      if (payload?.hostname != null &&
          (typeof payload.hostname !== 'string' || payload.hostname.length > 253)) {
        return { error: 'CONTENT_BLOCKED: invalid hostname' };
      }

      // §5.2 — `Number.isFinite(1e308)` passes, so an unbounded count let a
      // hostile page drive totalBlockedToday to a nonsense value that was then
      // persisted to storage AND the session mirror. Clamp to a plausible
      // per-message batch instead of trusting the renderer.
      const count = Number(payload?.count);
      const increment = Number.isFinite(count) && count > 0
        ? Math.min(Math.floor(count), MAX_CONTENT_BLOCKED_COUNT)
        : 1;

      const tabId = sender.tab?.id;
      if (tabId != null && tabId >= 0) {
        const entry = ensureTabStatsEntry(tabId, sender.tab?.url || '');
        entry.blocked += increment;
        incrementDailyBlockedTotal(increment);
        updateBadge(tabId);
        schedulePersistTabStats();
      }

      // Broadcast to Logger
      publishLoggerEvent((timestamp) => ({
        type: 'cosmetic',
        action,
        hostname: payload?.hostname || sender.tab?.url || '',
        selector: typeof payload?.selector === 'string' ? payload.selector : '',
        count: increment,
        timestamp,
      }));

      return { ok: true };
    }
    case 'LOGGER_SUBSCRIBE':
    case 'LOGGER_UNSUBSCRIBE': {
      // `quietStats` — a logger page saying that it reads, or that it stops.
      const id = payload?.id;
      if (!isLoggerPageId(id)) return { error: `${type}: invalid id` };
      return type === 'LOGGER_SUBSCRIBE' ? subscribeLogger(id) : unsubscribeLogger(id);
    }
    default:
      return { error: `Unknown message type: ${type}` };
  }
}

// ---------------------------------------------------------------------------
// Cosmetic + scriptlet rule lookup
// ---------------------------------------------------------------------------

// PICKER-2026-09 SW3 — a page bundle names its format, so one stored while
// user and list selectors were still joined is a miss (rebuilt once) rather
// than served until the lists next change.
const PAGE_BUNDLE_FORMAT = 'user-css-apart';
// `declarativeStyleRules` — a bundle built with the flag on holds `:style()`
// rules as CSS text and not as procedural rules. It is another format, so
// that a bundle built under one state of the flag is a miss under the other,
// in memory and in the store, and is built again. With the flag off the name
// is the one above, and what is stored is byte for byte what it was.
const PAGE_BUNDLE_FORMAT_STYLE_CSS = 'user-css-apart+style-css';

function pageBundleFormat() {
  return isFeatureEnabled('declarativeStyleRules') ? PAGE_BUNDLE_FORMAT_STYLE_CSS : PAGE_BUNDLE_FORMAT;
}

// A bundle's page CSS for the early sheet, by the bundle's `sheet` object:
// the text is built once per bundle in memory and is not stored.
const pageSheetTexts = new WeakMap();

/**
 * The page's part of the early sheet. For a bundle with translated `:style()`
 * rules: the lists' hides, then those rules, then the user's own CSS, which
 * comes last so that it has the last word where two rules are otherwise
 * equal. For any other bundle: its `cssText`, as always.
 */
function pageSheetCss(bundle) {
  const sheet = bundle.sheet;
  if (!sheet) return bundle.cssText;
  let text = pageSheetTexts.get(sheet);
  if (text === undefined) {
    const listCss = bundle.cssText.slice(0, sheet.listCssLength);
    const userCss = bundle.cssText.slice(sheet.listCssLength).replace(/^\n/, '');
    text = [listCss, sheet.styleCss, userCss].filter(Boolean).join('\n');
    pageSheetTexts.set(sheet, text);
  }
  return text;
}

/** The bundle the worker holds in memory for a hostname, when it was built for the flags as they are now. */
function cachedPageBundle(hostname) {
  const cached = domainRulesCache.get(hostname);
  return cached && cached.format === pageBundleFormat() ? cached : undefined;
}

// Writes of page bundles that have been started and have not ended, each with
// the pruning pass it may have started.
const _pageBundleWrites = new Set();
// A pruning pass is running. It reads the whole store, so there is one at a time.
let _pageBundlePruning = false;
// The first write to fail in this worker life has been reported.
let _pageBundleWriteFailureReported = false;

/**
 * Store a page's bundle for the next worker life, and do not make the page
 * wait for it. A lookup used to: with a slow store the commit that was first
 * to look a host up issued its insertCSS only after the write, and the page's
 * reply, which waits for that insertion, was held as long.
 *
 * Called in the same turn in which the lookup decides that its bundle may be
 * kept, so the write's transaction is created before that of any clear that
 * is asked for later (the end of a rebuild, a save of the user's filters).
 * IndexedDB runs read-write transactions on one store in the order they were
 * created: a row that is on its way when the store is cleared lands first and
 * is cleared with the rest.
 *
 * The write says how many rows the store holds. A pruning pass has to read
 * all of them to rank them, so it is not started for every new hostname: the
 * store runs a batch past its cap, and one pass brings it back down; while
 * one is running, a second write that finds the store over starts no other.
 * Given the cap, the write also carries the uses recorded in memory to their
 * rows once the store is past it, so that they do not wait for a pass this
 * worker may not live to see.
 *
 * A write or a pass that fails costs the next worker life a recompile and
 * nothing else. The first failure is reported; the rest would repeat it.
 */
function persistPageBundle(hostname, bundle) {
  const write = (async () => {
    const stored = await db.putPageBundle(hostname, bundle, activeRuleDataVersion, CONFIG.PAGE_BUNDLE_DB_MAX);
    if (stored <= CONFIG.PAGE_BUNDLE_DB_MAX + CONFIG.PAGE_BUNDLE_DB_PRUNE_BATCH || _pageBundlePruning) return;
    _pageBundlePruning = true;
    try {
      await db.prunePageBundles(CONFIG.PAGE_BUNDLE_DB_MAX);
    } finally {
      _pageBundlePruning = false;
    }
  })().catch((err) => {
    if (_pageBundleWriteFailureReported) return;
    _pageBundleWriteFailureReported = true;
    reportError('pageBundle:persist', err);
  }).finally(() => {
    _pageBundleWrites.delete(write);
  });
  // Kept, so that it is not a promise nobody holds, and so that a test can
  // wait for the store without sleeping (`whenPageBundleWritesSettled`).
  _pageBundleWrites.add(write);
}

/** Resolves when no write of a page bundle, and no pruning pass one started, is still out. */
async function whenPageBundleWritesSettled() {
  while (_pageBundleWrites.size > 0) await Promise.all([..._pageBundleWrites]);
}

async function getCosmeticBundleForPage(hostname) {
  // Wait for critical caches if they aren't ready yet
  if (!_criticalReady && _criticalPromise) await _criticalPromise;
  if (!bloom) {
    return buildPageBundle({ generic: [], domainSpecific: [], exceptions: [] });
  }

  // Cache hit — onBeforeNavigate pre-warms this; GET_INIT_DATA reuses it.
  const cached = cachedPageBundle(hostname);
  if (cached) return cached;

  const persistedBundle = normalizeStoredBundle(
    await db.getPageBundle(hostname, activeRuleDataVersion)
  );
  if (persistedBundle?.format === pageBundleFormat()) {
    setCachedDomainRules(hostname, persistedBundle);
    return persistedBundle;
  }

  // Deduplicate: If we are already fetching rules for this domain, return the same promise.
  if (_inFlightRules.has(hostname)) return _inFlightRules.get(hostname);

  // §5.4 — snapshot the rebuild generation before reading a single store. Any
  // rebuild that starts, finishes, or is still running when this lookup
  // resolves changes the number, and the result is then cache-only for this
  // request rather than being written anywhere durable.
  const generationAtLookupStart = currentRebuildGeneration();

  const promise = (async () => {
    const domainSpecific = [];
    const domainExceptions = new Set();

    // 1. Parallelize parent domain checks (Bloom + IndexedDB)
    const bloomHits = [];
    let d = hostname;
    while (d) {
      if (bloom.has(d)) {
        bloomHits.push(db.getCosmeticRules(d));
      }
      const dotIdx = d.indexOf('.');
      if (dotIdx === -1) break;
      d = d.slice(dotIdx + 1);
    }
    // Entity scopes (`google.*##.ad` on www.google.co.uk) and the literal `*`
    // key are stored under exactly those strings and were never looked up
    // (REVIEW-2026-12 S1). `*` means "every site", so a host with generic
    // hiding switched off does not get it — like the shared generic sheet.
    const entities = entityKeys(hostname);
    const scopedKeys = shouldSkipGenericCosmeticForHostname(hostname, cachedGenericCosmeticExcludedDomains)
      ? entities
      : [...entities, '*'];
    for (const key of scopedKeys) {
      if (bloom.has(key)) bloomHits.push(db.getCosmeticRules(key));
    }

    const allDomainRules = await Promise.all(bloomHits);
    for (const rules of allDomainRules) {
      if (!rules) continue;
      for (const rule of rules) {
        if (rule.startsWith('__exception__')) {
          domainExceptions.add(rule.slice('__exception__'.length));
        } else {
          domainSpecific.push(rule);
        }
      }
    }

    const userRules = await storedOrDefault(StorageKeys.USER_COSMETIC_RULES, {});
    const userGeneric = userRules.generic || [];
    const userExceptions = new Set([...(userRules.genericExceptions || []), ...domainExceptions]);
    const userDomainSelectors = [];

    // Also check user rules for parent domains (no DB hit here, so loop is fine)
    let userDom = hostname;
    while (true) {
      if (userRules.domainSpecific?.[userDom]) {
        userDomainSelectors.push(...userRules.domainSpecific[userDom]);
      }
      if (userRules.domainExceptions?.[userDom]) {
        for (const sel of userRules.domainExceptions[userDom]) userExceptions.add(sel);
      }
      const dotIdx = userDom.indexOf('.');
      if (dotIdx === -1) break;
      userDom = userDom.slice(dotIdx + 1);
    }
    // The user's own entity-scoped lines (`google.*##.promo`).
    for (const key of entities) {
      if (userRules.domainSpecific?.[key]) userDomainSelectors.push(...userRules.domainSpecific[key]);
      if (userRules.domainExceptions?.[key]) {
        for (const sel of userRules.domainExceptions[key]) userExceptions.add(sel);
      }
    }

    // PICKER-2026-09 SW3 — the user's CSS selectors are never joined with the
    // lists'. `build_page_bundle` puts up to 150 selectors in one rule, and a
    // browser discards the whole rule for one it cannot parse: a single bad
    // user selector (`a:bogus`, which the worker cannot detect without a CSS
    // parser) voided the lists' hides on every page, and a bad list selector
    // the user's. User CSS is built one rule per selector, through the same
    // gates and exception suppression; user procedural selectors stay with the
    // lists', since each plan is its own rule.
    const exceptions = [...userExceptions];
    // Read once: the format a bundle names and what it holds come from the
    // same answer, whatever the flags are by the time it is stored.
    const styleRulesAsCss = isFeatureEnabled('declarativeStyleRules');
    const format = styleRulesAsCss ? PAGE_BUNDLE_FORMAT_STYLE_CSS : PAGE_BUNDLE_FORMAT;
    const userSelectors = [...userGeneric, ...userDomainSelectors].filter((sel) => typeof sel === 'string');
    // Generic selectors that some site excepts are not in the shared generic
    // sheet (publishGenericCosmetics); they are applied here, per page, so
    // that this page's exceptions can simply leave them out. A host with
    // generic hiding switched off gets none of them, like the shared sheet.
    const pageGeneric = shouldSkipGenericCosmeticForHostname(hostname, cachedGenericCosmeticExcludedDomains)
      ? []
      : cachedGenericExceptionProne;
    const pageSelectors = domainSpecific.concat(userSelectors.filter((sel) => isProceduralSelector(sel)));
    // `declarativeStyleRules` — `selector:style(declarations)` with a plain
    // selector is a CSS rule, and is written as one: one rule each, each
    // self-contained, so that it costs no other rule anything if a browser
    // cannot parse it (./style-rules.js). The page's exceptions are applied
    // first, by the builder's own rule (the exact string): an excepted rule
    // is not translated, and the builder deals with it as before.
    const styled = styleRulesAsCss
      ? splitStyleRules(pageSelectors, exceptions, isSafeCssSelector)
      : { rest: pageSelectors, css: '' };
    // The bundle as it always was: every rule in the form the engine applies.
    // This is what a document is sent when the worker cannot say that its
    // early sheet is in.
    const bundle = buildPageBundle({
      generic: pageGeneric,
      domainSpecific: pageSelectors,
      exceptions,
    });
    const userCss = userSelectors.filter((sel) => !isProceduralSelector(sel));
    const userCssText = userCss.length
      ? buildPageBundle({ generic: [], domainSpecific: userCss, exceptions }, 1).cssText
      : '';
    const pageBundle = { ...bundle, cssText: [bundle.cssText, userCssText].filter(Boolean).join('\n'), format };
    if (styled.css !== '') {
      // And, beside it, the other form of the same rules: the translated ones
      // as text for the early sheet, and the procedural rules without them,
      // for a document whose sheet is known to hold that text. Two forms, so
      // that a translated rule is only ever CSS in the user-origin sheet: in
      // the sheet the content script adds as a fallback it would be an author
      // rule a page can read and outrank, where the engine's inline style,
      // which is what the first form gives it, is neither.
      const withoutStyled = buildPageBundle({ generic: pageGeneric, domainSpecific: styled.rest, exceptions });
      pageBundle.sheet = {
        styleCss: styled.css,
        // Where the lists' CSS ends in `cssText`: the translated rules go
        // after it and before the user's own (`pageSheetCss`).
        listCssLength: bundle.cssText.length,
        rules: withoutStyled.rules,
        cosmeticRulesBinary: withoutStyled.cosmeticRulesBinary,
      };
    }
    return pageBundle;
  })();

  _inFlightRules.set(hostname, promise);
  try {
    const bundle = normalizeStoredBundle(await promise);
    // Never keep a bundle that may have been computed against half-cleared
    // stores (§5.3/§5.4). Two independent signals, because neither alone is
    // sufficient: the generation compare catches a lookup that started before
    // a rebuild and resolved after it, and the in-flight check catches a
    // lookup that ran entirely inside one.
    const indexStable =
      currentRebuildGeneration() === generationAtLookupStart &&
      !isActiveIndexRebuildInFlight();

    if (indexStable) {
      // Populate cache so GET_INIT_DATA skips IndexedDB. Gated too: the
      // rebuild's `domainRulesCache.clear()` has already run by then, so an
      // ungated write reseeds the memory cache the rebuild just emptied.
      setCachedDomainRules(hostname, bundle);
      // The page has its bundle. The store is for the next worker life, and
      // nothing here waits for it: the write is started, and answers for
      // itself (`persistPageBundle`).
      persistPageBundle(hostname, bundle);
    }
    return bundle;
  } finally {
    _inFlightRules.delete(hostname);
  }
}

/**
 * Is `hostname` covered by `domain`, either exactly or as a subdomain?
 * This is the same containment the scriptlet lookup uses to match rules, and
 * therefore the containment an exclusion has to cancel.
 */
function domainCoversHostname(domain, hostname) {
  // Literal hostnames, plus uBO's entity form (`google.*`), which an
  // exclusion (`~google.*`) or a user rule can carry too.
  return scopeCoversHostname(domain, hostname);
}

/**
 * A rule is excluded here if any of its `~domain` entries covers the hostname.
 *
 * Lookup finds rules by walking up the hostname's ancestors, so a rule scoped
 * to youtube.com is returned for music.youtube.com — exactly the subdomain a
 * `~music.youtube.com` exclusion exists to protect. Without this check the
 * exclusion is parsed and stored and then ignored at the one moment it matters.
 */
function isScriptletExcludedForHostname(rule, hostname) {
  const excluded = rule?.excludedDomains;
  if (!excluded?.length) return false;
  return excluded.some((domain) => domainCoversHostname(domain, hostname));
}

/**
 * Whether the active index holds a scriptlet with no domain, which runs on
 * every host. The store is asked once per index, not once per frame: the
 * answer is kept until something starts to write the store again.
 *
 * Resolves true whenever it cannot vouch for a "no": the store is being
 * written, the read failed, or a writer started while the read was out. True
 * only costs the lookup that was always made; a wrong false drops a rule.
 *
 * @returns {Promise<boolean>}
 */
async function indexHasGenericScriptlets() {
  if (_scriptletStoreWriters > 0) return true;
  let probe = _genericScriptletProbe;
  if (!probe) {
    probe = { answer: null };
    const asked = probe;
    probe.answer = db.hasGenericScriptletRules().catch(() => {
      if (_genericScriptletProbe === asked) _genericScriptletProbe = null;
      return true;
    });
    _genericScriptletProbe = probe;
  }
  const answer = await probe.answer;
  // A writer that started meanwhile dropped this probe: its answer is about
  // an index that is being replaced, or has been.
  return _genericScriptletProbe === probe ? answer : true;
}

/**
 * Whether the host filter holds any key `db.getScriptletRules` reads for this
 * hostname, the empty key aside: the host and its parents up to the registrable
 * domain (or the host alone when it is itself a public suffix), and its entity
 * keys (`google.*`). Every domain a scriptlet is filed under is in the filter
 * (`rebuildActiveRuleIndexFromStoredSources`, `ingestLegacyRules`), so a "no"
 * here means the store has no row under any of them.
 */
function filterHoldsScriptletKeyFor(hostname) {
  for (const domain of lookupDomains(hostname)) {
    if (bloom.has(domain)) return true;
  }
  return entityKeys(hostname).some((key) => bloom.has(key));
}

async function getScriptletRulesForPage(hostname) {
  const userScriptlets = await storedOrDefault(StorageKeys.USER_SCRIPTLET_RULES, []);
  // §5.25 — the trust gate runs here, before a single spec can be handed to
  // `injectScriptlets`. User filters can never invoke a trust-gated scriptlet,
  // whichever path wrote them (the options textarea or the element picker's
  // renderer-reachable APPEND_USER_FILTER).
  const activeUserScriptlets = filterTrustedScriptlets(userScriptlets.filter(r => {
    if (isScriptletExcludedForHostname(r, hostname)) return false;
    if (r.domains.length === 0) return true;
    return r.domains.some(d => domainCoversHostname(d, hostname));
  }), 'user');

  if (!bloom) return activeUserScriptlets;

  // Is there anything in the store for this host? This is asked for every
  // frame of every site, and a yes costs an IndexedDB transaction the reply
  // waits for. The filter's empty key cannot answer it: the index puts that
  // key in whenever a generic *cosmetic* selector exists, which is always, so
  // `check_hostname` (true on the empty key) said yes to every host there is.
  // The filter is asked for the host's own keys instead, and the store, once
  // per index, whether it holds a scriptlet that has no domain.
  const mightHaveRules = filterHoldsScriptletKeyFor(hostname) || await indexHasGenericScriptlets();

  if (!mightHaveRules) return activeUserScriptlets;
  const dbRules = filterTrustedScriptlets(
    (await db.getScriptletRules(hostname))
      .filter((rule) => !isScriptletExcludedForHostname(rule, hostname)),
    'list'
  );
  return [...dbRules, ...activeUserScriptlets];
}
/**
 * Shared allowlist-ancestry check. Walks the hostname's parent domains via the
 * PSL-aware `ancestorDomains` generator, which stops before the first public
 * suffix — so a `co.uk` entry can never blanket a TLD. This is the single
 * JS-side ancestry helper; it intentionally matches the WASM
 * AllowlistMatcher's semantics (docs/REVIEW-2026-07.md §5.8).
 */
function allowlistCoversHostname(allowlistSet, hostname) {
  // §4.8 "Related": exact membership is honored BEFORE the PSL stop. The
  // generator refuses to yield a hostname that is itself a public suffix
  // (e.g. `netlify.app`, a real browsable site), which made an exact
  // allowlist entry for it a silent no-op. Exact match cannot blanket a TLD —
  // only the ancestor walk needs the public-suffix guard.
  if (allowlistSet.has(hostname)) return true;
  for (const candidate of ancestorDomains(hostname)) {
    if (allowlistSet.has(candidate)) return true;
  }
  return false;
}

/** Check if a hostname (or any parent domain) is in the memory-cached allowlist. */
function isHostnameAllowedCached(hostname) {
  hostname = normalizeHostname(hostname);
  if (!hostname) return false;
  if (!cachedAllowlist || cachedAllowlist.size === 0) return false;

  // AllowlistMatcher is built once and checks in O(1) — no Array/string alloc per call.
  if (allowlistMatcher) return allowlistMatcher.check(hostname);

  return allowlistCoversHostname(cachedAllowlist, hostname);
}

/** 
 * Reusable core injection logic.
 * Ensures CSS is injected as early as possible.
 */
// ---------------------------------------------------------------------------
// §5.11 (A2f) — flag `singleCssInjection`. `performEarlyInjection` inserts the
// page's cosmetic CSS as a user-origin sheet, and the content script inserted
// the same text again as a `<style>` pair: two copies in every frame,
// including third-party ad frames about to be blocked. GET_INIT_DATA now
// reports whether this frame's user-origin sheet actually landed, and the
// content script skips its pair when it did.
//
// Everything here is shaped by one asymmetry: an extension's user-origin
// sheet is NOT visible in `document.styleSheets`, so the content script
// cannot verify the claim, and `cachedGenericCss` reaches the page only
// through this insertCSS. Reporting `true` wrongly therefore does not cost a
// duplicate sheet — it costs the frame ALL of its cosmetic CSS. So:
//   - the record is made only in the FULFILLED branch of the insertCSS (the
//     production call swallows rejections, and Chrome rejects for a removed
//     frame, a closed tab or a restricted page);
//   - it is kept per document, under the `documentId` Chrome gives both the
//     commit and the sender of a message (since 106; the floor is 130). Tab,
//     frame and URL do not name a document: a reload is the same three, a
//     document_start content script can ask before the worker has seen its
//     frame's commit, and an insertion can be answered after its frame has
//     moved on. A mark made for one document must never answer for another,
//     whose own insertion may yet fail. A prerendered page changes its frame
//     id when it is shown and keeps its document id, as does a page that
//     comes back from the back/forward cache, sheet included;
//   - a commit or a sender that names no document gets no record and no
//     "applied": the answer is then `false`, never a guess.
// Every failure mode above resolves to `false`, i.e. one duplicated sheet in
// that frame, which is exactly what shipped before this flag.
// ---------------------------------------------------------------------------
const MAX_EARLY_CSS_FRAMES = 200;
// documentId -> { tabId, styleCss }, for every document whose user-origin
// sheet has landed. `styleCss` is the text of the translated `:style()` rules
// that sheet carried (`declarativeStyleRules`), or null when it carried none.
const earlyCssDocuments = new Map();

/** `details.documentId` of a navigation event, or null when there is none. */
function navigationDocumentId(details) {
  return typeof details?.documentId === 'string' && details.documentId !== '' ? details.documentId : null;
}

function markEarlyCssApplied(tabId, documentId, styleCss = null) {
  if (documentId === null) return;
  // Bounded: a page that opens frames without end must not grow this map.
  // Evicting a live record only ever costs a duplicated sheet.
  if (!earlyCssDocuments.has(documentId) && earlyCssDocuments.size >= MAX_EARLY_CSS_FRAMES) {
    earlyCssDocuments.delete(earlyCssDocuments.keys().next().value);
  }
  earlyCssDocuments.set(documentId, { tabId, styleCss });
}

/**
 * The rules to send a document for `bundle`: the set without the translated
 * `:style()` rules when the document's own sheet is known to hold exactly
 * those rules as CSS, and the whole set, in the engine's form, in every other
 * case. "Known" is the record of the insertion that was fulfilled for this
 * document, and the text that insertion carried: a flag that changed or an
 * index that was rebuilt between the commit and the request makes the two
 * differ, and the document is then sent everything. Sent everything when its
 * sheet does hold the rules, a rule is applied twice, which is harmless;
 * sent the short set when it does not, a rule would be lost.
 */
function rulesForDocument(bundle, documentId, earlyCssApplied) {
  const sheet = bundle.sheet;
  if (!sheet || earlyCssApplied !== true || documentId === null) return bundle;
  return earlyCssDocuments.get(documentId)?.styleCss === sheet.styleCss ? sheet : bundle;
}

function isEarlyCssApplied(documentId) {
  return documentId !== null && earlyCssDocuments.has(documentId);
}

// `attributeHides` — documentId -> { tabId, token }, for every document whose
// token rule was inserted and the insertion fulfilled (see `injectEarlyCss`).
// Bounded like the record of sheets; losing an entry costs that document's
// engine the token, and it then hides with an inline style.
const hideTokens = new Map();
// For GET_ERROR_REPORT: insertions of a token's rule that Chrome fulfilled and
// refused, and replies that told a document its token.
const hideTokenCounts = { inserted: 0, refused: 0, told: 0 };

/** The attribute name whose rule is in this document, or null. */
function hideTokenOf(documentId) {
  return (documentId === null ? undefined : hideTokens.get(documentId))?.token ?? null;
}

function recordHideToken(tabId, documentId, token) {
  if (!hideTokens.has(documentId) && hideTokens.size >= MAX_EARLY_CSS_FRAMES) {
    hideTokens.delete(hideTokens.keys().next().value);
  }
  hideTokens.set(documentId, { tabId, token });
}

function clearEarlyCssForTab(tabId) {
  for (const [documentId, record] of earlyCssDocuments) {
    if (record.tabId === tabId) earlyCssDocuments.delete(documentId);
  }
  for (const [documentId, record] of hideTokens) {
    if (record.tabId === tabId) hideTokens.delete(documentId);
  }
  // Insertions that are still out for the tab: nobody will ask about them.
  for (const [documentId, pending] of earlyCssPending) {
    if (pending.tabId === tabId) earlyCssPending.delete(documentId);
  }
}

// An early injection that has been started for a document and not answered
// yet: documentId -> { tabId, answered: Promise<void> }. From the first
// statement of `performEarlyInjection` (which the commit handler reaches
// before it yields) until the insertCSS has been answered either way, or the
// injection turned out to have nothing to insert, or failed before it got
// that far.
const earlyCssPending = new Map();

// What GET_INIT_DATA told pages about their early sheet (see GET_ERROR_REPORT).
const earlyCssReplies = { applied: 0, notApplied: 0, waited: 0, gaveUp: 0, notHeld: 0 };

/**
 * Wait for an early injection that is out (an entry of `earlyCssPending`), so
 * that `isEarlyCssApplied` is asked after it has been answered.
 *
 * The caller looks the entry up by the document that is asking. A request
 * that reaches the worker before its document's commit finds none and is not
 * held, as before; it is told "not applied" and adds its own sheet.
 *
 * The wait is bounded. An insertCSS that is never answered must not keep a
 * page from its rules: after EARLY_CSS_REPLY_WAIT_MS the reply goes out as
 * "not applied", which costs that frame a second copy of the sheet and
 * nothing else.
 *
 * @returns {Promise<boolean>} false when the wait was given up
 */
async function earlyCssAnswered(pending) {
  let timer = null;
  const gaveUp = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), CONFIG.EARLY_CSS_REPLY_WAIT_MS);
    // Node (test harness) only, as for the stall timer above.
    timer?.unref?.();
  });
  const answered = await Promise.race([pending.answered.then(() => true), gaveUp]);
  clearTimeout(timer);
  return answered;
}

// ---------------------------------------------------------------------------
// The early sheet's text.
//
// A frame's sheet is the shared generic sheet, a line break, and the page's
// own CSS. The shared sheet is the same string from frame to frame (221 KB
// with the shipped lists), and the page's CSS is the same text for every host
// the lists have no rules of their own for. Joining the two anew for each
// frame copied those 221 KB each time: most of the worker's time for a frame,
// and nearly all of what it allocated.
//
// The joined text is kept for the last few page texts and handed over again
// when both parts are equal. What `insertCSS` is given is the same text, in
// the same one call, at the same moment. A shared sheet that has been rebuilt
// differs from every kept one, so nothing stale can be handed over; at most
// EARLY_SHEET_TEXTS_KEPT joined texts are held.
// ---------------------------------------------------------------------------
const EARLY_SHEET_TEXTS_KEPT = 4;
// [{ shared, page, text, bytes }], the one used longest ago first.
const earlySheetTexts = [];
let earlySheetJoins = 0;
// The shared sheet's size in bytes, measured once per sheet and not per frame.
let sharedSheetMeasured = { text: null, bytes: 0 };

function sharedSheetBytes(shared) {
  if (sharedSheetMeasured.text !== shared) sharedSheetMeasured = { text: shared, bytes: utf8ByteLength(shared) };
  return sharedSheetMeasured.bytes;
}

/**
 * The text of a frame's early sheet and its size: `shared` (the generic
 * sheet, or null where generic hiding is off), a line break, `page` (the
 * page's CSS, possibly empty). With only one of the two it is that one, as it
 * stands.
 *
 * @returns {{text: string, bytes: number}}
 */
function earlySheetText(shared, page) {
  if (!shared) return { text: page || '', bytes: page ? utf8ByteLength(page) : 0 };
  if (!page) return { text: shared, bytes: sharedSheetBytes(shared) };
  for (let i = earlySheetTexts.length - 1; i >= 0; i--) {
    const kept = earlySheetTexts[i];
    if (kept.shared !== shared || kept.page !== page) continue;
    // Equal text can be another string (the sheet read again from storage, a
    // second host's copy of the same page CSS). Kept as the one that was just
    // compared, so that the next comparison is of one string with itself.
    kept.shared = shared;
    kept.page = page;
    if (i !== earlySheetTexts.length - 1) {
      earlySheetTexts.splice(i, 1);
      earlySheetTexts.push(kept);
    }
    return kept;
  }
  earlySheetJoins += 1;
  const joined = { shared, page, text: `${shared}\n${page}`, bytes: sharedSheetBytes(shared) + 1 + utf8ByteLength(page) };
  earlySheetTexts.push(joined);
  if (earlySheetTexts.length > EARLY_SHEET_TEXTS_KEPT) earlySheetTexts.shift();
  return joined;
}

// Insertions of this worker life, for GET_ERROR_REPORT: see there.
const earlySheetsHandedOver = {
  top: { inserted: 0, refused: 0, bytes: 0 },
  other: { inserted: 0, refused: 0, bytes: 0 },
};

// ---------------------------------------------------------------------------
// `attributeHides` — hiding by an attribute instead of an inline style.
//
// The procedural engine hides an element by writing `display: none
// !important` onto it. The page can read that (`getAttribute('style')`, a
// `style` mutation record) and take it off again, after which the engine
// never looks at the element a second time. With the flag on the engine sets
// an attribute instead, and the rule that hides whatever carries it is where
// a page can neither read nor override it: a user-origin sheet of its own,
// inserted below beside the early sheet.
//
// Its own insertion, and not a line of the early sheet, for two reasons. The
// early sheet is text the worker did not write; a rule at its end is only a
// rule if everything before it ended where it should, and "inserted" says
// nothing about that. And the early sheet stays the same text from frame to
// frame, which is what lets it be kept (`earlySheetText`).
//
// The attribute's name is drawn here, once per document, and is only ever
// given to the document whose token insertion Chrome fulfilled (see
// GET_INIT_DATA): a name with no rule behind it would hide nothing. It is not a secret, since
// a page can read it off any element the engine has hidden. What it buys is
// that no two documents share one, so there is no name to probe for.
// ---------------------------------------------------------------------------
const HIDE_TOKEN_FIRST = 'abcdefghijklmnopqrstuvwxyz';
const HIDE_TOKEN_SECOND = '0123456789';
const HIDE_TOKEN_REST = HIDE_TOKEN_FIRST + HIDE_TOKEN_SECOND;

/**
 * Ten characters, `[a-z][0-9][a-z0-9]{8}`. A letter first, so that it is an
 * attribute name and a CSS identifier as it stands. A digit second, so that it
 * can never spell an attribute a browser acts on (`spellcheck`, `onkeypress`):
 * none of those has a digit there.
 */
function drawHideToken() {
  const random = crypto.getRandomValues(new Uint8Array(10));
  let token = HIDE_TOKEN_FIRST[random[0] % HIDE_TOKEN_FIRST.length]
    + HIDE_TOKEN_SECOND[random[1] % HIDE_TOKEN_SECOND.length];
  for (let i = 2; i < random.length; i++) token += HIDE_TOKEN_REST[random[i] % HIDE_TOKEN_REST.length];
  return token;
}

// The last step of a rule that acts on its element and hides nothing.
const PROCEDURAL_STEPS_THAT_DO_NOT_HIDE = new Set(['remove', 'remove-attr', 'remove-class', 'style']);

/**
 * Can this procedural rule make the engine hide an element? Every rule can,
 * except one that ends by taking something away or restyling (the engine's
 * `ACTION_OPS`, and `:style()`, after which it does not hide). In doubt the
 * answer is yes: a token nobody uses costs forty bytes of sheet.
 */
function proceduralRuleCanHide(rule) {
  const plan = Array.isArray(rule?.plan) ? rule.plan : null;
  const last = plan?.[plan.length - 1];
  return !(last?.type === 'op' && PROCEDURAL_STEPS_THAT_DO_NOT_HIDE.has(String(last.op).toLowerCase()));
}

/** Will the engine of a frame on `hostname`, given `bundle`, have anything to hide? */
function frameHidesProcedurally(hostname, bundle) {
  if ((bundle.rules?.domainSpecific || []).some(proceduralRuleCanHide)) return true;
  // The generic procedural rules travel in the reply under the same condition.
  return !shouldSkipGenericCosmeticForHostname(hostname, cachedGenericCosmeticExcludedDomains)
    && cachedGenericProceduralRules.some(proceduralRuleCanHide);
}

async function performEarlyInjection(tabId, frameId, urlStr, documentId = null, frameType = undefined) {
  if (documentId === null) {
    // No document to speak for: inserted all the same, recorded for no one.
    await injectEarlyCss(tabId, frameId, urlStr, null, frameType);
    return;
  }
  let answer;
  const pending = { tabId, answered: new Promise((resolve) => { answer = resolve; }) };
  // Bounded like the record of applied sheets. Dropping an entry only means
  // a reply is not held for it.
  if (!earlyCssPending.has(documentId) && earlyCssPending.size >= MAX_EARLY_CSS_FRAMES) {
    earlyCssPending.delete(earlyCssPending.keys().next().value);
  }
  earlyCssPending.set(documentId, pending);
  try {
    await injectEarlyCss(tabId, frameId, urlStr, documentId, frameType);
  } finally {
    // The same document can commit again (a back/forward-cache restore): a
    // later injection's entry is not this one's to remove.
    if (earlyCssPending.get(documentId) === pending) earlyCssPending.delete(documentId);
    answer();
  }
}

async function injectEarlyCss(tabId, frameId, urlStr, documentId, frameType) {
  if (!urlStr?.startsWith('http')) return;
  let url;
  try {
    url = new URL(urlStr);
  } catch {
    return;
  }
  const hostname = ruleLookupHostname(url.hostname);

  // Wait for critical caches before consulting the allowlist (§5.1). On a
  // cold start the navigation that wakes the SW would otherwise see an empty
  // cachedAllowlist and inject cosmetic CSS into an allowlisted page — with
  // nothing to remove it, since the content script sees isAllowed and bails.
  if (_criticalPromise) await _criticalPromise;

  if (isHostnameAllowedCached(hostname)) return;

  // §5.5 — no setCachedDomainRules here. getCosmeticBundleForPage caches the
  // bundle itself, gated on the rebuild generation; re-seeding it from out
  // here overrode that gate and kept exactly the bundles it had refused.
  let bundle = cachedPageBundle(hostname);
  if (!bundle) {
    bundle = await getCosmeticBundleForPage(hostname);
  }

  // Re-check after the awaits — the user may have allowlisted the site while
  // the bundle was being built.
  if (isHostnameAllowedCached(hostname)) return;

  const sheet = earlySheetText(
    shouldSkipGenericCosmeticForHostname(hostname, cachedGenericCosmeticExcludedDomains) ? null : cachedGenericCss,
    pageSheetCss(bundle)
  );
  // `declarativeStyleRules` — which translated rules this sheet carries, for
  // the record: the reply follows what is in the document's sheet, not what
  // the flag or the index have become since.
  const styleCss = bundle.sheet ? bundle.sheet.styleCss : null;
  const cssText = sheet.text;

  // `attributeHides` — the attribute this document's engine will hide by.
  // Only for a document that can be named, and only where the engine has
  // something to hide: every other frame costs what it always cost. A
  // document that commits a second time (it came back from the back/forward
  // cache, or was prerendered and is now shown) keeps the token it has: its
  // engine was told that one, and is not asked again.
  const hideToken = documentId !== null && isFeatureEnabled('attributeHides') && frameHidesProcedurally(hostname, bundle)
    ? (hideTokenOf(documentId) ?? drawHideToken())
    : null;

  let sheetInsertion = null;
  if (cssText) {
    // Told apart by what the commit says its frame is; a commit that does not
    // say (before Chrome 106, and the tests' own) is the top when its frame is 0.
    const handedOver = (frameType === undefined ? frameId === 0 : frameType === 'outermost_frame')
      ? earlySheetsHandedOver.top
      : earlySheetsHandedOver.other;
    handedOver.bytes += sheet.bytes;
    // §5.11 — `.then(onFulfilled, onRejected)` rather than `.catch`: the
    // rejection stays swallowed exactly as before, but the record is made
    // only on the fulfilled path. An awaited `.catch(() => {})` resolves for
    // a failed injection too, and a record placed after it would report
    // `true` for a frame that has no CSS.
    sheetInsertion = chrome.scripting.insertCSS({
      target: { tabId, frameIds: [frameId] },
      css: cssText,
      origin: 'USER',
    }).then(
      () => { handedOver.inserted += 1; markEarlyCssApplied(tabId, documentId, styleCss); },
      () => { handedOver.refused += 1; }
    );
  }
  let tokenInsertion = null;
  if (hideToken !== null) {
    // The token's rule, alone, into the document by its id and not into the
    // frame: the token is told to this document, and by frame "fulfilled"
    // would mean the rule is in whatever document the frame shows by then.
    // That Chrome refuses an insertion for a document that is gone is what
    // its documentation says of `documentIds`; no browser run has shown it
    // here, and `hideTokens.refused` in GET_ERROR_REPORT is where one would.
    tokenInsertion = chrome.scripting.insertCSS({
      target: { tabId, documentIds: [documentId] },
      css: `[${hideToken}]{display:none!important}`,
      origin: 'USER',
    }).then(
      () => { hideTokenCounts.inserted += 1; recordHideToken(tabId, documentId, hideToken); },
      () => { hideTokenCounts.refused += 1; }
    );
  }
  // Both are out before either is waited for. Without the flag there is one,
  // awaited where it always was.
  if (sheetInsertion) await sheetInsertion;
  if (tokenInsertion) await tokenInsertion;
}

/**
 * Stage 1: onBeforeNavigate (Warm up the cache)
 */
async function handleBeforeNavigate(details) {
  if (!details.url.startsWith('http')) return;

  let url;
  try {
    url = new URL(details.url);
  } catch {
    return;
  }
  const hostname = ruleLookupHostname(url.hostname);

  if (details.frameId === 0) {
    resetTabStats(details.tabId, details.url);
  }

  // §5.5 — the pre-warm is the lookup's own gated cache write; see above.
  if (!domainRulesCache.has(hostname)) {
    await getCosmeticBundleForPage(hostname);
  }
}

/**
 * Stage 2: onCommitted (Reliability fallback)
 */
async function handleCommitted(details) {
  const frameId = details.frameId || 0;
  // `quietStats` — with this commit Chrome dropped the badge the tab had.
  if (frameId === 0) forgetBadge(details.tabId);
  // §5.11 — the record of an applied sheet is kept by document, so the one a
  // frame showed before this commit cannot be taken for the new document's.
  await performEarlyInjection(details.tabId, frameId, details.url, navigationDocumentId(details), details.frameType);
}

// Listener bodies route failures to reportError (§5.6): a persistent
// IndexedDB failure otherwise emits one unhandled rejection per navigation
// while GET_ERROR_REPORT keeps showing a healthy extension.
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  handleBeforeNavigate(details).catch((err) => reportError('webNavigation', err));
});

chrome.webNavigation.onCommitted.addListener((details) => {
  handleCommitted(details).catch((err) => reportError('webNavigation', err));
});

// ---------------------------------------------------------------------------
// Test-only handles (tests/sw-harness). Do not consume from production code —
// this mirrors the youtube-shield-sync.js convention of exporting private
// seams for the harness. MV3 loads this file as a module service worker, so
// the exports are inert at runtime.
// ---------------------------------------------------------------------------
export const __testHooks = {
  whenCriticalReady: () => _criticalPromise || Promise.resolve(),
  whenBackgroundSetupDone: () => _backgroundSetupPromise || Promise.resolve(),
  isWasmReady: () => wasmReady,
  REMOTE_FILTER_LISTS,
  REFRESHABLE_FILTER_LISTS,
  applyPrivacySettings,
  // Rule data / alarms / rulesets
  ensureRuleDataReady,
  scheduleFilterUpdateAlarm,
  applyRulesets,
  CONFIG,
  ALL_KNOWN_LIST_IDS,
  // Feature flags (REMEDIATION-2026-09 §2)
  isFeatureEnabled,
  FEATURE_DEFAULTS,
  // User filters
  applyUserFilters,
  setAndApplyUserFilters,
  appendUserFilterLine,
  isPickerSafeUserFilterLine,
  setCompileUserFiltersOverrideForTest: (fn) => { _compileUserFiltersOverride = fn; },
  setPageBundleBuilderForTest: (fn) => { _pageBundleBuilderOverride = fn; },
  setCssBuilderForTest: (fn) => { _cssBuilderOverride = fn; },
  parseSimpleNetworkRule,
  DNR_USER_FILTER_PRIORITY,
  DNR_ALLOWLIST_PRIORITY,
  DNR_PRIVACY_PRIORITY,
  MAX_USER_FILTERS_DNR_RULES,
  DNR_USER_RULES_START,
  DNR_ALLOWLIST_START,
  // Allowlist
  rebuildAllowlistState,
  applyAllowlistPriorityBand,
  allowSite,
  disallowSite,
  addAllowlistDomains,
  refreshMemoryCache,
  setStorage,
  storedOrDefault,
  storedCopies,
  isAllowlistCacheTrusted: () => allowlistCacheTrusted,
  isHostnameAllowedCached,
  allowlistCoversHostname,
  ruleLookupHostname,
  partitionAllowlistInput,
  // Scriptlet boot-key hardening (§4.24)
  seedBootKey,
  verifyScriptletRegistry,
  // Scriptlet trust gate (§5.25) + dispatch diagnostics (§5.22)
  injectScriptlets,
  getScriptletRulesForPage,
  filterTrustedScriptlets,
  mayRunScriptlet,
  whenScriptletRegistrationSettled: () => getScriptletRegistration().settled(),
  executeScriptlets,
  docStartHandsOver,
  getDocStartRecord: () => (docStartRecordKnown ? cachedDocStartRecord : undefined),
  rebuildScriptletTables,
  TRUSTED_ONLY_SCRIPTLETS,
  TRUSTED_FILTER_LIST_IDS,
  SCRIPTLET_REGISTRY_KEY,
  scriptletDiagnosticsSnapshot,
  // Bloom health (§3.2, second door)
  isBloomEmpty,
  loadBloomFilter,
  // Stats
  restorePersistedStats,
  resetTabStats,
  persistTabStats,
  tabStats,
  getTotals: () => ({ totalBlockedToday, totalBlockedDate }),
  // Exposed so tests seed the date stamp the worker actually compares against.
  // A test that built its own stamp from `toISOString()` seeded a UTC date
  // while the worker reads a LOCAL one, so the restore treated the seed as
  // yesterday's and zeroed it — passing in UTC, failing everywhere else.
  getCurrentDayStamp,
  clearInMemoryStatsForTest: () => { tabStats.clear(); totalBlockedToday = 0; },
  cancelPendingStatsPersistForTest: () => {
    if (_persistTimeout) { clearTimeout(_persistTimeout); _persistTimeout = null; }
    if (_mirrorTimer) { clearTimeout(_mirrorTimer); _mirrorTimer = null; }
    for (const timer of badgeTimers.values()) clearTimeout(timer);
    badgeTimers.clear();
    badgeDue.clear();
  },
  // Readings a start takes once
  startReadingsForTest: () => ({
    wanted: startReadingsWanted, bloom: Boolean(bloomReadAtStart && 'data' in bloomReadAtStart),
    dynamicRules: Boolean(dynamicRulesReadAtStart), writesOut: dynamicRuleWritesOut,
  }),
  // `quietStats`
  loggerStateForTest: () => ({
    known: loggerPagesKnown, pages: [...loggerPages], undecided: loggerUndecided,
    questionOut: loggerQuestionOut, held: loggerHeld.length, rowsBuilt: loggerRowsBuilt,
  }),
  recordFlagsForTest: () => ({
    seen: recordFlagsSeen && { ...recordFlagsSeen }, settled: { ...recordFlagSettled }, void: { ...recordVoid },
    noted: recordFlagsNoted,
  }),
  badgeBelievedShownForTest: (tabId) => badgeTextShown.get(tabId),
  // Cosmetic index / navigation
  getCosmeticBundleForPage,
  whenPageBundleWritesSettled,
  hasCachedDomainRules: (hostname) => domainRulesCache.has(hostname),
  buildPageBundle,
  isSafeCssSelector,
  queueActiveIndexRebuild,
  ingestLegacyRules,
  isActiveIndexRebuildInFlight,
  currentRebuildGeneration,
  isRuleIndexInterrupted,
  RULE_INDEX_STATE_KEY,
  RULE_DATA_SCHEMA_VERSION,
  checkFilterListUpdates,
  getActiveRuleDataVersion: () => activeRuleDataVersion,
  digestPackagedSources,
  performEarlyInjection,
  earlyCssRecordCount: () => earlyCssDocuments.size,
  earlySheetJoinCount: () => earlySheetJoins,
  earlySheetTextsKept: () => earlySheetTexts.length,
  earlyCssPendingCount: () => earlyCssPending.size,
  filterHolds: (key) => Boolean(bloom) && bloom.has(key) === true,
  MAX_EARLY_CSS_FRAMES,
  handleBeforeNavigate,
  handleCommitted,
  db,
  errorReport,
};
