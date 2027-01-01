/**
 * A hostname as long as a renderer likes, in the two messages through which a
 * renderer's string reaches the worker's hostname normalizers.
 *
 * GET_INIT_DATA carries the hostname a frame claims, which is all the worker
 * has for a frame without a URL of its own. APPEND_USER_FILTER carries a rule
 * line whose `||` host the page chose. Both went through
 * `.replace(/^\.+|\.+$/g, '')`, which is quadratic in a run of dots that is
 * not at an end: 871 ms for a claimed hostname of 40,000 dots, 1.7 s for such
 * a line, on the one thread that serves every tab. The trim is linear now
 * (src/shared/hostname-linear.test.mjs), and each message has one line of
 * limit where the string comes in: a name longer than a hostname can be, 253
 * characters, is no hostname. No document is served from one, so no outcome
 * changes for a real page.
 *
 * The time bounds are wall-clock, because what is bounded is a regular
 * expression's backtracking and there is nothing to count. Each is a long way
 * from both sides: milliseconds when the work is linear, tens of seconds when
 * it was not.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';

const contentScriptSender = (tabId = 7, url = 'https://news.example/story') => ({ url, tab: { id: tabId, url }, frameId: 0 });

/** Milliseconds `fn` takes to settle. */
async function timed(fn) {
  const started = process.hrtime.bigint();
  const value = await fn();
  return { ms: Number(process.hrtime.bigint() - started) / 1e6, value };
}

test('a frame that claims a hostname longer than a hostname can be is a frame with no host, and is answered promptly', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true, seed: { allowlist: ['example.com'] } });

  // The name every lookup is made with. Checked here and not only through the
  // message: a lookup walks a name label by label, so a worker that let a
  // long one through would not fail the checks below, it would never reach
  // them.
  const huge = `a${'.'.repeat(200_000)}a`;
  const { ms: resolved, value: name } = await timed(async () => hooks.ruleLookupHostname(huge));
  assert.equal(name, '', 'no document is served from such a name: it is no hostname');
  assert.ok(resolved < 1000, `resolved in ${resolved.toFixed(0)} ms; the trim alone took about 22,000 for this name`);
  assert.equal(hooks.ruleLookupHostname(`${'a.'.repeat(127)}example`), '', '261 characters');
  const at253 = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.com`;
  assert.equal(hooks.ruleLookupHostname(at253), at253, '253 characters is a hostname');
  assert.equal(hooks.ruleLookupHostname('WWW.Example.com.'), 'www.example.com', 'and a real one is what it was');

  // A frame without a URL of its own: the worker has only the name it claims.
  const blankFrame = { url: 'about:blank', tab: { id: 7, url: 'https://news.example/' }, frameId: 3 };
  const init = (hostname) => chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname } }, blankFrame);

  const { ms, value: reply } = await timed(() => init(`a${'.'.repeat(300)}a`));
  assert.ok(ms < 3000, `answered in ${ms.toFixed(0)} ms`);
  assert.equal(reply.error, undefined);
  assert.deepEqual(reply, await init(''), 'the reply a frame with no host gets');

  // Didn't re-break: a real name such a frame claims is still the name looked up.
  assert.equal(reply.isAllowed, false);
  assert.equal((await init('example.com')).isAllowed, true, 'the allowlisted site is recognised by the name claimed');
  assert.equal((await init(at253)).error, undefined);
  hooks.cancelPendingStatsPersistForTest();
});

test('a picker line whose host is longer than a hostname can be is refused, and promptly', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const gate = hooks.isPickerSafeUserFilterLine;
  const line = `||a${'.'.repeat(200_000)}a^$image,domain=example.com`;
  const { ms, value: reply } = await timed(() => chrome.runtime.sendMessage(
    { type: 'APPEND_USER_FILTER', payload: { line } }, contentScriptSender()));
  // It used to take seconds and then answer `ok: true`.
  assert.match(String(reply.error), /cannot be added from the page picker/);
  assert.ok(ms < 3000, `refused in ${ms.toFixed(0)} ms`);
  assert.equal(chrome.storage.local._data().userFilters ?? '', '', 'and nothing was stored');

  // The limit is a hostname's own: 253 characters pass, 254 do not, for the
  // host that is blocked, for the site a block is scoped to, and for a hide's.
  const label = (n) => 'a'.repeat(n);
  const at253 = `${label(63)}.${label(63)}.${label(63)}.${label(57)}.com`;
  const at254 = `${label(63)}.${label(63)}.${label(63)}.${label(58)}.com`;
  assert.deepEqual([at253.length, at254.length], [253, 254]);
  assert.equal(gate(`||${at253}^$image,domain=example.com`), true);
  assert.equal(gate(`||${at254}^$image,domain=example.com`), false);
  assert.equal(gate(`||ads.example^$image,domain=${at253}`), true);
  assert.equal(gate(`||ads.example^$image,domain=${at254}`), false);
  assert.equal(gate(`${at253}##.ad`), true);
  assert.equal(gate(`${at254}##.ad`), false);
  // A run of dots short enough to be a host is judged as it was.
  assert.equal(gate(`||a${'.'.repeat(40)}a^$image,domain=example.com`), true);
  assert.equal(gate('||lan...^$image,domain=example.com'), false, 'a single label, its trailing dots aside');
  hooks.cancelPendingStatsPersistForTest();
});
