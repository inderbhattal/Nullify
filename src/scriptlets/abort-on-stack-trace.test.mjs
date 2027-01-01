/**
 * abort-on-stack-trace takes a stack for every read of the property it traps.
 * Pinned here: a trap on `Error` itself does not take it through the trap.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;

const { abortOnStackTrace } = await import('./abort-on-stack-trace.js');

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
