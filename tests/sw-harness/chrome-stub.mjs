/**
 * In-memory stub of the Chrome MV3 extension APIs that the service worker
 * touches. Constructed via `makeChromeStub()`; each instance is independent
 * so tests can run in parallel without state leaking.
 *
 * Coverage is intentionally narrow — only the surfaces the service worker
 * actually calls. When the SW reaches for a new API, add it here. Records
 * every call into `stub.calls` so tests can assert behavior without poking
 * private state.
 *
 * Design rule: stubs never silently succeed. A method that the SW expects
 * to throw on bad input throws here too. Listener events fire synchronously
 * unless explicitly deferred — tests should not depend on tick ordering.
 *
 * Fault injection (REVIEW-2026-09 §3.1): `storage.<area>._failNextRead(pred?)`
 * arms a ONE-SHOT read fault. The next `get` whose key list satisfies `pred`
 * (default: any read; the list is normalized to an array, so a string key,
 * an array and the `{key: default}` object form all reach `pred` as an
 * array of key names) fails the way Chrome fails a read: the callback runs
 * with `undefined` while `runtime.lastError` is set — cleared again right
 * after the callback returns — and the promise form rejects. Held reads
 * (`_holdReads`) still gate a failing read. Returns `() => fired` so a test
 * can prove the fault was consumed by the read it meant to hit.
 *
 * DNR schema (REVIEW-2026-08 §7.7, extended 2026-09): `validateDnrRuleSchema`
 * also rejects `requestMethods` / `excludedRequestMethods` lists that are
 * empty, non-string, uppercase, or outside Chrome's enum
 * (connect delete get head options patch post put other).
 */

class CallLog {
  constructor() { this.entries = []; }
  push(entry) { this.entries.push({ ...entry, t: this.entries.length }); }
  filter(fn) { return this.entries.filter(fn); }
  clear() { this.entries.length = 0; }
  get length() { return this.entries.length; }
}

function matchesPattern(pattern, url) {
  if (!pattern || !url) return false;
  // Convert MV3 match pattern to RegExp. Supports *://host/* and explicit hosts.
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.+^${}()|[\]\\?]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`).test(url);
}

/**
 * REVIEW-2026-08 §7.1 — the message bus is a serialization boundary.
 *
 * `chrome.runtime.sendMessage` JSON-serializes both the message and the
 * response; passing live object references (what this stub used to do) hides
 * every defect that depends on the shape that actually survives the trip:
 * `undefined` properties vanish, class instances collapse to plain objects,
 * `Error` values become `{}`, and cycles/functions are outright rejected.
 * Round-tripping both directions is what makes §4.11-class findings
 * (unchecked `{error: …}` response shapes) reachable from the harness.
 */
function serializeForBus(value, direction) {
  if (value === undefined) return undefined;
  let json;
  try {
    json = JSON.stringify(value);
  } catch (err) {
    throw new Error(`${direction} is not serializable: ${err.message}`);
  }
  // `JSON.stringify` returns undefined for functions/symbols/undefined.
  if (json === undefined) return undefined;
  return JSON.parse(json);
}

function makeListenerEvent(registry) {
  const listeners = new Set();
  const event = {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    hasListener: (fn) => listeners.has(fn),
    _fire: (...args) => {
      for (const fn of listeners) fn(...args);
    },
    _fireAsync: async (...args) => {
      const results = [];
      for (const fn of listeners) results.push(await fn(...args));
      return results;
    },
    _listeners: listeners,
  };
  // §7.9(d) — every event registers itself so `_clearListeners` reaches a
  // newly added one without anybody remembering to list it.
  registry?.push(event);
  return event;
}

/**
 * REVIEW-2026-08 §7.7 — DNR schema constraints Chrome enforces at rule
 * indexing time and this stub used to accept silently.
 *
 * The two that have already shipped as live defects:
 *   - `allowAllRequests` is rejected unless `resourceTypes` is present and
 *     limited to main_frame/sub_frame (§4.1). A rule that violates it is
 *     dropped by Chrome while the extension believes the site is allowlisted.
 *   - domain lists must be non-empty, ASCII and lowercase (§5.29). One
 *     upstream `$domain=Example.COM|` sheds the whole rule.
 *
 * Thrown as a batch-level rejection because that is what Chrome does:
 * `updateDynamicRules` is all-or-nothing.
 */
const DNR_ALLOW_ALL_RESOURCE_TYPES = new Set(['main_frame', 'sub_frame']);
const DNR_DOMAIN_LIST_KEYS = [
  'initiatorDomains',
  'excludedInitiatorDomains',
  'requestDomains',
  'excludedRequestDomains',
];
// chrome.declarativeNetRequest.RequestMethod — lowercase only; Chrome rejects
// the whole batch for an unknown or uppercase value.
const DNR_REQUEST_METHODS = new Set([
  'connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put', 'other',
]);
const DNR_REQUEST_METHOD_KEYS = ['requestMethods', 'excludedRequestMethods'];

function validateDnrRuleSchema(rule) {
  const id = rule?.id;
  const action = rule?.action || {};
  const condition = rule?.condition || {};

  if (!Number.isInteger(id) || id < 1) {
    throw new Error(`Rule id must be a positive integer (got ${JSON.stringify(id)})`);
  }
  if ('priority' in rule && (!Number.isInteger(rule.priority) || rule.priority < 1)) {
    throw new Error(`Rule with id ${id} has an invalid priority ${JSON.stringify(rule.priority)}`);
  }

  if (action.type === 'allowAllRequests') {
    const types = condition.resourceTypes;
    if (!Array.isArray(types) || types.length === 0) {
      throw new Error(
        `Rule with id ${id}: allowAllRequests rules must specify resourceTypes ` +
        `(only main_frame and sub_frame are allowed)`
      );
    }
    for (const type of types) {
      if (!DNR_ALLOW_ALL_RESOURCE_TYPES.has(type)) {
        throw new Error(
          `Rule with id ${id}: allowAllRequests supports only main_frame/sub_frame resourceTypes (got "${type}")`
        );
      }
    }
  }

  for (const key of DNR_DOMAIN_LIST_KEYS) {
    const list = condition[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error(`Rule with id ${id}: ${key} must be a non-empty array`);
    }
    for (const entry of list) {
      if (typeof entry !== 'string' || entry === '') {
        throw new Error(`Rule with id ${id}: ${key} contains an empty or non-string entry`);
      }
      if (!/^[\x00-\x7F]*$/.test(entry)) {
        throw new Error(
          `Rule with id ${id}: ${key} entry "${entry}" is not ASCII (punycode is required)`
        );
      }
      if (entry !== entry.toLowerCase()) {
        throw new Error(`Rule with id ${id}: ${key} entry "${entry}" must be lowercase`);
      }
    }
  }

  for (const key of DNR_REQUEST_METHOD_KEYS) {
    const list = condition[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error(`Rule with id ${id}: ${key} must be a non-empty array`);
    }
    for (const entry of list) {
      if (typeof entry !== 'string' || !DNR_REQUEST_METHODS.has(entry)) {
        throw new Error(
          `Rule with id ${id}: ${key} contains an invalid value ${JSON.stringify(entry)} ` +
          `(expected one of ${[...DNR_REQUEST_METHODS].join(', ')}, lowercase)`
        );
      }
    }
  }
}

export function makeChromeStub({ extensionId = 'nullify-test-id', userScripts: userScriptsMode = 'available' } = {}) {
  const calls = new CallLog();
  const listenerEvents = [];

  // ---- chrome.storage ----
  // Mirrors Chrome's dual API: promise-based when no callback is passed,
  // callback-based (invoked async) when one is — src/shared/storage.js uses
  // the callback form, the service worker's storage.session usage the
  // promise form.
  // `area` ('local', 'session', 'sync') goes into every call this area logs,
  // beside the `api` name the three share, so a test can tell a write of the
  // session copy of the statistics from a write to disk.
  const storageArea = (area, initial = {}) => {
    let data = { ...initial };
    // §7.2 — a held read models the window every woken service worker starts
    // in: listeners are already firing while the restore/refresh reads are
    // still outstanding. Without it, in-harness reads resolve within a
    // microtask and no test can observe pre-restore state.
    let readGate = null;
    const settle = (result, cb, gate) => {
      if (typeof cb === 'function') {
        if (gate) void gate.then(() => cb(result));
        else queueMicrotask(() => cb(result));
        return undefined;
      }
      return gate ? gate.then(() => result) : Promise.resolve(result);
    };
    // Writes are never gated — Chrome does not order them behind reads.
    const withCallback = (result, cb) => settle(result, cb, null);
    const withReadCallback = (result, cb) => settle(result, cb, readGate);

    // §3.1 (REVIEW-2026-09) — one-shot read fault, armed by `_failNextRead`
    // and consumed by the first `get` whose key list satisfies the predicate.
    // `runtime` is declared later in makeChromeStub but storageArea() is only
    // invoked after it exists, so the fault can set `runtime.lastError`
    // directly — exactly the shape src/shared/storage.js reads.
    const READ_FAULT_MESSAGE = 'An unexpected error occurred';
    let pendingReadFault = null;
    // One read held on its own, armed by `_holdNextRead`.
    let pendingHeldRead = null;
    // One-shot write fault, armed by `_failNextWrite`.
    let pendingWriteFault = null;
    const normalizeKeys = (keys) => {
      if (keys == null) return [];
      if (typeof keys === 'string') return [keys];
      if (Array.isArray(keys)) return keys;
      return Object.keys(keys);
    };
    const failRead = (cb, gate) => {
      if (typeof cb === 'function') {
        const fire = () => {
          runtime.lastError = { message: READ_FAULT_MESSAGE };
          try {
            cb(undefined);
          } finally {
            runtime.lastError = null;
          }
        };
        if (gate) void gate.then(fire);
        else queueMicrotask(fire);
        return undefined;
      }
      const reject = () => { throw new Error(READ_FAULT_MESSAGE); };
      return gate ? gate.then(reject) : Promise.reject(new Error(READ_FAULT_MESSAGE));
    };
    return {
      /**
       * Make the next matching `get` fail with `runtime.lastError` set (see
       * the file header). One-shot. Returns `() => fired`.
       */
      _failNextRead(predicate = () => true) {
        const fault = { predicate, fired: false };
        pendingReadFault = fault;
        return () => fault.fired;
      },
      /**
       * Hold every subsequent `get` until the returned function is called.
       * Writes are unaffected — Chrome does not order them behind reads.
       */
      _holdReads() {
        let release;
        readGate = new Promise((resolve) => { release = resolve; });
        return () => {
          const gate = readGate;
          readGate = null;
          release();
          return gate;
        };
      },
      /**
       * Hold the answer of the next `get` whose key list satisfies the
       * predicate, and of no other, until the returned function is called.
       * The answer is what storage held when the read was made: a write that
       * lands meanwhile is not in it, which is how two overlapping reads of
       * one key come to disagree. One-shot.
       */
      _holdNextRead(predicate = () => true) {
        let open;
        const gate = new Promise((resolve) => { open = resolve; });
        pendingHeldRead = { predicate, gate };
        return () => { open(); return gate; };
      },
      get: (keys, cb) => {
        if (pendingReadFault && pendingReadFault.predicate(normalizeKeys(keys))) {
          const fault = pendingReadFault;
          pendingReadFault = null;
          fault.fired = true;
          calls.push({ api: 'storage.get', area, keys, failed: true });
          return failRead(cb, readGate);
        }
        calls.push({ api: 'storage.get', area, keys });
        let out;
        if (keys == null) out = { ...data };
        else if (typeof keys === 'string') out = { [keys]: data[keys] };
        else if (Array.isArray(keys)) {
          out = {};
          for (const k of keys) out[k] = data[k];
        } else {
          // object form: keys = { foo: defaultValue }
          out = {};
          for (const [k, def] of Object.entries(keys)) {
            out[k] = k in data ? data[k] : def;
          }
        }
        if (pendingHeldRead && pendingHeldRead.predicate(normalizeKeys(keys))) {
          const { gate } = pendingHeldRead;
          pendingHeldRead = null;
          return settle(structuredClone(out), cb, gate);
        }
        return withReadCallback(out, cb);
      },
      /**
       * Make the next `set` whose keys satisfy the predicate fail the way a
       * read does, with `runtime.lastError` set, and store nothing. One-shot.
       * Returns `() => fired`.
       */
      _failNextWrite(predicate = () => true) {
        const fault = { predicate, fired: false };
        pendingWriteFault = fault;
        return () => fault.fired;
      },
      set: (entries, cb) => {
        if (pendingWriteFault && pendingWriteFault.predicate(Object.keys(entries))) {
          const fault = pendingWriteFault;
          pendingWriteFault = null;
          fault.fired = true;
          calls.push({ api: 'storage.set', area, entries, failed: true });
          return failRead(cb, null);
        }
        calls.push({ api: 'storage.set', area, entries });
        // Clone like real chrome.storage does — storing live references lets
        // later in-memory mutations silently rewrite "persisted" state.
        Object.assign(data, structuredClone(entries));
        return withCallback(undefined, cb);
      },
      remove: (keys, cb) => {
        calls.push({ api: 'storage.remove', area, keys });
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete data[k];
        return withCallback(undefined, cb);
      },
      clear: (cb) => {
        calls.push({ api: 'storage.clear', area });
        data = {};
        return withCallback(undefined, cb);
      },
      _data: () => data,
    };
  };

  // ---- chrome.declarativeNetRequest ----
  const dnr = {
    _staticEnabled: new Set(),
    _dynamic: new Map(), // id -> rule
    _rulesetCounts: new Map(),
    async getDynamicRules() {
      calls.push({ api: 'dnr.getDynamicRules' });
      return [...dnr._dynamic.values()];
    },
    async updateDynamicRules({ removeRuleIds = [], addRules = [] } = {}) {
      calls.push({ api: 'dnr.updateDynamicRules', removeRuleIds, addRuleCount: addRules.length });
      // Chrome-parity validation (REVIEW-2026-07 §4.15): updateDynamicRules is
      // all-or-nothing and rejects the ENTIRE batch when any rule has a
      // non-ASCII urlFilter or an RE2-incompatible regexFilter. Validate
      // BEFORE mutating so a rejected batch leaves state untouched, like
      // Chrome does.
      for (const rule of addRules) {
        const condition = rule.condition || {};
        if (typeof condition.urlFilter === 'string' && !/^[\x00-\x7F]*$/.test(condition.urlFilter)) {
          throw new Error(`Rule with id ${rule.id} has an invalid non-ascii urlFilter`);
        }
        if (typeof condition.regexFilter === 'string' && /\(\?<?[=!]/.test(condition.regexFilter)) {
          throw new Error(`Rule with id ${rule.id} has an unsupported regexFilter (RE2)`);
        }
        validateDnrRuleSchema(rule);
      }
      // Removals apply before additions (Chrome semantics), so re-adding an
      // id listed in removeRuleIds within the same call is legal.
      const removed = new Set(removeRuleIds);
      const seen = new Set();
      for (const rule of addRules) {
        if (seen.has(rule.id) || (dnr._dynamic.has(rule.id) && !removed.has(rule.id))) {
          throw new Error(`Duplicate rule id ${rule.id}`);
        }
        seen.add(rule.id);
      }
      for (const id of removeRuleIds) dnr._dynamic.delete(id);
      for (const rule of addRules) dnr._dynamic.set(rule.id, rule);
    },
    // Mirrors chrome.declarativeNetRequest.isRegexSupported: RE2 has no
    // lookaround. Tests can `delete` this to simulate API drift.
    async isRegexSupported({ regex }) {
      calls.push({ api: 'dnr.isRegexSupported', regex });
      return { isSupported: !/\(\?<?[=!]/.test(regex) };
    },
    async getEnabledRulesets() {
      calls.push({ api: 'dnr.getEnabledRulesets' });
      return [...dnr._staticEnabled];
    },
    async updateEnabledRulesets({ enableRulesetIds = [], disableRulesetIds = [] } = {}) {
      calls.push({ api: 'dnr.updateEnabledRulesets', enableRulesetIds, disableRulesetIds });
      for (const id of disableRulesetIds) dnr._staticEnabled.delete(id);
      for (const id of enableRulesetIds) dnr._staticEnabled.add(id);
    },
    async getAvailableStaticRuleCount() {
      return 30000;
    },
    onRuleMatchedDebug: makeListenerEvent(listenerEvents),
  };

  // ---- chrome.scripting ----
  const scripting = {
    _registered: new Map(), // id -> script
    _execLog: [],
    async getRegisteredContentScripts({ ids = null } = {}) {
      const all = [...scripting._registered.values()];
      const out = ids ? all.filter((s) => ids.includes(s.id)) : all;
      calls.push({ api: 'scripting.getRegisteredContentScripts', ids });
      return out;
    },
    async registerContentScripts(scripts) {
      calls.push({ api: 'scripting.registerContentScripts', ids: scripts.map((s) => s.id) });
      for (const script of scripts) {
        if (scripting._registered.has(script.id)) {
          throw new Error(`Duplicate registration id ${script.id}`);
        }
        scripting._registered.set(script.id, { ...script });
      }
    },
    async updateContentScripts(scripts) {
      calls.push({ api: 'scripting.updateContentScripts', ids: scripts.map((s) => s.id) });
      for (const script of scripts) {
        const existing = scripting._registered.get(script.id);
        if (!existing) throw new Error(`No registration for id ${script.id}`);
        scripting._registered.set(script.id, { ...existing, ...script });
      }
    },
    async unregisterContentScripts({ ids = [] } = {}) {
      calls.push({ api: 'scripting.unregisterContentScripts', ids });
      for (const id of ids) scripting._registered.delete(id);
    },
    // Opt-in MAIN-world evaluation. OFF by default: most tests rely on
    // `executeScript` being inert, and the boot-key/registry helpers are
    // exercised directly through the test hooks instead.
    //
    // Set `stub.scripting._evaluateInjectedFuncs = true` when the *return
    // value* of an injected func is the thing under test — §5.22's
    // unknown-scriptlet readback is carried by nothing else. The func then runs
    // in this process against `globalThis`, so the test must provide whatever
    // MAIN-world globals it touches (`globalThis.window`, the registry key).
    _evaluateInjectedFuncs: false,
    async executeScript(injection) {
      calls.push({ api: 'scripting.executeScript', target: injection.target, world: injection.world, files: injection.files, hasFunc: typeof injection.func === 'function' });
      scripting._execLog.push(injection);
      if (scripting._evaluateInjectedFuncs && typeof injection.func === 'function') {
        return [{ result: await injection.func(...(injection.args || [])), frameId: 0 }];
      }
      return [{ result: undefined, frameId: 0 }];
    },
    async insertCSS(injection) {
      // `css` is recorded so a test can assert on what a page was actually
      // given, not merely that something was inserted.
      calls.push({
        api: 'scripting.insertCSS',
        target: injection.target,
        css: injection.css,
        origin: injection.origin,
      });
    },
    async removeCSS(injection) {
      calls.push({ api: 'scripting.removeCSS', target: injection.target });
    },
  };

  // ---- chrome.userScripts ----
  // Three states a worker can meet. 'available': the user has allowed user
  // scripts. 'absent': the namespace is undefined (Chrome 138+ with the
  // per-extension toggle off) — the stub is built without it, and a test puts
  // `stub._userScripts` back to model the toggle being switched on.
  // 'refusing': the namespace exists and every call rejects; flip `_refusing`
  // to move between the two. 'throwing': reading `chrome.userScripts` itself
  // throws, which is what Chrome before 138 does without Developer mode; flip
  // `_throwing`.
  const userScripts = {
    _registered: new Map(), // id -> script
    _refusing: userScriptsMode === 'refusing',
    _throwing: userScriptsMode === 'throwing',
    _enter(api, detail) {
      calls.push({ api: `userScripts.${api}`, ...detail });
      if (userScripts._refusing) {
        throw new Error("The 'userScripts' API is only available for users in developer mode.");
      }
    },
    async getScripts({ ids = null } = {}) {
      const all = [...userScripts._registered.values()];
      const out = (ids ? all.filter((s) => ids.includes(s.id)) : all).map((s) => structuredClone(s));
      // How much code this read carried across the API boundary.
      const codeBytes = out.reduce((n, s) => n + (s.js || []).reduce((m, src) => m + (src.code?.length || 0), 0), 0);
      userScripts._enter('getScripts', { ids, returned: out.length, codeBytes });
      return out;
    },
    async register(scripts) {
      userScripts._enter('register', { ids: scripts.map((s) => s.id) });
      for (const script of scripts) {
        if (userScripts._registered.has(script.id)) throw new Error(`Duplicate script ID '${script.id}'`);
        if (!Array.isArray(script.matches) || script.matches.length === 0) throw new Error('matches must be specified');
        if (!Array.isArray(script.js) || script.js.length === 0) throw new Error('js must be a non-empty array');
        for (const source of script.js) {
          if ((typeof source.code === 'string') === (typeof source.file === 'string')) {
            throw new Error('Exactly one of file or code must be specified');
          }
        }
      }
      for (const script of scripts) userScripts._registered.set(script.id, structuredClone(script));
    },
    async update(scripts) {
      userScripts._enter('update', { ids: scripts.map((s) => s.id) });
      for (const script of scripts) {
        if (!userScripts._registered.has(script.id)) throw new Error(`Nonexistent script ID '${script.id}'`);
      }
      for (const script of scripts) {
        userScripts._registered.set(script.id, { ...userScripts._registered.get(script.id), ...structuredClone(script) });
      }
    },
    async unregister({ ids = null } = {}) {
      userScripts._enter('unregister', { ids });
      if (ids === null) {
        userScripts._registered.clear();
        return;
      }
      for (const id of ids) {
        if (!userScripts._registered.has(id)) throw new Error(`Nonexistent script ID '${id}'`);
      }
      for (const id of ids) userScripts._registered.delete(id);
    },
  };

  // ---- chrome.tabs ----
  const tabs = {
    _tabs: new Map(), // id -> tab
    async query(filter) {
      calls.push({ api: 'tabs.query', filter });
      const list = [...tabs._tabs.values()];
      if (!filter) return list;
      return list.filter((t) => {
        if (filter.url) {
          const patterns = Array.isArray(filter.url) ? filter.url : [filter.url];
          return patterns.some((p) => matchesPattern(p, t.url));
        }
        return true;
      });
    },
    async get(id) {
      calls.push({ api: 'tabs.get', id });
      return tabs._tabs.get(id) || null;
    },
    // §4.24 — records the `options` argument, because the whole defect is an
    // omitted `{frameId: 0}`: without it Chrome broadcasts to every frame the
    // content script runs in, and the picker overlay is built once per iframe.
    async sendMessage(tabId, message, options = undefined) {
      calls.push({ api: 'tabs.sendMessage', tabId, message, options });
      return undefined;
    },
    onUpdated: makeListenerEvent(listenerEvents),
    onRemoved: makeListenerEvent(listenerEvents),
    onActivated: makeListenerEvent(listenerEvents),
    _addTab: (tab) => {
      const t = { id: tab.id ?? tabs._tabs.size + 1, url: tab.url, ...tab };
      tabs._tabs.set(t.id, t);
      return t;
    },
    _removeTab: (id) => tabs._tabs.delete(id),
  };

  // ---- chrome.webNavigation ----
  const webNavigation = {
    _frames: new Map(), // tabId -> frames[]
    async getAllFrames({ tabId }) {
      calls.push({ api: 'webNavigation.getAllFrames', tabId });
      return webNavigation._frames.get(tabId) || null;
    },
    onBeforeNavigate: makeListenerEvent(listenerEvents),
    onCommitted: makeListenerEvent(listenerEvents),
    onCompleted: makeListenerEvent(listenerEvents),
    _setFrames: (tabId, frames) => webNavigation._frames.set(tabId, frames),
  };

  // ---- chrome.runtime ----
  const messageListeners = makeListenerEvent(listenerEvents);
  const runtime = {
    id: extensionId,
    lastError: null,
    getManifest: () => ({
      manifest_version: 3,
      name: 'Nullify',
      version: '0.0.0-test',
      declarative_net_request: { rule_resources: [] },
    }),
    getURL: (path) => `chrome-extension://${extensionId}/${path.replace(/^\//, '')}`,
    onInstalled: makeListenerEvent(listenerEvents),
    onStartup: makeListenerEvent(listenerEvents),
    onSuspend: makeListenerEvent(listenerEvents),
    onMessage: messageListeners,
    // `senderOverrides` is a test-only extension: merged into the default
    // sender so tests can simulate content-script senders (sender.tab etc.).
    sendMessage: async (message, senderOverrides = null) => {
      const sender = {
        id: extensionId,
        url: `chrome-extension://${extensionId}/test`,
        ...(senderOverrides || {}),
      };
      calls.push({ api: 'runtime.sendMessage', message, sender });
      // §7.1 — serialize on dispatch: the handler must never see the caller's
      // live object.
      const delivered = serializeForBus(message, 'message');
      return new Promise((resolve) => {
        let responded = false;
        const sendResponse = (response) => {
          if (responded) return;
          responded = true;
          // …and again on the way back, so a handler returning a class
          // instance, an Error, or an `undefined`-valued field is observed by
          // the caller exactly as Chrome would deliver it.
          resolve(serializeForBus(response, 'response'));
        };
        let anyAsync = false;
        for (const fn of messageListeners._listeners) {
          const result = fn(delivered, sender, sendResponse);
          if (result === true) anyAsync = true;
        }
        if (!anyAsync) {
          // No async listener — resolve undefined synchronously next tick
          queueMicrotask(() => sendResponse(undefined));
        }
      });
    },
  };

  // ---- chrome.alarms ----
  const alarms = {
    _alarms: new Map(),
    async create(name, opts) {
      calls.push({ api: 'alarms.create', name, opts });
      alarms._alarms.set(name, { name, ...opts });
    },
    async get(name) { return alarms._alarms.get(name) || null; },
    async clear(name) { return alarms._alarms.delete(name); },
    onAlarm: makeListenerEvent(listenerEvents),
  };

  // ---- chrome.contextMenus ----
  const contextMenus = {
    _items: new Map(),
    create(props, cb) {
      calls.push({ api: 'contextMenus.create', id: props.id });
      if (contextMenus._items.has(props.id)) {
        runtime.lastError = { message: `Cannot create item with duplicate id ${props.id}` };
      } else {
        contextMenus._items.set(props.id, props);
        runtime.lastError = null;
      }
      if (cb) cb();
      runtime.lastError = null;
      return props.id;
    },
    remove(id, cb) {
      calls.push({ api: 'contextMenus.remove', id });
      contextMenus._items.delete(id);
      if (cb) cb();
    },
    removeAll(cb) {
      calls.push({ api: 'contextMenus.removeAll' });
      contextMenus._items.clear();
      runtime.lastError = null;
      if (cb) cb();
    },
    onClicked: makeListenerEvent(listenerEvents),
  };

  // ---- chrome.action ----
  // A call without `tabId` sets the extension's default, which every tab
  // shows unless it has a value of its own; in `_badges` it sits under the
  // key `undefined`.
  const action = {
    _badges: new Map(), // tabId -> { text, color }
    async setBadgeText({ text, tabId }) {
      calls.push({ api: 'action.setBadgeText', text, tabId });
      const entry = action._badges.get(tabId) || {};
      entry.text = text;
      action._badges.set(tabId, entry);
    },
    async setBadgeBackgroundColor({ color, tabId }) {
      calls.push({ api: 'action.setBadgeBackgroundColor', color, tabId });
      const entry = action._badges.get(tabId) || {};
      entry.color = color;
      action._badges.set(tabId, entry);
    },
    /** What the toolbar shows on a tab: its own values, else the defaults. */
    _shown(tabId) {
      const own = action._badges.get(tabId) || {};
      const defaults = action._badges.get(undefined) || {};
      return { text: own.text ?? defaults.text ?? '', color: own.color ?? defaults.color ?? null };
    },
    /**
     * A tab committed a new document. Chrome then drops every value an
     * extension set for that tab (text, colour, title, icon); the defaults
     * stay. The worker is not told: it learns of the commit from
     * webNavigation, like anyone.
     */
    _tabNavigated(tabId) {
      action._badges.delete(tabId);
    },
  };

  // ---- chrome.privacy (subset used by service worker) ----
  const privacy = {
    network: {
      webRTCIPHandlingPolicy: {
        async set(opts) { calls.push({ api: 'privacy.webRTC.set', opts }); },
        async clear(opts) { calls.push({ api: 'privacy.webRTC.clear', opts }); },
      },
    },
    websites: {
      hyperlinkAuditingEnabled: {
        async set(opts) { calls.push({ api: 'privacy.hyperlinkAuditing.set', opts }); },
        async clear(opts) { calls.push({ api: 'privacy.hyperlinkAuditing.clear', opts }); },
      },
      thirdPartyCookiesAllowed: {
        set(opts, cb) { calls.push({ api: 'privacy.thirdPartyCookies.set', opts }); cb?.(); },
        clear(opts, cb) { calls.push({ api: 'privacy.thirdPartyCookies.clear', opts }); cb?.(); },
      },
    },
  };

  const stub = {
    runtime,
    storage: {
      local: storageArea('local'),
      session: storageArea('session'),
      sync: storageArea('sync'),
    },
    declarativeNetRequest: dnr,
    scripting,
    _userScripts: userScripts,
    tabs,
    webNavigation,
    alarms,
    contextMenus,
    action,
    privacy,
    // Test-only handles:
    calls,
    /**
     * §7.9(d) — drop every listener this stub is holding and return how many
     * went. Chrome tears a worker down before the next one registers; this
     * stub keeps listeners forever, so a two-life test that skips this has
     * the dead life's handlers running alongside the live one's and doubling
     * every call they make. `sw-loader.mjs`'s `teardown()` calls this.
     */
    _clearListeners() {
      let removed = 0;
      for (const event of listenerEvents) {
        removed += event._listeners.size;
        event._listeners.clear();
      }
      return removed;
    },
    _matchesPattern: matchesPattern,
  };

  if (userScriptsMode !== 'absent') {
    Object.defineProperty(stub, 'userScripts', {
      configurable: true,
      enumerable: true,
      get() {
        if (userScripts._throwing) {
          throw new Error("The 'userScripts' API is only available for users in developer mode.");
        }
        return userScripts;
      },
      // A test that assigns the namespace gets a plain property again.
      set(value) {
        Object.defineProperty(stub, 'userScripts', { configurable: true, enumerable: true, writable: true, value });
      },
    });
  }
  return stub;
}
