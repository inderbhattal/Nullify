/**
 * trusted-replace-argument (uBO: `trusted-replace-argument`): replace one
 * argument, or the receiver, of every call to a method a rule names.
 * 80 shipped rules, 76 of them with a condition.
 *
 * Most cases run against a method on a throwaway object. The ones that have to
 * sit on a real prototype (`String.prototype.*`, `RegExp.prototype.test`) put
 * it back themselves.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;

const { trustedReplaceArgument } = await import('./trusted-replace-argument.js');

/** A fresh `__tra.m` that records how the native was really called. */
function host() {
  const calls = [];
  globalThis.__tra = {
    m(...args) {
      calls.push({ receiver: this, args });
      return args;
    },
  };
  return calls;
}

async function restoring(slots, run) {
  const saved = slots.map(([owner, prop]) => [owner, prop, Object.getOwnPropertyDescriptor(owner, prop)]);
  try {
    return await run();
  } finally {
    for (const [owner, prop, desc] of saved) {
      if (desc === undefined) delete owner[prop];
      else Object.defineProperty(owner, prop, desc);
    }
    delete globalThis.__tra;
  }
}

// ---------------------------------------------------------------------------
// Which argument
// ---------------------------------------------------------------------------

test('a position names one argument; the others arrive as they were sent', () => {
  host();
  trustedReplaceArgument('__tra.m', '1', 'json:"new"');
  assert.deepEqual(globalThis.__tra.m('a', 'b', 'c'), ['a', 'new', 'c']);
  delete globalThis.__tra;
});

test('a negative position counts from the last argument', () => {
  // uBO's description says so and its arithmetic does not; the description
  // is what is implemented here, as edit-inbound-object already does.
  host();
  trustedReplaceArgument('__tra.m', '-1', 'json:"last"');
  assert.deepEqual(globalThis.__tra.m('a', 'b'), ['a', 'last']);
  assert.deepEqual(globalThis.__tra.m('only'), ['last']);
  delete globalThis.__tra;
});

test('a position the call does not have replaces nothing, and adds nothing', () => {
  const calls = host();
  trustedReplaceArgument('__tra.m', '2', 'json:"x"');
  trustedReplaceArgument('__tra.m', '-3', 'json:"y"');
  assert.deepEqual(globalThis.__tra.m('a', 'b'), ['a', 'b']);
  assert.equal(calls[0].args.length, 2, 'no argument was appended');
  delete globalThis.__tra;
});

test('`this` replaces the receiver of the call', async () => {
  await restoring([[String.prototype, 'includes']], () => {
    // www.realtor.com-style rule: the page asks whether its user-agent string
    // includes a marker; the string it asks is swapped for another.
    trustedReplaceArgument('String.prototype.includes', 'this', 'json:"mozilla/5.0 chrome"', 'condition', 'mozilla/5.0');
    assert.equal('mozilla/5.0 headless'.includes('chrome'), true, 'asked of the replacement');
    assert.equal('mozilla/5.0 headless'.includes('headless'), false);
    assert.equal('opera/9'.includes('opera'), true, 'a receiver the condition does not match is left alone');
  });
});

// ---------------------------------------------------------------------------
// What it becomes
// ---------------------------------------------------------------------------

test('the value vocabulary is set-constant\'s trusted one', () => {
  for (const [raw, check] of [
    ['', (v) => v === ''],
    ["''", (v) => v === ''],
    ['undefined', (v) => v === undefined],
    ['null', (v) => v === null],
    ['true', (v) => v === true],
    ['false', (v) => v === false],
    ['12', (v) => v === 12],
    ['-7', (v) => v === -7],
    ['json:"text"', (v) => v === 'text'],
    ['json:{"a":[1,2]}', (v) => JSON.stringify(v) === '{"a":[1,2]}'],
    ['{"value": ".ad-placement"}', (v) => v === '.ad-placement'],
    ['[]', (v) => Array.isArray(v) && v.length === 0],
    ['emptyArr', (v) => Array.isArray(v) && v.length === 0],
    ['{}', (v) => v !== null && typeof v === 'object' && Object.keys(v).length === 0],
    ['emptyObj', (v) => v !== null && typeof v === 'object' && Object.keys(v).length === 0],
    ['noopFunc', (v) => typeof v === 'function' && v() === undefined],
    ['trueFunc', (v) => typeof v === 'function' && v() === true],
    ['falseFunc', (v) => typeof v === 'function' && v() === false],
  ]) {
    host();
    trustedReplaceArgument('__tra.m', '0', raw);
    const [got] = globalThis.__tra.m('before');
    assert.equal(check(got), true, `${JSON.stringify(raw)} became ${JSON.stringify(got)}`);
    delete globalThis.__tra;
  }
});

test('a word that is none of those, or a number out of range, becomes undefined, as in uBO', () => {
  // One shipped rule relies on nothing else: `getComputedStyle, 0, body`.
  for (const raw of ['body', 'someWord', '40000']) {
    host();
    trustedReplaceArgument('__tra.m', '0', raw);
    assert.deepEqual(globalThis.__tra.m('before', 'kept'), [undefined, 'kept'], raw);
    delete globalThis.__tra;
  }
});

test('a value that cannot be read installs nothing', () => {
  for (const raw of ['json:{broken', '{"value": broken}', 'add:many', 'repl:/unterminated', 'repl://x/', 'repl:/(/x/']) {
    host();
    const native = globalThis.__tra.m;
    trustedReplaceArgument('__tra.m', '0', raw);
    assert.equal(globalThis.__tra.m, native, raw);
    delete globalThis.__tra;
  }
});

test('repl: rewrites the argument as text, with the four shipped forms', () => {
  const cases = [
    ['repl:/"$//', 'value"', 'value'],
    ['repl:/"popactive":true/"popactive":false/', '{"popactive":true}', '{"popactive":false}'],
    ['repl:/\\.mp4$/.mp3/', 'clip.mp4', 'clip.mp3'],
    ['repl:/blank/self/', '_blank', '_self'],
    // An escaped separator belongs to the part it is in; flags follow the last one.
    ['repl:/a\\/b/c\\/d/g', 'a/b a/b', 'c/d c/d'],
    ['repl:/x/y/i', 'XX', 'yX'],
  ];
  for (const [raw, before, after] of cases) {
    host();
    trustedReplaceArgument('__tra.m', '0', raw);
    assert.deepEqual(globalThis.__tra.m(before), [after], raw);
    delete globalThis.__tra;
  }
  host();
  trustedReplaceArgument('__tra.m', '0', 'repl:/7/seven/');
  assert.deepEqual(globalThis.__tra.m(172), ['1seven2'], 'an argument that is not text is made text first');
  delete globalThis.__tra;
});

test('add: adds a number to the argument', () => {
  host();
  trustedReplaceArgument('__tra.m', '0', 'add:-500');
  assert.deepEqual(globalThis.__tra.m(2000), [1500]);
  assert.deepEqual(globalThis.__tra.m('300'), [-200]);
  delete globalThis.__tra;
});

test('a call whose argument already is the value is passed on as it is', () => {
  const calls = host();
  trustedReplaceArgument('__tra.m', '0', 'json:"same"');
  const args = globalThis.__tra.m('same', 'b');
  assert.deepEqual(args, ['same', 'b']);
  assert.equal(calls.length, 1);
  delete globalThis.__tra;
});

// ---------------------------------------------------------------------------
// When
// ---------------------------------------------------------------------------

test('with a condition, only a call whose argument matches it is changed', () => {
  host();
  trustedReplaceArgument('__tra.m', '0', 'json:"header"', 'condition', '/^[A-Za-z]{12}$/');
  assert.deepEqual(globalThis.__tra.m('abcdefghijkl'), ['header']);
  assert.deepEqual(globalThis.__tra.m('abcdefghijk1'), ['abcdefghijk1']);
  assert.deepEqual(globalThis.__tra.m('content'), ['content']);
  delete globalThis.__tra;

  host();
  trustedReplaceArgument('__tra.m', '0', 'null', 'condition', 'adsense-container');
  assert.deepEqual(globalThis.__tra.m('my-adsense-container-1'), [null], 'a plain condition is a substring');
  assert.deepEqual(globalThis.__tra.m('container'), ['container']);
  delete globalThis.__tra;
});

test('the condition is asked of the argument as text, and an argument with no text matches nothing', () => {
  host();
  trustedReplaceArgument('__tra.m', '0', 'json:"x"', 'condition', 'NodeList');
  const listLike = { toString() { return '[object NodeList]'; } };
  assert.deepEqual(globalThis.__tra.m(listLike), ['x']);
  const symbol = Symbol('NodeList');
  assert.deepEqual(globalThis.__tra.m(symbol), [symbol], 'a value that cannot be made text is left alone');
  delete globalThis.__tra;
});

test('nothing is installed without a method, without a position, or for a position that is neither a number nor `this`', () => {
  host();
  const native = globalThis.__tra.m;
  trustedReplaceArgument('', '0', 'json:"x"');
  trustedReplaceArgument('__tra.m', '', 'json:"x"');
  trustedReplaceArgument('__tra.m', 'first', 'json:"x"');
  trustedReplaceArgument('__tra.absent', '0', 'json:"x"');
  trustedReplaceArgument('__tra.m.constructor', '0', 'json:"x"');
  assert.equal(globalThis.__tra.m, native);
  delete globalThis.__tra;
});

// ---------------------------------------------------------------------------
// On the methods a handler would itself use
// ---------------------------------------------------------------------------

test('rules on String.prototype and RegExp.prototype at once: each acts on the page\'s calls and on nothing of ours', async () => {
  await restoring([
    [String.prototype, 'indexOf'], [String.prototype, 'includes'],
    [String.prototype, 'split'], [RegExp.prototype, 'test'],
  ], () => {
    const nativeTest = RegExp.prototype.test;
    // Four shipped rules, as written.
    trustedReplaceArgument('String.prototype.indexOf', '0', 'json:"x"', 'condition', '/^w$/');
    trustedReplaceArgument('String.prototype.includes', '0', '', 'condition', '/Copyright|doubleclick$/');
    trustedReplaceArgument('RegExp.prototype.test', '0', 'json:"wirtualnemedia"', 'condition', '/^dobreprogramy$/');
    trustedReplaceArgument('String.prototype.split', 'this', '', 'condition', 'null,http');

    assert.equal('awb'.indexOf('w'), -1, 'the page looked for w and was made to look for x');
    assert.equal('awb'.indexOf('a'), 0);
    assert.equal('plain text'.includes('doubleclick'), true, 'the needle became the empty string');
    assert.equal('plain text'.includes('xyz'), false);
    assert.equal(/^dobre/.test('dobreprogramy'), false, 'the tested string became another');
    assert.equal(/^dobre/.test('dobreprogramy.pl'), true);
    assert.deepEqual('null,http://a'.split(','), [''], 'the receiver became the empty string');
    assert.deepEqual('a,b'.split(','), ['a', 'b']);

    // A second rule on a method that already has one stacks on it.
    trustedReplaceArgument('RegExp.prototype.test', '0', 'repl:/\\.mp4$/.mp3/', 'condition', '.mp4');
    assert.equal(/mp3$/.test('clip.mp4'), true);
    assert.equal(/^dobre/.test('dobreprogramy'), false, 'the first rule still acts');
    assert.notEqual(RegExp.prototype.test, nativeTest);
  });
  assert.equal('awb'.indexOf('w'), 1, 'restored');
});

test('a path through `document` is that document\'s calls, and leaves nothing on the object', async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  class FakeDocument { getElementById(id) { return `element:${id}`; } }
  globalThis.document = new FakeDocument();
  try {
    trustedReplaceArgument('document.getElementById', '0', 'json:"header"', 'condition', '/^[A-Z][a-z]+_$/');
    assert.equal(document.getElementById('Banner_'), 'element:header');
    assert.equal(document.getElementById('content'), 'element:content');
    assert.equal(new FakeDocument().getElementById('Banner_'), 'element:Banner_',
      'another document is not this rule\'s business');
    // uBO assigns its wrapper to the instance. Here it goes on the prototype,
    // where the method lives: a real document has no such property of its
    // own, and its method is its prototype's.
    assert.deepEqual(Reflect.ownKeys(document), []);
    assert.equal(document.getElementById, FakeDocument.prototype.getElementById);
  } finally {
    if (saved === undefined) delete globalThis.document;
    else Object.defineProperty(globalThis, 'document', saved);
  }
});

// ---------------------------------------------------------------------------
// Page code while the argument is read
// ---------------------------------------------------------------------------

/** A fresh `__traTarget.m` that records what the native was really handed. */
function withTarget(run) {
  const calls = [];
  globalThis.__traTarget = { m(...args) { calls.push(args); return 'native'; } };
  try {
    return run(calls);
  } finally {
    delete globalThis.__traTarget;
  }
}

test('a call the page makes from inside the argument\'s own toString has its argument replaced too', () => {
  // The shape of the shipped AdShield rules on Element.prototype.setAttribute.
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'Element');
  const set = [];
  globalThis.Element = class Element { setAttribute(name, value) { set.push([name, `${value}`]); } };
  try {
    trustedReplaceArgument('Element.prototype.setAttribute', '1', '', 'condition', '/error-report|adShieldError/');
    const el = new globalThis.Element();
    const other = new globalThis.Element();

    el.setAttribute('onerror', 'fetch("/error-report")');
    let done = false;
    el.setAttribute('data-x', {
      toString() {
        if (!done) { done = true; other.setAttribute('onerror', 'fetch("/error-report")'); }
        return 'y';
      },
    });

    assert.deepEqual(set, [['onerror', ''], ['onerror', ''], ['data-x', 'y']]);
  } finally {
    if (saved === undefined) delete globalThis.Element;
    else Object.defineProperty(globalThis, 'Element', saved);
  }
});

test('the argument is read as text once for a call, whatever the rule needs its text for', () => {
  withTarget((calls) => {
    trustedReplaceArgument('__traTarget.m', '0', 'repl:/a/b/', 'condition', 'a');
    let asked = 0;
    globalThis.__traTarget.m({ toString() { asked += 1; return 'banana'; } });
    assert.equal(asked, 1);
    assert.deepEqual(calls, [['bbnana']]);
  });
  withTarget((calls) => {
    trustedReplaceArgument('__traTarget.m', '0', 'json:"x"');
    let asked = 0;
    globalThis.__traTarget.m({ toString() { asked += 1; return 'banana'; } });
    assert.equal(asked, 0, 'a rule that does not look at the text does not ask for it');
    assert.deepEqual(calls, [['x']]);
  });
});

// ---------------------------------------------------------------------------
// repl:
// ---------------------------------------------------------------------------

// [pattern, replacement, flags, input]. The first four are the shipped ones.
const REPLACEMENTS = [
  ['"$', '', '', 'say "hi"'],
  ['"popactive":true', '"popactive":false', '', '{"popactive":true,"x":1}'],
  ['\\.mp4$', '.mp3', '', 'clip.mp4'],
  ['blank', 'self', '', '_blank'],
  ['a', '[$&]', 'g', 'banana'],
  ['(a)(n)?', '<$1|$2|$3|$0|$10|$01>', 'g', 'banana'],
  ['n', '[$`|$\']', '', 'banana'],
  ['(?<first>b)(?<rest>a)?', '$<rest>$<first>$<missing>$<open', '', 'banana'],
  ['(b)', '$<first>', '', 'banana'],
  ['x*', '-', 'g', 'abc'],
  ['(?:)', '-', 'gu', 'a\u{1F600}b'],
  ['(?:)', '-', 'g', 'a\u{1F600}b'],
  ['a', '$$', 'g', 'banana'],
  ['a', '$', 'g', 'banana'],
  ['A', 'x', 'gi', 'banana'],
  ['b', 'x', 'y', 'banana'],
  ['a', 'x', 'y', 'banana'],
  ['nomatch', 'x', '', 'banana'],
  ['(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)', '$11-$10-$1-$12', '', 'abcdefghijk'],
];

test('repl: gives what the engine\'s own replace gives, for every form a replacement can take', () => {
  for (const [pattern, replacement, flags, input] of REPLACEMENTS) {
    const expected = input.replace(new RegExp(pattern, flags), replacement);
    withTarget((calls) => {
      trustedReplaceArgument('__traTarget.m', '0', `repl:/${pattern}/${replacement}/${flags}`);
      globalThis.__traTarget.m(input);
      // An argument the replacement leaves as it was is not touched at all.
      assert.deepEqual(calls, [[expected]], `/${pattern}/${flags} with ${JSON.stringify(replacement)}`);
    });
  }
  withTarget((calls) => {
    trustedReplaceArgument('__traTarget.m', '0', 'repl:/a\\/b/c\\/d/');
    globalThis.__traTarget.m('a/b');
    assert.deepEqual(calls, [['c/d']], 'a separator inside either part is written with a backslash');
  });
});

test('repl: is done without anything a page can replace, and the page is shown neither part', () => {
  const slots = [
    [RegExp.prototype, 'exec'], [RegExp.prototype, 'test'], [RegExp.prototype, Symbol.replace],
    [String.prototype, 'replace'], [String.prototype, 'slice'], [String.prototype, 'indexOf'],
  ];
  const natives = slots.map(([owner, prop]) => Object.getOwnPropertyDescriptor(owner, prop));
  const shown = [];
  withTarget((calls) => {
    try {
      trustedReplaceArgument('__traTarget.m', '0', 'repl:/"popactive":true/"popactive":false/', 'condition', 'popactive');
      for (const [owner, prop] of slots) {
        owner[prop] = function replaced() { shown[shown.length] = String(prop); throw new TypeError('page replacement called'); };
      }
      globalThis.__traTarget.m('{"popactive":true}');
    } finally {
      slots.forEach(([owner, prop], i) => Object.defineProperty(owner, prop, natives[i]));
    }
    assert.deepEqual(calls, [['{"popactive":false}']]);
    assert.deepEqual(shown, []);
  });
});

test('a repl: that is not closed, or has no pattern, installs nothing', () => {
  withTarget(() => {
    const native = globalThis.__traTarget.m;
    trustedReplaceArgument('__traTarget.m', '0', 'repl:/a/b');
    trustedReplaceArgument('__traTarget.m', '0', 'repl:/a');
    trustedReplaceArgument('__traTarget.m', '0', 'repl://b/');
    trustedReplaceArgument('__traTarget.m', '0', 'repl:/(/b/');
    assert.equal(globalThis.__traTarget.m, native);
  });
});

// ---------------------------------------------------------------------------
// Values and conditions at the edges
// ---------------------------------------------------------------------------

test('throwFunc: the argument becomes a function that throws when the page calls it', () => {
  withTarget((calls) => {
    trustedReplaceArgument('__traTarget.m', '0', 'throwFunc');
    globalThis.__traTarget.m(() => 'the page\'s callback');
    assert.equal(typeof calls[0][0], 'function');
    assert.throws(() => calls[0][0]());
  });
});

test('a Symbol argument is left as it is by repl: and add:, and nothing is thrown', () => {
  for (const value of ['repl:/a/b/', 'add:1']) {
    withTarget((calls) => {
      trustedReplaceArgument('__traTarget.m', '0', value);
      const symbol = Symbol('a');
      assert.equal(globalThis.__traTarget.m(symbol), 'native', value);
      assert.deepEqual(calls, [[symbol]], value);
    });
  }
  withTarget((calls) => {
    trustedReplaceArgument('__traTarget.m', '0', 'add:1');
    globalThis.__traTarget.m(41);
    globalThis.__traTarget.m('1.5');
    assert.deepEqual(calls, [[42], [2.5]], 'and add: still adds');
  });
  withTarget((calls) => {
    trustedReplaceArgument('__traTarget.m', '0', 'add:1');
    const refuses = { valueOf() { throw new Error('the page\'s own conversion'); } };
    assert.equal(globalThis.__traTarget.m(refuses), 'native', 'an object that refuses to be a number is left as it is');
    assert.deepEqual(calls, [[refuses]]);
  });
});

test('a condition made only of digits is text to find, like any other', () => {
  withTarget((calls) => {
    trustedReplaceArgument('__traTarget.m', '0', 'json:"swapped"', 'condition', '123');
    globalThis.__traTarget.m('id-123-x');
    globalThis.__traTarget.m('id-124-x');
    globalThis.__traTarget.m(123);
    assert.deepEqual(calls, [['swapped'], ['id-124-x'], ['swapped']]);
  });
});

test('beside abort-on-stack-trace on the same path, in either order, both rules act', async () => {
  const { abortOnStackTrace } = await import('./abort-on-stack-trace.js');
  for (const order of [['abort-on-stack-trace', 'trusted-replace-argument'], ['trusted-replace-argument', 'abort-on-stack-trace']]) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
    class Document { createElement(tag) { return `el:${tag}`; } }
    globalThis.document = new Document();
    try {
      for (const which of order) {
        if (which === 'abort-on-stack-trace') abortOnStackTrace('document.createElement', 'never-in-any-stack');
        else trustedReplaceArgument('document.createElement', '0', 'json:"div"', 'condition', '/^a$/');
      }
      assert.equal(document.createElement('a'), 'el:div', order.join(' then '));
      assert.equal(document.createElement('span'), 'el:span', order.join(' then '));
    } finally {
      if (saved === undefined) delete globalThis.document;
      else Object.defineProperty(globalThis, 'document', saved);
    }
  }
});

test('a sticky or global pattern starts from the beginning on every call', () => {
  for (const flags of ['y', 'g', 'gy']) {
    withTarget((calls) => {
      trustedReplaceArgument('__traTarget.m', '0', `repl:/a/b/${flags}`);
      globalThis.__traTarget.m('aXa');
      globalThis.__traTarget.m('aXa');
      const once = 'aXa'.replace(new RegExp('a', flags), 'b');
      assert.deepEqual(calls, [[once], [once]], flags);
    });
  }
});
