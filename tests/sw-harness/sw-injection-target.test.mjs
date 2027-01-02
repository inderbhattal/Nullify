/**
 * `injectByDocument` — a scriptlet injection names the document that asked
 * for it.
 *
 * An injection is the worker's answer to one document's GET_INIT_DATA, and
 * it is five `executeScript` calls made after several awaits. On the path
 * that injects every document it names the frame
 * (`{ tabId, frameIds: [frameId] }`). A frame holds whatever document is in
 * it when the call arrives, so a reload, a redirect or a navigation during
 * those awaits sends one page's scriptlets into the next: after a navigation
 * to another site, one site's scriptlets run on the other.
 *
 * With the flag on the injection names the document
 * (`{ tabId, documentIds: [id] }`). The flag ships off, and off means the
 * arguments are the ones they were: the first tests pin that. The race is
 * played here against a stub that does what Chrome does with each kind of
 * target.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';

const TAB = 7;
const rule = (name, domains, args = []) => ({ name, domains, args });
const SEED = {
  userScriptletRules: [rule('noeval', ['first.example']), rule('set-constant', ['second.example'], ['adsEnabled', 'false'])],
};

/**
 * `executeScript` as Chrome answers it. `frames` says which document each
 * frame of the tab holds now. A target that names a frame reaches that
 * document, whichever it is; one that names a document reaches it or is
 * refused. `ran` lists, per document, the scriptlets the last of the five
 * calls handed it.
 */
function page(chrome, frames) {
  const log = chrome.scripting.executeScript;
  const ran = {};
  const targets = [];
  const loaded = new Set();
  chrome.scripting.executeScript = async (injection) => {
    await log(injection);
    targets.push(injection.target);
    const { target } = injection;
    let documentId;
    let frameId;
    if (target.documentIds) {
      [documentId] = target.documentIds;
      frameId = Object.keys(frames).map(Number).find((id) => frames[id] === documentId);
      if (frameId === undefined) throw new Error(`No document with id ${documentId} in tab with id ${target.tabId}`);
    } else {
      [frameId] = target.frameIds;
      documentId = frames[frameId];
      if (documentId === undefined) throw new Error(`No frame with id ${frameId} in tab with id ${target.tabId}`);
    }
    const name = injection.func?.name;
    let result = null;
    if (Array.isArray(injection.files)) loaded.add(documentId);
    else if (name === 'verifyScriptletRegistry') result = loaded.has(documentId);
    else if (name === 'seedBootKey') result = true;
    else if (name === 'executeScriptlets') (ran[documentId] ||= []).push(...injection.args[1].map((spec) => spec.name));
    state.afterCall?.(targets.length);
    return [{ result, frameId, documentId }];
  };
  const state = { ran, targets, frames, afterCall: null };
  return state;
}

const sender = (url, documentId, frameId = 0) => ({
  url, frameId, ...(documentId ? { documentId } : {}), tab: { id: TAB, url },
});
const ask = (chrome, from) => chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: { hostname: new URL(from.url).hostname } }, from);

const BY_DOCUMENT = { featureFlags: { injectByDocument: true } };

/** A worker with `injectByDocument` on, unless `flags` says otherwise. */
async function boot(seed = SEED, flags = BY_DOCUMENT) {
  const w = await loadServiceWorker({ awaitReady: true, seed: { ...seed, ...flags } });
  await w.hooks.whenBackgroundSetupDone();
  w.end = () => { w.hooks.cancelPendingStatsPersistForTest(); w.teardown(); };
  return w;
}

const targetsOf = (p) => [...new Set(p.targets.map((target) => JSON.stringify(target)))];

test('flag unset: every injection names the frame, exactly as before, whatever document id the sender carries', async () => {
  const w = await boot(SEED, {});
  assert.equal(w.hooks.FEATURE_DEFAULTS.injectByDocument, false, 'the flag ships off');
  const p = page(w.chrome, { 0: 'DOC-1', 5: 'DOC-FRAME' });
  await ask(w.chrome, sender('https://first.example/', 'DOC-1'));
  assert.equal(p.targets.length, 5);
  assert.deepEqual(targetsOf(p), [JSON.stringify({ tabId: TAB, frameIds: [0] })]);
  p.targets.length = 0;
  await ask(w.chrome, sender('https://first.example/embed', 'DOC-FRAME', 5));
  assert.deepEqual(targetsOf(p), [JSON.stringify({ tabId: TAB, frameIds: [5] })]);
  assert.deepEqual(p.ran, { 'DOC-1': ['noeval'], 'DOC-FRAME': ['noeval'] });
  w.end();
});

test('flag unset: the race is there, as it always was (what the flag is for)', async () => {
  const w = await boot(SEED, {});
  const p = page(w.chrome, { 0: 'DOC-FIRST' });
  p.afterCall = (n) => { if (n === 1) p.frames[0] = 'DOC-SECOND'; };
  await ask(w.chrome, sender('https://first.example/', 'DOC-FIRST'));
  assert.deepEqual(p.ran, { 'DOC-SECOND': ['noeval'] }, 'the first site\'s scriptlet ran in the second site\'s document');
  w.end();
});

test('`docStartScriptlets` on its own: a frame is still injected by frame; with `injectByDocument` as well, by document', async () => {
  const frame = sender('https://first.example/embed', 'DOC-FRAME', 5);
  const alone = await boot(SEED, { featureFlags: { docStartScriptlets: true } });
  let p = page(alone.chrome, { 0: 'DOC-TOP', 5: 'DOC-FRAME' });
  await ask(alone.chrome, frame);
  assert.deepEqual(targetsOf(p), [JSON.stringify({ tabId: TAB, frameIds: [5] })], 'that flag alone moves nothing here');
  alone.end();

  const both = await boot(SEED, { featureFlags: { docStartScriptlets: true, injectByDocument: true } });
  p = page(both.chrome, { 0: 'DOC-TOP', 5: 'DOC-FRAME' });
  await ask(both.chrome, frame);
  assert.deepEqual(targetsOf(p), [JSON.stringify({ tabId: TAB, documentIds: ['DOC-FRAME'] })]);
  both.end();
});

test('all five calls of an injection name the document that asked', async () => {
  const w = await boot();
  const p = page(w.chrome, { 0: 'DOC-1' });
  await ask(w.chrome, sender('https://first.example/', 'DOC-1'));
  assert.deepEqual(p.ran, { 'DOC-1': ['noeval'] });
  assert.equal(p.targets.length, 5);
  assert.deepEqual([...new Set(p.targets.map((target) => JSON.stringify(target)))], [JSON.stringify({ tabId: TAB, documentIds: ['DOC-1'] })]);
  w.end();
});

test('a navigation to another site between the calls of an injection: the first site\'s scriptlets do not run on the second', async () => {
  const w = await boot();
  const p = page(w.chrome, { 0: 'DOC-FIRST' });
  // The five calls are five round trips. The tab commits the second site's
  // document after the first of them has been answered.
  p.afterCall = (n) => { if (n === 1) p.frames[0] = 'DOC-SECOND'; };
  const reply = await ask(w.chrome, sender('https://first.example/', 'DOC-FIRST'));

  assert.equal(reply.error, undefined);
  assert.equal(p.ran['DOC-SECOND'], undefined, 'the second site got none of the first site\'s scriptlets');
  assert.deepEqual(p.ran, {}, 'and the first page, which is gone, got nothing either');
  assert.equal(p.targets.length, 2, 'the call that found the document gone was the last');
  assert.equal(w.hooks.scriptletDiagnosticsSnapshot().injectionsPastTheirDocument, 1);

  // The second page's own request is answered as ever.
  p.afterCall = null;
  await ask(w.chrome, sender('https://second.example/', 'DOC-SECOND'));
  assert.deepEqual(p.ran, { 'DOC-SECOND': ['set-constant'] });
  w.end();
});

test('a reload while the page is being answered: the old document\'s injection does not land in the new one', async () => {
  const w = await boot();
  const p = page(w.chrome, { 0: 'DOC-OLD' });
  const old = sender('https://first.example/', 'DOC-OLD');
  p.frames[0] = 'DOC-NEW'; // reloaded before the worker got to inject
  await ask(w.chrome, old);
  await ask(w.chrome, sender('https://first.example/', 'DOC-NEW'));
  assert.deepEqual(p.ran, { 'DOC-NEW': ['noeval'] }, 'one run, in the document that is there, from its own request');
  w.end();
});

test('an injection whose document is gone is quiet, answers the page as it would have, and is counted', async () => {
  const w = await boot();
  const p = page(w.chrome, { 0: 'DOC-HERE' });
  const before = w.hooks.scriptletDiagnosticsSnapshot().injectionsPastTheirDocument;
  assert.equal(before, 0);
  const reply = await ask(w.chrome, sender('https://first.example/', 'DOC-GONE'));
  assert.equal(reply.error, undefined);
  assert.equal(reply.isAllowed, false);
  assert.equal(p.targets.length, 1, 'the first refused call is the last');
  assert.doesNotMatch(JSON.stringify(w.hooks.errorReport), /scriptlet:(inject|bootstrap)/, 'not an error: the page is not there to be served');
  assert.equal(w.hooks.scriptletDiagnosticsSnapshot().injectionsPastTheirDocument, 1);
  const report = await w.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' });
  assert.match(JSON.stringify(report), /"injectionsPastTheirDocument":1/, 'and the count is in the error report');
  w.end();
});

test('a frame inside a page is injected by document as well, and its parent is not touched', async () => {
  const w = await boot();
  const p = page(w.chrome, { 0: 'DOC-TOP', 5: 'DOC-FRAME' });
  await ask(w.chrome, sender('https://first.example/embed', 'DOC-FRAME', 5));
  assert.deepEqual(p.ran, { 'DOC-FRAME': ['noeval'] });
  assert.deepEqual(p.targets.at(-1), { tabId: TAB, documentIds: ['DOC-FRAME'] });
  w.end();
});

test('a sender with no document id is injected by frame, as before (didn\'t re-break)', async () => {
  // Chrome has put a document id on every sender since 106 and the floor is
  // 130: this is a sender the worker did not get from Chrome, and most of the
  // harness's senders.
  const w = await boot();
  const p = page(w.chrome, { 0: 'DOC-1' });
  await ask(w.chrome, sender('https://first.example/', null));
  assert.deepEqual(p.ran, { 'DOC-1': ['noeval'] });
  assert.deepEqual([...new Set(p.targets.map((target) => JSON.stringify(target)))], [JSON.stringify({ tabId: TAB, frameIds: [0] })]);
  w.end();
});

test('a frame that is gone stays quiet, and is not counted as a document that moved on', async () => {
  const w = await boot();
  const p = page(w.chrome, {});
  await ask(w.chrome, sender('https://first.example/', null));
  assert.equal(p.targets.length, 1);
  assert.doesNotMatch(JSON.stringify(w.hooks.errorReport), /scriptlet:(inject|bootstrap)/);
  assert.equal(w.hooks.scriptletDiagnosticsSnapshot().injectionsPastTheirDocument, 0);
  w.end();
});

test('a refusal that is not "the document is gone" is reported, document id or not', async () => {
  for (const flags of [{}, BY_DOCUMENT]) {
    const w = await boot(SEED, flags);
    const log = w.chrome.scripting.executeScript;
    w.chrome.scripting.executeScript = async (injection) => {
      await log(injection);
      throw new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.');
    };
    const reply = await ask(w.chrome, sender('https://first.example/', 'DOC-1'));
    assert.equal(reply.error, undefined);
    const report = await w.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' });
    assert.match(JSON.stringify(report), /scriptlet:(inject|bootstrap)/, `reported (flags ${JSON.stringify(flags)})`);
    assert.equal(w.hooks.scriptletDiagnosticsSnapshot().injectionsPastTheirDocument, 0, 'and not counted as a document that moved on');
    w.end();
  }
});

test('a tab that closed under its injection is quiet and is not counted: no document took its place', async () => {
  const w = await boot();
  const log = w.chrome.scripting.executeScript;
  w.chrome.scripting.executeScript = async (injection) => { await log(injection); throw new Error('No tab with id: 7.'); };
  await ask(w.chrome, sender('https://first.example/', 'DOC-1'));
  assert.doesNotMatch(JSON.stringify(w.hooks.errorReport), /scriptlet:(inject|bootstrap)/);
  assert.equal(w.hooks.scriptletDiagnosticsSnapshot().injectionsPastTheirDocument, 0);
  w.end();
});

test('the count is emptied with the rest of the error report', async () => {
  const w = await boot();
  page(w.chrome, { 0: 'DOC-HERE' });
  await ask(w.chrome, sender('https://first.example/', 'DOC-GONE'));
  await ask(w.chrome, sender('https://first.example/', 'DOC-GONE-TOO'));
  assert.equal((await w.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' })).scriptlets.injectionsPastTheirDocument, 2);
  await w.chrome.runtime.sendMessage({ type: 'CLEAR_ERROR_REPORT' });
  assert.equal((await w.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' })).scriptlets.injectionsPastTheirDocument, 0);
  w.end();
});
