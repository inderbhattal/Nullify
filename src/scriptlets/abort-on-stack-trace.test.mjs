/**
 * The stack reader behind abort-on-stack-trace and
 * trusted-suppress-native-method's stack patterns.
 *
 * `normalizeStack` turns `Error().stack` into uBO's token stream, and
 * `stackMatches` takes the stack of the call in progress and matches a rule's
 * pattern against it. Pinned here:
 *
 *   - a stack reads as it always did: tests/fixtures/stack-reader/recorded.json
 *     holds stack texts, the document each was read in, and what the reader
 *     gave for them before it was rewritten on captured natives;
 *   - reading runs nothing a page can replace, and shows the stack to nobody;
 *   - the page's `Error.prepareStackTrace` and `Error.stackTraceLimit` have no
 *     say in a rule's decision, and are as the page left them afterwards;
 *   - the same stack text in the same document is worked out once, in a store
 *     that is bounded;
 *   - a trap on `Error` itself does not read `Error` through the trap.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

globalThis.window = globalThis;

const { ABORT_MESSAGE } = await import('./shared-utils.js');
const { abortOnStackTrace, normalizeStack, stackCacheStats } = await import('./abort-on-stack-trace.js');

// [document URL or null, stack text, what the reader gave]. `@@ABORT@@` stands
// for the token every abort carries, which is different on every load.
const RECORDED = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/stack-reader/recorded.json', import.meta.url), 'utf8'));
const withToken = (text) => text.replaceAll('@@ABORT@@', ABORT_MESSAGE);

function withLocation(href, run) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'location');
  if (href === undefined || href === null) delete globalThis.location;
  else Object.defineProperty(globalThis, 'location', { configurable: true, writable: true, value: { href } });
  try {
    return run();
  } finally {
    if (saved === undefined) delete globalThis.location;
    else Object.defineProperty(globalThis, 'location', saved);
  }
}

/** A property trapped by abort-on-stack-trace, read from here: did the read abort? */
function trapped(needle, run) {
  globalThis.__aostProbe = { value: 'kept' };
  try {
    abortOnStackTrace('__aostProbe.value', needle);
    return run(() => {
      try { return globalThis.__aostProbe.value; } catch (err) { return err.name; }
    });
  } finally {
    delete globalThis.__aostProbe;
  }
}
const THIS_FILE = 'abort-on-stack-trace.test.mjs';

function restoringErrorStatics(run) {
  const keys = ['prepareStackTrace', 'stackTraceLimit'];
  const saved = keys.map((key) => Object.getOwnPropertyDescriptor(Error, key));
  try {
    return run();
  } finally {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete Error[key];
      else Object.defineProperty(Error, key, saved[i]);
    });
  }
}

const PAGE = 'https://site.example/reader/chapter-12';

test('every recorded stack reads as it was recorded', () => {
  assert.ok(RECORDED.length >= 60, `${RECORDED.length} recorded readings`);
  for (const [index, [href, stack, expected]] of RECORDED.entries()) {
    withLocation(href, () => {
      assert.equal(normalizeStack(withToken(stack)), expected, `recorded reading ${index}, in ${href}`);
    });
  }
});

test('a frame of the document is an inline script, and what is evaluated is injected', () => {
  withLocation(`${PAGE}#part-2`, () => {
    assert.equal(
      normalizeStack(`Error\n    at trap (${PAGE}:1:1)\n    at inline (${PAGE}:10:5)\n    at <anonymous>:3:1\n    at lib (https://cdn.example/lib.js:7:7)`),
      'stackDepth:3\t inline inlineScript:10:1\t injectedScript:3:1\t lib https://cdn.example/lib.js:7:1',
    );
  });
});

test('a stack that is not text is read as its text, or as no stack at all', () => {
  assert.equal(normalizeStack(undefined), 'stackDepth:-1');
  assert.equal(normalizeStack(null), 'stackDepth:-1');
  assert.equal(normalizeStack(0), 'stackDepth:-1');
  assert.equal(
    normalizeStack({ toString() { return 'Error\n at f (https://a.example/b.js:1:1)\n at g (https://a.example/c.js:2:2)'; } }),
    'stackDepth:1\t g https://a.example/c.js:2:1',
  );
  assert.equal(normalizeStack({ toString() { throw new Error('page'); } }), 'stackDepth:-1',
    'one that refuses to be text is not a reason to throw into the page');
});

test('reading a stack runs nothing a page can replace, and shows the stack to nobody', () => {
  const raw = `Error: ${ABORT_MESSAGE}\n    at get (${PAGE}:10:5)\n    at closed (${PAGE}:77:7)\n    at run (https://cdn.example/closed.js:1:200)`;
  const slots = [
    [String.prototype, 'split'], [String.prototype, 'includes'], [String.prototype, 'trim'],
    [String.prototype, 'startsWith'], [String.prototype, 'slice'], [String.prototype, 'indexOf'],
    [RegExp.prototype, 'exec'], [RegExp.prototype, 'test'], [RegExp.prototype, Symbol.split],
    [Array.prototype, 'push'], [Array.prototype, 'join'],
    [Map.prototype, 'get'], [Map.prototype, 'set'], [Map.prototype, 'clear'],
    [globalThis, 'URL'], [globalThis, 'Error'],
  ];
  withLocation(`${PAGE}#x`, () => {
    const natives = slots.map(([owner, prop]) => Object.getOwnPropertyDescriptor(owner, prop));
    const shown = [];
    let got;
    try {
      for (const [owner, prop] of slots) {
        owner[prop] = function replaced() { shown[shown.length] = String(prop); throw new TypeError('page replacement called'); };
      }
      got = normalizeStack(raw);
    } finally {
      slots.forEach(([owner, prop], i) => Object.defineProperty(owner, prop, natives[i]));
    }
    assert.equal(got, 'stackDepth:2\t closed inlineScript:77:1\t run https://cdn.example/closed.js:1:1');
    assert.deepEqual(shown, []);
  });
});

test('the same stack in the same document is worked out once, and again when the document\'s URL changes', () => {
  const raw = `Error\n    at first (${PAGE}:1:1)\n    at inline (${PAGE}:2:2)\n    at lib (https://cdn.example/once.js:3:3)`;
  withLocation(PAGE, () => {
    const before = stackCacheStats();
    const one = normalizeStack(raw);
    const afterOne = stackCacheStats();
    const two = normalizeStack(raw);
    const afterTwo = stackCacheStats();

    assert.equal(two, one);
    assert.match(one, /inlineScript/);
    assert.equal(afterOne.misses, before.misses + 1, 'the first reading is worked out');
    assert.equal(afterTwo.misses, afterOne.misses, 'the second is not');
    assert.equal(afterTwo.hits, afterOne.hits + 1);
  });
  withLocation('https://site.example/another-page', () => {
    assert.doesNotMatch(normalizeStack(raw), /inlineScript/,
      'a frame is an inline script of the document it is read in, not of the one it was first read in');
  });
});

test('the store is bounded', () => {
  const frame = (i) => `Error\n    at a (https://a.example/${i}.js:1:1)\n    at b (https://a.example/b.js:2:2)`;
  const { limit } = stackCacheStats();
  assert.ok(limit > 0 && limit <= 256);
  for (let i = 0; i < limit * 3; i++) normalizeStack(frame(i));
  assert.ok(stackCacheStats().size <= limit, `${stackCacheStats().size} stored, ${limit} allowed`);
  assert.equal(normalizeStack(frame(0)), 'stackDepth:1\t b https://a.example/b.js:2:1', 'and what was dropped is read again, the same');
});

// ---------------------------------------------------------------------------
// Taking the stack
// ---------------------------------------------------------------------------

test('a trap on `Error` itself answers at once: the stack is taken with the Error there was at load', () => {
  // Shipped: `cgaa.org##+js(aost, Error, /stackDepth:1\s/)`. Read through the
  // trapped global, every read of `Error` took a stack, which read `Error`.
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'Error');
  let kind;
  let took;
  try {
    abortOnStackTrace('Error', '/stackDepth:1\\s/');
    const started = performance.now();
    kind = typeof Error;
    took = performance.now() - started;
  } finally {
    Object.defineProperty(globalThis, 'Error', saved);
  }
  assert.equal(kind, 'function');
  assert.ok(took < 500, `${took.toFixed(1)} ms`);
});

test('the page\'s Error.prepareStackTrace is not asked for a rule\'s stack, and cannot forge it or throw into it', () => {
  restoringErrorStatics(() => {
    trapped(THIS_FILE, (read) => {
      assert.equal(read(), 'ReferenceError', 'precondition: the rule aborts a read from this file');

      let asked = 0;
      Error.prepareStackTrace = () => { asked += 1; return 'Error\n    at a (https://cdn.example/a.js:1:1)\n    at b (https://cdn.example/b.js:2:2)'; };
      assert.equal(read(), 'ReferenceError', 'a forged stack does not talk the rule out of it');
      assert.equal(asked, 0, 'the page is not told a stack was taken');

      Error.prepareStackTrace = () => { asked += 1; throw new TypeError('from the page'); };
      assert.equal(read(), 'ReferenceError', 'and a throwing one does not replace the abort');
      assert.equal(asked, 0);
    });
  });
});

test('…and is the page\'s again afterwards, whatever kind of property it was', () => {
  restoringErrorStatics(() => {
    trapped(THIS_FILE, (read) => {
      // A plain function: still called for the page's own errors, before and after.
      const own = (error) => `page formatting of ${error.message}`;
      Error.prepareStackTrace = own;
      assert.equal(new Error('one').stack, 'page formatting of one');
      read();
      assert.equal(Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace').value, own);
      assert.equal(new Error('two').stack, 'page formatting of two');
      delete Error.prepareStackTrace;

      // An accessor: not read by the rule, and the same accessor afterwards.
      let gets = 0;
      const accessor = { configurable: true, enumerable: false, get() { gets += 1; return own; }, set() {} };
      Object.defineProperty(Error, 'prepareStackTrace', accessor);
      read();
      assert.equal(gets, 0);
      const after = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
      assert.deepEqual([after.get, after.set, after.enumerable, after.configurable], [accessor.get, accessor.set, false, true]);
      delete Error.prepareStackTrace;

      // One that Error only inherits: shadowed for the read, and nothing of its own left behind.
      let inherited = 0;
      Object.defineProperty(Function.prototype, 'prepareStackTrace', { configurable: true, writable: true, value: () => { inherited += 1; return 'inherited'; } });
      try {
        assert.equal(read(), 'ReferenceError');
        assert.equal(inherited, 0);
        assert.equal(Object.hasOwn(Error, 'prepareStackTrace'), false);
      } finally {
        delete Function.prototype.prepareStackTrace;
      }
    });
  });
});

test('a page that sets Error.stackTraceLimit to nothing does not blind a stack rule, and finds its limit as it left it', () => {
  restoringErrorStatics(() => {
    trapped(THIS_FILE, (read) => {
      for (const limit of [0, 1, -5, 'many', undefined]) {
        Error.stackTraceLimit = limit;
        assert.equal(read(), 'ReferenceError', `limit ${String(limit)}`);
        assert.equal(Error.stackTraceLimit, limit, 'the page\'s value is back');
      }
      Error.stackTraceLimit = 50;
      read();
      assert.equal(Error.stackTraceLimit, 50);

      let gets = 0;
      Object.defineProperty(Error, 'stackTraceLimit', { configurable: true, enumerable: true, get() { gets += 1; return 0; }, set() {} });
      assert.equal(read(), 'ReferenceError');
      assert.equal(gets, 0);
      assert.equal(typeof Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit').get, 'function');
    });
  });
});

// Last: a property that cannot be reconfigured stays for the rest of the run.
test('a prepareStackTrace the page has locked is left alone', () => {
  trapped('never-in-any-stack', (read) => {
    let asked = 0;
    Object.defineProperty(Error, 'prepareStackTrace', { configurable: false, writable: true, enumerable: false, value: () => { asked += 1; return 'locked'; } });
    try {
      assert.equal(read(), 'kept');
      assert.equal(asked, 1, 'it cannot be shadowed, so the page\'s function is what formats the stack');
      assert.equal(Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace').configurable, false);
    } finally {
      Error.prepareStackTrace = undefined;
    }
  });
});
