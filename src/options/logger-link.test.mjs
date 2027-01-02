/**
 * logger-link.js — the options page's end of the logger (`quietStats`).
 * The worker's end is tested with this module in
 * tests/sw-harness/sw-quiet-stats.test.mjs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createLoggerLink } from './logger-link.js';

function harness({ callFails = false, subscribed = true } = {}) {
  const listeners = new Set();
  const log = [];
  const runtime = {
    id: 'ext-id',
    onMessage: {
      addListener: (fn) => { listeners.add(fn); log.push('listen'); },
      removeListener: (fn) => { listeners.delete(fn); log.push('unlisten'); },
    },
  };
  const call = async (type, payload) => {
    log.push(`${type} ${payload.id}`);
    if (callFails) throw new Error('no response from service worker');
    return type === 'LOGGER_SUBSCRIBE' ? { ok: true, subscribed } : { ok: true };
  };
  const rows = [];
  const deliver = (message, sender) => {
    const answers = [];
    for (const fn of listeners) fn(message, sender, (answer) => answers.push(answer));
    return answers;
  };
  return { runtime, call, rows, log, listeners, deliver };
}
const fromWorker = { id: 'ext-id', url: 'chrome-extension://ext-id/' };

test('start listens before it tells the worker, and resolves when the worker does not answer', async () => {
  const h = harness({ callFails: true });
  const link = createLoggerLink({ ...h, onEvent: (row) => h.rows.push(row), id: 'page-1' });
  await link.start();
  assert.deepEqual(h.log, ['listen', 'LOGGER_SUBSCRIBE page-1']);
  await link.start();
  assert.deepEqual(h.log, ['listen', 'LOGGER_SUBSCRIBE page-1', 'LOGGER_SUBSCRIBE page-1'], 'a second start says hello again and listens once');
  assert.equal(h.listeners.size, 1);
});

test('an event from the worker is answered with the page id and shown', async () => {
  const h = harness();
  const link = createLoggerLink({ ...h, onEvent: (row) => h.rows.push(row), id: 'page-1' });
  await link.start();
  assert.deepEqual(h.deliver({ type: 'LOGGER_EVENT', payload: { url: 'a' } }, fromWorker), [{ logger: 'page-1' }]);
  assert.deepEqual(h.rows, [{ url: 'a' }]);
});

test('the answer goes out before the row is shown: a row that cannot be rendered is still answered', async () => {
  const h = harness();
  const link = createLoggerLink({ ...h, onEvent: () => { throw new Error('render failed'); }, id: 'page-1' });
  await link.start();
  const answers = [];
  assert.throws(() => {
    for (const fn of h.listeners) fn({ type: 'LOGGER_EVENT', payload: {} }, fromWorker, (a) => answers.push(a));
  }, /render failed/);
  assert.deepEqual(answers, [{ logger: 'page-1' }]);
});

test('nothing but the worker\'s own broadcast puts a row into the view, or gets an answer', async () => {
  const h = harness();
  const link = createLoggerLink({ ...h, onEvent: (row) => h.rows.push(row), id: 'page-1' });
  await link.start();
  const event = { type: 'LOGGER_EVENT', payload: { url: 'fake' } };
  assert.deepEqual(h.deliver(event, { id: 'another-extension' }), []);
  assert.deepEqual(h.deliver(event, { id: 'ext-id', tab: { id: 4 } }), [], 'a content script of ours is not the worker');
  assert.deepEqual(h.deliver(event, undefined), []);
  assert.deepEqual(h.deliver({ type: 'SOMETHING_ELSE' }, fromWorker), []);
  assert.deepEqual(h.rows, []);
});

test('a page the worker did not make a subscriber says nothing when it is hidden, closed or shown again', async () => {
  // With `quietStats` off the worker answers `subscribed: false`. A message
  // at any of these moments would start a worker that is asleep.
  for (const h of [harness({ subscribed: false }), harness({ callFails: true })]) {
    const link = createLoggerLink({ ...h, onEvent: (row) => h.rows.push(row), id: 'page-1' });
    await link.start();
    link.stop();
    await link.resume();
    link.stop();
    assert.deepEqual(h.log, ['listen', 'LOGGER_SUBSCRIBE page-1', 'unlisten', 'listen', 'unlisten']);
    // Shown again, it still takes the broadcasts the worker sends to everyone.
    await link.resume();
    assert.deepEqual(h.deliver({ type: 'LOGGER_EVENT', payload: { url: 'c' } }, fromWorker), [{ logger: 'page-1' }]);
  }
});

test('a subscriber says goodbye when it is hidden and hello again when it is shown', async () => {
  const h = harness();
  const link = createLoggerLink({ ...h, onEvent: (row) => h.rows.push(row), id: 'page-1' });
  await link.start();
  link.stop();
  await link.resume();
  assert.deepEqual(h.log, ['listen', 'LOGGER_SUBSCRIBE page-1', 'unlisten', 'LOGGER_UNSUBSCRIBE page-1', 'listen', 'LOGGER_SUBSCRIBE page-1']);
});

test('the options page says hello once its own start-up requests have been answered, and nothing on the way out but through the link', async () => {
  // The hello is the one thing this page sends that it did not send before
  // the flag existed, whatever the flag. It goes out at the end of `main()`,
  // behind four requests the worker has just answered: the worker is awake.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./options.js', import.meta.url), 'utf8');
  assert.match(source, /async function main\(\) \{\n  initNav\(\);\n  await Promise\.all\(\[\n    initFilterLists\(\),\n    initMyFilters\(\),\n    initAllowlist\(\),\n    initSettings\(\),\n  \]\);\n\n  \/\/ Initialize Logger\n  new LiveLogger\(\);\n\}/);
  for (const request of ['GET_ENABLED_RULESETS', 'GET_USER_FILTERS', 'GET_ALLOWLIST', 'GET_SETTINGS']) {
    assert.ok(source.includes(`await call('${request}')`), `the start-up request ${request} is awaited`);
  }
  assert.equal((source.match(/LOGGER_(UN)?SUBSCRIBE/g) || []).length, 0, 'the page itself names neither message: only logger-link.js sends them');
  assert.match(source, /addEventListener\('pagehide', \(\) => this\.link\.stop\(\)\)/);
  assert.match(source, /if \(event\.persisted\) void this\.link\.resume\(\);/);
  assert.doesNotMatch(source, /beforeunload/);
});

test('stop stops listening and says so once; start after it reads again', async () => {
  const h = harness();
  const link = createLoggerLink({ ...h, onEvent: (row) => h.rows.push(row), id: 'page-1' });
  await link.start();
  link.stop();
  link.stop();
  assert.deepEqual(h.log, ['listen', 'LOGGER_SUBSCRIBE page-1', 'unlisten', 'LOGGER_UNSUBSCRIBE page-1']);
  assert.deepEqual(h.deliver({ type: 'LOGGER_EVENT', payload: {} }, fromWorker), []);
  await link.start();
  assert.deepEqual(h.deliver({ type: 'LOGGER_EVENT', payload: { url: 'b' } }, fromWorker), [{ logger: 'page-1' }]);
});

test('a goodbye the worker never gets is not an unhandled rejection', async () => {
  const h = harness();
  const link = createLoggerLink({ ...h, onEvent: () => {}, id: 'page-1' });
  await link.start();
  h.call = null;
  const unhandled = [];
  const on = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', on);
  const failing = createLoggerLink({
    runtime: h.runtime, onEvent: () => {}, id: 'page-2',
    call: async (type) => { if (type === 'LOGGER_UNSUBSCRIBE') throw new Error('context invalidated'); return { ok: true }; },
  });
  await failing.start();
  failing.stop();
  await new Promise((resolve) => setTimeout(resolve, 5));
  process.off('unhandledRejection', on);
  assert.deepEqual(unhandled, []);
});

test('each page has an id of its own that the worker accepts', () => {
  const h = harness();
  const a = createLoggerLink({ ...h, onEvent: () => {} });
  const b = createLoggerLink({ ...h, onEvent: () => {} });
  assert.notEqual(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]{24}$/);
});
