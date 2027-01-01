/**
 * The page reply and the early style sheet: which of the two the page hears
 * of first.
 *
 * At a frame's commit the worker inserts the page's CSS as a user-origin sheet
 * (`performEarlyInjection`). The content script's GET_INIT_DATA reply then
 * says `earlyCssApplied: true`, carries no `cssText`, and the content script
 * adds no second copy of the sheet (`singleCssInjection`). That only works if
 * the insertion has been answered by the time the reply is put together.
 *
 * It used to be, by accident: the handler read storage twice and the index
 * once before it answered, which was time enough. Since those reads are gone
 * the handler answers a host without scriptlets in a few microtasks, mostly
 * before the insertion is back, and "not applied" then sends the sheet (6 KB)
 * and has the content script add the duplicate the flag exists to remove. No
 * frame lost CSS that way; the saving just did not happen.
 *
 * The handler now waits for an insertion that is out for that tab, frame and
 * document URL, for a bounded time. Nothing about when insertCSS is called
 * changes. A request that arrives before the commit is answered as before.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const PAGE = 'https://example.com/';
// Chrome names every document (`documentId`, on the commit and on the
// message's sender). Unless a test says otherwise a document here is the one a
// tab's frame shows at a URL; a reload is the same three with another id.
const documentOf = (tabId, frameId, url) => `document:${tabId}:${frameId}:${url}`;
const sender = (url, frameId = 0, tabId = 1, documentId = documentOf(tabId, frameId, url)) =>
  ({ url, frameId, documentId, tab: { id: tabId, url } });
const page = (worker, url = PAGE, frameId = 0, tabId = 1, documentId = undefined) =>
  worker.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} }, sender(url, frameId, tabId, documentId));
const commit = (worker, url = PAGE, frameId = 0, tabId = 1, documentId = documentOf(tabId, frameId, url)) =>
  worker.hooks.handleCommitted({ tabId, frameId, url, documentId });
const pause = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, what) {
  for (let i = 0; i < 2000 && !condition(); i++) await pause();
  assert.ok(condition(), what);
}
const counts = async (worker) => (await worker.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' })).earlyCss;

/** The sample sources, and a host with a style sheet and no scriptlet. */
function sources() {
  const packaged = samplePackagedSources();
  packaged.easylist.cosmetic.domainSpecific['sheet-only.example.org'] = ['.sheet-only-ad'];
  return packaged;
}
const SHEET_ONLY = 'https://sheet-only.example.org/';

async function start(seed = {}) {
  const worker = await loadServiceWorker({ awaitReady: true, packagedSources: sources(), seed });
  worker.hooks.cancelPendingStatsPersistForTest();
  return worker;
}

/** Keep every insertCSS out until the test answers it. */
function holdInsertCss(worker) {
  const held = [];
  worker.chrome.scripting.insertCSS = (injection) => new Promise((resolve, reject) => {
    held.push({ injection, fulfil: () => resolve(), refuse: (error) => reject(error) });
  });
  return held;
}

/** A reply in the making, and whether it has been given yet. */
function watch(promise) {
  const state = { answered: false, reply: null };
  state.done = promise.then((reply) => { state.answered = true; state.reply = reply; return reply; });
  return state;
}

test('a reply asked for while the sheet is on its way waits for it, and says applied', async () => {
  const worker = await start();
  const held = holdInsertCss(worker);

  const committing = commit(worker, PAGE, 0, 1);
  const asked = watch(page(worker)); // the content script asks in the same instant
  await until(() => held.length === 1, 'the insertion is issued');
  await pause(25);
  // Prior code had answered by now: "not applied", with the sheet.
  assert.equal(asked.answered, false, 'no answer while the insertion is out');

  held[0].fulfil();
  const reply = await asked.done;
  await committing;

  assert.equal(reply.earlyCssApplied, true);
  assert.equal('cssText' in reply, false, 'so the sheet does not travel a second time');
  assert.deepEqual(await counts(worker), { applied: 1, notApplied: 0, waited: 1, gaveUp: 0, notHeld: 0 });
  assert.equal(worker.hooks.earlyCssPendingCount(), 0, 'nothing is kept of an insertion that has been answered');
  worker.teardown();
});

test('an insertion that is refused: the reply says not applied and carries the sheet', async () => {
  const worker = await start();
  const held = holdInsertCss(worker);

  const committing = commit(worker, PAGE, 0, 1);
  const asked = watch(page(worker));
  await until(() => held.length === 1, 'the insertion is issued');
  await pause(10);
  assert.equal(asked.answered, false);

  held[0].refuse(new Error('Frame with ID 0 was removed.'));
  const reply = await asked.done;
  await committing;

  assert.equal(reply.earlyCssApplied, false);
  assert.match(reply.cssText, /\.site-ad/, 'the content script has to add the sheet itself');
  assert.deepEqual(await counts(worker), { applied: 0, notApplied: 1, waited: 1, gaveUp: 0, notHeld: 0 });
  worker.teardown();
});

test('only the insertion for this tab, frame and document is waited for', async () => {
  const worker = await start();
  const held = holdInsertCss(worker);
  const committing = commit(worker, PAGE, 0, 1);
  await until(() => held.length === 1, 'the insertion is issued');

  // The same frame showing another document: what is out is not its sheet.
  const other = await page(worker, 'https://example.com/another-page');
  assert.equal(other.earlyCssApplied, false);
  assert.match(other.cssText, /\.site-ad/);
  // Another frame of the tab, and the same frame of another tab.
  assert.equal((await page(worker, PAGE, 4, 1)).earlyCssApplied, false);
  assert.equal((await page(worker, PAGE, 0, 2)).earlyCssApplied, false);
  assert.equal((await counts(worker)).waited, 0, 'none of the three waited');

  held[0].fulfil();
  await committing;
  assert.equal((await page(worker)).earlyCssApplied, true, 'the document it was for is told so');
  worker.teardown();
});

test("a request that arrives before the commit is answered at once, as before (didn't re-break)", async () => {
  const worker = await start();
  const held = holdInsertCss(worker);

  const reply = await page(worker); // no commit seen yet: nothing is out

  assert.equal(reply.earlyCssApplied, false);
  assert.match(reply.cssText, /\.site-ad/);
  assert.equal(held.length, 0);
  assert.deepEqual(await counts(worker), { applied: 0, notApplied: 1, waited: 0, gaveUp: 0, notHeld: 0 });

  // And one that arrives after the commit has been dealt with does not wait either.
  const committing = commit(worker, PAGE, 0, 1);
  await until(() => held.length === 1, 'the insertion is issued');
  held[0].fulfil();
  await committing;
  assert.equal((await page(worker)).earlyCssApplied, true);
  assert.equal((await counts(worker)).waited, 0);
  worker.teardown();
});

test('an insertion that is never answered holds the reply for a bounded time', { timeout: 10_000 }, async () => {
  const worker = await start();
  // The value that ships. A bound of a minute would pass everything below.
  assert.equal(worker.hooks.CONFIG.EARLY_CSS_REPLY_WAIT_MS, 250);
  worker.hooks.CONFIG.EARLY_CSS_REPLY_WAIT_MS = 40;
  const held = holdInsertCss(worker);

  const committing = commit(worker, PAGE, 0, 1);
  const began = Date.now();
  const reply = await page(worker);

  assert.ok(Date.now() - began >= 30, 'it was waited for');
  assert.equal(reply.earlyCssApplied, false, 'and then given up on: the page adds its own sheet, as it always could');
  assert.match(reply.cssText, /\.site-ad/);
  assert.deepEqual(await counts(worker), { applied: 0, notApplied: 1, waited: 1, gaveUp: 1, notHeld: 0 });

  // Answered after all: the next request for that document is told so.
  held[0].fulfil();
  await committing;
  assert.equal((await page(worker)).earlyCssApplied, true);
  worker.teardown();
});

test('with the flag off nothing is waited for', async () => {
  const worker = await start({ featureFlags: { singleCssInjection: false } });
  const held = holdInsertCss(worker);
  const committing = commit(worker, PAGE, 0, 1);

  const reply = await page(worker);

  assert.equal('earlyCssApplied' in reply, false);
  assert.match(reply.cssText, /\.site-ad/);
  assert.deepEqual(await counts(worker), { applied: 0, notApplied: 0, waited: 0, gaveUp: 0, notHeld: 0 });
  await until(() => held.length === 1, 'the insertion is issued all the same');
  held[0].fulfil();
  await committing;
  worker.teardown();
});

test('a new document in the frame replaces what is waited for', async () => {
  const worker = await start();
  const held = holdInsertCss(worker);
  const first = commit(worker, PAGE, 0, 1);
  await until(() => held.length === 1, 'the first insertion is issued');
  const second = commit(worker, 'https://example.com/next', 0, 1);
  await until(() => held.length === 2, 'the second insertion is issued');

  // The first document is gone; its insertion being answered settles nothing for the second.
  held[0].fulfil();
  await first;
  const asked = watch(page(worker, 'https://example.com/next'));
  await pause(25);
  assert.equal(asked.answered, false, 'the second document waits for its own');
  assert.equal(worker.hooks.earlyCssPendingCount(), 1);

  held[1].fulfil();
  assert.equal((await asked.done).earlyCssApplied, true);
  await second;
  assert.equal(worker.hooks.earlyCssPendingCount(), 0);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// A reply that carries scriptlets is not held
//
// With `docStartScriptlets` on, the reply is how a top-level document's
// scriptlets reach the boot wherever no table covers the host, and everywhere
// when user scripts are not allowed. insertCSS is answered only once the
// page's main thread has taken it, which can be tens of milliseconds into a
// busy load: scriptlets held that long run after the scripts they are there to
// get in front of. Such a reply says what is true when it is ready. The price
// is the sheet twice in that frame, when its request beats the insertion.
// ---------------------------------------------------------------------------

test('a reply that carries scriptlets goes out while the insertion is still open', async () => {
  const worker = await start({ featureFlags: { docStartScriptlets: true } });
  const held = holdInsertCss(worker);

  const committing = commit(worker);
  await until(() => held.length === 1, 'the insertion is issued');
  const reply = await page(worker); // example.com has a scriptlet: it travels in this reply

  assert.ok(typeof reply.scriptlets === 'string' && reply.scriptlets.length > 2, 'precondition: the reply carries scriptlets');
  assert.equal(reply.earlyCssApplied, false, 'it says what is true at that moment');
  assert.match(reply.cssText, /\.site-ad/, 'and carries the sheet, which this frame then has twice');
  // Prior code held it: waited 1, and gaveUp 1 once the bound had passed.
  assert.deepEqual(await counts(worker), { applied: 0, notApplied: 1, waited: 0, gaveUp: 0, notHeld: 1 });

  held[0].fulfil();
  await committing;
  worker.teardown();
});

test('with that flag on, a reply without scriptlets still waits', async () => {
  const worker = await start({ featureFlags: { docStartScriptlets: true } });
  const held = holdInsertCss(worker);

  const committing = commit(worker, SHEET_ONLY);
  const asked = watch(page(worker, SHEET_ONLY));
  await until(() => held.length === 1, 'the insertion is issued');
  await pause(25);
  assert.equal(asked.answered, false);

  held[0].fulfil();
  const reply = await asked.done;
  await committing;
  assert.equal(reply.scriptlets, '', 'precondition: nothing to run on this host');
  assert.equal(reply.earlyCssApplied, true);
  assert.equal('cssText' in reply, false);
  assert.deepEqual(await counts(worker), { applied: 1, notApplied: 0, waited: 1, gaveUp: 0, notHeld: 0 });
  worker.teardown();
});

// ---------------------------------------------------------------------------
// A mark speaks for one document
//
// The record of an applied sheet, and of an insertion that is out, was kept by
// tab, frame and URL. A reload is the same three. Both are kept by document
// now (`documentId`, which Chrome puts on the commit and on the sender).
// ---------------------------------------------------------------------------

test("a reloaded document is not answered with the previous document's sheet", async () => {
  const worker = await start();
  const held = holdInsertCss(worker);

  const first = commit(worker, PAGE, 0, 1, 'document-A'); // A's insertion is out
  await until(() => held.length === 1, "A's insertion is issued");
  // The frame reloads, and B's request reaches the worker before B's commit does.
  const asked = watch(page(worker, PAGE, 0, 1, 'document-B'));
  await pause(10);
  held[0].fulfil(); // A's sheet lands, in a document that is gone
  await first;
  const reply = await asked.done;

  // Prior code held B's request on A's insertion (same tab, frame, URL) and then told B "applied".
  assert.equal(reply.earlyCssApplied, false);
  assert.match(reply.cssText, /\.site-ad/, 'B is sent the sheet');

  // B's own insertion fails: nothing may say that B has a sheet.
  const second = commit(worker, PAGE, 0, 1, 'document-B');
  await until(() => held.length === 2, "B's insertion is issued");
  held[1].refuse(new Error('Frame with ID 0 was removed.'));
  await second;
  assert.equal((await page(worker, PAGE, 0, 1, 'document-B')).earlyCssApplied, false);
  // A's record is still A's: a back/forward-cache restore shows that document again, sheet and all.
  assert.equal((await page(worker, PAGE, 0, 1, 'document-A')).earlyCssApplied, true);
  worker.teardown();
});

test('an insertion answered after its frame has moved on marks its own document only', async () => {
  const worker = await start();
  const held = holdInsertCss(worker);
  const first = commit(worker, PAGE, 0, 1, 'document-A');
  await until(() => held.length === 1, "A's insertion is issued");
  const second = commit(worker, PAGE, 0, 1, 'document-B'); // the reload commits, A's insertion still out
  await until(() => held.length === 2, "B's insertion is issued");

  held[0].fulfil(); // A's answer arrives late
  await first;
  held[1].refuse(new Error('Frame with ID 0 was removed.'));
  await second;

  // Prior code: A's late answer marked tab 1, frame 0 at this URL, which by then was B.
  const reply = await page(worker, PAGE, 0, 1, 'document-B');
  assert.equal(reply.earlyCssApplied, false);
  assert.match(reply.cssText, /\.site-ad/);
  worker.teardown();
});

test('without a document id on either side the answer is "not applied", never a guess', async () => {
  const worker = await start();

  // A commit that names no document: the sheet is inserted, and no one is told it was.
  await worker.hooks.handleCommitted({ tabId: 1, frameId: 0, url: PAGE });
  assert.equal(worker.chrome.calls.filter((call) => call.api === 'scripting.insertCSS').length, 1, 'precondition: inserted');
  const afterUnnamedCommit = await page(worker);
  assert.equal(afterUnnamedCommit.earlyCssApplied, false);
  assert.match(afterUnnamedCommit.cssText, /\.site-ad/);

  // A request whose sender names no document, after a commit that did.
  await commit(worker, PAGE, 0, 2);
  for (const documentId of [undefined, '', 7, null]) {
    const from = { url: PAGE, frameId: 0, tab: { id: 2, url: PAGE } };
    if (documentId !== undefined) from.documentId = documentId;
    const reply = await worker.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} }, from);
    assert.equal(reply.earlyCssApplied, false, `sender.documentId ${JSON.stringify(documentId)}`);
    assert.match(reply.cssText, /\.site-ad/);
  }
  assert.equal((await page(worker, PAGE, 0, 2)).earlyCssApplied, true, 'the document that was named is told');
  assert.equal((await counts(worker)).waited, 0);
  worker.teardown();
});

test('the frame id a document reports does not matter: a prerendered page keeps its answer when it is shown', async () => {
  // A prerendered document commits in a frame tree of its own and becomes frame 0 when it is activated. Its id stays.
  const worker = await start();
  await worker.hooks.handleCommitted({ tabId: 1, frameId: 57, url: PAGE, documentId: 'prerendered' });
  assert.equal((await page(worker, PAGE, 57, 1, 'prerendered')).earlyCssApplied, true, 'asked from the prerendering frame');
  assert.equal((await page(worker, PAGE, 0, 1, 'prerendered')).earlyCssApplied, true, 'and after activation, as frame 0');
  assert.equal((await page(worker, PAGE, 0, 1, 'the-page-it-replaced')).earlyCssApplied, false);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// What is kept of insertions that are out
// ---------------------------------------------------------------------------

test('closing a tab forgets its insertions that are out', async () => {
  const worker = await start();
  const held = holdInsertCss(worker);
  const one = commit(worker, PAGE, 0, 9);
  const other = commit(worker, PAGE, 0, 10);
  await until(() => held.length === 2, 'both insertions are issued');
  assert.equal(worker.hooks.earlyCssPendingCount(), 2);

  for (const listener of worker.chrome.tabs.onRemoved._listeners) listener(9, {});
  // Prior code dropped the tab's applied records and left this.
  assert.equal(worker.hooks.earlyCssPendingCount(), 1);

  held[0].fulfil();
  held[1].fulfil();
  await Promise.all([one, other]);
  assert.equal(worker.hooks.earlyCssPendingCount(), 0);
  worker.teardown();
});

test('the insertions that are out are bounded in number', async () => {
  const worker = await start();
  const held = holdInsertCss(worker);
  const commits = [];
  for (let frame = 1; frame <= 230; frame++) commits.push(commit(worker, PAGE, frame, 1));
  await until(() => held.length === 230, 'all insertions are issued');

  assert.equal(worker.hooks.earlyCssPendingCount(), 200, 'the two hundred newest are kept');
  // One that was dropped is simply not waited for.
  assert.equal((await page(worker, PAGE, 1, 1)).earlyCssApplied, false);

  for (const entry of held) entry.fulfil();
  await Promise.all(commits);
  assert.equal(worker.hooks.earlyCssPendingCount(), 0);
  worker.teardown();
});

test('an injection that fails before it reaches insertCSS leaves nothing waiting', async () => {
  const worker = await start();
  const db = worker.hooks.db;
  const getPageBundle = db.getPageBundle.bind(db);
  let failed = false;
  db.getPageBundle = async (...args) => {
    if (!failed) { failed = true; throw new Error('IndexedDB transaction aborted'); }
    return getPageBundle(...args);
  };

  await assert.rejects(commit(worker), /transaction aborted/);

  assert.equal(worker.hooks.earlyCssPendingCount(), 0);
  const reply = await page(worker);
  assert.equal(reply.earlyCssApplied, false);
  assert.match(reply.cssText, /\.site-ad/);
  assert.equal((await counts(worker)).waited, 0);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// The store is not in the page's way
// ---------------------------------------------------------------------------

test('a commit that is first to look a host up inserts its sheet without waiting for the bundle store', { timeout: 10_000 }, async () => {
  const worker = await start();
  const db = worker.hooks.db;
  // A store that does not answer for as long as this test runs.
  const putPageBundle = db.putPageBundle.bind(db);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  db.putPageBundle = async (...args) => { await gate; return putPageBundle(...args); };
  const inserted = () => worker.chrome.calls.filter((call) => call.api === 'scripting.insertCSS').length;

  const committing = commit(worker, SHEET_ONLY);
  // Prior code: the commit's lookup waited for the write, so no insertCSS went
  // out, and a page request that came now was held for that insertion.
  await until(() => inserted() === 1, 'the sheet is inserted while the write is still out');
  await committing;
  const asked = watch(page(worker, SHEET_ONLY));
  await pause(25);
  assert.equal(asked.answered, true, 'and the page is answered');
  assert.equal(asked.reply.earlyCssApplied, true);

  release();
  await worker.hooks.whenPageBundleWritesSettled();
  worker.teardown();
});
