/**
 * registry.js — the scriptlet table and its dispatcher, with no boot attached.
 *
 * The registry used to live in index.js next to the boot-key registration, so
 * nothing could import the table without also running that boot. The
 * document-start boot (flag `docStartScriptlets`) needs the table and must
 * never touch the boot key; index.js keeps the legacy boot and re-exports
 * everything it exported before.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// The scriptlet modules run in the page's MAIN world, where `window` is the
// global.
globalThis.window = globalThis;

test('registry.js carries the table and a dispatcher factory, and registers nothing', async () => {
  // A well-formed boot key is present: the legacy boot would register under it.
  const key = `__n_${'c'.repeat(32)}`;
  globalThis.__nullifyBootKey = key;
  try {
    const registry = await import('./registry.js');
    assert.equal(Object.getOwnPropertyDescriptor(globalThis, key), undefined,
      'importing the registry must not install a dispatcher on the global');
    assert.deepEqual(Object.keys(registry).sort(),
      ['REGISTRY', 'TRUSTED_SCRIPTLETS', 'createDispatcher', 'getScriptletTrustRequirement']);
    assert.ok(registry.REGISTRY instanceof Map && registry.REGISTRY.size > 80);
    assert.ok(registry.TRUSTED_SCRIPTLETS instanceof Set && registry.TRUSTED_SCRIPTLETS.has('trusted-set-constant'));
    assert.equal(registry.getScriptletTrustRequirement('tsc'), true);
    assert.equal(registry.getScriptletTrustRequirement('set-constant'), false);
  } finally {
    delete globalThis.__nullifyBootKey;
  }
});

test('index.js still exports exactly what it exported, over the registry\'s own table', async () => {
  const registry = await import('./registry.js');
  const legacy = await import('./index.js');
  assert.deepEqual(Object.keys(legacy).sort(),
    ['REGISTRY', 'TRUSTED_SCRIPTLETS', 'getScriptletTrustRequirement', 'getUnknownScriptlets', 'run']);
  for (const name of ['REGISTRY', 'TRUSTED_SCRIPTLETS', 'getScriptletTrustRequirement']) {
    assert.equal(legacy[name], registry[name], `${name} must be one object, not a copy`);
  }
  assert.equal(typeof legacy.run, 'function');
  assert.equal(typeof legacy.getUnknownScriptlets, 'function');
});

test('the legacy boot still registers under a well-formed boot key (didn\'t re-break)', async () => {
  const key = `__n_${'d'.repeat(32)}`;
  globalThis.__nullifyBootKey = key;
  try {
    const legacy = await import('./index.js?legacy-boot');
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    assert.ok(desc, 'the dispatcher is installed under the boot key');
    assert.equal(desc.enumerable, false);
    assert.equal(desc.configurable, false);
    assert.equal(desc.writable, false);
    assert.deepEqual(Reflect.ownKeys(desc.value).sort(), ['getUnknownScriptlets', 'run']);
    assert.ok(Object.isFrozen(desc.value));
    assert.equal(desc.value.run, legacy.run);
  } finally {
    delete globalThis.__nullifyBootKey;
  }
});

test('each dispatcher has its own double-execution guard and its own counters', async () => {
  const { createDispatcher, REGISTRY } = await import('./registry.js');
  const calls = [];
  REGISTRY.set('__test-per-boot', (...args) => { calls.push(args); });
  try {
    const first = createDispatcher();
    const second = createDispatcher();
    first.run('__test-per-boot', ['a']);
    first.run('__test-per-boot', ['a']);
    second.run('__test-per-boot', ['a']);
    first.run('__no-such-scriptlet__', []);
    assert.deepEqual(calls, [['a'], ['a']], 'once per dispatcher, so once per document');
    assert.deepEqual(first.getUnknownScriptlets(), { '__no-such-scriptlet__': 1 });
    assert.deepEqual(second.getUnknownScriptlets(), {});
  } finally {
    REGISTRY.delete('__test-per-boot');
  }
});

test('run(): a page that replaces Map.prototype.get or the array iterator cannot stop or watch dispatch', async () => {
  const { createDispatcher, REGISTRY } = await import('./registry.js');
  const { run } = createDispatcher();
  const calls = [];
  REGISTRY.set('__test-dispatch', (...args) => { calls.push(args); });

  const seen = [];
  const originalGet = Map.prototype.get;
  const originalIterator = Array.prototype[Symbol.iterator];
  Map.prototype.get = function spiedGet() {
    seen.push(this);
    throw new Error('page-controlled Map.prototype.get');
  };
  Array.prototype[Symbol.iterator] = function spiedIterator() {
    seen.push(this);
    throw new Error('page-controlled array iterator');
  };
  try {
    run('__test-dispatch', ['a', 'b']);
  } finally {
    Map.prototype.get = originalGet;
    Array.prototype[Symbol.iterator] = originalIterator;
    REGISTRY.delete('__test-dispatch');
  }

  assert.deepEqual(calls, [['a', 'b']], 'the scriptlet ran with its arguments');
  assert.equal(seen.length, 0, 'neither replacement was ever handed one of our objects');
});

test('run(): a page that replaces Map.prototype.set cannot read the unknown-name counters', async () => {
  const { createDispatcher } = await import('./registry.js');
  const { run, getUnknownScriptlets } = createDispatcher();
  const seen = [];
  const originalSet = Map.prototype.set;
  Map.prototype.set = function spiedSet(...args) {
    seen.push(args);
    throw new Error('page-controlled Map.prototype.set');
  };
  try {
    run('__no-such-scriptlet__', []);
  } finally {
    Map.prototype.set = originalSet;
  }
  assert.equal(seen.length, 0);
  assert.equal(getUnknownScriptlets()['__no-such-scriptlet__'], 1, 'and the miss was still counted');
});
