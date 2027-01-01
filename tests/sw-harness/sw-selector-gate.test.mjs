/**
 * The selectors the worker writes into style sheets: one that does not end
 * where it says it ends costs its own rule, and no other.
 *
 * The worker's sheets are built from list selectors and the user's, up to 150
 * to a rule. The gate in front of the builders (here and in the Rust core)
 * counted brackets and quotes; it did not read a selector the way a style
 * sheet is read. So `a[title="x<form feed>y"]` passed, and in a browser the
 * string ends at the form feed: the rest of the selector is code, and its
 * closing quote opens a string that runs to the end of the sheet. Every hide
 * after it was lost, from whichever list or user filter it came.
 *
 * Both builders are now handed only selectors that are self-contained
 * (src/shared/css-self-contained.js). These tests read the sheets the worker
 * inserts with a CSS Syntax parser and look for the rules that follow.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseSheet } from '../helpers/css-syntax-reference.mjs';
import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const PAGE = 'https://example.com/';
// Each of these passed the gate, and each takes the rest of a sheet with it.
const FORM_FEED_IN_A_STRING = 'a[title="x\fy"]';
const QUOTE_IN_A_URL = 'a[b=url(x")"y)]';
const CARRIAGE_RETURN_IN_A_STRING = 'a[title="u\ry"]';
// This one the old gate refused as well: it must stay refused.
const TRAILING_BACKSLASH = 'div\\';
// A name that ends in an escaped space. As it stands it is sound; the builders
// trim what they are handed, and trimmed, its backslash escapes the comma or
// the brace written after it. It is judged as it will be written.
const ESCAPED_SPACE_AT_THE_END = 'span\\ ';

function sources() {
  const packaged = samplePackagedSources();
  const cosmetic = packaged.easylist.cosmetic;
  cosmetic.generic = ['.generic-ad', FORM_FEED_IN_A_STRING, '.generic-after', '.sm\\:hidden', 'a[title="]("]'];
  cosmetic.domainSpecific['example.com'] = ['.site-ad', QUOTE_IN_A_URL, TRAILING_BACKSLASH, ESCAPED_SPACE_AT_THE_END, '.site-after'];
  return packaged;
}
const USER_RULES = {
  generic: ['.u-generic', 'a:bogus'],
  domainSpecific: { 'example.com': [CARRIAGE_RETURN_IN_A_STRING, '.user-after'] },
  genericExceptions: [],
  domainExceptions: {},
};

async function sheetFor(options = {}) {
  const worker = await loadServiceWorker({
    awaitReady: true, packagedSources: sources(), seed: { userCosmeticRules: USER_RULES }, ...options,
  });
  worker.hooks.cancelPendingStatsPersistForTest();
  await worker.hooks.handleCommitted({ tabId: 1, frameId: 0, url: PAGE, documentId: 'document-1' });
  const inserted = worker.chrome.calls.entries.filter((call) => call.api === 'scripting.insertCSS');
  assert.equal(inserted.length, 1);
  const reply = await worker.chrome.runtime.sendMessage({ type: 'GET_INIT_DATA', payload: {} },
    { url: PAGE, frameId: 0, documentId: 'document-other', tab: { id: 1, url: PAGE } });
  const isSafe = worker.hooks.isSafeCssSelector;
  worker.teardown();
  return { css: inserted[0].css, fallbackCss: reply.cssText, isSafe };
}

/** The selectors of every rule a parser finds whole in `css`. */
function selectorsFound(css) {
  const { rules, errors } = parseSheet(css);
  const found = [];
  for (const rule of rules) {
    if (rule.kind !== 'qualified' || rule.eof) continue;
    assert.match(rule.block, /display:\s*none\s*!important/, `a rule of the sheet is not a hide: ${rule.prelude}{${rule.block}}`);
    found.push(...rule.prelude.split(/,\s*\n?/).map((selector) => selector.trim()));
  }
  return { found, errors, lost: rules.filter((rule) => rule.kind !== 'qualified' || rule.eof) };
}

const EXPECTED = [
  '.generic-ad', '.generic-after', '.sm\\:hidden', 'a[title="]("]',   // the generic list, around the bad one
  '.site-ad', '.site-after',                                          // the site's
  '.u-generic', 'a:bogus', '.user-after',                             // the user's
];

function assertOnlyTheBadOnesAreGone({ css, fallbackCss }) {
  for (const [name, sheet] of [['the inserted sheet', css], ['the sheet sent for the fallback', fallbackCss]]) {
    const { found, errors, lost } = selectorsFound(sheet);
    // Prior code: a parser loses everything from the first bad selector on.
    assert.deepEqual(lost, [], `${name}: rules a parser cannot find the end of`);
    assert.deepEqual(errors, [], `${name}: parse errors`);
    const wanted = name === 'the inserted sheet' ? EXPECTED : EXPECTED.filter((selector) => !selector.startsWith('.generic') && !selector.startsWith('.sm') && selector !== 'a[title="]("]');
    for (const selector of wanted) assert.ok(found.includes(selector), `${name}: ${selector} is not a rule of it any more`);
    for (const bad of [FORM_FEED_IN_A_STRING, QUOTE_IN_A_URL, CARRIAGE_RETURN_IN_A_STRING, TRAILING_BACKSLASH, 'span\\']) {
      assert.equal(sheet.includes(bad), false, `${name} still holds ${JSON.stringify(bad)}`);
    }
  }
}

test('a selector that would swallow the rest of a sheet is left out, and costs no other rule', async () => {
  assertOnlyTheBadOnesAreGone(await sheetFor());
});

test('the gate itself says no to each of them, and yes to what it always let through', async () => {
  const { isSafe } = await sheetFor();
  for (const bad of [FORM_FEED_IN_A_STRING, QUOTE_IN_A_URL, CARRIAGE_RETURN_IN_A_STRING, TRAILING_BACKSLASH,
    'a[title="x\ny"]', 'a:not(url(x)', '@font-face', 'p\\\\\\']) {
    assert.equal(isSafe(bad), false, JSON.stringify(bad));
  }
  for (const fine of ['.a', '.sm\\:hidden', 'a[title="]("]', 'div:has(> .x)', 'a[href^="http://x.y/("]', '.w-1\\/2', 'p\\\\', '*::selection']) {
    assert.equal(isSafe(fine), true, fine);
  }
});

// Last: once the WASM core is loaded, every later worker in this file has it.
test('with the WASM core: the same, before the core is handed anything', async () => {
  assertOnlyTheBadOnesAreGone(await sheetFor({ wasm: 'real' }));
});
