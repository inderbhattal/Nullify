/**
 * Hiding by attribute (flag `attributeHides`): the worker's half.
 *
 * The procedural engine hides what it finds with an inline style: `display:
 * none !important` on the element itself. A page reads that with
 * `getAttribute('style')`, and undoes it for good with one
 * `style.removeProperty('display')`.
 *
 * With the flag on, the worker inserts one more user-origin sheet for a
 * document whose engine has something to hide: a single rule,
 * `[token]{display:none!important}`, where `token` is a name drawn for that
 * document. The GET_INIT_DATA reply tells the document its token, and the
 * engine hides by setting that attribute. The page cannot override the rule,
 * and what it can see is an attribute whose name is different in every
 * document.
 *
 * The engine must only ever be given a token whose rule is in its own
 * document: an attribute no rule answers to hides nothing. So the rule has an
 * insertion of its own, which names the document and not the frame; the token
 * is recorded when Chrome has fulfilled that insertion, and told from that
 * record alone. It does not ride in the early sheet, where it would be a rule
 * only if everything written before it ended where it should.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CosmeticEngine } from '../../src/content/cosmetic-engine.js';
import { resolvePageRules } from '../../src/shared/rule-transport.js';
import { parseSheet } from '../helpers/css-syntax-reference.mjs';
import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const PAGE = 'https://example.com/';
const NO_SHEET = 'https://no-sheet.example.org/';
const PLAIN = 'https://plain.example.org/';
const ACTS_ONLY = 'https://acts-only.example.org/';
const TOKEN_SHAPE = /^[a-z][0-9][a-z0-9]{8}$/;
const TOKEN_SHEET = /^\[([a-z][0-9][a-z0-9]{8})\]\{display:none!important\}$/;

function sources() {
  const packaged = samplePackagedSources();
  const cosmetic = packaged.easylist.cosmetic;
  // A hide the engine performs, beside the sample's plain one.
  cosmetic.domainSpecific['example.com'] = ['.site-ad', 'div:has-text(Sponsored)'];
  // Generic hiding is off for this host and it has no CSS of its own: nothing
  // is inserted for it today. It has a hide for the engine all the same.
  cosmetic.domainSpecific['no-sheet.example.org'] = ['div:has-text(Ad)'];
  cosmetic.genericExcludedDomains = ['no-sheet.example.org'];
  // Nothing the engine hides.
  cosmetic.domainSpecific['plain.example.org'] = ['.plain-ad'];
  // Rules for the engine, none of which hides: they take away or restyle.
  cosmetic.domainSpecific['acts-only.example.org'] = [
    'div.ad:remove()', 'div:remove-attr(data-ad)', 'body:remove-class(locked)', 'div:has-text(x):style(color: red)',
  ];
  // One rule each, of the kinds that end in a hide without saying "hide".
  cosmetic.domainSpecific['others.example.org'] = ['.keep:others()'];
  cosmetic.domainSpecific['upward.example.org'] = ['.ad-label:upward(2)'];
  cosmetic.domainSpecific['xpath.example.org'] = [':xpath(//div[@data-ad])'];
  cosmetic.domainSpecific['matches-css.example.org'] = ['div:matches-css(position: fixed)'];
  cosmetic.domainSpecific['style-then-hide.example.org'] = ['div:style(color: red):upward(1)'];
  return packaged;
}

const documentOf = (tabId, frameId, url) => `document:${tabId}:${frameId}:${url}`;
const sender = (url, { frameId = 0, tabId = 1, documentId = documentOf(tabId, frameId, url) } = {}) =>
  ({ url, frameId, ...(documentId === null ? {} : { documentId }), tab: { id: tabId, url } });
const page = (worker, url = PAGE, options = {}) =>
  worker.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} }, sender(url, options));
const commit = (worker, url = PAGE, { frameId = 0, tabId = 1, documentId = documentOf(tabId, frameId, url) } = {}) =>
  worker.hooks.handleCommitted({ tabId, frameId, url, ...(documentId === null ? {} : { documentId }) });
const inserted = (worker) => worker.chrome.calls.entries.filter((call) => call.api === 'scripting.insertCSS');
/** The insertions that carry a token's rule, and the others. */
const tokenSheets = (worker) => inserted(worker).filter((call) => TOKEN_SHEET.test(call.css));
const otherSheets = (worker) => inserted(worker).filter((call) => !TOKEN_SHEET.test(call.css));
const tokenOf = (call) => TOKEN_SHEET.exec(call.css)[1];
const counts = async (worker) => (await worker.chrome.runtime.sendMessage({ type: 'GET_ERROR_REPORT' })).hideTokens;
const ON = { attributeHides: true };
const pause = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));
/** Wait for something the worker is on its way to, however busy the machine is. */
async function until(condition, what) {
  for (let i = 0; i < 5000 && !condition(); i++) await pause();
  assert.ok(condition(), what);
}
/** Let everything that is ready to run, run: no clock in it. */
async function settle(turns = 50) {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function start(flags = null, options = {}) {
  const worker = await loadServiceWorker({
    awaitReady: true,
    packagedSources: sources(),
    seed: flags ? { featureFlags: flags } : {},
    ...options,
  });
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

// ---------------------------------------------------------------------------
// The flag off: what ships
// ---------------------------------------------------------------------------

// Recorded from the worker before the flag existed: the page's part of the
// sheet inserted at the commit of https://example.com/ and the reply to its
// content script, on the sources above. (The generic sheet is read back from
// where the worker stores it: it holds the built-in selectors, which are not
// this file's to pin.)
const PAGE_SHEET = '.site-ad { display: none !important; visibility: hidden !important; }';
const REPLY_WITHOUT_THE_FLAG = '{"isAllowed":false,"cosmeticRules":{"generic":[],"domainSpecific":['
  + '{"selector":"div:has-text(Sponsored)","plan":[{"type":"css","kind":"compound","selector":"div"},{"type":"op","op":"has-text","arg":"Sponsored"}]}'
  + '],"exceptions":[]},"genericProceduralRules":[],"earlyCssApplied":true}';
const genericSheet = async (worker) => (await worker.chrome.storage.local.get('genericCss')).genericCss;

for (const [state, flags] of [['never stored', null], ['stored as false', { attributeHides: false }]]) {
  test(`flag ${state}: the sheet, where it is inserted and the reply are byte for byte what they were`, async () => {
    const worker = await start(flags);

    await commit(worker);
    const sheets = inserted(worker);
    const reply = await page(worker);

    assert.equal(sheets.length, 1);
    assert.equal(sheets[0].css, `${await genericSheet(worker)}\n${PAGE_SHEET}`);
    assert.deepEqual(sheets[0].target, { tabId: 1, frameIds: [0] }, 'by frame, as before');
    assert.equal(sheets[0].origin, 'USER');
    assert.equal(JSON.stringify(reply), REPLY_WITHOUT_THE_FLAG);

    // And a frame that gets no sheet today still gets none.
    worker.chrome.calls.clear();
    await commit(worker, NO_SHEET);
    assert.equal(inserted(worker).length, 0);
    const bare = await page(worker, NO_SHEET);
    assert.equal(bare.earlyCssApplied, false);
    assert.equal('hideToken' in bare, false);
    worker.teardown();
  });
}

test('the flag ships off', async () => {
  const worker = await start();
  assert.equal(worker.hooks.FEATURE_DEFAULTS.attributeHides, false);
  assert.equal(worker.hooks.isFeatureEnabled('attributeHides'), false);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// The flag on
// ---------------------------------------------------------------------------

test('flag on: the token\'s rule is inserted on its own, into the document, and that document is told the token', async () => {
  const worker = await start(ON);

  await commit(worker);
  const reply = await page(worker);

  const [sheet, ...moreSheets] = otherSheets(worker);
  const [tokenSheet, ...moreTokens] = tokenSheets(worker);
  assert.deepEqual([moreSheets.length, moreTokens.length], [0, 0], 'two insertions: the sheet, and the token\'s rule');
  // The early sheet is what it was, text and target: the token is no line of it.
  assert.equal(sheet.css, `${await genericSheet(worker)}\n${PAGE_SHEET}`);
  assert.deepEqual(sheet.target, { tabId: 1, frameIds: [0] });
  assert.equal(inserted(worker)[0], sheet, 'and it is asked for first');
  // Prior code: no such insertion, no such field.
  assert.ok(tokenSheet, 'the token\'s rule was inserted');
  const token = tokenOf(tokenSheet);
  assert.equal(tokenSheet.css, `[${token}]{display:none!important}`);
  assert.equal(tokenSheet.origin, 'USER');
  // The document, not the frame: an insertion that is answered "done" is then
  // in the document that will be told the token, and in no later one.
  assert.deepEqual(tokenSheet.target, { tabId: 1, documentIds: [documentOf(1, 0, PAGE)] });
  assert.equal(reply.hideToken, token);
  assert.deepEqual({ ...reply, hideToken: undefined }, { ...JSON.parse(REPLY_WITHOUT_THE_FLAG), hideToken: undefined },
    'the rest of the reply is what it was');
  // The name cannot be an attribute a browser knows: the second character is a digit.
  assert.match(token, TOKEN_SHAPE);
  // A CSS parser reads the token's sheet as one rule and nothing else.
  const parsed = parseSheet(tokenSheet.css);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.rules.map((rule) => [rule.kind, rule.prelude, rule.block]), [['qualified', `[${token}]`, 'display:none!important']]);
  assert.deepEqual(await counts(worker), { inserted: 1, refused: 0, told: 1 });
  worker.teardown();
});

test('flag on: the token is told when its own insertion was fulfilled, whatever became of the sheet', async () => {
  // The sheet is refused and the token's rule is in: told.
  const sheetRefused = await start(ON);
  const insertCss = sheetRefused.chrome.scripting.insertCSS.bind(sheetRefused.chrome.scripting);
  sheetRefused.chrome.scripting.insertCSS = async (injection) => {
    if (!TOKEN_SHEET.test(injection.css)) throw new Error('Frame with ID 0 was removed.');
    return insertCss(injection);
  };
  await commit(sheetRefused).catch(() => {});
  const told = await page(sheetRefused);
  assert.equal(told.earlyCssApplied, false, 'precondition: the sheet did not land');
  assert.match(told.cssText, /\.site-ad/, 'so it is sent in the reply, as before');
  assert.match(told.hideToken, TOKEN_SHAPE, 'and the token, whose rule is in the document, is told');
  sheetRefused.teardown();

  // The sheet is in and the token's rule is refused: not told.
  const tokenRefused = await start(ON);
  const insertCss2 = tokenRefused.chrome.scripting.insertCSS.bind(tokenRefused.chrome.scripting);
  tokenRefused.chrome.scripting.insertCSS = async (injection) => {
    if (TOKEN_SHEET.test(injection.css)) throw new Error('No document with id document:1:0.');
    return insertCss2(injection);
  };
  await commit(tokenRefused).catch(() => {});
  const silent = await page(tokenRefused);
  // A token read from the record of the sheet: told, with no rule behind it.
  assert.equal(silent.earlyCssApplied, true, 'precondition: the sheet landed');
  assert.equal('hideToken' in silent, false);
  assert.equal(JSON.stringify(silent), REPLY_WITHOUT_THE_FLAG);
  assert.deepEqual(await counts(tokenRefused), { inserted: 0, refused: 1, told: 0 });
  tokenRefused.teardown();
});

test('flag on: every document draws its own token, and a document that commits again keeps the one it has', async () => {
  const worker = await start(ON);
  const tokens = new Set();
  for (let tabId = 1; tabId <= 40; tabId++) {
    worker.chrome.calls.clear();
    await commit(worker, PAGE, { tabId });
    const token = tokenOf(tokenSheets(worker)[0]);
    assert.match(token, TOKEN_SHAPE);
    tokens.add(token);
    assert.equal((await page(worker, PAGE, { tabId })).hideToken, token);
  }
  assert.equal(tokens.size, 40, 'no two documents share a token');
  // The engine checks a token's shape before it uses it as an attribute name,
  // and hides inline when the shape is not the one it knows. The two files
  // must mean the same shape, or every token would be turned down in silence.
  for (const token of tokens) {
    assert.equal(new CosmeticEngine({ hideToken: token })._hideToken, token, `the engine turns down a token the worker drew: ${token}`);
  }

  // A page that comes back from the back/forward cache commits again, as the
  // same document. Its engine has been told a token and is not asked again.
  worker.chrome.calls.clear();
  const first = (await page(worker, PAGE, { tabId: 1 })).hideToken;
  await commit(worker, PAGE, { tabId: 1 });
  assert.equal(tokenOf(tokenSheets(worker)[0]), first, 'the second insertion repeats the rule the engine uses');
  assert.equal((await page(worker, PAGE, { tabId: 1 })).hideToken, first);
  worker.teardown();
});

test('flag on: a token is drawn from the browser\'s random source, all of it', async (t) => {
  const worker = await start(ON);
  // Every byte the worker asks for, in turn: 0 gives the first letter and the
  // first digit, 255 the last of each alphabet it indexes.
  const fills = [new Array(10).fill(0), new Array(10).fill(255), [25, 9, 35, 26, 0, 1, 2, 3, 4, 5]];
  const asked = [];
  t.mock.method(globalThis.crypto, 'getRandomValues', (array) => {
    asked.push(array.length);
    array.set(fills[asked.length - 1]);
    return array;
  });
  // Any other source would be a different token than these bytes spell.
  t.mock.method(Math, 'random', () => { throw new Error('Math.random is not where a token comes from'); });

  const drawn = [];
  for (let tabId = 1; tabId <= 3; tabId++) {
    worker.chrome.calls.clear();
    await commit(worker, PAGE, { tabId });
    drawn.push(tokenOf(tokenSheets(worker)[0]));
  }
  assert.deepEqual(asked, [10, 10, 10]);
  assert.deepEqual(drawn, ['a0aaaaaaaa', 'v5dddddddd', 'z990abcdef']);
  worker.teardown();
});

test('flag on: a frame with a hide for the engine and no sheet is inserted the token\'s rule alone', async () => {
  const worker = await start(ON);
  await commit(worker, NO_SHEET);
  const sheets = inserted(worker);
  // Prior code, and the flag off (pinned above): no insertion at all.
  assert.equal(sheets.length, 1);
  const token = tokenOf(sheets[0]);
  assert.deepEqual(sheets[0].target, { tabId: 1, documentIds: [documentOf(1, 0, NO_SHEET)] });
  const reply = await page(worker, NO_SHEET);
  assert.equal(reply.hideToken, token);
  // No sheet of its own was inserted, and the reply still says so.
  assert.equal(reply.earlyCssApplied, false);
  worker.teardown();
});

test('flag on: which frames are given a token: those whose engine can hide, and no other', async () => {
  const urls = {
    'a plain hide only': [PLAIN, false],
    'rules that take away or restyle': [ACTS_ONLY, false],
    'nothing listed': ['https://nothing-listed.example.net/', false],
    ':has-text()': [PAGE, true],
    ':others()': ['https://others.example.org/', true],
    ':upward()': ['https://upward.example.org/', true],
    ':xpath()': ['https://xpath.example.org/', true],
    ':matches-css()': ['https://matches-css.example.org/', true],
    'a restyle that is not the last step': ['https://style-then-hide.example.org/', true],
  };
  // One worker at a time: the harness gives the worker that was loaded last
  // the `chrome` global.
  async function visit(flags) {
    const worker = await start(flags);
    const seen = {};
    for (const [what, [url]] of Object.entries(urls)) {
      worker.chrome.calls.clear();
      await commit(worker, url);
      seen[what] = { sheets: otherSheets(worker), tokens: tokenSheets(worker), reply: await page(worker, url) };
    }
    worker.teardown();
    return seen;
  }
  const without = await visit(null);
  const withFlag = await visit(ON);

  for (const [what, [url, earnsToken]] of Object.entries(urls)) {
    assert.deepEqual(withFlag[what].sheets, without[what].sheets, `${what}: the same sheet, byte for byte, by frame`);
    assert.equal(withFlag[what].tokens.length, earnsToken ? 1 : 0, `${what} (${url}): a token's rule`);
    assert.equal('hideToken' in withFlag[what].reply, earnsToken, `${what}: the token in the reply`);
    if (!earnsToken) assert.equal(JSON.stringify(withFlag[what].reply), JSON.stringify(without[what].reply), `${what}: the same reply`);
  }
  assert.equal(resolvePageRules(withFlag['rules that take away or restyle'].reply).domainSpecific.length, 4,
    'precondition: that host does have procedural rules, none of which hides');
});

test('flag on: a generic procedural hide earns every frame a token, but one where generic hiding is off', async () => {
  const packaged = sources();
  packaged.easylist.cosmetic.generic = ['.generic-ad', 'div:has-text(Generic sponsor)'];
  packaged.easylist.cosmetic.domainSpecific['no-sheet.example.org'] = ['.own'];
  const worker = await start(ON, { packagedSources: packaged });
  await commit(worker, PLAIN);
  assert.equal(tokenSheets(worker).length, 1, 'a host with no procedural rule of its own');
  assert.match((await page(worker, PLAIN)).hideToken, TOKEN_SHAPE);
  assert.equal((await page(worker, PLAIN)).genericProceduralRules.length, 1, 'precondition: the generic rule travels to it');

  worker.chrome.calls.clear();
  await commit(worker, NO_SHEET);
  assert.equal(tokenSheets(worker).length, 0, 'generic hiding is off there: the rule does not travel, and no token');
  assert.equal((await page(worker, NO_SHEET)).genericProceduralRules.length, 0);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// When a document is not told a token
// ---------------------------------------------------------------------------

test('flag on: no token for a request that beats its commit, nor for one that is not held for it', async () => {
  const worker = await start({ ...ON, docStartScriptlets: true });
  // Before the commit.
  const early = await page(worker);
  assert.equal(early.earlyCssApplied, false);
  assert.equal('hideToken' in early, false);

  // While the insertions are out, with scriptlets in the reply (example.com
  // has one, and under `docStartScriptlets` it travels in the reply): not held.
  const held = holdInsertCss(worker);
  const committing = commit(worker, PAGE, { tabId: 2 });
  await until(() => held.length === 2, 'precondition: both insertions are out');
  const racing = await page(worker, PAGE, { tabId: 2 });
  assert.equal(typeof racing.scriptlets, 'string');
  assert.notEqual(racing.scriptlets, '', 'precondition: this reply carries scriptlets');
  assert.equal('hideToken' in racing, false, 'the token whose rule is still on its way is not told');
  for (const one of held) one.fulfil();
  await committing;
  assert.match((await page(worker, PAGE, { tabId: 2 })).hideToken, TOKEN_SHAPE, 'once it is in, it is');
  worker.teardown();
});

test('flag on: a reply that waits for the sheet waits for the token\'s rule as well', async () => {
  const worker = await start(ON);
  // No bound on the wait here: what is asked is whether the reply is held
  // for the insertion, and a bound that a busy machine can run out is
  // another test's subject.
  worker.hooks.CONFIG.EARLY_CSS_REPLY_WAIT_MS = 600_000;
  const held = holdInsertCss(worker);
  const committing = commit(worker, NO_SHEET);
  await until(() => held.length === 1, 'precondition: the token\'s insertion is out');
  let answered = false;
  const asking = page(worker, NO_SHEET).then((reply) => { answered = true; return reply; });
  await settle();
  assert.equal(answered, false, 'the reply is held for it');
  held[0].fulfil();
  await committing;
  assert.equal((await asking).hideToken, tokenOf(held[0].injection));
  worker.teardown();
});

test('flag on: no token when the wait is given up', { timeout: 10_000 }, async () => {
  const worker = await start(ON);
  worker.hooks.CONFIG.EARLY_CSS_REPLY_WAIT_MS = 40;
  const held = holdInsertCss(worker);
  const committing = commit(worker, NO_SHEET);
  await until(() => held.length === 1, 'precondition: the token\'s insertion is out');
  const reply = await page(worker, NO_SHEET);
  assert.equal('hideToken' in reply, false);
  held[0].fulfil();
  await committing;
  worker.teardown();
});

test('flag on: without a document id on the commit no token is drawn; without one on the sender, none is told', async () => {
  const worker = await start(ON);
  // A commit that names no document: the sheet by frame, as always, and nothing else.
  await commit(worker, PAGE, { documentId: null });
  assert.equal(tokenSheets(worker).length, 0);
  assert.equal(otherSheets(worker).length, 1);
  assert.equal('hideToken' in (await page(worker, PAGE)), false);

  // A sender that names no document is not told another's token.
  await commit(worker, PAGE, { tabId: 3 });
  assert.equal(tokenSheets(worker).length, 1, 'precondition: this document has a token');
  const anonymous = await page(worker, PAGE, { tabId: 3, documentId: null });
  assert.equal('hideToken' in anonymous, false);
  worker.teardown();
});

test('flag on: a token is told to the document its rule was inserted into, and to no other', async () => {
  const worker = await start(ON);
  // Document A commits and its token's rule lands.
  await commit(worker, PAGE, { documentId: 'document-A' });
  const tokenA = tokenOf(tokenSheets(worker)[0]);

  // The frame reloads: same tab, frame and URL, another document. Its own
  // insertions are refused.
  worker.chrome.scripting.insertCSS = async () => { throw new Error('No document with id document-B.'); };
  await commit(worker, PAGE, { documentId: 'document-B' }).catch(() => {});
  const replyB = await page(worker, PAGE, { documentId: 'document-B' });
  assert.equal('hideToken' in replyB, false, 'B is not told A\'s token');
  assert.equal((await page(worker, PAGE, { documentId: 'document-A' })).hideToken, tokenA, 'A still is');
  worker.teardown();
});

test('flag on, with `singleCssInjection` off: the token has its own insertion, and is told all the same', async () => {
  const worker = await start({ ...ON, singleCssInjection: false });
  await commit(worker);
  const reply = await page(worker);
  assert.equal('earlyCssApplied' in reply, false, 'nothing is reported about the sheet');
  assert.equal(reply.hideToken, tokenOf(tokenSheets(worker)[0]));
  worker.teardown();
});

test('the flag switched off in mid-life: a token that was drawn is no longer told', async () => {
  const worker = await start(ON);
  await commit(worker);
  assert.equal(typeof (await page(worker)).hideToken, 'string', 'precondition: this document has a token, and is told it');

  // The worker re-reads its flags when it rebuilds its caches. The token's
  // rule is still in the document; the engine of a document that asks now is
  // not to use it.
  await worker.chrome.storage.local.set({ featureFlags: { attributeHides: false } });
  await worker.hooks.refreshMemoryCache();
  const reply = await page(worker);
  assert.equal(reply.earlyCssApplied, true);
  assert.equal('hideToken' in reply, false);
  worker.teardown();
});

test('flag on: closing the tab forgets the token', async () => {
  const worker = await start(ON);
  await commit(worker);
  assert.equal(typeof (await page(worker)).hideToken, 'string');
  worker.chrome.tabs.onRemoved._fire(1, {});
  const reply = await page(worker);
  assert.equal(reply.earlyCssApplied, false);
  assert.equal('hideToken' in reply, false);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// With the WASM core: what ships. Last, because once the core is loaded every
// later worker in this file has it.
// ---------------------------------------------------------------------------

test('flag on, WASM core: the core\'s own plans are read the same way', async () => {
  const worker = await start(ON, { wasm: 'real' });
  await commit(worker);
  const token = tokenOf(tokenSheets(worker)[0]);
  assert.match(token, TOKEN_SHAPE);
  assert.equal((await page(worker)).hideToken, token);

  for (const [url, earnsToken] of [
    [ACTS_ONLY, false], ['https://others.example.org/', true], ['https://upward.example.org/', true],
    ['https://xpath.example.org/', true], ['https://matches-css.example.org/', true],
  ]) {
    worker.chrome.calls.clear();
    await commit(worker, url);
    assert.equal(tokenSheets(worker).length, earnsToken ? 1 : 0, url);
  }
  assert.equal(resolvePageRules(await page(worker, ACTS_ONLY)).domainSpecific.length, 4, 'precondition: they are there');
  worker.teardown();
});
