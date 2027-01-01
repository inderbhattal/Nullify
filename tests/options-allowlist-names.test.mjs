/**
 * The options page's allowlist, without the public-suffix table in its bundle.
 *
 * Three things on that page go through `normalizeHostname`: the entry typed
 * into "Add", every line of an imported file, and each list the worker sends
 * back for display. The page imported the table (84 KB of source) for the one
 * question that function has for it. src/options/allowlist-names.js does the
 * three with the answer asked of the worker.
 *
 * Here they run against the real worker over the harness's message bus, and
 * what the page would send, store and show is compared with what the
 * table-backed originals give. options.js itself is DOM wiring; that it uses
 * these three and nothing else is checked from its source.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import { loadServiceWorker } from './sw-harness/sw-loader.mjs';
import { readAllowlistImport, shownAllowlist, typedSite } from '../src/options/allowlist-names.js';
import { allowlistExportText, parseAllowlistImport } from '../src/options/import-export.js';
import { normalizeAllowlist, normalizeHostname } from '../src/shared/hostname.js';
import { isPublicSuffix } from '../src/shared/psl.js';
import { SUFFIX_QUESTION, SUFFIX_QUESTION_MAX_HOSTS } from '../src/shared/suffix-answers.js';

const OPTIONS_PAGE = { url: 'chrome-extension://nullify-test-id/src/options/options.html' };

/** A worker, and the page's messages to it counted by type. */
async function worker(seed = {}) {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, seed });
  const send = (type, payload) => chrome.runtime.sendMessage(payload === undefined ? { type } : { type, payload }, OPTIONS_PAGE);
  const questions = () => chrome.calls.filter((call) => call.api === 'runtime.sendMessage' && call.message?.type === SUFFIX_QUESTION);
  return { chrome, send, questions, done: () => hooks.cancelPendingStatsPersistForTest() };
}

const TYPED = [
  'www.example.com', 'https://WWW.Example.com:8443/a?b#c', 'example.com', 'www.co.uk', 'co.uk', 'www.bbc.co.uk', 'www.ck',
  'www.any.ck', 'www.www.example.org', 'github.io', 'www.github.io', 'user@www.example.net', '  Shop.Example  ', '', '   ',
  'www', 'www.com', 'localhost', 'not a host', 'http://', '192.168.1.1', 'www.city.kobe.jp', 'www.x.kobe.jp',
];

test('an entry typed into Add is named as normalizeHostname names it, and the worker then does with it what it did', async () => {
  for (const input of TYPED) {
    const w = await worker();
    const domain = await typedSite(input);
    assert.equal(domain, normalizeHostname(input), JSON.stringify(input));
    if (domain) {
      // The page's next step, and the same step from the name the table gives.
      const reply = await w.send('ALLOW_SITE', { domain });
      const control = await worker();
      const expected = await control.send('ALLOW_SITE', { domain: normalizeHostname(input) });
      assert.deepEqual(reply, expected, JSON.stringify(input));
      control.done();
    }
    w.done();
  }
});

test('a typed entry with no www. label is named without a message', async () => {
  const w = await worker();
  for (const input of ['example.com', 'https://shop.example/cart', 'co.uk', '', 'www.com']) await typedSite(input);
  assert.equal(w.questions().length, 0);
  await typedSite('www.example.com');
  assert.deepEqual(w.questions().map((call) => call.message.payload.hosts), [['example.com']]);
  w.done();
});

const FILES = {
  'the page\'s own export': allowlistExportText(['example.com', 'bank.example.org', 'www.co.uk']),
  'www. lines of every kind': ['www.example.com', 'example.com', 'WWW.BBC.co.uk', 'www.co.uk', 'www.ck', 'www.any.ck',
    'www.www.example.org', 'https://www.shop.example/', 'www.github.io  # a suffix that is a site', 'plain.example', 'www.com'].join('\n'),
  'suffixes and junk the worker must reject': ['co.uk', 'com', 'github.io', 'www.example.com', 'localhost'].join('\n'),
  'a My Filters export': '! Title: My Filters\n! Exported: 2026-03-14T08:00:00.000Z\n!\n||ads.example.com^\nwww.example.com##.ad',
  'a file with lines that are not sites': 'www.example.com\nshop.example.com##.ad-banner\nwww.example.org/path',
  'an empty file': '',
};

test('an imported file is read as it was with the table, and the import ends where it ended', async () => {
  for (const [what, text] of Object.entries(FILES)) {
    const w = await worker({ allowlist: ['kept.example'] });
    const parsed = await readAllowlistImport(text);
    assert.deepEqual(parsed, parseAllowlistImport(text, isPublicSuffix), what);
    assert.ok(w.questions().length <= 1, `${what}: ${w.questions().length} questions`);

    if (parsed.domains?.length > 0) {
      const reply = await w.send('ADD_ALLOWLIST_DOMAINS', { domains: parsed.domains });
      const control = await worker({ allowlist: ['kept.example'] });
      const expected = await control.send('ADD_ALLOWLIST_DOMAINS', { domains: parseAllowlistImport(text, isPublicSuffix).domains });
      assert.deepEqual(reply, expected, what);
      // What the page lists afterwards, and counts "added" from.
      assert.deepEqual(await shownAllowlist(reply.allowlist), normalizeAllowlist(reply.allowlist), what);
      control.done();
    }
    w.done();
  }
});

test('a file with thousands of www. lines is read whole, a thousand hosts a message', async () => {
  const lines = Array.from({ length: 2 * SUFFIX_QUESTION_MAX_HOSTS + 300 }, (_, i) => `www.site-${i}.${i % 4 === 0 ? 'co.uk' : 'example'}`);
  lines.push('www.co.uk', 'www.github.io');
  const w = await worker();
  const parsed = await readAllowlistImport(lines.join('\n'));
  assert.deepEqual(parsed, parseAllowlistImport(lines.join('\n'), isPublicSuffix));
  assert.equal(parsed.domains.length, lines.length);
  assert.equal(w.questions().length, 3);
  w.done();
});

test('a list the worker sends is shown as normalizeAllowlist showed it', async () => {
  const w = await worker({ allowlist: ['example.com', 'www.co.uk', 'bank.example.org', 'www.ck', '192.168.1.1'] });
  const stored = await w.send('GET_ALLOWLIST');
  assert.deepEqual(await shownAllowlist(stored), normalizeAllowlist(stored));
  assert.deepEqual(await shownAllowlist(stored), ['example.com', 'www.co.uk', 'bank.example.org', 'www.ck', '192.168.1.1']);
  // Anything a reply could hold in place of a list.
  for (const list of [[], ['example.com', 'example.com', '', null, 'WWW.Example.com'], ['www.www.example.com'], null, undefined, 'x']) {
    assert.deepEqual(await shownAllowlist(list), normalizeAllowlist(list), JSON.stringify(list));
  }
  w.done();
});

test('the worker\'s own list costs a message only for an entry that begins with www.', async () => {
  const w = await worker();
  await shownAllowlist(['example.com', 'bank.example.org', 'shop.example.co.uk']);
  assert.equal(w.questions().length, 0);
  await shownAllowlist(['example.com', 'www.co.uk']);
  assert.equal(w.questions().length, 1);
  w.done();
});

test('a worker that does not answer: Add and Import say so and send nothing; a list is shown as the worker sent it', async () => {
  const silent = async () => { throw new Error('ARE_PUBLIC_SUFFIXES: no response from service worker'); };
  await assert.rejects(typedSite('www.example.com', silent), /no response/);
  await assert.rejects(readAllowlistImport('www.example.com\nexample.org', silent), /no response/);
  // Nothing was asked for these, so nothing can fail.
  assert.equal(await typedSite('example.com', silent), 'example.com');
  assert.deepEqual(await readAllowlistImport('example.com\nbank.example.org', silent), { domains: ['example.com', 'bank.example.org'] });
  // The list is the worker's own, already normalized and validated by it. It
  // is shown as sent, not held back, after a call that has just succeeded.
  assert.deepEqual(await shownAllowlist(['example.com', 'www.co.uk', 'example.com', '', 'Bank.Example.org'], silent),
    ['example.com', 'www.co.uk', 'bank.example.org']);
  assert.deepEqual(await shownAllowlist(null, silent), []);
});

test('options.js names hosts through these three functions, and imports neither the table nor the module that does', async () => {
  const source = await readFile(new URL('../src/options/options.js', import.meta.url), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const imported = [...code.matchAll(/from\s+'([^']+)';/g)].map((m) => m[1]);
  assert.ok(imported.includes('./allowlist-names.js'));
  for (const module of ['../shared/hostname.js', '../shared/psl.js']) assert.ok(!imported.includes(module), module);
  // (Not `doesNotMatch`: its failure message is the whole of options.js.)
  const direct = code.match(/\b(?:normalizeHostname|normalizeAllowlist|parseAllowlistImport)\b/g) || [];
  assert.deepEqual(direct, [], 'the table-backed originals, and the parser without its answers, are not used by the page');
  assert.equal((code.match(/\btypedSite\(/g) || []).length, 1, 'Add');
  assert.equal((code.match(/\breadAllowlistImport\(/g) || []).length, 1, 'Import');
  assert.equal((code.match(/\bshownAllowlist\(/g) || []).length, 3, 'the three lists the worker sends');
});
