/**
 * `quietStats` — statistics without a Chrome call per matched request.
 *
 * On an unpacked install every matched network rule reaches the worker's
 * `onRuleMatchedDebug` listener, and each blocked request used to cost four
 * Chrome calls: the badge text, the badge colour, a write of every tab's
 * counters to storage.session and a broadcast to the logger. These tests pin
 * both sides of the flag:
 *
 *   - off, the calls are the ones made before, in the same order with the
 *     same arguments;
 *   - on, a burst costs a few calls, and the three things the old calls were
 *     for still hold: the session copy survives a stopped worker (and what it
 *     can lose is bounded), the badge is right after a restart, on another
 *     tab, after a navigation and after a tab closed, and a logger misses
 *     nothing from the moment it subscribes, while a logger that went away
 *     without saying so stops costing anything after one event.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createLoggerLink } from '../../src/options/logger-link.js';
import { loadServiceWorker, waitFor } from './sw-loader.mjs';

const STATS_KEY = 'nullify:inFlightStats';
const PAGES_KEY = 'nullify:loggerPages';
const RED = '#E74C3C';
// The pause the worker is given in these tests (250 ms as shipped).
const INTERVAL = 15;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pastThePause = () => sleep(INTERVAL * 4);

/**
 * A worker. `quiet` stores the flag on. `seenBefore` says that the last worker
 * start already found it on, which is every start but the first after the
 * flag was switched: without it the worker does not believe a record it finds
 * (the tests about switching the flag say `seenBefore: false`).
 */
async function boot({ quiet = true, seenBefore = quiet, stub = null, idb = null, seed = {}, awaitReady = true } = {}) {
  const w = await loadServiceWorker({
    stub, idb, awaitReady,
    seed: {
      ...(quiet ? { featureFlags: { quietStats: true } } : {}),
      ...(seenBefore ? { flagsSeen: { quietStats: true } } : {}),
      ...seed,
    },
  });
  w.hooks.CONFIG.STATS_QUIET_INTERVAL_MS = INTERVAL;
  if (awaitReady) {
    await sleep(5); // the start's own badge refresh and statistics write-back
    // The start set each open tab's badge and began that tab's pause at the
    // shipped length, before the line above could shorten it. End those.
    w.hooks.cancelPendingStatsPersistForTest();
  }
  return w;
}

function retire(w) {
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
}

const match = (chrome, tabId, i = 0, { ruleId = 1000 + (i % 50), rulesetId = 'easylist' } = {}) =>
  chrome.declarativeNetRequest.onRuleMatchedDebug._fire({
    request: { tabId, url: `https://ads.example-cdn.net/pixel/${i}.gif?u=1`, method: 'GET', type: 'image' },
    rule: { ruleId, rulesetId },
  });

/** The calls the statistics path makes, in order, as short strings. */
function statsCalls(chrome) {
  const out = [];
  for (const call of chrome.calls.entries) {
    if (call.api === 'action.setBadgeText') out.push(`text ${JSON.stringify(call.text)} tab ${call.tabId}`);
    else if (call.api === 'action.setBadgeBackgroundColor') out.push(`colour ${call.color} tab ${call.tabId}`);
    else if (call.api === 'storage.set' && call.area === 'session' && STATS_KEY in call.entries) out.push('session copy');
    else if (call.api === 'storage.set' && call.area === 'session' && PAGES_KEY in call.entries) out.push(`pages ${JSON.stringify(call.entries[PAGES_KEY])}`);
    else if (call.api === 'storage.get' && call.area === 'session' && [].concat(call.keys).includes(PAGES_KEY)) out.push('read pages');
    else if (call.api === 'runtime.sendMessage' && call.message?.type === 'LOGGER_EVENT') out.push(`broadcast ${call.message.payload.type}`);
  }
  return out;
}
const count = (list, prefix) => list.filter((entry) => entry.startsWith(prefix)).length;
const sessionCopy = (chrome) => chrome.storage.session._data()[STATS_KEY];

/**
 * A logger page: the options page's own module, on a runtime whose listener
 * the test can take away to play a page that vanished without a goodbye.
 */
function loggerPage(chrome, id) {
  const rows = [];
  let listener = null;
  const runtime = {
    id: chrome.runtime.id,
    onMessage: {
      addListener: (fn) => { listener = fn; chrome.runtime.onMessage.addListener(fn); },
      removeListener: (fn) => { chrome.runtime.onMessage.removeListener(fn); listener = null; },
    },
  };
  const call = async (type, payload) => {
    const answer = await chrome.runtime.sendMessage({ type, payload });
    if (answer?.error) throw new Error(answer.error);
    return answer;
  };
  const link = createLoggerLink({ runtime, call, onEvent: (row) => rows.push(row), id });
  return {
    rows, link,
    urls: () => rows.map((row) => row.url),
    /** Gone without a word: a crash, a discarded tab. */
    vanish: () => { if (listener) chrome.runtime.onMessage.removeListener(listener); },
    /**
     * The stub keeps one listener list for the worker and for every page, and
     * retiring a worker empties it. The page is another process and is still
     * there: put its listener back.
     */
    outlive: () => { if (listener) chrome.runtime.onMessage.addListener(listener); },
  };
}

// ---------------------------------------------------------------------------
// Flag off: the calls made before
// ---------------------------------------------------------------------------

test('flag off: each blocked request makes the four calls it always made, and an allowed one the broadcast', async () => {
  const w = await boot({ quiet: false });
  w.chrome.calls.clear();

  match(w.chrome, 7, 1);
  match(w.chrome, 7, 2);
  match(w.chrome, 8, 3);
  match(w.chrome, 7, 4, { ruleId: 1_000_001 }); // an exception rule: allowed
  await sleep(5);

  assert.deepEqual(statsCalls(w.chrome), [
    'text "1" tab 7', `colour ${RED} tab 7`, 'session copy', 'broadcast network',
    'text "2" tab 7', `colour ${RED} tab 7`, 'session copy', 'broadcast network',
    'text "1" tab 8', `colour ${RED} tab 8`, 'session copy', 'broadcast network',
    'broadcast network',
  ]);
  const rows = w.chrome.calls.entries.filter((c) => c.message?.type === 'LOGGER_EVENT').map((c) => c.message.payload);
  assert.deepEqual(rows.map((row) => row.action), ['block', 'block', 'block', 'allow']);
  assert.deepEqual(Object.keys(rows[0]).sort(),
    ['action', 'entity', 'isTracker', 'method', 'resourceType', 'ruleId', 'rulesetId', 'timestamp', 'type', 'url']);
  retire(w);
});

test('flag off: the page\'s hello is answered "not a subscriber" without a Chrome call, and the page then says nothing more', async () => {
  const w = await boot({ quiet: false });
  const page = loggerPage(w.chrome, 'page-a');
  w.chrome.calls.clear();

  await page.link.start();
  assert.deepEqual(w.chrome.calls.entries.map((c) => `${c.api} ${c.message?.type}`), ['runtime.sendMessage LOGGER_SUBSCRIBE'],
    'the only call is the page\'s own message: the worker made none to answer it');
  const answer = await w.chrome.runtime.sendMessage({ type: 'LOGGER_SUBSCRIBE', payload: { id: 'page-a' } });
  assert.deepEqual(answer, { ok: true, subscribed: false });

  // Hidden, closed, shown again: at any of these the worker may be asleep,
  // and a message would start it. The page sends none.
  w.chrome.calls.clear();
  page.link.stop();
  await page.link.resume();
  page.link.stop();
  await sleep(5);
  assert.deepEqual(w.chrome.calls.entries.map((c) => `${c.api} ${c.message?.type}`), []);
  assert.equal(w.chrome.storage.session._data()[PAGES_KEY], undefined);
  assert.equal(w.chrome.storage.local._data().flagsSeen, undefined, 'and nothing is noted about a flag nobody stored');

  // With nobody subscribed the worker broadcasts all the same, as it always did.
  await page.link.resume();
  match(w.chrome, 7, 1);
  await sleep(5);
  assert.equal(count(statsCalls(w.chrome), 'broadcast'), 1);
  assert.equal(page.rows.length, 1);
  assert.equal(w.hooks.loggerStateForTest().rowsBuilt, 0, 'the paced path was not entered');
  retire(w);
});

test('flags never stored: a worker start removes nothing and notes nothing for the record flags', async () => {
  const w = await boot({ quiet: false });
  const mine = w.chrome.calls.entries.filter((c) => c.api === 'storage.remove'
    || (c.api === 'storage.set' && 'flagsSeen' in c.entries));
  assert.deepEqual(mine, []);
  assert.deepEqual(w.hooks.recordFlagsForTest().seen, {});
  retire(w);

  // The next worker the same.
  const next = await boot({ quiet: false, stub: w.chrome, idb: w.idb });
  assert.deepEqual(next.chrome.calls.entries.filter((c) => c.api === 'storage.remove'), []);
  retire(next);
});

// ---------------------------------------------------------------------------
// Flag on: what a burst costs
// ---------------------------------------------------------------------------

test('flag on: a hundred blocked requests in a burst cost two badge updates, one colour, one session write and no broadcast', async () => {
  const w = await boot();
  // The first matched request of a browser session asks whether a logger is
  // open (the next test); this one measures every burst after that.
  match(w.chrome, 7, 0);
  await pastThePause();
  w.chrome.calls.clear();
  const builtBefore = w.hooks.loggerStateForTest().rowsBuilt;

  for (let i = 1; i <= 100; i++) match(w.chrome, 7, i);
  await pastThePause();

  assert.deepEqual(statsCalls(w.chrome), ['text "2" tab 7', 'text "101" tab 7', 'session copy']);
  assert.equal(w.hooks.loggerStateForTest().rowsBuilt, builtBefore, 'no logger row was worked out');
  assert.equal(sessionCopy(w.chrome).tabStats[7].blocked, 101);
  assert.equal(w.chrome.action._shown(7).text, '101');
  assert.equal(w.chrome.action._shown(7).color, RED);
  retire(w);
});

test('flag on: the first matched request of a browser session asks once whether a logger is open', async () => {
  const w = await boot();
  w.chrome.calls.clear();

  for (let i = 1; i <= 5; i++) match(w.chrome, 7, i);
  await pastThePause();

  const calls = statsCalls(w.chrome);
  assert.equal(count(calls, 'read pages'), 1, 'the record is read once');
  assert.equal(count(calls, 'broadcast'), 1, 'one event goes out as the question');
  assert.deepEqual(calls.filter((c) => c.startsWith('pages')), ['pages []'], 'and its silence is put on record');
  assert.equal(count(calls, `colour ${RED} tab undefined`), 1, 'the colour is set once, for every tab');
  assert.equal(w.hooks.loggerStateForTest().rowsBuilt, 1, 'the four held behind the question were dropped unbuilt');

  // The worker that comes next in the same browser session does not ask again.
  retire(w);
  const next = await boot({ stub: w.chrome, idb: w.idb });
  next.chrome.calls.clear();
  for (let i = 1; i <= 5; i++) match(next.chrome, 7, i);
  await pastThePause();
  assert.equal(count(statsCalls(next.chrome), 'broadcast'), 0);
  assert.equal(next.hooks.loggerStateForTest().rowsBuilt, 0);
  retire(next);
});

// ---------------------------------------------------------------------------
// The session copy: what a stopped worker keeps, and what it can lose
// ---------------------------------------------------------------------------

test('flag on: a worker stopped after the pause has lost nothing, with storage.local never written', async () => {
  const w = await boot();
  for (let i = 1; i <= 6; i++) match(w.chrome, 7, i);
  await pastThePause();
  retire(w); // the debounced write to storage.local never happens
  assert.equal(w.chrome.storage.local._data().tabStats?.[7], undefined, 'precondition: nothing on disk');

  const next = await boot({ stub: w.chrome, idb: w.idb });
  assert.equal(next.hooks.tabStats.get(7)?.blocked, 6);
  assert.equal(next.hooks.getTotals().totalBlockedToday, 6);
  retire(next);
});

test('flag on: a worker stopped inside the pause loses the counts of that pause and nothing older', async () => {
  const w = await boot();
  for (let i = 1; i <= 6; i++) match(w.chrome, 7, i);
  await pastThePause(); // these six are in storage.session
  for (let i = 7; i <= 9; i++) match(w.chrome, 7, i);
  retire(w); // stopped before the pause that began with the seventh has ended

  const next = await boot({ stub: w.chrome, idb: w.idb });
  assert.equal(next.hooks.tabStats.get(7)?.blocked, 6, 'the three of the unfinished pause are gone, the six before are not');
  retire(next);
});

test('flag on: the session copy is written when the pause ends, not before, and once a pause while requests keep coming', async (t) => {
  const w = await boot();
  match(w.chrome, 7, 0);
  await pastThePause();
  // The worker's clock from here on is the test's: nothing below depends on
  // how fast this machine is.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turn = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };
  w.hooks.CONFIG.STATS_QUIET_INTERVAL_MS = 250;
  const written = () => sessionCopy(w.chrome).tabStats[7].blocked;

  match(w.chrome, 7, 1);
  match(w.chrome, 7, 2);
  t.mock.timers.tick(249);
  await turn();
  assert.equal(written(), 1, 'one millisecond before the pause ends nothing new is written');
  t.mock.timers.tick(1);
  await turn();
  assert.equal(written(), 3, 'at its end, everything up to then');

  // Requests that never stop: the copy moves every pause, it is not held back
  // until they do.
  let fired = 3;
  for (let pause = 1; pause <= 4; pause++) {
    for (let step = 0; step < 5; step++) {
      match(w.chrome, 7, ++fired);
      t.mock.timers.tick(50);
      await turn();
    }
    assert.equal(written(), fired, `pause ${pause}: the write made when it ended carries what had been counted by then`);
  }
  t.mock.timers.reset();
  retire(w);
});

test('flag on: the session copy is not written again while it holds what memory holds', async () => {
  const w = await boot();
  for (let i = 1; i <= 4; i++) match(w.chrome, 7, i);
  await pastThePause();
  w.chrome.calls.clear();

  await w.hooks.persistTabStats(); // the write to disk, which used to mirror as well
  assert.equal(count(statsCalls(w.chrome), 'session copy'), 0);
  assert.equal(w.chrome.storage.local._data().tabStats[7].blocked, 4, 'the disk copy was written');

  // A change made where nobody marks anything still reaches the copy: a closed tab.
  w.chrome.tabs.onRemoved._fire(7);
  await sleep(5);
  assert.equal(sessionCopy(w.chrome).tabStats[7], undefined, 'the closed tab is out of the session copy');
  retire(w);
});

test('flag on: a session write that is refused is made again', async () => {
  const w = await boot();
  match(w.chrome, 7, 0);
  await pastThePause();
  const refused = w.chrome.storage.session._failNextWrite((keys) => keys.includes(STATS_KEY));
  match(w.chrome, 7, 1);
  await pastThePause();
  assert.equal(refused(), true);
  assert.equal(sessionCopy(w.chrome).tabStats[7].blocked, 1, 'precondition: the second count is not in the copy');

  await w.hooks.persistTabStats();
  assert.equal(sessionCopy(w.chrome).tabStats[7].blocked, 2);
  retire(w);
});

// ---------------------------------------------------------------------------
// The badge
// ---------------------------------------------------------------------------

test('flag on: the badge is kept per tab, and the same text on another tab is still set', async () => {
  const w = await boot();
  match(w.chrome, 1, 0);
  match(w.chrome, 2, 1);
  await pastThePause();
  match(w.chrome, 1, 2);
  await pastThePause();

  assert.deepEqual(w.chrome.action._shown(1), { text: '2', color: RED });
  assert.deepEqual(w.chrome.action._shown(2), { text: '1', color: RED });
  const colours = w.chrome.calls.entries.filter((c) => c.api === 'action.setBadgeBackgroundColor');
  assert.deepEqual(colours.map((c) => [c.color, c.tabId]), [[RED, undefined]], 'one colour call, and it names no tab');
  retire(w);
});

test('flag on: after a navigation, which clears the tab\'s badge in Chrome, the badge is right again', async () => {
  const w = await boot();
  for (let i = 0; i < 1000; i++) match(w.chrome, 5, i);
  await pastThePause();
  assert.equal(w.chrome.action._shown(5).text, '999+');

  // The commit, as the browser does it: the tab's own badge is dropped, then
  // the worker hears of the commit. The worker's count is left alone here
  // (a commit it never saw the start of), so the text it wants is unchanged.
  w.chrome.action._tabNavigated(5);
  await w.hooks.handleCommitted({ tabId: 5, frameId: 0, url: 'https://example.org/next', documentId: 'doc-2' });
  assert.equal(w.chrome.action._shown(5).text, '', 'precondition: Chrome shows nothing on the tab');
  match(w.chrome, 5, 1000);
  await pastThePause();
  assert.deepEqual(w.chrome.action._shown(5), { text: '999+', color: RED }, 'a text the worker had already set is set again');

  // The usual order: before-navigate resets the count, the commit clears the badge.
  await w.hooks.handleBeforeNavigate({ tabId: 5, frameId: 0, url: 'https://example.org/third' });
  w.chrome.action._tabNavigated(5);
  await w.hooks.handleCommitted({ tabId: 5, frameId: 0, url: 'https://example.org/third', documentId: 'doc-3' });
  await pastThePause();
  assert.equal(w.chrome.action._shown(5).text, '');
  match(w.chrome, 5, 1);
  await pastThePause();
  assert.deepEqual(w.chrome.action._shown(5), { text: '1', color: RED });

  // A frame inside the page committing is not the tab navigating.
  w.chrome.calls.clear();
  await w.hooks.handleCommitted({ tabId: 5, frameId: 3, url: 'https://frames.example/', documentId: 'doc-4' });
  await pastThePause();
  assert.equal(count(statsCalls(w.chrome), 'text'), 0);
  retire(w);
});

test('flag on: a closed tab is forgotten, so a tab that comes with its id starts clean', async () => {
  const w = await boot();
  match(w.chrome, 9, 0);
  await pastThePause();
  assert.equal(w.chrome.action._shown(9).text, '1');

  w.chrome.tabs.onRemoved._fire(9);
  w.chrome.action._tabNavigated(9); // Chrome drops a closed tab's values too
  await sleep(5);
  match(w.chrome, 9, 1);
  await pastThePause();
  assert.deepEqual(w.chrome.action._shown(9), { text: '1', color: RED });
  retire(w);
});

test('flag on: a restarted worker puts every badge right from what it restored', async () => {
  const w = await boot();
  w.chrome.tabs._addTab({ id: 7, url: 'https://example.com/' });
  for (let i = 0; i < 3; i++) match(w.chrome, 7, i);
  await pastThePause();
  retire(w);

  // Say the tab's badge was lost with the worker (it is not, in Chrome: the
  // point is that the new worker does not assume anything).
  w.chrome.action._badges.clear();
  const next = await boot({ stub: w.chrome, idb: w.idb });
  await pastThePause();
  assert.deepEqual(next.chrome.action._shown(7), { text: '3', color: RED });
  match(next.chrome, 7, 3);
  await pastThePause();
  assert.equal(next.chrome.action._shown(7).text, '4');
  retire(next);
});

test('flag on: with the badge switched off the text is cleared once per tab and no colour is set', async () => {
  const w = await boot({ seed: { settings: { enabled: true, showBadge: false } } });
  w.chrome.calls.clear();
  for (let i = 0; i < 20; i++) match(w.chrome, 7, i);
  await pastThePause();
  const calls = statsCalls(w.chrome);
  assert.deepEqual(calls.filter((c) => c.startsWith('text') || c.startsWith('colour')), ['text "" tab 7']);
  retire(w);
});

// ---------------------------------------------------------------------------
// The logger
// ---------------------------------------------------------------------------

test('flag on: a logger that subscribes gets every event from then on, in order, network and cosmetic', async () => {
  const w = await boot();
  const page = loggerPage(w.chrome, 'page-a');
  match(w.chrome, 7, 0); // before it subscribed: not promised, and not sent
  await pastThePause();
  await page.link.start();
  assert.deepEqual(w.chrome.storage.session._data()[PAGES_KEY], ['page-a']);

  for (let i = 1; i <= 5; i++) match(w.chrome, 7, i);
  match(w.chrome, 7, 6, { ruleId: 1_000_001 });
  await w.chrome.runtime.sendMessage(
    { type: 'CONTENT_BLOCKED', payload: { count: 2, hostname: 'x.example', selector: '.ad' } },
    { url: 'https://x.example/', tab: { id: 7, url: 'https://x.example/' } },
  );
  await pastThePause();

  assert.deepEqual(page.rows.map((row) => row.type === 'network' ? `${row.action} ${row.url.match(/(\d+)\.gif/)[1]}` : `${row.type} ${row.selector}`),
    ['block 1', 'block 2', 'block 3', 'block 4', 'block 5', 'allow 6', 'cosmetic .ad']);
  assert.ok(page.rows.every((row) => Number.isFinite(row.timestamp)));
  retire(w);
});

test('flag on: the subscription outlives the worker, and the new worker\'s first events reach the logger', async () => {
  const w = await boot();
  const page = loggerPage(w.chrome, 'page-a');
  await page.link.start();
  retire(w);
  page.outlive();

  // Events from the first instant of the next worker: before it has read its
  // flags, while it reads the record, and after.
  const next = await boot({ stub: w.chrome, idb: w.idb, awaitReady: false });
  match(next.chrome, 7, 1);
  match(next.chrome, 7, 2);
  await next.hooks.whenCriticalReady();
  match(next.chrome, 7, 3);
  match(next.chrome, 7, 4);
  await next.hooks.whenBackgroundSetupDone();
  await pastThePause();
  match(next.chrome, 7, 5);
  await pastThePause();

  assert.deepEqual(page.urls().map((url) => url.match(/(\d+)\.gif/)[1]), ['1', '2', '3', '4', '5']);
  retire(next);
});

test('flag on: a logger that vanishes without a goodbye costs one event, then nothing', async () => {
  const w = await boot();
  const page = loggerPage(w.chrome, 'page-a');
  await page.link.start();
  match(w.chrome, 7, 1);
  await pastThePause();
  assert.equal(page.rows.length, 1);

  page.vanish();
  w.chrome.calls.clear();
  const built = w.hooks.loggerStateForTest().rowsBuilt;
  match(w.chrome, 7, 2);
  await pastThePause();
  for (let i = 3; i <= 102; i++) match(w.chrome, 7, i);
  await pastThePause();

  const calls = statsCalls(w.chrome);
  assert.equal(count(calls, 'broadcast'), 1, 'the one event nobody answered');
  assert.equal(w.hooks.loggerStateForTest().rowsBuilt, built + 1, 'and no row worked out after it');
  assert.deepEqual(calls.filter((c) => c.startsWith('pages')), ['pages []']);
  assert.deepEqual(w.hooks.loggerStateForTest().pages, []);
  retire(w);
});

test('flag on: no extension page open at all (Chrome rejects the send) ends the subscription the same way', async () => {
  const w = await boot({ seed: {} });
  await w.chrome.storage.session.set({ [PAGES_KEY]: ['gone'] });
  const send = w.chrome.runtime.sendMessage;
  w.chrome.runtime.sendMessage = async (message, ...rest) => {
    if (message?.type !== 'LOGGER_EVENT') return send(message, ...rest);
    w.chrome.calls.push({ api: 'runtime.sendMessage', message });
    throw new Error('Could not establish connection. Receiving end does not exist.');
  };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    w.chrome.calls.clear();
    for (let i = 1; i <= 10; i++) match(w.chrome, 7, i);
    await pastThePause();
    for (let i = 11; i <= 20; i++) match(w.chrome, 7, i);
    await pastThePause();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  const calls = statsCalls(w.chrome);
  // The record is read while the first burst arrives: its ten are held, then
  // sent to the page on record, and the first rejection ends it.
  assert.equal(count(calls, 'broadcast'), 10);
  assert.deepEqual(calls.filter((c) => c.startsWith('pages')), ['pages []']);
  assert.deepEqual(w.hooks.loggerStateForTest().pages, []);
  retire(w);
});

test('flag on: a goodbye ends the subscription at once', async () => {
  const w = await boot();
  const page = loggerPage(w.chrome, 'page-a');
  await page.link.start();
  page.link.stop();
  await sleep(5);
  w.chrome.calls.clear();
  for (let i = 1; i <= 10; i++) match(w.chrome, 7, i);
  await pastThePause();
  assert.equal(count(statsCalls(w.chrome), 'broadcast'), 0);
  assert.deepEqual(w.chrome.storage.session._data()[PAGES_KEY], []);
  retire(w);
});

test('flag on: with two loggers open, one leaving does not silence the other', async () => {
  const w = await boot();
  const a = loggerPage(w.chrome, 'page-a');
  const b = loggerPage(w.chrome, 'page-b');
  await a.link.start();
  await b.link.start();
  a.link.stop();
  await sleep(5);
  for (let i = 1; i <= 3; i++) match(w.chrome, 7, i);
  await pastThePause();
  assert.equal(b.rows.length, 3);
  assert.equal(a.rows.length, 0);
  assert.deepEqual(w.hooks.loggerStateForTest().pages, ['page-b']);

  // And the other way round: one vanishes, the other still answers.
  const c = loggerPage(w.chrome, 'page-c');
  await c.link.start();
  c.vanish();
  for (let i = 4; i <= 6; i++) match(w.chrome, 7, i);
  await pastThePause();
  assert.equal(b.rows.length, 6);
  retire(w);
});

test('flag on: an event sent before a logger said hello, and left unanswered, does not end that logger\'s subscription', async () => {
  const w = await boot();
  await w.chrome.storage.session.set({ [PAGES_KEY]: ['gone'] });
  // The answer to the first event is held back until after the hello.
  const send = w.chrome.runtime.sendMessage;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let first = true;
  w.chrome.runtime.sendMessage = async (message, ...rest) => {
    if (message?.type !== 'LOGGER_EVENT' || !first) return send(message, ...rest);
    first = false;
    w.chrome.calls.push({ api: 'runtime.sendMessage', message });
    await held;
    return undefined; // nobody was listening when it left
  };

  match(w.chrome, 7, 1);
  await pastThePause();
  const page = loggerPage(w.chrome, 'page-a');
  await page.link.start();
  release();
  await sleep(5);
  match(w.chrome, 7, 2);
  await pastThePause();

  assert.deepEqual(page.urls().map((url) => url.match(/(\d+)\.gif/)[1]), ['2']);
  assert.ok(w.hooks.loggerStateForTest().pages.includes('page-a'));
  retire(w);
});

test('flag on: with no record, a logger that is open is found by its answer and gets the events held behind the question', async () => {
  const w = await boot();
  // Open since before the flag was switched on: it listens and answers, and
  // never said hello to a worker that was counting.
  const rows = [];
  w.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'LOGGER_EVENT') return;
    rows.push(message.payload);
    sendResponse({ logger: 'page-old' });
  });
  w.chrome.calls.clear();
  for (let i = 1; i <= 4; i++) match(w.chrome, 7, i);
  await pastThePause();

  assert.deepEqual(rows.map((row) => row.url.match(/(\d+)\.gif/)[1]), ['1', '2', '3', '4']);
  assert.deepEqual(w.chrome.storage.session._data()[PAGES_KEY], ['page-old']);
  retire(w);
});

test('flag on: a record that cannot be read is treated as no record, not as nobody reading', async () => {
  const w = await boot();
  await w.chrome.storage.session.set({ [PAGES_KEY]: [] });
  const rows = [];
  w.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'LOGGER_EVENT') return;
    rows.push(message.payload);
    sendResponse({ logger: 'page-old' });
  });
  const failed = w.chrome.storage.session._failNextRead((keys) => keys.includes(PAGES_KEY));
  for (let i = 1; i <= 3; i++) match(w.chrome, 7, i);
  await pastThePause();
  assert.equal(failed(), true);
  assert.equal(rows.length, 3);
  retire(w);
});

test('flag on: events held while the record is read are capped at what the logger view keeps, oldest dropped', async () => {
  const w = await boot();
  const page = loggerPage(w.chrome, 'page-a');
  await w.chrome.storage.session.set({ [PAGES_KEY]: ['page-a'] });
  w.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'LOGGER_EVENT') { page.rows.push(message.payload); sendResponse({ logger: 'page-a' }); }
  });
  const open = w.chrome.storage.session._holdNextRead((keys) => keys.includes(PAGES_KEY));
  for (let i = 1; i <= 1005; i++) match(w.chrome, 7, i);
  assert.equal(w.hooks.loggerStateForTest().held, 1000);
  assert.equal(page.rows.length, 0);
  await open();
  await pastThePause();
  assert.equal(page.rows.length, 1000);
  assert.equal(page.urls()[0].match(/(\d+)\.gif/)[1], '6');
  assert.equal(page.urls()[999].match(/(\d+)\.gif/)[1], '1005');
  retire(w);
});

test('the logger messages are for extension pages, and carry an id', async () => {
  const w = await boot();
  const fromPage = { url: 'https://evil.example/', tab: { id: 3, url: 'https://evil.example/' } };
  for (const type of ['LOGGER_SUBSCRIBE', 'LOGGER_UNSUBSCRIBE']) {
    const refused = await w.chrome.runtime.sendMessage({ type, payload: { id: 'x' } }, fromPage);
    assert.match(refused.error, /extension-page sender required/);
    for (const id of [undefined, '', 7, 'x'.repeat(65)]) {
      const bad = await w.chrome.runtime.sendMessage({ type, payload: { id } });
      assert.match(bad.error, /invalid id/, `${type} with ${JSON.stringify(id)}`);
    }
  }
  assert.deepEqual(w.hooks.loggerStateForTest().pages, []);
  await waitFor(() => true);
  retire(w);
});

// ---------------------------------------------------------------------------
// What was found in review
// ---------------------------------------------------------------------------

test('flag on: a hello that starts a worker does not replace the record of a logger that is already reading', async () => {
  const w = await boot();
  const b = loggerPage(w.chrome, 'page-b');
  await b.link.start();
  match(w.chrome, 7, 1);
  await pastThePause();
  retire(w); // the worker stops; B's tab stays open

  // A second options tab is opened. Its messages start the next worker.
  const next = await boot({ stub: w.chrome, idb: w.idb });
  b.outlive();
  const a = loggerPage(next.chrome, 'page-a');
  await a.link.start();
  assert.deepEqual(next.hooks.loggerStateForTest().pages.sort(), ['page-a', 'page-b'], 'B is still on record');
  a.link.stop(); // and closed again
  await sleep(5);
  for (let i = 2; i <= 4; i++) match(next.chrome, 7, i);
  await pastThePause();
  assert.deepEqual(b.urls().map((url) => url.match(/(\d+)\.gif/)[1]), ['1', '2', '3', '4'], 'B missed nothing');
  retire(next);
});

test('flag on, off, on in one browser session: a logger opened while it was off is read again', async () => {
  // The order a tester switches a flag in. On: nobody reads, and that is put
  // on record. Off: the options page is opened and its hello makes it no
  // subscriber. On again: the record from the first on must not be believed.
  const first = await boot({ seenBefore: false });
  match(first.chrome, 7, 1);
  await pastThePause();
  assert.deepEqual(first.chrome.storage.session._data()[PAGES_KEY], [], 'precondition: "nobody reads" is on record');
  assert.deepEqual(first.chrome.storage.local._data().flagsSeen, { quietStats: true });
  retire(first);

  const off = await boot({ quiet: false, seenBefore: false, stub: first.chrome, idb: first.idb, seed: { featureFlags: { quietStats: false } } });
  assert.equal(off.chrome.storage.session._data()[PAGES_KEY], undefined, 'the record kept under "on" is removed by the first start that finds the flag off');
  assert.deepEqual(off.chrome.storage.local._data().flagsSeen, {});
  const page = loggerPage(off.chrome, 'page-a');
  await page.link.start();
  match(off.chrome, 7, 2);
  await sleep(5);
  assert.equal(page.rows.length, 1, 'with the flag off everything is broadcast');
  retire(off);
  page.outlive();

  const again = await boot({ seenBefore: false, stub: first.chrome, idb: first.idb });
  for (let i = 3; i <= 7; i++) match(again.chrome, 7, i);
  await pastThePause();
  assert.deepEqual(page.urls().map((url) => url.match(/(\d+)\.gif/)[1]), ['2', '3', '4', '5', '6', '7'], 'the open logger missed nothing');
  assert.deepEqual(again.hooks.loggerStateForTest().pages, ['page-a']);
  assert.deepEqual(again.chrome.storage.local._data().flagsSeen, { quietStats: true });
  retire(again);
});

test('the first start with the flag on does not believe a record it finds, removes it, and only then notes the flag', async () => {
  const stub = (await boot({ quiet: false })).chrome; // a profile, and a worker that is gone
  stub._clearListeners();
  await stub.storage.session.set({ [PAGES_KEY]: [] }); // left by who knows what
  const rows = [];
  stub.calls.clear();
  const w = await boot({ seenBefore: false, stub });
  w.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'LOGGER_EVENT') return;
    rows.push(message.payload);
    sendResponse({ logger: 'page-open' });
  });
  const order = w.chrome.calls.entries
    .filter((c) => (c.api === 'storage.remove' && c.area === 'session') || (c.api === 'storage.set' && 'flagsSeen' in c.entries))
    .map((c) => (c.api === 'storage.remove' ? `remove ${[].concat(c.keys).join(',')}` : `note ${JSON.stringify(c.entries.flagsSeen)}`));
  assert.deepEqual(order, [`remove ${PAGES_KEY}`, 'note {"quietStats":true}']);
  assert.equal(w.hooks.recordFlagsForTest().void.quietStats, true);

  for (let i = 1; i <= 3; i++) match(w.chrome, 7, i);
  await pastThePause();
  assert.equal(rows.length, 3, 'the page that is open is found by its answer, whatever the record said');
  retire(w);
});

test('a start whose read of the memory cache failed believes no record, removes it, and leaves the note for a start that can read', async () => {
  const first = await boot();
  const page = loggerPage(first.chrome, 'page-a');
  await page.link.start();
  retire(first);
  page.vanish();
  const noted = JSON.stringify(first.chrome.storage.local._data().flagsSeen);

  first.chrome.storage.local._failNextRead((keys) => keys.includes('flagsSeen'));
  const w = await boot({ stub: first.chrome, idb: first.idb });
  assert.equal(w.hooks.recordFlagsForTest().seen, null, 'precondition: the read failed');
  assert.equal(w.chrome.storage.session._data()[PAGES_KEY], undefined, 'the record is removed');
  assert.equal(JSON.stringify(w.chrome.storage.local._data().flagsSeen), noted, 'the note is as it was');
  match(w.chrome, 7, 1);
  await pastThePause();
  assert.equal(w.hooks.loggerStateForTest().known, true);
  assert.deepEqual(w.chrome.storage.session._data()[PAGES_KEY], [], 'and the question it asked instead was not answered');
  retire(w);
});

test('flag on: nothing is worked out for a row while nobody reads, and everything is once somebody does', async () => {
  // The work itself, not a counter of it: a row reads the request's method,
  // and nothing else in the listener does.
  const w = await boot();
  let methodRead = 0;
  const watched = (i) => w.chrome.declarativeNetRequest.onRuleMatchedDebug._fire({
    request: {
      tabId: 7, url: `https://ads.example-cdn.net/pixel/${i}.gif?u=1`, type: 'image',
      get method() { methodRead += 1; return 'GET'; },
    },
    rule: { ruleId: 1000, rulesetId: 'easylist' },
  });
  watched(0); // the question of a browser session's first request
  await pastThePause();
  methodRead = 0;
  for (let i = 1; i <= 50; i++) watched(i);
  await pastThePause();
  assert.equal(methodRead, 0);

  const page = loggerPage(w.chrome, 'page-a');
  await page.link.start();
  for (let i = 51; i <= 60; i++) watched(i);
  await pastThePause();
  assert.equal(methodRead, 10);
  assert.equal(page.rows.length, 10);
  retire(w);
});

test('flag on: rows held behind the question are handed to a logger that says hello meanwhile', async () => {
  const w = await boot();
  // The question is out and unanswered for as long as the test says.
  const send = w.chrome.runtime.sendMessage;
  let answerQuestion;
  const questionOut = new Promise((resolve) => { answerQuestion = resolve; });
  let first = true;
  w.chrome.runtime.sendMessage = async (message, ...rest) => {
    if (message?.type !== 'LOGGER_EVENT' || !first) return send(message, ...rest);
    first = false;
    await questionOut;
    return undefined;
  };
  for (let i = 1; i <= 4; i++) match(w.chrome, 7, i);
  await pastThePause();
  assert.equal(w.hooks.loggerStateForTest().held, 3, 'precondition: three rows wait behind the question');

  const page = loggerPage(w.chrome, 'page-a');
  await page.link.start();
  await pastThePause();
  assert.deepEqual(page.urls().map((url) => url.match(/(\d+)\.gif/)[1]), ['2', '3', '4']);
  answerQuestion();
  await sleep(5);
  match(w.chrome, 7, 5);
  await pastThePause();
  assert.equal(page.rows.length, 4, 'and the question\'s late silence does not end the subscription');
  retire(w);
});

test('flag on: a hello that arrives while the record is being read is added to it, not put in its place', async () => {
  const first = await boot();
  const b = loggerPage(first.chrome, 'page-b');
  await b.link.start();
  retire(first);
  b.outlive();

  const open = first.chrome.storage.session._holdNextRead((keys) => keys.includes(PAGES_KEY));
  const w = await boot({ stub: first.chrome, idb: first.idb });
  const a = loggerPage(w.chrome, 'page-a');
  const hello = a.link.start();
  await sleep(5);
  await open();
  await hello;
  assert.deepEqual(w.hooks.loggerStateForTest().pages.sort(), ['page-a', 'page-b']);
  assert.deepEqual([...w.chrome.storage.session._data()[PAGES_KEY]].sort(), ['page-a', 'page-b']);
  retire(w);
});

test('flag on: a badge text Chrome refused is not believed shown, and is asked for again', async () => {
  const w = await boot();
  const set = w.chrome.action.setBadgeText;
  let refuse = true;
  w.chrome.action.setBadgeText = async (details) => {
    if (refuse) {
      w.chrome.calls.push({ api: 'action.setBadgeText', text: details.text, tabId: details.tabId, refused: true });
      throw new Error('No tab with id: 7.');
    }
    return set.call(w.chrome.action, details);
  };
  match(w.chrome, 7, 0);
  await pastThePause();
  assert.equal(w.hooks.badgeBelievedShownForTest(7), undefined, 'the refused text is not on the books');
  refuse = false;
  // The same text again: a count that did not move, asked for by the pass that puts badges right.
  await w.hooks.cancelPendingStatsPersistForTest();
  w.hooks.resetTabStats(7, 'https://example.com/');
  w.hooks.tabStats.get(7).blocked = 0;
  match(w.chrome, 7, 1);
  await pastThePause();
  assert.equal(w.chrome.action._shown(7).text, '1');
  retire(w);
});

test('a badge set the old way is not believed to show what the paced way last set', async () => {
  const w = await boot();
  for (let i = 0; i < 3; i++) match(w.chrome, 7, i);
  await pastThePause();
  assert.equal(w.hooks.badgeBelievedShownForTest(7), '3');

  // The flag read as off for a while within this worker life.
  await w.chrome.storage.local.set({ featureFlags: { quietStats: false } });
  await w.hooks.refreshMemoryCache();
  match(w.chrome, 7, 3);
  await sleep(5);
  assert.equal(w.chrome.action._shown(7).text, '4');
  assert.equal(w.hooks.badgeBelievedShownForTest(7), undefined);

  // On again, and the count comes to the text the paced way had set before.
  await w.chrome.storage.local.set({ featureFlags: { quietStats: true } });
  await w.hooks.refreshMemoryCache();
  w.hooks.CONFIG.STATS_QUIET_INTERVAL_MS = INTERVAL;
  w.hooks.tabStats.get(7).blocked = 2;
  match(w.chrome, 7, 4);
  await pastThePause();
  assert.equal(w.chrome.action._shown(7).text, '3', 'set again, not skipped as "already showing"');
  retire(w);
});

test('flag on: the pages on record are capped, the one that said hello longest ago goes first', async () => {
  const w = await boot();
  for (let i = 1; i <= 10; i++) {
    const answer = await w.chrome.runtime.sendMessage({ type: 'LOGGER_SUBSCRIBE', payload: { id: `page-${i}` } });
    assert.deepEqual(answer, { ok: true, subscribed: true });
  }
  const pages = w.hooks.loggerStateForTest().pages;
  assert.equal(pages.length, 8);
  assert.deepEqual(pages, ['page-3', 'page-4', 'page-5', 'page-6', 'page-7', 'page-8', 'page-9', 'page-10']);
  assert.deepEqual(w.chrome.storage.session._data()[PAGES_KEY], pages);
  retire(w);
});
