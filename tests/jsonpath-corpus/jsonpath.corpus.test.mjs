import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildDoc, encode, show, FIXED_NOW, TAG } from './corpus-lib.mjs';

/**
 * Recorded behaviour of src/shared/jsonpath.js.
 *
 * cases/paths.json holds calls and what they must return: every expression
 * the vendored filter lists hand to a JSONPath scriptlet, every form of the
 * path language, every error code, every limit at its bound and one past it,
 * hostile documents, and 1,900 generated expressions over generated documents.
 * This file makes the same calls on the module and compares. It holds no
 * expectation of its own beyond the module's published surface (the
 * "contract" tests at the end).
 *
 * Where the cases live:   ./cases/   (docs.json names the documents)
 * What is being tested:   ../../src/shared/jsonpath.js, or $JSONPATH_IMPL
 * Section "decided":      cases for a dozen corners SPEC.md settles one by
 *                         one; each names its point, and cases/decisions.json
 *                         says what was decided and where SPEC.md states it.
 *
 * A failure prints the call, what is expected and what came back, for the
 * first six cases that differ in a section. $JSONPATH_CORPUS_REPORT names a
 * file to which the id of every differing case is appended, one JSON object
 * to a line.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const asUrl = (p) => (p.startsWith('file:') ? p : pathToFileURL(path.resolve(p)).href);
const IMPL = process.env.JSONPATH_IMPL
  ? asUrl(process.env.JSONPATH_IMPL)
  : new URL('../../src/shared/jsonpath.js', import.meta.url).href;
const REPORT = process.env.JSONPATH_CORPUS_REPORT || null;

// The cases were recorded with the clock stopped. It is stopped here before
// the module loads, so that a module that keeps its own reference to Date.now
// reads this clock too.
const realNow = Date.now;
let clock = FIXED_NOW;
Date.now = () => clock;
test.after(() => { Date.now = realNow; });

const jsonpath = await import(IMPL);
const { compile, isProtoPollutionKey, JSONPATH_LIMITS } = jsonpath;

const readJson = (name) => JSON.parse(fs.readFileSync(path.join(HERE, 'cases', name), 'utf8'));
const DOCS = readJson('docs.json');
const GROUPS = readJson('paths.json');
const DECIDED = readJson('decisions.json');

const ERROR_CODES = new Set([
  'not-a-string', 'empty-expression', 'expression-too-long', 'parse-failed', 'too-many-steps', 'nesting-too-deep', 'proto-key',
  'bad-operand', 'bad-regex', 'regex-too-long', 'unsupported-action', 'call-disabled', 'budget-exceeded', 'apply-failed',
]);

const text = (v) => JSON.stringify(encode(v));
const json = (v) => JSON.stringify(v);
const freshDoc = (id) => {
  assert.ok(Object.hasOwn(DOCS, id), `cases/docs.json has no document "${id}"`);
  return buildDoc(DOCS[id]);
};

/** Collects the differences of one section, so that one run shows several. */
function collector(what) {
  const failures = [];
  const ids = new Map();
  let checked = 0;
  let current = null;
  return {
    begin(group) { current = group; checked += 1; },
    fail(message) {
      const decided = current?.point ? `\n  decided (${current.point}): ${DECIDED[current.point] ?? 'see SPEC.md'}` : '';
      failures.push(`[${current?.id ?? '?'}] ${message}${decided}`);
      if (current) ids.set(current.id, current.point ?? null);
    },
    done() {
      if (REPORT !== null && ids.size !== 0) {
        fs.appendFileSync(REPORT, [...ids].map(([id, point]) => `${json(point === null ? { id } : { id, point })}\n`).join(''));
      }
      if (failures.length === 0) return;
      const shown = failures.slice(0, 6).join('\n\n');
      assert.fail(`${ids.size} of ${checked} recorded ${what} differ (${failures.length} differences). The first ${Math.min(6, failures.length)}:\n\n${shown}\n`);
    },
  };
}

const compileCall = (g) => `compile(${json(g.expr)}${Object.hasOwn(g, 'options') ? `, ${json(g.options)}` : ''})`;

/** A refused expression still hands back the whole object, and it does nothing. */
function checkRefusedObject(c, call, error, out) {
  for (const sample of [{ a: 1 }, [1, 2], null, 'text']) {
    const doc = buildDoc(sample);
    const before = text(doc);
    let m; let e; let r;
    try {
      m = c.matches(doc);
      e = c.evaluate(doc);
      r = c.apply(doc);
    } catch (thrown) {
      out.fail(`${call}\n  a refused expression threw when used on ${before}: ${thrown}`);
      return;
    }
    const got = json({ matches: m, evaluate: e, apply: { ok: r?.ok, changed: r?.changed, count: r?.count, error: r?.error, rootIsDoc: Object.is(r?.root, doc) } });
    const want = json({ matches: false, evaluate: [], apply: { ok: false, changed: false, count: 0, error, rootIsDoc: true } });
    if (got !== want || text(doc) !== before) {
      out.fail(`${call}\n  refused (${error}), then used on ${before}\n  expected ${want}, the document untouched\n  got      ${got}, the document now ${text(doc)}`);
      return;
    }
  }
}

function checkRun(c, call, run, out) {
  const where = `${call}\n  on document "${run.doc}"`;
  if (run.lite) {
    // The largest documents: lengths and counts stand in for whole results.
    const want = run.lite;
    const m = c.matches(freshDoc(run.doc));
    const e = c.evaluate(freshDoc(run.doc));
    const doc = freshDoc(run.doc);
    const r = c.apply(doc);
    const got = { matches: m, evaluateLength: e.length, apply: { ok: r.ok, changed: r.changed, count: r.count, error: r.error }, afterLength: text(doc).length };
    if (json(got) !== json(want)) out.fail(`${where}\n  expected ${json(want)}\n  got      ${json(got)}`);
    return;
  }
  const want = run.none
    ? { matches: false, evaluate: [], apply: { ok: true, changed: false, count: 0, error: null, rootIsDoc: true } }
    : run;
  const original = text(freshDoc(run.doc));

  const d1 = freshDoc(run.doc);
  const m = c.matches(d1);
  if (m !== want.matches) out.fail(`${where}\n  matches() expected ${want.matches}\n  got ${json(m)}`);
  if (text(d1) !== original) out.fail(`${where}\n  matches() changed the document\n  from ${original}\n  to   ${text(d1)}`);

  const d2 = freshDoc(run.doc);
  const e = c.evaluate(d2);
  if (json(e) !== json(want.evaluate)) out.fail(`${where}\n  evaluate() expected ${json(want.evaluate)}\n  got                 ${json(e)}`);
  if (text(d2) !== original) out.fail(`${where}\n  evaluate() changed the document\n  from ${original}\n  to   ${text(d2)}`);

  const d3 = freshDoc(run.doc);
  const r = c.apply(d3);
  const wantApply = want.apply;
  const got = { ok: r?.ok, changed: r?.changed, count: r?.count, error: r?.error, rootIsDoc: Object.is(r?.root, d3) };
  const wantSummary = { ok: wantApply.ok, changed: wantApply.changed, count: wantApply.count, error: wantApply.error, rootIsDoc: wantApply.rootIsDoc };
  if (json(got) !== json(wantSummary)) {
    out.fail(`${where}\n  apply() expected ${json(wantSummary)}\n  got              ${json(got)}\n  document before: ${original}\n  document after:  ${text(d3)}`);
    return;
  }
  if (!wantApply.rootIsDoc && text(r.root) !== json(wantApply.root)) {
    out.fail(`${where}\n  apply().root expected ${json(wantApply.root)}\n  got                  ${show(r.root)}`);
  }
  const wantAfter = Object.hasOwn(wantApply, 'docAfter') ? json(wantApply.docAfter) : original;
  if (text(d3) !== wantAfter) {
    out.fail(`${where}\n  after apply() the document was expected to be\n    ${wantAfter}\n  and is\n    ${text(d3)}\n  (before: ${original})`);
  }
}

function checkGroup(group, out) {
  out.begin(group);
  const call = compileCall(group);
  let c;
  try {
    c = Object.hasOwn(group, 'options') ? compile(group.expr, group.options) : compile(group.expr);
  } catch (thrown) {
    out.fail(`${call}\n  threw ${thrown}\n  expected ${json(group.compiled)}`);
    return;
  }
  const got = { ok: c?.ok, error: c?.error, action: c?.action, hasAction: c?.hasAction };
  if (json(got) !== json(group.compiled)) {
    out.fail(`${call}\n  expected ${json(group.compiled)}\n  got      ${json(got)}`);
    return;
  }
  if (!Object.isFrozen(c) || c.expr !== group.expr) {
    out.fail(`${call}\n  the compiled object must be frozen and carry the expression as given; frozen=${Object.isFrozen(c)} expr=${json(c.expr)}`);
  }
  if (c.ok === false) {
    checkRefusedObject(c, call, c.error, out);
    return;
  }
  for (const run of group.runs) {
    try {
      checkRun(c, call, run, out);
    } catch (thrown) {
      out.fail(`${call}\n  on document "${run.doc}" something threw: ${thrown?.stack ?? thrown}`);
    }
  }
}

const sections = [...new Set(GROUPS.map((g) => g.section))];
for (const section of sections) {
  const groups = GROUPS.filter((g) => g.section === section);
  test(`recorded: ${section} (${groups.length} expressions)`, () => {
    clock = FIXED_NOW;
    const out = collector(`"${section}" expressions`);
    for (const group of groups) checkGroup(group, out);
    out.done();
  });
}

/* -------------------------------------------------------------------------- */
/* The published surface                                                       */
/* -------------------------------------------------------------------------- */

test('contract: three exports, and the default limits', () => {
  assert.deepEqual(Object.keys(jsonpath).sort(), ['JSONPATH_LIMITS', 'compile', 'isProtoPollutionKey']);
  for (const fn of [compile, isProtoPollutionKey]) assert.equal(typeof fn, 'function');
  assert.equal(Object.isFrozen(JSONPATH_LIMITS), true);
  assert.deepEqual({ ...JSONPATH_LIMITS }, {
    maxExprLength: 4096, maxSteps: 128, maxFilterDepth: 16, maxRegexLength: 256, maxDepth: 256, maxNodes: 250000, maxResults: 10000,
  });
});

test('contract: isProtoPollutionKey names exactly three keys', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) assert.equal(isProtoPollutionKey(key), true, key);
  for (const key of ['proto', '__proto__x', 'Constructor', 'PROTOTYPE', '', ' constructor', 0, null, undefined, {}, ['__proto__']]) {
    assert.equal(isProtoPollutionKey(key), false, String(key));
  }
});

test('contract: the shape of what compile() returns, accepted or refused', () => {
  const keys = ['action', 'apply', 'error', 'evaluate', 'expr', 'hasAction', 'matches', 'ok'];
  for (const expr of ['.a=1', '.a', '.', '', '.a=nope(1)']) {
    const c = compile(expr);
    assert.deepEqual(Object.keys(c).sort(), keys, expr);
    assert.equal(Object.isFrozen(c), true, expr);
    assert.equal(c.expr, expr);
    for (const method of ['apply', 'evaluate', 'matches']) assert.equal(typeof c[method], 'function', `${expr}.${method}`);
    const r = c.apply({ a: 0 });
    assert.deepEqual(Object.keys(r).sort(), ['changed', 'count', 'error', 'ok', 'root'], expr);
  }
  for (const [expr, action, hasAction] of [
    ['.a', 'remove', false], ['.a=1', 'assign', true], ['.a+={"b":1}', 'merge', true],
    ['.a=repl({"regex":"x","replacement":"y"})', 'replace', true], ['.a=call(["${obj}","x"])', 'call', true],
  ]) {
    const c = compile(expr);
    assert.equal(c.ok, true, expr);
    assert.equal(c.error, null, expr);
    assert.equal(c.action, action, expr);
    assert.equal(c.hasAction, hasAction, expr);
  }
  const refused = compile('.');
  assert.deepEqual([refused.ok, refused.action, refused.hasAction], [false, null, false]);
});

test('contract: anything but a string is refused, never thrown at', () => {
  const hostile = { toString() { throw new Error('no'); }, valueOf() { throw new Error('no'); } };
  for (const bad of [undefined, null, 42, NaN, true, {}, [], ['.a'], Symbol('x'), () => '.a', hostile, new String('.a')]) {
    let c;
    assert.doesNotThrow(() => { c = compile(bad); });
    assert.equal(c.ok, false);
    assert.equal(c.error, 'not-a-string');
    assert.equal(c.expr, '');
    assert.equal(c.matches({}), false);
    assert.deepEqual(c.evaluate({}), []);
  }
});

test('contract: whatever stands where the options go, compile() does not throw', () => {
  for (const options of [null, undefined, 0, 'text', true, [], () => {}]) {
    let c;
    assert.doesNotThrow(() => { c = compile('.a.b', options); }, String(options));
    assert.equal(c.ok, true, String(options));
    assert.deepEqual(c.evaluate({ a: { b: 1 } }), [['a', 'b']]);
  }
});

test('contract: evaluate() hands out its own arrays', () => {
  const c = compile('.a[*]');
  const doc = { a: [1, 2] };
  const first = c.evaluate(doc);
  assert.deepEqual(first, [['a', 0], ['a', 1]]);
  first[0].push('spoiled');
  first.length = 0;
  assert.deepEqual(c.evaluate(doc), [['a', 0], ['a', 1]]);
  for (const p of c.evaluate(doc)) for (const key of p) assert.ok(typeof key === 'string' || typeof key === 'number');
});

test('contract: a written value is a copy, every time', () => {
  const merge = compile('.ctx+={"nested":{"n":1}}');
  const a = { ctx: {} };
  const b = { ctx: {} };
  merge.apply(a);
  a.ctx.nested.n = 999;
  merge.apply(b);
  assert.equal(b.ctx.nested.n, 1, 'editing one document must not reach the compiled operand');
  assert.notEqual(a.ctx.nested, b.ctx.nested);

  const assign = compile('.items[*]={"list":[1,{"k":2}]}');
  const doc = { items: [0, 0] };
  assign.apply(doc);
  assert.notEqual(doc.items[0], doc.items[1], 'two locations must not share one object');
  assert.notEqual(doc.items[0].list, doc.items[1].list);
  doc.items[0].list[1].k = 'changed';
  assert.equal(doc.items[1].list[1].k, 2);
  const again = { items: [0] };
  assign.apply(again);
  assert.equal(again.items[0].list[1].k, 2);

  // what += appends to an array is copied like anything else that is written
  const append = compile('.lists[*]+=[{"k":1}]');
  const lists = { lists: [[], []] };
  append.apply(lists);
  assert.deepEqual(lists.lists, [[{ k: 1 }], [{ k: 1 }]]);
  assert.notEqual(lists.lists[0][0], lists.lists[1][0], 'two arrays must not share the appended object');
  lists.lists[0][0].k = 'changed';
  const later = { lists: [[]] };
  append.apply(later);
  assert.equal(later.lists[0][0].k, 1);
  const one = compile('.list+={"o":{"p":1}}');
  const first = { list: [] };
  const second = { list: [] };
  one.apply(first);
  first.list[0].o.p = 'changed';
  one.apply(second);
  assert.deepEqual(second.list, [{ o: { p: 1 } }]);
});

test('contract: ${now} is read when the expression is applied', () => {
  clock = 1000;
  const c = compile('.t="${now}"');
  clock = 2000;
  const a = { t: '' };
  c.apply(a);
  assert.equal(a.t, '2000');
  clock = 3000;
  const b = { t: '' };
  c.apply(b);
  assert.equal(b.t, '3000');
  clock = FIXED_NOW;
});

test('contract: the root comes back in `root`, replaced or not', () => {
  const doc = { a: 1 };
  assert.equal(compile('.a=2').apply(doc).root, doc);
  assert.equal(compile('.zz=2').apply(doc).root, doc);
  assert.equal(compile('$="new"').apply({ a: 1 }).root, 'new');
  assert.equal(compile('$').apply({ a: 1 }).root, null);
  const merged = compile('+={"b":2}').apply(doc);
  assert.equal(merged.root, doc);
  assert.deepEqual(doc, { a: 2, b: 2 });
});

test('contract: a document that cannot be written to fails with apply-failed, without throwing', () => {
  const doc = buildDoc({ [TAG]: 'doc', name: 'frozen-middle' });
  let r;
  assert.doesNotThrow(() => { r = compile('.items[*].v=9').apply(doc); });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'apply-failed');
});

test('contract: no text makes compile(), or what it returns, throw', () => {
  // A fixed stream of scrambled expression pieces. Whether each one is accepted
  // is not the point here (the recorded cases say that); nothing may throw, and
  // whatever comes back must be well formed.
  let seed = 0x9E3779B9;
  const next = () => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pieces = [
    '$', '@', '.', '..', '*', '[', ']', '[?', '[?!', '{', '}', ';$', ';', ',', '"', "'", '/', '\\', '=', '==', '!=', '<', '<=', '>', '>=',
    '^=', '$=', '*=', '+=', '=/', '-', '0', '1', '12', 'a', 'b', 'key', '__proto__', 'constructor', 'prototype', ' ', '[]', '{}', '[-]',
    '{-}', '[*]', '{1}', '{1,2}', '{,3}', 'v2:', 'true', 'null', '"x"', "'y'", '{"k":1}', '[1,2]', 'repl(', 'nope(', ')', '${now}', '\t', '\n', 'é',
  ];
  const docs = [{ a: { b: [1, 2, { key: 'x' }], key: 1 }, key: 'k', 1: 'one' }, [1, [2, { a: null }]], null, 5, 'str'];
  let accepted = 0;
  for (let n = 0; n < 4000; n++) {
    let expr = '';
    const length = 1 + Math.floor(next() * 9);
    for (let i = 0; i < length; i++) expr += pieces[Math.floor(next() * pieces.length)];
    let c;
    assert.doesNotThrow(() => { c = compile(expr); }, `compile threw on ${json(expr)}`);
    assert.equal(typeof c.ok, 'boolean', expr);
    if (c.ok) accepted += 1;
    else assert.ok(ERROR_CODES.has(c.error), `${json(expr)}: unknown error code ${json(c.error)}`);
    for (const sample of docs) {
      let m; let e; let r;
      assert.doesNotThrow(() => { m = c.matches(buildDoc(sample)); e = c.evaluate(buildDoc(sample)); r = c.apply(buildDoc(sample)); }, `${json(expr)} threw on ${json(sample)}`);
      assert.equal(typeof m, 'boolean', expr);
      assert.ok(Array.isArray(e), expr);
      assert.equal(typeof r.ok, 'boolean', expr);
      assert.equal(typeof r.changed, 'boolean', expr);
      assert.equal(Number.isInteger(r.count) && r.count >= 0, true, expr);
      assert.ok(r.error === null || ERROR_CODES.has(r.error), `${json(expr)}: unknown error code ${json(r.error)}`);
      if (!c.ok) assert.deepEqual([m, e, r.ok, r.changed, r.count, r.error], [false, [], false, false, 0, c.error], expr);
    }
  }
  assert.ok(accepted > 50, `only ${accepted} of 4000 scrambled expressions were accepted: the scrambler has stopped reaching the evaluator`);
});
