/**
 * scriptlet-names.js mirrors the registry's keys for the service worker, which
 * cannot import the registry: that module pulls every scriptlet implementation
 * into the worker bundle. Under `docStartScriptlets` the worker uses the
 * mirror to count, and leave out, rules naming a scriptlet that does not
 * exist, so the two lists must not drift.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { KNOWN_SCRIPTLET_NAMES } from './scriptlet-names.js';

globalThis.window = globalThis;

test('the worker\'s name list is exactly the registry\'s keys', async () => {
  const { REGISTRY } = await import('../scriptlets/registry.js');
  assert.deepEqual([...KNOWN_SCRIPTLET_NAMES].sort(), [...REGISTRY.keys()].sort(),
    'add the name to both src/scriptlets/registry.js and src/shared/scriptlet-names.js');
});

test('the name list imports nothing: it is safe to bundle into the service worker', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./scriptlet-names.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
});
