/**
 * A call with fewer arguments than a scriptlet looks at.
 *
 * Reading `args[0]` of an empty argument list is a property read like any
 * other: nothing is there, so it goes to Array.prototype, and a page can put a
 * getter there. The native `setTimeout()` reads no argument and runs no
 * getter; a wrapper that does is telling the page it is there, and is matching
 * its rule against whatever the getter hands it. Every wrapper reads an
 * argument only when the call has one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;

const { REGISTRY } = await import('./registry.js');

/** Getters on the first three indices of Array.prototype, for the time `run` takes. */
function withPlantedIndices(run) {
  let read = 0;
  const indices = ['0', '1', '2'];
  for (const index of indices) {
    Object.defineProperty(Array.prototype, index, {
      configurable: true,
      get() { read += 1; return 'planted'; },
      set(value) { Object.defineProperty(this, index, { value, writable: true, enumerable: true, configurable: true }); },
    });
  }
  try {
    run();
  } finally {
    for (const index of indices) delete Array.prototype[index];
  }
  return read;
}

/** Stand a platform-shaped function in for `globalThis[name]`, and put the real one back. */
function withNative(name, run) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, name);
  let calls = 0;
  const native = ({ [name]() { calls += 1; return 41; } })[name];
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, enumerable: true, value: native });
  try {
    return run(() => calls);
  } finally {
    if (saved === undefined) delete globalThis[name];
    else Object.defineProperty(globalThis, name, saved);
  }
}

for (const [scriptlet, args, name] of [
  ['no-set-timeout-if', ['planted'], 'setTimeout'],
  ['no-set-timeout-if', ['', '1'], 'setTimeout'],
  ['no-set-interval-if', ['planted'], 'setInterval'],
  ['adjust-set-timeout', ['planted', '*', '0.02'], 'setTimeout'],
  ['adjust-set-interval', ['planted', '*', '0.02'], 'setInterval'],
  ['no-window-open-if', ['planted'], 'open'],
]) {
  test(`${scriptlet}(${args.join(', ')}): ${name}() with no argument reads none`, () => {
    withNative(name, (calls) => {
      REGISTRY.get(scriptlet)(...args);
      let answer;
      const read = withPlantedIndices(() => { answer = globalThis[name](); });
      assert.equal(read, 0, 'no getter on Array.prototype was run');
      assert.equal(calls(), 1, 'and the call went to the native: it was matched against nothing');
      assert.equal(answer, 41);
    });
  });
}
