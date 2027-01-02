/**
 * jsonpath.js
 *
 * A path language over JSON-like documents, for the scriptlets that edit what
 * a page parses, sends or receives. An expression from a filter list selects
 * places in a document and says what to do there: remove them, assign to
 * them, merge into them, rewrite a string, or call a method. The path
 * language is uBlock Origin's, so that a rule written for uBlock Origin means
 * here what it means there; the surface is this project's own.
 *
 * The contract of this module is tests/jsonpath-corpus/SPEC.md, with the
 * recorded cases beside it. The module is held to both.
 *
 *   compile(expr, options?)   one expression, ready to use on any number of
 *                             documents. Always a frozen object:
 *                             { ok, error, expr, action, hasAction,
 *                               matches(doc), evaluate(doc), apply(doc) }
 *   isProtoPollutionKey(key)  the three member names no expression may use
 *   JSONPATH_LIMITS           the default limits
 *
 * What it promises:
 *
 *   - Nothing here throws. A malformed expression is refused with an error
 *     code. A document that throws when it is read or written, or that takes
 *     more work than the limits allow, fails that one call with a code, and
 *     the compiled expression is as good for the next call as it was.
 *   - It touches what it is handed and nothing else, and reads the clock in
 *     one place (`${now}`).
 *   - `__proto__`, `constructor` and `prototype` are refused as names, are
 *     never members of a document, and are taken out of every operand: no
 *     expression can write to, merge into or call through a prototype.
 *   - Its cost is bounded. Looking at the members of a container is charged,
 *     a unit a member, every time it is done, and no run looks at more
 *     members than `maxNodes` (section "The selectors"). Two things the
 *     units do not cover have bounds of their own: arrays that claim a
 *     length they do not have (`admit`), and arrays written out as text
 *     (`textOf`). What the language does with one value when it is asked
 *     once (listing an object's names, comparing a text) is not counted.
 *   - It runs inside pages, and a page can replace any built-in once this has
 *     loaded. Everything called here is taken from the language while the
 *     module is evaluated (the first section). After that no method is
 *     looked up on a shared prototype, and no global is named but
 *     `undefined` and `Infinity`, which nothing can replace.
 *   - Nothing a page puts on `Object.prototype` or `Array.prototype` is run
 *     on what the module keeps for itself, or changes a result: not under a
 *     name, and not under an array index. A record of the module's has every
 *     field it is ever asked for. No list of the module's is an array that
 *     grows by assignment, which would ask the prototypes for a setter
 *     under the new index: its lists are chains of records, typed arrays,
 *     and arrays that have all their places from the start. And nothing is
 *     read past its end, neither a list nor the text of an expression.
 *     (There is one exception, and the document makes it, not the module:
 *     the third of the places named next.)
 *
 * Where the language itself runs something of the page's, the place says so.
 * There are three: a getter or a proxy in the document; the method a
 * `=call(…)` names; and a member of the document that the module goes to
 * read or write and that is not there. A member is not there in two ways. It
 * can be a hole in an array: an index below an array's length is an element
 * whether or not anything was ever put there. Or the document took it away,
 * or only claimed to have it, after it was listed: an accessor of the
 * document deleted a member that had been listed, or shortened an array
 * whose length had been taken, or a proxy lists a name it does not have.
 * What is not there is read, and assigned to, as the language does it, which
 * is through the prototypes of the container: a page that has put an
 * accessor under that name or index there is run by it, and decides what is
 * read or whether anything is written. It is handed the document's own
 * container, and the value where one was to be written, and nothing the
 * module keeps for itself. A document that JSON text can describe, which is
 * what `JSON.parse` and a structured clone of its result give, has none of
 * this and never gets there.
 *
 * The parts, in order: the built-ins; the reader, which turns an expression
 * into selectors; the selectors, run over one document; the comparisons; the
 * actions; `compile`.
 */

// ---------------------------------------------------------------------------
// Built-ins, taken once
// ---------------------------------------------------------------------------

// A method is bound to `call` here, once, and is from then on a plain function
// of its receiver: calling it looks nothing up, so a page that replaces
// `String.prototype.slice` or `Function.prototype.call` later is neither
// obeyed nor told.
const uncurry = Function.prototype.bind.bind(Function.prototype.call);

const reflectApply = Reflect.apply;
const isArray = Array.isArray;
const namesOf = Object.keys;
const hasOwn = Object.hasOwn;
const isEnumerable = uncurry(Object.prototype.propertyIsEnumerable);
const create = Object.create;
const defineProperty = Object.defineProperty;
const freeze = Object.freeze;
const parseJson = JSON.parse;
const clock = Date.now;
const NativeRegExp = RegExp;
const NativeMap = Map;
const NativeSet = Set;
const NativeInt32Array = Int32Array;
const NativeFloat64Array = Float64Array;
const nativeExec = RegExp.prototype.exec;
const regexpExec = uncurry(nativeExec);
const regexpReplace = uncurry(RegExp.prototype[Symbol.replace]);
const mapGet = uncurry(Map.prototype.get);
const mapSet = uncurry(Map.prototype.set);
const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const setDelete = uncurry(Set.prototype.delete);
const sortNumbers = uncurry(Object.getPrototypeOf(Float64Array.prototype).sort);
const sourceOf = uncurry(Function.prototype.toString);
const slice = uncurry(String.prototype.slice);
const repeat = uncurry(String.prototype.repeat);
const indexOf = uncurry(String.prototype.indexOf);
const startsWith = uncurry(String.prototype.startsWith);
const endsWith = uncurry(String.prototype.endsWith);
const includes = uncurry(String.prototype.includes);

// ---------------------------------------------------------------------------
// The limits, the three keys, and what every part uses
// ---------------------------------------------------------------------------

export const JSONPATH_LIMITS = freeze({
  maxExprLength: 4096,
  maxSteps: 128,
  maxFilterDepth: 16,
  maxRegexLength: 256,
  maxDepth: 256,
  maxNodes: 250000,
  maxResults: 10000,
});

/** Is this one of the three member names that lead to a prototype? */
export function isProtoPollutionKey(key) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

// Thrown, and caught before anything leaves the module: the first when an
// expression is refused (`refuse` says why), the second when a document takes
// the evaluation past a limit. Nothing a caller or a document throws can be
// either of them.
const REFUSED = freeze(create(null));
const OVER_BUDGET = freeze(create(null));
let refusal = '';

function refuse(code) {
  refusal = code;
  throw REFUSED;
}

const isContainer = (value) => value !== null && typeof value === 'object';

/**
 * A setting of the caller's, if the caller made it. What an options object
 * merely inherits is not a setting: a page can put `v2` on `Object.prototype`.
 */
const setting = (options, name) => (isContainer(options) && hasOwn(options, name) ? options[name] : undefined);

/**
 * Create a member, or overwrite one, as plain data. By definition and not by
 * assignment: assigning a name or an index an object does not have runs
 * whatever setter its prototypes have for it, and a description that is not
 * bare would take `get` and `set` from `Object.prototype`.
 */
function put(object, name, value) {
  const member = create(null);
  member.value = value;
  member.writable = true;
  member.enumerable = true;
  member.configurable = true;
  defineProperty(object, name, member);
}

const ROOM = 32;

/** A list with thirty-two places. */
const room = () => [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/**
 * An array with `size` places, to fill and hand out. The places are there
 * from the start, made by the language with the array: assigning to a place
 * an array does not have yet asks its prototypes for a setter under that
 * index, and assigning to one it has asks nobody.
 */
function listOf(size) {
  if (size > ROOM) return parseJson(`[0${repeat(',0', size - 1)}]`);
  const list = room();
  list.length = size;
  return list;
}

/** Take the three keys out of a parsed operand, at every depth. */
function withoutProtoKeys(value) {
  if (isArray(value)) {
    for (let i = 0; i < value.length; i++) withoutProtoKeys(value[i]);
  } else if (isContainer(value)) {
    const names = namesOf(value);
    for (let m = 0; m < names.length; m++) {
      if (isProtoPollutionKey(names[m])) delete value[names[m]];
      else withoutProtoKeys(value[names[m]]);
    }
  }
  return value;
}

function jsonOperand(text, code) {
  try {
    return withoutProtoKeys(parseJson(text));
  } catch {
    return refuse(code);
  }
}

// ---------------------------------------------------------------------------
// The reader: an expression becomes selectors
// ---------------------------------------------------------------------------
//
// What it makes:
//
//   path     its first segment. Count conditions cut a path into segments,
//            { first, last, end, fromRoot, min, max, next }: each but the
//            last carries the bounds its selection has to meet before the
//            next one starts again from the root.
//   step     one selector. The steps of a segment are a chain (`next`) that
//            ends in the segment's own END step. Every step has every field,
//            so that none is ever looked for on a prototype:
//              kind      ITEMS: names, indices and name patterns (a chain of
//                        { value, next }), each selecting as it would alone
//                        EACH: `.*` `[*]` `[]` `{}` `[-]` `{-}`
//                        FILTER: `[?…]`, with its inner path
//                        SELF: a lone `@` that is compared
//                        END: nothing more to apply
//              deep      it was written after `..`
//              slot      where a run counts what it selects, or -1
//              test      the comparison on a path's last selector, or null
//              keep      false when `!` turned that comparison round
//              absent    `!` without a comparison: select what is not there
//
// The reader holds its place in `at` and never reads past the end of the
// text: an index past the end of a string is looked up on its prototypes.
// Spaces are passed over where `skipSpaces` is called and nowhere else:
// between selectors, around the items of a list, around a comparison, before
// the action. A token (`[*]`, `{2,};$`, `[?!`) is written without any.

const ITEMS = 0;
const EACH = 1;
const FILTER = 2;
const SELF = 3;
const END = 4;

const MATCHES = '=~'; // the comparison written `=/pattern/`

const peek = (reader, ahead = 0) => (reader.at + ahead < reader.text.length ? reader.text[reader.at + ahead] : '');
const isDigit = (c) => c >= '0' && c <= '9';
const isLower = (c) => c >= 'a' && c <= 'z';
const isNameStart = (c) => isLower(c) || (c >= 'A' && c <= 'Z') || c === '_';

function skipSpaces(reader) {
  while (peek(reader) === ' ') reader.at += 1;
}

function expect(reader, char) {
  if (peek(reader) !== char) refuse('parse-failed');
  reader.at += 1;
}

/** Add to the size of the expression, which `maxSteps` bounds. */
function weigh(reader, units) {
  reader.size += units;
  if (reader.size > reader.limits.maxSteps) refuse('too-many-steps');
}

const stepOf = (kind, deep, slot) => ({
  kind, deep, slot, items: null, elements: false, members: false, mark: false, path: null, test: null, keep: true, absent: false, next: null,
});

/**
 * A selector. `several` says it can select more than one location for each
 * one it is applied to, as can anything after `..`. Only such a step needs a
 * place where a run counts what it selects: one that selects at most one
 * cannot select more than the step before it did. (With no results allowed
 * at all, every step is counted.)
 */
function newStep(reader, kind, deep, several) {
  let slot = -1;
  if (several || deep || reader.limits.maxResults === 0) {
    slot = reader.slots;
    reader.slots += 1;
  }
  if (deep) reader.searches = true;
  return stepOf(kind, deep, slot);
}

function itemsStep(reader, deep, items) {
  const step = newStep(reader, ITEMS, deep, items.next !== null || typeof items.value === 'object');
  step.items = items;
  return step;
}

function eachStep(reader, deep, elements, members, mark) {
  const step = newStep(reader, EACH, deep, true);
  step.elements = elements;
  step.members = members;
  step.mark = mark;
  return step;
}

function newSegment(fromRoot) {
  const end = stepOf(END, false, -1);
  return { first: end, last: null, end, fromRoot, min: 0, max: Infinity, next: null };
}

function append(segment, step) {
  step.next = segment.end;
  if (segment.last === null) segment.first = step;
  else segment.last.next = step;
  segment.last = step;
}

function lastSegment(path) {
  let segment = path;
  while (segment.next !== null) segment = segment.next;
  return segment;
}

function allowedName(name) {
  return isProtoPollutionKey(name) ? refuse('proto-key') : name;
}

function readBareName(reader) {
  const text = reader.text;
  const from = reader.at;
  let at = from;
  if (!isNameStart(peek(reader))) refuse('parse-failed');
  do at += 1; while (at < text.length && (isNameStart(text[at]) || isDigit(text[at])));
  reader.at = at;
  return allowedName(slice(text, from, at));
}

/**
 * A quoted text, the reader on its opening quote. A backslash before the
 * enclosing quote gives the quote; every other backslash stands for itself.
 */
function readQuoted(reader) {
  const text = reader.text;
  const quote = text[reader.at];
  let value = '';
  for (let i = reader.at + 1; i < text.length; i++) {
    const c = text[i];
    if (c === quote) {
      reader.at = i + 1;
      return value;
    }
    if (c === '\\' && i + 1 < text.length && text[i + 1] === quote) {
      value += quote;
      i += 1;
    } else {
      value += c;
    }
  }
  return refuse('parse-failed');
}

/** The digits here as a number, or -1 where there is none. */
function readDigits(reader) {
  if (!isDigit(peek(reader))) return -1;
  let n = 0;
  while (isDigit(peek(reader))) {
    n = n * 10 + +peek(reader);
    reader.at += 1;
  }
  return n;
}

/**
 * The pattern of a `/…/` whose opening slash is at `from`, the reader moved
 * past its closing slash; or null, the reader where it was, when nothing
 * closes it. A backslash takes the next character with it, whatever it is,
 * and `\/` comes out as the slash it stands for.
 */
function readPattern(reader, from) {
  const text = reader.text;
  let pattern = '';
  for (let i = from + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '/') {
      reader.at = i + 1;
      return pattern;
    }
    if (c === '\\' && i + 1 < text.length) {
      i += 1;
      pattern += text[i] === '/' ? '/' : c + text[i];
    } else {
      pattern += c;
    }
  }
  return null;
}

function toRegExp(reader, pattern, flags) {
  if (pattern.length > reader.limits.maxRegexLength) refuse('regex-too-long');
  try {
    return new NativeRegExp(pattern, flags);
  } catch {
    return refuse('bad-regex');
  }
}

/** A `/pattern/` that names members, the reader on its opening slash. */
function readNamePattern(reader) {
  const pattern = readPattern(reader, reader.at);
  return pattern === null ? refuse('parse-failed') : toRegExp(reader, pattern, '');
}

/** One item of a bracketed list: a quoted name or an index and, outside v2, a bare name or a name pattern. */
function readItem(reader) {
  const c = peek(reader);
  if (c === '"' || c === "'") return allowedName(readQuoted(reader));
  if (c === '-' || isDigit(c)) {
    if (c === '-') reader.at += 1;
    const index = readDigits(reader);
    if (index === -1) refuse('parse-failed');
    return c === '-' ? 0 - index : index;
  }
  if (reader.v2) refuse('parse-failed');
  return c === '/' ? readNamePattern(reader) : readBareName(reader);
}

/** `[?…]`, the reader on its `?`. */
function readFilter(reader, deep) {
  reader.at += 1;
  reader.nesting += 1;
  if (reader.nesting > reader.limits.maxFilterDepth) refuse('nesting-too-deep');
  const negated = peek(reader) === '!';
  if (negated) reader.at += 1;
  const path = readPath(reader, true);
  expect(reader, ']');
  reader.nesting -= 1;

  // `!` belongs to the inner path's last selector and turns its test round:
  // a comparison then keeps what it would drop, and a name or an index that
  // is not compared selects where the member is not there. A comparison with
  // a regular expression is left as it is, and so is every end of a path
  // that has no such test to turn.
  const last = lastSegment(path).last;
  if (negated && last !== null) {
    if (last.test !== null) last.keep = last.test.op === MATCHES;
    else last.absent = last.kind === ITEMS;
  }
  const step = newStep(reader, FILTER, deep, true);
  step.path = path;
  return step;
}

/** Whatever opens with `[`: a filter, `[]`, `[*]`, `[-]`, or a list. */
function readBracket(reader, deep) {
  weigh(reader, 1);
  reader.at += 1;
  const c = peek(reader);
  if (c === '?') return readFilter(reader, deep);
  if (c === ']') {
    reader.at += 1;
    return eachStep(reader, deep, true, false, false);
  }
  if ((c === '*' || c === '-') && peek(reader, 1) === ']') {
    reader.at += 2;
    return eachStep(reader, deep, true, c === '*', c === '-');
  }
  let first = null;
  let last = null;
  for (;;) {
    skipSpaces(reader);
    const item = { value: readItem(reader), next: null };
    if (last === null) first = item;
    else last.next = item;
    last = item;
    skipSpaces(reader);
    if (peek(reader) === ']') break;
    expect(reader, ',');
  }
  reader.at += 1;
  return itemsStep(reader, deep, first);
}

/** `{}` or `{-}`, the reader on the brace. */
function readBrace(reader, deep) {
  weigh(reader, 1);
  const mark = peek(reader, 1) === '-';
  reader.at += mark ? 2 : 1;
  expect(reader, '}');
  return eachStep(reader, deep, false, true, mark);
}

/** What a `.` or a `..` introduces, the reader on the first dot. */
function readDotted(reader) {
  reader.at += 1;
  const deep = peek(reader) === '.';
  if (deep) reader.at += 1;
  skipSpaces(reader);
  const c = peek(reader);
  if (deep && c === '[') return readBracket(reader, true);
  if (deep && c === '{') return readBrace(reader, true);
  weigh(reader, 1);
  if (c === '*') {
    reader.at += 1;
    return eachStep(reader, deep, true, true, false);
  }
  return itemsStep(reader, deep, { value: c === '/' ? readNamePattern(reader) : readBareName(reader), next: null });
}

/**
 * The comparison that may end a path, or null. `allowed` says whether the
 * path has come to something that can be compared: a selector that names
 * members or, in a filter, a lone `@`.
 */
function readComparison(reader, inFilter, allowed) {
  const c = peek(reader);
  const next = peek(reader, 1);
  if (c === '=' && next === '/') {
    // Only with its closing slash is this a comparison. Without one it is
    // left to be read as an action, whose operand it then fails to be.
    const pattern = readPattern(reader, reader.at + 1);
    if (pattern !== null) {
      if (!allowed) refuse('parse-failed');
      const ignoreCase = peek(reader) === 'i';
      if (ignoreCase) reader.at += 1;
      return { op: MATCHES, operand: toRegExp(reader, pattern, ignoreCase ? 'i' : '') };
    }
  }
  // The others end at a `]`, so only a filter's path can carry one.
  if (!inFilter) return null;
  let op = c;
  if (next === '=' && (c === '=' || c === '!' || c === '<' || c === '>' || c === '^' || c === '$' || c === '*')) op += next;
  else if (c !== '<' && c !== '>') return null;
  if (!allowed) refuse('parse-failed');
  reader.at += op.length;
  const close = indexOf(reader.text, ']', reader.at);
  if (close === -1) refuse('parse-failed');
  skipSpaces(reader);
  let operand;
  if (peek(reader) === "'") {
    operand = readQuoted(reader);
    skipSpaces(reader);
    if (reader.at !== close) refuse('parse-failed');
  } else {
    operand = jsonOperand(slice(reader.text, reader.at, close), 'parse-failed');
    reader.at = close;
  }
  // The operand is brought once to what its operator compares with: the
  // value as it is for `==` and `!=`; for the others an object as the text
  // the language orders it by and writes it as, and for the three that
  // compare texts everything else as text as well.
  if (op !== '==' && op !== '!=') {
    if (isContainer(operand)) operand = '[object Object]';
    if (op === '^=' || op === '$=' || op === '*=') operand = `${operand}`;
  }
  return { op, operand };
}

/**
 * A path: where it starts, its selectors and count conditions, and the
 * comparison that may end it. In a filter it stops before the closing `]`;
 * at the top it stops where the action begins.
 */
function readPath(reader, inFilter) {
  weigh(reader, 1);
  const path = newSegment(!inFilter);
  let segment = path;
  let comparable = false; // the path has come to something a comparison can follow
  let searched = false; // this segment has a `..`
  let repeats = false; // this segment can select one location twice

  skipSpaces(reader);
  if (peek(reader) === '$') {
    reader.at += 1;
    path.fromRoot = true;
  } else if (peek(reader) === '@') {
    if (!inFilter) refuse('parse-failed');
    reader.at += 1;
    comparable = true;
  }
  for (;;) {
    skipSpaces(reader);
    const c = peek(reader);
    const next = peek(reader, 1);
    let step;
    if (c === '.') {
      step = readDotted(reader);
    } else if (c === '[') {
      step = readBracket(reader, false);
    } else if (c === '{' && (next === '}' || (next === '-' && peek(reader, 2) === '}'))) {
      step = readBrace(reader, false);
    } else if (c === '{' || c === ';') {
      // A count condition, `{n};$` `{n,m};$` `{n,};$` `{,m};$` or `;$`: the
      // selection so far has to number that many, and the path starts again
      // from the root. Where no selector stands before it, the selection is
      // the one location the segment starts at.
      weigh(reader, 2);
      let min = 1;
      let max = Infinity;
      if (c === '{') {
        reader.at += 1;
        const low = readDigits(reader);
        let high = low;
        if (peek(reader) === ',') {
          reader.at += 1;
          high = readDigits(reader);
        }
        if (low === -1 && high === -1) refuse('parse-failed');
        expect(reader, '}');
        min = low === -1 ? 0 : low;
        max = high === -1 ? Infinity : high;
      }
      expect(reader, ';');
      expect(reader, '$');
      segment.min = min;
      segment.max = max;
      segment.next = newSegment(true);
      segment = segment.next;
      comparable = false;
      searched = false;
      repeats = false;
      continue;
    } else {
      break;
    }
    append(segment, step);
    comparable = step.kind !== FILTER;
    // One location is selected twice only where a list names a member
    // twice, or where a search has selected a location and another inside
    // it: a second search then finds from both what is below both, and a
    // filter keeps the one and selects it again among the other's members.
    if ((searched && (step.deep || step.kind === FILTER)) || (step.kind === ITEMS && step.items.next !== null)) repeats = true;
    if (step.deep) searched = true;
  }

  const test = readComparison(reader, inFilter, comparable);
  if (test !== null) {
    if (segment.last === null) append(segment, newStep(reader, SELF, false, false));
    segment.last.test = test;
  }
  skipSpaces(reader);
  if (!inFilter) reader.repeats = repeats;
  return path;
}

/** The limits for one expression: the defaults, but for each the caller set to a whole number that is not negative. */
function limitsFor(options) {
  const asked = setting(options, 'limits');
  if (!isContainer(asked)) return JSONPATH_LIMITS;
  const limit = (name) => {
    const value = hasOwn(asked, name) ? asked[name] : -1;
    return typeof value === 'number' && value >= 0 && value % 1 === 0 ? value : JSONPATH_LIMITS[name];
  };
  return {
    maxExprLength: limit('maxExprLength'),
    maxSteps: limit('maxSteps'),
    maxFilterDepth: limit('maxFilterDepth'),
    maxRegexLength: limit('maxRegexLength'),
    maxDepth: limit('maxDepth'),
    maxNodes: limit('maxNodes'),
    maxResults: limit('maxResults'),
  };
}

/**
 * The regular expression a `repl` operand asks for, or null when the operand
 * asks for nothing that can be done: it is not an object, has no string
 * `replacement`, has neither a string `regex` nor a string `pattern`, or
 * names an expression the language rejects.
 */
function replacerFor(operand) {
  const text = (name) => (isContainer(operand) && hasOwn(operand, name) && typeof operand[name] === 'string' ? operand[name] : null);
  let source = text('regex');
  const flags = (source !== null && text('flags')) || '';
  if (source === null) {
    // `pattern` is literal text: every character the language would read as
    // syntax is escaped, and the rest stands for itself as it is.
    const literal = text('pattern');
    if (literal === null) return null;
    source = '';
    for (let i = 0; i < literal.length; i++) source += includes('\\^$.*+?()[]{}|', literal[i]) ? `\\${literal[i]}` : literal[i];
  }
  if (text('replacement') === null) return null;
  let regex;
  try {
    regex = new NativeRegExp(source, flags);
  } catch {
    return null;
  }
  // Replacing reads `exec` and the flags from the expression as it goes, and
  // would find them on `RegExp.prototype`, where a page can put its own. The
  // expression is given them as members of its own, so what is read is what
  // was taken when this module loaded. (`global` and `unicode` are what V8
  // reads, `flags` what the language now says to read.)
  put(regex, 'exec', nativeExec);
  put(regex, 'flags', flags);
  put(regex, 'global', includes(flags, 'g'));
  put(regex, 'unicode', includes(flags, 'u') || includes(flags, 'v'));
  return regex;
}

/**
 * Read a whole expression: the `v2:` prefix, the path, the action. Returns
 * the program the rest of the module runs, or refuses.
 */
function readExpression(expr, options) {
  if (typeof expr !== 'string') refuse('not-a-string');
  const limits = limitsFor(options);
  if (expr.length > limits.maxExprLength) refuse('expression-too-long');
  const prefixed = startsWith(expr, 'v2:');
  const reader = {
    text: expr,
    at: prefixed ? 3 : 0,
    v2: prefixed || setting(options, 'v2') === true,
    limits,
    size: 0,
    nesting: 0,
    slots: 0,
    searches: false,
    repeats: false,
  };
  // An expression that says nothing is a mistake in a list, not a wish to
  // remove the root: that is written `$`.
  skipSpaces(reader);
  if (reader.at === expr.length) refuse('empty-expression');
  const path = readPath(reader, false);

  let action = 'remove';
  let operand;
  let source = ''; // the operand as it was written
  if (reader.at < expr.length) {
    if (peek(reader) === '+' && peek(reader, 1) === '=') {
      action = 'merge';
      source = slice(expr, reader.at + 2);
    } else if (peek(reader) === '=') {
      action = 'assign';
      source = slice(expr, reader.at + 1);
      // A named action is lower-case letters and a parenthesis that closes
      // on the last character of the expression. The name is judged before
      // the operand is read; anything else after `=` is a value to assign.
      let n = 0;
      while (n < source.length && isLower(source[n])) n += 1;
      if (n !== 0 && n < source.length && source[n] === '(' && source[source.length - 1] === ')') {
        const name = slice(source, 0, n);
        if (name === 'call' && setting(options, 'allowCall') === false) refuse('call-disabled');
        if (name !== 'call' && name !== 'repl') refuse('unsupported-action');
        action = name === 'call' ? 'call' : 'replace';
        source = slice(source, n + 1, source.length - 1);
      }
    } else {
      refuse('parse-failed');
    }
    operand = jsonOperand(source, 'bad-operand');
  }

  const program = {
    path,
    reporting: lastSegment(path).end,
    v2: reader.v2,
    slots: reader.slots,
    searches: reader.searches,
    repeats: reader.repeats,
    maxDepth: limits.maxDepth,
    maxNodes: limits.maxNodes,
    maxResults: limits.maxResults,
    action,
    operand,
    // A container is parsed again for every place it is written to: the
    // copies then share nothing, with each other or with this program.
    source: isContainer(operand) ? source : '',
    stampAt: -1, // where a string to assign has its `${now}`
    deep: setting(options, 'mergeMode') === 'deep',
    regex: null,
    replacement: '',
    idle: false, // the action does nothing, whatever it is applied to
  };
  if (action === 'assign' && typeof operand === 'string') {
    program.stampAt = indexOf(operand, '${now}');
  } else if (action === 'merge') {
    program.idle = !isContainer(operand);
  } else if (action === 'replace') {
    program.regex = replacerFor(operand);
    program.idle = program.regex === null;
    if (!program.idle) program.replacement = operand.replacement;
  } else if (action === 'call') {
    program.idle = !isArray(operand) || operand.length < 2;
  }
  return program;
}

// ---------------------------------------------------------------------------
// The selectors, run over one document
// ---------------------------------------------------------------------------
//
// A run is one `matches`, `evaluate` or `apply`. It goes through the document
// depth first: `select` applies the selectors from one of them on to one
// location and answers how many locations the last of them selects. That
// gives the order the lists of the description have, selector by selector,
// without building the lists.
//
// Work. Looking at the members of a container is a unit a member, every time
// it is done, and is paid for before it is done (`spend`): by a search for
// every container it comes to, by `.*` and its kin, by a filter for its
// candidates or for the object it tests, by a name pattern. Whatever a
// search applies at a container it has listed looks at what is paid for
// already. A name or an index goes straight to its member and costs
// nothing. So no run looks at more members than `maxNodes`, however the
// document is made: one large object held in many places is paid for in
// each of them.
//
// What a run keeps:
//
//   work       the units spent so far, against `maxNodes`
//   written    the array elements written as text so far (see `textOf`)
//   selected   per counted step, how many locations it has selected, against
//              `maxResults`
//   trail      where paths are wanted, the location in hand: its name or
//              index, how deep it is, and the location it is a member of
//              (`from`), up to the root
//   open       the containers the searches under way are inside of, the
//              outermost thirty-two of them; `deeper` has the rest. One that
//              is there already is its own ancestor, and is not entered. It
//              is one account for all of them, whichever of the two a
//              container is kept in: a search that runs while another is
//              under way stays out of what the other is inside of. (Only an
//              inner path that starts from the root has an account of its
//              own: `countPath`.)
//   mark       the member the first `[-]` or `{-}` on the way selected
//   reporting  the END step whose selection is the result: that of the last
//              segment of the expression's own path. Every other path is
//              only counted
//   paths      for `evaluate`: the locations selected, each written out,
//              the last one first
//   hits       for `apply`: the locations selected, the last one first
//   once       for `apply`, where a location can be selected twice: the
//              locations recorded so far, found by their names and indices
//              from the location up to the root
//
// Reading a member of the document can run the page's code: a getter or a
// proxy of the document and, where the member is not there when it is read
// (the head of this file says how that comes about), an accessor on a
// prototype of the container. That is the document's to do; whatever it
// throws ends the run, and `matches`, `evaluate` and `apply` turn that into
// their answer for a failure.

// The root, on a trail.
const ROOT = freeze({ name: undefined, from: null, depth: 0 });

// The key under which `once` keeps that a location itself was recorded: no name and no index is this.
const RECORDED = freeze(create(null));

function begin(program, doc, listing, acting) {
  // Only some paths can select a location twice, and only then is it worth
  // remembering what was selected. Removing needs no memory: a member is
  // removed once whichever way it was reached.
  const remembering = acting && program.repeats && program.action !== 'remove';
  return {
    root: doc,
    v2: program.v2,
    maxDepth: program.maxDepth,
    maxNodes: program.maxNodes,
    maxResults: program.maxResults,
    work: 0,
    written: 0,
    selected: program.slots === 0 ? null : new NativeInt32Array(program.slots),
    trail: listing || remembering ? ROOT : null,
    open: program.searches ? room() : null,
    opened: 0,
    deeper: null,
    markOwner: null,
    markName: undefined,
    reporting: listing || acting ? program.reporting : null,
    listing,
    paths: null,
    found: 0,
    hits: null,
    cutting: acting && program.action === 'remove',
    once: remembering ? new NativeMap() : null,
  };
}

function spend(run, units) {
  run.work += units;
  if (run.work > run.maxNodes) throw OVER_BUDGET;
}

/** The location in hand is part of the result. */
function report(run, owner, name) {
  if (run.listing) {
    const path = listOf(run.trail.depth);
    for (let at = run.trail; at.depth !== 0; at = at.from) path[at.depth - 1] = at.name;
    run.paths = { path, before: run.paths };
    run.found += 1;
    return;
  }
  if (run.once !== null) {
    let known = run.once;
    for (let at = run.trail; at.depth !== 0; at = at.from) {
      let further = mapGet(known, at.name);
      if (further === undefined) {
        further = new NativeMap();
        mapSet(known, at.name, further);
      }
      known = further;
    }
    if (mapGet(known, RECORDED) === true) return;
    mapSet(known, RECORDED, true);
  }
  const marked = run.cutting && run.markOwner !== null;
  run.hits = { owner: marked ? run.markOwner : owner, name: marked ? run.markName : name, before: run.hits };
}

/**
 * How many locations a path selects, with `current` as the current location.
 * A count condition is decided on a whole selection, so the segments run one
 * after the other, each but the first from the root.
 *
 * A filter's inner path can start from the root while a search is under way
 * somewhere below it. What that search is inside of is nothing to a search
 * that sets out from the root again: it gets a list of open containers of its
 * own, and the other is put back when it is done.
 */
function countPath(run, path, current) {
  for (let segment = path; ; segment = segment.next) {
    for (let step = segment.first; step.kind !== END; step = step.next) {
      if (step.slot !== -1) run.selected[step.slot] = 0;
    }
    let count;
    if (segment.fromRoot && run.opened !== 0) {
      const open = run.open;
      const opened = run.opened;
      const deeper = run.deeper;
      run.open = room();
      run.opened = 0;
      run.deeper = null;
      count = select(run, segment.first, run.root, null, undefined);
      run.open = open;
      run.opened = opened;
      run.deeper = deeper;
    } else {
      count = select(run, segment.first, segment.fromRoot ? run.root : current, null, undefined);
    }
    if (segment.next === null) return count;
    if (count < segment.min || count > segment.max) return 0;
  }
}

/**
 * Apply `step` and the steps after it to one location: `value`, which is
 * member `name` of `owner` (the root has no owner). Answers how many
 * locations the last step selects.
 */
function select(run, step, value, owner, name) {
  if (step.kind === END) {
    if (step === run.reporting) report(run, owner, name);
    return 1;
  }
  return step.deep ? search(run, step, value, 0) : selectAt(run, step, value, owner, name, null, -1);
}

/** `step` has selected a location: it counts against `maxResults`, and the steps after it go on from there. */
function onward(run, step, value, owner, name) {
  if (step.slot !== -1) {
    run.selected[step.slot] += 1;
    if (run.selected[step.slot] > run.maxResults) throw OVER_BUDGET;
  }
  return select(run, step.next, value, owner, name);
}

/** `step` has come to member `name` of `owner`: the member is selected unless the step's comparison drops it. */
function into(run, step, owner, name, value) {
  if (step.test !== null && holds(run, step.test, value) !== step.keep) return 0;
  const from = run.trail;
  if (from === null) return onward(run, step, value, owner, name);
  run.trail = { name, from, depth: from.depth + 1 };
  const count = onward(run, step, value, owner, name);
  run.trail = from;
  return count;
}

/**
 * How many elements an array says it has, asked once where a walk depends on
 * it. A proxy that stands for an array can answer differently every time it
 * is asked, and with anything; an answer that is not a count counts as none.
 */
function lengthOf(list) {
  const length = list.length;
  return typeof length === 'number' && length >= 0 && length % 1 === 0 ? length : 0;
}

/**
 * A page can have an array say it is four thousand million elements long for
 * the price of one assignment (`list.length = 4e9`). Walking it is paid for
 * like any walk, which ends it under the limits as they come. And whatever
 * the limits are: before `[*]` or its kin walk an array, and before a removal
 * closes one up, an array is asked whether it holds as much as it says, once
 * `claimed` is more than the largest document the default limits cover has
 * locations. For a walk that is the array's own length. Closing up is not
 * paid for as work, so there it is the lengths of all the arrays the removal
 * has to close up, added together: many short arrays with little in them
 * must not cost what one long one may not.
 */
function admit(list, length, claimed) {
  if (claimed > JSONPATH_LIMITS.maxNodes && namesOf(list).length < length) throw OVER_BUDGET;
}

/** Is `name` a member of `object`: a property of its own, and one `Object.keys` lists? */
const hasMember = (object, name) => hasOwn(object, name) && isEnumerable(object, name);

function isAmong(names, name) {
  for (let m = 0; m < names.length; m++) if (names[m] === name) return true;
  return false;
}

function hasMembers(names) {
  for (let m = 0; m < names.length; m++) if (!isProtoPollutionKey(names[m])) return true;
  return false;
}

/**
 * Apply `step` at one location, `here`. A search has paid for looking at the
 * members of the container it is at: it hands in how many it paid for
 * (`paid`) and, for an object, the names it listed (`listed`), and those are
 * the members that are looked at. From anywhere else `paid` is -1 and
 * `listed` null, and what looks at the members here pays for it here. (The
 * three forbidden names are looked at to be passed over, and are paid for
 * like the rest.)
 */
function selectAt(run, step, here, owner, name, listed, paid) {
  if (step.kind === SELF) return holds(run, step.test, here) === step.keep ? onward(run, step, here, owner, name) : 0;
  if (!isContainer(here)) return 0;
  const list = isArray(here);
  let count = 0;

  if (step.kind === ITEMS) {
    for (let item = step.items; item !== null; item = item.next) {
      const wanted = item.value;
      if (typeof wanted === 'object') {
        // A name pattern is tried on every member of an object.
        if (list) continue;
        const names = listed === null ? namesOf(here) : listed;
        if (paid === -1) spend(run, names.length);
        for (let m = 0; m < names.length; m++) {
          if (!isProtoPollutionKey(names[m]) && regexpExec(wanted, names[m]) !== null) count += into(run, step, here, names[m], here[names[m]]);
        }
        continue;
      }
      // A name goes straight to its member. An index is looked for in arrays
      // and nowhere else; on anything else it is passed over, and `!` does
      // not change that. Where `!` asks for what is absent, a member that is
      // not there is counted; there is nothing to go on to.
      let at = wanted;
      let exists = false;
      if (typeof wanted === 'number') {
        if (!list) continue;
        const length = lengthOf(here);
        if (wanted < 0) at = length + wanted;
        exists = at >= 0 && at < length;
      } else if (!list) {
        exists = listed === null ? hasMember(here, wanted) : isAmong(listed, wanted);
      }
      if (exists === step.absent) continue;
      count += exists ? into(run, step, here, at, here[at]) : 1;
    }
    return count;
  }

  if (step.kind === FILTER && !run.v2 && !list) {
    // An object is tested as itself, once, whether or not it passes; the
    // test is charged for the members it has. One without members never
    // passes, and costs nothing.
    const names = namesOf(here);
    if (!hasMembers(names)) return 0;
    spend(run, names.length);
    return countPath(run, step.path, here) !== 0 ? onward(run, step, here, owner, name) : 0;
  }
  if (step.kind === EACH && !(list ? step.elements : step.members)) return 0;

  // Every member in turn: `.*` and its kin select each, a filter selects
  // those its inner path selects something from. Every index below an
  // array's length is an element, whether or not anything was ever put there.
  const names = list || listed !== null ? listed : namesOf(here);
  const size = paid !== -1 ? paid : list ? lengthOf(here) : names.length;
  if (paid === -1) spend(run, size);
  if (list && step.kind === EACH) admit(here, size, size);
  const marking = step.mark && run.markOwner === null;
  if (marking) run.markOwner = here;
  for (let m = 0; m < size; m++) {
    const member = list ? m : names[m];
    if (!list && isProtoPollutionKey(member)) continue;
    const value = here[member];
    if (step.kind === FILTER && countPath(run, step.path, value) === 0) continue;
    if (marking) run.markName = member;
    count += into(run, step, here, member, value);
  }
  if (marking) run.markOwner = null;
  return count;
}

/**
 * A search: apply `step` at `here` and at every container below it, a
 * container before the containers inside it. Every member it comes to is a
 * unit of work, a container more than `maxDepth` levels below the start ends
 * the run, and a container that is its own ancestor is not entered again.
 *
 * A filter is not applied container by container. Every location the search
 * comes to is a candidate of its own, judged as it is come to and so before
 * anything inside it.
 */
function search(run, step, here, level) {
  if (!isContainer(here)) return 0;
  const list = isArray(here);
  const names = list ? null : namesOf(here);
  const size = list ? lengthOf(here) : names.length;
  spend(run, size);
  const filter = step.kind === FILTER;
  const from = run.trail;

  // Most documents are not nested deeper than the list has room for. Those
  // that are have the rest looked up in a set, not looked through.
  //
  // A search can start at a container that a search around it is inside of:
  // a filter's candidate, or what an earlier `..` of the path selected, can
  // be one. In the list such a container then stands a second time, and the
  // place taken here is the place given up below. The set has it once, so it
  // is taken out below only if it was put in here: the search around is
  // still inside it. (Further down there is nothing to ask: a container that
  // is there already is not gone into.)
  let added = false;
  if (run.opened < ROOM) {
    run.open[run.opened] = here;
  } else {
    if (run.deeper === null) run.deeper = new NativeSet();
    added = level !== 0 || !setHas(run.deeper, here);
    if (added) setAdd(run.deeper, here);
  }
  run.opened += 1;

  // The container is in the account before the selector is applied to it:
  // what is selected here is inside it, and a search that goes on from there
  // stays out of it like out of every other one this search is inside of.
  let count = filter ? 0 : selectAt(run, step, here, null, undefined, names, size);
  for (let m = 0; m < size; m++) {
    const member = list ? m : names[m];
    if (!list && isProtoPollutionKey(member)) continue;
    const value = here[member];
    if (filter && countPath(run, step.path, value) !== 0) count += into(run, step, here, member, value);
    if (!isContainer(value)) continue;
    let above = run.opened < ROOM ? run.opened : ROOM;
    while (above !== 0 && run.open[above - 1] !== value) above -= 1;
    if (above !== 0 || (run.opened > ROOM && setHas(run.deeper, value))) continue;
    if (level >= run.maxDepth) throw OVER_BUDGET;
    if (from !== null) run.trail = { name: member, from, depth: from.depth + 1 };
    count += search(run, step, value, level + 1);
    run.trail = from;
  }
  run.opened -= 1;
  if (added) setDelete(run.deeper, here);
  return count;
}

// ---------------------------------------------------------------------------
// Comparisons
// ---------------------------------------------------------------------------

/**
 * A value written as text: what a template literal gives for anything JSON
 * can hold. It is written here and not by the language, which would ask the
 * value's prototype for `toString` (and that one for `join`), where a page
 * can answer: an array is its elements joined by commas, null and undefined
 * among them as nothing, and any other container is `[object Object]`. An
 * array met inside itself is written as nothing, as the language does.
 * `within` is the chain of arrays being written around this value.
 *
 * Writing an array out is not work as the limits count it, but it is not
 * free either: arrays can hold one another many times over, or claim a
 * length they do not have. One run writes at most as many elements as the
 * largest document the default limits cover has locations.
 */
function textOf(run, value, within) {
  if (typeof value === 'string') return value;
  if (typeof value === 'function') return sourceOf(value);
  if (!isContainer(value)) return `${value}`;
  if (!isArray(value)) return '[object Object]';
  for (let around = within; around !== null; around = around.within) if (around.list === value) return '';
  const inside = { list: value, within };
  let text = '';
  const length = lengthOf(value);
  for (let i = 0; i < length; i++) {
    run.written += 1;
    if (run.written > JSONPATH_LIMITS.maxNodes) throw OVER_BUDGET;
    if (i !== 0) text += ',';
    const element = value[i];
    if (element !== null && element !== undefined) text += textOf(run, element, inside);
  }
  return text;
}

/** What the language orders a value by: the value, or its text where it is a container or a function. */
const orderable = (run, value) => (isContainer(value) || typeof value === 'function' ? textOf(run, value, null) : value);

/** Does the comparison hold for this value? */
function holds(run, test, value) {
  const operand = test.operand;
  switch (test.op) {
    case '==': return value === operand;
    case '!=': return value !== operand;
    case '<': return orderable(run, value) < operand;
    case '<=': return orderable(run, value) <= operand;
    case '>': return orderable(run, value) > operand;
    case '>=': return orderable(run, value) >= operand;
    case '^=': return startsWith(textOf(run, value, null), operand);
    case '$=': return endsWith(textOf(run, value, null), operand);
    case '*=': return includes(textOf(run, value, null), operand);
    default: return regexpExec(operand, textOf(run, value, null)) !== null;
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** What an action writes or passes on: the operand, in a copy of its own wherever it is a container. */
function operandCopy(program) {
  if (program.source !== '') return withoutProtoKeys(parseJson(program.source));
  if (program.stampAt === -1) return program.operand;
  return slice(program.operand, 0, program.stampAt) + clock() + slice(program.operand, program.stampAt + 6);
}

/**
 * Remove every location the run has recorded; how many went. A member of an
 * object is deleted unless it is gone already. An array is closed up in one
 * pass, once, over the indices its elements had when they were selected, in
 * whatever order and however often they were selected. So the arrays come
 * first: each is found out (`losing`), asked whether it may be closed up at
 * all while nothing has been removed yet, and told how many of its elements
 * were selected; then the indices are gathered and gone through in rising
 * order.
 *
 * Closing up reads the places an array has by its length and assigns to
 * them. (A place that is not there, a hole or one the document has taken
 * away since the length was taken, is read and assigned to as the language
 * does it: the third of the places the head of this file names.)
 */
function removeSelected(run) {
  const losing = new NativeMap(); // array → its record
  let records = null; // the records, in a chain
  let recent = null; // the record of the hit before: those of one `[*]` share it
  let claimed = 0; // what the arrays say they hold, added together
  for (let hit = run.hits; hit !== null; hit = hit.before) {
    const owner = hit.owner;
    if (!isArray(owner)) continue;
    let record = recent !== null && recent.list === owner ? recent : mapGet(losing, owner);
    if (record === undefined) {
      const length = lengthOf(owner);
      claimed += length;
      admit(owner, length, claimed);
      record = { list: owner, length, selected: 0, left: 0, lowest: Infinity, rising: true, indices: null, next: records };
      records = record;
      mapSet(losing, owner, record);
    }
    // The hits come last selected first. A selection that went up the array
    // comes down it here, and its indices need no sorting.
    if (hit.name > record.lowest) record.rising = false;
    record.lowest = hit.name;
    record.selected += 1;
    recent = record;
  }

  let count = 0;
  recent = null;
  for (let hit = run.hits; hit !== null; hit = hit.before) {
    const owner = hit.owner;
    if (owner === null) {
      // The root: nothing holds it, so it is the run's answer that loses it.
      run.root = null;
      count = 1;
    } else if (isArray(owner)) {
      const record = recent !== null && recent.list === owner ? recent : mapGet(losing, owner);
      if (record.indices === null) {
        record.indices = new NativeFloat64Array(record.selected);
        record.left = record.selected;
      }
      record.left -= 1;
      record.indices[record.left] = hit.name;
      recent = record;
    } else if (hasOwn(owner, hit.name)) {
      delete owner[hit.name];
      count += 1;
    }
  }

  for (let record = records; record !== null; record = record.next) {
    const list = record.list;
    const indices = record.rising ? record.indices : sortNumbers(record.indices);
    let next = 0; // the next index to go
    let kept = indices[0];
    for (let read = kept; read < record.length; read++) {
      while (next < record.selected && indices[next] < read) next += 1;
      if (next < record.selected && indices[next] === read) continue;
      list[kept] = list[read];
      kept += 1;
    }
    if (kept < record.length) {
      count += record.length - kept;
      list.length = kept;
    }
  }
  return count;
}

/** `+=` on what is at one location; whether it was carried out. */
function merge(target, operand, deep) {
  if (isArray(target)) {
    if (isArray(operand)) for (let i = 0; i < operand.length; i++) put(target, lengthOf(target), operand[i]);
    else put(target, lengthOf(target), operand);
    return true;
  }
  if (!isContainer(target) || isArray(operand)) return false;
  const names = namesOf(operand);
  for (let m = 0; m < names.length; m++) {
    const incoming = operand[names[m]];
    const existing = deep && hasOwn(target, names[m]) ? target[names[m]] : null;
    if (isContainer(existing) && !isArray(existing) && isContainer(incoming) && !isArray(incoming)) merge(existing, incoming, deep);
    else put(target, names[m], incoming);
  }
  return true;
}

/**
 * `=call(…)` at one location; whether the call was made. `items` is the
 * operand, copied for this call: the instance, the method's name, the
 * arguments.
 */
function call(items, owner, name, value) {
  for (let a = 0; a < items.length; a++) {
    if (items[a] === '${val}') {
      items[a] = value;
    } else if (items[a] === '${obj}' || items[a] === '${key}') {
      if (owner === null) return false; // the root is held by nothing, under no name
      items[a] = items[a] === '${obj}' ? owner : name;
    }
  }
  const instance = items[0];
  if (!isContainer(instance) && typeof instance !== 'function') return false;
  if (typeof items[1] !== 'string' || isProtoPollutionKey(items[1])) return false;
  // The method is looked up on the instance as the call is made, wherever
  // the instance keeps it: it is the page's own method the rule asks for.
  const method = instance[items[1]];
  if (typeof method !== 'function') return false;
  const args = { __proto__: null, length: items.length - 2 };
  for (let a = 2; a < items.length; a++) args[a - 2] = items[a];
  reflectApply(method, instance, args);
  return true;
}

/**
 * Assign, merge, replace or call at every location the run has recorded, the
 * last one selected first; how many were changed. A location that is no
 * longer there when its turn comes is passed over: no action creates one.
 */
function actOnSelected(program, run) {
  let count = 0;
  for (let hit = run.hits; hit !== null; hit = hit.before) {
    const owner = hit.owner;
    const name = hit.name;
    if (owner !== null && !(isArray(owner) ? name < lengthOf(owner) : hasOwn(owner, name))) continue;
    const value = owner === null ? run.root : owner[name];
    let written;
    if (program.action === 'assign') {
      written = operandCopy(program);
    } else if (program.action === 'replace') {
      if (typeof value !== 'string') continue;
      program.regex.lastIndex = 0;
      written = regexpReplace(program.regex, value, program.replacement);
      if (written === value) continue;
    } else {
      const done = program.action === 'merge'
        ? merge(value, operandCopy(program), program.deep)
        : call(operandCopy(program), owner, name, value);
      if (done) count += 1;
      continue;
    }
    // The member is there, so assigning to it is answered by the member
    // itself and not by a prototype. (Unless it is not there after all: a
    // hole in an array, or a member the document has taken away, or only
    // claimed to have, by now. That is the exception the head of this file
    // names.)
    if (owner === null) run.root = written;
    else owner[name] = written;
    count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// The surface
// ---------------------------------------------------------------------------

function matches(program, doc) {
  try {
    return countPath(begin(program, doc, false, false), program.path, doc) !== 0;
  } catch {
    return false;
  }
}

function evaluate(program, doc) {
  try {
    const run = begin(program, doc, true, false);
    countPath(run, program.path, doc);
    const paths = listOf(run.found);
    let at = run.found;
    for (let found = run.paths; found !== null; found = found.before) {
      at -= 1;
      paths[at] = found.path;
    }
    return paths;
  } catch {
    return [];
  }
}

function apply(program, doc) {
  try {
    // The whole selection is made before anything is written: a limit can
    // only be passed while nothing has been changed yet.
    const run = begin(program, doc, false, true);
    countPath(run, program.path, doc);
    let count = 0;
    if (program.action === 'remove') count = removeSelected(run);
    else if (!program.idle) count = actOnSelected(program, run);
    return { ok: true, changed: count !== 0, count, root: run.root, error: null };
  } catch (thrown) {
    return { ok: false, changed: false, count: 0, root: doc, error: thrown === OVER_BUDGET ? 'budget-exceeded' : 'apply-failed' };
  }
}

/**
 * Compile one expression.
 *
 * @param {string} expr
 * @param {{v2?: boolean, mergeMode?: string, allowCall?: boolean, limits?: object}} [options]
 * @returns {Readonly<{ok: boolean, error: string|null, expr: string, action: string|null, hasAction: boolean,
 *   matches: (doc: unknown) => boolean, evaluate: (doc: unknown) => Array<Array<string|number>>,
 *   apply: (doc: unknown) => {ok: boolean, changed: boolean, count: number, root: unknown, error: string|null}}>}
 */
export function compile(expr, options) {
  let program;
  try {
    program = readExpression(expr, options);
  } catch (thrown) {
    // Anything that is not a refusal of ours (options that throw when they
    // are read, an expression nested deeper than the stack) is a refusal too.
    const error = thrown === REFUSED ? refusal : 'parse-failed';
    return freeze({
      ok: false,
      error,
      expr: typeof expr === 'string' ? expr : '',
      action: null,
      hasAction: false,
      matches: () => false,
      evaluate: () => [],
      apply: (doc) => ({ ok: false, changed: false, count: 0, root: doc, error }),
    });
  }
  return freeze({
    ok: true,
    error: null,
    expr,
    action: program.action,
    hasAction: program.action !== 'remove',
    matches: (doc) => matches(program, doc),
    evaluate: (doc) => evaluate(program, doc),
    apply: (doc) => apply(program, doc),
  });
}
