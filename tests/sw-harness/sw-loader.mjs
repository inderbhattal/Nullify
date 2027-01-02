/**
 * Loads a fresh service-worker.js instance against an in-memory chrome stub.
 *
 * The service worker registers its listeners and starts initialization at
 * module evaluation, so each test needs its own module instance: we import
 * with a unique query string (Node's ESM cache is keyed on the full URL) and
 * swap `globalThis.chrome` / `globalThis.indexedDB` first.
 *
 * `globalThis.fetch` is replaced with a failing stub: WASM init and remote
 * filter-list fetches then fail fast, which drives the SW down the same JS
 * fallback paths a packed build takes when WASM/network are unavailable —
 * and keeps tests offline.
 *
 * NOTE: before loading a second instance on the same stub, retire the first
 * with the returned `teardown()` (§7.9(d)). Chrome tears a worker down before
 * the next one registers, but this stub keeps every listener and a stale
 * stats-persist timer would write into the new life's storage.
 *
 * Options (REVIEW-2026-08 §7.2/§7.3 — the capabilities the three P0s needed):
 *   - `cold: true` holds `globalThis.fetch` open, so stage 0 of
 *     `startInitialization` never completes and `whenCriticalReady()` stays
 *     pending. That is the only way to deliver a message to a worker whose
 *     memory caches are still empty — the state every SW wake starts in, and
 *     the state every pre-existing harness test skipped past. Call the
 *     returned `releaseCold()` to let startup proceed.
 *   - `idb` reuses a previous instance's IndexedDB stub, i.e. reboots a new
 *     worker on the same "disk". Combined with abandoning an instance
 *     mid-rebuild (leave a `db.*` call unsettled), that models MV3
 *     termination in the middle of a destructive index rebuild.
 *   - `packagedSources` serves a `rules/filter-sources.json` payload so the
 *     cosmetic/scriptlet index can actually be built in-harness; without it
 *     every list fetch fails and the index is empty, which makes "the index
 *     went silently dead" unobservable. `packagedSourcesText` serves the same
 *     file as text that is parsed when the worker asks for it, which is what
 *     Chrome does: an object handed over ready-made hides what the parse costs.
 *   - `packagedSourcesVersion` serves `rules/filter-sources.version.json`,
 *     the record the rules build writes beside the sources. Left out, the file
 *     does not exist, as in a package built before it did, and the worker
 *     hashes the sources themselves. `'auto'` serves a digest of the sources
 *     being served; an object is served as given; a function is called per
 *     request and may throw (a file that is not JSON).
 *   - `legacyRules` (`{ cosmetic, scriptlets }`) serves rules/cosmetic-rules.json
 *     and rules/scriptlet-rules.json, which the worker indexes when a package
 *     has no filter sources. Read per request, so a test can change them.
 *   - The returned `fetches` lists every URL the worker asked for, in order.
 *   - `wasm` answers the worker's request for `nullify_core_bg.wasm`
 *     (REVIEW-2026-12 W1/T1). `'real'` serves the built artifact, so the
 *     worker takes its primary, WASM-up path; a `Uint8Array` serves those
 *     bytes (a binary that does not match the glue reproduces the
 *     rebuilt-without-reload failure); a function is called per request and
 *     may throw. NOTE: the wasm-bindgen glue is one module instance per Node
 *     process, so once a worker in a test file has initialized the real core,
 *     every later worker in that file has it too — order tests accordingly.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { makeChromeStub } from './chrome-stub.mjs';
import { makeIndexedDBStub } from './idb-stub.mjs';

const REAL_WASM_URL = new URL('../../src/shared/wasm/nullify_core_bg.wasm', import.meta.url);

let instanceCounter = 0;

const NETWORK_DISABLED = 'network disabled in sw-harness';

// The harness cuts the network on purpose, and the worker then correctly
// reports every resulting failure — including a CRITICAL for WASM init. Left
// alone that is ~11 alarming lines per loaded worker, which buries genuine
// output and teaches the reader to skim past the word CRITICAL.
//
// Suppress only the messages the harness itself caused, matched on its own
// sentinel string; anything else reaches the console untouched. Set
// NULLIFY_TEST_VERBOSE=1 to see them.
if (!process.env.NULLIFY_TEST_VERBOSE) {
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      const selfInflicted = args.some((arg) => {
        if (typeof arg === 'string') return arg.includes(NETWORK_DISABLED);
        return arg instanceof Error && arg.message.includes(NETWORK_DISABLED);
      });
      if (!selfInflicted) original(...args);
    };
  }
}

export async function loadServiceWorker({
  stub = null,
  idb = null,
  seed = {},
  awaitReady = false,
  cold = false,
  packagedSources = null,
  packagedSourcesText = null,
  packagedSourcesVersion = null,
  legacyRules = null,
  wasm = null,
} = {}) {
  const chromeStub = stub ?? makeChromeStub();

  // Default SETTINGS so initializeDefaults() is a no-op and does not wipe
  // seeded state (it overwrites ALLOWLIST etc. when SETTINGS is absent).
  await chromeStub.storage.local.set({
    settings: { enabled: true, showBadge: true },
    ...seed,
  });

  const idbStub = idb ?? makeIndexedDBStub();
  globalThis.chrome = chromeStub;
  globalThis.indexedDB = idbStub;

  let releaseCold = () => {};
  const coldGate = cold
    ? new Promise((resolve) => { releaseCold = resolve; })
    : null;

  const fetches = [];
  const versionRecord = packagedSourcesVersion === 'auto'
    ? sourcesVersionRecord(packagedSourcesText ?? (packagedSources ? JSON.stringify(packagedSources) : null))
    : packagedSourcesVersion;

  globalThis.fetch = async (url) => {
    fetches.push(String(url));
    // A cold worker is one whose critical startup has not run. Blocking the
    // very first fetch (the WASM asset) freezes startup at stage 0 with every
    // memory cache still empty.
    if (coldGate) await coldGate;
    if (versionRecord != null && String(url).endsWith('filter-sources.version.json')) {
      return {
        ok: true,
        json: async () => (typeof versionRecord === 'function' ? versionRecord(String(url)) : versionRecord),
      };
    }
    // The sources are served as a file is: parsed on `json()`, and as bytes on
    // `arrayBuffer()`, which is what the worker hashes when it has no record.
    // The bytes of an object handed over ready-made are those of its JSON,
    // the same text an `'auto'` record is the digest of.
    if (packagedSourcesText != null && String(url).endsWith('filter-sources.json')) {
      return { ok: true, json: async () => JSON.parse(packagedSourcesText), arrayBuffer: async () => bytesOf(packagedSourcesText) };
    }
    if (packagedSources && String(url).includes('filter-sources.json')) {
      return { ok: true, json: async () => packagedSources, arrayBuffer: async () => bytesOf(JSON.stringify(packagedSources)) };
    }
    if (legacyRules && String(url).endsWith('rules/cosmetic-rules.json')) {
      return { ok: true, json: async () => structuredClone(legacyRules.cosmetic) };
    }
    if (legacyRules && String(url).endsWith('rules/scriptlet-rules.json')) {
      return { ok: true, json: async () => structuredClone(legacyRules.scriptlets) };
    }
    if (wasm && String(url).endsWith('nullify_core_bg.wasm')) {
      const source = typeof wasm === 'function' ? await wasm(String(url)) : wasm;
      const bytes = source === 'real' ? readFileSync(REAL_WASM_URL) : source;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    }
    throw new Error(NETWORK_DISABLED);
  };

  const sw = await import(`../../src/background/service-worker.js?instance=${++instanceCounter}`);
  const hooks = sw.__testHooks;

  if (awaitReady) {
    if (cold) releaseCold();
    await hooks.whenCriticalReady();
    await hooks.whenBackgroundSetupDone();
  }

  /**
   * §7.9(d) — retire this worker before loading another on the same stub.
   * Cancels the stats-persist debounce this file's NOTE warns about and drops
   * the listeners this life registered, so the dead worker cannot handle
   * events alongside the live one. Returns the number of listeners dropped.
   */
  const teardown = () => {
    hooks?.cancelPendingStatsPersistForTest?.();
    return chromeStub._clearListeners();
  };

  return {
    chrome: chromeStub, idb: idbStub, sw, hooks, teardown, fetches,
    releaseCold: () => releaseCold(),
  };
}

/**
 * The record the rules build writes for a filter-sources.json with this text
 * (scripts/build-rules.mjs, `writeFilterSourcesVersion`), or null for none.
 */
/** The UTF-8 bytes of a text, as the ArrayBuffer a fetch response hands out. */
function bytesOf(text) {
  const bytes = Buffer.from(text, 'utf8');
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

export function sourcesVersionRecord(text) {
  if (typeof text !== 'string') return null;
  return { sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) };
}

/** Await `predicate()` becoming truthy across a bounded number of ticks. */
export async function waitFor(predicate, { ticks = 200 } = {}) {
  for (let i = 0; i < ticks; i++) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return !!predicate();
}

/** Let queued microtasks and timers run `ticks` times. */
export async function drainTicks(ticks = 20) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * True once `promise` has settled. Used to assert that a handler is *still
 * waiting* on the readiness gate rather than having answered from empty
 * caches — the §3.1 failure shape.
 */
export function trackSettled(promise) {
  const state = { settled: false, value: undefined, error: undefined };
  promise.then(
    (value) => { state.settled = true; state.value = value; },
    (error) => { state.settled = true; state.error = error; },
  );
  return state;
}

/**
 * A minimal `rules/filter-sources.json` payload: one domain-specific cosmetic
 * rule and one scriptlet for `example.com`, both observable through
 * `db.getCosmeticRules` / `db.getScriptletRules`.
 */
export function samplePackagedSources() {
  return {
    easylist: {
      cosmetic: {
        generic: ['.generic-ad'],
        domainSpecific: { 'example.com': ['.site-ad'] },
        exceptions: {},
        genericExcludedDomains: [],
      },
      scriptlets: [{ name: 'noeval', domains: ['example.com'], args: [] }],
    },
  };
}
