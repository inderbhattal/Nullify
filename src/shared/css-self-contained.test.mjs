/**
 * Text that is written into a style sheet must end where it says it ends.
 *
 * The service worker builds its sheets out of selectors and declarations it
 * did not write. One selector with a form feed inside a quoted attribute
 * value, and every rule after it in the sheet was gone: a browser ends the
 * string at the form feed, reads the rest of the selector as code, and the
 * quote that was meant to close the string opens one that runs to the end of
 * the sheet. Nothing reported it, and the insertion was answered "done".
 *
 * `isSelfContainedStyleRule` is the property every rule now has to have before
 * it is written. These tests pin it three ways: by cases, against a CSS
 * Syntax parser written by someone else (tests/helpers/css-syntax-reference.mjs),
 * and against everything the vendored lists hold.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { isSelfContainedSelector, isSelfContainedStyleRule } from './css-self-contained.js';
import { isProceduralSelector } from './proc-ops.js';
import { parseSheet } from '../../tests/helpers/css-syntax-reference.mjs';

test('ordinary rules are self-contained', () => {
  for (const rule of [
    '.a{}',
    '.a > .b{color: red}',
    '.a, .b + .c ~ d{display: none !important; visibility: hidden !important;}',
    'a[href^="http://x.y/("]{}',
    'a[title="}"]{}',
    'a[title=\'it"s\']{}',
    'div:has(a[b=")"]){width: calc(1px + (2 * 3px))}',
    'div:not(:is(.a, .b)):nth-child(2n+1 of .c){}',
    'p{grid-template-columns: [full-start] 1fr [full-end]}',
    '.sm\\:hidden{}',
    '.w-1\\/2{}',
    '#\\31 23{}',
    'div\\ {}',                                  // an escaped space is part of the name
    'p\\\\{}',                                   // an escaped backslash
    'p{content: "a\\"b"}',
    'p{content: "a;b}c"}',
    'a::before{content: "}"}',
    'a{background: url("x)y")}',
    'a{background: url( x.png )}',
    'a{background: URL(x\\)y)}',
    'p{width: 1url(2)}',                         // a dimension and a parenthesis, not a url
    '*::selection{background-color:#338FFF!important}',
    'a /* note */ > b{color: red /* } */}',
    ':bogus{}',                                  // not valid, and not this check's business
    'body{margin:-0.5e+3px +.5em 50% -webkit-calc(1px)}',
    '.é, .日本語{}',
  ]) {
    assert.equal(isSelfContainedStyleRule(rule), true, rule);
  }
});

test('a rule that leaves something open, or closes what it did not open, is refused', () => {
  for (const [rule, what] of [
    ['p{color: red [}', 'a bracket in a value: the brace is inside it'],
    ['p{color: red (}', 'a parenthesis'],
    ['p{color: rgb(0, 0}', 'a function'],
    ['p{color: red ]}', 'a bracket that closes nothing'],
    ['p{color: red )}', 'a parenthesis that closes nothing'],
    ['p(]){}', 'the wrong closer'],
    ['a{color: red', 'a block that never closes'],
    ['a{color: "x}', 'a string that never closes'],
    ["a[title='x]{}", 'the same in a selector'],
    ['a[title="x\ny"]{}', 'a newline ends a string where it stands'],
    ['a[title="x\fy"]{}', 'so does a form feed'],
    ['a[title="x\ry"]{}', 'and a carriage return'],
    ['a{b: "x\\\ny"}', 'a string continued over a line'],
    ['a/*{}', 'a comment that never closes'],
    ['a{}/*', 'and one after the rule'],
    ['a{color: url(x}', 'a url that never closes'],
    ['a[b=url(x")"y)]{}', 'a quote inside an unquoted url'],
    ['a{c: url(x(y)}', 'a parenthesis inside one'],
    ['a{c: url(x y)}', 'white space inside one'],
    ['a{c: u\\72l(x")"y)}', '`url` spelled with an escape is `url`'],
    ['a{c: URL(x")"y)}', 'and in capitals'],
    ['div\\{}', 'a backslash that escapes the opening brace'],
    ['a{c:d\\}', 'or the closing one'],
    ['a{c:d}\\', 'or whatever comes after the text'],
    ['a\\\n{}', 'a backslash before a newline escapes nothing'],
    ['a{}b{}', 'two rules'],
    ['a{}\n', 'anything after the closing brace'],
    ['a{b{c:d}}', 'a rule inside the rule'],
    ['a{}}', 'a brace too many'],
    ['a}b{}', 'a brace in the selector'],
    ['a(b{c}){}', 'a block inside parentheses'],
    ['a;b{}', 'a semicolon in the selector'],
    ['{}', 'no selector'],
    [' \t{}', 'none but white space'],
    ['/* x */{}', 'none but a comment'],
    ['a', 'no block'],
    ['', 'nothing'],
    ['a{b:c\u0000}', 'a control character'],
    ['a\u001b{}', 'another'],
  ]) {
    assert.equal(isSelfContainedStyleRule(rule), false, `${JSON.stringify(rule)}: ${what}`);
  }
  for (const notText of [null, undefined, 42, {}, ['a{}']]) assert.equal(isSelfContainedStyleRule(notText), false);
});

test('only a style rule: an at-keyword is refused wherever it stands', () => {
  for (const rule of [
    '@font-face{font-family: "Foo"; src: local("Arial")}',
    '@property --brand{syntax: "<length>"; inherits: false; initial-value: 0px}',
    '@media print{color:red}',
    '@import "https://evil.example/x.css"{color:red}',
    '@view-transition{navigation: auto}',
    '@page{margin: 0}',
    ' @page{margin: 0}',
    'a{@media print{b:c}}',
    'a{color: red; @import "x"}',
    'a, @x{}',
    '@\\66ont-face{x:y}',                        // escaped, and still an at-keyword
    '@-x{}',
    '@--x{}',
  ]) {
    assert.equal(isSelfContainedStyleRule(rule), false, rule);
  }
  // Not at-keywords: the sign in a string, and the sign alone.
  assert.equal(isSelfContainedStyleRule('a[title="@media"]{}'), true);
  assert.equal(isSelfContainedStyleRule('a{content: "@"}'), true);
  assert.equal(isSelfContainedStyleRule('a{b: @}'), true);
  assert.equal(isSelfContainedStyleRule('a{b: @ c}'), true);
});

test('a selector is judged as it will be written: in front of a block', () => {
  for (const selector of ['.ok', 'a[href*="x"] > b', 'div\\ ', 'div\\\\', '.sm\\:hidden', 'a[title="}{"]']) {
    assert.equal(isSelfContainedSelector(selector), true, selector);
  }
  for (const selector of [
    'a[b=url(x")"y)]', 'div\\', 'p\\\\\\', '@font-face', 'a[b=url(]', 'a:not(url(x)', 'a[title="x\fy"]',
    'a[title="x', 'a /* b', 'a{', 'a}', 'a{}', '', '   ',
  ]) {
    assert.equal(isSelfContainedSelector(selector), false, JSON.stringify(selector));
  }
  assert.equal(isSelfContainedSelector(undefined), false);
});

// ---------------------------------------------------------------------------
// Against a parser: whatever this check lets through, a CSS Syntax parser
// reads as exactly one rule, between two others that it still finds whole.
// ---------------------------------------------------------------------------

/** A small deterministic generator (mulberry32), so a failure can be run again. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'a', 'b', 'p', '.c', '#d', '*', 'url(', 'URL(', 'u\\72l(', 'url( ', 'rgb(', ':not(', ':is(',
  '(', ')', '[', ']', '{', '}', '"', "'", '\\', '\\\\', '\\}', '\\ ', '\\41 ', '/*', '*/', '/', '@', '@x', '@-',
  ';', ':', '::', ',', '.', '-', '--', '1', '1e', '.5', '+', '%', '!', ' ', ' ', '\n', '\f', '\r', '\t',
  '<!--', '-->', 'é', '=', '>', 'x:y',
];

/** What the reference parser makes of `rule` written between two other rules. */
function asParsed(rule) {
  const { rules, errors } = parseSheet(`.before{x:y}\n${rule}\n.after{x:y}`);
  const whole = (r, prelude) => r && r.kind === 'qualified' && !r.eof && r.prelude === prelude && r.block === 'x:y';
  return {
    oneRuleBetweenTwo: rules.length === 3 && whole(rules[0], '.before') && whole(rules[2], '.after')
      && rules[1].kind === 'qualified' && !rules[1].eof,
    errors,
  };
}

test('differential: what passes is one rule to a CSS Syntax parser, with its neighbours intact', () => {
  const next = random(20270101);
  let passed = 0;
  let refusedThoughOneRule = 0;
  const ROUNDS = 60000;
  for (let round = 0; round < ROUNDS; round++) {
    let rule = '';
    const pieces = 1 + Math.floor(next() * 12);
    for (let k = 0; k < pieces; k++) rule += PIECES[Math.floor(next() * PIECES.length)];
    // Half of them are given a shape that has a chance: a selector and a block.
    if (next() < 0.5) rule = `a${rule}{b:${PIECES[Math.floor(next() * PIECES.length)]}}`;

    const parsed = asParsed(rule);
    if (isSelfContainedStyleRule(rule)) {
      passed += 1;
      assert.equal(parsed.oneRuleBetweenTwo, true, `passed, and a parser does not read it as one rule: ${JSON.stringify(rule)}`);
      assert.deepEqual(parsed.errors, [], `passed, and a parser reports an error in it: ${JSON.stringify(rule)}`);
    } else if (parsed.oneRuleBetweenTwo && parsed.errors.length === 0) {
      refusedThoughOneRule += 1;
    }
  }
  // The generator does reach both sides.
  assert.ok(passed > ROUNDS / 100, `${passed} of ${ROUNDS} generated texts passed`);
  assert.ok(refusedThoughOneRule < ROUNDS / 4,
    `${refusedThoughOneRule} of ${ROUNDS} were refused although a parser reads them cleanly: the check has become stricter than it says`);
});

test('differential: the cases above agree with the parser too', () => {
  for (const rule of ['.a{}', 'a[title="}"]{}', 'div\\ {}', 'p{width: 1url(2)}', 'a{background: URL(x\\)y)}']) {
    assert.equal(asParsed(rule).oneRuleBetweenTwo, true, rule);
  }
  for (const rule of ['p{color: red [}', 'a[title="x\fy"]{}', 'a[b=url(x")"y)]{}', 'div\\{}', 'a{c: u\\72l(x")"y)}', 'a{}/*']) {
    assert.equal(asParsed(rule).oneRuleBetweenTwo, false, `the parser reads ${JSON.stringify(rule)} as harmless: is the case wrong?`);
  }
});

// ---------------------------------------------------------------------------
// The vendored lists
// ---------------------------------------------------------------------------

const COMPILED = fileURLToPath(new URL('../../rules/cosmetic-rules.json', import.meta.url));
const shipped = existsSync(COMPILED) ? JSON.parse(readFileSync(COMPILED, 'utf8')) : null;
const NEEDS_RULES = shipped && Object.keys(shipped.domainSpecific).length > 100
  ? false
  : 'the compiled lists are not built (npm run build:rules)';

test('shipped lists: no selector they hold is refused', { skip: NEEDS_RULES }, () => {
  const refused = [];
  let checked = 0;
  const check = (selector, where) => {
    const plain = selector.startsWith('__exception__') ? selector.slice('__exception__'.length) : selector;
    // A procedural rule is not written into a sheet as it stands.
    if (isProceduralSelector(plain)) return;
    checked += 1;
    if (!isSelfContainedSelector(plain.trim())) refused.push(`${where}##${plain}`);
  };
  for (const selector of shipped.generic) check(selector, '');
  for (const [scope, selectors] of Object.entries(shipped.domainSpecific)) for (const selector of selectors) check(selector, scope);
  for (const [scope, selectors] of Object.entries(shipped.exceptions)) for (const selector of selectors) check(selector, scope);
  assert.ok(checked > 30000, `${checked} selectors checked`);
  assert.deepEqual(refused, []);
});
