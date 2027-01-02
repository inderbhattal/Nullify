/**
 * css-self-contained.js: is this text one CSS style rule, ending where it
 * says it ends?
 *
 * The service worker writes style sheets out of text it did not write: the
 * selectors of filter lists and of the user's own filters, and the
 * declarations of `:style()` rules. A sheet is one string, and a browser reads
 * it from the top. A rule that leaves something open takes every rule after
 * it along: a string that never closes, a `[` in a value, a `url(` that is
 * not finished, a backslash that escapes the brace written after it. The
 * page then loses every hide that follows, in silence, and an insertion that
 * Chrome reports as done says nothing about it.
 *
 * So text goes into a sheet only when it is self-contained, which is what
 * `isSelfContainedStyleRule` decides, by the tokenisation rules of CSS Syntax
 * Level 3 (§4): a parser that starts at the first character of the text reads
 * one qualified rule, and is back at the top level, with nothing open, at the
 * rule's own closing brace, which is the last character of the text.
 *
 * It is stricter than a browser wherever a browser would recover: a newline
 * in a string, a bad url, a closing bracket that closes nothing, a second
 * block, an at-keyword anywhere, all refuse. Nothing the lists ship needs any
 * of them, and text that needs a parser's error recovery to be harmless is not
 * text to put in front of one.
 *
 * It decides structure, not validity: `:bogus{}` is self-contained. A rule a
 * browser cannot parse is dropped by the browser, alone.
 *
 * Plain ESM, no DOM, no state. One pass over the text.
 */

const isNewline = (c) => c === 10 || c === 12 || c === 13;
const isWhitespace = (c) => c === 32 || c === 9 || isNewline(c);
const isDigit = (c) => c >= 48 && c <= 57;
const isHex = (c) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
// Everything from U+0080 up may stand in a name; surrogate halves are above it.
const isNameStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80;
const isName = (c) => isNameStart(c) || isDigit(c) || c === 45;
const isNonPrintable = (c) => (c >= 0 && c <= 8) || c === 11 || (c >= 14 && c <= 31) || c === 127;

const QUOTE = 34;
const APOSTROPHE = 39;
const OPEN_PAREN = 40;
const CLOSE_PAREN = 41;
const OPEN_BRACKET = 91;
const BACKSLASH = 92;
const CLOSE_BRACKET = 93;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;

/**
 * A backslash at `i` that escapes the character after it. At the very end of
 * the text it escapes whatever a sheet puts next, and before a newline it is
 * not an escape at all: neither is one here.
 */
function isEscape(text, i) {
  return text.charCodeAt(i) === BACKSLASH && i + 1 < text.length && !isNewline(text.charCodeAt(i + 1));
}

/** The escape at `i` (see `isEscape`): where it ends, and the code point it stands for. */
function readEscape(text, i) {
  let j = i + 1;
  if (!isHex(text.charCodeAt(j))) {
    const value = text.codePointAt(j);
    return { end: j + (value > 0xffff ? 2 : 1), value };
  }
  let value = 0;
  for (let digits = 0; digits < 6 && isHex(text.charCodeAt(j)); digits++, j++) {
    value = value * 16 + parseInt(text[j], 16);
  }
  // One white space after the digits belongs to the escape (CR LF is one).
  if (text.charCodeAt(j) === 13 && text.charCodeAt(j + 1) === 10) j += 2;
  else if (isWhitespace(text.charCodeAt(j))) j += 1;
  return { end: j, value };
}

/** Would the text at `i` start a name (an identifier, a function, `url(`)? */
function startsName(text, i) {
  const c = text.charCodeAt(i);
  if (c === 45) {
    const next = text.charCodeAt(i + 1);
    return isNameStart(next) || next === 45 || isEscape(text, i + 1);
  }
  return isNameStart(c) || isEscape(text, i);
}

/**
 * A name from `i`: where it ends, and whether it spells `url` (in any case,
 * and however it is escaped: `u\72l` is `url` to a browser).
 */
function readName(text, i) {
  let j = i;
  let letters = 0;
  let spelled = '';
  for (;;) {
    const c = text.charCodeAt(j);
    let value;
    if (isName(c)) {
      value = c;
      j += 1;
    } else if (isEscape(text, j)) {
      const escape = readEscape(text, j);
      value = escape.value;
      j = escape.end;
    } else {
      break;
    }
    letters += 1;
    if (letters <= 3 && value < 128) spelled += String.fromCharCode(value).toLowerCase();
  }
  return { end: j, isUrl: letters === 3 && spelled === 'url' };
}

/** Does a number start at `i`? */
function startsNumber(text, i) {
  const c = text.charCodeAt(i);
  if (isDigit(c)) return true;
  const next = text.charCodeAt(i + 1);
  if (c === 46) return isDigit(next);
  if (c === 43 || c === 45) return isDigit(next) || (next === 46 && isDigit(text.charCodeAt(i + 2)));
  return false;
}

/** A number from `i`, with its unit or percent sign: where it ends. */
function readNumeric(text, i) {
  let j = i;
  const sign = text.charCodeAt(j);
  if (sign === 43 || sign === 45) j += 1;
  while (isDigit(text.charCodeAt(j))) j += 1;
  if (text.charCodeAt(j) === 46 && isDigit(text.charCodeAt(j + 1))) {
    j += 2;
    while (isDigit(text.charCodeAt(j))) j += 1;
  }
  const e = text.charCodeAt(j);
  if (e === 69 || e === 101) {
    const after = text.charCodeAt(j + 1);
    const digitAt = after === 43 || after === 45 ? j + 2 : j + 1;
    if (isDigit(text.charCodeAt(digitAt))) {
      j = digitAt + 1;
      while (isDigit(text.charCodeAt(j))) j += 1;
    }
  }
  // A unit is a name, and is not looked at as a function: `1url(` is a
  // dimension followed by a parenthesis.
  if (startsName(text, j)) return readName(text, j).end;
  if (text.charCodeAt(j) === 37) return j + 1;
  return j;
}

/** The string that opens at `i`: the index after its closing quote, or -1. */
function readString(text, i) {
  const quote = text.charCodeAt(i);
  let j = i + 1;
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (c === quote) return j + 1;
    // A newline ends a string where it stands (form feed and carriage return
    // are newlines to a style sheet), and what follows is read as code.
    if (isNewline(c)) return -1;
    if (c === BACKSLASH) {
      // Before a newline a backslash continues the string on the next line,
      // which a browser accepts. Refused all the same, with the backslash
      // that would escape the end of the text.
      if (!isEscape(text, j)) return -1;
      j = readEscape(text, j).end;
    } else {
      j += 1;
    }
  }
  return -1;
}

/** An unquoted `url(` argument from `i`: the index after its `)`, or -1. */
function readUrl(text, i) {
  let j = i;
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (c === CLOSE_PAREN) return j + 1;
    if (isWhitespace(c)) {
      while (isWhitespace(text.charCodeAt(j))) j += 1;
      return text.charCodeAt(j) === CLOSE_PAREN ? j + 1 : -1;
    }
    // A quote, a parenthesis or a control character makes it a bad url, whose
    // end a browser finds by rules of its own. Not read further.
    if (c === QUOTE || c === APOSTROPHE || c === OPEN_PAREN || isNonPrintable(c)) return -1;
    if (c === BACKSLASH) {
      if (!isEscape(text, j)) return -1;
      j = readEscape(text, j).end;
    } else {
      j += 1;
    }
  }
  return -1;
}

/**
 * True when `text` is one style rule, `prelude{block}`, that a CSS parser
 * reads from its first character to its last and leaves nothing open.
 *
 * @param {*} text
 * @returns {boolean}
 */
export function isSelfContainedStyleRule(text) {
  if (typeof text !== 'string') return false;
  const length = text.length;
  // What is open, innermost last: the character that closes each.
  const open = [];
  let inBlock = false;
  let preludeHasContent = false;
  let i = 0;

  while (i < length) {
    const c = text.charCodeAt(i);

    if (isWhitespace(c)) { i += 1; continue; }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }

    if (c === CLOSE_PAREN || c === CLOSE_BRACKET || c === CLOSE_BRACE) {
      // It closes what was opened last, or it is refused: a browser passes
      // over a closer that closes nothing, and text that counts on that is
      // not written.
      if (open.length === 0 || open[open.length - 1] !== c) return false;
      open.pop();
      i += 1;
      // The rule's own closing brace: it is the last character, or the text
      // holds more than one rule.
      if (inBlock && open.length === 0) return i === length;
      continue;
    }

    if (c === OPEN_BRACE) {
      // The one block of the rule. A brace inside parentheses or brackets, a
      // second block, a nested rule: none is a style rule's own.
      if (inBlock || open.length !== 0 || !preludeHasContent) return false;
      inBlock = true;
      open.push(CLOSE_BRACE);
      i += 1;
      continue;
    }

    if (!inBlock) preludeHasContent = true;

    if (c === QUOTE || c === APOSTROPHE) {
      i = readString(text, i);
      if (i === -1) return false;
    } else if (c === OPEN_PAREN) {
      open.push(CLOSE_PAREN);
      i += 1;
    } else if (c === OPEN_BRACKET) {
      open.push(CLOSE_BRACKET);
      i += 1;
    } else if (c === 64 && startsName(text, i + 1)) {
      // An at-keyword: as the first thing it makes the text an at-rule
      // (`@font-face{…}`, `@import …`), and inside a block a nested one.
      return false;
    } else if (c === 35 && (isName(text.charCodeAt(i + 1)) || isEscape(text, i + 1))) {
      i = readName(text, i + 1).end;
    } else if (startsNumber(text, i)) {
      i = readNumeric(text, i);
    } else if (startsName(text, i)) {
      const name = readName(text, i);
      i = name.end;
      if (text.charCodeAt(i) === OPEN_PAREN) {
        i += 1;
        let argument = i;
        while (isWhitespace(text.charCodeAt(argument))) argument += 1;
        const first = text.charCodeAt(argument);
        if (name.isUrl && first !== QUOTE && first !== APOSTROPHE) {
          // `url(` without a quote: everything to the next `)` is one token,
          // brackets and braces included.
          i = readUrl(text, argument);
          if (i === -1) return false;
        } else {
          open.push(CLOSE_PAREN);
        }
      }
    } else if (c === BACKSLASH) {
      // Not the start of a name, so not an escape: it stands before a newline
      // or at the end of the text.
      return false;
    } else if (c === 59 && !inBlock && open.length === 0) {
      // A semicolon in a selector. Harmless to a browser at the top of a
      // sheet, and never meant.
      return false;
    } else if (isNonPrintable(c)) {
      return false;
    } else {
      i += 1;
    }
  }
  // The text ended and the rule had not.
  return false;
}

/**
 * True when `selector` can be written in front of a declaration block, alone
 * or in a comma-separated list with others that pass: nothing in it stays
 * open, nothing in it closes what it did not open, and it is not an at-rule.
 *
 * @param {*} selector
 * @returns {boolean}
 */
export function isSelfContainedSelector(selector) {
  return typeof selector === 'string' && isSelfContainedStyleRule(`${selector}{}`);
}
