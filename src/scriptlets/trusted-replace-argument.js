import { getExtraArgs, patternToRegex } from './shared-utils.js';
import {
  hookPath, onReceiver, safeCharCodeAt, safeExec, safeIncludes, safeIndexOf, safeSlice, safeTest, textOf,
} from './call-hooks.js';

// Taken as the bundle loads: the rule may be about to hook the very thing
// this file would otherwise call.
const jsonParse = JSON.parse;
const NumberCtor = Number;

/**
 * trusted-replace-argument.js — replace one argument, or the receiver, of
 * every call to a method. uBO: `trusted-replace-argument`. Trusted: the value
 * comes from the list and goes into the page.
 *
 *   example.com##+js(trusted-replace-argument, document.getElementById, 0,
 *       json:"header", condition, /^[A-Za-z]{12}$/)
 *
 * The shipped rules sit on `Element.prototype.setAttribute`,
 * `document.getElementById`, `String.prototype.includes` / `indexOf` /
 * `split`, `RegExp.prototype.test`: calls a page makes constantly, and calls
 * a handler would itself make to decide. So the hook comes from call-hooks.js
 * and the matching is done with its closed helpers: a call the rule does not
 * concern costs one captured regular-expression test and nothing else. The
 * argument is read as text once for a call, and only when the rule needs its
 * text; that is the only page code that runs, and no hook is off meanwhile.
 *
 * @param {string} propChain  The method, as a chain from the global object.
 * @param {string} position   0-based argument index; a negative one counts
 *                            from the last argument; `this` for the receiver.
 * @param {string} value      What it becomes:
 *                            `json:<JSON>`; `repl:/regex/replacement/flags`,
 *                            applied to the argument as text; `add:<number>`;
 *                            or one of set-constant's words (`undefined`,
 *                            `null`, `true`, `false`, `''`, `[]`, `{}`,
 *                            `noopFunc`, `trueFunc`, `falseFunc`, `throwFunc`,
 *                            a small integer, `{"value": …}`).
 * @param {...string} varargs `condition, <pattern>`: replace only when the
 *                            argument, as text, matches.
 *
 * Where this is not uBO, on purpose:
 *  - A negative position counts from the end. uBO documents that and computes
 *    something else; the documented behaviour is the one implemented.
 *  - A position that is neither a number nor `this` installs nothing (uBO
 *    reads it as 0), and so does a value that cannot be read (`json:` that
 *    is not JSON, a `repl:` with no closing `/`). uBO installs the hook and
 *    replaces with `undefined`. A rule this cannot read does nothing.
 *  - With no position nothing is installed: uBO's form for that only logs.
 * A word that is none of the above becomes `undefined`, as in uBO: one
 * shipped rule is written that way.
 */
export function trustedReplaceArgument(propChain = '', position = '', value = '', ...varargs) {
  if (typeof propChain !== 'string' || propChain === '') return;
  if (position === '') return;

  const onThis = position === 'this';
  const index = onThis ? 0 : parsePosition(position);
  if (index === null) return;

  const replace = parseValue(`${value}`);
  if (replace === null) return;

  const extra = getExtraArgs(varargs);
  const condition = extra.condition !== undefined ? patternToRegex(`${extra.condition}`) : null;
  const readsText = condition !== null || replace.readsText;

  hookPath(propChain, (thisArg, callArgs) => {
    let at = -1;
    let before;
    if (onThis) {
      before = thisArg;
    } else {
      at = index >= 0 ? index : callArgs.length + index;
      if (at < 0 || at >= callArgs.length) return undefined; // nothing there to replace
      before = callArgs[at];
    }
    const text = readsText ? textOf(before) : undefined;
    if (condition !== null && safeTest(condition, text) === false) return undefined;
    const after = replace.apply(before, text);
    if (after === before) return undefined;
    if (onThis) return onReceiver(after);
    callArgs[at] = after;
    return undefined;
  });
}

function parsePosition(raw) {
  if (typeof raw !== 'string' || /^-?\d+$/.test(raw) === false) return null;
  return parseInt(raw, 10);
}

/**
 * @returns {{readsText: boolean, apply: (before: unknown, text: string|undefined) => unknown}|null}
 *   null when the value cannot be read. `text` is the argument as text when
 *   the rule read it (`readsText`, or a condition), else undefined.
 */
function parseValue(raw) {
  if (raw.startsWith('repl:/')) {
    const parsed = parseReplaceDirective(raw.slice(5));
    if (parsed === null) return null;
    const replaceIn = compileReplacer(parsed.re, parsed.flags, parsed.replacement);
    // An argument with no text (a Symbol, an object that refuses) stays as it is.
    return { readsText: true, apply: (before, text) => (text === undefined ? before : replaceIn(text)) };
  }
  if (raw.startsWith('add:')) {
    const delta = parseFloat(raw.slice(4));
    if (NumberCtor.isNaN(delta)) return null;
    return {
      readsText: false,
      apply: (before) => {
        if (typeof before === 'symbol') return before;
        try {
          return NumberCtor(before) + delta;
        } catch {
          return before; // an object whose own conversion throws
        }
      },
    };
  }
  const constant = parseConstant(raw);
  if (constant === null) return null;
  return { readsText: false, apply: () => constant.value };
}

/**
 * `/pattern/replacement/flags`. A separator with an odd number of backslashes
 * before it belongs to the part it is in, less one backslash.
 */
function parseReplaceDirective(text) {
  if (text.charAt(0) !== '/') return null;
  const parts = [];
  let current = '';
  let i = 1;
  for (; i < text.length && parts.length < 2; i++) {
    const ch = text.charAt(i);
    if (ch !== '/') {
      current += ch;
      continue;
    }
    let slashes = 0;
    while (slashes < current.length && current.charAt(current.length - 1 - slashes) === '\\') slashes += 1;
    if ((slashes & 1) === 1) {
      current = `${current.slice(0, -1)}/`;
      continue;
    }
    parts.push(current);
    current = '';
  }
  if (parts.length !== 2 || parts[0] === '') return null;
  const flags = text.slice(i);
  try {
    return { re: new RegExp(parts[0], flags), flags, replacement: parts[1] };
  } catch {
    return null;
  }
}

/**
 * `text.replace(re, replacement)`, without `String.prototype.replace`.
 *
 * The engine's own goes through `RegExp.prototype[Symbol.replace]`, which
 * looks up `exec` and `flags` on the way: all three are things a page can
 * replace, or another rule can hook, and either would then be handed the
 * rule's pattern and the page's text. This is the same algorithm over the
 * captured `exec`, on a regular expression nobody else holds.
 */
function compileReplacer(re, flags, replacement) {
  const everyMatch = safeIncludes(flags, 'g');
  const byCodePoint = safeIncludes(flags, 'u') || safeIncludes(flags, 'v');
  const literal = safeIndexOf(replacement, '$') === -1;
  return (text) => {
    let result = '';
    let consumed = 0;
    re.lastIndex = 0;
    for (;;) {
      const match = safeExec(re, text);
      if (match === null) break;
      const matched = match[0];
      const position = match.index;
      result += safeSlice(text, consumed, position);
      result += literal ? replacement : substitute(replacement, match, text, position);
      consumed = position + matched.length;
      if (everyMatch === false) break;
      if (matched === '') re.lastIndex = indexAfter(text, re.lastIndex, byCodePoint);
    }
    return consumed === 0 && result === '' ? text : result + safeSlice(text, consumed);
  };
}

/** Where to look next after an empty match: past one character, a whole code point with the `u` or `v` flag. */
function indexAfter(text, index, byCodePoint) {
  if (byCodePoint === false || index + 1 >= text.length) return index + 1;
  const lead = safeCharCodeAt(text, index);
  if (lead < 0xD800 || lead > 0xDBFF) return index + 1;
  const trail = safeCharCodeAt(text, index + 1);
  return trail >= 0xDC00 && trail <= 0xDFFF ? index + 2 : index + 1;
}

/**
 * The replacement for one match, with its `$` references filled in: `$$`,
 * `$&`, `` $` ``, `$'`, `$1` to `$99` and `$<name>`, each exactly as
 * `String.prototype.replace` reads it. Anything else after a `$` is text.
 */
function substitute(template, match, text, position) {
  const groups = match.length - 1;
  const named = match.groups;
  let out = '';
  let i = 0;
  for (;;) {
    const at = safeIndexOf(template, '$', i);
    if (at === -1) return out + safeSlice(template, i);
    out += safeSlice(template, i, at);
    const next = safeCharCodeAt(template, at + 1); // NaN at the end of the template
    if (next === 0x24) { // $$
      out += '$';
      i = at + 2;
    } else if (next === 0x26) { // $&
      out += match[0];
      i = at + 2;
    } else if (next === 0x60) { // $`
      out += safeSlice(text, 0, position);
      i = at + 2;
    } else if (next === 0x27) { // $'
      out += safeSlice(text, position + match[0].length);
      i = at + 2;
    } else if (next >= 0x30 && next <= 0x39) {
      // Two digits when that names a group there is, else one.
      const second = safeCharCodeAt(template, at + 2);
      let index = next - 0x30;
      let width = 1;
      if (second >= 0x30 && second <= 0x39 && index * 10 + (second - 0x30) <= groups) {
        index = index * 10 + (second - 0x30);
        width = 2;
      }
      if (index >= 1 && index <= groups) {
        if (match[index] !== undefined) out += match[index];
        i = at + 1 + width;
      } else {
        out += '$';
        i = at + 1;
      }
    } else if (next === 0x3C && named !== undefined && safeIndexOf(template, '>', at + 2) !== -1) { // $<name>
      const close = safeIndexOf(template, '>', at + 2);
      const capture = named[safeSlice(template, at + 2, close)];
      if (capture !== undefined) out += capture;
      i = close + 1;
    } else {
      out += '$';
      i = at + 1;
    }
  }
}

/** set-constant's trusted vocabulary. `{ value }`, or null when unreadable. */
function parseConstant(raw) {
  // The words, in alphabetical order. An array, an object or a function is
  // made here, when the rule is read, so a rule has its own: every call that
  // rule changes is handed the same one, and no two rules share it.
  switch (raw) {
    case '':
    case "''": return { value: '' };
    case '[]':
    case 'emptyArr': return { value: [] };
    case '{}':
    case 'emptyObj': return { value: {} };
    case 'false': return { value: false };
    case 'falseFunc': return { value: () => false };
    case 'noopFunc': return { value: () => {} };
    case 'null': return { value: null };
    case 'throwFunc': {
      // The one function here that needs something when it is called, which
      // is whenever the page likes. The constructor is taken now, so what is
      // thrown then is not whatever a page, or another rule, has since put
      // under the name `Error`.
      const ErrorCtor = Error;
      return { value: () => { throw new ErrorCtor(''); } };
    }
    case 'true': return { value: true };
    case 'trueFunc': return { value: () => true };
    case 'undefined': return { value: undefined };
    default:
  }

  // A whole number, with or without a minus sign, when it is a small one.
  // Past 32767 either way it is no number of set-constant's, and is read as
  // any other word that means nothing: `undefined`.
  if (safeTest(/^-?\d+$/, raw)) {
    // Digits and at most a sign: the captured `Number` reads those exactly.
    const number = NumberCtor(raw);
    return { value: number > 32767 || number < -32767 ? undefined : number };
  }

  // `json:` and then the value as JSON. A rule that says JSON and does not
  // hold any is not guessed at: it cannot be read.
  if (safeSlice(raw, 0, 5) === 'json:') {
    try {
      return { value: jsonParse(safeSlice(raw, 5)) };
    } catch {
      return null;
    }
  }

  // `{"value": …}`: JSON as well, for that one property of it.
  if (safeSlice(raw, 0, 1) === '{' && safeSlice(raw, -1) === '}') {
    try {
      return { value: jsonParse(raw).value };
    } catch {
      return null;
    }
  }

  // Any other word. It is not refused: a shipped rule is written with one
  // (see the comment at the top of this file).
  return { value: undefined };
}
