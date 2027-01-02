/**
 * The options page's Add and Import buttons, run.
 *
 * options.js is DOM wiring, and until this file the suite only read it as
 * text. What that cannot show is the order things happen in when the worker
 * does not answer the public-suffix question the page now has to ask
 * (src/options/allowlist-names.js): nothing may be sent to the allowlist on a
 * name the page could not finish naming. A page that caught the failure and
 * carried on with the `www.` label still on would add a different site from
 * the one the same entry adds when the worker is well.
 *
 * So the page's real script runs here, in a context of its own with a stand-in
 * document, against the real worker over the harness's message bus; the
 * question alone can be left unanswered.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

import { drainTicks, loadServiceWorker } from './sw-harness/sw-loader.mjs';
import { SUFFIX_QUESTION } from '../src/shared/suffix-answers.js';

const SOURCE_URL = new URL('../src/options/options.js', import.meta.url);
const IMPORTED = ['../src/shared/filter-list-names.js', '../src/options/allowlist-names.js', '../src/options/import-export.js',
  '../src/options/messaging.js', '../src/options/status-format.js'];

/** An element that takes whatever the page does to it. */
function element(tag = 'div') {
  const listeners = new Map();
  const node = {
    tagName: tag.toUpperCase(), textContent: '', value: '', innerHTML: '', className: '', title: '', type: '', accept: '',
    checked: false, disabled: false, hidden: false, indeterminate: false, files: null, href: '', download: '',
    dataset: {}, style: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    listeners,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener() {},
    appendChild(child) { node.children.push(child); return child; },
    append(...kids) { node.children.push(...kids); },
    prepend() {}, remove() {}, replaceChildren() { node.children.length = 0; },
    setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
    querySelector: () => element(), querySelectorAll: () => [], closest: () => null,
    focus() {}, blur() {}, scrollIntoView() {}, select() {},
    click() { return listeners.get('click')?.({ target: node, preventDefault() {}, stopPropagation() {} }); },
  };
  return node;
}

/**
 * Open the options page against a fresh worker. `suffixReply` replaces the
 * worker's answer to the public-suffix question when given.
 */
async function openOptions({ suffixReply = null, seed = {} } = {}) {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, seed });
  const bus = chrome.runtime.sendMessage;
  const sent = [];
  chrome.runtime.sendMessage = (message, ...rest) => {
    sent.push(message);
    return suffixReply && message?.type === SUFFIX_QUESTION ? suffixReply(message) : bus(message, ...rest);
  };

  const source = await readFile(SOURCE_URL, 'utf8');
  const body = source.replace(/^import\s[\s\S]*?;[ \t]*$/gm, '');
  assert.ok(!/^import\s/m.test(body), 'all imports stripped');

  const byId = new Map();
  const created = [];
  const document = {
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, element());
      return byId.get(id);
    },
    createElement(tag) { const node = element(tag); created.push(node); return node; },
    createTextNode: (text) => ({ textContent: text }),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener() {},
  };
  const context = {
    console: { error() {}, log() {}, warn() {} },
    URL, Blob, Promise, Error, Object, Array, Date, Number, String, Math, Set, Map, JSON, setTimeout: () => 0, clearTimeout() {},
    TextEncoder, navigator: { clipboard: { writeText: async () => {} } },
    document,
    window: { close() {} },
    chrome,
  };
  for (const module of IMPORTED) Object.assign(context, await import(module));
  vm.createContext(context);
  vm.runInContext(body, context);
  await drainTicks(80);

  const $ = (id) => document.getElementById(id);
  const types = () => sent.map((m) => m.type);
  /** Type an entry and press Add. */
  const add = async (entry) => {
    $('allowlistInput').value = entry;
    await $('btnAddAllowlist').click();
    await drainTicks(40);
  };
  /** Press Import and hand the file chooser a file. */
  const importFile = async (text, name = 'sites.txt') => {
    const before = created.length;
    await $('btnImportAllowlist').click();
    const input = created.slice(before).find((node) => node.tagName === 'INPUT');
    assert.ok(input, 'the page made a file input');
    input.files = [{ name, size: text.length, text: async () => text }];
    await input.listeners.get('change')();
    await drainTicks(40);
  };
  const stored = () => chrome.storage.local._data().allowlist ?? [];
  // A status is a <span> appended to the status element, with its details
  // after it; the stand-in keeps every one, so read from the last span on.
  const textOf = (node) => [node.textContent, ...(node.children || []).map(textOf)].join(' ');
  const status = () => {
    const shown = $('allowlistStatus').children;
    return shown.slice(shown.map((node) => node.tagName).lastIndexOf('SPAN')).map(textOf).join(' ');
  };
  return { $, sent, types, add, importFile, stored, status, done: () => hooks.cancelPendingStatsPersistForTest() };
}

const SILENT = [
  async () => undefined,
  async () => ({ error: 'nope' }),
  async () => { throw new Error('Extension context invalidated.'); },
  async () => ({ answers: [] }),
];

test('the page opens against the worker and lists the allowlist it is sent', async () => {
  const page = await openOptions({ seed: { allowlist: ['bank.example', 'www.co.uk'] } });
  assert.ok(page.types().includes('GET_ALLOWLIST'));
  // `www.co.uk` begins with www.: listing it takes the one question.
  assert.deepEqual(page.sent.filter((m) => m.type === SUFFIX_QUESTION).map((m) => m.payload.hosts), [['co.uk']]);
  assert.equal(page.$('allowlistItems').children.length, 2);
  page.done();
});

test('Add, with a worker that does not answer the question: nothing is sent, and the page says so', async () => {
  for (const suffixReply of SILENT) {
    const page = await openOptions({ suffixReply });
    await page.add('www.example.com');
    assert.ok(!page.types().includes('ALLOW_SITE'), 'no ALLOW_SITE went out');
    assert.deepEqual(page.stored(), []);
    assert.match(page.status(), /nothing was added/);
    assert.equal(page.$('allowlistInput').value, 'www.example.com', 'the entry is still there to try again');

    // An entry that needs no answer is added as it always was.
    await page.add('shop.example.org');
    assert.deepEqual(page.stored(), ['shop.example.org']);
    page.done();
  }
});

test('Add (didn\'t re-break): with the worker answering, the entry is named and added as before', async () => {
  const page = await openOptions();
  await page.add('https://WWW.Example.com/path');
  assert.deepEqual(page.sent.filter((m) => m.type === 'ALLOW_SITE').map((m) => m.payload.domain), ['example.com']);
  assert.deepEqual(page.stored(), ['example.com']);
  assert.equal(page.$('allowlistInput').value, '', 'the field is cleared');
  await page.add('www.co.uk');
  assert.deepEqual(page.stored(), ['example.com', 'www.co.uk']);
  await page.add('co.uk');
  assert.deepEqual(page.stored(), ['example.com', 'www.co.uk'], 'a public suffix is refused by the worker');
  assert.match(page.status(), /co\.uk/);
  await page.add('   ');
  assert.match(page.status(), /Enter a valid hostname or URL/);
  page.done();
});

test('Import, with a worker that does not answer the question: nothing is sent, and the page says so', async () => {
  for (const suffixReply of SILENT) {
    const page = await openOptions({ suffixReply, seed: { allowlist: ['kept.example'] } });
    await page.importFile('bank.example\nwww.example.com\nshop.example.org\n');
    assert.ok(!page.types().includes('ADD_ALLOWLIST_DOMAINS'), 'no ADD_ALLOWLIST_DOMAINS went out: not even for the lines that needed no answer');
    assert.deepEqual(page.stored(), ['kept.example']);
    assert.match(page.status(), /Import failed/);

    // A file with no www. line needs no answer and is imported as it always was.
    await page.importFile('bank.example\nshop.example.org\n');
    assert.deepEqual(page.stored(), ['kept.example', 'bank.example', 'shop.example.org']);
    page.done();
  }
});

test('Import (didn\'t re-break): with the worker answering, the file is read and merged as before', async () => {
  const page = await openOptions({ seed: { allowlist: ['kept.example'] } });
  await page.importFile('# Title: Allowlist\n#\nbank.example\nwww.example.com\nWWW.gov.uk\nco.uk\n');
  assert.deepEqual(page.sent.filter((m) => m.type === 'ADD_ALLOWLIST_DOMAINS').map((m) => [...m.payload.domains]),
    [['bank.example', 'example.com', 'www.gov.uk', 'co.uk']]);
  assert.deepEqual(page.stored(), ['kept.example', 'bank.example', 'example.com', 'www.gov.uk']);
  assert.match(page.status(), /co\.uk|3/);
  // One over-long line does not fail the file: the worker answers "no" for it and refuses the name.
  await page.importFile(`later.example\nwww.${'a'.repeat(300)}.example\n`);
  assert.ok(page.stored().includes('later.example'));
  assert.ok(page.stored().every((entry) => entry.length <= 253));
  page.done();
});
