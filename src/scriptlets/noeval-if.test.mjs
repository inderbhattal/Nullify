/**
 * noeval-if (uBO: `noeval-if`, alias `prevent-eval-if`): an `eval` whose
 * source matches the needle evaluates nothing. 152 shipped rules.
 *
 * `noeval` refuses every call by throwing; this one filters, and a call it
 * lets through must be the native call.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;

const { noEvalIf } = await import('./noeval-if.js');

const NATIVE_EVAL = Object.getOwnPropertyDescriptor(globalThis, 'eval');

function withEval(run) {
  try {
    return run();
  } finally {
    Object.defineProperty(globalThis, 'eval', NATIVE_EVAL);
    delete globalThis.__evalRan;
  }
}

test('a call whose source matches the needle evaluates nothing and returns undefined', () => {
  withEval(() => {
    noEvalIf('ads');
    globalThis.__evalRan = 0;

    assert.equal(window.eval('globalThis.__evalRan += 1; "showads"'), undefined);
    assert.equal(globalThis.__evalRan, 0, 'the matching source was not evaluated');

    assert.equal(window.eval('globalThis.__evalRan += 1; 40 + 2'), 42, 'anything else is the native eval');
    assert.equal(globalThis.__evalRan, 1);
  });
});

test('a /regex/ needle keeps its flags; a plain needle is literal text, whatever it looks like', () => {
  withEval(() => {
    noEvalIf('/adbl/i');
    assert.equal(window.eval('"ADBLock"'), undefined);
    assert.equal(window.eval('1 + 1'), 2);
  });
  withEval(() => {
    noEvalIf('/chp_?ad/');
    assert.equal(window.eval('"chpad"'), undefined);
    assert.equal(window.eval('"chp_ad"'), undefined);
    assert.equal(window.eval('"chip"'), 'chip');
  });
  withEval(() => {
    // A shipped needle that is not a valid regular expression.
    noEvalIf('l.parentNode.insertBefore(s');
    assert.equal(window.eval('"l.parentNode.insertBefore(s, l)"'), undefined);
    assert.equal(window.eval('"lXparentNode.insertBefore(s"'), 'lXparentNode.insertBefore(s',
      'the dot is a dot, not "any character"');
  });
});

test('no needle, or one that is not text: nothing is installed', () => {
  withEval(() => {
    noEvalIf('');
    noEvalIf();
    noEvalIf(42);
    noEvalIf(null);
    assert.equal(window.eval, NATIVE_EVAL.value, 'a wrapper that prevents nothing is only something to find');
  });
});

test('an argument that is not a string goes through untouched, and is never asked for its text', () => {
  withEval(() => {
    noEvalIf('ads');
    let asked = false;
    const argument = { toString() { asked = true; return 'ads'; } };

    // The native hands back anything that is not a string without looking at
    // it. Turning it into text to match it, as uBO does, is a call into page
    // code that an unhooked eval never makes.
    assert.equal(window.eval(argument), argument);
    assert.equal(asked, false);
    assert.equal(window.eval(7), 7);
    assert.equal(window.eval(), undefined);
  });
});

test('the needle is matched without anything a page can replace, and the page is never shown it', () => {
  const slots = [
    [RegExp.prototype, 'test'], [RegExp.prototype, 'exec'],
    [String.prototype, 'includes'], [String.prototype, 'indexOf'],
  ];
  const natives = slots.map(([owner, prop]) => Object.getOwnPropertyDescriptor(owner, prop));
  const shown = [];
  let prevented = 'never called';
  withEval(() => {
    try {
      noEvalIf('ads');
      for (const [owner, prop] of slots) {
        owner[prop] = function replaced() { shown[shown.length] = String(this); return null; };
      }
      prevented = window.eval('"ads"');
    } finally {
      slots.forEach(([owner, prop], i) => Object.defineProperty(owner, prop, natives[i]));
    }
  });
  assert.equal(prevented, undefined, 'a page cannot blind the needle by replacing `test`, or the `exec` it looks up');
  assert.deepEqual(shown, [], 'nor read it');
});

test('two rules on one page: each prevents what it names', () => {
  withEval(() => {
    noEvalIf('one');
    noEvalIf('two');
    assert.equal(window.eval('"one"'), undefined);
    assert.equal(window.eval('"two"'), undefined);
    assert.equal(window.eval('"three"'), 'three');
  });
});

test('known limit: through the hook a direct eval is an indirect one', () => {
  // `eval(x)` is a direct eval, with the caller's scope, only while the name
  // `eval` still means the engine's own function. A Proxy over it does not,
  // so code passed through no longer sees the caller's local variables. uBO
  // has the same limit; it is the price of filtering eval at all.
  const probe = new Function('const local = 5; return eval("typeof local");');
  assert.equal(probe(), 'number', 'baseline: unhooked, the local is visible');
  withEval(() => {
    noEvalIf('no-such-needle');
    assert.equal(probe(), 'undefined');
    globalThis.__evalRan = 3;
    assert.equal(window.eval('globalThis.__evalRan'), 3, 'globals are as visible as ever');
  });
});

test('a rule that aborts RegExp.prototype.exec does not make the needle fail open', async () => {
  const { hookCallable } = await import('./call-hooks.js');
  const nativeExec = Object.getOwnPropertyDescriptor(RegExp.prototype, 'exec');
  withEval(() => {
    try {
      noEvalIf('/chp_?ad/');
      hookCallable(RegExp.prototype, 'exec', () => { throw new ReferenceError('abort'); });
      assert.equal(window.eval('"chp_ad"'), undefined, 'prevented: neither evaluated, nor aborted by the other rule');
    } finally {
      Object.defineProperty(RegExp.prototype, 'exec', nativeExec);
    }
  });
});

test('a rule that suppresses `new Proxy`, dispatched first, does not leave eval broken', async () => {
  const { SKIP, hookCallable } = await import('./call-hooks.js');
  const nativeProxy = Object.getOwnPropertyDescriptor(globalThis, 'Proxy');
  withEval(() => {
    try {
      hookCallable(globalThis, 'Proxy', () => SKIP);
      noEvalIf('ads');
      assert.equal(typeof window.eval, 'function');
      assert.equal(window.eval('1 + 1'), 2);
      assert.equal(window.eval('"ads"'), undefined);
    } finally {
      Object.defineProperty(globalThis, 'Proxy', nativeProxy);
    }
  });
});

test('a TrustedScript is matched by the text it carries; nothing else that is not a string is read at all', async () => {
  // With Trusted Types, `eval` evaluates a TrustedScript as well as a string
  // (and hands back anything else). The platform's own reader answers only
  // for a real one: private fields give the stand-in the same refusal.
  class TrustedScript {
    #text;

    constructor(text) { this.#text = text; }
    toString() { return this.#text; }
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'TrustedScript');
  globalThis.TrustedScript = TrustedScript;
  try {
    // The scriptlet takes the reader as the bundle loads: load it again.
    const withTrustedTypes = await import('./noeval-if.js?with-trusted-types');
    withEval(() => {
      withTrustedTypes.noEvalIf('ads');
      const matching = new TrustedScript('showads()');
      const other = new TrustedScript('1 + 1');
      assert.equal(window.eval(matching), undefined, 'prevented');
      assert.equal(window.eval(other), other, 'not what the rule names: handed to the native as it came');

      let asked = 0;
      const lookalike = Object.create(TrustedScript.prototype, { toString: { value() { asked += 1; return 'ads'; } } });
      assert.equal(window.eval(lookalike), lookalike, 'an object that only inherits from TrustedScript is not one');
      assert.equal(asked, 0, 'and its own toString is not called');
    });
  } finally {
    if (saved === undefined) delete globalThis.TrustedScript;
    else Object.defineProperty(globalThis, 'TrustedScript', saved);
  }
});

// ---------------------------------------------------------------------------
// What a page can plant, and what other scriptlets have put on `eval`
// ---------------------------------------------------------------------------

/** A getter and a setter on Array.prototype[0], for the time `run` takes. */
function withPlantedIndex(run) {
  let read = 0;
  Object.defineProperty(Array.prototype, '0', {
    configurable: true,
    get() { read += 1; return 'ads'; },
    set(value) { Object.defineProperty(this, '0', { value, writable: true, enumerable: true, configurable: true }); },
  });
  try {
    run();
  } finally {
    delete Array.prototype[0];
  }
  return read;
}

test('eval() with no argument reads no argument: a getter planted on Array.prototype is not run', () => {
  withEval(() => {
    noEvalIf('ads');
    let answer = 'never called';
    const read = withPlantedIndex(() => { answer = window.eval(); });
    assert.equal(read, 0, 'the native reads nothing for a call with no argument');
    assert.equal(answer, undefined);
  });
});

function withDocument(run) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { currentScript: null, body: null, getElementById() { return null; } };
  try {
    return run();
  } finally {
    if (saved === undefined) delete globalThis.document;
    else Object.defineProperty(globalThis, 'document', saved);
  }
}

// Every scriptlet in the registry that puts an accessor on a property a rule
// can name, on `eval`, before this one and after it.
for (const [trap, args] of [
  ['abort-current-script', ['eval', 'never-in-a-script']],
  ['abort-on-stack-trace', ['eval', 'never-in-a-stack']],
  ['abort-on-property-write', ['eval']],
]) {
  for (const first of [trap, 'noeval-if']) {
    test(`beside ${trap} on eval, ${first} dispatched first: the needle still prevents, and the rest is evaluated`, async () => {
      const { REGISTRY } = await import('./registry.js');
      withDocument(() => withEval(() => {
        if (first === trap) REGISTRY.get(trap)(...args);
        noEvalIf('ads');
        if (first !== trap) REGISTRY.get(trap)(...args);

        assert.equal(window.eval('"ads"'), undefined);
        assert.equal(window.eval('1 + 1'), 2);
      }));
    });
  }
}

test('beside a trap that gives eval away altogether, in either order, the source is not evaluated', async () => {
  const { REGISTRY } = await import('./registry.js');
  for (const first of ['trap', 'noeval-if']) {
    withDocument(() => withEval(() => {
      if (first === 'trap') REGISTRY.get('abort-on-property-read')('eval');
      noEvalIf('ads');
      if (first !== 'trap') REGISTRY.get('abort-on-property-read')('eval');
      assert.throws(() => window.eval('"ads"'), ReferenceError, `abort-on-property-read, ${first} first: every read aborts`);
    }));
    withDocument(() => withEval(() => {
      if (first === 'trap') REGISTRY.get('set-constant')('eval', 'noopFunc');
      noEvalIf('ads');
      if (first !== 'trap') REGISTRY.get('set-constant')('eval', 'noopFunc');
      globalThis.__evalRan = 0;
      assert.equal(window.eval('globalThis.__evalRan += 1; "ads"'), undefined, `set-constant, ${first} first`);
      assert.equal(globalThis.__evalRan, 0);
    }));
  }
});

test('with Trusted Types, an object that is not a TrustedScript is asked nothing at all', async () => {
  class TrustedScript {
    #text;

    constructor(text) { this.#text = text; }
    toString() { return this.#text; }
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'TrustedScript');
  globalThis.TrustedScript = TrustedScript;
  try {
    const withTrustedTypes = await import('./noeval-if.js?with-trusted-types-again');
    withEval(() => {
      withTrustedTypes.noEvalIf('ads');
      const asked = [];
      const watched = new Proxy({}, {
        getPrototypeOf(target) { asked.push('getPrototypeOf'); return Reflect.getPrototypeOf(target); },
        get(target, prop, receiver) { asked.push(`get ${String(prop)}`); return Reflect.get(target, prop, receiver); },
      });
      assert.equal(window.eval(watched), watched);
      assert.deepEqual(asked, [], 'the native hands it back without looking at it');
      assert.equal(window.eval(new TrustedScript('showads()')), undefined, 'and a real TrustedScript is still read');
    });
  } finally {
    if (saved === undefined) delete globalThis.TrustedScript;
    else Object.defineProperty(globalThis, 'TrustedScript', saved);
  }
});
