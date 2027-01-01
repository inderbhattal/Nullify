/**
 * The early sheet's text: built once and kept, not joined again for every
 * frame; and a count of what was handed over.
 *
 * At a frame's commit the worker inserts one user-origin sheet: the shared
 * generic sheet (221 KB with the shipped lists) and the page's own CSS, joined
 * by a line break. It built that string anew for every frame of every page: a
 * copy of 221 KB each time, which was most of what a frame cost the worker and
 * nearly all of what it allocated. A page of one top-level document and eight
 * third-party frames joined it nine times, although the frames' own CSS is the
 * same text for every host the lists have no rules for.
 *
 * The joined text is now kept for the last four page texts and handed over
 * again when both parts are equal. What Chrome is given is the same text, in
 * the same one call, at the same moment.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const documentOf = (tabId, frameId, url) => `document:${tabId}:${frameId}:${url}`;
const commit = (worker, url, { tabId = 1, frameId = 0, frameType = undefined } = {}) =>
  worker.hooks.handleCommitted({ tabId, frameId, url, documentId: documentOf(tabId, frameId, url), ...(frameType ? { frameType } : {}) });
const inserted = (worker) => worker.chrome.calls.entries.filter((call) => call.api === 'scripting.insertCSS');
const report = async (worker) => (await worker.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' })).earlySheets;
const bytes = (text) => Buffer.byteLength(text);

function sources() {
  const packaged = samplePackagedSources();
  const site = packaged.easylist.cosmetic.domainSpecific;
  for (const letter of ['a', 'b', 'c', 'd', 'e']) site[`${letter}.example.org`] = [`.only-on-${letter}`];
  // No sheet at all for this one: generic hiding is off for it and it has no rules.
  packaged.easylist.cosmetic.genericExcludedDomains = ['bare.example.org', 'own-only.example.org'];
  site['own-only.example.org'] = ['.own-only'];
  // A non-ASCII selector, so that bytes and characters differ.
  site['umlaut.example.org'] = ['.größe'];
  return packaged;
}

async function start(options = {}) {
  const worker = await loadServiceWorker({ awaitReady: true, packagedSources: sources(), ...options });
  worker.hooks.cancelPendingStatsPersistForTest();
  return worker;
}
const genericSheet = async (worker) => (await worker.chrome.storage.local.get('genericCss')).genericCss;

test('the text handed to insertCSS is what it was: the shared sheet, a line break, the page\'s CSS, in one call', async () => {
  const worker = await start();
  const generic = await genericSheet(worker);
  assert.match(generic, /\.generic-ad/);

  await commit(worker, 'https://example.com/');
  await commit(worker, 'https://nothing-listed.example.net/', { tabId: 2 });
  await commit(worker, 'https://own-only.example.org/', { tabId: 3 });
  await commit(worker, 'https://bare.example.org/', { tabId: 4 });

  const sheets = inserted(worker);
  assert.deepEqual(sheets.map((sheet) => sheet.target), [
    { tabId: 1, frameIds: [0] }, { tabId: 2, frameIds: [0] }, { tabId: 3, frameIds: [0] },
  ], 'one call for a frame that has a sheet, none for the one that has none');
  assert.equal(sheets[0].css, `${generic}\n.site-ad { display: none !important; visibility: hidden !important; }`);
  assert.equal(sheets[1].css, generic, 'no CSS of its own: the shared sheet as it is, and no line break');
  assert.equal(sheets[2].css, '.own-only { display: none !important; visibility: hidden !important; }', 'generic hiding off: its own CSS alone');
  for (const sheet of sheets) assert.equal(sheet.origin, 'USER');
  worker.teardown();
});

test('frames whose page CSS is the same text share one join, and another page between them does not cost it', async () => {
  const worker = await start();
  const joins = () => worker.hooks.earlySheetJoinCount();
  assert.equal(joins(), 0);

  await commit(worker, 'https://a.example.org/');
  assert.equal(joins(), 1);
  await commit(worker, 'https://a.example.org/', { tabId: 2 });
  // Prior code: a second join, and a second copy of the shared sheet.
  assert.equal(joins(), 1);
  await commit(worker, 'https://b.example.org/', { tabId: 3 });
  assert.equal(joins(), 2);
  await commit(worker, 'https://a.example.org/page', { tabId: 4 });
  assert.equal(joins(), 2, 'the first page\'s text was kept while another page was served');

  const sheets = inserted(worker);
  assert.equal(sheets[0].css, sheets[1].css);
  assert.equal(sheets[0].css, sheets[3].css);
  assert.notEqual(sheets[0].css, sheets[2].css);
  assert.match(sheets[2].css, /\.only-on-b/);
  // A host with no CSS of its own is handed the shared sheet itself: no join.
  await commit(worker, 'https://nothing-listed.example.net/', { tabId: 5 });
  await commit(worker, 'https://nothing-else.example.net/', { tabId: 6 });
  assert.equal(joins(), 2);
  worker.teardown();
});

test('four page texts are kept, the one used longest ago goes first', async () => {
  const worker = await start();
  const joins = () => worker.hooks.earlySheetJoinCount();
  for (const letter of ['a', 'b', 'c', 'd']) await commit(worker, `https://${letter}.example.org/`);
  assert.equal(joins(), 4);
  for (const letter of ['a', 'b', 'c', 'd']) await commit(worker, `https://${letter}.example.org/`);
  assert.equal(joins(), 4, 'all four are still kept');

  await commit(worker, 'https://a.example.org/');          // a is now the most recently used
  await commit(worker, 'https://e.example.org/');          // a fifth text: b, used longest ago, goes
  assert.equal(joins(), 5);
  await commit(worker, 'https://a.example.org/');
  await commit(worker, 'https://c.example.org/');
  await commit(worker, 'https://d.example.org/');
  assert.equal(joins(), 5);
  await commit(worker, 'https://b.example.org/');
  assert.equal(joins(), 6);
  assert.equal(worker.hooks.earlySheetTextsKept(), 4);
  worker.teardown();
});

test('a shared sheet that changes is the one the next frame is handed', async () => {
  const worker = await start();
  await commit(worker, 'https://a.example.org/');
  const before = inserted(worker)[0].css;
  assert.doesNotMatch(before, /\.user-generic/);

  // The user adds a generic exception for a list selector: the shared sheet
  // is rebuilt without it (publishGenericCosmetics).
  const applied = await worker.chrome.runtime.sendMessage({ type: 'SET_USER_FILTERS', payload: { filters: '#@#.generic-ad' } });
  assert.equal(applied.error, undefined, JSON.stringify(applied));
  worker.chrome.calls.clear();
  await commit(worker, 'https://a.example.org/', { tabId: 2 });
  const after = inserted(worker)[0].css;
  assert.notEqual(after, before, 'the kept text was not handed over for a sheet that is no longer the sheet');
  assert.doesNotMatch(after, /^\.generic-ad \{/m);
  assert.match(after, /\.only-on-a/);
  worker.teardown();
});

test('an equal sheet read again from storage is still a hit', async () => {
  const worker = await start();
  await commit(worker, 'https://a.example.org/');
  assert.equal(worker.hooks.earlySheetJoinCount(), 1);
  // The worker re-reads its caches in mid-life: the same text, as a new string.
  await worker.hooks.refreshMemoryCache();
  await commit(worker, 'https://a.example.org/', { tabId: 2 });
  assert.equal(worker.hooks.earlySheetJoinCount(), 1);
  assert.equal(inserted(worker).at(-1).css, inserted(worker)[0].css);
  worker.teardown();
});

test('GET_ERROR_REPORT counts the sheets handed over, top-level documents apart from the rest', async () => {
  const worker = await start();
  const generic = await genericSheet(worker);
  assert.deepEqual(await report(worker), {
    top: { inserted: 0, refused: 0, bytes: 0 }, other: { inserted: 0, refused: 0, bytes: 0 }, joins: 0,
  });

  await commit(worker, 'https://example.com/', { frameType: 'outermost_frame' });
  await commit(worker, 'https://nothing-listed.example.net/ad', { frameId: 7, frameType: 'sub_frame' });
  await commit(worker, 'https://umlaut.example.org/', { frameId: 8, frameType: 'fenced_frame' });
  // A commit that does not say what kind of frame it is: frame 0 is the top.
  await commit(worker, 'https://a.example.org/', { tabId: 2 });
  await commit(worker, 'https://a.example.org/', { tabId: 2, frameId: 3 });
  // No sheet, no count.
  await commit(worker, 'https://bare.example.org/', { tabId: 3, frameType: 'outermost_frame' });
  // What the commit says decides, not the number of its frame: a page that
  // is being prerendered is a top-level document in a frame that is not 0,
  // and a frame 0 that is said to be fenced is not the top.
  // (Two pages whose sheets differ in size, so that the two counts cannot
  // change places unnoticed.)
  await commit(worker, 'https://umlaut.example.org/', { tabId: 4, frameId: 12, frameType: 'outermost_frame' });
  await commit(worker, 'https://a.example.org/', { tabId: 5, frameId: 0, frameType: 'fenced_frame' });

  const sheets = inserted(worker);
  assert.equal(sheets.length, 7);
  assert.notEqual(bytes(sheets[5].css), bytes(sheets[6].css), 'precondition: the last two differ in size');
  assert.deepEqual(await report(worker), {
    top: { inserted: 3, refused: 0, bytes: bytes(sheets[0].css) + bytes(sheets[3].css) + bytes(sheets[5].css) },
    other: { inserted: 4, refused: 0, bytes: bytes(sheets[1].css) + bytes(sheets[2].css) + bytes(sheets[4].css) + bytes(sheets[6].css) },
    joins: 3,
  });
  assert.equal(bytes(sheets[1].css), bytes(generic));
  assert.ok(bytes(sheets[2].css) > sheets[2].css.length, 'precondition: bytes are counted, not characters');

  // An insertion Chrome refuses was handed over all the same.
  worker.chrome.scripting.insertCSS = async () => { throw new Error('No frame with id 9 in tab 1.'); };
  await commit(worker, 'https://example.com/', { frameId: 9, frameType: 'sub_frame' }).catch(() => {});
  const after = await report(worker);
  assert.deepEqual(after.other, {
    inserted: 4,
    refused: 1,
    bytes: bytes(sheets[1].css) + bytes(sheets[2].css) + bytes(sheets[4].css) + bytes(sheets[6].css) + bytes(sheets[0].css),
  });
  assert.equal(after.joins, 3, 'and its text was the kept one');
  worker.teardown();
});
