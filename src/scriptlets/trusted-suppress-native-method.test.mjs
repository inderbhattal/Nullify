/**
 * trusted-suppress-native-method (uBO: same name): do not run a native
 * method when the arguments of the call match a signature. 24 shipped rules.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

globalThis.window = globalThis;

const { ABORT_MESSAGE } = await import('./shared-utils.js');
const { trustedSuppressNativeMethod } = await import('./trusted-suppress-native-method.js');
const NativeFunction = Function;

/** A fresh `__tsn.m` that counts how often the native really ran. */
function host() {
  const ran = [];
  globalThis.__tsn = { m(...args) { ran.push(args); return 'native'; } };
  return ran;
}
const drop = () => { delete globalThis.__tsn; };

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
    drop();
  }
}

// ---------------------------------------------------------------------------
// The signature
// ---------------------------------------------------------------------------

test('"text" matches an argument that contains it; a call that does not match is the native call', () => {
  const ran = host();
  trustedSuppressNativeMethod('__tsn.m', '"data-sdk"');
  assert.equal(globalThis.__tsn.m('data-sdk-version', 1), undefined, 'suppressed: evaluates to undefined');
  assert.equal(globalThis.__tsn.m('data-id', 1), 'native');
  assert.deepEqual(ran, [['data-id', 1]], 'the native ran for the unmatched call only');
  drop();
});

test('"/regex/" inside the quotes, and /regex/ without them, are regular expressions', () => {
  for (const signature of ['"/chp_?ad/"', '/chp_?ad/']) {
    host();
    trustedSuppressNativeMethod('__tsn.m', signature);
    assert.equal(globalThis.__tsn.m('var chpad = 1'), undefined, signature);
    assert.equal(globalThis.__tsn.m('var chp_ad = 1'), undefined, signature);
    assert.equal(globalThis.__tsn.m('var chip = 1'), 'native', signature);
    drop();
  }
});

test('true, false, null and undefined match that value and nothing that merely looks like it', () => {
  for (const [signature, hit, misses] of [
    ['true', true, ['true', 1, false]],
    ['false', false, ['false', 0, null, undefined]],
    ['null', null, ['null', undefined, 0]],
    ['undefined', undefined, ['undefined', null, 0]],
  ]) {
    host();
    trustedSuppressNativeMethod('__tsn.m', signature);
    assert.equal(globalThis.__tsn.m(hit), undefined, `${signature} matches itself`);
    for (const miss of misses) assert.equal(globalThis.__tsn.m(miss), 'native', `${signature} against ${String(miss)}`);
    drop();
  }
});

test('one matcher per argument, separated by |; an empty place matches anything; a missing argument is undefined', () => {
  host();
  trustedSuppressNativeMethod('__tsn.m', '"a" | | "c"');
  assert.equal(globalThis.__tsn.m('a', 'anything', 'c'), undefined);
  assert.equal(globalThis.__tsn.m('a', 'anything', 'x'), 'native');
  assert.equal(globalThis.__tsn.m('x', 'anything', 'c'), 'native');
  assert.equal(globalThis.__tsn.m('a'), 'native', 'the third argument is not there to match "c"');
  drop();

  host();
  trustedSuppressNativeMethod('__tsn.m', '"a"|undefined');
  assert.equal(globalThis.__tsn.m('a'), undefined, 'an argument that was not passed is undefined');
  assert.equal(globalThis.__tsn.m('a', 'b'), 'native');
  drop();
});

test('a word that is none of these forms matches anything, as in uBO', () => {
  // Shipped: `Storage.prototype.setItem, searchCount` — written without its
  // quotes, it is no matcher at all, and every call is suppressed.
  const ran = host();
  trustedSuppressNativeMethod('__tsn.m', 'searchCount');
  assert.equal(globalThis.__tsn.m('searchCount', '3'), undefined);
  assert.equal(globalThis.__tsn.m('anything-else', '3'), undefined);
  assert.deepEqual(ran, []);
  drop();
});

test('a {…} signature: text is found as part of the value, anything else exactly, an object part by part', () => {
  // Shipped: `Node.prototype.contains, {"className":"adsbygoogle"}, abort`.
  // The form is AdGuard's, and this is AdGuard's reading of it. Matching the
  // text exactly would miss the element the rule is for as soon as it carries
  // a second class, which Google's own script gives it. (The version of uBO
  // this was checked against has no such matcher and reads it as "anything",
  // which would abort every `contains` on the site.)
  host();
  trustedSuppressNativeMethod('__tsn.m', '{"className":"adsbygoogle"}');
  assert.equal(globalThis.__tsn.m({ className: 'adsbygoogle', id: 'x' }), undefined);
  assert.equal(globalThis.__tsn.m({ className: 'adsbygoogle adsbygoogle-noablate' }), undefined, 'the class the rule names, among others');
  assert.equal(globalThis.__tsn.m({ className: 'ads' }), 'native');
  assert.equal(globalThis.__tsn.m({ id: 'x' }), 'native');
  assert.equal(globalThis.__tsn.m('adsbygoogle'), 'native', 'a string is not an object with that property');
  assert.equal(globalThis.__tsn.m(null), 'native');
  assert.equal(globalThis.__tsn.m({ get className() { throw new Error('page getter'); } }), 'native',
    'a property that cannot be read matches nothing, and nothing is thrown into the page');
  drop();

  host();
  trustedSuppressNativeMethod('__tsn.m', '{"n":1,"flag":true,"none":null,"empty":"","inner":{"kind":"ad"},"list":["a",2]}');
  const hit = { n: 1, flag: true, none: null, empty: '', inner: { kind: 'banner-ad', size: 2 }, list: [2, 'xa', 'b'], more: 'ignored' };
  assert.equal(globalThis.__tsn.m(hit), undefined);
  for (const [key, value] of [
    ['n', '1'], ['n', 2], ['flag', 1], ['none', undefined], ['empty', 'not empty'],
    ['inner', { kind: 'content' }], ['inner', 'ad'], ['list', ['a']], ['list', 'a,2'],
  ]) {
    assert.equal(globalThis.__tsn.m({ ...hit, [key]: value }), 'native', `${key} = ${JSON.stringify(value)}`);
  }
  drop();
});

test('a {…} that is not JSON is a word like any other: it matches anything, and installing it throws nothing', () => {
  const ran = host();
  assert.doesNotThrow(() => trustedSuppressNativeMethod('__tsn.m', '{className:adsbygoogle}'));
  assert.equal(globalThis.__tsn.m('whatever'), undefined);
  assert.deepEqual(ran, []);
  drop();
});

test('an argument is matched as text, and one that has no text matches no pattern', () => {
  host();
  trustedSuppressNativeMethod('__tsn.m', '"/NodeList/"');
  assert.equal(globalThis.__tsn.m({ toString() { return '[object NodeList]'; } }), undefined);
  assert.equal(globalThis.__tsn.m({ toString() { throw new Error('page toString'); } }), 'native');
  assert.equal(globalThis.__tsn.m(Symbol('NodeList')), 'native');
  drop();
});

// ---------------------------------------------------------------------------
// How
// ---------------------------------------------------------------------------

test('`prevent` and an empty `how` return undefined; `abort` throws a ReferenceError that names nothing', () => {
  for (const how of ['', 'prevent', 'anything-else']) {
    const ran = host();
    trustedSuppressNativeMethod('__tsn.m', '"x"', how);
    assert.equal(globalThis.__tsn.m('x'), undefined, JSON.stringify(how));
    assert.deepEqual(ran, []);
    drop();
  }

  const ran = host();
  trustedSuppressNativeMethod('__tsn.m', '"x"', 'abort');
  let thrown = null;
  try { globalThis.__tsn.m('x'); } catch (err) { thrown = err; }
  assert.equal(thrown instanceof ReferenceError, true);
  assert.equal(thrown.message, ABORT_MESSAGE, 'the bundle\'s one random token, not a name');
  assert.equal(globalThis.__tsn.m('y'), 'native');
  assert.deepEqual(ran, [['y']]);
  drop();
});

test('nothing is installed without a method, without a signature, or for uBO\'s debug form', () => {
  host();
  const native = globalThis.__tsn.m;
  trustedSuppressNativeMethod('', '"x"');
  trustedSuppressNativeMethod('__tsn.m', '');
  trustedSuppressNativeMethod('__tsn.m', '"x"', 'debug');
  trustedSuppressNativeMethod('__tsn.absent', '"x"');
  trustedSuppressNativeMethod('__tsn.constructor.keys', '"x"');
  assert.equal(globalThis.__tsn.m, native);
  drop();
});

// ---------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------

test('with a stack pattern, only a call from a matching stack is suppressed; `!` inverts it', () => {
  host();
  trustedSuppressNativeMethod('__tsn.m', '"x"', 'prevent', 'adChecker');
  function adChecker() { return globalThis.__tsn.m('x'); }
  function reader() { return globalThis.__tsn.m('x'); }
  assert.equal(adChecker(), undefined);
  assert.equal(reader(), 'native');
  drop();

  host();
  trustedSuppressNativeMethod('__tsn.m', '"x"', 'prevent', '!adChecker');
  assert.equal(adChecker(), 'native');
  assert.equal(reader(), undefined);
  drop();
});

test('a stack pattern is matched against uBO\'s normalised stack: a script URL, and `inlineScript`', async () => {
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  try {
    // Shipped: `DOMTokenList.prototype.add, "-", prevent, /wp-content\/uploads\/[a-z]+\/[a-z]+\.js/`
    host();
    trustedSuppressNativeMethod('__tsn.m', '"-"', 'prevent', '/wp-content\\/uploads\\/[a-z]+\\/[a-z]+\\.js/');
    const fromAdScript = vm.runInThisContext('(function () { return globalThis.__tsn.m("ad-slot"); })',
      { filename: 'https://site.example/wp-content/uploads/abc/def.js' });
    const fromSiteScript = vm.runInThisContext('(function () { return globalThis.__tsn.m("ad-slot"); })',
      { filename: 'https://site.example/assets/app.js' });
    assert.equal(fromAdScript(), undefined);
    assert.equal(fromSiteScript(), 'native');
    drop();

    // Shipped: `Array.from, "/NodeList/", prevent, inlineScript`. A frame whose
    // script URL is the document's own is an inline script.
    globalThis.location = { href: 'https://site.example/page' };
    host();
    trustedSuppressNativeMethod('__tsn.m', '"/NodeList/"', 'prevent', 'inlineScript');
    const inline = vm.runInThisContext('(function () { return globalThis.__tsn.m("[object NodeList]"); })',
      { filename: 'https://site.example/page' });
    const external = vm.runInThisContext('(function () { return globalThis.__tsn.m("[object NodeList]"); })',
      { filename: 'https://cdn.example/lib.js' });
    assert.equal(inline(), undefined);
    assert.equal(external(), 'native');
  } finally {
    drop();
    if (savedLocation === undefined) delete globalThis.location;
    else Object.defineProperty(globalThis, 'location', savedLocation);
  }
});

// ---------------------------------------------------------------------------
// Targets that need the helper
// ---------------------------------------------------------------------------

test('Function.prototype.constructor: called or constructed, through the property or the global', async () => {
  await restoring([[Function.prototype, 'constructor'], [globalThis, 'Function']], () => {
    const NativeFunction = Function;
    // Shipped five times: `Function.prototype.constructor, "debugger", abort`.
    trustedSuppressNativeMethod('Function.prototype.constructor', '"debugger"', 'abort');

    assert.throws(() => (function () {}).constructor('debugger'), ReferenceError);
    assert.throws(() => new (function () {}).constructor('debugger'), ReferenceError);
    // A signature names arguments by position: here only the first one, which
    // for a two-argument `Function` is a parameter name, not the body.
    assert.doesNotThrow(() => globalThis.Function('a', 'debugger; return a'));
    assert.equal((function () {}).constructor('return 6 * 7')(), 42);
    assert.equal(new globalThis.Function('a', 'return a + 1')(1), 2);
    assert.equal(Function.prototype.constructor, globalThis.Function);
    assert.notEqual(globalThis.Function, NativeFunction);
  });
});

test('Function.prototype.constructor with `prevent`: a constructed function that does nothing', async () => {
  await restoring([[Function.prototype, 'constructor'], [globalThis, 'Function']], () => {
    trustedSuppressNativeMethod('Function.prototype.constructor', '"debugger"');
    assert.equal((function () {}).constructor('debugger'), undefined);
    const inert = new globalThis.Function('debugger');
    assert.equal(typeof inert, 'function');
    assert.equal(inert(), undefined);
    assert.equal(new globalThis.Function('return 5')(), 5);
  });
});

test('a rule on RegExp.prototype.test does not trip over its own matching', async () => {
  await restoring([[RegExp.prototype, 'test']], () => {
    // Shipped: `RegExp.prototype.test, "contact@foxteller.com", abort`.
    trustedSuppressNativeMethod('RegExp.prototype.test', '"contact@foxteller.com"', 'abort');
    // And a second rule on the same method, whose handler also matches with a
    // regular expression.
    trustedSuppressNativeMethod('RegExp.prototype.test', '"/^blocked$/"');

    assert.throws(() => /./.test('mail contact@foxteller.com now'), ReferenceError);
    assert.equal(/./.test('blocked'), undefined);
    assert.equal(/^a/.test('abc'), true);
    assert.equal(/^a/.test('xyz'), false);
  });
});

test('eval, with the shipped signature', async () => {
  await restoring([[globalThis, 'eval']], () => {
    globalThis.__tsnRan = 0;
    trustedSuppressNativeMethod('eval', '"/chp_?ad/"', 'prevent');
    assert.equal(globalThis.eval('globalThis.__tsnRan += 1; var chp_ad;'), undefined);
    assert.equal(globalThis.__tsnRan, 0);
    assert.equal(globalThis.eval('globalThis.__tsnRan += 1; 9'), 9);
    delete globalThis.__tsnRan;
  });
});

// ---------------------------------------------------------------------------
// Page code while an argument is read
// ---------------------------------------------------------------------------

test('a call the page makes from inside an argument\'s own toString is decided, not waved through', async () => {
  await restoring([[Function.prototype, 'constructor'], [globalThis, 'Function']], () => {
    trustedSuppressNativeMethod('Function.prototype.constructor', '"debugger"', 'abort');
    const inner = [];
    const bait = {
      toString() {
        try { inner.push(typeof Function('debugger')); } catch (err) { inner.push(err.name); }
        return 'return 1';
      },
    };
    assert.equal(Function(bait)(), 1, 'the outer call is not what the rule names');
    assert.deepEqual([...new Set(inner)], ['ReferenceError'],
      'the function the page tried to build while its argument was being read was refused');
  });

  await restoring([[globalThis, 'eval']], () => {
    // Shipped: `eval, "adsBlocked"`.
    trustedSuppressNativeMethod('eval', '"adsBlocked"');
    globalThis.__tsnRan = 0;
    let inside = 'never evaluated';
    const bait = { toString() { inside = globalThis.eval('globalThis.__tsnRan += 1; "adsBlocked"'); return ''; } };
    try {
      assert.equal(globalThis.eval(bait), bait, 'the outer call is an object, which eval hands back');
      assert.equal(inside, undefined);
      assert.equal(globalThis.__tsnRan, 0);
    } finally {
      delete globalThis.__tsnRan;
    }
  });
});

test('a rule on RegExp.prototype.exec decides the page\'s calls, and nobody\'s matching', async () => {
  const { noEvalIf } = await import('./noeval-if.js');
  await restoring([[RegExp.prototype, 'exec'], [globalThis, 'eval']], () => {
    noEvalIf('/chp_?ad/');
    trustedSuppressNativeMethod('RegExp.prototype.exec', '"chp_ad"', 'abort');
    assert.equal(globalThis.eval('"chp_ad"'), undefined, 'noeval-if still prevents, and is not aborted by the other rule');
    assert.throws(() => /./.exec('chp_ad'), ReferenceError);
    assert.deepEqual(/c/.exec('abc').index, 2);
  });
});

// ---------------------------------------------------------------------------
// A method the named prototype only inherits
// ---------------------------------------------------------------------------

test('the shipped rules on HTMLScriptElement.prototype.setAttribute and HTMLElement.prototype.querySelectorAll', () => {
  // As on the platform, both methods are Element.prototype's.
  class Element {
    setAttribute(name) { return `set ${name}`; }
    querySelectorAll(selector) { return `all ${selector}`; }
  }
  class HTMLElement extends Element {}
  class HTMLScriptElement extends HTMLElement {}
  class SVGElement extends Element {}
  const names = ['Element', 'HTMLElement', 'HTMLScriptElement', 'SVGElement'];
  const saved = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  Object.assign(globalThis, { Element, HTMLElement, HTMLScriptElement, SVGElement });
  try {
    // bebasbokep.online
    trustedSuppressNativeMethod('HTMLScriptElement.prototype.setAttribute', '"data-cfasync"', 'abort');
    // japscan.*
    trustedSuppressNativeMethod('HTMLElement.prototype.querySelectorAll', '"/.*\\[[^imns].+\\].*/"');

    assert.throws(() => new HTMLScriptElement().setAttribute('data-cfasync', 'false'), ReferenceError);
    assert.equal(new HTMLScriptElement().setAttribute('src', 'a.js'), 'set src');
    assert.equal(new HTMLElement().setAttribute('data-cfasync', 'false'), 'set data-cfasync', 'not a script element');

    assert.equal(new HTMLElement().querySelectorAll('[data-x]'), undefined);
    assert.equal(new HTMLScriptElement().querySelectorAll('[data-x]'), undefined, 'a script element is an HTMLElement');
    assert.equal(new SVGElement().querySelectorAll('[data-x]'), 'all [data-x]', 'an SVG element is not');
    assert.equal(new HTMLElement().querySelectorAll('div'), 'all div');

    assert.equal(Object.hasOwn(HTMLScriptElement.prototype, 'setAttribute'), false);
    assert.equal(Object.hasOwn(HTMLElement.prototype, 'querySelectorAll'), false);
  } finally {
    names.forEach((name, i) => {
      if (saved[i] === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, saved[i]);
    });
  }
});

// ---------------------------------------------------------------------------
// The stack, again
// ---------------------------------------------------------------------------

test('a stack is taken only for a rule that has a stack pattern', async () => {
  // A page cannot tell when a stack is taken any more. The reader's own count
  // of readings can.
  const { stackCacheStats } = await import('./abort-on-stack-trace.js');
  const readings = () => { const { hits, misses } = stackCacheStats(); return hits + misses; };
  globalThis.__tsn = { m() { return 'native'; }, n() { return 'native'; } };
  try {
    trustedSuppressNativeMethod('__tsn.m', '"x"');
    trustedSuppressNativeMethod('__tsn.n', '"x"', 'prevent', 'never-in-any-stack');
    const before = readings();

    assert.equal(globalThis.__tsn.m('x'), undefined);
    assert.equal(globalThis.__tsn.m('y'), 'native');
    assert.equal(readings(), before, 'no stack pattern: no stack is taken, matched or not');

    assert.equal(globalThis.__tsn.n('y'), 'native');
    assert.equal(readings(), before, 'nor for a call the signature does not match');
    assert.equal(globalThis.__tsn.n('x'), 'native');
    assert.equal(readings(), before + 1, 'precondition: the count sees a stack being taken');
  } finally {
    drop();
  }
});

// ---------------------------------------------------------------------------
// Reads past the end, and what a page can plant for them
// ---------------------------------------------------------------------------

test('a parameter the rule left out, or an argument the call left out, is not read from Array.prototype', () => {
  const planted = [1, 2, 3];
  let read = 0;
  let answer;
  host();
  try {
    for (const index of planted) {
      Object.defineProperty(Array.prototype, index, {
        configurable: true,
        get() { read += 1; return 'abort'; },
        set(value) { Object.defineProperty(this, index, { value, writable: true, enumerable: true, configurable: true }); },
      });
    }
    trustedSuppressNativeMethod('__tsn.m', '"x"|"y"');
    answer = globalThis.__tsn.m('x');
  } finally {
    for (const index of planted) delete Array.prototype[index];
    drop();
  }
  assert.equal(read, 0);
  assert.equal(answer, 'native', 'the second argument is not there, so it is not "y"');
});

// ---------------------------------------------------------------------------
// The stack a rule sees
// ---------------------------------------------------------------------------

test('the first frame a stack pattern sees is this scriptlet\'s own, then the hook\'s, then the caller\'s', () => {
  // The same frames uBO's function counts for the same call: the function
  // that takes the stack is left out, and everything below it is there.
  globalThis.__tsn = { m() { return 'native'; }, n() { return 'native'; } };
  try {
    trustedSuppressNativeMethod('__tsn.m', '"x"', 'prevent',
      '/^stackDepth:\\d+\\t [^\\t]*trusted-suppress-native-method\\.js:\\d+:1\\t [^\\t]*call-hooks\\.js:\\d+:1\\t [^\\t]*trusted-suppress-native-method\\.test\\.mjs:\\d+:1/');
    trustedSuppressNativeMethod('__tsn.n', '"x"', 'prevent',
      '/^stackDepth:\\d+\\t [^\\t]*call-hooks\\.js/');
    assert.equal(globalThis.__tsn.m('x'), undefined);
    assert.equal(globalThis.__tsn.n('x'), 'native', 'the scriptlet\'s own frame is not skipped');
  } finally {
    drop();
  }
});

test('the page\'s Error.prepareStackTrace is not asked, and cannot talk a rule out of it or throw into it', () => {
  const saved = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
  globalThis.__tsn = { m() { return 'native'; } };
  try {
    // A pattern the real stack has: this file.
    trustedSuppressNativeMethod('__tsn.m', '"x"', 'prevent', 'trusted-suppress-native-method.test.mjs');
    let asked = 0;
    Error.prepareStackTrace = () => { asked += 1; return 'Error\n    at a (https://cdn.example/a.js:1:1)\n    at b (https://cdn.example/b.js:2:2)'; };
    assert.equal(globalThis.__tsn.m('x'), undefined, 'a forged stack does not make the call the native one');
    assert.equal(asked, 0);

    Error.prepareStackTrace = () => { asked += 1; throw new TypeError('from the page'); };
    assert.equal(globalThis.__tsn.m('x'), undefined, 'and a throwing one does not reach the page through the rule');
    assert.equal(asked, 0);
  } finally {
    if (saved === undefined) delete Error.prepareStackTrace;
    else Object.defineProperty(Error, 'prepareStackTrace', saved);
    drop();
  }
});

test('a property a page puts on Object.prototype does not change what a stack pattern matches', () => {
  globalThis.__tsn = { m() { return 'native'; }, n() { return 'native'; } };
  try {
    trustedSuppressNativeMethod('__tsn.m', '"x"', 'prevent', 'trusted-suppress-native-method.test.mjs');
    trustedSuppressNativeMethod('__tsn.n', '"x"', 'prevent', 'never-in-any-stack');
    const answers = {};
    for (const [name, value] of [['re', /$^/], ['matchAll', true], ['pattern', 'never'], ['expect', false]]) {
      Object.prototype[name] = value;
      try {
        answers[name] = [globalThis.__tsn.m('x'), globalThis.__tsn.n('x')];
      } finally {
        delete Object.prototype[name];
      }
    }
    assert.deepEqual(answers, {
      re: [undefined, 'native'], matchAll: [undefined, 'native'], pattern: [undefined, 'native'], expect: [undefined, 'native'],
    });
  } finally {
    drop();
  }
});
