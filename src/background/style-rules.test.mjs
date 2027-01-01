/**
 * `:style()` rules as style sheet text (flag `declarativeStyleRules`).
 *
 * A cosmetic rule of the form `<css selector>:style(<declarations>)` asks for
 * nothing a style sheet cannot do, and the procedural engine did it anyway:
 * it found the elements with `querySelectorAll`, wrote each declaration onto
 * each of them as an inline style, and kept a MutationObserver going for the
 * ones that arrive later. 2,291 of the 4,216 procedural rules in the shipped
 * lists are of this form.
 *
 * These tests pin the translation, and above all what it refuses: a rule is
 * taken out of the engine's hands only when its text can be written into a
 * sheet without being able to do anything but what it says.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { isSelfContainedStyleRule } from '../shared/css-self-contained.js';
import { isProceduralSelector } from '../shared/proc-ops.js';
import { ROOT_GUARD, splitStyleRules, styleRuleCss } from './style-rules.js';

// The worker's own gate is handed in (`isSafeCssSelector`). These tests stand
// in the two things of it that matter here, unless a test is about the gate:
// it refuses an empty selector and one that holds a procedural operator.
const anySelector = (selector) => typeof selector === 'string' && selector.trim() !== ''
  && !/[{};]/.test(selector) && !isProceduralSelector(selector);
/** Every rule this file is ever handed back is also checked for the property all of them must have. */
function css(rule, isSafe = anySelector) {
  const rules = styleRuleCss(rule, isSafe);
  for (const written of rules || []) {
    assert.equal(isSelfContainedStyleRule(written), true, `written, and not self-contained: ${written}`);
  }
  return rules;
}

test('a plain selector with :style() becomes one rule, its declarations as the list wrote them', () => {
  assert.deepEqual(css('body:style(overflow: auto !important)'), ['body{overflow: auto !important}']);
  assert.deepEqual(css('[data-testid="connection-toast"]:style(margin-top: 330px !important;)'),
    ['[data-testid="connection-toast"]{margin-top: 330px !important}']);
  assert.deepEqual(css('body.ReactModal__Body--open:style(position: unset !important; overflow: auto !important;)'),
    ['body.ReactModal__Body--open{position: unset !important; overflow: auto !important}']);
  // Native functional pseudo-classes are CSS, whatever they hold.
  assert.deepEqual(css('div[aria-posinset]:has(a[aria-label="x"]):style(height: 10px !important)'),
    ['div[aria-posinset]:has(a[aria-label="x"]){height: 10px !important}']);
  // The operator's name is not case-sensitive anywhere else either.
  assert.deepEqual(css('.a:STYLE(color: red)'), ['.a{color: red}']);
  // A declaration without `!important` is written without it: the list did not ask for it.
  assert.deepEqual(css('#x:style(pointer-events:none)'), ['#x{pointer-events:none}']);
});

test('a rule that needs the engine is left to it', () => {
  for (const rule of [
    'div:has-text(Ad):style(color: red !important)',     // a procedural operator before it
    'div:style(color: red):upward(1)',                   // or after it
    'div:upward(1)',                                     // not a :style() rule at all
    '.plain',
    ':style(color: red)',                                // no subject
    '.a:style()',                                        // nothing to declare
    '.a:style(color: red',                               // never closed
    '.a:style(color)',                                   // not a declaration
    '.a:style(color: red; color: blue)',                 // which of the two was meant is the engine's to say
    '.a[title=":style(x: y)"]',                          // the text of an attribute value
    '.a[data-x=:style(color: red)',                      // or of one that was never closed
  ]) {
    assert.equal(css(rule), null, rule);
  }
  assert.equal(css(42), null);
  assert.equal(css(null), null);
});

test('declarations that could reach outside their own rule are refused', () => {
  for (const declarations of [
    'background: url(https://tracker.example/x.png)',
    'background: URL( "x" )',
    'background: image-set("https://tracker.example/x.png" 1x)',
    'background: -webkit-image-set("x.png" 1x)',
    'width: expression(alert(1))',
    'color: red } body { display: none',
    'color: red; { }',
    'content: "\\7d "',                 // an escape can spell a brace
    'color: red; @import "x"',
    'color: red /* ; display: none',    // a comment that never closes swallows the next rule
    'color: red */',
    'content: "never closed',           // so does a string that never closes
    "content: 'never closed",
    'width: calc(1px + (2px)',          // and a parenthesis
    'width: calc(1px))',
    'color: red\ndisplay: none',
    // One of a pair, which the pair's own test above cannot tell from both.
    'color: red {',
    'color: red }',
    // Nothing above looks for a bracket. What refuses these is that the rule
    // as written would not end at its own closing brace.
    'color: red [',
    'color: red ]',
    'grid-template-columns: [full-start 1fr',
  ]) {
    assert.equal(css(`.a:style(${declarations})`), null, declarations);
  }
  // Didn't over-refuse: quotes and parentheses that close are ordinary CSS.
  assert.deepEqual(css('.a:style(content: "a;b" !important; width: calc(100% - (2 * 4px)))'),
    ['.a{content: "a;b" !important; width: calc(100% - (2 * 4px))}']);
  assert.deepEqual(css(".a:style(font-family: 'x y', serif)"), [".a{font-family: 'x y', serif}"]);
  assert.deepEqual(css('.a:style(--gap: 0px !important)'), ['.a{--gap: 0px !important}']);
  assert.deepEqual(css('p:style(grid-template-columns: [full-start] 1fr [full-end])'), ['p{grid-template-columns: [full-start] 1fr [full-end]}']);
});

test('a property name is a name', () => {
  for (const name of ['x[', 'x(', 'x y', '1x', '-', '--', 'a.b', 'a/**/b', '"x"', '']) {
    assert.equal(css(`.a:style(${name}: 1)`), null, JSON.stringify(name));
  }
  for (const name of ['color', '-webkit-line-clamp', '--x', '--1', '_x', 'COLOR']) {
    assert.deepEqual(css(`.a:style(${name}: 1)`), [`.a{${name}: 1}`], name);
  }
});

test('only a style rule is ever written: a subject that starts an at-rule stays with the engine', () => {
  for (const rule of [
    '@property --brand:style(syntax: "<length>"; inherits: false; initial-value: 0px)',
    '@font-face:style(font-family: "Foo"; src: local("Arial"))',
    '@page:style(margin: 0)',
    '@view-transition:style(navigation: auto)',
    '@media print:style(color:red)',
  ]) {
    assert.equal(css(rule), null, rule);
  }
});

test('a subject that ends in an escape keeps what the escape stands before', () => {
  // `div\ ` (a backslash and a space) is a name that ends in a space. Trimmed
  // to `div\`, its backslash escaped whatever was written after it: the
  // brace, or the guard.
  assert.deepEqual(css('div\\ :style(color:red)'), ['div\\ {color:red}']);
  assert.deepEqual(css('div\\ :style(display:none)'), [`div\\ ${ROOT_GUARD}{display:none}`]);
  assert.deepEqual(css('a, div\\ :style(display:none)'), [`a${ROOT_GUARD}, div\\ ${ROOT_GUARD}{display:none}`]);
  // An escaped backslash is a whole escape: nothing is put back after it.
  assert.deepEqual(css('p\\\\:style(color:red)'), ['p\\\\{color:red}']);
  assert.deepEqual(css('p\\\\\\ :style(color:red)'), ['p\\\\\\ {color:red}']);
});
test('the subject goes through the gate the page sheet uses', () => {
  const refused = [];
  const gate = (selector) => { refused.push(selector); return false; };
  assert.equal(css('.a > .b:style(color: red)', gate), null);
  assert.deepEqual(refused, ['.a > .b'], 'asked about the subject, and only about it');
});

test('a declaration that hides is never written onto html, head or body', () => {
  // The engine refuses these at run time on the three elements (§4.23), by
  // looking at the element. A sheet cannot look, so the rule says it.
  assert.deepEqual(css('.overlay-open:style(display: none !important)'),
    [`.overlay-open${ROOT_GUARD}{display: none !important}`]);
  assert.match(ROOT_GUARD, /^:not\(/);
  for (const root of [':root', 'head', 'body', 'frameset']) assert.ok(ROOT_GUARD.includes(root), root);

  // Every declaration the engine's refusal knows, and no other.
  for (const hiding of [
    'display:none', 'visibility: hidden !important', 'visibility: collapse', 'content-visibility: hidden',
    'opacity: 0 !important', 'height: 0px !important', 'max-height: 0', 'width: 0 !important', 'max-width:0px',
    // Spelt the way some lists spell it. A browser reads this as `!important`.
    'display: none ! important', 'height:0px! Important',
  ]) {
    const rules = css(`.x:style(${hiding})`);
    assert.equal(rules.length, 1, hiding);
    assert.ok(rules[0].startsWith(`.x${ROOT_GUARD}{`), `${hiding} -> ${rules[0]}`);
  }
  for (const harmless of ['overflow: auto !important', 'height: 1px', 'opacity: 0.5', 'visibility: visible', 'display: block']) {
    assert.deepEqual(css(`body:style(${harmless})`), [`body{${harmless}}`], harmless);
  }

  // One rule can hold both kinds: what restores goes to every match, what
  // hides goes to every match but those three. As the engine does it.
  assert.deepEqual(css('.ad-slot-header__wrapper:style(display: none !important; top: 0 !important)'), [
    '.ad-slot-header__wrapper{top: 0 !important}',
    `.ad-slot-header__wrapper${ROOT_GUARD}{display: none !important}`,
  ]);
  // Named outright, the hide can match nothing. That is the refusal.
  assert.deepEqual(css('body:style(display: none !important)'), [`body${ROOT_GUARD}{display: none !important}`]);

  // No `:is()` around anything: it forgives, and a list with one selector a
  // browser cannot parse would then hide by the others. Appended, the guard
  // leaves such a rule what it was, all or nothing.
  assert.deepEqual(css('.a,:bogus:style(display:none)'), [`.a${ROOT_GUARD}, :bogus${ROOT_GUARD}{display:none}`]);
  for (const rule of css('.a, .b > .c:style(display:none; top: 0)')) assert.equal(rule.includes(':is('), false, rule);
  // Where the guard cannot be appended soundly, the engine keeps the rule: an
  // empty selector (the guard alone matches nearly everything) and one that
  // ends in a combinator (`.a >` is no selector, `.a >:not(…)` is).
  for (const rule of ['.a,:style(display:none)', ',.a:style(display:none)', '.a >:style(display:none)', '.a +:style(opacity: 0)', '.a ~ :style(height: 0)']) {
    assert.equal(css(rule), null, rule);
  }
  // The same selectors with nothing to guard are written as they are: a
  // browser drops them, whole, as it always has.
  assert.deepEqual(css('.a >:style(color: red)'), ['.a >{color: red}']);

  // Each selector of a list is guarded on its own.
  assert.deepEqual(css('.a, .b > .c:style(visibility: hidden !important)'),
    [`.a${ROOT_GUARD}, .b > .c${ROOT_GUARD}{visibility: hidden !important}`]);
  // A comma inside a functional pseudo-class or a string is not a list.
  assert.deepEqual(css('.a:is(.b, .c)[title="x,y"]:style(opacity: 0 !important)'),
    [`.a:is(.b, .c)[title="x,y"]${ROOT_GUARD}{opacity: 0 !important}`]);
});

test('a pseudo-element is hidden as written: it is never one of the three', () => {
  // `:is()` cannot hold a pseudo-element, and needs none: what the
  // declaration lands on is a generated box.
  assert.deepEqual(css('html.open-modal body::after:style(display: none !important;)'),
    ['html.open-modal body::after{display: none !important}']);
  assert.deepEqual(css('.a::before, .b:style(display: none !important)'),
    [`.a::before, .b${ROOT_GUARD}{display: none !important}`]);
  // After it, pseudo-classes and its own arguments.
  assert.deepEqual(css('a::part(x):hover:style(display:none)'), ['a::part(x):hover{display:none}']);
  // A pseudo-element counts only where one can stand. Inside `:is()` or
  // `:where()` a browser drops it and matches by what is left: the first of
  // these matches `<body>`. Such a rule stays with the engine, which refuses
  // the hide at run time.
  for (const rule of [
    'body:is(::before, body):style(display: none !important)',
    'html:where(::after, *):style(visibility: hidden !important)',
    'body:not(::before):style(display:none)',
    'body:is(:before, body):style(display:none)',
    'a::before b:style(display:none)',
    'a::before > b:style(display:none)',
    'a:after+b:style(display:none)',
  ]) {
    assert.equal(css(rule), null, rule);
  }
  // With nothing that hides there is nothing to guard, wherever it stands.
  assert.deepEqual(css('body:is(::before, body):style(overflow: auto)'), ['body:is(::before, body){overflow: auto}']);
  // The one-colon spellings CSS 2 left behind.
  assert.deepEqual(css('.a:after:style(display:none)'), ['.a:after{display:none}']);
  // Not a pseudo-element: an escaped colon in a class name, a value in brackets.
  assert.deepEqual(css('.sm\\:\\:hidden:style(display:none)'), [`.sm\\:\\:hidden${ROOT_GUARD}{display:none}`]);
  assert.deepEqual(css('[data-x="::before"]:style(display:none)'), [`[data-x="::before"]${ROOT_GUARD}{display:none}`]);
  assert.deepEqual(css('.before\\:after:style(display:none)'), [`.before\\:after${ROOT_GUARD}{display:none}`]);
});

test('splitting a page\'s rules: what becomes CSS leaves the list, everything else stays in place and in order', () => {
  const rules = [
    '.site-ad',
    'body:style(overflow: auto !important)',
    'div:has-text(Sponsored)',
    '.x:style(display: none !important)',
    'body:style(overflow: auto !important)',             // the same rule from a parent domain
    '.y:style(background: url(x))',
  ];
  const { rest, css: text } = splitStyleRules(rules, [], anySelector);
  assert.deepEqual(rest, ['.site-ad', 'div:has-text(Sponsored)', '.y:style(background: url(x))']);
  assert.equal(text, `body{overflow: auto !important}\n.x${ROOT_GUARD}{display: none !important}`);

  // Nothing to take: the very same array contents, and no text.
  assert.deepEqual(splitStyleRules(['.a', 'div:upward(1)'], [], anySelector), { rest: ['.a', 'div:upward(1)'], css: '' });
  assert.deepEqual(splitStyleRules([], [], anySelector), { rest: [], css: '' });
});

test('an excepted rule is not written into the sheet; the bundle builder deals with it as it always has', () => {
  const rules = ['body:style(overflow: auto !important)', '.x:style(color: red)'];
  const { rest, css: text } = splitStyleRules(rules, [' body:style(overflow: auto !important) ', '.unrelated'], anySelector);
  assert.deepEqual(rest, ['body:style(overflow: auto !important)']);
  assert.equal(text, '.x{color: red}');
});
