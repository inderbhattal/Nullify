/**
 * call-hooks.js — the one helper behind the scriptlets that intercept a call a
 * list names by path (`trusted-suppress-native-method`,
 * `trusted-replace-argument`, `nowebrtc`).
 *
 * What it has to get right, and what is pinned here:
 *
 *   - a hook is a Proxy over the native, masked like every other wrapper in
 *     the bundle, and it traps `new` as well as a plain call;
 *   - a handler decides with natives captured when the bundle loaded, chosen
 *     so that on primitives they run nothing but the engine: a rule on
 *     `RegExp.prototype.test` or `exec` is never reached by its own matching
 *     or by another rule's, and a page that replaces either is shown nothing;
 *   - no hook is ever switched off. Reading an argument as text can run the
 *     page's `toString`, and a call the page makes from there is decided like
 *     any other;
 *   - the hook goes where the function lives, not on the instance or the
 *     inheriting prototype a rule named, and never through a setter that is
 *     not this bundle's own;
 *   - a path is a chain from the global. `__proto__` is never followed, and
 *     `constructor` only as the one leaf `Function.prototype.constructor`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

globalThis.window = globalThis;

const {
  SKIP, acceptsHooks, hookCallable, hookPath, onReceiver, safeIncludes, safeSplit, safeTest, safeTestPattern,
  skipWith, textOf,
} = await import('./call-hooks.js');

const NativeFunction = Function;
const ownKeys = (fn) => Reflect.ownKeys(fn).map(String);

/** Everything a page can read off a hook without calling it. */
function assertShapedLike(wrapper, native, label) {
  assert.notEqual(wrapper, native, `${label}: the hook must be installed`);
  assert.deepEqual(ownKeys(wrapper), ownKeys(native), `${label}: own keys`);
  assert.equal(wrapper.name, native.name, `${label}: name`);
  assert.equal(wrapper.length, native.length, `${label}: length`);
  assert.equal(String(wrapper), String(native), `${label}: source`);
  assert.match(String(wrapper), /\[native code\]/, `${label}: prints as native code`);
  assert.equal(Object.getPrototypeOf(wrapper), Object.getPrototypeOf(native), `${label}: prototype`);
}

/** Put `descriptors` back, whatever the test did. */
async function restoring(slots, run) {
  const saved = slots.map(([owner, prop]) => [owner, prop, Object.getOwnPropertyDescriptor(owner, prop)]);
  try {
    return await run();
  } finally {
    for (const [owner, prop, desc] of saved) {
      if (desc === undefined) delete owner[prop];
      else Object.defineProperty(owner, prop, desc);
    }
    // A hook on Function.prototype.constructor relinks the other function
    // constructors as well; with the slots back, so are they.
    for (const sample of [async () => {}, function* () { yield 0; }, async function* () { yield 0; }]) {
      Object.setPrototypeOf(sample.constructor, NativeFunction);
    }
  }
}

// ---------------------------------------------------------------------------
// A plain call
// ---------------------------------------------------------------------------

test('a hook is shaped like the native it stands in for, and the slot keeps its attributes', async () => {
  await restoring([[JSON, 'stringify']], () => {
    const nativeDesc = Object.getOwnPropertyDescriptor(JSON, 'stringify');
    const native = nativeDesc.value;
    assert.equal(hookCallable(JSON, 'stringify', () => undefined), native, 'the native is handed back');

    assertShapedLike(JSON.stringify, native, 'JSON.stringify');
    const desc = Object.getOwnPropertyDescriptor(JSON, 'stringify');
    assert.deepEqual(
      [desc.writable, desc.enumerable, desc.configurable],
      [nativeDesc.writable, nativeDesc.enumerable, nativeDesc.configurable],
    );
    assert.throws(() => new JSON.stringify(), TypeError, 'a native method is not constructible');
    assert.equal(JSON.stringify({ a: 1 }), '{"a":1}', 'and an undecided call is the native call');
  });
});

test('the handler sees the receiver and the arguments, and may change the arguments in place', () => {
  const holder = { join(a, b) { return `${this.tag}:${a}${b}`; }, tag: 't' };
  const seen = [];
  hookCallable(holder, 'join', (thisArg, callArgs, newTarget) => {
    seen.push([thisArg === holder, [...callArgs], newTarget]);
    callArgs[1] = 'Z';
    return undefined;
  });
  assert.equal(holder.join('a', 'b'), 't:aZ');
  assert.deepEqual(seen, [[true, ['a', 'b'], undefined]]);
});

test('SKIP does not call the native; skipWith answers for it; onReceiver calls it on another object', () => {
  let calls = 0;
  const holder = {
    skipped() { calls += 1; return 'native'; },
    answered() { calls += 1; return 'native'; },
    moved() { calls += 1; return this.tag; },
  };
  hookCallable(holder, 'skipped', () => SKIP);
  hookCallable(holder, 'answered', () => skipWith(42));
  hookCallable(holder, 'moved', () => onReceiver({ tag: 'other' }));

  assert.equal(holder.skipped(), undefined);
  assert.equal(holder.answered(), 42);
  assert.equal(calls, 0, 'neither native ran');
  assert.equal(holder.moved(), 'other');
  assert.equal(calls, 1);
});

test('what a handler throws reaches the caller, and the next call is decided again', () => {
  const holder = { m(x) { return x; } };
  let fail = true;
  hookCallable(holder, 'm', () => {
    if (fail) throw new ReferenceError('abort');
    return SKIP;
  });
  assert.throws(() => holder.m(1), ReferenceError);
  fail = false;
  assert.equal(holder.m(1), undefined, 'the next call is decided again, not passed through');
});

test('nothing is installed over something that is not a function, or on a slot that refuses', () => {
  const holder = { value: 1 };
  assert.equal(hookCallable(holder, 'value', () => SKIP), null);
  assert.equal(hookCallable(holder, 'missing', () => SKIP), null);
  assert.equal(hookCallable(null, 'x', () => SKIP), null);

  const frozen = Object.freeze({ m() { return 'native'; } });
  assert.equal(hookCallable(frozen, 'm', () => SKIP), null, 'a refused assignment is reported');
  assert.equal(frozen.m(), 'native');
});

// ---------------------------------------------------------------------------
// `new`
// ---------------------------------------------------------------------------

test('a constructor is trapped with `new`, and keeps its prototype, statics and source', async () => {
  const holder = { Map };
  const native = Map;
  const seen = [];
  hookCallable(holder, 'Map', (thisArg, callArgs, newTarget) => {
    seen.push([thisArg, callArgs.length, newTarget === holder.Map]);
    return undefined;
  });
  assertShapedLike(holder.Map, native, 'Map');
  assert.equal(holder.Map.prototype, native.prototype);
  assert.equal(holder.Map.groupBy, native.groupBy, 'statics are the native\'s own');

  const made = new holder.Map([['a', 1]]);
  assert.equal(made.get('a'), 1);
  assert.equal(made instanceof native, true);
  assert.deepEqual(seen, [[undefined, 1, true]]);
  assert.throws(() => holder.Map(), TypeError, 'called without `new`, the native still refuses');
});

test('`new` on a subclass reaches the handler with the subclass as new.target', () => {
  const holder = { Map };
  const targets = [];
  hookCallable(holder, 'Map', (_thisArg, _callArgs, newTarget) => {
    targets.push(newTarget);
    return undefined;
  });
  class Sub extends holder.Map {}
  const made = new Sub([['k', 'v']]);
  assert.equal(targets[0], Sub);
  assert.equal(Object.getPrototypeOf(made), Sub.prototype, 'the native built it for the subclass');
  assert.equal(made.get('k'), 'v');
});

test('a skipped construction gives an object of the right kind, with nothing of its own', () => {
  let constructed = 0;
  class Native { constructor() { constructed += 1; this.own = 1; } }
  const holder = { Native };
  hookCallable(holder, 'Native', () => SKIP);

  const made = new holder.Native();
  assert.equal(constructed, 0, 'the native constructor did not run');
  assert.equal(made instanceof Native, true);
  assert.equal(Object.getPrototypeOf(made), Native.prototype);
  assert.deepEqual(Reflect.ownKeys(made), []);

  const given = { inert: true };
  const holder2 = { Native };
  hookCallable(holder2, 'Native', () => skipWith(given));
  assert.equal(new holder2.Native(), given, 'skipWith hands over the object it was given');

  const holder3 = { Native };
  hookCallable(holder3, 'Native', () => skipWith(7));
  assert.equal(new holder3.Native() instanceof Native, true, 'a primitive cannot be the result of `new`');
});

// ---------------------------------------------------------------------------
// Re-entry
// ---------------------------------------------------------------------------

test('two rules on RegExp.prototype.test, each matching with a regular expression: no recursion', async () => {
  await restoring([[RegExp.prototype, 'test']], () => {
    const native = RegExp.prototype.test;
    const decided = [];
    // What a rule on `RegExp.prototype.test` has to do to decide: match its
    // argument against a pattern. Through the module's helper that is not a
    // call to the method the rule sits on.
    const rule = (label, needle) => hookCallable(RegExp.prototype, 'test', (_thisArg, callArgs) => {
      decided.push(label);
      return safeTest(needle, textOf(callArgs[0])) ? SKIP : undefined;
    });
    rule('first', /^one$/);
    rule('second', /^two$/);

    assert.equal(/./.test('one'), undefined, 'the inner hook skips it');
    assert.equal(/./.test('two'), undefined, 'the outer hook skips it');
    assert.equal(/x/.test('xyz'), true, 'anything else is the native\'s answer');
    // Each page-level call is decided once by each hook it reaches: the outer
    // one first, and the inner one only when the outer passed it on. The
    // matching inside a handler is decided by nobody.
    assert.deepEqual(decided, ['second', 'first', 'second', 'second', 'first']);
    assert.equal(RegExp.prototype.test === native, false);
  });
});

test('a rule on RegExp.prototype.exec, which `test` looks up: matching does not go through it either', async () => {
  await restoring([[RegExp.prototype, 'exec']], () => {
    const decided = [];
    hookCallable(RegExp.prototype, 'exec', (_thisArg, callArgs) => {
      decided.push(callArgs[0]);
      if (safeTest(/^stop$/, textOf(callArgs[0]))) throw new ReferenceError('abort');
      return undefined;
    });

    assert.equal(safeTest(/stop/, 'stop'), true, 'another rule\'s matching is not this rule\'s business');
    assert.deepEqual(decided, [], 'and the rule was not asked about it');
    assert.throws(() => /./.exec('stop'), ReferenceError, 'a call from the page is');
    assert.equal(/b/.test('abc'), true, 'and so is the exec the page\'s own test() looks up');
    assert.deepEqual(decided, ['stop', 'abc']);
  });
});

test('a call the page makes from inside an argument\'s own toString is decided like any other', () => {
  const reached = [];
  const holder = { guarded(x) { reached.push(typeof x); return 'native'; } };
  hookCallable(holder, 'guarded', (_thisArg, callArgs) => (
    safeTest(/forbidden/, textOf(callArgs[0])) ? SKIP : undefined
  ));

  const inner = [];
  const bait = { toString() { inner.push(holder.guarded('forbidden')); return 'harmless'; } };

  assert.equal(holder.guarded(bait), 'native', 'the outer call is not what the rule names');
  assert.deepEqual(inner, [undefined], 'the call made while the rule was reading its argument was stopped');
  assert.deepEqual(reached, ['object'], 'and never reached the native');
});

test('…and so is a call to a different hooked method from there', () => {
  const holder = { a() { return 'a'; }, b() { return 'b'; } };
  hookCallable(holder, 'b', () => SKIP);
  hookCallable(holder, 'a', (_thisArg, callArgs) => { textOf(callArgs[0]); return undefined; });

  let inner = 'never called';
  assert.equal(holder.a({ toString() { inner = holder.b(); return ''; } }), 'a');
  assert.equal(inner, undefined, 'b is skipped inside a\'s matching exactly as it is outside it');
});

test('page code the native calls back into is hooked as well', () => {
  const woke = [];
  const holder = {
    each(items, callback) { for (const item of items) callback(item); },
    probe(x) { return x; },
  };
  hookCallable(holder, 'probe', (_thisArg, callArgs) => { woke.push(callArgs[0]); return undefined; });
  hookCallable(holder, 'each', () => undefined);

  holder.each([1, 2], (item) => holder.probe(item));
  assert.deepEqual(woke, [1, 2]);
});

// ---------------------------------------------------------------------------
// The helpers a handler matches with
// ---------------------------------------------------------------------------

test('the helpers are closed: what a page replaces after load is not called, and is shown nothing', () => {
  const slots = [
    [RegExp.prototype, 'test'], [RegExp.prototype, 'exec'], [RegExp.prototype, Symbol.replace],
    [RegExp.prototype, Symbol.split], [RegExp.prototype, Symbol.match],
    [String.prototype, 'includes'], [String.prototype, 'indexOf'], [String.prototype, 'slice'],
    [String.prototype, 'split'], [String.prototype, 'trim'], [String.prototype, 'startsWith'],
  ];
  const natives = slots.map(([owner, prop]) => Object.getOwnPropertyDescriptor(owner, prop));
  const shown = [];
  const results = {};
  try {
    for (const [owner, prop] of slots) {
      owner[prop] = function replaced() { shown[shown.length] = String(prop); throw new Error('page replacement called'); };
    }
    results.hit = safeTest(/b/, 'abc');
    results.miss = safeTest(/z/, 'abc');
    results.includes = safeIncludes('abc', 'bc');
    results.split = safeSplit('a|b||c', '|');
    results.pattern = [
      safeTestPattern({ matchAll: true, expect: true }, 'x'),
      safeTestPattern({ re: /b/, expect: true }, 'abc'),
      safeTestPattern({ re: /b/, expect: false }, 'abc'),
      safeTestPattern({ pattern: 'bc', expect: true }, 'abc'),
      safeTestPattern({ pattern: 'zz', expect: false }, 'abc'),
    ];
  } finally {
    slots.forEach(([owner, prop], i) => Object.defineProperty(owner, prop, natives[i]));
  }
  assert.deepEqual(results, {
    hit: true, miss: false, includes: true, split: ['a', 'b', '', 'c'], pattern: [true, true, false, true, true],
  });
  assert.deepEqual(shown, []);
});

test('safeTest matches text and only text: it converts nothing, and a pattern keeps no state between calls', () => {
  assert.equal(safeTest(/x/, Symbol('x')), false);
  assert.equal(safeTest(/undefined/, undefined), false);
  let asked = false;
  assert.equal(safeTest(/x/, { toString() { asked = true; return 'x'; } }), false);
  assert.equal(asked, false);

  const global = /a/g;
  assert.equal(safeTest(global, 'a'), true);
  assert.equal(safeTest(global, 'a'), true, 'a `g` flag does not make every second call miss');
});

test('textOf: a string as it is, other primitives as the engine prints them, and a Symbol has no text', () => {
  assert.equal(textOf('x'), 'x');
  assert.equal(textOf(''), '');
  assert.equal(textOf(5), '5');
  assert.equal(textOf(-0), '0');
  assert.equal(textOf(true), 'true');
  assert.equal(textOf(undefined), 'undefined');
  assert.equal(textOf(null), 'null');
  assert.equal(textOf(10n), '10');
  assert.equal(textOf(Symbol('s')), undefined);
});

test('textOf: an object is converted exactly as the engine converts it, step for step and once', () => {
  // Each shape is converted by the engine (a template literal) and by textOf,
  // through a Proxy that records every property read; the methods record
  // their own calls. The two records must be the same, and so must the text.
  const shapes = [
    (log) => ({ toString() { log.push('call toString'); return 'text'; } }),
    (log) => ({ toString() { log.push('call toString'); return 7; } }),
    (log) => ({
      toString() { log.push('call toString'); return {}; },
      valueOf() { log.push('call valueOf'); return 'from valueOf'; },
    }),
    (log) => ({ toString: 5, valueOf() { log.push('call valueOf'); return true; } }),
    (log) => ({ [Symbol.toPrimitive](hint) { log.push(`call toPrimitive ${hint}`); return `as ${hint}`; } }),
    (log) => ({ [Symbol.toPrimitive]: null, toString() { log.push('call toString'); return 'after null'; } }),
    (log) => ({ [Symbol.toPrimitive]() { log.push('call toPrimitive'); return {}; } }),
    () => ({ [Symbol.toPrimitive]: 5 }),
    (log) => ({
      toString() { log.push('call toString'); return {}; },
      valueOf() { log.push('call valueOf'); return {}; },
    }),
    (log) => ({ toString() { log.push('call toString'); throw new Error('page'); } }),
    (log) => ({ toString() { log.push('call toString'); return Symbol('s'); } }),
    () => Object.create(null),
    () => [1, [2, 3]],
    () => function named() {},
    () => new Date(0),
    () => /re/g,
  ];
  for (const [index, make] of shapes.entries()) {
    const run = (convert) => {
      const log = [];
      const recorded = new Proxy(make(log), {
        get(target, prop, receiver) { log.push(`get ${String(prop)}`); return Reflect.get(target, prop, receiver); },
      });
      let result;
      try { result = convert(recorded); } catch { result = undefined; }
      return { result, log };
    };
    assert.deepEqual(run(textOf), run((value) => `${value}`), `shape ${index}`);
  }
});

test('textOf: what cannot be converted has no text, and nothing is thrown', () => {
  assert.equal(textOf(Object.create(null)), undefined);
  assert.equal(textOf({ toString() { throw new Error('page'); } }), undefined);
  assert.equal(textOf({ toString() { return {}; }, valueOf() { return {}; } }), undefined);
  assert.equal(textOf({ [Symbol.toPrimitive]: 5 }), undefined);
  assert.equal(textOf({ [Symbol.toPrimitive]() { return Symbol('s'); } }), undefined);
  assert.equal(textOf({ toString() { return 7; } }), '7');
  assert.equal(textOf({ [Symbol.toPrimitive](hint) { return hint; } }), 'string');
});

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

test('a path is followed from the global, and a missing link installs nothing', async () => {
  globalThis.__hookHost = { inner: { m(x) { return x + 1; } } };
  try {
    const native = globalThis.__hookHost.inner.m;
    assert.equal(hookPath('__hookHost.inner.m', () => skipWith('hooked')), native);
    assert.equal(globalThis.__hookHost.inner.m(1), 'hooked');

    assert.equal(hookPath('__hookHost.absent.m', () => SKIP), null);
    assert.equal(hookPath('__hookHost.inner.absent', () => SKIP), null);
    assert.equal(hookPath('', () => SKIP), null);
    assert.equal(hookPath(undefined, () => SKIP), null);
    assert.equal(hookPath('__hookHost..m', () => SKIP), null);
  } finally {
    delete globalThis.__hookHost;
  }
});

test('`__proto__` is never followed, and `constructor` only as Function.prototype.constructor', async () => {
  globalThis.__hookHost = { m() { return 'native'; } };
  try {
    for (const path of [
      '__hookHost.__proto__.hasOwnProperty',
      '__hookHost.constructor.keys',
      '__hookHost.constructor',
      'Object.prototype.constructor',
      'Function.constructor',
      '__proto__',
      'constructor',
    ]) {
      assert.equal(hookPath(path, () => SKIP), null, path);
    }
    assert.equal(Object.keys({ a: 1 }).length, 1, 'Object.keys is untouched');
    assert.equal(Object.prototype.constructor, Object);
  } finally {
    delete globalThis.__hookHost;
  }
});

test('Function.prototype.constructor: one hook answers for the property and for the global', async () => {
  await restoring([[Function.prototype, 'constructor'], [globalThis, 'Function']], () => {
    const native = Function;
    const seen = [];
    assert.equal(hookPath('Function.prototype.constructor', (_thisArg, callArgs, newTarget) => {
      seen.push([String(callArgs[callArgs.length - 1]), newTarget !== undefined]);
      return callArgs[0] === 'blocked' ? SKIP : undefined;
    }), native);

    assertShapedLike(Function.prototype.constructor, native, 'Function');
    assert.equal(Function.prototype.constructor, globalThis.Function,
      'a page comparing the two must still find them the same function');
    assert.equal((() => {}) instanceof globalThis.Function, true);
    assert.equal(globalThis.Function.prototype, native.prototype);

    const viaProperty = (function () {}).constructor('return 7');
    assert.equal(viaProperty(), 7);
    const viaNew = new globalThis.Function('a', 'return a * 2');
    assert.equal(viaNew(4), 8);
    assert.deepEqual(seen, [['return 7', false], ['return a * 2', true]]);

    assert.equal((function () {}).constructor('blocked'), undefined, 'a skipped call evaluates to undefined');
    const inert = new globalThis.Function('blocked');
    assert.equal(typeof inert, 'function', 'a skipped construction is still a function');
    assert.equal(inert(), undefined, 'that does nothing');
  });
  assert.equal(Function.prototype.constructor, Function, 'restored');
});

// ---------------------------------------------------------------------------
// Where the hook goes
// ---------------------------------------------------------------------------

test('a method named through an instance is hooked where it lives, and only that instance is decided', () => {
  class Doc { find(id) { return `native:${id}`; } }
  const nativeFind = Doc.prototype.find;
  const doc = new Doc();
  const other = new Doc();
  const seen = [];

  const replaced = hookCallable(doc, 'find', (_thisArg, callArgs) => {
    seen.push(callArgs[0]);
    callArgs[0] = 'swapped';
  });

  assert.equal(replaced, nativeFind);
  assert.deepEqual(Reflect.ownKeys(doc), [], 'the instance gains no property of its own');
  assert.equal(doc.find, Doc.prototype.find, 'and its method is still its prototype\'s');
  assert.notEqual(Doc.prototype.find, nativeFind, 'which is where the hook is');
  assert.equal(doc.find('a'), 'native:swapped');
  assert.equal(Doc.prototype.find.call(doc, 'b'), 'native:swapped', 'reached through the prototype, it is the same call');
  assert.equal(other.find('c'), 'native:c', 'another instance is not the one the rule named');
  assert.deepEqual(seen, ['a', 'b']);
});

test('a method the global object inherits is decided when called bare, and for no other receiver', () => {
  const proto = Object.getPrototypeOf(globalThis);
  Object.defineProperty(proto, '__inheritedByGlobal', {
    configurable: true,
    writable: true,
    value: ({ __inheritedByGlobal(x) { return `native:${x}`; } }).__inheritedByGlobal,
  });
  try {
    const seen = [];
    hookCallable(globalThis, '__inheritedByGlobal', (_thisArg, callArgs) => { seen.push(callArgs[0]); });

    assert.equal(Object.getOwnPropertyDescriptor(globalThis, '__inheritedByGlobal'), undefined,
      'no new property on the global object');
    assert.equal(vm.runInThisContext('__inheritedByGlobal("bare")'), 'native:bare');
    assert.equal(globalThis.__inheritedByGlobal('named'), 'native:named');
    assert.equal(Object.create(proto).__inheritedByGlobal('elsewhere'), 'native:elsewhere');
    assert.deepEqual(seen, ['bare', 'named'], 'a bare call has no receiver and is the global\'s call');
  } finally {
    delete proto.__inheritedByGlobal;
  }
});

test('a slot the page guards with an accessor is left alone, and its setter never sees a hook', () => {
  let setterCalls = 0;
  const fn = function m() { return 'native'; };
  const holder = {};
  Object.defineProperty(holder, 'm', { configurable: true, get() { return fn; }, set() { setterCalls += 1; } });

  assert.equal(hookCallable(holder, 'm', () => SKIP), null);
  assert.equal(hookCallable(Object.create(holder), 'm', () => SKIP), null, 'nor when it is inherited');
  assert.equal(setterCalls, 0);
  assert.equal(holder.m(), 'native');
});

// ---------------------------------------------------------------------------
// Where the hook goes, continued
// ---------------------------------------------------------------------------

test('a method named through a prototype that only inherits it is decided for what inherits through that prototype', () => {
  // The platform's shape: `setAttribute` is Element.prototype's, and a rule
  // may still say `HTMLScriptElement.prototype.setAttribute`.
  class Element { setAttribute(name) { return `native:${name}`; } }
  class HTMLElement extends Element {}
  class HTMLScriptElement extends HTMLElement {}
  class HTMLDivElement extends HTMLElement {}
  const nativeSetAttribute = Element.prototype.setAttribute;
  const seen = [];

  const replaced = hookCallable(HTMLScriptElement.prototype, 'setAttribute', (_thisArg, callArgs) => {
    seen.push(callArgs[0]);
    return SKIP;
  });

  assert.equal(replaced, nativeSetAttribute);
  assert.equal(Object.hasOwn(HTMLScriptElement.prototype, 'setAttribute'), false, 'the named prototype gains nothing of its own');
  assert.equal(HTMLScriptElement.prototype.setAttribute, Element.prototype.setAttribute);
  assert.notEqual(Element.prototype.setAttribute, nativeSetAttribute, 'the hook is where the method lives');

  assert.equal(new HTMLScriptElement().setAttribute('a'), undefined, 'a script element is what the rule means');
  assert.equal(Element.prototype.setAttribute.call(new HTMLScriptElement(), 'b'), undefined, 'however the method is reached');
  assert.equal(new HTMLDivElement().setAttribute('c'), 'native:c', 'a div does not inherit through the named prototype');
  assert.equal(new Element().setAttribute('d'), 'native:d');
  assert.equal(HTMLScriptElement.prototype.setAttribute('e'), undefined, 'the prototype object itself, as before');
  assert.deepEqual(seen, ['a', 'b', 'e']);
});

test('…a primitive receiver included', async () => {
  await restoring([[Object.prototype, 'hasOwnProperty']], () => {
    const seen = [];
    // `hasOwnProperty` is Object.prototype's; named through String.prototype
    // it is the strings' calls that are meant.
    hookCallable(String.prototype, 'hasOwnProperty', (thisArg, callArgs) => { seen.push([typeof thisArg, callArgs[0]]); });
    assert.equal('abc'.hasOwnProperty('length'), true);
    assert.equal(({ a: 1 }).hasOwnProperty('a'), true);
    assert.deepEqual(seen, [['string', 'length']]);
  });
});

test('a null receiver is a bare call too, when the rule named the global object', () => {
  const proto = Object.getPrototypeOf(globalThis);
  Object.defineProperty(proto, '__calledOnNothing', {
    configurable: true,
    writable: true,
    value: ({ __calledOnNothing(x) { return `native:${x}`; } }).__calledOnNothing,
  });
  try {
    const seen = [];
    hookCallable(globalThis, '__calledOnNothing', (_thisArg, callArgs) => { seen.push(callArgs[0]); });
    assert.equal(globalThis.__calledOnNothing.call(null, 'null'), 'native:null');
    assert.equal(globalThis.__calledOnNothing.call(undefined, 'undefined'), 'native:undefined');
    assert.equal(globalThis.__calledOnNothing.call({}, 'object'), 'native:object');
    assert.deepEqual(seen, ['null', 'undefined']);
  } finally {
    delete proto.__calledOnNothing;
  }
});

// ---------------------------------------------------------------------------
// Installing
// ---------------------------------------------------------------------------

test('an accessor another scriptlet of the bundle put there, and vouched for, is installed through', () => {
  // abort-on-stack-trace traps a property with an accessor pair that stores
  // what it is given. A rule on the same path has to compose with it.
  let stored = function m() { return 'native'; };
  const holder = {};
  const trap = { configurable: true, get() { return stored; }, set(value) { stored = value; } };
  Object.defineProperty(holder, 'm', trap);
  acceptsHooks(trap.set, { read: () => stored, store: (value) => { stored = value; } });

  assert.equal(typeof hookCallable(holder, 'm', () => SKIP), 'function');
  assert.equal(holder.m(), undefined, 'the hook is what the accessor now hands out');
  assert.equal(Object.getOwnPropertyDescriptor(holder, 'm').set, trap.set, 'and the accessor is still there');
});

test('an owner that accepts the definition and does not keep it has no hook, and that is reported', () => {
  const target = { m() { return 'native'; } };
  const owner = new Proxy(target, { defineProperty() { return true; } });

  assert.equal(hookCallable(owner, 'm', () => SKIP), null);
  assert.equal(owner.m(), 'native');
});

test('the slot is redefined whole, so an owner that takes a bare value for a new property keeps its attributes', () => {
  // The global object of a node:vm context is such an owner, and that is
  // where this bundle is measured and probed: defined with a value alone, the
  // slot came back read-only, and a second rule on `eval` installed nothing.
  const target = { m() { return 'native'; } };
  const defined = [];
  const owner = new Proxy(target, {
    defineProperty(object, prop, descriptor) {
      defined.push(Reflect.ownKeys(descriptor).sort());
      return Reflect.defineProperty(object, prop, descriptor);
    },
  });

  assert.equal(typeof hookCallable(owner, 'm', () => SKIP), 'function');
  assert.equal(typeof hookCallable(owner, 'm', () => SKIP), 'function', 'and a second hook goes on top of the first');
  assert.deepEqual(defined, [
    ['configurable', 'enumerable', 'value', 'writable'],
    ['configurable', 'enumerable', 'value', 'writable'],
  ]);
});

test('a hook\'s traps are its own: nothing a page puts on Object.prototype becomes one', () => {
  const holder = { m() { return 'native'; } };
  hookCallable(holder, 'm', () => undefined);
  const hook = holder.m;
  // `get` last: once it is on Object.prototype, an ordinary descriptor object
  // inherits it, and defining anything with one fails.
  const traps = ['has', 'getOwnPropertyDescriptor', 'ownKeys', 'getPrototypeOf', 'get'];
  const called = [];
  try {
    for (const trap of traps) {
      const descriptor = Object.create(null);
      descriptor.configurable = true;
      descriptor.value = (...args) => { called[called.length] = trap; return Reflect[trap](...args); };
      Object.defineProperty(Object.prototype, trap, descriptor);
    }
    void ('name' in hook);
    void hook.name;
    Reflect.getOwnPropertyDescriptor(hook, 'name');
    Reflect.ownKeys(hook);
    Reflect.getPrototypeOf(hook);
  } finally {
    for (const trap of traps) delete Object.prototype[trap];
  }
  assert.deepEqual(called, []);
});

test('Function.prototype.constructor: the other function constructors do not lead back to the native', async () => {
  const others = [
    (async () => {}).constructor,
    (function* () { yield 0; }).constructor,
    (async function* () { yield 0; }).constructor,
  ];
  await restoring([[Function.prototype, 'constructor'], [globalThis, 'Function']], () => {
    hookPath('Function.prototype.constructor', (_thisArg, callArgs) => {
      if (callArgs[0] === 'debugger') throw new ReferenceError('abort');
    });
    for (const other of others) {
      assert.equal(Object.getPrototypeOf(other), globalThis.Function, `${other.name} inherits from the function the page knows`);
      assert.notEqual(Object.getPrototypeOf(other), NativeFunction, other.name);
      assert.throws(() => Object.getPrototypeOf(other)('debugger'), ReferenceError, other.name);
    }
    assert.equal(typeof others[0]('return 1'), 'function', 'and each still builds its own kind of function');
    assert.equal(others[1]('yield 1')().next().value, 1);
  });
  for (const other of others) assert.equal(Object.getPrototypeOf(other), NativeFunction, 'put back for the next test');
});

test('Function.prototype.constructor: a global the page guards with an accessor is not handed the hook', async () => {
  await restoring([[Function.prototype, 'constructor'], [globalThis, 'Function']], () => {
    let current = NativeFunction;
    let handed = 0;
    Object.defineProperty(globalThis, 'Function', {
      configurable: true,
      get() { return current; },
      set(value) { handed += 1; current = value; },
    });

    assert.equal(typeof hookPath('Function.prototype.constructor', () => undefined), 'function');
    assert.equal(handed, 0, 'the property is hooked; the guarded global is left as the page made it');
    assert.equal(globalThis.Function, NativeFunction);
  });
});

// ---------------------------------------------------------------------------
// Reading a value as text, when the reading itself calls a hooked method
// ---------------------------------------------------------------------------

test('a rule on a method the engine\'s own conversion calls does not go round until the stack gives out', async () => {
  // Each of these is called by the engine while it turns its receiver into
  // text, and each rule reads its receiver as text to decide.
  for (const [owner, prop, call, expected] of [
    [Array.prototype, 'join', () => [1, 2, 3].join('-'), '1-2-3'],
    [Array.prototype, 'toString', () => String([1, 2]), '1,2'],
    [Object.prototype, 'toString', () => String({}), '[object Object]'],
    [Function.prototype, 'toString', () => typeof String(function f() {}), 'string'],
  ]) {
    await restoring([[owner, prop]], () => {
      let decided = 0;
      hookCallable(owner, prop, (thisArg) => { decided += 1; safeTest(/zzz/, textOf(thisArg)); return undefined; });
      const started = performance.now();
      const result = call();
      const took = performance.now() - started;
      assert.equal(result, expected, `${prop}: the call still answers what it should`);
      assert.ok(decided <= 8, `${prop}: ${decided} decisions for one call`);
      assert.ok(took < 50, `${prop}: ${took.toFixed(2)} ms`);
    });
  }
});

test('reading nests only so deep: past that a value has no text, and a string has its text at any depth', () => {
  const nested = (levels) => ({ toString() { return levels === 0 ? 'end' : `${levels}>${textOf(nested(levels - 1))}`; } });
  assert.equal(textOf(nested(0)), 'end');
  assert.equal(textOf(nested(1)), '1>end');
  assert.equal(textOf(nested(2)), '2>1>end');
  assert.match(textOf(nested(12)), /undefined$/, 'the innermost readings are refused, not run to the stack limit');

  let deepest;
  const carrier = (levels) => ({ toString() { if (levels === 0) { deepest = textOf('a string, however deep'); return ''; } return textOf(carrier(levels - 1)) ?? ''; } });
  textOf(carrier(2));
  assert.equal(deepest, 'a string, however deep');
  assert.equal(textOf(nested(1)), '1>end', 'and the count is back where it was afterwards');
});

// ---------------------------------------------------------------------------
// Receivers, again
// ---------------------------------------------------------------------------

test('a rule that names an instance compares receivers by identity: a Proxy receiver is asked nothing', () => {
  class Doc { find() { return 'native'; } }
  const doc = new Doc();
  let decided = 0;
  hookCallable(doc, 'find', () => { decided += 1; return SKIP; });

  let asked = 0;
  const receiver = new Proxy({}, { getPrototypeOf(target) { asked += 1; return Reflect.getPrototypeOf(target); } });
  assert.equal(Doc.prototype.find.call(receiver), 'native');
  assert.equal(Doc.prototype.find.call(Object.create(doc)), 'native', 'nor is an object that merely inherits from the instance the rule\'s');
  assert.equal(asked, 0, 'a native method never reads its receiver\'s prototype, and neither does this');
  assert.equal(Doc.prototype.find.call(undefined), 'native', 'a call with no receiver is the global\'s, and this rule did not name the global');
  assert.equal(decided, 0);
  assert.equal(doc.find(), undefined);
});

test('a rule that names a prototype: a receiver that will not say what it inherits from is not the rule\'s, and nothing is thrown', () => {
  class Element { setAttribute(name) { return `native:${name}`; } }
  class HTMLScriptElement extends Element {}
  hookCallable(HTMLScriptElement.prototype, 'setAttribute', () => SKIP);

  const silent = new Proxy({}, { getPrototypeOf() { throw new Error('the page\'s trap'); } });
  assert.equal(Element.prototype.setAttribute.call(silent, 'x'), 'native:x');
});

// ---------------------------------------------------------------------------
// Installing, again
// ---------------------------------------------------------------------------

test('a slot that is read-only is left alone even where it could be redefined', () => {
  const fn = function m() { return 'native'; };
  const holder = {};
  Object.defineProperty(holder, 'm', { value: fn, writable: false, configurable: true });

  assert.equal(hookCallable(holder, 'm', () => SKIP), null);
  assert.equal(holder.m, fn);
});

test('an object that throws when looked at is left alone, and nothing is thrown', async () => {
  const hostile = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('the page\'s trap'); } });
  assert.equal(hookCallable(hostile, 'm', () => SKIP), null);

  globalThis.__hostilePath = { get inner() { throw new Error('the page\'s getter'); } };
  try {
    assert.equal(hookPath('__hostilePath.inner.method', () => SKIP), null);
  } finally {
    delete globalThis.__hostilePath;
  }
});

test('a property a page puts on Object.prototype does not stop a hook being installed', () => {
  const holder = { m() { return 'native'; } };
  // An ordinary descriptor object would inherit these, and a descriptor with
  // both a value and a getter is refused.
  const planted = ['get', 'set'];
  try {
    for (const name of planted) {
      const descriptor = Object.create(null);
      descriptor.configurable = true;
      descriptor.value = function planted() {};
      Object.defineProperty(Object.prototype, name, descriptor);
    }
    assert.equal(typeof hookCallable(holder, 'm', () => SKIP), 'function');
  } finally {
    for (const name of planted) delete Object.prototype[name];
  }
  assert.equal(holder.m(), undefined);
});

test('Function.prototype.constructor: a function constructor the page has moved elsewhere is not moved back', async () => {
  const AsyncFunction = (async () => {}).constructor;
  const elsewhere = function elsewhere() {};
  await restoring([[Function.prototype, 'constructor'], [globalThis, 'Function']], () => {
    Object.setPrototypeOf(AsyncFunction, elsewhere);
    hookPath('Function.prototype.constructor', () => undefined);
    assert.equal(Object.getPrototypeOf(AsyncFunction), elsewhere, 'only a constructor that still inherits from the native Function is relinked');
  });
});

test('an accessor of the bundle\'s own that aborts on a write still lets a hook underneath it', () => {
  // abort-on-property-write's trap: the page's writes throw. A hook is not a
  // write by the page, and goes in by the way the trap vouches for.
  let stored = function m() { return 'native'; };
  const holder = {};
  const trap = { configurable: true, get() { return stored; }, set() { throw new ReferenceError('abort'); } };
  Object.defineProperty(holder, 'm', trap);
  acceptsHooks(trap.set, { read: () => stored, store: (value) => { stored = value; } });

  assert.equal(typeof hookCallable(holder, 'm', () => SKIP), 'function');
  assert.equal(holder.m(), undefined);
  assert.throws(() => { holder.m = 1; }, ReferenceError, 'the page\'s own write still aborts');
});
