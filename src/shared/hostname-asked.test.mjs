/**
 * hostname-asked.js: `normalizeHostname` and `normalizeAllowlist` for the
 * popup and the options page, which do not carry the public-suffix table.
 *
 * The one thing that matters is that a page gets the string it got when it
 * had the table: the popup shows it and allowlists by it, the options page
 * adds, lists and imports by it. So each function is run here against the
 * table-backed original, with the answers coming from the worker's own
 * answering code, over hosts on both sides of every kind of rule.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { normalizeAllowlistAsked, normalizeHostnameAsked } from './hostname-asked.js';
import { normalizeAllowlist, normalizeHostname } from './hostname.js';
import { isPublicSuffix } from './psl.js';
import { SUFFIX_QUESTION, answerSuffixQuestion, askSuffixes } from './suffix-answers.js';

/** An `ask` that goes through both ends of the message, and counts them. */
function worker() {
  const messages = [];
  const send = async (message) => {
    messages.push(message);
    assert.equal(message.type, SUFFIX_QUESTION);
    return JSON.parse(JSON.stringify(answerSuffixQuestion(JSON.parse(JSON.stringify(message.payload)), isPublicSuffix)));
  };
  return { ask: (hosts) => askSuffixes(hosts, send), messages };
}

function inputs() {
  const source = fs.readFileSync(fileURLToPath(new URL('./psl.js', import.meta.url)), 'utf8');
  const block = (name) => new RegExp(`const ${name} = \`\\n([^\`]*)\\n\`;`).exec(source)[1].split('\n');
  const rules = [...block('PUBLIC_SUFFIX_DATA').filter((_, i) => i % 17 === 0), ...block('WILDCARD_SUFFIX_DATA'),
    ...block('SUFFIX_EXCEPTION_DATA'), ...block('WILDCARD_SUFFIX_DATA').map((base) => `any.${base}`)];
  return [
    'www.example.com', 'https://WWW.Example.com:8443/a?b#c', 'www.co.uk', 'www.bbc.co.uk', 'www.ck', 'www.www.ck',
    'www.www.example.com', 'www.www.www.example.com', 'www.com', 'www', 'example.com', 'EXAMPLE.com', '', '   ', null,
    undefined, 42, {}, 'user@www.example.org', '//www.example.net/x', 'www.github.io', 'www.user.github.io',
    'www.localhost', 'www.192.168.1.1', '.www.example.com.', 'a b', 'http://', 'www.exa mple.com', 'localhost:3000',
    ...rules.flatMap((rule) => [rule, `www.${rule}`, `www.name.${rule}`, `WWW.${rule.toUpperCase()}.`]),
  ];
}

test('normalizeHostnameAsked resolves to what normalizeHostname returns, input for input', async () => {
  const all = inputs();
  assert.ok(all.length > 1500, `${all.length} inputs`);
  const { ask, messages } = worker();
  let asked = 0;
  for (const input of all) {
    const before = messages.length;
    assert.equal(await normalizeHostnameAsked(input, ask), normalizeHostname(input),
      typeof input === 'string' ? JSON.stringify(input) : String(input));
    assert.ok(messages.length - before <= 1, 'at most one message a name');
    asked += messages.length - before;
  }
  assert.ok(asked > 1000, `${asked} of them needed the table`);
});

test('a name without a www. label costs no message', async () => {
  const never = () => { throw new Error('asked the worker'); };
  for (const input of ['example.com', 'https://news.example.co.uk/story', 'co.uk', 'www', 'www.com', 'wwwexample.com', '', null]) {
    assert.equal(await normalizeHostnameAsked(input, never), normalizeHostname(input));
  }
});

test('normalizeAllowlistAsked resolves to what normalizeAllowlist returns, in one message a list', async () => {
  const all = inputs();
  const lists = [all, [...all].reverse(), all.filter((_, i) => i % 5 === 0),
    ['www.example.com', 'example.com', 'EXAMPLE.com', 'https://www.example.com/x', '', null, 'b.example', 'www.co.uk', 'co.uk']];
  for (const list of lists) {
    const { ask, messages } = worker();
    assert.deepEqual(await normalizeAllowlistAsked(list, ask), normalizeAllowlist(list));
    assert.ok(messages.length >= 1 && messages.length <= 2, `${messages.length} message(s) for ${list.length} entries`);
  }
  // What the worker sends the options page: its own, already canonical list.
  const never = () => { throw new Error('asked the worker'); };
  assert.deepEqual(await normalizeAllowlistAsked(['example.com', 'bank.example', 'example.com'], never), ['example.com', 'bank.example']);
  for (const notAList of [null, undefined, 'www.example.com', {}, 7]) {
    assert.deepEqual(await normalizeAllowlistAsked(notAList, never), normalizeAllowlist(notAList));
  }
});

test('no answer is a rejection, never a name', async () => {
  const silent = async () => { throw new Error('ARE_PUBLIC_SUFFIXES: the worker gave no public-suffix answer'); };
  await assert.rejects(normalizeHostnameAsked('www.example.com', silent), /no public-suffix answer/);
  await assert.rejects(normalizeAllowlistAsked(['example.com', 'www.example.org'], silent), /no public-suffix answer/);
  // Where the table is not needed, a worker that is gone changes nothing.
  assert.equal(await normalizeHostnameAsked('example.com', silent), 'example.com');
});

test('hostname-asked.js does not import the table, or the module that does', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('./hostname-asked.js', import.meta.url)), 'utf8');
  const imported = [...source.matchAll(/^import\s.*?from\s+'([^']+)';$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(imported, ['./hostname-core.js', './suffix-answers.js']);
});
