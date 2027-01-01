/**
 * style-declarations.js: which declarations of a `:style(…)` cosmetic rule
 * would blank a page.
 *
 * Two places apply such a rule and both must refuse the same thing: the
 * content engine (`src/content/cosmetic-engine.js`), which writes the
 * declarations onto elements and can look at each element first, and the
 * service worker (`src/background/style-rules.js`), which writes them into a
 * style sheet and has to say in the selector what they may not land on. One
 * predicate, so the two cannot drift. Plain ESM, no DOM.
 */

/**
 * Declarations that would hide or collapse the page when written onto
 * `<html>`/`<head>`/`<body>`. Everything else — including the ~100 upstream
 * anti-adblock rules that *restore* a page (`body:style(overflow:auto)`,
 * `html:style(visibility:visible)`) and `:root:style(--custom-prop: …)` —
 * stays allowed (§4.23).
 *
 * `!important` is taken off however it is spelt. CSS allows white space
 * between the `!` and the word, and some list rules write `0px! important`:
 * in a style sheet that is an important declaration like any other.
 */
export function isPageBlankingDeclaration(prop, value) {
  const p = prop.toLowerCase();
  const v = value.toLowerCase().replace(/!\s*important/g, '').trim();
  if (p === 'display') return v === 'none';
  if (p === 'visibility') return v === 'hidden' || v === 'collapse';
  if (p === 'content-visibility') return v === 'hidden';
  if (p === 'opacity') return parseFloat(v) === 0;
  if (p === 'height' || p === 'max-height' || p === 'width' || p === 'max-width') {
    return parseFloat(v) === 0;
  }
  return false;
}
