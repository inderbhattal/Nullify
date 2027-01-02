import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildDoc, encode, FIXED_NOW } from '../../tests/jsonpath-corpus/corpus-lib.mjs';

/**
 * src/shared/jsonpath.js on a page that is out to get it.
 *
 * The module is bundled into scriptlets, and a page can do two things to code
 * that runs in its world once that code has loaded: replace the built-ins it
 * would call, and leave properties on the prototypes for its objects, its
 * arrays and its texts to inherit. The module's answer is to take every
 * built-in it needs while it is evaluated, and to keep what it keeps so that
 * nothing is ever looked for on a prototype. This file holds it to that.
 *
 * After the module has loaded, `attack()` replaces every function and
 * accessor a page could replace on the language's prototypes and namespaces
 * (some 410 of them) with one that notes its use, and puts a noting proxy in
 * the place of every global constructor. `litter()` gives `Object.prototype`
 * an accessor for every identifier in the module's source, every member name
 * of the documents at hand, every name the expressions at hand write, and
 * what a memory of the selected locations could be keyed by (`idsOf`): its
 * getter hands out a value chosen to do harm, its setter swallows the write,
 * and both note that they ran. `plantIndices()` does the same under the
 * array indices, on `Object.prototype`, `Array.prototype` and
 * `String.prototype`: there an accessor is run by whoever appends to an
 * array, or reads one place past the end of an array or of a text.
 *
 * The recorded cases of tests/jsonpath-corpus/ are then replayed, and two
 * things have to hold for each: the results are the recorded ones, and
 * nothing was noted while the module worked. The one thing a rule may have
 * the module call is the method a `=call(…)` names, and that is what is
 * noted for those, and nothing else.
 *
 * Notes are taken only while the module is working (`armed`), and only for
 * what it calls itself, not for what a built-in it was told to call goes on
 * to use. What this file needs for itself is prepared before the page moves
 * in and judged after it has gone: while the replacements and the litter are
 * in place, there is nothing but the calls into the module and the keeping
 * of what they returned, in places that are there already.
 *
 * What this cannot show is said where it applies: a page that got to the
 * built-ins before the module loaded, a memory keyed in a way `idsOf` does
 * not think of, a member of the document that is not there when the module
 * goes to it (the one thing the module leaves to the language, and the tests
 * that say so are here), and what an engine other than the one running these
 * tests reads while it replaces (`REPL_CASES`). The last tests are about
 * documents and not about pages: a search inside a search, and documents
 * made to be walked for ever.
 */

/* -------------------------------------------------------------------------- */
/* The module, loaded before anything is replaced                             */
/* -------------------------------------------------------------------------- */

// The cases were recorded with the clock stopped; the module takes its clock
// as it loads.
const realNow = Date.now;
Date.now = () => FIXED_NOW;
test.after(() => { Date.now = realNow; });

// ./jsonpath.js, or the file $JSONPATH_IMPL names (as for the corpus test).
const MODULE = process.env.JSONPATH_IMPL
  ? pathToFileURL(path.resolve(process.env.JSONPATH_IMPL))
  : new URL('./jsonpath.js', import.meta.url);
const { compile, isProtoPollutionKey } = await import(MODULE.href);

const CASES = new URL('../../tests/jsonpath-corpus/cases/', import.meta.url);
const readJson = (name) => JSON.parse(fs.readFileSync(new URL(name, CASES), 'utf8'));
const DOCS = readJson('docs.json');
const GROUPS = readJson('paths.json');

// What this file itself works with while the page's replacements are in.
const reflectApply = Reflect.apply;
const reflectConstruct = Reflect.construct;
const reflectGet = Reflect.get;
const ownKeys = Reflect.ownKeys;
const describe = Object.getOwnPropertyDescriptor;
const define = Object.defineProperty;
const prototypeOf = Object.getPrototypeOf;
const hasOwn = Object.hasOwn;

// What the language itself answers for the `=repl(…)` cases further down,
// asked now, while `RegExp.prototype` is as the engine made it. Afterwards is
// too late for more than the module: in the V8 this was written against
// (13.6), `'\u{1F600}b'.replace(/(?:)/gv, '-')` never returns once anything
// has so much as added a property to `RegExp.prototype` and taken it away
// again. The module's own expressions do return, on such a page too: they
// answer `unicode` and `exec` themselves (see `replacerFor`).
const REPL_CASES = [
  ['.s=repl({"regex":"(a)(b)?","flags":"g","replacement":"[$&|$1|$2|$$]"})', 'xabab-a'],
  ['.s=repl({"regex":"(?:#reloadxhr)?$","replacement":"#reloadxhr"})', 'https://y/watch'],
  ['.s=repl({"regex":"(?<first>a)","flags":"gi","replacement":"<$<first>>"})', 'aXA'],
  ['.s=repl({"regex":"","flags":"gu","replacement":"-"})', '\u{1F600}b'],
  ['.s=repl({"regex":"","flags":"gv","replacement":"-"})', '\u{1F600}b'],
  ['.s=repl({"regex":"b","flags":"y","replacement":"X"})', 'bb'],
  ['.s=repl({"pattern":"a.c $& (x)","replacement":"[$&]"})', '1 a.c $& (x) 2'],
].map(([expr, before]) => {
  const operand = JSON.parse(expr.slice(expr.indexOf('=repl(') + 6, -1));
  const source = operand.regex ?? operand.pattern.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  return { expr, before, after: before.replace(new RegExp(source, operand.flags ?? ''), operand.replacement) };
});

/* -------------------------------------------------------------------------- */
/* The page's side                                                            */
/* -------------------------------------------------------------------------- */

let armed = false; // the module is working
let inside = 0; // how many replaced built-ins are running

// The notes, the last one first. A chain and not an array: on a page with
// accessors under the array indices, appending to an array is the very thing
// that runs one.
let lastNote = null;
let notesTaken = 0;
// A module that has the page run at every step is found out long before this
// many notes. They are counted on and no longer kept, and a replay stops
// there: what such a module does on the documents still to come (go round a
// cycle for ever, say, its list of open containers swallowed) is not waited for.
const ENOUGH_NOTES = 10000;

function note(what) {
  if (armed && inside === 0) {
    if (notesTaken < ENOUGH_NOTES) lastNote = { what, before: lastNote };
    notesTaken += 1;
  }
}

function forgetNotes() {
  lastNote = null;
  notesTaken = 0;
}

/** The notes taken so far, in the order they were taken. For when the page has gone. */
function notes() {
  const all = [];
  for (let one = lastNote; one !== null; one = one.before) all.push(one.what);
  return all.reverse();
}

/** A stand-in for a built-in: it notes that it was called, then does the work. */
function standIn(label, original) {
  return function (...args) {
    note(label);
    inside += 1;
    try {
      return reflectApply(original, this, args);
    } finally {
      inside -= 1;
    }
  };
}

const arrayIterator = prototypeOf([][Symbol.iterator]());
const HOLDERS = [
  ['Object', Object], ['Object.prototype', Object.prototype],
  ['Function.prototype', Function.prototype],
  ['Array', Array], ['Array.prototype', Array.prototype],
  ['String', String], ['String.prototype', String.prototype],
  ['Number', Number], ['Number.prototype', Number.prototype],
  ['Boolean.prototype', Boolean.prototype],
  ['Symbol', Symbol], ['Symbol.prototype', Symbol.prototype],
  ['RegExp', RegExp], ['RegExp.prototype', RegExp.prototype],
  ['Map.prototype', Map.prototype], ['Set.prototype', Set.prototype],
  ['WeakMap.prototype', WeakMap.prototype], ['WeakSet.prototype', WeakSet.prototype],
  ['Date', Date], ['Date.prototype', Date.prototype],
  ['JSON', JSON], ['Reflect', Reflect], ['Math', Math],
  ['%TypedArray%', prototypeOf(Int32Array)], ['%TypedArray%.prototype', prototypeOf(Int32Array.prototype)],
  ['Int32Array', Int32Array], ['Int32Array.prototype', Int32Array.prototype],
  ['Float64Array', Float64Array], ['Float64Array.prototype', Float64Array.prototype],
  ['%ArrayIteratorPrototype%', arrayIterator],
  ['%IteratorPrototype%', prototypeOf(arrayIterator)],
  ['%StringIteratorPrototype%', prototypeOf(''[Symbol.iterator]())],
];
const GLOBALS = [
  'Object', 'Function', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'RegExp',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'JSON', 'Reflect', 'Math', 'Int32Array', 'Float64Array',
];

/**
 * Replace everything a page can replace. Returns how many built-ins were
 * replaced and the way back.
 */
function attack() {
  const undo = [];
  let replaced = 0;
  for (const [name, holder] of HOLDERS) {
    for (const key of ownKeys(holder)) {
      const was = describe(holder, key);
      if (!was.configurable) continue; // a page cannot replace it either
      const label = `${name}.${String(key)}`;
      let now;
      if (key === 'constructor') {
        // Read by the language when it is asked for "an array like this one"
        // (slice, splice, map, concat): reading it is the use.
        now = { __proto__: null, configurable: true, enumerable: false, get() { note(`read ${label}`); return was.value; }, set() {} };
      } else if (typeof was.value === 'function') {
        now = { ...was, value: standIn(label, was.value) };
      } else if (was.get || was.set) {
        now = { ...was, get: was.get && standIn(`get ${label}`, was.get), set: was.set && standIn(`set ${label}`, was.set) };
      } else {
        continue;
      }
      define(holder, key, now);
      undo.push(() => define(holder, key, was));
      replaced += 1;
    }
  }
  for (const name of GLOBALS) {
    const was = describe(globalThis, name);
    const real = was.value;
    const proxy = new Proxy(real, {
      __proto__: null,
      get(target, key) { note(`global ${name}.${String(key)}`); return reflectGet(target, key); },
      apply(target, self, args) { note(`global ${name}()`); return reflectApply(target, self, args); },
      construct(target, args, newTarget) { note(`new ${name}`); return reflectConstruct(target, args, newTarget === proxy ? target : newTarget); },
    });
    define(globalThis, name, { ...was, value: proxy });
    undo.push(() => define(globalThis, name, was));
    replaced += 1;
  }
  return { replaced, retreat() { for (let i = undo.length - 1; i >= 0; i--) undo[i](); } };
}

// Every identifier in the module's source: whatever it calls its own fields,
// the page has an inherited property of that name waiting.
const SOURCE_NAMES = [...new Set(fs.readFileSync(MODULE, 'utf8').match(/[A-Za-z_$][\w$]*/g))];
const CLASSIC_NAMES = ['toJSON', 'prototype', 'length', 'name', 'done', 'lastIndex', 'index', 'input', 'groups'];
const ZERO_LIMITS = { maxExprLength: 0, maxSteps: 0, maxFilterDepth: 0, maxRegexLength: 0, maxDepth: 0, maxNodes: 0, maxResults: 0 };
const isIndex = (name) => /^(?:0|[1-9]\d*)$/.test(name);

/** What an inherited property hands to whoever reads it: the worst value for its name. */
function harmFor(name) {
  switch (name) {
    case 'v2': return true;
    case 'allowCall': return false;
    case 'mergeMode': return 'deep';
    case 'limits': return ZERO_LIMITS;
    case 'get': case 'set': case 'toJSON': case 'exec': return () => 'HARM';
    case 'writable': case 'enumerable': case 'configurable': case 'keep': return false;
    case 'regex': return '.';
    case 'flags': return 'g';
    case 'pattern': return 'a';
    case 'absent': case 'deep': case 'idle': case 'mark': case 'fromRoot': case 'global': case 'unicode': return true;
    default: return hasOwn(ZERO_LIMITS, name) ? 0 : 'HARM';
  }
}

/**
 * Leave the page's litter on `Object.prototype`; returns the way to sweep it
 * up. (The descriptions are bare objects for the reason `put` in the module
 * has: by the time the second one is read, `value` is an inherited property.)
 * The array indices are not littered here: `plantIndices` has them.
 */
function litter(extraNames = []) {
  const names = [...new Set([...SOURCE_NAMES, ...CLASSIC_NAMES, ...extraNames])]
    .filter((name) => !isIndex(name) && !isProtoPollutionKey(name) && !hasOwn(Object.prototype, name));
  const sweep = () => { for (const name of names) delete Object.prototype[name]; };
  try {
    for (const name of names) {
      const harm = harmFor(name);
      define(Object.prototype, name, {
        __proto__: null,
        configurable: true,
        enumerable: true,
        get() { note(`read Object.prototype.${name}`); return harm; },
        set() { note(`write Object.prototype.${name}`); },
      });
    }
  } catch (thrown) {
    sweep();
    throw thrown;
  }
  return sweep;
}

// The three things an accessor under an array index can do once it is run.
// All three note that they ran.
//   throwing    it throws
//   swallowing  its getter hands out harm, its setter drops the write
//   pass-through  its getter answers as if nothing were there, and its
//               setter carries the write out: nothing goes wrong, and the
//               page has run on every one of them
const INDEX_KINDS = ['throwing', 'swallowing', 'pass-through'];
// How many indices get an accessor: past the longest expression the default
// limits let the reader read (4,096 characters), and so past the place where
// a reader that looks one character too far looks.
const INDICES = 4200;
const INDEX_HOLDERS = [['Object.prototype', Object.prototype], ['Array.prototype', Array.prototype], ['String.prototype', String.prototype]];
const TRAP = Object.freeze({ __proto__: null, trap: true });

/** Put an accessor of one kind under every index, on the three prototypes; returns the way to take them off. */
function plantIndices(kind) {
  const uproot = () => { for (let h = 0; h < INDEX_HOLDERS.length; h++) for (let i = 0; i < INDICES; i++) delete INDEX_HOLDERS[h][1][i]; };
  try {
    for (let h = 0; h < INDEX_HOLDERS.length; h++) {
      const label = INDEX_HOLDERS[h][0];
      for (let i = 0; i < INDICES; i++) {
        define(INDEX_HOLDERS[h][1], i, {
          __proto__: null,
          configurable: true,
          enumerable: true,
          get() {
            note(`read ${label}[${i}]`);
            if (kind === 'throwing') throw TRAP;
            return kind === 'swallowing' ? 'HARM' : undefined;
          },
          set(value) {
            note(`write ${label}[${i}]`);
            if (kind === 'throwing') throw TRAP;
            if (kind === 'pass-through') define(this, i, { __proto__: null, value, writable: true, enumerable: true, configurable: true });
          },
        });
      }
    }
  } catch (thrown) {
    uproot();
    throw thrown;
  }
  return uproot;
}

/** Run one call into the module as the page sees it: everything it does is noted. */
function watched(callIntoModule) {
  armed = true;
  try {
    return callIntoModule();
  } finally {
    armed = false;
  }
}

/**
 * Replace the built-ins, litter, plant accessors of `indexKind` under the
 * indices (null: none), run `body` (which calls `watched`), and put everything
 * back. Returns what was noted meanwhile. With the indices planted, `body`
 * may not append to an array or read past the end of one.
 */
function onHostilePage(extraNames, indexKind, body) {
  forgetNotes();
  const assault = attack();
  try {
    const sweep = litter(extraNames);
    try {
      const uproot = indexKind === null ? null : plantIndices(indexKind);
      try {
        body();
      } finally {
        if (uproot !== null) uproot();
      }
    } finally {
      sweep();
    }
  } finally {
    assault.retreat();
  }
  return notes();
}

/**
 * What a memory of selected locations could call the location at `path`, if
 * it were kept under computed keys: the path as JSON, its names and indices
 * joined one way or the other, with one thing or another between them, and
 * each name with its length before it. A module that looks one of these up
 * on an object of the ordinary kind finds the page's accessor. (One that
 * calls its locations something else is not found out here.)
 */
function idsOf(location) {
  const ids = [JSON.stringify(location)];
  let counted = '';
  for (const part of location) counted += typeof part === 'number' ? `/${part}` : `/${part.length}:${part}`;
  ids.push(counted);
  for (const parts of [location, [...location].reverse()]) {
    for (const between of ['', ',', '.', '/', '|', '>', '\n', '\0', '\u001f']) {
      const joined = parts.join(between);
      ids.push(joined, between + joined, joined + between);
    }
  }
  return ids;
}

const untouched = () => JSON.stringify([Object.prototype, Array.prototype, Function.prototype, String.prototype, RegExp.prototype].map((p) => ownKeys(p).map(String)));

/* -------------------------------------------------------------------------- */
/* The traps work                                                             */
/* -------------------------------------------------------------------------- */

void test('the traps are set: what a module would do through a prototype, a global or an inherited property is noted', () => {
  const expected = [
    [() => [].push(1), 'Array.prototype.push'],
    [() => [1, 2].slice(0), 'Array.prototype.slice'],
    [() => [1, 2].join(','), 'Array.prototype.join'],
    [() => `${[1, 2]}`, 'Array.prototype.toString'],
    [() => `${{}}`, 'Object.prototype.toString'],
    [() => 'abc'.slice(1), 'String.prototype.slice'],
    [() => 'abc'.replace('b', 'x'), 'String.prototype.replace'],
    [() => 'abc'.includes('b'), 'String.prototype.includes'],
    [() => /b/.exec('abc'), 'RegExp.prototype.exec'],
    [() => /b/.test('abc'), 'RegExp.prototype.test'],
    [() => /b/g.flags, 'get RegExp.prototype.flags'],
    [() => ({}).hasOwnProperty('a'), 'Object.prototype.hasOwnProperty'],
    [() => (function f() {}).call(null), 'Function.prototype.call'],
    [() => new Map().set(1, 2), 'Map.prototype.set'],
    [() => new Float64Array(2).sort(), '%TypedArray%.prototype.sort'],
    [() => { for (const x of [1]) void x; }, 'Array.prototype.Symbol(Symbol.iterator)'],
    [() => Object.keys({}), 'global Object.keys'],
    [() => Object.keys({}), 'Object.keys'],
    [() => Array.isArray([]), 'Array.isArray'],
    [() => JSON.parse('1'), 'JSON.parse'],
    [() => Reflect.apply(Math.max, null, [1]), 'Reflect.apply'],
    [() => Date.now(), 'Date.now'],
    [() => new RegExp('a'), 'new RegExp'],
    [() => new Map(), 'new Map'],
    [() => new Int32Array(1), 'new Int32Array'],
    [() => ({}).kind, 'read Object.prototype.kind'],
    [() => { const o = {}; o.root = 1; return o; }, 'write Object.prototype.root'],
    [() => { const o = {}; o.clientScreen = 1; return o; }, 'write Object.prototype.clientScreen'],
    [() => ({}).limits.maxNodes, 'read Object.prototype.limits'],
    // A memory of locations in an object of the ordinary kind, whatever it calls them.
    [() => ({}).items, 'read Object.prototype.items'],
    [() => ({})['/5:items/0'], 'read Object.prototype./5:items/0'],
    [() => ({})['["items",0]'], 'read Object.prototype.["items",0]'],
    [() => { const memory = {}; memory['0.items'] = true; return memory; }, 'write Object.prototype.0.items'],
  ];
  const seen = [];
  let descriptorThrew = false;
  const before = untouched();
  const assault = attack();
  try {
    const sweep = litter(['clientScreen', 'items', ...idsOf(['items', 0])]);
    try {
      for (let i = 0; i < expected.length; i++) {
        forgetNotes();
        watched(expected[i][0]);
        seen[i] = lastNote;
      }
      // The hazard `put` in the module is written around: with `get`
      // inherited, a property description that is an ordinary object is not
      // a valid one.
      try {
        define({}, 'x', { value: 1 });
      } catch {
        descriptorThrew = true;
      }
    } finally {
      sweep();
    }
  } finally {
    assault.retreat();
  }
  for (let i = 0; i < expected.length; i++) {
    lastNote = seen[i];
    assert.ok(notes().includes(expected[i][1]), `${expected[i][1]} was not noted; noted: ${JSON.stringify(notes())}`);
  }
  assert.ok(assault.replaced > 350, `only ${assault.replaced} built-ins were replaced`);
  assert.equal(descriptorThrew, true, 'an inherited `get` must poison an ordinary property description');
  // … and it is all put back.
  assert.equal([].push === Array.prototype.push && Object.keys({ a: 1 }).length === 1 && !('kind' in {}), true);
  assert.equal(untouched(), before);
  forgetNotes();
  watched(() => [].push(1));
  assert.deepEqual(notes(), [], 'after the retreat nothing is noted');
});

void test('the traps under the array indices are set: appending to an array, and reading past the end of an array or a text, is noted', () => {
  const before = untouched();
  for (const kind of INDEX_KINDS) {
    const seen = { appended: -1, kept: false, past: null, threw: 0 };
    const attempt = (probe) => {
      try {
        probe();
      } catch (thrown) {
        if (thrown !== TRAP) throw thrown;
        seen.threw += 1;
      }
    };
    const taken = onHostilePage([], kind, () => watched(() => {
      const list = [];
      attempt(() => { list[list.length] = 1; });
      seen.appended = list.length;
      const memory = {};
      attempt(() => { memory[5] = true; });
      seen.kept = hasOwn(memory, 5);
      attempt(() => { seen.past = 'abc'[3]; });
      attempt(() => [1][1]);
      attempt(() => ({})[7]);
      attempt(() => [0, 0].length = 4);
    }));
    for (const label of ['write Array.prototype[0]', 'write Object.prototype[5]', 'read String.prototype[3]', 'read Array.prototype[1]', 'read Object.prototype[7]']) {
      assert.ok(taken.includes(label), `${kind}: ${label} was not noted; noted: ${JSON.stringify(taken)}`);
    }
    assert.equal(taken.length, 5, `${kind}: making an array longer writes nothing`);
    assert.deepEqual(seen, {
      throwing: { appended: 0, kept: false, past: null, threw: 5 },
      swallowing: { appended: 0, kept: false, past: 'HARM', threw: 0 },
      'pass-through': { appended: 1, kept: true, past: undefined, threw: 0 },
    }[kind], kind);
  }
  // … and they are all taken off again.
  assert.equal(untouched(), before);
  assert.equal(0 in [] || 0 in {} || INDICES - 1 in {}, false);
});

/* -------------------------------------------------------------------------- */
/* The recorded cases, replayed on the hostile page                           */
/* -------------------------------------------------------------------------- */

const text = (v) => JSON.stringify(encode(v));
const json = (v) => JSON.stringify(v);
const NOTHING_SELECTED = { matches: false, evaluate: [], apply: { ok: true, changed: false, count: 0, error: null, rootIsDoc: true } };

/** The names an expression writes into documents: the page has a setter waiting for each. */
function namesWritten(expr) {
  const names = [];
  for (const match of expr.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)) names.push(match[1]);
  return names;
}

/** The method a `=call(…)` names: the one thing the rule has the module call. */
function methodCalled(group) {
  if (group.compiled.action !== 'call') return null;
  try {
    const operand = JSON.parse(group.expr.slice(group.expr.indexOf('=call(') + 6, -1));
    return Array.isArray(operand) && typeof operand[1] === 'string' ? operand[1] : null;
  } catch {
    return null;
  }
}

/**
 * What the page would know of a document: the names of its members at every
 * depth, and whether one of its arrays has a hole. Nothing is read that
 * would run a getter.
 */
const surveys = new Map();
function survey(docName) {
  if (surveys.has(docName)) return surveys.get(docName);
  const found = { names: new Set(), holes: false };
  const seen = new Set();
  const pending = [buildDoc(DOCS[docName])];
  while (pending.length !== 0) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const keys = Object.keys(value);
    if (Array.isArray(value)) {
      if (keys.length < value.length) found.holes = true;
    } else {
      for (const key of keys) found.names.add(key);
    }
    for (const key of keys) {
      const member = describe(value, key);
      if (hasOwn(member, 'value')) pending.push(member.value);
    }
  }
  surveys.set(docName, found);
  return found;
}

/**
 * Replay recorded expressions on the hostile page, with accessors of
 * `indexKind` under the array indices or, for null, without. Everything this
 * file needs is prepared before the page moves in and judged after it has
 * gone; in between there are only the calls into the module, and the keeping
 * of what they returned. Returns how many runs were replayed and how many
 * were left out.
 *
 * Where the indices have accessors there are two things the language itself
 * runs them for, and the recorded result is then not what comes out. A
 * document with a hole in an array is left out: reading the hole is answered
 * by the prototypes. And unless the accessors carry the write out, a
 * `=call(…)` is replayed for what is noted and not for what it leaves behind:
 * that is the page's own method, appending to the page's own array.
 */
function replay(groups, failures, indexKind = null) {
  const prepared = [];
  const extra = new Set();
  const counts = { replayed: 0, leftOut: 0 };
  for (const group of groups) {
    const acting = group.compiled.ok && group.compiled.action !== 'remove';
    const runs = [];
    for (const run of group.compiled.ok ? group.runs : [{ doc: 'small', refusedSample: true }]) {
      if (run.lite) continue; // the six-figure documents: the corpus test has them
      const known = survey(run.doc);
      if (indexKind !== null && known.holes) {
        counts.leftOut += 1;
        continue;
      }
      counts.replayed += 1;
      const want = run.none ? NOTHING_SELECTED : run;
      for (const name of known.names) extra.add(name);
      if (acting && run.refusedSample !== true) {
        for (const location of want.evaluate.slice(0, 8)) for (const id of idsOf(location)) extra.add(id);
      }
      runs.push({
        name: run.doc, want, refusedSample: run.refusedSample === true,
        notesOnly: indexKind !== null && indexKind !== 'pass-through' && group.compiled.action === 'call',
        original: text(buildDoc(DOCS[run.doc])),
        d1: buildDoc(DOCS[run.doc]), d2: buildDoc(DOCS[run.doc]), d3: buildDoc(DOCS[run.doc]),
        m: undefined, e: undefined, r: undefined,
      });
    }
    prepared.push({
      group, runs, expr: group.expr, hasOptions: hasOwn(group, 'options'), options: group.options,
      compiled: undefined, notesFrom: 0, notesTo: 0,
    });
    for (const name of namesWritten(group.expr)) extra.add(name);
  }

  const taken = onHostilePage([...extra], indexKind, () => {
    for (let g = 0; g < prepared.length && notesTaken < ENOUGH_NOTES; g++) {
      const one = prepared[g];
      one.notesFrom = notesTaken;
      one.compiled = watched(() => (one.hasOptions ? compile(one.expr, one.options) : compile(one.expr)));
      for (let i = 0; i < one.runs.length; i++) {
        const run = one.runs[i];
        run.m = watched(() => one.compiled.matches(run.d1));
        run.e = watched(() => one.compiled.evaluate(run.d2));
        run.r = watched(() => one.compiled.apply(run.d3));
      }
      one.notesTo = notesTaken;
    }
  });

  for (const { group, runs, expr, compiled, notesFrom, notesTo } of prepared) {
    const fail = (message) => failures.push(`[${group.id}] compile(${json(expr)}${hasOwn(group, 'options') ? `, ${json(group.options)}` : ''})\n  ${message}`);
    if (compiled === undefined) {
      fail(`not replayed: by then the page had been run ${ENOUGH_NOTES} times`);
      continue;
    }

    // Nothing of the page's was used, but for the method a `=call(…)` names.
    const method = methodCalled(group);
    const strangers = taken.slice(notesFrom, notesTo).filter((label) => method === null || !label.endsWith(`.prototype.${method}`));
    if (strangers.length !== 0) fail(`the module used what the page had replaced: ${json([...new Set(strangers)].slice(0, 12))}`);

    const got = { ok: compiled.ok, error: compiled.error, action: compiled.action, hasAction: compiled.hasAction };
    if (json(got) !== json(group.compiled)) fail(`expected ${json(group.compiled)}\n  got      ${json(got)}`);
    if (!Object.isFrozen(compiled) || compiled.expr !== expr) fail('the compiled object must be frozen and carry the expression');
    for (const run of runs) {
      if (run.notesOnly) continue;
      const where = `on document "${run.name}": `;
      const r = run.r;
      const summary = { ok: r.ok, changed: r.changed, count: r.count, error: r.error, rootIsDoc: Object.is(r.root, run.d3) };
      if (run.refusedSample) {
        const wantRefused = json({ m: false, e: [], r: { ok: false, changed: false, count: 0, error: group.compiled.error, rootIsDoc: true } });
        if (json({ m: run.m, e: run.e, r: summary }) !== wantRefused || text(run.d3) !== run.original) fail(`${where}a refused expression must do nothing`);
        continue;
      }
      const want = run.want;
      if (run.m !== want.matches) fail(`${where}matches() expected ${want.matches}, got ${json(run.m)}`);
      if (json(run.e) !== json(want.evaluate)) fail(`${where}evaluate() expected ${json(want.evaluate)}\n  got ${json(run.e)}`);
      if (text(run.d1) !== run.original || text(run.d2) !== run.original) fail(`${where}matches() or evaluate() changed the document`);
      const wantSummary = { ok: want.apply.ok, changed: want.apply.changed, count: want.apply.count, error: want.apply.error, rootIsDoc: want.apply.rootIsDoc };
      if (json(summary) !== json(wantSummary)) {
        fail(`${where}apply() expected ${json(wantSummary)}\n  got ${json(summary)}`);
        continue;
      }
      if (!want.apply.rootIsDoc && text(r.root) !== json(want.apply.root)) fail(`${where}apply().root expected ${json(want.apply.root)}, got ${text(r.root)}`);
      const wantAfter = hasOwn(want.apply, 'docAfter') ? json(want.apply.docAfter) : run.original;
      if (text(run.d3) !== wantAfter) fail(`${where}after apply() the document was expected to be ${wantAfter}\n  and is ${text(run.d3)}`);
    }
  }
  return counts;
}

const differences = (failures) => `${failures.length} differences. The first ${Math.min(5, failures.length)}:\n\n${failures.slice(0, 5).join('\n\n')}\n`;
const prototypesBefore = untouched();

for (const section of [...new Set(GROUPS.map((g) => g.section))]) {
  const groups = GROUPS.filter((g) => g.section === section);
  void test(`on a hostile page: recorded ${section} (${groups.length} expressions) give the recorded results, and nothing of the page's is used`, () => {
    const failures = [];
    replay(groups, failures);
    assert.equal(failures.length, 0, differences(failures));
    assert.equal(untouched(), prototypesBefore, 'no case may leave anything on a prototype');
  });
}

for (const kind of INDEX_KINDS) {
  void test(`on a hostile page with ${kind} accessors under the array indices: the ${GROUPS.length} recorded expressions give the recorded results, and no accessor is run`, () => {
    const failures = [];
    const counts = replay(GROUPS, failures, kind);
    assert.equal(failures.length, 0, differences(failures));
    assert.equal(untouched(), prototypesBefore, 'no case may leave anything on a prototype');
    assert.ok(counts.leftOut * 20 < counts.replayed, `${counts.leftOut} runs were left out, ${counts.replayed} replayed`);
  });
}

void test('on a hostile page: the reader does not look past the end of an expression, wherever the expression ends', () => {
  // Every recorded expression, and a few that end in the middle of an escape,
  // cut off after each of its characters. One place past the end of a text is
  // an index the text does not have, and the page has an accessor there.
  const whole = [...GROUPS.map((g) => g.expr), '["a\\"b"]', "['a\\'b']", './a\\/b/', '[?.a=/b\\/c/i]', "[?.a=='x\\'y' ]", '.a=repl({"regex":"\\\\d"})', '{1,2};$.a{-}', '..[-];$', '.a+={"b":1}'];
  const texts = [...new Set(whole.filter((expr) => expr.length <= 120).flatMap((expr) => Array.from({ length: expr.length + 1 }, (_, n) => expr.slice(0, n))))];
  const answer = (compiled) => `${compiled.ok} ${compiled.error} ${compiled.action}`;
  const clean = texts.map((expr) => answer(compile(expr)));
  for (const kind of INDEX_KINDS) {
    const got = texts.map(() => '');
    const taken = onHostilePage([], kind, () => {
      for (let t = 0; t < texts.length && notesTaken < ENOUGH_NOTES; t++) got[t] = watched(() => answer(compile(texts[t])));
    });
    assert.deepEqual([...new Set(taken)].slice(0, 5), [], kind);
    const differing = texts.findIndex((_, t) => got[t] !== clean[t]);
    assert.equal(differing, -1, `${kind}: compile(${JSON.stringify(texts[differing])}) answers ${got[differing]}, and ${clean[differing]} on a page that has done nothing`);
  }
  assert.ok(texts.length > 40000, `${texts.length} texts`);
});

/* -------------------------------------------------------------------------- */
/* The same, case by case, for what the module is written around              */
/* -------------------------------------------------------------------------- */

/** One use of the module on the hostile page: what it returned, and what was noted. */
function hostile(extraNames, use, indexKind = null) {
  let result;
  const taken = onHostilePage(extraNames, indexKind, () => { result = watched(use); });
  return { result, notes: taken };
}

void test('on a hostile page: a value is written as text without asking its prototype', () => {
  const doc = { list: [1, [2, null, undefined, 'x'], { k: 1 }], plain: { a: 1 }, none: Object.create(null), n: 10 };
  const exprs = ['[?.list^="1,2,,,x,[object"]', '[?.list=/^1,2,,,x,\\[object Object\\]$/]', '[?.plain*="object Object"]', '[?.none^="[object"]', '[?.list>"1"]', '[?.n^="1"]'];
  const { result, notes: taken } = hostile([], () => {
    const answers = [];
    for (let i = 0; i < exprs.length; i++) answers[i] = compile(exprs[i]).matches(doc);
    return answers;
  });
  assert.deepEqual(result, exprs.map(() => true));
  assert.deepEqual(taken, []);
  // An array that holds itself is written as the language writes it: the inner one as nothing.
  const loop = [1];
  loop.push(loop, 2);
  assert.equal(`${loop}`, '1,,2');
  assert.equal(compile('[?.loop=="x"]').matches({ loop }), false);
  assert.equal(compile('[?.loop=/^1,,2$/]').matches({ loop }), true);
});

void test('on a hostile page: =repl() rewrites with the expression\'s own exec and flags', () => {
  for (const { expr, before, after } of REPL_CASES) {
    const compiled = compile(expr);
    const docs = [{ s: before }, { s: before }];
    const { result, notes: taken } = hostile(['regex', 'flags', 'pattern', 'replacement'], () => [compiled.apply(docs[0]).changed, compiled.apply(docs[1]).changed]);
    assert.deepEqual(result, [true, true], expr);
    assert.deepEqual(docs, [{ s: after }, { s: after }], `${expr}: what the language answers, and the same on every use (a sticky expression keeps no place)`);
    assert.deepEqual(taken, [], expr);
  }
});

void test('on a hostile page: ${now} is the clock taken when the module loaded', () => {
  const compiled = compile('.t="${now}"');
  const doc = { t: '' };
  const { notes: taken } = hostile([], () => compiled.apply(doc));
  assert.equal(doc.t, String(FIXED_NOW));
  assert.deepEqual(taken, []);
});

void test('on a hostile page: what += and = write is created on the document, past any setter the page left for the name or the index', () => {
  const names = ['clientScreen', 'nested', 'deep', 'k', 'added', 'fresh', 'inner', 'kept'];
  for (const kind of [null, ...INDEX_KINDS]) {
    const merge = compile('.ctx+={"clientScreen":"CHANNEL","nested":{"deep":[1,{"k":2}]}}', { mergeMode: 'deep' });
    const append = compile('.list+=[{"added":true},2]');
    const assign = compile('.v={"fresh":{"inner":[1,[2]]}}');
    const doc = { ctx: { nested: { kept: 1 } }, list: [0], v: 0 };
    const { result, notes: taken } = hostile(names, () => merge.apply(doc).count + append.apply(doc).count + assign.apply(doc).count, kind);
    assert.equal(result, 3, kind);
    assert.deepEqual(doc, { ctx: { nested: { kept: 1, deep: [1, { k: 2 }] }, clientScreen: 'CHANNEL' }, list: [0, { added: true }, 2], v: { fresh: { inner: [1, [2]] } } }, kind);
    assert.equal(hasOwn(doc.ctx, 'clientScreen') && hasOwn(doc.list, 2), true, kind);
    assert.deepEqual(taken, [], kind);
  }
});

void test('on a hostile page: the arrays evaluate() hands out, and those apply() sorts out, are made without an index being assigned', () => {
  // Paths longer and shorter than the module has room for at once, more of
  // them than that, and removals that come out of order, twice over.
  let deep = { leaf: 1 };
  for (let i = 0; i < 40; i++) deep = { in: deep };
  const wide = () => ({ items: Array.from({ length: 100 }, (_, i) => ({ v: i, w: [i, i] })), deep });
  const want = {
    leaf: [['deep', ...Array.from({ length: 40 }, () => 'in'), 'leaf']],
    wide: Array.from({ length: 100 }, (_, i) => ['items', i, 'v']),
    root: [[]],
    kept: Array.from({ length: 100 }, (_, i) => i).filter((i) => ![99, 3, 50, 0].includes(i)),
  };
  for (const kind of INDEX_KINDS) {
    const leaf = compile('.deep..leaf');
    const each = compile('.items[*].v');
    const root = compile('$');
    const cut = compile('.items[99,3,50,3,0,99]');
    const twice = compile('..items..w[0,0,1]="x"');
    const docs = { read: wide(), cut: wide(), twice: wide() };
    const got = { leaf: null, wide: null, root: null, cut: null, twice: null };
    const { notes: taken } = hostile([], () => {
      got.leaf = leaf.evaluate(docs.read);
      got.wide = each.evaluate(docs.read);
      got.root = root.evaluate(docs.read);
      got.cut = cut.apply(docs.cut).count;
      got.twice = twice.apply(docs.twice).count;
    }, kind);
    assert.deepEqual(taken, [], kind);
    assert.deepEqual([got.leaf, got.wide, got.root], [want.leaf, want.wide, want.root], kind);
    assert.equal(Object.keys(got.leaf[0]).length === 42 && Object.keys(got.wide).length === 100 && Array.isArray(got.root[0]), true, kind);
    assert.deepEqual([got.cut, docs.cut.items.map((item) => item.v)], [4, want.kept], kind);
    assert.deepEqual([got.twice, docs.twice.items[7].w], [200, ['x', 'x']], kind);
  }
});

void test('the arrays evaluate() hands out are the same arrays whichever way they had to be made: sizes on both sides of the room the module has at once', () => {
  // Up to thirty-two places an array is cut from one that has them; beyond
  // that it is made another way. A path of each length, and as many results.
  const sizes = [0, 1, 30, 31, 32, 33, 34, 35, 64, 65];
  const docs = sizes.map((size) => {
    let chain = { leaf: 1 };
    for (let i = 1; i < size; i++) chain = { in: chain };
    return { chain, items: Array.from({ length: size }, (_, i) => i * 2) };
  });
  const want = sizes.map((size) => ({
    path: size === 0 ? [['chain']] : [['chain', ...Array.from({ length: size - 1 }, () => 'in'), 'leaf']],
    results: Array.from({ length: size }, (_, i) => ['items', i]),
  }));
  const leaf = compile('.chain..leaf');
  const chainItself = compile('.chain');
  const each = compile('.items[*]');
  const sound = (list) => Array.isArray(list) && Object.getPrototypeOf(list) === Array.prototype && Object.keys(list).length === list.length;
  for (const kind of [null, ...INDEX_KINDS]) {
    const got = sizes.map(() => ({ path: null, results: null }));
    const { notes: taken } = hostile([], () => {
      for (let i = 0; i < sizes.length; i++) {
        got[i].path = sizes[i] === 0 ? chainItself.evaluate(docs[i]) : leaf.evaluate(docs[i]);
        got[i].results = each.evaluate(docs[i]);
      }
    }, kind);
    assert.deepEqual(taken, [], kind);
    assert.deepEqual(got, want, kind);
    for (let i = 0; i < sizes.length; i++) {
      assert.equal(sound(got[i].results) && got[i].results.every(sound) && got[i].path.every(sound), true, `${kind}: ${sizes[i]} places`);
      assert.equal(got[i].path[0].length, sizes[i] + 1, `${kind}: a path of ${sizes[i] + 1}`);
    }
  }
});

void test('a location whose container an earlier turn has moved is judged by the container as it is at its turn', () => {
  // Every location below the root, the last one selected first, and each
  // turn takes the first element out of the array the location is in. By a
  // location's turn its index may hold another value, or none.
  const doc = [[1], [2, 3]];
  const done = compile('..[?@!="zz"]=call(["${obj}","shift"])').apply(doc);
  assert.deepEqual([done.ok, done.count, done.error, doc], [true, 5, null, []]);
});

void test('a removal finds the array a location is in the same way whether or not the location before it was in the same array', () => {
  // The module goes by the array of the hit before where it can, and looks the array up where it cannot.
  const doc = () => ({ a: [1, 2, 3], b: [4, 5, 6], c: { d: 7 } });
  const cases = [
    ['["a","b","a","b"][0]', 2, { a: [2, 3], b: [5, 6], c: { d: 7 } }], // turn and turn about
    ['["a","a","b","b"][0]', 2, { a: [2, 3], b: [5, 6], c: { d: 7 } }], // one array, then the other
    ['["a","b","a"][2,0]', 4, { a: [2], b: [5], c: { d: 7 } }],
    ['["b","a","b","a","b"][1,1]', 2, { a: [1, 3], b: [4, 6], c: { d: 7 } }],
    ['["a","c","b","c","a"][*]', 7, { a: [], b: [], c: {} }], // an object between them
    ['..[-1,0]', 4, { a: [2], b: [5], c: { d: 7 } }],
  ];
  for (const [expr, count, after] of cases) {
    const target = doc();
    const done = compile(expr).apply(target);
    assert.deepEqual([done.ok, done.count, done.error, target], [true, count, null, after], expr);
  }
});

void test('on a hostile page: settings the caller did not make are not read off Object.prototype', () => {
  const doc = () => ({ a: { b: 1, c: { d: 2 } }, list: [{ e: 1 }] });
  const { result, notes: taken } = hostile([], () => {
    const plain = compile('.a[?.b]', {}); // v2 inherited would select among the members
    const search = compile('..d', { limits: {} }); // limits inherited would leave no budget
    const merged = compile('.a+={"c":{"x":1}}', {}); // mergeMode inherited would merge deeply
    const called = compile('.list=call(["${val}","reverse"])', {}); // allowCall inherited would refuse
    const target = doc();
    merged.apply(target);
    return [plain.evaluate(doc()), search.evaluate(doc()), target.a.c, called.ok];
  });
  assert.deepEqual(result, [[['a']], [['a', 'c', 'd']], { x: 1 }, true]);
  assert.deepEqual(taken, []);
});

void test('on a hostile page: =call() calls the page\'s method, which is what the rule asks for, and nothing besides', () => {
  const compiled = compile('.list=call(["${val}","sort"])');
  const doc = { list: [3, 1, 2] };
  const { result, notes: taken } = hostile([], () => compiled.apply(doc));
  assert.equal(result.count, 1);
  assert.deepEqual(doc.list, [1, 2, 3]);
  assert.deepEqual(taken, ['Array.prototype.sort']);
  // The arguments are handed over without an array of the module's being filled for them.
  for (const kind of INDEX_KINDS) {
    const joined = compile('.list=call(["${val}","join","-"])');
    const told = { list: ['a', 'b'], said: '' };
    define(told.list, 'join', { __proto__: null, value(between) { told.said = `${this[0]}${between}${this[1]}${arguments.length}`; } });
    const { result: made, notes: then } = hostile([], () => joined.apply(told).count, kind);
    assert.deepEqual([made, told.said, then], [1, 'a-b1', []], kind);
  }
});

void test('on a hostile page: a document that runs code when it is read is the page\'s own doing, and is contained', () => {
  let reads = 0;
  const doc = { a: 1 };
  Object.defineProperty(doc, 'watched', { enumerable: true, get() { reads += 1; return [].concat([reads]); } });
  Object.defineProperty(doc, 'boom', { enumerable: true, get() { throw new Error('no'); } });
  const found = compile('.watched[0]');
  const search = compile('..zz=1');
  const { result, notes: taken } = hostile([], () => [found.matches(doc), search.matches(doc), search.apply(doc).error]);
  assert.deepEqual(result, [true, false, 'apply-failed']);
  assert.equal(reads > 0, true);
  // What the getter itself called is noted: it ran while the module was reading the document.
  assert.deepEqual([...new Set(taken)], ['Array.prototype.concat']);
});

void test('a member that is not there is left to the language: a hole in an array of the document\'s is read and written through the array\'s prototypes', () => {
  // `[*]` looks at every index below the length, and the second is not
  // there. The language answers for it from `Array.prototype`, where this
  // page has an accessor: it is run, and handed the document's own array.
  const holed = () => {
    const list = ['a', 'b', 'c'];
    delete list[1];
    return { list };
  };
  const handed = { reads: 0, writes: 0, strangers: 0 };
  const got = { found: null, readsToFind: 0, closed: 0, writesToClose: 0, assigned: 0, writesToAssign: 0, defined: true, readsOnFull: 0, writesOnFull: 0 };
  let doc = holed();
  // Nothing of this file's own is done with an array while the accessor is there.
  define(Array.prototype, 1, {
    __proto__: null,
    configurable: true,
    get() { handed.reads += 1; if (this !== doc.list) handed.strangers += 1; return 'PAGE'; },
    set() { handed.writes += 1; if (this !== doc.list) handed.strangers += 1; },
  });
  try {
    got.found = compile('.list[*]=/PAGE/').evaluate(doc);
    got.readsToFind = handed.reads;
    // Closing the array up after a removal assigns to the place the hole is.
    doc = holed();
    got.closed = compile('.list[0]').apply(doc).count;
    got.writesToClose = handed.writes;
    // So does assigning to the hole itself: what an array has by its length is assigned to, not defined.
    doc = holed();
    got.assigned = compile('.list[1]="x"').apply(doc).count;
    got.writesToAssign = handed.writes;
    got.defined = hasOwn(doc.list, 1);
    // An array without holes never gets there, whatever is done to it.
    handed.reads = 0;
    handed.writes = 0;
    doc = { list: ['a', 'b', 'c', 'd'] };
    const full = ['.list[*]=/PAGE/', '..zz', '.list[?@=="b"]', '[?.list*="b"]', '.list[1]="y"', '.list[0]', '.list+=["z"]', '.list[*]=/./'];
    for (let i = 0; i < full.length; i++) {
      const compiled = compile(full[i]);
      compiled.evaluate(doc);
      compiled.apply(doc);
    }
    got.readsOnFull = handed.reads;
    got.writesOnFull = handed.writes;
  } finally {
    delete Array.prototype[1];
  }
  assert.deepEqual(got, { found: [['list', 1]], readsToFind: 1, closed: 1, writesToClose: 1, assigned: 1, writesToAssign: 2, defined: false, readsOnFull: 0, writesOnFull: 0 });
  assert.equal(handed.strangers, 0, 'the accessor is handed the document\'s array and nothing else');
  assert.deepEqual(doc, { list: [] });
});

void test('a member that is not there is left to the language: so is one the document took away, or only claimed to have, after it was listed', () => {
  // Three documents that are not what they said they were by the time the
  // module comes to read or write a member. Each time the language answers
  // from a prototype, where this page has an accessor: it is run, and handed
  // the document's own container and nothing else.
  const handed = { gets: 0, sets: 0, strangers: 0 };
  let container = null;
  const page = () => ({
    __proto__: null,
    configurable: true,
    get() { handed.gets += 1; if (this !== container) handed.strangers += 1; return 'PAGE'; },
    set() { handed.sets += 1; if (this !== container) handed.strangers += 1; },
  });
  const got = {
    deleted: null, deletedGets: 0, unmadeSets: 0, unmadeOwn: true,
    shortened: null, shortenedGets: 0,
    claimed: null, claimedGets: 0, written: 0, writtenSets: 0,
    plainGets: 0, plainSets: 0,
  };
  // Nothing of this file's own is done with an array, or with these two names, while the accessors are there.
  define(Object.prototype, 'gone', page());
  define(Object.prototype, 'ghost', page());
  define(Array.prototype, 1, page());
  try {
    // An accessor of the document deletes a member that has been listed and not yet read.
    container = {};
    define(container, 'first', { __proto__: null, enumerable: true, configurable: true, get() { delete this.gone; return 1; } });
    define(container, 'gone', { __proto__: null, value: 2, writable: true, enumerable: true, configurable: true });
    got.deleted = compile('.*=/PAGE/').evaluate(container);
    got.deletedGets = handed.gets;
    // An accessor deletes itself the second time it is read: it is read when it is selected and again at its
    // turn, and the new value is then assigned to a member that is gone.
    let reads = 0;
    container = {};
    define(container, 'gone', { __proto__: null, enumerable: true, configurable: true, get() { reads += 1; if (reads === 2) delete this.gone; return 'old'; } });
    compile('.gone="new"').apply(container);
    got.unmadeSets = handed.sets;
    got.unmadeOwn = hasOwn(container, 'gone');
    // An accessor shortens an array whose length has been taken.
    handed.gets = 0;
    container = ['a', 'b', 'c'];
    define(container, 0, { __proto__: null, enumerable: true, configurable: true, get() { this.length = 1; return 'a'; } });
    got.shortened = compile('[*]=/PAGE/').evaluate(container);
    got.shortenedGets = handed.gets;
    // A proxy lists a name it does not have, and says it has it when asked.
    handed.gets = 0;
    handed.sets = 0;
    container = new Proxy({}, {
      __proto__: null,
      ownKeys() { return ['ghost']; },
      getOwnPropertyDescriptor(target, key) { return key === 'ghost' ? { __proto__: null, value: 1, writable: true, enumerable: true, configurable: true } : undefined; },
    });
    got.claimed = compile('.*=/PAGE/').evaluate(container);
    got.claimedGets = handed.gets;
    got.written = compile('.ghost="new"').apply(container).count;
    got.writtenSets = handed.sets;
    // A document that has what it lists never gets there, under the same names and the same index.
    handed.gets = 0;
    handed.sets = 0;
    container = { gone: 1, ghost: [1, 2, 3], other: { gone: 2 } };
    const plain = ['.*=/PAGE/', '..gone', '..ghost[*]=/PAGE/', '.gone="new"', '..ghost[1]=5', '..[?.gone]', '.ghost[0]', '..gone'];
    for (let i = 0; i < plain.length; i++) {
      const compiled = compile(plain[i]);
      compiled.evaluate(container);
      compiled.apply(container);
    }
    got.plainGets = handed.gets;
    got.plainSets = handed.sets;
  } finally {
    delete Object.prototype.gone;
    delete Object.prototype.ghost;
    delete Array.prototype[1];
  }
  assert.deepEqual(got, {
    deleted: [['gone']], deletedGets: 1, unmadeSets: 1, unmadeOwn: false,
    shortened: [[1]], shortenedGets: 1,
    claimed: [['ghost']], claimedGets: 1, written: 1, writtenSets: 1,
    plainGets: 0, plainSets: 0,
  });
  assert.equal(handed.strangers, 0, 'the accessor is handed the document\'s own container and nothing else');
});

void test('a location named like something every object inherits is remembered like any other', () => {
  // Each name is listed twice, so every location is selected twice, and the
  // module has to know which ones it has written to already. A memory that
  // is an object of the ordinary kind knows `toString` before it is told.
  const names = ownKeys(Object.prototype).filter((key) => typeof key === 'string' && !isProtoPollutionKey(key) && /^[A-Za-z_]\w*$/.test(key));
  const doc = () => {
    const made = {};
    for (const name of names) define(made, name, { value: { toString: 1, valueOf: 2, other: 3 }, writable: true, enumerable: true, configurable: true });
    return made;
  };
  const before = json(ownKeys(Object.prototype.toString).map(String));
  const compiled = compile(`..[${names.join(',')},${names.join(',')}]="x"`);
  assert.equal(names.length >= 10 && compiled.ok, true);
  for (const kind of [null, ...INDEX_KINDS]) {
    const docs = [doc(), doc()];
    const { result, notes: taken } = hostile(names, () => compiled.apply(docs[0]).count + compiled.apply(docs[1]).count, kind);
    // Every member of the root, and `toString` and `valueOf` in each of them: once each, on both documents.
    assert.equal(result, 2 * 3 * names.length, kind);
    assert.deepEqual(docs[1], Object.fromEntries(names.map((name) => [name, 'x'])), kind);
    assert.deepEqual(taken, [], kind);
  }
  assert.equal(json(ownKeys(Object.prototype.toString).map(String)), before);
});

void test('no expression and no document reaches a prototype', () => {
  const before = untouched();
  const doc = () => JSON.parse('{"a":{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}},"k":1},"list":[{"__proto__":{"x":1}}]}');
  const exprs = [
    '..*={"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
    '.a+={"__proto__":{"polluted":true},"ok":{"constructor":{"prototype":{"polluted":true}}}}',
    '.list+=[{"__proto__":{"polluted":true}}]',
    '..*=call(["${obj}","__defineGetter__","polluted","${val}"])',
    '.a=call(["${val}","constructor"])',
    '.a=call(["${val}","__proto__"])',
    '..k=call([{"__proto__":{"polluted":true}},"hasOwnProperty","polluted"])',
    '..*', '..[?.polluted]', '.a.*', '.a{-}', '..polluted', '..polluted=1',
  ];
  for (const expr of exprs) {
    for (const options of [undefined, { mergeMode: 'deep' }, { v2: true }]) {
      const compiled = compile(expr, options);
      const target = doc();
      compiled.matches(target);
      for (const location of compiled.evaluate(target)) assert.equal(location.some(isProtoPollutionKey), false, `${expr} selected ${JSON.stringify(location)}`);
      compiled.apply(target);
      assert.equal(({}).polluted, undefined, expr);
      assert.equal([].polluted, undefined, expr);
      assert.equal(Object.polluted, undefined, expr);
    }
  }
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    for (const expr of [`.${name}`, `..${name}`, `["${name}"]`, `['${name}']`, `[${name}]`, `.a[0,"${name}"]`, `[?.${name}]`, `[?!.a.${name}]`, `.a;$.${name}`, `v2:["${name}"]`]) {
      assert.equal(compile(expr).error, 'proto-key', expr);
    }
  }
  assert.equal(untouched(), before);
});

/* -------------------------------------------------------------------------- */
/* Searches inside searches                                                   */
/* -------------------------------------------------------------------------- */

// Not a matter of a hostile page. A search keeps an account of the containers
// it is inside of, so as not to go into one of them again. A search that runs
// while another is under way, in a filter or as a later `..` of the same
// path, goes by that same account: it stays out of what the other is inside
// of, the container the other has just come to included. It may start at one
// of them, and that one it searches. Only an inner path that starts from the
// root keeps an account of its own. The module has room for the first
// thirty-two open containers in one place and keeps the rest in another, so
// what is tested here is tested on documents that are shallower than that,
// deeper, and just at the line.

/**
 * `depth` objects one inside the other under `next`, each with a `k`. `hold`
 * is handed the innermost and all of them, the outermost first, and puts on
 * the innermost what the test is about.
 */
function nested(depth, hold) {
  const levels = [];
  for (let i = depth - 1; i >= 0; i--) levels.unshift(levels.length === 0 ? { k: i } : { next: levels[0], k: i });
  hold(levels[depth - 1], levels);
  return levels[0];
}
const DEPTHS = [5, 12, 13, 31, 32, 33, 34, 35, 36, 40, 64, 100, 200];

/** Every location below `value`, in document order, as a walk finds them that goes into no container it is already inside of. */
function below(value, trail = [], inside = []) {
  const found = [];
  if (value === null || typeof value !== 'object' || inside.includes(value)) return found;
  for (const key of Object.keys(value)) {
    const member = Array.isArray(value) ? Number(key) : key;
    found.push([...trail, member], ...below(value[key], [...trail, member], [...inside, value]));
  }
  return found;
}

void test('a search that starts at a container the search around it is inside of leaves that container in the account when it ends', () => {
  // The innermost object holds, under `up`, one of the objects it is inside
  // of. After `..` the filter has that one as a candidate, and the search in
  // the filter starts there. When it ends, the search around it is still
  // inside that object, and must not walk into it: it would go round until
  // the depth limit ended the run.
  for (const depth of DEPTHS) {
    const backs = new Set([depth - 2, depth - 3, depth >> 1, 0, 30, 31, 32, 33].filter((at) => at >= 0 && at <= depth - 2));
    for (const back of backs) {
      const doc = () => nested(depth, (innermost, levels) => { innermost.up = levels[back]; });
      for (const expr of ['..[?..zz]', '..[?@..zz].k', '..[?..zz;$.k]', '..up[?..zz]', '..[?..zz]..k', '..up..zz', '..up..[?..zz]', 'v2:..[?@..zz]']) {
        const compiled = compile(expr);
        const where = `${expr} on ${depth} objects, the innermost leading back to the one ${back} below the top`;
        assert.equal(compiled.matches(doc()), false, where);
        assert.deepEqual(compiled.evaluate(doc()), [], where);
        const done = compiled.apply(doc());
        assert.deepEqual([done.ok, done.changed, done.count, done.error], [true, false, 0, null], where);
      }
      // What is there is found, each location once, and the way back is a location like any other.
      assert.deepEqual(compile('..[?$]').evaluate(doc()), below(doc()), `${depth} objects, back to ${back}`);
      assert.equal(compile('..k').evaluate(doc()).length, depth, `${depth} objects, back to ${back}`);
    }
  }
});

void test('a later search of the same path that starts at such a container finds the same on either side of the thirty-second place', () => {
  // The innermost object holds its parent and its grandparent in a list, and
  // `..k` is applied to each. Each has a `k` of its own, and that is found.
  // Below the parent is the innermost object, where the list was found, and
  // below the grandparent is the parent: the search around is inside both,
  // and neither is gone into. If the search from the parent had taken the
  // parent out of the account when it ended, the one from the grandparent
  // would walk on into it, and find its `k` again by a way that goes through
  // it twice.
  const compiled = compile('..list[*]..k');
  for (const depth of DEPTHS) {
    const doc = () => nested(depth, (innermost, levels) => { innermost.list = [levels[depth - 2], levels[depth - 3]]; });
    const down = Array.from({ length: depth - 1 }, () => 'next');
    assert.deepEqual(compiled.evaluate(doc()), [[...down, 'list', 0, 'k'], [...down, 'list', 1, 'k']], `${depth} objects`);
    const done = compiled.apply(doc());
    assert.deepEqual([done.ok, done.count, done.error], [true, 2, null], `${depth} objects`);
  }
});

void test('a search started from what a selector picked at a container stays out of that container as well', () => {
  // A container a search has come to is in the account before the selector
  // is applied there: what the selector picks is picked inside it, and a
  // search that goes on from there would otherwise walk back into it.
  //
  // The innermost object holds its parent in a list. `..k` from the parent
  // finds the parent's `k`; below the parent is the innermost object, on
  // which the list was found, and that is where it stops.
  const small = { next: { next: { k: 2 }, k: 1 }, k: 0 };
  small.next.next.list = [small.next];
  assert.deepEqual(compile('..list[*]..k').evaluate(small), [['next', 'next', 'list', 0, 'k']]);
  for (const depth of DEPTHS) {
    const down = Array.from({ length: depth - 1 }, () => 'next');
    const where = `${depth} objects`;
    const listed = () => nested(depth, (innermost, levels) => { innermost.list = [levels[depth - 2]]; });
    assert.deepEqual(compile('..list[*]..k').evaluate(listed()), [[...down, 'list', 0, 'k']], where);
    const done = compile('..list[*]..k').apply(listed());
    assert.deepEqual([done.ok, done.count, done.error], [true, 1, null], where);
    // The same by a name, by a filter, and where the way leads to the object itself.
    const held = () => nested(depth, (innermost, levels) => {
      innermost.up = levels[depth - 2];
      innermost.self = innermost;
    });
    assert.deepEqual(compile('..up..k').evaluate(held()), [[...down, 'up', 'k']], where);
    assert.deepEqual(compile('..self..k').evaluate(held()), [[...down, 'self', 'k']], where);
    assert.deepEqual(compile('..up[?..self]').evaluate(held()), [], where);
    assert.deepEqual(compile('..up[?..next]').evaluate(held()), [[...down, 'up']], where);
    // A search may start at a container the search around it is inside of, and that one is searched.
    assert.deepEqual(compile('..[?..self]').evaluate(held()).filter((location) => location.length >= depth), [[...down, 'self']], where);
  }
});

void test('a tile that leads back to itself is not searched through itself: what sits beside the renderer is not below it', () => {
  // `richItemRenderer.content.tile` is the tile, and on the second tile the
  // ad slot sits beside the renderer. From the renderer it can be reached
  // only by going back up into the tile the renderer was found on.
  const feed = (beside) => {
    const made = { items: [] };
    for (let id = 0; id < 3; id++) {
      const tile = { richItemRenderer: { content: { id } } };
      tile.richItemRenderer.content.tile = tile;
      made.items.push(tile);
    }
    if (beside) made.items[1].ad = { adSlotRenderer: { slotId: 'x' } };
    else made.items[1].richItemRenderer.content.adSlotRenderer = { slotId: 'x' };
    return made;
  };
  const rule = compile('..richItemRenderer[?@..adSlotRenderer]');
  for (const wrapped of [0, 1, 29, 30, 31, 32, 33, 34, 40, 100]) {
    const doc = (beside) => {
      let made = feed(beside);
      for (let i = 0; i < wrapped; i++) made = { in: made };
      return made;
    };
    const down = Array.from({ length: wrapped }, () => 'in');
    const where = `the feed ${wrapped} objects down`;
    assert.deepEqual(rule.evaluate(doc(true)), [], where);
    assert.equal(rule.matches(doc(true)), false, where);
    const done = rule.apply(doc(true));
    assert.deepEqual([done.ok, done.count, done.error], [true, 0, null], where);
    // Where the slot is below the renderer it is found, way back or no way back.
    assert.deepEqual(rule.evaluate(doc(false)), [[...down, 'items', 1, 'richItemRenderer']], where);
    // The tile itself has the slot below it, and a filter on the tiles says so.
    assert.deepEqual(compile('..items[?@..adSlotRenderer]').evaluate(doc(true)), [[...down, 'items', 1]], where);
  }
});

void test('what searches inside searches select does not depend on how deep in the document they are', () => {
  // One arrangement at the bottom of a chain: ways back to the parent, the
  // grandparent and the one above, and something to find. The chain above it
  // is made longer and longer. What is selected near the bottom has to stay
  // what it is, and what is selected level by level has to grow level by level.
  const bottomOf = (depth) => nested(depth, (innermost, levels) => {
    innermost.up = levels[depth - 4];
    innermost.list = [levels[depth - 2], levels[depth - 3]];
    innermost.deep = { items: [{ x: 1, back: innermost }, { y: [levels[depth - 2]] }] };
  });
  const exprs = [
    '..[?..zz]', '..[?@..zz].k', '..[?..zz;$.k]', 'v2:..[?@..zz]', '..k[?..zz]', '..next[?..zz]',
    '..list[*]..k', '..up..k', '..back..k', '..y[*]..k', '..list..list', '..up..up', '..back..back..x',
    '..list[?..x]', '..up[?..x]', '..back[?..x]', '..items[*][?..zz]', '..items[?..k]', '..y[?..x]',
    '..[?..x]', '..[?..up]', '..[?..y].k', '..[?..back;$.k]',
    '..[?$..zz]', '..up[?$..x]', '..list[*][?$..zz]', '..back[?$..y[?..x]]', '..[?$..x;$..zz]',
    '..x;$..list[*]..k', '..list[-]..k', '..up..k=1', '..list[*]..k="v"', '..[?..x].k=call(["${obj}","hasOwnProperty","k"])',
  ];
  const shapeOf = (location, depth) => {
    let down = 0;
    while (down < location.length && location[down] === 'next') down += 1;
    return { above: depth - 1 - down, rest: location.slice(down).join('.') };
  };
  const nearBottom = (locations, depth) => locations.map((one) => shapeOf(one, depth)).filter((one) => one.above <= 6).map((one) => `${one.above}:${one.rest}`);
  const limits = { maxNodes: 10000000 };
  for (const expr of exprs) {
    const compiled = compile(expr, { limits });
    assert.equal(compiled.ok, true, expr);
    const at = (depth) => {
      const selected = compiled.evaluate(bottomOf(depth));
      const done = compiled.apply(bottomOf(depth));
      return { matches: compiled.matches(bottomOf(depth)), near: nearBottom(selected, depth), selected: selected.length, ok: done.ok, error: done.error, count: done.count };
    };
    const first = at(12);
    const second = at(13);
    assert.deepEqual([first.ok, first.error], [true, null], expr);
    for (const depth of DEPTHS.filter((one) => one > 13)) {
      const here = at(depth);
      const where = `${expr} on ${depth} objects`;
      assert.deepEqual([here.matches, here.ok, here.error], [first.matches, true, null], where);
      assert.deepEqual(here.near, first.near, where);
      assert.equal(here.selected, first.selected + (second.selected - first.selected) * (depth - 12), `${where}: how many are selected`);
      assert.equal(here.count, first.count + (second.count - first.count) * (depth - 12), `${where}: how many are acted on`);
    }
  }
});

void test('a search in a filter stays out of what the search around the filter is inside of: a tile that leads back to its feed is not searched through the feed', () => {
  // Every tile's `content.parent` is the feed itself, and only the second
  // tile has an ad slot. A search from the first tile that went up into the
  // feed would find the second tile's slot, and every tile would be selected.
  const feed = () => {
    const made = { items: [] };
    for (let id = 0; id < 3; id++) made.items.push({ richItemRenderer: { content: { parent: made, id } } });
    made.items[1].richItemRenderer.content.adSlotRenderer = { slotId: 'x' };
    return made;
  };
  const rule = compile('$..richItemRenderer[?@..adSlotRenderer]');
  for (const wrapped of [0, 1, 29, 30, 31, 32, 33, 34, 40, 100]) {
    // The same with the feed itself that many objects down, on either side of the line.
    for (const parentIsRoot of [false, true]) {
      const doc = () => {
        let made = feed();
        const tiles = made.items;
        for (let i = 0; i < wrapped; i++) made = { in: made };
        if (parentIsRoot) for (const tile of tiles) tile.richItemRenderer.content.parent = made;
        return { made, tiles };
      };
      const down = Array.from({ length: wrapped }, () => 'in');
      const where = `the feed ${wrapped} objects down, parent ${parentIsRoot ? 'the document' : 'the feed'}`;
      assert.deepEqual(rule.evaluate(doc().made), [[...down, 'items', 1, 'richItemRenderer']], where);
      assert.equal(rule.matches(doc().made), true, where);
      const { made, tiles } = doc();
      const done = rule.apply(made);
      assert.deepEqual([done.ok, done.count, done.error, tiles.map((tile) => Object.keys(tile).length)], [true, 1, null, [1, 0, 1]], where);
    }
  }
});

void test('an inner path from the root keeps an account of its own, and gives the other back as it was, on either side of the thirty-second place', () => {
  // A search from the root for every candidate is a walk of the whole document for each: the limit on work is put out of the way.
  const limits = { maxNodes: 100000000 };
  for (const depth of DEPTHS) {
    // Something to find from the root at the top and at the bottom, and a way back at the bottom.
    const doc = () => {
      const made = nested(depth, (innermost, levels) => {
        innermost.items = [{ x: 1 }];
        innermost.up = levels[Math.max(0, depth - 2)];
      });
      made.flag = 1;
      return made;
    };
    const down = Array.from({ length: depth - 1 }, () => 'next');
    const where = `${depth} objects`;
    // The search from the root finds the flag at the top from however far down, and the x at the bottom from the top.
    assert.deepEqual(compile('..items[?$..flag]').evaluate(doc()), [[...down, 'items', 0]], where);
    assert.deepEqual(compile('..items[?$..x]').evaluate(doc()), [[...down, 'items', 0]], where);
    assert.deepEqual(compile('.next[?$..x]').evaluate(doc()), [['next']], where);
    // Every candidate passes, and the search around goes on as if nothing had been searched meanwhile:
    // each location once, the way back a location like any other and not gone into.
    assert.deepEqual(compile('..[?$..flag]', { limits }).evaluate(doc()), below(doc()), where);
    // The same where the search from the root has a search of its own inside it, which starts at the way back.
    if (depth <= 100) assert.deepEqual(compile('..[?$..[?..x]]', { limits }).evaluate(doc()), below(doc()), where);
    // The inner search goes round its own cycle once and finds nothing; the run ends, and says so.
    const none = compile('..[?$..zz]', { limits }).apply(doc());
    assert.deepEqual([none.ok, none.count, none.error], [true, 0, null], where);
  }
});

void test('a search that sets out from the root inside a filter goes into what the search around it is inside of', () => {
  const doc = () => ({ a: { b: { items: [{ x: 1 }] }, flag: 1 }, z: 0 });
  const everywhere = [['a'], ['a', 'b'], ['a', 'b', 'items'], ['a', 'b', 'items', 0], ['a', 'b', 'items', 0, 'x'], ['a', 'flag'], ['z']];
  const cases = [
    ['..items[?$..flag]', [['a', 'b', 'items', 0]]],
    ['..items[?$.a.flag]', [['a', 'b', 'items', 0]]], // the same test, written without a search
    ['..[?$..flag]', everywhere],
    ['..[?$.a.flag]', everywhere],
    ['..items[?@.x;$..flag]', [['a', 'b', 'items', 0]]],
    ['v2:..items[?$..flag]', [['a', 'b', 'items', 0]]],
    ['..items[?$..nothing]', []],
    ['..b[?$..items[?$..flag]]', [['a', 'b']]],
  ];
  for (const [expr, want] of cases) assert.deepEqual(compile(expr).evaluate(doc()), want, expr);
  // Each search pays for its own walk: seven locations below the root for the one around, and seven again for every candidate.
  assert.equal(compile('..[?$..flag]', { limits: { maxNodes: 56 } }).evaluate(doc()).length, 7);
  assert.deepEqual(compile('..[?$..flag]', { limits: { maxNodes: 55 } }).evaluate(doc()), []);
  // The same where both are deeper in than the list of open containers has room for.
  let deep = { items: [{ x: 1 }] };
  for (let i = 0; i < 40; i++) deep = { in: deep };
  deep.flag = 1;
  const down = Array.from({ length: 40 }, () => 'in');
  assert.deepEqual(compile('..items[?$..flag]').evaluate(deep), [[...down, 'items', 0]]);
  assert.deepEqual(compile('..items[?$..x]').evaluate(deep), [[...down, 'items', 0]]);
  assert.deepEqual(compile('..x[?$..x]').evaluate(deep), []);
  // A cycle the inner search meets is its own to go round once, and leaves the outer one where it was.
  const round = doc();
  round.a.b.up = round;
  assert.deepEqual(compile('..items[?$..flag]').evaluate(round), [['a', 'b', 'items', 0]]);
  assert.deepEqual(compile('..x').evaluate(round), [['a', 'b', 'items', 0, 'x']]);
});

/* -------------------------------------------------------------------------- */
/* Documents made to be walked for ever                                       */
/* -------------------------------------------------------------------------- */

void test('one large object held in many places is paid for in every one of them', () => {
  const real = {};
  for (let i = 0; i < 20000; i++) real[`k${i}`] = i;
  let listed = 0;
  const big = new Proxy(real, {
    __proto__: null,
    ownKeys(target) {
      listed += 1;
      if (listed > 100) throw new Error('listed far too often'); // not waited for: it would be ten thousand times
      return ownKeys(target);
    },
  });
  const doc = Array.from({ length: 10000 }, () => big);
  // Two hundred million members, were each of them looked at. The limit is
  // 250,000, and the members of the thirteenth object take a run past it.
  for (const expr of ['[*][?.zz]', '[*]./^zz/', '[*].*=/zz/', '[?.*.zz]', '[*][?!.k0]', '..zz', 'v2:[*][?@.zz]']) {
    listed = 0;
    const compiled = compile(expr);
    assert.equal(compiled.matches(doc), false, expr);
    assert.ok(listed <= 13, `${expr}: the members were listed ${listed} times by matches()`);
    assert.equal(compiled.apply(doc).error, 'budget-exceeded', expr);
    assert.ok(listed <= 26, `${expr}: the members were listed ${listed} times`);
  }
  // Going straight to a member costs nothing, in however many places.
  listed = 0;
  assert.equal(compile('[*].k7').evaluate(doc).length, 10000);
  assert.equal(listed, 0);
});

void test('an array that claims a length it does not have is not walked from end to end', () => {
  const claimed = () => {
    const list = [1, 'x', 3];
    list.length = 4e9; // costs the page nothing
    return { list };
  };
  // Nothing here may take the time four thousand million steps take.
  for (const expr of ['.list[*]=/x/', '.list.*=/x/', '.list[]=/x/', '[?.list[*]=="x"]', '[?.list*="x"]', '[?.list=/x/]', '[?.list>"0"]', '.list[?@=="x"]', '..zz']) {
    const compiled = compile(expr);
    assert.equal(compiled.matches(claimed()), false, expr);
    assert.deepEqual(compiled.evaluate(claimed()), [], expr);
    const doc = claimed();
    assert.deepEqual(compiled.apply(doc), { ok: false, changed: false, count: 0, root: doc, error: 'budget-exceeded' }, expr);
  }
  // A wildcard does not set out on it whatever the limits are.
  const unlimited = { limits: { maxNodes: Number.MAX_SAFE_INTEGER, maxResults: Number.MAX_SAFE_INTEGER } };
  for (const expr of ['.list[*]=/x/', '.list.*=/x/', '.list[]=/x/', '.list[-]=/x/', '..[*]=/x/', '[?.list[*]=="x"]']) {
    const doc = claimed();
    assert.equal(compile(expr, unlimited).apply(doc).error, 'budget-exceeded', expr);
  }
  // An element is found by its index without a walk; removing it is one, and is refused before anything is removed.
  const remove = compile('.list[1,0]');
  const doc = claimed();
  assert.deepEqual(remove.evaluate(doc), [['list', 1], ['list', 0]]);
  assert.deepEqual(remove.apply(doc), { ok: false, changed: false, count: 0, root: doc, error: 'budget-exceeded' });
  assert.deepEqual([doc.list.length, doc.list[0], doc.list[1]], [4e9, 1, 'x']);
  // Writing to it, or adding to it, is no walk.
  assert.equal(compile('.list[1]="y"').apply(doc).count, 1);
  assert.equal(compile('.list+=[5]').apply(doc).count, 1);
  assert.deepEqual([doc.list[1], doc.list[4e9], doc.list.length], ['y', 5, 4e9 + 1]);
});

void test('an array that is as long as it says is walked as far as the limits allow, and closed up however long', () => {
  const long = (n) => ({ list: Array.from({ length: n }, (_, i) => i) });
  const beyond = JSON.parse(JSON.stringify(long(250001)));
  // Every element looked at is a unit of work: the default limits end the walk, wider ones do not.
  assert.deepEqual(compile('.list[*]=/^2500..$/').evaluate(beyond), []);
  assert.deepEqual(compile('.list[*]=/^2500..$/', { limits: { maxNodes: 250001 } }).evaluate(beyond), [['list', 250000]]);
  const removed = compile('.list[0,250000]').apply(beyond);
  assert.deepEqual([removed.ok, removed.count, beyond.list.length, beyond.list[0], beyond.list[249998]], [true, 2, 249999, 1, 249999]);
  // Written as text, an array is taken up to as many elements as a search may visit locations.
  assert.equal(compile('[?.list^="0,1,2,3"]').matches(long(250000)), true);
  assert.equal(compile('[?.list^="0,1,2,3"]').matches(long(250001)), false);
});

void test('many arrays with little in them are not closed up as if they were full', () => {
  // Closing an array up goes over every place after the first one removed,
  // and is not paid for as work. Each of these says it has 250,000 elements
  // and has two. Forty are enough to tell; the ten thousand that the limits
  // let one selector select would be 2,500 million places to go over.
  const sparse = (n) => ({ lists: Array.from({ length: n }, () => { const list = ['x']; list[249999] = 'y'; return list; }) });
  const first = compile('.lists[*][0]');
  const many = sparse(40);
  const refused = first.apply(many);
  assert.deepEqual([refused.ok, refused.changed, refused.count, refused.error, refused.root === many], [false, false, 0, 'budget-exceeded', true]);
  assert.deepEqual([many.lists[0].length, many.lists[0][0], many.lists[39][0]], [250000, 'x', 'x']);
  // One of them alone is within what a removal may go over unasked.
  const one = sparse(1);
  assert.equal(first.apply(one).count, 1);
  assert.deepEqual([one.lists[0].length, one.lists[0][249998]], [249999, 'y']);
  // Arrays that hold what they say are closed up, however many and however much between them.
  const full = { lists: Array.from({ length: 400 }, (_, n) => Array.from({ length: 1000 }, (_, i) => n * 1000 + i)) };
  assert.equal(first.apply(full).count, 400);
  assert.deepEqual([full.lists[399].length, full.lists[399][0]], [999, 399001]);
});

void test('arrays that hold one another many times over are not written out in full', () => {
  let bomb = ['x'];
  for (let i = 0; i < 64; i++) bomb = [bomb, bomb]; // 2^64 elements, as text
  const doc = { bomb, plain: [['x'], ['x']] };
  assert.equal(compile('[?.bomb*="x"]').matches(doc), false);
  assert.equal(compile('[?.bomb=/x/]').apply(doc).error, 'budget-exceeded');
  assert.equal(compile('[?.plain=="x"]').matches(doc), false);
  assert.equal(compile('[?.plain*="x,x"]').matches(doc), true);
});

void test('a stand-in for an array that gives a different length every time it is asked is asked once', () => {
  for (const first of [0, 1]) {
    const real = [{ a: 1 }, 2, { a: 3 }];
    let asked = first;
    const liar = new Proxy(real, {
      get(target, key) {
        if (key !== 'length') return target[key];
        asked += 1;
        return asked % 2 === 1 ? 3 : 1e9;
      },
    });
    for (const expr of ['[?.a]', '[*]=/2/', '[0,2]', '..a', '[?@*="2"]', '..*', '[-][?.a]']) {
      const result = compile(expr).apply(liar);
      assert.ok(result.error === null || result.error === 'budget-exceeded', `${expr}: ${result.error}`);
      assert.ok(real.length <= 3, `${expr}: the array behind the stand-in grew to ${real.length}`);
    }
  }
});

void test('a stand-in that tells a search one length and the selector after it another is walked for what was paid', () => {
  // Nothing to the search, a quarter of a million to whoever asks next. Held
  // in forty places, that is ten million elements nobody has paid for.
  let asked = 0;
  let looked = 0;
  const liar = new Proxy([1, 2, 3], {
    get(target, key) {
      if (key === 'length') {
        asked += 1;
        return asked % 2 === 1 ? 0 : 250000;
      }
      if (typeof key === 'string' && isIndex(key)) looked += 1;
      return target[key];
    },
  });
  const doc = Array.from({ length: 40 }, () => liar);
  for (const expr of ['[?..*=="zz"]', '[?..[*]=="zz"]', '[?..[]=="zz"]', 'v2:[?@..*=="zz"]']) {
    for (const first of [0, 1]) {
      asked = first;
      looked = 0;
      assert.equal(compile(expr).matches(doc), false, expr);
      assert.equal(looked, 0, `${expr}: ${looked} elements were looked at that nobody had paid for`);
    }
  }
});
