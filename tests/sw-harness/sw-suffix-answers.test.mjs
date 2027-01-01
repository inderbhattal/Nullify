/**
 * ARE_PUBLIC_SUFFIXES: the worker answers public-suffix questions for code
 * that does not carry the table (src/shared/suffix-answers.js).
 *
 * The table is 84 KB of source and the worker has it. The content script (for
 * the element picker), the popup and the options page each carried a copy to
 * ask it a handful of questions. With this message they can ask the worker
 * instead, so what the worker answers has to be exactly what their own copy
 * answers: the table's `isPublicSuffix`, host for host. That is checked here
 * through the real message bus and the real asking side, for a content-script
 * sender and for an extension page.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { drainTicks, loadServiceWorker, trackSettled } from './sw-loader.mjs';
import { isPublicSuffix } from '../../src/shared/psl.js';
import { hostnameOf, uniqueHostnames, withoutWww } from '../../src/shared/hostname-core.js';
import { normalizeAllowlist, normalizeHostname } from '../../src/shared/hostname.js';
import {
  SUFFIX_QUESTION, SUFFIX_QUESTION_MAX_HOSTS, askSuffixes, withSuffixAnswers,
} from '../../src/shared/suffix-answers.js';

const contentScriptSender = (tabId = 7, url = 'https://news.example/story') => ({ url, tab: { id: tabId, url }, frameId: 0 });
const OPTIONS_PAGE = { url: 'chrome-extension://nullify-test-id/src/options/options.html' };

/** The asking side, over the harness's message bus. */
const askAs = (chrome, sender) => (hosts) => askSuffixes(hosts, (message) => chrome.runtime.sendMessage(message, sender));

/** Every rule of the table, read out of psl.js: it does not export them. */
function tableRules() {
  const source = fs.readFileSync(fileURLToPath(new URL('../../src/shared/psl.js', import.meta.url)), 'utf8');
  const block = (name) => new RegExp(`const ${name} = \`\\n([^\`]*)\\n\`;`).exec(source)[1].split('\n');
  return { suffixes: block('PUBLIC_SUFFIX_DATA'), wildcards: block('WILDCARD_SUFFIX_DATA'), exceptions: block('SUFFIX_EXCEPTION_DATA') };
}

/** Hosts on both sides of every kind of rule the table has. */
function hosts() {
  const { suffixes, wildcards, exceptions } = tableRules();
  const sampled = suffixes.filter((_, i) => i % 9 === 0);
  return [
    ...sampled, ...sampled.map((suffix) => `name.${suffix}`),
    ...wildcards, ...wildcards.map((base) => `any.${base}`), ...wildcards.map((base) => `deep.any.${base}`),
    ...exceptions, ...exceptions.map((name) => `below.${name}`),
    '', ' ', '.', 'CO.UK', 'Co.Uk.', ' co.uk ', '.co.uk', 'localhost', 'intranet', 'unknown-tld-nullify',
    '192.168.1.1', '1', '[::1]', 'xn--bcher-kva.example', 'a..b', 'www.co.uk', 'www.example.com', 'ex ample.com',
    'a'.repeat(300), `${'a.'.repeat(200)}co.uk`,
  ];
}

test('a content script gets the table\'s own answer for every host it asks about', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const asked = hosts();
  assert.ok(asked.length > 1500, `${asked.length} hosts`);

  const answers = await askAs(chrome, contentScriptSender())(asked);

  let yes = 0;
  for (const host of asked) {
    assert.equal(answers.get(host), isPublicSuffix(host), JSON.stringify(host.slice(0, 80)));
    if (answers.get(host)) yes += 1;
  }
  assert.ok(yes > 700 && asked.length - yes > 700, `${yes} suffixes and ${asked.length - yes} names: both answers are exercised`);
  hooks.cancelPendingStatsPersistForTest();
});

test('the popup and the options page get the same', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const asked = hosts();
  const fromPage = await askAs(chrome, OPTIONS_PAGE)(asked);
  const fromContent = await askAs(chrome, contentScriptSender())(asked);
  assert.deepEqual([...fromPage], [...fromContent]);
  for (const host of asked) assert.equal(fromPage.get(host), isPublicSuffix(host));
  hooks.cancelPendingStatsPersistForTest();
});

test('a page that normalizes through the worker gets what normalizeHostname gives where the table is', async () => {
  // The popup's and the options page's whole use of the table: the `www.`
  // rule. Run without a table on this side, with the worker's answers.
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const { suffixes, wildcards, exceptions } = tableRules();
  const inputs = [
    'www.example.com', 'https://WWW.Example.com:8443/a?b#c', 'www.co.uk', 'www.bbc.co.uk', 'www.ck', 'www.www.ck',
    'www.www.example.com', 'www.com', 'www', 'example.com', '', '   ', null, 42, 'user@www.example.org', '//www.example.net/x',
    'www.github.io', 'www.user.github.io', 'www.localhost', 'www.192.168.1.1', '.www.example.com.',
    ...suffixes.filter((_, i) => i % 40 === 0).flatMap((suffix) => [`www.${suffix}`, `www.name.${suffix}`]),
    ...wildcards.flatMap((base) => [`www.${base}`, `www.any.${base}`, `www.deep.any.${base}`]),
    ...exceptions.flatMap((name) => [name, `www.${name}`]),
  ];
  const ask = askAs(chrome, OPTIONS_PAGE);

  for (const input of inputs) {
    const asked = await withSuffixAnswers((isSuffix) => withoutWww(hostnameOf(input), isSuffix), ask);
    assert.equal(asked, normalizeHostname(input), JSON.stringify(input));
  }
  const list = await withSuffixAnswers(
    (isSuffix) => uniqueHostnames(inputs.map((input) => withoutWww(hostnameOf(input), isSuffix))), ask);
  assert.deepEqual(list, normalizeAllowlist(inputs));
  hooks.cancelPendingStatsPersistForTest();
});

test('the answer is computed, not looked up anywhere: no Chrome API is called for it', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  await drainTicks(20);
  const before = chrome.calls.length;
  await askAs(chrome, contentScriptSender())(['co.uk', 'example.com']);
  await drainTicks(20);
  const made = chrome.calls.entries.slice(before).map((call) => call.api);
  assert.deepEqual(made, ['runtime.sendMessage'], 'the question itself, and nothing the worker did to answer it');
  hooks.cancelPendingStatsPersistForTest();
});

test('a worker that has only just been woken answers at once: the table needs no start-up', async () => {
  // The picker asks when it is opened, and the worker may have been asleep.
  // Nothing in the answer comes from storage, so it must not queue behind the
  // caches the page-critical messages wait for.
  const { chrome, hooks, releaseCold } = await loadServiceWorker({ cold: true });
  const ready = trackSettled(hooks.whenCriticalReady());
  await drainTicks(5);
  assert.equal(ready.settled, false, 'precondition: the worker is still cold');

  // Not awaited before the check: a question that had to wait for the critical
  // caches would never be answered here, and the test would hang, not fail.
  let answers = null;
  const asked = askAs(chrome, contentScriptSender())(['co.uk', 'example.co.uk']).then((map) => { answers = map; });
  await drainTicks(50);
  assert.ok(answers, 'answered within fifty turns of the event loop, by a worker that is still starting');
  assert.deepEqual([...answers], [['co.uk', true], ['example.co.uk', false]]);
  assert.equal(ready.settled, false, 'and it answered while it still was');
  await asked;

  releaseCold();
  await hooks.whenCriticalReady();
  await hooks.whenBackgroundSetupDone();
  hooks.cancelPendingStatsPersistForTest();
});

test('a question that is not a list of strings within the limit is refused, whoever asks', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const tooMany = Array.from({ length: SUFFIX_QUESTION_MAX_HOSTS + 1 }, (_, i) => `h${i}.example`);
  for (const sender of [contentScriptSender(), OPTIONS_PAGE]) {
    for (const payload of [undefined, null, {}, { hosts: 'co.uk' }, { hosts: ['co.uk', 7] }, { hosts: [null] }, { hosts: tooMany }]) {
      const reply = await chrome.runtime.sendMessage({ type: SUFFIX_QUESTION, payload }, sender);
      assert.match(String(reply?.error ?? ''), /ARE_PUBLIC_SUFFIXES/, JSON.stringify(payload)?.slice(0, 60));
      assert.equal(reply.answers, undefined);
    }
  }
  const atTheLimit = await chrome.runtime.sendMessage(
    { type: SUFFIX_QUESTION, payload: { hosts: tooMany.slice(1) } }, contentScriptSender());
  assert.equal(atTheLimit.answers.length, SUFFIX_QUESTION_MAX_HOSTS);
  hooks.cancelPendingStatsPersistForTest();
});

test('the reply is the answers and nothing else', async () => {
  // It goes to a renderer. It must say nothing about the user: no allowlist,
  // no settings, nothing but what the public list says about the hosts asked.
  const { chrome, hooks } = await loadServiceWorker({
    awaitReady: true,
    seed: { allowlist: ['secret-bank.example'] },
  });
  const reply = await chrome.runtime.sendMessage(
    { type: SUFFIX_QUESTION, payload: { hosts: ['secret-bank.example', 'example', 'co.uk'] } }, contentScriptSender());
  assert.deepEqual(reply, { answers: [false, isPublicSuffix('example'), true] });
  hooks.cancelPendingStatsPersistForTest();
});

test('the worker keeps its own table: its allowlist and its gate answer as they did', async () => {
  // Didn't re-break. The worker's normalizer and validator are the ones that
  // carry the table, and they are what every page-side answer ends up at.
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const refused = await chrome.runtime.sendMessage({ type: 'ALLOW_SITE', payload: { domain: 'www.co.uk.' } }, OPTIONS_PAGE);
  assert.equal(refused.ok, true, 'www.co.uk is a site: the label is kept because co.uk is a suffix');
  assert.deepEqual(refused.allowlist, ['www.co.uk']);
  const suffix = await chrome.runtime.sendMessage({ type: 'ALLOW_SITE', payload: { domain: 'co.uk' } }, OPTIONS_PAGE);
  assert.equal(suffix.ok, false);
  assert.deepEqual(suffix.rejected, ['co.uk']);
  const site = await chrome.runtime.sendMessage({ type: 'ALLOW_SITE', payload: { domain: 'https://www.example.com/x' } }, OPTIONS_PAGE);
  assert.deepEqual(site.allowlist, ['www.co.uk', 'example.com']);
  hooks.cancelPendingStatsPersistForTest();
});

// ---------------------------------------------------------------------------
// A host as long as a renderer likes
// ---------------------------------------------------------------------------
// The worker is one thread for every tab. Before the limit, and before the
// dots at a name's ends were trimmed in linear time, one message of 1,000
// hosts of 20,000 dots each kept it busy for 237 seconds, and a page could
// make the element picker send such a host.
//
// The bounds below are wall-clock, because what is bounded is a regular
// expression's backtracking and there is nothing to count. Each is set a long
// way from both sides: the work takes a fraction of a second when it is linear
// (most of it the harness copying megabytes of message), and ran for tens of
// seconds to minutes when it was not.

/** Milliseconds `fn` takes to settle. */
async function timed(fn) {
  const started = process.hrtime.bigint();
  const value = await fn();
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value };
}

test('a message of 1,000 hosts of 20,000 dots each is answered "no" a thousand times, and promptly', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const hosts = Array.from({ length: 1000 }, (_, i) => `a${'.'.repeat(20_000)}${i}`);
  const { ms, value: reply } = await timed(() => chrome.runtime.sendMessage(
    { type: SUFFIX_QUESTION, payload: { hosts } }, contentScriptSender()));
  assert.equal(reply.answers.length, 1000, 'not refused whole: each host is answered');
  assert.ok(reply.answers.every((answer) => answer === false));
  assert.ok(ms < 5000, `answered in ${ms.toFixed(0)} ms; it was 237,000`);
  hooks.cancelPendingStatsPersistForTest();
});

test('1,000 hosts at the limit, each a run of dots, are looked up in linear time', async () => {
  // 253 characters is short enough to be asked about, so these reach the
  // table: the trim itself has to be linear, limit or no limit.
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const hosts = Array.from({ length: 1000 }, (_, i) => `a${'.'.repeat(248)}${String(i).padStart(4, '0')}`);
  assert.ok(hosts.every((host) => host.length === 253));
  const { ms, value: reply } = await timed(() => chrome.runtime.sendMessage(
    { type: SUFFIX_QUESTION, payload: { hosts } }, contentScriptSender()));
  assert.deepEqual(reply.answers, hosts.map((host) => isPublicSuffix(host)));
  assert.ok(ms < 2000, `answered in ${ms.toFixed(0)} ms`);
  hooks.cancelPendingStatsPersistForTest();
});

test('one over-long host in a message does not fail the others', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const reply = await chrome.runtime.sendMessage(
    { type: SUFFIX_QUESTION, payload: { hosts: ['co.uk', `www.${'a'.repeat(300)}.example`, 'example.com', `${'a'.repeat(300)}.ck`] } },
    OPTIONS_PAGE);
  assert.deepEqual(reply, { answers: [true, false, false, false] });
  hooks.cancelPendingStatsPersistForTest();
});
