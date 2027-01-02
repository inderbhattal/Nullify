/**
 * style-rules.js: `selector:style(declarations)` as style sheet text (flag
 * `declarativeStyleRules`).
 *
 * A cosmetic rule whose selector is plain CSS and whose only operator is a
 * trailing `:style(…)` asks for a CSS rule. The procedural engine gave it
 * one the long way round: `querySelectorAll`, an inline `setProperty` per
 * declaration per element (readable by the page as the element's `style`
 * attribute, and removable), and a MutationObserver for elements that arrive
 * later. In the shipped lists that is more than half of all procedural rules,
 * and on about half of the sites that have procedural rules it is all of
 * them: the engine exists there to do what a sheet does.
 *
 * The service worker already inserts one user-origin sheet per document
 * (`performEarlyInjection`). This module turns such rules into text for that
 * sheet, and takes them out of what goes to the engine.
 *
 * A rule is taken only when what would be written for it is self-contained:
 * a style rule that a CSS parser reads from its first character to its own
 * closing brace, with nothing left open (src/shared/css-self-contained.js).
 * That is checked on the text that is written, after it has been put
 * together, and not argued from how it was put together. Everything else is
 * left exactly where it was: the caller hands the untouched rule to the
 * page-bundle builder, and the engine applies it as before. Refusing too much
 * costs nothing but the old behavior.
 *
 * Pure functions: no Chrome, no DOM, no state.
 */

import { isSelfContainedStyleRule } from '../shared/css-self-contained.js';
import { isPageBlankingDeclaration } from '../shared/style-declarations.js';

const STYLE_OP = ':style(';

/**
 * Appended to a selector whose declarations hide: it may match anything but
 * the document's root, its head and its body (a frameset is a body).
 *
 * The engine refuses a hiding declaration on those three by looking at the
 * element it is about to write to (§4.23). A class that a list expects on an
 * overlay can sit on `<body>` as well, and a user-origin `!important` rule is
 * one the page cannot undo: the refusal matters more here than it did there.
 */
export const ROOT_GUARD = ':not(:root,head,body,frameset)';

// What may not appear in declarations that are written between two braces.
//   { } \ @   could close the rule, spell a brace, or start an at-rule;
//   a comment that never closes swallows every rule after it in the sheet;
//   `url(` and `image-set(` make the page fetch what a list names;
//   control characters: the sheet is one rule to a line.
// A first screen, cheap and easy to read. What decides is the check of the
// finished rule in `styleRuleCss`: a bracket that is never closed, say, is
// none of these characters. A rule refused here or there keeps running in
// the engine, which writes its declarations onto elements one by one and has
// no sheet to break.
const UNSAFE_DECLARATIONS = /[{}\\@\u0000-\u001f\u007f]|\/\*|\*\/|url\(|image-set\(|expression\(/i;
const PROPERTY_NAME = /^(?:--[\w-]+|-?[A-Za-z_][\w-]*)$/;
// Pseudo-elements that CSS 2 wrote with one colon, and browsers still read.
const ONE_COLON_PSEUDO_ELEMENT = /^:(?:before|after|first-line|first-letter)(?![\w-])/i;

/** Where the `:style(` of a rule starts: outside strings, brackets and parentheses. -1 when there is none. */
function findStyleCall(selector) {
  let quote = null;
  let bracket = 0;
  let paren = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '\\') { i++; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === '\'') { quote = ch; continue; }
    if (ch === '[') { bracket++; continue; }
    if (ch === ']') { bracket--; continue; }
    if (bracket > 0) continue;
    if (ch === '(') { paren++; continue; }
    if (ch === ')') { paren--; continue; }
    if (ch === ':' && paren === 0 && selector.slice(i, i + STYLE_OP.length).toLowerCase() === STYLE_OP) return i;
  }
  return -1;
}

/**
 * The declarations of one `:style()` argument, each as the list wrote it.
 * Null when the text is not a list of `property: value` pairs that closes
 * everything it opens: such text could run on into the rule after it.
 *
 * @returns {{text: string, hides: boolean}[]|null}
 */
function parseDeclarations(text) {
  if (UNSAFE_DECLARATIONS.test(text)) return null;

  const pieces = [];
  let quote = null;
  let paren = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === '\'') { quote = ch; continue; }
    if (ch === '(') paren++;
    else if (ch === ')') { if (--paren < 0) return null; }
    else if (ch === ';' && paren === 0) { pieces.push(text.slice(start, i)); start = i + 1; }
  }
  if (quote !== null || paren !== 0) return null;
  pieces.push(text.slice(start));

  const declarations = [];
  const properties = new Set();
  for (const piece of pieces) {
    const declaration = piece.trim();
    if (declaration === '') continue;
    const colon = declaration.indexOf(':');
    if (colon === -1) return null;
    const property = declaration.slice(0, colon).trim();
    const value = declaration.slice(colon + 1).trim();
    if (!PROPERTY_NAME.test(property) || value === '') return null;
    // Twice the same property: the engine writes both, in order, and which
    // one stands depends on that order. Two rules in a sheet would not keep
    // it (see the split in `styleRuleCss`), so the engine keeps the rule.
    const name = property.startsWith('--') ? property : property.toLowerCase();
    if (properties.has(name)) return null;
    properties.add(name);
    declarations.push({ text: declaration, hides: isPageBlankingDeclaration(property, value) });
  }
  return declarations.length > 0 ? declarations : null;
}

/**
 * White space off both ends of a piece of selector, but not the space an
 * escape at its end stands before: `div\ ` is a name that ends in a space,
 * and cut to `div\` its backslash would escape whatever is written next.
 */
function trimSelector(text) {
  const trimmed = text.trim();
  let backslashes = 0;
  while (backslashes < trimmed.length && trimmed[trimmed.length - 1 - backslashes] === '\\') backslashes += 1;
  return backslashes % 2 === 1 ? `${trimmed} ` : trimmed;
}

/** A selector list, cut at the commas that separate its selectors. */
function splitSelectorList(selector) {
  const selectors = [];
  let quote = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '\\') { i++; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === '\'') { quote = ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) { selectors.push(selector.slice(start, i)); start = i + 1; }
  }
  selectors.push(selector.slice(start));
  return selectors.map(trimSelector);
}

/**
 * Where one selector (no top-level comma) has its pseudo-element:
 *   'none'       it has none, and ends on an element;
 *   'last'       it ends on one (`.a::before`, `body:after`, `::part(x):hover`):
 *                what a declaration lands on is a generated box;
 *   'elsewhere'  a `::` or a one-colon pseudo-element stands where none can:
 *                inside parentheses, or before a combinator. A browser drops
 *                it there (`body:is(::before, body)` matches `<body>`), or
 *                drops the selector. Not for this file to second-guess.
 */
function pseudoElementPlace(selector) {
  let quote = null;
  let bracket = 0;
  let paren = 0;
  let place = 'none';
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '\\') { i++; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === '\'') { quote = ch; continue; }
    if (ch === '[') { bracket++; continue; }
    if (ch === ']') { bracket--; continue; }
    if (bracket > 0) continue;
    if (ch === '(') { paren++; continue; }
    if (ch === ')') { paren--; continue; }
    if (ch === ':' && (selector[i + 1] === ':' || ONE_COLON_PSEUDO_ELEMENT.test(selector.slice(i)))) {
      if (paren > 0) return 'elsewhere';
      place = 'last';
      if (selector[i + 1] === ':') i++;
      continue;
    }
    // After a pseudo-element, at the top level, nothing but pseudo-classes
    // and its own arguments may follow: a combinator means it was not last.
    if (place === 'last' && paren === 0 && (ch === ' ' || ch === '\t' || ch === '>' || ch === '+' || ch === '~')) {
      return 'elsewhere';
    }
  }
  return place;
}

/**
 * The selector for declarations that hide: each selector of the list with the
 * guard appended where its subject ends, which is its end. Null when that
 * cannot be done soundly, and the rule then stays with the engine.
 *
 * No `:is()` around anything. `:is()` forgives: a list with one selector a
 * browser cannot parse would then hide by the others, where the same list
 * without a guard, and the engine before it, applies whole or not at all.
 * Appended, the guard leaves that as it is: one bad selector and the browser
 * drops the rule.
 *
 * Appending is sound for a selector that ends on an element. It would not be
 * for an empty one (the guard alone matches nearly everything) or for one
 * that ends in a combinator (`.a >` is no selector; `.a >:not(…)` is one), so
 * those are refused. One that ends on a pseudo-element is written as it is:
 * a generated box is none of the three elements.
 */
function guardedAgainstRoots(subject) {
  const guarded = [];
  for (const one of splitSelectorList(subject)) {
    if (one === '' || /[>+~]$/.test(one)) return null;
    const place = pseudoElementPlace(one);
    if (place === 'elsewhere') return null;
    guarded.push(place === 'last' ? one : `${one}${ROOT_GUARD}`);
  }
  return guarded.join(', ');
}

/**
 * The CSS rules for one `selector:style(declarations)` cosmetic rule, or null
 * when the rule is not of that form or is not safe to write into a sheet, and
 * so stays with the engine.
 *
 * Declarations are written as the list wrote them. One without `!important`
 * is then an ordinary user-origin declaration, which the page's own CSS
 * overrides; the engine's inline style did not yield to it. That is what the
 * rule says, and what uBlock Origin does with it.
 *
 * @param {*} selector the whole rule, as stored
 * @param {(selector: string) => boolean} isSafeCssSelector the gate every
 *   selector passes before it is written into the page's sheet
 * @returns {string[]|null} one rule, or two when some declarations hide and
 *   some do not
 */
export function styleRuleCss(selector, isSafeCssSelector) {
  if (typeof selector !== 'string') return null;
  const rule = selector.trim();
  const at = findStyleCall(rule);
  if (at === -1 || !rule.endsWith(')')) return null;

  const subject = trimSelector(rule.slice(0, at));
  // The gate refuses an empty selector and one that holds a procedural
  // operator, so what is left after `:style(` is all the rule needs.
  if (!isSafeCssSelector(subject)) return null;
  // A `)` that closes something other than this `:style(` (an operator after
  // it) leaves the text between unbalanced, and that is refused here.
  const declarations = parseDeclarations(rule.slice(at + STYLE_OP.length, -1));
  if (declarations === null) return null;

  const restores = declarations.filter((declaration) => !declaration.hides);
  const hides = declarations.filter((declaration) => declaration.hides);
  const text = (list) => list.map((declaration) => declaration.text).join('; ');
  const rules = [];
  if (restores.length > 0) rules.push(`${subject}{${text(restores)}}`);
  if (hides.length > 0) {
    const guarded = guardedAgainstRoots(subject);
    if (guarded === null) return null;
    rules.push(`${guarded}{${text(hides)}}`);
  }
  // The property everything above is there to produce, asked of the text
  // that would be written: each rule is one style rule, and ends at its own
  // closing brace. A subject that starts with `@` would be an at-rule
  // (`@font-face{…}`); a `[` in a value would hold the closing brace inside
  // it; neither is any character the screens above look for.
  for (const written of rules) {
    if (!isSelfContainedStyleRule(written)) return null;
  }
  return rules;
}

/**
 * Split a page's selectors into those that stay what they were and the text
 * of those that became CSS.
 *
 * An excepted rule (`site#@#body:style(…)`, matched as the bundle builder
 * matches it: the exact string) is not translated. It stays in `rest`, and
 * the builder drops it or keeps it exactly as it did before this existed.
 *
 * @param {string[]} selectors
 * @param {string[]} exceptions
 * @param {(selector: string) => boolean} isSafeCssSelector
 * @returns {{rest: string[], css: string}} `css` is one rule to a line. Each
 *   is self-contained (see `styleRuleCss`), so one that a browser cannot
 *   parse is dropped by the browser, alone.
 */
export function splitStyleRules(selectors, exceptions, isSafeCssSelector) {
  const excepted = new Set();
  for (const exception of exceptions || []) {
    if (typeof exception === 'string') excepted.add(exception.trim());
  }

  const rest = [];
  const css = new Set();
  for (const selector of selectors || []) {
    const rules = typeof selector === 'string' && !excepted.has(selector.trim())
      ? styleRuleCss(selector, isSafeCssSelector)
      : null;
    if (rules === null) {
      rest.push(selector);
      continue;
    }
    for (const rule of rules) css.add(rule);
  }
  return { rest, css: [...css].join('\n') };
}
