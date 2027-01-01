/**
 * What a page can do by putting a property on Object.prototype.
 *
 * An object literal inherits from Object.prototype, so a field a reader looks
 * for and the literal does not have is found there: a Proxy handler without a
 * `get` trap uses the page's `Object.prototype.get` as one, a property
 * descriptor without a `get` gains one, and a pattern object without a `re`
 * matches with the page's. Every object of those three kinds that the shared
 * helpers make is either given all its fields or made with no prototype.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;

const { REGISTRY } = await import('./registry.js');
const { initPattern, maskNative, proxyApply, testPattern } = await import('./shared-utils.js');

/** Non-enumerable properties on Object.prototype for the time `run` takes. */
function withPlanted(properties, run) {
  const names = Object.keys(properties);
  for (const name of names) {
    const descriptor = Object.create(null);
    descriptor.configurable = true;
    descriptor.writable = true;
    descriptor.value = properties[name];
    Object.defineProperty(Object.prototype, name, descriptor);
  }
  try {
    return run();
  } finally {
    for (const name of names) delete Object.prototype[name];
  }
}

test('a pattern has every field a reader looks at, so none is found on Object.prototype', () => {
  for (const pattern of ['', 'plain', '!plain', '/re/', '!/re/i']) {
    const details = initPattern(pattern, { canNegate: true });
    assert.deepEqual(Object.keys(details).sort(), ['expect', 'matchAll', 'pattern', 're'], JSON.stringify(pattern));
  }
  const plain = initPattern('needle', { canNegate: true });
  const regex = initPattern('/needle/', { canNegate: true });
  const answers = withPlanted({ re: /$^/, matchAll: true, pattern: 'zzz', expect: false }, () => [
    testPattern(plain, 'a needle here'), testPattern(plain, 'nothing'),
    testPattern(regex, 'a needle here'), testPattern(regex, 'nothing'),
  ]);
  assert.deepEqual(answers, [true, false, true, false]);
});

test('the toString mask hands nothing to a trap a page puts on Object.prototype', () => {
  const holder = { m() { return 'native'; } };
  proxyApply(holder, 'm', (context) => context.reflect());
  const handed = [];
  const spy = function (target) { handed[handed.length] = target; return undefined; };
  withPlanted({ get: spy, has: spy, getOwnPropertyDescriptor: spy, ownKeys: spy, getPrototypeOf: spy }, () => {
    void Function.prototype.toString.name;
    void ('name' in Function.prototype.toString);
    void holder.m.name;
    void ('name' in holder.m);
  });
  assert.deepEqual(handed, [], 'neither the mask nor a wrapper made by proxyApply');
  assert.match(String(holder.m), /^m\(\) \{/, 'and the wrapper still prints as what it wraps');
});

test('a wrapper is masked, and a scriptlet installs, whatever a page has planted for descriptors to inherit', () => {
  const planted = { get: undefined, set: undefined, value: 1, writable: false, enumerable: true, configurable: false };
  const saved = ['setTimeout', 'document'].map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  globalThis.document = { currentScript: null };
  globalThis.__planted = { read: 1, written: 1, stack: 1, inline: 1, constant: 1 };
  const timers = [];
  Object.defineProperty(globalThis, 'setTimeout', {
    ...saved[0], value: ({ setTimeout(handler) { timers.push(handler); return 1; } }).setTimeout,
  });
  try {
    const wrapper = ({ named(a, b) { return a + b; } }).named;
    const native = ({ target(a) { return a; } }).target;
    const results = withPlanted(planted, () => {
      const masked = maskNative(wrapper, native);
      REGISTRY.get('abort-on-property-read')('__planted.read');
      REGISTRY.get('abort-on-property-write')('__planted.written');
      REGISTRY.get('abort-on-stack-trace')('__planted.stack', 'object-prototype.test.mjs');
      REGISTRY.get('abort-current-script')('__planted.inline', 'never-in-a-script');
      REGISTRY.get('set-constant')('__planted.constant', 'true');
      REGISTRY.get('no-set-timeout-if')('blocked');
      return { masked };
    });

    assert.equal(results.masked, wrapper, 'the mask reports itself complete');
    assert.equal(wrapper.name, 'target');
    assert.equal(wrapper.length, 1);
    assert.throws(() => globalThis.__planted.read, ReferenceError, 'abort-on-property-read');
    assert.throws(() => { globalThis.__planted.written = 2; }, ReferenceError, 'abort-on-property-write');
    assert.throws(() => globalThis.__planted.stack, ReferenceError, 'abort-on-stack-trace');
    assert.equal(typeof Object.getOwnPropertyDescriptor(globalThis.__planted, 'inline').get, 'function', 'abort-current-script');
    assert.equal(globalThis.__planted.constant, true, 'set-constant');
    globalThis.setTimeout('blocked()', 1);
    assert.equal(typeof timers[0], 'function', 'no-set-timeout-if');
  } finally {
    ['setTimeout', 'document'].forEach((name, i) => {
      if (saved[i] === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, saved[i]);
    });
    delete globalThis.__planted;
  }
});

test('a stack rule matches what it matched, whatever pattern fields a page has planted', () => {
  const read = (needle) => {
    globalThis.__plantedStack = { value: 'kept' };
    try {
      REGISTRY.get('abort-on-stack-trace')('__plantedStack.value', needle);
      const answers = {};
      for (const [name, value] of [['none', undefined], ['re', /$^/], ['pattern', 'never'], ['expect', false], ['matchAll', true]]) {
        if (name !== 'none') Object.prototype[name] = value;
        try {
          answers[name] = (() => { try { return globalThis.__plantedStack.value; } catch (err) { return err.name; } })();
        } finally {
          delete Object.prototype[name];
        }
      }
      return answers;
    } finally {
      delete globalThis.__plantedStack;
    }
  };
  const aborted = 'ReferenceError';
  assert.deepEqual(read('object-prototype.test.mjs'),
    { none: aborted, re: aborted, pattern: aborted, expect: aborted, matchAll: aborted }, 'a rule that matches this stack');
  assert.deepEqual(read('never-in-any-stack'),
    { none: 'kept', re: 'kept', pattern: 'kept', expect: 'kept', matchAll: 'kept' }, 'and one that does not');
});

test('a rule on what the masking itself calls is not asked about every toString, and nothing goes round', async () => {
  const { SKIP, hookCallable, safeTest, textOf } = await import('./call-hooks.js');
  const slots = [[WeakMap.prototype, 'get'], [Reflect, 'apply']];
  const saved = slots.map(([owner, prop]) => Object.getOwnPropertyDescriptor(owner, prop));
  try {
    const older = { m() { return 'older wrapper'; } };
    proxyApply(older, 'm', (context) => context.reflect());
    let asked = 0;
    hookCallable(WeakMap.prototype, 'get', (_thisArg, callArgs) => {
      asked += 1;
      return safeTest(/zzz/, textOf(callArgs[0])) ? SKIP : undefined;
    });
    hookCallable(Reflect, 'apply', (_thisArg, callArgs) => {
      asked += 1;
      return safeTest(/a/, textOf(callArgs[0])) && safeTest(/b/, textOf(callArgs[1])) && safeTest(/zzz/, textOf(callArgs[2])) ? SKIP : undefined;
    });

    const key = function f() {};
    const map = new WeakMap([[key, 'kept']]);
    assert.equal(map.get(key), 'kept');
    assert.equal(Reflect.apply(Math.max, null, [1, 2]), 2);
    assert.equal(asked, 2, 'the page\'s two calls, and none of the masking\'s own');
    assert.equal(older.m(), 'older wrapper', 'a wrapper made before the rule still answers');
    assert.equal(typeof String(older.m), 'string');
    assert.equal(asked, 2);
  } finally {
    slots.forEach(([owner, prop], i) => Object.defineProperty(owner, prop, saved[i]));
  }
});
