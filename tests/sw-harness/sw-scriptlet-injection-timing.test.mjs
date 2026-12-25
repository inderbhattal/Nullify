/**
 * MAIN-world injections must not wait for `document_idle`
 * (docs/REVIEW-2026-12.md Y3).
 *
 * `chrome.scripting.executeScript` defaults to running the script once the
 * target document is idle. Scriptlets are traps — `set-constant`,
 * `abort-on-property-read`, `json-prune` — that only work if they are in place
 * before the page's own scripts run, and the content script's GET_INIT_DATA
 * reply is awaited behind the injection. On a live YouTube watch page the
 * scriptlets ran at 857–1,893 ms without `injectImmediately` and at 99–117 ms
 * with it.
 *
 * The harness stub leaves `executeScript` inert, which stops the bootstrap
 * after its second call. These tests script the page's answers instead, so
 * all five calls of the real sequence are observed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';

/**
 * Replace the stub's executeScript with one that answers like a page in which
 * the scriptlet bundle is not loaded yet: the first registry check fails, the
 * boot key seeds, the bundle loads, the second registry check passes.
 */
function scriptPageAnswers(chrome) {
  const injections = [];
  let registryChecks = 0;
  chrome.scripting.executeScript = async (injection) => {
    injections.push(injection);
    const name = injection.func?.name;
    let result;
    if (name === 'verifyScriptletRegistry') result = ++registryChecks > 1;
    else if (name === 'seedBootKey') result = true;
    else if (name === 'executeScriptlets') result = null;
    return [{ result, frameId: injection.target.frameIds?.[0] ?? 0 }];
  };
  return injections;
}

// The bundle path depends on the manifest layout (`dist/` or flat); only the
// file matters here.
const step = (injection) =>
  injection.func?.name || `files:${(injection.files || []).map((f) => f.split('/').pop()).join(',')}`;

test('Y3: every step of the scriptlet bootstrap is injected immediately', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const injections = scriptPageAnswers(chrome);

  await hooks.injectScriptlets(11, 3, [{ name: 'noeval', args: [] }]);

  assert.deepEqual(injections.map(step), [
    'verifyScriptletRegistry',
    'seedBootKey',
    'files:scriptlets-world.js',
    'verifyScriptletRegistry',
    'executeScriptlets',
  ], 'the bootstrap sequence itself is unchanged');

  for (const injection of injections) {
    assert.equal(injection.injectImmediately, true,
      `${step(injection)} must not be held until document_idle`);
    assert.equal(injection.world, 'MAIN');
    assert.deepEqual(injection.target, { tabId: 11, frameIds: [3] });
  }

  hooks.cancelPendingStatsPersistForTest();
});

test('Y3 (didn\'t re-break): the specs still reach the page under the registry key', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const injections = scriptPageAnswers(chrome);
  const specs = [{ name: 'set-constant', args: ['foo', 'true'] }, { name: 'noeval', args: [] }];

  await hooks.injectScriptlets(11, 0, specs);

  const dispatch = injections.find((i) => i.func?.name === 'executeScriptlets');
  assert.deepEqual(dispatch.args, [hooks.SCRIPTLET_REGISTRY_KEY, specs]);

  hooks.cancelPendingStatsPersistForTest();
});

test('Y3 (didn\'t re-break): an already-loaded bundle is reused, not reloaded', async () => {
  const { chrome, hooks } = await loadServiceWorker({ awaitReady: true });
  const injections = [];
  chrome.scripting.executeScript = async (injection) => {
    injections.push(injection);
    const result = injection.func?.name === 'verifyScriptletRegistry' ? true : null;
    return [{ result, frameId: 0 }];
  };

  await hooks.injectScriptlets(11, 0, [{ name: 'noeval', args: [] }]);

  assert.deepEqual(injections.map(step), ['verifyScriptletRegistry', 'executeScriptlets']);
  assert.ok(injections.every((i) => i.injectImmediately === true));

  hooks.cancelPendingStatsPersistForTest();
});
