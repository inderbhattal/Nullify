/**
 * `:style()` rules in the page's style sheet (flag `declarativeStyleRules`).
 *
 * A rule such as `nytimes.com##body:style(overflow: initial !important)` is a
 * CSS rule in everything but spelling. It used to be a procedural rule all the
 * same: it travelled to the content script in the GET_INIT_DATA reply, the
 * cosmetic engine was constructed for it, found the elements, and wrote the
 * declarations onto each as an inline style, which the page can read and take
 * off again. With the flag on the worker writes such a rule into the
 * user-origin sheet it inserts for every document anyway, and the engine never
 * hears of it. On about half the sites that have procedural rules no engine is
 * needed at all then.
 *
 * The translation itself is pinned in src/background/style-rules.test.mjs.
 * These tests are about the worker: what it inserts, what it replies, what it
 * stores, and that with the flag off all three are what they were.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PROC_OP_REGEX, isProceduralSelector } from '../../src/shared/proc-ops.js';
import { decodeBinaryPayload, decodeBinaryRules, resolvePageRules } from '../../src/shared/rule-transport.js';
import { isSelfContainedStyleRule } from '../../src/shared/css-self-contained.js';
import { ROOT_GUARD, styleRuleCss } from '../../src/background/style-rules.js';
import { parseSheet } from '../helpers/css-syntax-reference.mjs';
import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const PAGE = 'https://example.com/';
const STYLE_ONLY = 'https://style-only.example.org/';
const STAYS = 'https://stays.example.org/';
const EXCEPTED = 'https://excepted.example.org/';

/** The sample sources, with `:style()` rules of every kind this file is about. */
function sources() {
  const packaged = samplePackagedSources();
  const cosmetic = packaged.easylist.cosmetic;
  cosmetic.domainSpecific['example.com'] = [
    '.site-ad',
    'body:style(overflow: auto !important)',
    '.overlay-open:style(display: none !important; top: 0 !important)',
    'div:has-text(Sponsored)',
  ];
  // Nothing but rules a style sheet can carry.
  cosmetic.domainSpecific['style-only.example.org'] = [
    'html:style(overflow: visible !important)',
    '#wall:style(display: none !important)',
  ];
  // Rules that look the part and are not.
  cosmetic.domainSpecific['stays.example.org'] = [
    'div:has-text(x):style(color: red !important)',
    '.bg:style(background: url(https://tracker.example/p.png))',
  ];
  cosmetic.domainSpecific['excepted.example.org'] = [
    'body:style(overflow: auto !important)',
    '.kept:style(color: red)',
  ];
  cosmetic.exceptions = { 'excepted.example.org': ['body:style(overflow: auto !important)'] };
  return packaged;
}

const documentOf = (tabId, frameId, url) => `document:${tabId}:${frameId}:${url}`;
const sender = (url, frameId = 0, tabId = 1) => ({ url, frameId, documentId: documentOf(tabId, frameId, url), tab: { id: tabId, url } });
const page = (worker, url = PAGE) => worker.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} }, sender(url));
const commit = (worker, url = PAGE) => worker.hooks.handleCommitted({ tabId: 1, frameId: 0, url, documentId: documentOf(1, 0, url) });
const inserted = (worker) => worker.chrome.calls.entries.filter((call) => call.api === 'scripting.insertCSS');
const ON = { featureFlags: { declarativeStyleRules: true } };

async function start(options = {}, previous = null) {
  previous?.teardown();
  const worker = await loadServiceWorker({
    awaitReady: true,
    packagedSources: sources(),
    ...(previous ? { stub: previous.chrome, idb: previous.idb } : {}),
    ...options,
  });
  worker.hooks.cancelPendingStatsPersistForTest();
  return worker;
}

/** One document's life: the commit's insertion, then the content script's request. */
async function load(worker, url = PAGE) {
  worker.chrome.calls.clear();
  await commit(worker, url);
  const sheets = inserted(worker);
  const reply = await page(worker, url);
  return { sheets, css: sheets.map((call) => call.css).join('\n'), reply, rules: resolvePageRules(reply) };
}

/** What content-main.js asks before it constructs the engine (pinned to its source in the test that relies on it). */
const isProceduralRule = (rule) => typeof rule === 'object' || (typeof rule === 'string' && PROC_OP_REGEX.test(rule));
const needsEngine = (rules) => rules.generic.some(isProceduralRule) || rules.domainSpecific.some(isProceduralRule)
  || rules.exceptions.length > 0;
const CONTENT_MAIN = readFileSync(fileURLToPath(new URL('../../src/content/content-main.js', import.meta.url)), 'utf8');
const selectorsOf = (rules) => rules.domainSpecific.map((rule) => (typeof rule === 'string' ? rule : rule.selector));

// ---------------------------------------------------------------------------
// The flag off: what ships
// ---------------------------------------------------------------------------

// Recorded from the worker at 4022473, before the flag existed: the page's
// part of the sheet inserted at the commit of https://example.com/, and the
// reply to its content script, on the sources above. The sheet's other part
// is the generic sheet, which holds the built-in selectors as well and is not
// this file's to pin: it is read back from where the worker stores it.
const PAGE_SHEET_WITHOUT_THE_FLAG = '.site-ad { display: none !important; visibility: hidden !important; }';
const sheetWithoutTheFlag = async (worker) =>
  `${(await worker.chrome.storage.local.get('genericCss')).genericCss}\n${PAGE_SHEET_WITHOUT_THE_FLAG}`;
const REPLY_WITHOUT_THE_FLAG = '{"isAllowed":false,"cosmeticRules":{"generic":[],"domainSpecific":['
  + '{"selector":"body:style(overflow: auto !important)","plan":[{"type":"css","kind":"compound","selector":"body"},{"type":"op","op":"style","arg":"overflow: auto !important"}]},'
  + '{"selector":".overlay-open:style(display: none !important; top: 0 !important)","plan":[{"type":"css","kind":"compound","selector":".overlay-open"},{"type":"op","op":"style","arg":"display: none !important; top: 0 !important"}]},'
  + '{"selector":"div:has-text(Sponsored)","plan":[{"type":"css","kind":"compound","selector":"div"},{"type":"op","op":"has-text","arg":"Sponsored"}]}'
  + '],"exceptions":[]},"genericProceduralRules":[],"earlyCssApplied":true}';

for (const [state, seed] of [
  ['never stored', {}],
  ['stored as false', { featureFlags: { declarativeStyleRules: false } }],
]) {
  test(`flag ${state}: the sheet, the reply and the stored bundle are byte for byte what they were`, async () => {
    const worker = await start({ seed });

    const { sheets, reply } = await load(worker);

    assert.equal(sheets.length, 1, 'one insertion, as before');
    assert.equal(sheets[0].css, await sheetWithoutTheFlag(worker));
    assert.match(sheets[0].css, /\.generic-ad \{ display: none !important; visibility: hidden !important; \}\n\.site-ad \{/,
      'the generic sheet, then the page\'s');
    assert.deepEqual(sheets[0].target, { tabId: 1, frameIds: [0] });
    assert.equal(JSON.stringify(reply), REPLY_WITHOUT_THE_FLAG);
    const stored = await worker.hooks.db.getPageBundle('example.com', worker.hooks.getActiveRuleDataVersion());
    assert.equal(stored.format, 'user-css-apart', 'the stored bundle names the format it always named');
    assert.equal(stored.cssText, PAGE_SHEET_WITHOUT_THE_FLAG);
    assert.equal(stored.rules.domainSpecific.length, 3);
    worker.teardown();
  });
}

test('the flag ships off', async () => {
  const worker = await start();
  assert.equal(worker.hooks.FEATURE_DEFAULTS.declarativeStyleRules, false);
  assert.equal(worker.hooks.isFeatureEnabled('declarativeStyleRules'), false);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// The flag on
// ---------------------------------------------------------------------------

test('flag on: a :style() rule is in the sheet the worker inserts and not among the procedural rules', async () => {
  const worker = await start({ seed: ON });

  const { sheets, css, reply, rules } = await load(worker);

  assert.equal(sheets.length, 1, 'still one insertion per document');
  assert.deepEqual(sheets[0].target, { tabId: 1, frameIds: [0] });
  assert.equal(sheets[0].origin, 'USER');
  // Prior code: neither line is in the sheet, both rules are in the reply.
  assert.ok(css.split('\n').includes('body{overflow: auto !important}'), css);
  assert.ok(css.split('\n').includes('.overlay-open{top: 0 !important}'), css);
  assert.ok(css.split('\n').includes(`.overlay-open${ROOT_GUARD}{display: none !important}`), css);
  assert.deepEqual(selectorsOf(rules), ['div:has-text(Sponsored)'], 'what needs the engine still reaches it');
  assert.equal(reply.earlyCssApplied, true);
  assert.equal('cssText' in reply, false, 'and the sheet does not travel a second time');
  // The lists' hides are still there, and come first.
  assert.ok(css.startsWith(`${await sheetWithoutTheFlag(worker)}\n`), css);
  worker.teardown();
});

test('flag on: a document whose sheet is not confirmed in is sent what it is sent with the flag off, and no translated rule as CSS', async () => {
  // The request beats the commit, or the insertion is refused: the worker
  // cannot say the user-origin sheet is in, and the content script will add
  // the CSS it is sent as a <style> element of the page. A translated rule in
  // there would be an author rule, which a page's own `!important` outranks
  // where it did not outrank the engine's inline style, and its text, the
  // root guard included, would be readable through `document.styleSheets`.
  // So such a document gets the rules in the engine's form, as it always has.
  const off = await start();
  const replyOff = await page(off);
  off.teardown();

  const worker = await start({ seed: ON });
  const early = await page(worker);
  assert.equal(early.earlyCssApplied, false);
  // Prior code: the translated rules were in `cssText`, and not among the rules.
  assert.equal(JSON.stringify(early), JSON.stringify(replyOff), 'byte for byte the reply of a worker without the flag');
  assert.deepEqual(selectorsOf(resolvePageRules(early)), [
    'body:style(overflow: auto !important)',
    '.overlay-open:style(display: none !important; top: 0 !important)',
    'div:has-text(Sponsored)',
  ]);
  assert.equal(early.cssText, PAGE_SHEET_WITHOUT_THE_FLAG);
  assert.equal(JSON.stringify(early).includes(':not(:root'), false, 'the guard\'s text travels in no reply');

  // The same when Chrome refuses the insertion.
  worker.chrome.scripting.insertCSS = async () => { throw new Error('Frame with ID 0 was removed.'); };
  await worker.hooks.handleCommitted({ tabId: 2, frameId: 0, url: PAGE, documentId: 'refused' }).catch(() => {});
  const refused = await worker.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} },
    { url: PAGE, frameId: 0, documentId: 'refused', tab: { id: 2, url: PAGE } });
  assert.equal(JSON.stringify(refused), JSON.stringify(replyOff));
  worker.teardown();
});

test('flag on: the reply follows what the document\'s own sheet carried, not the flag or the index as they are now', async () => {
  const worker = await start();
  const fullSet = selectorsOf(resolvePageRules(await page(worker)));
  assert.equal(fullSet.length, 3, 'precondition: three procedural rules with the flag off');

  // Off to on, between a document's commit and its request. Its sheet has no
  // translated rule in it; the bundle by now has both forms.
  await commit(worker, PAGE);
  await worker.chrome.storage.local.set(ON);
  await worker.hooks.refreshMemoryCache();
  const offThenOn = await page(worker, PAGE);
  assert.equal(offThenOn.earlyCssApplied, true);
  // A worker that read the flag at the request: one rule, and the other two nowhere.
  assert.deepEqual(selectorsOf(resolvePageRules(offThenOn)), fullSet, 'every rule reaches the engine');

  // A document that commits now gets them in its sheet, and the short set.
  const second = 'https://example.com/second';
  const confirmed = await load(worker, second);
  assert.ok(confirmed.css.includes('body{overflow: auto !important}'));
  assert.deepEqual(selectorsOf(confirmed.rules), ['div:has-text(Sponsored)']);

  // The index changes under a document whose sheet is in: the user adds a
  // rule, and the page's translated rules are no longer the ones its sheet
  // carries. It is sent everything.
  const third = 'https://example.com/third';
  await commit(worker, third);
  const applied = await worker.chrome.runtime.sendMessage({
    type: 'SET_USER_FILTERS', payload: { filters: 'example.com##.late:style(color: blue !important)' },
  });
  assert.equal(applied.error, undefined, JSON.stringify(applied));
  const rebuilt = await page(worker, third);
  assert.equal(rebuilt.earlyCssApplied, true);
  assert.deepEqual(selectorsOf(resolvePageRules(rebuilt)), [...fullSet, '.late:style(color: blue !important)']);

  // On to off, the other way round: the sheet has the rules, the reply has
  // them too. Applied twice, which costs nothing; never lost.
  const fourth = 'https://example.com/fourth';
  await commit(worker, fourth);
  await worker.chrome.storage.local.set({ featureFlags: { declarativeStyleRules: false } });
  await worker.hooks.refreshMemoryCache();
  assert.equal(selectorsOf(resolvePageRules(await page(worker, fourth))).length, 4);
  worker.teardown();
});

test('flag change: a commit in the moment the flags are re-read is served by a bundle of the new state', async () => {
  const worker = await start();
  await worker.hooks.getCosmeticBundleForPage('example.com');
  assert.equal(worker.hooks.hasCachedDomainRules('example.com'), true, 'precondition: a bundle of the old state is in memory');

  await worker.chrome.storage.local.set(ON);
  const getDynamicRules = worker.chrome.declarativeNetRequest.getDynamicRules.bind(worker.chrome.declarativeNetRequest);
  let committed = false;
  worker.chrome.declarativeNetRequest.getDynamicRules = async (...args) => {
    if (!committed) {
      committed = true;
      await commit(worker, PAGE);
    }
    return getDynamicRules(...args);
  };
  worker.chrome.calls.clear();
  await worker.hooks.refreshMemoryCache();

  assert.equal(committed, true, 'precondition: a commit was handled inside the refresh');
  const [sheet] = inserted(worker);
  // The early injection reading the cache without asking what state a bundle
  // was built for: the old bundle's sheet, and no translated rule in it.
  assert.ok(sheet.css.split('\n').includes('body{overflow: auto !important}'), sheet.css.slice(-200));
  worker.teardown();
});

test('flag on: a host whose only procedural rules are :style() rules is sent none, and needs no engine', async () => {
  const off = await start();
  const before = await load(off, STYLE_ONLY);
  assert.equal(selectorsOf(before.rules).length, 2, 'precondition: today both rules go to the engine');
  assert.equal(needsEngine(before.rules), true);
  off.teardown();

  const worker = await start({ seed: ON });
  const { css, reply, rules } = await load(worker, STYLE_ONLY);
  assert.deepEqual(reply.cosmeticRules, { generic: [], domainSpecific: [], exceptions: [] });
  assert.equal(needsEngine(rules), false, 'content-main.js returns before it constructs the engine');
  // `needsEngine` above is that file's own question, word for word.
  assert.match(CONTENT_MAIN, /const isProceduralRule = \(r\) => typeof r === 'object' \|\| \(typeof r === 'string' && PROC_OP_REGEX\.test\(r\)\);/);
  assert.match(CONTENT_MAIN, /const hasProcedural = finalRules\?\.generic\?\.some\(isProceduralRule\) \|\|\s+finalRules\?\.domainSpecific\?\.some\(isProceduralRule\);/);
  const bailsOut = CONTENT_MAIN.indexOf('if (!hasProcedural && !hasExceptions) return;');
  assert.notEqual(bailsOut, -1, 'content-main.js no longer asks the question this test copies');
  assert.equal(CONTENT_MAIN.indexOf('new CosmeticEngine('), CONTENT_MAIN.lastIndexOf('new CosmeticEngine('), 'one place constructs the engine');
  assert.ok(bailsOut < CONTENT_MAIN.indexOf('new CosmeticEngine('), 'and it comes after the question');
  assert.ok(css.split('\n').includes('html{overflow: visible !important}'), css);
  assert.ok(css.split('\n').includes(`#wall${ROOT_GUARD}{display: none !important}`), css);
  worker.teardown();
});

test('flag on: a rule the sheet cannot carry safely stays a procedural rule', async () => {
  const worker = await start({ seed: ON });
  const { css, rules } = await load(worker, STAYS);
  assert.deepEqual(selectorsOf(rules), [
    'div:has-text(x):style(color: red !important)',
    '.bg:style(background: url(https://tracker.example/p.png))',
  ]);
  assert.doesNotMatch(css, /tracker\.example|color: red/);
  worker.teardown();
});

test('flag on: an exception for the exact rule keeps it out of the sheet', async () => {
  const worker = await start({ seed: ON });
  const { css, rules } = await load(worker, EXCEPTED);
  assert.doesNotMatch(css, /overflow/, 'the excepted rule is not in the sheet');
  assert.ok(css.split('\n').includes('.kept{color: red}'), 'the rule beside it is');
  // Without the WASM core the builder does not apply an exception to a
  // procedural rule, flag or no flag: the rule is left to it, and it does
  // what it did. (With the core it is gone: see the last test of this file.)
  assert.deepEqual(selectorsOf(rules), ['body:style(overflow: auto !important)']);
  worker.teardown();
});

test('flag on: the user\'s own :style() rules are translated like the lists\'', async () => {
  const worker = await start({
    seed: {
      ...ON,
      userCosmeticRules: {
        generic: ['.mine:style(outline: 1px solid red !important)'],
        domainSpecific: { 'example.com': ['#own:style(display: none !important)', '.user-hide'] },
        genericExceptions: [],
        domainExceptions: {},
      },
    },
  });
  const { css, rules } = await load(worker);
  assert.ok(css.split('\n').includes('.mine{outline: 1px solid red !important}'), css);
  assert.ok(css.split('\n').includes(`#own${ROOT_GUARD}{display: none !important}`), css);
  assert.match(css, /\.user-hide \{ display: none !important/, 'the user\'s plain hides are where they were');
  // Where the translated rules stand: after the lists' hides and before the
  // user's own CSS, which so has the last word where two rules are equal.
  const lines = css.split('\n');
  const at = (line) => lines.findIndex((one) => one.startsWith(line));
  assert.ok(at('.site-ad {') < at('body{overflow'), 'after the lists\' hides');
  assert.ok(at('body{overflow') < at('.user-hide {') && at('.mine{') < at('.user-hide {'), 'before the user\'s CSS');
  assert.deepEqual(selectorsOf(rules), ['div:has-text(Sponsored)']);
  worker.teardown();
});

// ---------------------------------------------------------------------------
// The flag changes
// ---------------------------------------------------------------------------

test('a bundle stored under one state of the flag is not served under the other, and switching back restores today\'s bytes', async () => {
  const version = (worker) => worker.hooks.getActiveRuleDataVersion();
  const storedBundle = async (worker) => JSON.stringify(await worker.hooks.db.getPageBundle('example.com', version(worker)));

  const first = await start();
  const offLoad = await load(first);
  const offStored = await storedBundle(first);
  assert.equal(offLoad.sheets[0].css, await sheetWithoutTheFlag(first), 'precondition');

  // The same profile, the flag switched on (a worker reads flags when it starts).
  await first.chrome.storage.local.set(ON);
  const second = await start({}, first);
  assert.equal(second.hooks.isFeatureEnabled('declarativeStyleRules'), true);
  const onLoad = await load(second);
  // Prior code (one format name): the stored bundle is a hit and the rule is still procedural.
  assert.ok(onLoad.css.split('\n').includes('body{overflow: auto !important}'), onLoad.css);
  assert.deepEqual(selectorsOf(onLoad.rules), ['div:has-text(Sponsored)']);
  const storedOn = JSON.parse(await storedBundle(second));
  assert.equal(storedOn.format, 'user-css-apart+style-css', 'and the store holds the new one');
  // Both forms are stored: the whole set as it always was, and beside it the
  // translated rules as text with the set that is left.
  assert.equal(storedOn.rules.domainSpecific.length, 3);
  assert.equal(storedOn.cssText, PAGE_SHEET_WITHOUT_THE_FLAG);
  assert.equal(storedOn.sheet.rules.domainSpecific.length, 1);
  assert.equal(storedOn.sheet.styleCss.split('\n').length, 3);

  // And off again.
  await second.chrome.storage.local.set({ featureFlags: { declarativeStyleRules: false } });
  const third = await start({}, second);
  const backLoad = await load(third);
  assert.equal(backLoad.sheets[0].css, await sheetWithoutTheFlag(third));
  assert.equal(JSON.stringify(backLoad.reply), REPLY_WITHOUT_THE_FLAG);
  assert.equal(await storedBundle(third), offStored, 'the stored bundle is the one the first worker stored');
  third.teardown();
});

test('a bundle held in memory does not outlive a flag change in the same worker life', async () => {
  const worker = await start();
  const before = await worker.hooks.getCosmeticBundleForPage('example.com');
  assert.equal(before.rules.domainSpecific.length, 3, 'precondition: built with the flag off, and now in memory');
  assert.equal(worker.hooks.hasCachedDomainRules('example.com'), true);

  // The worker re-reads its flags in `refreshMemoryCache`, which also runs
  // when a cache has to be rebuilt in mid-life. Between the moment the new
  // flags are in place and the moment that function clears the bundles it
  // awaits Chrome: a lookup in that window must not be handed the old bundle.
  await worker.chrome.storage.local.set(ON);
  const getDynamicRules = worker.chrome.declarativeNetRequest.getDynamicRules.bind(worker.chrome.declarativeNetRequest);
  let during = null;
  worker.chrome.declarativeNetRequest.getDynamicRules = async (...args) => {
    during ??= await worker.hooks.getCosmeticBundleForPage('example.com');
    return getDynamicRules(...args);
  };
  await worker.hooks.refreshMemoryCache();

  assert.notEqual(during, null, 'precondition: a lookup ran inside the refresh');
  // Prior code: the bundle from memory, built for the other state and with
  // nothing for a sheet in it.
  assert.equal(during.format, 'user-css-apart+style-css');
  assert.deepEqual(during.sheet.rules.domainSpecific.map((rule) => rule.selector), ['div:has-text(Sponsored)']);
  assert.equal(during.rules.domainSpecific.length, 3, 'beside the whole set, for a document whose sheet is not confirmed');
  worker.teardown();
});

// ---------------------------------------------------------------------------
// Rules written to break the sheet
// ---------------------------------------------------------------------------

const CORPUS = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/style-rule-attack-corpus.json', import.meta.url)), 'utf8'));

/** A worker with every corpus line as a rule for example.com, and what its top frame is given. */
async function withCorpus(flags, wasm) {
  const packaged = samplePackagedSources();
  packaged.easylist.cosmetic.domainSpecific['example.com'] = ['.first-sentinel', ...CORPUS.styleRules, ...CORPUS.selectors, '.last-sentinel'];
  const worker = await loadServiceWorker({
    awaitReady: true,
    packagedSources: packaged,
    seed: {
      ...(flags || {}),
      userCosmeticRules: { generic: [], domainSpecific: { 'example.com': ['.user-after'] }, genericExceptions: [], domainExceptions: {} },
    },
    ...(wasm ? { wasm } : {}),
  });
  worker.hooks.cancelPendingStatsPersistForTest();
  const { css, reply } = await load(worker);
  const isSafe = worker.hooks.isSafeCssSelector;
  worker.teardown();
  return { css, engine: selectorsOf(resolvePageRules(reply)), isSafe };
}

for (const wasm of [null, 'real']) {
  test(`hostile :style() rules${wasm ? ', WASM core' : ''}: whatever is written is a rule of its own, and the rules around it are whole`, async () => {
    const without = await withCorpus(null, wasm);
    const { css, engine, isSafe } = await withCorpus(ON, wasm);

    const { rules, errors } = parseSheet(css);
    assert.deepEqual(errors, [], 'a CSS parser reads the sheet without an error');
    assert.deepEqual(rules.filter((rule) => rule.kind !== 'qualified' || rule.eof).map((rule) => `${rule.kind}: ${rule.prelude}`), [],
      'every rule is a style rule, and closed');
    const preludes = rules.flatMap((rule) => rule.prelude.split(/,\s*\n?/).map((one) => one.trim()));
    for (const sentinel of ['.generic-ad', '.first-sentinel', '.last-sentinel', '.user-after']) {
      assert.ok(preludes.includes(sentinel), `${sentinel} is no longer a rule of the sheet`);
    }

    const translated = new Set();
    for (const body of CORPUS.styleRules) {
      const written = styleRuleCss(body, isSafe);
      if (written === null) continue;
      translated.add(body.trim());
      for (const rule of written) {
        assert.equal(isSelfContainedStyleRule(rule), true, rule);
        assert.ok(css.split('\n').includes(rule), `translated, and not a line of the sheet: ${rule}`);
      }
    }
    assert.ok(translated.size >= 5 && translated.size < CORPUS.styleRules.length,
      `${translated.size} of ${CORPUS.styleRules.length} corpus rules are harmless and were translated`);
    // The engine's share: what it is sent without the flag, less what the sheet took. Nothing else moved.
    assert.deepEqual(engine, without.engine.filter((selector) => !translated.has(selector)));
    assert.ok(engine.length > 10, `${engine.length} corpus rules are left to the engine`);
  });
}

// ---------------------------------------------------------------------------
// The shipped lists
// ---------------------------------------------------------------------------

const COMPILED = fileURLToPath(new URL('../../rules/cosmetic-rules.json', import.meta.url));
const shipped = existsSync(COMPILED) ? JSON.parse(readFileSync(COMPILED, 'utf8')) : null;
const NEEDS_RULES = shipped && Object.keys(shipped.domainSpecific).length > 100
  ? false
  : 'the compiled lists are not built (npm run build:rules)';

test('shipped lists: how many :style() rules the sheet takes, how many it guards, and which stay', { skip: NEEDS_RULES }, async () => {
  const worker = await start();
  const isSafe = worker.hooks.isSafeCssSelector;
  const count = { procedural: 0, styleRules: 0, translated: 0, guarded: 0, twoRules: 0, notImportant: 0, stay: [] };
  const scopes = { withProcedural: 0, engineFree: 0 };
  for (const [scope, selectors] of Object.entries(shipped.domainSpecific)) {
    let procedural = 0;
    let left = 0;
    for (const selector of selectors) {
      if (selector.startsWith('__exception__') || !isProceduralSelector(selector)) continue;
      procedural += 1;
      const at = selector.toLowerCase().lastIndexOf(':style(');
      const plain = at !== -1 && selector.endsWith(')') && !isProceduralSelector(selector.slice(0, at));
      if (plain) count.styleRules += 1;
      const rules = styleRuleCss(selector, isSafe);
      if (rules === null) {
        left += 1;
        if (plain) count.stay.push(`${scope}##${selector}`);
        continue;
      }
      assert.equal(plain, true, `translated, and not a plain :style() rule: ${selector}`);
      count.translated += 1;
      if (rules.some((rule) => rule.includes(ROOT_GUARD))) count.guarded += 1;
      if (rules.length === 2) count.twoRules += 1;
      if (selector.slice(at).split(';').some((declaration) => declaration.trim().length > 1 && !/!\s*important/i.test(declaration))) count.notImportant += 1;
    }
    count.procedural += procedural;
    if (procedural > 0) scopes.withProcedural += 1;
    if (procedural > 0 && left === 0) scopes.engineFree += 1;
  }
  worker.teardown();
  if (process.env.NULLIFY_STYLE_RULES_PRINT === '1') console.log(JSON.stringify({ ...count, scopes }, null, 1));

  // The vendored snapshots (scripts/filter-lists/). A list refresh moves
  // these; record the new numbers then, after a look at `count.stay`.
  assert.equal(count.procedural, 4216, 'procedural rules in the compiled lists');
  assert.equal(count.styleRules, 2291, 'of which a plain selector followed by :style()');
  assert.deepEqual(count.stay, SHIPPED_RULES_THAT_STAY, 'the :style() rules the sheet does not take');
  assert.equal(count.translated, 2291 - SHIPPED_RULES_THAT_STAY.length);
  assert.equal(count.guarded, SHIPPED_GUARDED, 'rules with a hiding declaration, kept off html, head and body');
  assert.equal(count.twoRules, SHIPPED_TWO_RULES, 'rules that both hide and restore');
  assert.equal(count.notImportant, SHIPPED_NOT_IMPORTANT, 'rules with a declaration the page\'s own CSS can override');
  assert.deepEqual(scopes, SHIPPED_SCOPES, 'scopes with procedural rules, and those left with none');
});

// Five name a pseudo-element the selector gate does not know, two have a
// declaration without its colon. The engine keeps them, and does with them
// what it did (nothing: `querySelectorAll` matches no pseudo-element, and the
// declaration without a colon is skipped).
const SHIPPED_RULES_THAT_STAY = [
  'cheatsquad.gg##*::-webkit-scrollbar:style(width:17px !important)',
  'cheatsquad.gg##*::-webkit-scrollbar-thumb:style(background:#5e5e5e !important)',
  'tv2.no##*::-webkit-scrollbar:style(height: 14px !important; width: 14px !important;)',
  'tv2.no##*::-webkit-scrollbar-button:style(border-color: #A6A6A6 !important; border-style: solid !important; height:16px !important; width: 16px !important;)',
  'tv2.no##*::-webkit-scrollbar-thumb:style(background: #A6A6A6 !important;)',
  'bus-location.1507t.xyz##div[id]:empty:style(height: 1px !important; width 1px !important; position: fixed !important; z-index: 2147483647 !important;)',
  'bus-location.1507t.xyz##div[id]:has(> script[src^="https://adm.shinobi.jp"]):style(height: 1px !important; width 1px !important; position: fixed !important; z-index: 2147483647 !important;)',
];
const SHIPPED_GUARDED = 269;
const SHIPPED_TWO_RULES = 22;
const SHIPPED_NOT_IMPORTANT = 11;
const SHIPPED_SCOPES = { withProcedural: 2767, engineFree: 1396 };

// ---------------------------------------------------------------------------
// With the WASM core: what ships. Last, because once the core is loaded every
// later worker in this file has it.
// ---------------------------------------------------------------------------

test('flag on, WASM core: the rule is in neither copy of the procedural rules, and an excepted rule is gone as before', async () => {
  const worker = await start({ seed: ON, wasm: 'real' });

  const { css, reply } = await load(worker);
  assert.ok(css.split('\n').includes('body{overflow: auto !important}'), css);
  assert.ok(css.split('\n').includes(`.overlay-open${ROOT_GUARD}{display: none !important}`), css);
  assert.equal(typeof reply.cosmeticRulesBinary, 'string', 'precondition: the binary rules travelled');
  const binary = decodeBinaryRules(decodeBinaryPayload(reply.cosmeticRulesBinary));
  assert.deepEqual(binary.domainSpecific.map((rule) => rule.selector), ['div:has-text(Sponsored)']);
  assert.deepEqual(reply.cosmeticRules.domainSpecific.map((rule) => rule.selector), ['div:has-text(Sponsored)']);
  // A document whose sheet is not confirmed gets the whole set in both copies.
  const unconfirmed = await worker.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} },
    { url: PAGE, frameId: 0, documentId: 'never-committed', tab: { id: 9, url: PAGE } });
  assert.equal(decodeBinaryRules(decodeBinaryPayload(unconfirmed.cosmeticRulesBinary)).domainSpecific.length, 3);
  assert.equal(unconfirmed.cosmeticRules.domainSpecific.length, 3);
  assert.equal(unconfirmed.cssText.includes('overflow'), false);

  // The core applies an exception to a procedural rule by leaving it out.
  // The rule was left to it, so it still does.
  const excepted = await load(worker, EXCEPTED);
  assert.doesNotMatch(excepted.css, /overflow/);
  assert.deepEqual(selectorsOf(excepted.rules), []);
  assert.ok(excepted.css.split('\n').includes('.kept{color: red}'));
  worker.teardown();
});
