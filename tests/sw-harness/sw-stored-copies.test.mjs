/**
 * What the worker answers a page from: its own copy of three storage keys.
 *
 * GET_INIT_DATA read `settings` and the user's scriptlet rules from
 * chrome.storage.local for every frame of every page, and the user's cosmetic
 * rules for every first visit: two or three storage round-trips each reply
 * waited for, to fetch values that only this worker ever writes. It now keeps
 * a copy of each (`storedOrDefault` in the service worker), filled by the read
 * every start already makes and replaced by every write.
 *
 * A copy that is not replaced when the value changes is a user's change that
 * does not take effect, so most of this file is about the ways a copy could go
 * stale:
 *   - every message that writes one of the three keys, then a page request;
 *   - a write that fails, a read that fails, a read that is answered after a
 *     later write;
 *   - a new worker life; a fresh profile;
 *   - the page path modifying what it was handed;
 *   - and a writer this file does not know about: the source guards at the
 *     end fail when one appears.
 *
 * What a page gets is observed through the reply: the scriptlets it is handed
 * (`docStartScriptlets` is on in these tests, so they travel in the reply) and
 * its CSS.
 */

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';

import { Linter } from 'eslint';

import { loadServiceWorker } from './sw-loader.mjs';

const SRC = new URL('../../src/', import.meta.url);
const KEYS = { settings: {}, userScriptletRules: [], userCosmeticRules: {} };
const FLAG_ON = { featureFlags: { docStartScriptlets: true } };
const SETTINGS = { enabled: true, showBadge: true, enhancedStealth: false, fingerprintProtection: false, stealthPersona: 'default' };
const SITE = 'https://news.example/';
const USER_FILTERS = [
  'news.example##+js(set-constant, userFlag, true)',
  'news.example##.user-ad',
  '##.user-generic-ad',
].join('\n');

const sender = (url, frameId = 0) => ({ url, frameId, tab: { id: 7, url } });
const send = (worker, type, payload, from) => worker.chrome.runtime.sendMessage({ type, payload }, from);
const page = (worker, url = SITE, frameId = 0) =>
  send(worker, 'GET_INIT_DATA', { hostname: new URL(url).hostname }, sender(url, frameId));
const runs = (reply, name) => String(reply.scriptlets).includes(name);
const storageReads = (worker) => worker.chrome.calls.entries
  .filter((call) => call.api === 'storage.get')
  .map((call) => [].concat(call.keys).join(','));

async function start({ seed = {} } = {}, previous = null) {
  previous?.teardown();
  const worker = await loadServiceWorker({
    awaitReady: true,
    // The user's scriptlet lines are parsed by the WASM core only.
    wasm: 'real',
    ...(previous ? { stub: previous.chrome, idb: previous.idb } : {}),
    // The loader writes default settings on every load; a later life keeps the profile's.
    seed: previous ? { settings: previous.chrome.storage.local._data().settings } : { ...FLAG_ON, settings: SETTINGS, ...seed },
  });
  worker.hooks.cancelPendingStatsPersistForTest();
  return worker;
}

/** The worker's copy of each key against what storage holds, as a reader would get it. */
async function assertCopiesMatchStorage(worker, when) {
  const stored = worker.chrome.storage.local._data();
  for (const [key, fallback] of Object.entries(KEYS)) {
    assert.deepEqual(await worker.hooks.storedOrDefault(key, fallback), stored[key] ?? fallback, `${key}, ${when}`);
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

// ---------------------------------------------------------------------------
// The point of it
// ---------------------------------------------------------------------------

test('a page request reads nothing from chrome.storage, on a first visit or a repeat one', async () => {
  const first = await start();
  await send(first, 'SET_USER_FILTERS', { filters: USER_FILTERS });
  await send(first, 'UPDATE_SETTINGS', { enhancedStealth: true });
  // A new worker life: what it knows, it knows from its own start.
  const worker = await start({}, first);
  worker.chrome.calls.clear();

  const firstVisit = await page(worker);
  const repeat = await page(worker);
  const frame = await page(worker, 'https://frames.example/widget', 3);
  // The page's other message: what a boot could not run is asked for again.
  const undelivered = await send(worker, 'SCRIPTLETS_UNDELIVERED', { hostname: 'news.example', ran: [] }, sender(SITE));
  assert.deepEqual(undelivered, { ok: true }, 'precondition: the handler went as far as its reads');

  // Prior code: settings and userScriptletRules for each of the four, and
  // userCosmeticRules for each hostname's first.
  assert.deepEqual(storageReads(worker), []);
  for (const reply of [firstVisit, repeat]) {
    assert.ok(runs(reply, 'set-constant'), 'the user\'s scriptlet');
    assert.ok(runs(reply, 'bot-stealth'), 'the scriptlet the setting asks for');
    assert.match(reply.cssText, /\.user-ad/, 'the user\'s rule for this site');
    assert.match(reply.cssText, /\.user-generic-ad/, 'and for every site');
  }
  assert.ok(!runs(frame, 'set-constant') && !runs(frame, 'bot-stealth'), 'another site\'s frame gets neither');
  assert.match(frame.cssText, /\.user-generic-ad/);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// Every write, then a page
// ---------------------------------------------------------------------------

test('a settings change is in the next page request, each time', async () => {
  const worker = await start();
  assert.ok(!runs(await page(worker), 'bot-stealth'), 'precondition: off');

  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: true });
  const on = await page(worker);
  assert.ok(runs(on, 'bot-stealth'), 'on');
  assert.ok(!runs(on, 'persona-spoof'));

  await send(worker, 'UPDATE_SETTINGS', { stealthPersona: 'windows-chrome' });
  assert.ok(runs(await page(worker), 'persona-spoof'), 'a second key, merged onto the first');
  assert.ok(runs(await page(worker), 'bot-stealth'), 'which is still on');

  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: false, stealthPersona: 'default' });
  const off = await page(worker);
  assert.ok(!runs(off, 'bot-stealth') && !runs(off, 'persona-spoof'), 'and off again');

  await send(worker, 'UPDATE_SETTINGS', { fingerprintProtection: true });
  assert.ok(runs(await page(worker), 'fingerprint-noise'));
  await assertCopiesMatchStorage(worker, 'after five writes');
  worker.teardown();
});

test('a saved user filter is in the next page request, and a removed one is gone', async () => {
  const worker = await start();
  const before = await page(worker);
  assert.ok(!runs(before, 'set-constant'));
  assert.doesNotMatch(before.cssText, /user-ad/);

  await send(worker, 'SET_USER_FILTERS', { filters: USER_FILTERS });
  const saved = await page(worker);
  assert.ok(runs(saved, 'set-constant'), 'the scriptlet rule');
  assert.match(saved.cssText, /\.user-ad/, 'the cosmetic rule, on a host whose bundle was already in memory');
  assert.match((await page(worker, 'https://elsewhere.example/')).cssText, /\.user-generic-ad/, 'the generic one, on a host not seen before');
  await assertCopiesMatchStorage(worker, 'after a save');

  // The picker's path to the same two keys.
  await send(worker, 'APPEND_USER_FILTER', { line: 'news.example##.picked-ad' });
  const picked = await page(worker);
  assert.match(picked.cssText, /\.picked-ad/);
  assert.ok(runs(picked, 'set-constant'), 'what was there stays');
  await assertCopiesMatchStorage(worker, 'after a picker save');

  await send(worker, 'SET_USER_FILTERS', { filters: 'news.example##.only-this' });
  const replaced = await page(worker);
  assert.ok(!runs(replaced, 'set-constant'), 'a scriptlet rule taken out is no longer run');
  assert.doesNotMatch(replaced.cssText, /user-ad|picked-ad/);
  assert.match(replaced.cssText, /\.only-this/);

  await send(worker, 'SET_USER_FILTERS', { filters: '' });
  const cleared = await page(worker);
  assert.ok(!runs(cleared, 'set-constant'));
  assert.doesNotMatch(cleared.cssText, /only-this|user-generic-ad/);
  await assertCopiesMatchStorage(worker, 'after clearing');
  worker.teardown();
});

test('the next worker life answers with what the last one stored', async () => {
  const first = await start();
  await send(first, 'SET_USER_FILTERS', { filters: USER_FILTERS });
  await send(first, 'UPDATE_SETTINGS', { enhancedStealth: true });

  const second = await start({}, first);
  const reply = await page(second);
  assert.ok(runs(reply, 'set-constant') && runs(reply, 'bot-stealth'));
  assert.match(reply.cssText, /\.user-ad/);
  await assertCopiesMatchStorage(second, 'in the second life');

  await send(second, 'SET_USER_FILTERS', { filters: '' });
  await send(second, 'UPDATE_SETTINGS', { enhancedStealth: false });
  const third = await start({}, second);
  const after = await page(third);
  assert.ok(!runs(after, 'set-constant') && !runs(after, 'bot-stealth'));
  assert.doesNotMatch(after.cssText, /user-ad/);
  third.teardown();
});

test('a fresh profile: the defaults the worker writes are what the next page gets', async () => {
  // No settings stored: `initializeDefaults` writes them during start-up.
  const worker = await start({ seed: { settings: null } });
  const stored = worker.chrome.storage.local._data().settings;
  assert.equal(stored?.blockWebRTC, true, 'precondition: the defaults were written');

  assert.deepEqual(await worker.hooks.storedOrDefault('settings', {}), stored);
  assert.ok(!runs(await page(worker), 'bot-stealth'), 'enhancedStealth defaults to off');
  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: true });
  assert.ok(runs(await page(worker), 'bot-stealth'));
  worker.teardown();
});

// ---------------------------------------------------------------------------
// Writes and reads that go wrong
// ---------------------------------------------------------------------------

test('a write that fails leaves the answer what storage still holds', async () => {
  const worker = await start();
  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: true });

  const fired = worker.chrome.storage.local._failNextWrite((keys) => keys.includes('settings'));
  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: false }).catch(() => {});
  assert.equal(fired(), true, 'precondition: the write was refused');
  assert.equal(worker.chrome.storage.local._data().settings.enhancedStealth, true, 'storage kept the old value');

  assert.ok(runs(await page(worker), 'bot-stealth'), 'and so did the worker');
  await assertCopiesMatchStorage(worker, 'after a refused write');
  worker.teardown();
});

test('a start-up read that fails is not taken for empty settings or no user rules', async () => {
  const first = await start();
  await send(first, 'SET_USER_FILTERS', { filters: USER_FILTERS });
  await send(first, 'UPDATE_SETTINGS', { enhancedStealth: true });
  first.teardown();

  // The bulk read every start makes (it is the one that asks for genericCss) fails.
  const fired = first.chrome.storage.local._failNextRead((keys) => keys.includes('genericCss'));
  const worker = await loadServiceWorker({
    awaitReady: true, wasm: 'real', stub: first.chrome, idb: first.idb,
    seed: { settings: first.chrome.storage.local._data().settings },
  });
  worker.hooks.cancelPendingStatsPersistForTest();
  assert.equal(fired(), true, 'precondition: the start-up read failed');

  const reply = await page(worker);
  assert.ok(runs(reply, 'set-constant'), 'the user\'s scriptlet still runs');
  assert.ok(runs(reply, 'bot-stealth'), 'the setting still holds');
  assert.match(reply.cssText, /\.user-ad/);
  await assertCopiesMatchStorage(worker, 'after a failed start-up read');
  worker.teardown();
});

test('with nothing remembered the worker asks storage, and remembers only an answer', async () => {
  const worker = await start();
  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: true });
  const copies = worker.hooks.storedCopies;

  // Nothing known, and the read fails: the lenient default, as before, and not kept.
  copies.clear();
  worker.chrome.storage.local._failNextRead((keys) => keys.includes('settings'));
  assert.deepEqual(await worker.hooks.storedOrDefault('settings', {}), {}, 'a failed read answers the default');
  assert.equal(copies.has('settings'), false, 'which is not remembered as the stored value');

  // The next one is answered, and kept.
  worker.chrome.calls.clear();
  assert.equal((await worker.hooks.storedOrDefault('settings', {})).enhancedStealth, true);
  assert.equal((await worker.hooks.storedOrDefault('settings', {})).enhancedStealth, true);
  assert.deepEqual(storageReads(worker), ['settings'], 'one read, then memory');

  // A key that is not stored answers the default, and that is remembered too.
  copies.clear();
  worker.chrome.calls.clear();
  assert.deepEqual(await worker.hooks.storedOrDefault('userScriptletRules', []), []);
  assert.deepEqual(await worker.hooks.storedOrDefault('userScriptletRules', []), []);
  assert.deepEqual(storageReads(worker), ['userScriptletRules']);
  worker.teardown();
});

test('a read answered after a later write does not put the older value back', async () => {
  const worker = await start();
  assert.ok(!runs(await page(worker), 'bot-stealth'), 'precondition: off');

  // A refresh of the memory caches whose read is still out...
  const release = worker.chrome.storage.local._holdNextRead((keys) => keys.includes('genericCss'));
  const refresh = worker.hooks.refreshMemoryCache();
  // ...while the user turns the setting on and saves a filter.
  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: true });
  await send(worker, 'SET_USER_FILTERS', { filters: USER_FILTERS });
  // The read comes back with what storage held when it was made.
  await release();
  await refresh;

  const reply = await page(worker);
  assert.ok(runs(reply, 'bot-stealth'), 'the setting that was written is the one in force');
  assert.ok(runs(reply, 'set-constant'), 'and the filter');
  await assertCopiesMatchStorage(worker, 'after an overlapping read');
  worker.teardown();
});

test('the same, with the worker holding nothing when the read went out', async () => {
  const worker = await start();
  const copies = worker.hooks.storedCopies;
  copies.clear();

  const release = worker.chrome.storage.local._holdNextRead((keys) => keys.includes('settings'));
  const asked = worker.hooks.storedOrDefault('settings', {});
  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: true });
  await release();

  assert.equal((await asked).enhancedStealth, true, 'the reader is given the newer value');
  assert.equal((await worker.hooks.storedOrDefault('settings', {})).enhancedStealth, true, 'and it is the one kept');
  worker.teardown();
});

// ---------------------------------------------------------------------------
// The copies are the worker's, not the caller's
// ---------------------------------------------------------------------------

test('the page path does not modify what it is handed', async () => {
  const worker = await start();
  await send(worker, 'SET_USER_FILTERS', { filters: USER_FILTERS });
  await send(worker, 'UPDATE_SETTINGS', { enhancedStealth: true, fingerprintProtection: true, stealthPersona: 'windows-chrome' });
  const snapshot = structuredClone(Object.fromEntries(worker.hooks.storedCopies));
  // Any write to these now throws.
  for (const value of worker.hooks.storedCopies.values()) deepFreeze(value);

  for (const [url, frameId] of [[SITE, 0], [SITE, 0], [SITE, 4], ['https://other.example/', 0], ['https://www.youtube.com/', 0]]) {
    const reply = await page(worker, url, frameId);
    assert.equal(reply.error, undefined, `${url} frame ${frameId}`);
    assert.equal(typeof reply.cssText, 'string');
  }
  const report = await send(worker, 'SCRIPTLETS_UNDELIVERED', { hostname: 'news.example', ran: [] }, sender(SITE));
  assert.equal(report?.error, undefined);

  assert.deepEqual(Object.fromEntries(worker.hooks.storedCopies), snapshot);
  worker.teardown();
});

test('what a writer does with its object afterwards does not reach the copy', async () => {
  const worker = await start();
  // The worker's own writer, handed objects the caller goes on using.
  const settings = { enabled: true, enhancedStealth: true };
  const rules = [{ name: 'noeval', args: [], domains: ['news.example'] }];
  await worker.hooks.setStorage('settings', settings);
  await worker.hooks.setStorage('userScriptletRules', rules);

  settings.enhancedStealth = false;
  settings.added = 'by the caller';
  rules[0].domains.push('elsewhere.example');
  rules.push({ name: 'set-constant', args: ['a', '1'], domains: [] });

  const copy = await worker.hooks.storedOrDefault('settings', {});
  assert.equal(copy.enhancedStealth, true);
  assert.equal('added' in copy, false);
  assert.deepEqual(await worker.hooks.storedOrDefault('userScriptletRules', []),
    [{ name: 'noeval', args: [], domains: ['news.example'] }]);
  await assertCopiesMatchStorage(worker, 'after the caller changed its objects');

  // A key the worker keeps no copy of is written like any other.
  await worker.hooks.setStorage('lastUpdateCheck', 5);
  assert.equal(worker.chrome.storage.local._data().lastUpdateCheck, 5);
  assert.equal(worker.hooks.storedCopies.has('lastUpdateCheck'), false);
  worker.teardown();
});

test('a caller that changes its object while the write is out does not change the copy', async () => {
  const worker = await start();
  const settings = { enabled: true, enhancedStealth: true };

  const writing = worker.hooks.setStorage('settings', settings);
  settings.enhancedStealth = false; // storage took the value when it was handed over
  await writing;

  assert.equal(worker.chrome.storage.local._data().settings.enhancedStealth, true,
    'precondition: storage holds what it was handed');
  // Prior code copied the object after the write had landed, and so copied the change.
  assert.equal((await worker.hooks.storedOrDefault('settings', {})).enhancedStealth, true);
  await assertCopiesMatchStorage(worker, 'after the caller changed its object mid-write');
  worker.teardown();
});

test('a value the worker cannot copy leaves it not knowing, and it asks', async () => {
  const worker = await start();
  assert.equal(worker.hooks.storedCopies.has('userScriptletRules'), true, 'precondition: known from the start');

  // `undefined` is not a value storage writes, and not one JSON can carry.
  await worker.hooks.setStorage('userScriptletRules', undefined);

  assert.equal(worker.hooks.storedCopies.has('userScriptletRules'), false, 'the old copy is not kept as if it were the new value');
  worker.chrome.calls.clear();
  await worker.hooks.storedOrDefault('userScriptletRules', []);
  assert.deepEqual(storageReads(worker), ['userScriptletRules'], 'storage is asked');
  worker.teardown();
});

// ---------------------------------------------------------------------------
// Writers this file does not know about
// ---------------------------------------------------------------------------

/**
 * What one source text does with the extension storage API, read off its
 * syntax tree (a pattern over the text is satisfied by `storage.local?.set`,
 * by `storage['local'].remove` and by an area kept in a variable):
 *
 *   refs         one entry per member access named `storage`, on `chrome` or
 *                anything else, dotted, bracketed or optional: the path that
 *                follows it, with `()` when that path is called. 'local.get()'
 *                is a read; 'local' is the area used as a value (an alias, an
 *                argument); '' is the API object itself used as a value.
 *                'destructured' is `const { storage } = ...`; 'computed' is a
 *                bracket access on `chrome` whose name is not a literal.
 *   imports      how `setStorage` is imported from shared/storage.js: the
 *                local name, '*' for a namespace import, 'import()' for a
 *                dynamic one.
 *   writerNamed  how often the identifier `writeStorage` occurs,
 *   writerCalls  and how often it is called.
 */
function storageUse(text, filename = 'source.js') {
  const use = { refs: [], imports: [], writerNamed: 0, writerCalls: 0 };
  const fromStorageModule = (source) => typeof source === 'string' && /(^|\/)storage\.js$/.test(source);
  const nameOf = (member) => {
    if (!member.computed) return member.property.name;
    return member.property.type === 'Literal' ? String(member.property.value) : null;
  };
  const rule = {
    create() {
      return {
        MemberExpression(node) {
          const name = nameOf(node);
          if (name === null && node.object.type === 'Identifier' && node.object.name === 'chrome') use.refs.push('computed');
          if (name !== 'storage') return;
          const path = [];
          let current = node;
          let called = false;
          for (;;) {
            const parent = current.parent;
            if (parent.type === 'ChainExpression') { current = parent; continue; }
            if (parent.type === 'MemberExpression' && parent.object === current) {
              path.push(nameOf(parent) ?? '[computed]');
              current = parent;
              continue;
            }
            called = parent.type === 'CallExpression' && parent.callee === current;
            break;
          }
          use.refs.push(path.join('.') + (called ? '()' : ''));
        },
        Property(node) {
          if (node.parent.type === 'ObjectPattern' && !node.computed && node.key.name === 'storage') use.refs.push('destructured');
        },
        ImportDeclaration(node) {
          if (!fromStorageModule(node.source.value)) return;
          for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportNamespaceSpecifier') use.imports.push('*');
            else if (specifier.type === 'ImportSpecifier' && specifier.imported.name === 'setStorage') use.imports.push(specifier.local.name);
          }
        },
        ImportExpression(node) {
          if (node.source.type !== 'Literal' || fromStorageModule(node.source.value)) use.imports.push('import()');
        },
        Identifier(node) {
          if (node.name === 'writeStorage') use.writerNamed += 1;
        },
        CallExpression(node) {
          if (node.callee.type === 'Identifier' && node.callee.name === 'writeStorage') use.writerCalls += 1;
        },
      };
    },
  };
  const messages = new Linter().verify(text, [{
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    // The sources carry directives for rules this one-rule run does not load.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { guard: { rules: { use: rule } } },
    rules: { 'guard/use': 'error' },
  }], { filename });
  assert.deepEqual(messages.map((message) => message.message), [], `${filename} is read without a parse error`);
  return use;
}

// A reference that cannot change what `chrome.storage.local` holds: a read of
// it, the change listener, or the session area, which is another store.
const harmless = (ref) => ref === 'local.get()' || /^onChanged\.(add|remove)Listener\(\)$/.test(ref)
  || ref === 'session' || ref.startsWith('session.');

test('the guard below sees a write however it is spelled', () => {
  const spelled = {
    'chrome.storage.local.set({ a: 1 });': ['local.set()'],
    'chrome.storage.local?.set({ a: 1 });': ['local.set()'],
    'chrome?.storage?.local?.remove("a");': ['local.remove()'],
    "chrome.storage['local'].remove('a');": ['local.remove()'],
    "chrome['storage'].local.clear();": ['local.clear()'],
    'const area = chrome.storage.local; area.set({ a: 1 });': ['local'],
    'const api = chrome.storage; api.local.set({ a: 1 });': [''],
    'const { storage } = chrome; storage.local.set({ a: 1 });': ['destructured'],
    'const name = "storage"; chrome[name].local.set({ a: 1 });': ['computed'],
    'globalThis.chrome.storage.sync.set({ a: 1 });': ['sync.set()'],
    'chrome.storage.local.getBytesInUse(null);': ['local.getBytesInUse()'],
  };
  for (const [source, refs] of Object.entries(spelled)) {
    const found = storageUse(source).refs;
    assert.deepEqual(found, refs, source);
    assert.deepEqual(found.filter(harmless), [], `${source}: not passed over as harmless`);
  }
  // What is passed over.
  for (const source of [
    'chrome.storage.local.get("a");',
    'chrome.storage.onChanged.addListener(() => {});',
    'const area = chrome.storage?.session || null;',
    'chrome.storage.session.set({ a: 1 });',
    'window.localStorage.setItem("a", "1"); const storage = 1; void storage;',
  ]) {
    assert.deepEqual(storageUse(source).refs.filter((ref) => !harmless(ref)), [], source);
  }
  // And the writer, however it is brought in.
  assert.deepEqual(storageUse("import { setStorage } from '../shared/storage.js'; setStorage('a', 1);").imports, ['setStorage']);
  assert.deepEqual(storageUse("import { setStorage as put } from './storage.js'; put('a', 1);").imports, ['put']);
  assert.deepEqual(storageUse("import * as store from '../shared/storage.js'; store.setStorage('a', 1);").imports, ['*']);
  assert.deepEqual(storageUse("const store = await import('../shared/storage.js'); store.setStorage('a', 1);").imports, ['import()']);
});


async function sourceFiles(dir = SRC, found = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) await sourceFiles(url, found);
    else if (/\.js$/.test(entry.name) && !/\.test\./.test(entry.name)) found.push(url);
  }
  return found;
}

test('chrome.storage.local is written in one place, which the worker wraps', async () => {
  // The worker's copies are right because every write to these keys goes
  // through its own `setStorage`. Whoever adds another way to change what
  // chrome.storage.local holds (a set, remove or clear spelled any way, an
  // area kept in a variable, a write from the options page or the popup) has
  // to tell the worker, or a page will be answered with the value from before.
  // Every reference to the storage API in the sources is accounted for here:
  // a new one fails this test until someone has looked at it.
  const notHarmless = {};
  const writerImports = {};
  let workerUse = null;
  for (const url of await sourceFiles()) {
    const name = url.pathname.slice(SRC.pathname.length);
    if (name.startsWith('shared/wasm/')) continue; // generated glue
    const use = storageUse(await readFile(url, 'utf8'), name);
    const refs = use.refs.filter((ref) => !harmless(ref));
    if (refs.length > 0) notHarmless[name] = refs;
    if (use.imports.length > 0) writerImports[name] = use.imports;
    if (name === 'background/service-worker.js') workerUse = use;
  }

  assert.deepEqual(notHarmless, {
    // The one write there is.
    'shared/storage.js': ['local.set()'],
    // `setAccessLevel`, looked up and then called with the area as `this`: it
    // closes the area to content scripts and changes no key.
    'background/service-worker.js': ['local.setAccessLevel', 'local'],
  });
  assert.deepEqual(writerImports, { 'background/service-worker.js': ['writeStorage'] },
    'the writer is imported by the worker alone, under a name of its own');
  assert.equal(workerUse.writerCalls, 2,
    'and called in two places: for a key without a copy, handed straight through, and for one with, where the copy is replaced');
  assert.equal(workerUse.writerNamed, 3, 'and named nowhere else: the import and those two calls');

  const source = await readFile(new URL('background/service-worker.js', SRC), 'utf8');
  // Before them, one statement that sends nothing anywhere: a write of the
  // stored filter drops the reading of it a start may be holding
  // (tests/sw-harness/sw-start-readings.test.mjs).
  assert.match(source, /\nfunction setStorage\(key, value\) \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(key === StorageKeys\.BLOOM_FILTER\) bloomReadAtStart = null;\n(?:\s*\/\/[^\n]*\n)*\s*if \(!MEMORY_BACKED_KEYS\.has\(key\)\) return writeStorage\(key, value\);\n\s*return writeAndKeepCopy\(key, value\);\n\}/,
    'setStorage is those two lines: every write goes one way or the other');
  assert.equal(source.match(/\bwriteAndKeepCopy\(/g).length, 2, 'and the copying half has one caller');
});

test('the worker holds a copy of exactly the keys the page path reads', async () => {
  const worker = await readFile(new URL('background/service-worker.js', SRC), 'utf8');
  const body = worker.slice(worker.indexOf("case 'GET_INIT_DATA'"), worker.indexOf("case 'GET_TAB_STATS'"));
  assert.ok(body.length > 0);
  assert.doesNotMatch(body, /getStorage(?:OrDefault|Bulk|BulkOrEmpty)?\(/, 'GET_INIT_DATA itself reads no storage');
  const second = worker.slice(worker.indexOf("case 'SCRIPTLETS_UNDELIVERED'"), worker.indexOf("case 'REPORT_CONTENT_ERROR'"));
  assert.ok(second.length > 0);
  assert.doesNotMatch(second, /getStorage(?:OrDefault|Bulk|BulkOrEmpty)?\(/, 'SCRIPTLETS_UNDELIVERED reads no storage');
  for (const fn of ['getCosmeticBundleForPage', 'getScriptletRulesForPage']) {
    const from = worker.indexOf(`async function ${fn}(`);
    const source = worker.slice(from, worker.indexOf('\n}\n', from));
    assert.doesNotMatch(source, /getStorage(?:OrDefault|Bulk|BulkOrEmpty)?\(/, `${fn} reads no storage`);
  }
});

test('a write of a key the worker keeps no copy of takes no detour', async () => {
  const worker = await start();
  // How many microtask turns a write takes to settle.
  const turns = async (key, value) => {
    let settled = false;
    const write = worker.hooks.setStorage(key, value).then(() => { settled = true; });
    let count = 0;
    while (!settled && count < 1000) {
      await Promise.resolve();
      count += 1;
    }
    await write;
    return count;
  };

  const kept = await turns('settings', { enabled: true, showBadge: true });
  const plain = await turns('lastUpdateCheck', 1);

  // Prior code sent every write through one async wrapper. That put whatever
  // followed a write one step later than it used to be, enough to swap two
  // Chrome calls at install whose order tests pin (userScripts.getScripts and
  // alarms.create). The step now exists only where there is a copy to replace.
  assert.ok(plain < kept, `a plain write settles in ${plain} turns, one with a copy in ${kept}`);
  worker.teardown();
});
