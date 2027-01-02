/**
 * The popup names the current tab's site without carrying the public-suffix
 * table.
 *
 * The name is `normalizeHostname(tab hostname)`: `www.example.com` is shown,
 * asked about and allowlisted as `example.com`, and `www.co.uk` keeps its
 * label because `co.uk` is a suffix. The popup imported the table for that
 * one question, and the table was 94 % of its bundle. It asks the worker now.
 *
 * Run here as a whole: the popup's real script, in a context of its own with a
 * stub document, talking over the harness's message bus to the real worker.
 * What the popup shows, what it asks the worker about and what ends up in the
 * allowlist are compared with what the table-backed function gives.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

import { drainTicks, loadServiceWorker } from './sw-harness/sw-loader.mjs';
import { FILTER_LIST_NAMES } from '../src/shared/filter-list-names.js';
import { normalizeHostname } from '../src/shared/hostname.js';
import { normalizeHostnameAsked } from '../src/shared/hostname-asked.js';
import { hostnameOf } from '../src/shared/hostname-core.js';
import { SUFFIX_QUESTION } from '../src/shared/suffix-answers.js';
import { formatStatCount } from '../src/popup/format-count.js';

const SOURCE_URL = new URL('../src/popup/popup.js', import.meta.url);

/** The popup's source without its imports, and the names it imported. */
async function popupSource() {
  const source = await readFile(SOURCE_URL, 'utf8');
  const imports = [...source.matchAll(/^import\s+(?:\{([^}]*)\}\s+from\s+)?'([^']+)';$/gm)];
  const body = source.replace(/^import\s.*?;$/gm, '');
  assert.ok(!/^import\s/m.test(body), 'all imports stripped');
  return { body, modules: imports.map((m) => m[2]), names: imports.flatMap((m) => (m[1] || '').split(',').map((n) => n.trim()).filter(Boolean)) };
}

/** One stub element per id, created on first use. */
function makeDocument() {
  const elements = new Map();
  const element = () => {
    const listeners = new Map();
    const classes = new Set();
    return {
      textContent: '', title: '', className: '', value: '', innerHTML: '',
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      parentElement: { setAttribute() {}, removeAttribute() {} },
      setAttribute() {}, removeAttribute() {}, appendChild() {},
      addEventListener(type, fn) { listeners.set(type, fn); },
      click() { return listeners.get('click')?.({ target: this }); },
    };
  };
  return {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    createElement: element,
  };
}

/**
 * Open the popup on a tab at `url`, against a fresh worker. `suffixReply`
 * replaces the worker's answer to the suffix question when given.
 */
async function openPopup(url, { suffixReply = null, seed = {} } = {}) {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, seed });
  const bus = chrome.runtime.sendMessage;
  const sent = [];
  chrome.runtime.sendMessage = (message, ...rest) => {
    sent.push(message);
    return suffixReply && message?.type === SUFFIX_QUESTION ? suffixReply(message) : bus(message, ...rest);
  };

  const { body } = await popupSource();
  const document = makeDocument();
  document.getElementById('siteUrl').textContent = 'Loading...';
  const context = {
    console: { error() {}, log() {} },
    URL, Promise, Error, Object, Array, setTimeout, clearTimeout,
    document,
    window: { close() {} },
    // The stub's `tabs` has no active tab of its own to report.
    chrome: { runtime: chrome.runtime, tabs: { query: async () => [{ id: 7, url }], reload() {}, sendMessage: async () => {} } },
    FILTER_LIST_NAMES, formatStatCount, hostnameOf, normalizeHostnameAsked,
  };
  vm.createContext(context);
  vm.runInContext(body, context);
  // init(): tabs.query, the name, then the four loads; let them all settle.
  await drainTicks(60);
  const $ = (id) => document.getElementById(id);
  const types = () => sent.map((m) => m.type);
  const done = () => hooks.cancelPendingStatsPersistForTest();
  return { $, sent, types, chrome, hooks, done };
}

const TABS = [
  'https://www.example.com/a?b', 'https://www.bbc.co.uk/news', 'https://www.co.uk/', 'https://www.ck/', 'https://www.any.ck/',
  'https://example.org/', 'https://WWW.GitHub.io/', 'https://www.user.github.io/x', 'http://localhost:3000/',
  'https://www.www.example.com/', 'https://www.com/', 'http://192.168.1.1/admin', 'http://[::1]:8080/',
  'https://sub.www.example.com/', 'https://xn--bcher-kva.example/',
];

test('the popup imports hostname-core and hostname-asked, not the module that imports the table', async () => {
  const { modules, names } = await popupSource();
  assert.ok(!modules.includes('../shared/hostname.js'), 'hostname.js imports the table');
  assert.ok(!modules.includes('../shared/psl.js'));
  assert.ok(modules.includes('../shared/hostname-asked.js') && modules.includes('../shared/hostname-core.js'));
  assert.ok(names.includes('normalizeHostnameAsked') && names.includes('hostnameOf'));
});

test('the site the popup shows and asks about is what normalizeHostname makes of the tab\'s host', async () => {
  for (const url of TABS) {
    const expected = normalizeHostname(new URL(url).hostname);
    const { $, sent, done } = await openPopup(url);
    assert.equal($('siteUrl').textContent, expected, url);
    const status = sent.filter((m) => m.type === 'IS_SITE_ALLOWED');
    // (The payloads are objects of the popup's realm: compare their fields.)
    assert.deepEqual(status.map((m) => m.payload.domain), [expected], url);
    assert.equal($('siteStatus').textContent, 'Protected', url);
    done();
  }
});

test('a host with a www. label costs one question; any other host none', async () => {
  const LOADS = ['GET_TAB_STATS', 'GET_DAILY_BLOCKED_TOTAL', 'IS_SITE_ALLOWED', 'GET_ENABLED_RULESETS', 'GET_SETTINGS'];
  const plain = await openPopup('https://news.example.org/story');
  assert.deepEqual(plain.types().sort(), [...LOADS].sort(), 'the five messages the popup always sent');
  plain.done();

  const www = await openPopup('https://www.example.org/story');
  assert.deepEqual(www.types().sort(), [...LOADS, SUFFIX_QUESTION].sort());
  assert.deepEqual(www.sent.find((m) => m.type === SUFFIX_QUESTION).payload, { hosts: ['example.org'] },
    'and it asks about one host: what follows the label');
  www.done();
});

test('the other loads do not wait for the name', async () => {
  // The question is asked beside them. A popup that named the site first
  // would show its counters one round trip later on every www. site.
  let release = null;
  const held = new Promise((resolve) => { release = resolve; });
  const { $, types, done } = await openPopup('https://www.example.org/', { suffixReply: () => held });
  assert.equal($('siteUrl').textContent, 'Loading...', 'not named yet');
  for (const type of ['GET_TAB_STATS', 'GET_DAILY_BLOCKED_TOTAL', 'GET_ENABLED_RULESETS', 'GET_SETTINGS']) {
    assert.ok(types().includes(type), `${type} was sent while the name was still being asked for`);
  }
  assert.ok(!types().includes('IS_SITE_ALLOWED'), 'the one load that needs the name waits for it');
  release({ answers: [false] });
  await drainTicks(40);
  assert.equal($('siteUrl').textContent, 'example.org');
  assert.ok(types().includes('IS_SITE_ALLOWED'));
  done();
});

test('pausing a site from the popup allowlists what it always allowlisted', async () => {
  for (const url of ['https://www.example.com/', 'https://www.co.uk/', 'https://www.www.example.com/', 'https://shop.example.net/']) {
    const host = new URL(url).hostname;
    const { $, sent, chrome, done } = await openPopup(url);
    await $('btnAllowSite').click();
    await drainTicks(40);
    assert.deepEqual(sent.filter((m) => m.type === 'ALLOW_SITE').map((m) => m.payload.domain), [normalizeHostname(host)], url);
    // The worker normalizes what it is sent, as it always has.
    assert.deepEqual(chrome.storage.local._data().allowlist, [normalizeHostname(normalizeHostname(host))], url);
    assert.equal($('siteStatus').textContent, 'Paused', url);
    done();
  }
});

test('a site that is already allowlisted is shown as paused, under its www. label too', async () => {
  const { $, done } = await openPopup('https://www.example.com/page', { seed: { allowlist: ['example.com'] } });
  assert.equal($('siteUrl').textContent, 'example.com');
  assert.equal($('siteStatus').textContent, 'Paused');
  done();
});

test('a worker that does not answer the question: the popup shows the whole host and still works', async () => {
  for (const suffixReply of [async () => undefined, async () => ({ error: 'nope' }), async () => { throw new Error('gone'); },
    async () => ({ answers: ['no'] })]) {
    const { $, sent, chrome, done } = await openPopup('https://www.example.com/', { suffixReply });
    // The label is dropped only on the table's word. Without it the popup
    // names the host it is on, and leaves the label to the worker, which
    // drops it itself wherever it is sent a name.
    assert.equal($('siteUrl').textContent, 'www.example.com');
    assert.deepEqual(sent.filter((m) => m.type === 'IS_SITE_ALLOWED').map((m) => m.payload.domain), ['www.example.com']);
    assert.equal($('siteStatus').textContent, 'Protected');
    await $('btnAllowSite').click();
    await drainTicks(40);
    assert.deepEqual(chrome.storage.local._data().allowlist, ['example.com'], 'the site is allowlisted as it would have been');
    assert.equal($('siteStatus').textContent, 'Paused');
    done();
  }
});

test('a tab with no host is "This page", and nothing is asked about it', async () => {
  for (const url of ['about:blank', 'not a url', undefined]) {
    const { $, types, done } = await openPopup(url);
    assert.equal($('siteUrl').textContent, 'This page', String(url));
    assert.ok(!types().includes(SUFFIX_QUESTION) && !types().includes('IS_SITE_ALLOWED'), String(url));
    done();
  }
});
