/**
 * What the statistics listener makes of a matched static rule.
 *
 * `onRuleMatchedDebug` hands the worker a rule id and a ruleset id and nothing
 * else, so the compiler numbers its rules by what they do and the worker reads
 * the number: header rules from 2,000,000, exceptions from 1,000,000, whatever
 * blocks or redirects below.
 *
 *  - A header rule (`$csp=`, `$inline-script`) matches on every load of a page
 *    it names and blocks nothing. Read as a block it would add one to the
 *    badge for each such page load.
 *  - Every match from `ubo-unbreak` and `anti-adblock` used to be labelled an
 *    allow by the ruleset's name. Both are compiled lists and both hold
 *    blocks (the second is nearly all blocks), none of which were counted.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

import { loadServiceWorker } from './sw-loader.mjs';
import { HEADER_RULE_ID_START } from '../../scripts/header-rules.mjs';

const TAB = 5;

async function worker() {
  const loaded = await loadServiceWorker({ awaitReady: true });
  loaded.hooks.resetTabStats(TAB, 'https://site.example/');
  loaded.chrome.calls.clear();
  return loaded;
}

const fire = (chrome, rule, request = {}) => chrome.declarativeNetRequest.onRuleMatchedDebug._fire({
  request: { tabId: TAB, url: 'https://ads.example.net/a.js', method: 'GET', type: 'script', ...request },
  rule,
});

const logged = (chrome) => chrome.calls.entries
  .filter((call) => call.api === 'runtime.sendMessage' && call.message?.type === 'LOGGER_EVENT')
  .map((call) => call.message.payload.action);

test('a match on a header rule is not a blocked request', async () => {
  const { chrome, hooks } = await worker();
  for (const ruleId of [HEADER_RULE_ID_START, HEADER_RULE_ID_START + 140]) {
    fire(chrome, { ruleId, rulesetId: 'ubo-filters' }, { url: 'https://au.ign.com/articles/x', type: 'main_frame' });
  }
  assert.equal(hooks.tabStats.get(TAB).blocked, 0, 'a page that was sent on with one more header was not blocked');
  assert.deepEqual(logged(chrome), ['modify', 'modify']);

  // The control: the same listener counts a block.
  fire(chrome, { ruleId: 12, rulesetId: 'ubo-filters' });
  assert.equal(hooks.tabStats.get(TAB).blocked, 1);
  assert.deepEqual(logged(chrome), ['modify', 'modify', 'block']);
  hooks.cancelPendingStatsPersistForTest();
});

test('a block in ubo-unbreak or anti-adblock is a block, and an exception there is an allow', async () => {
  const { chrome, hooks } = await worker();
  fire(chrome, { ruleId: 27_000, rulesetId: 'anti-adblock' });
  fire(chrome, { ruleId: 26_000, rulesetId: 'ubo-unbreak' });
  assert.equal(hooks.tabStats.get(TAB).blocked, 2);

  fire(chrome, { ruleId: 1_002_500, rulesetId: 'anti-adblock' });
  fire(chrome, { ruleId: 1_002_000, rulesetId: 'ubo-unbreak' });
  assert.equal(hooks.tabStats.get(TAB).blocked, 2, 'an exception is not a blocked request');
  assert.deepEqual(logged(chrome), ['block', 'block', 'allow', 'allow']);
  hooks.cancelPendingStatsPersistForTest();
});

test('didn\'t re-break: the rulesets that are not numbered by the compiler keep their labels', async () => {
  const { chrome, hooks } = await worker();
  // system-unbreak.json is written by hand, with small ids for its allows.
  fire(chrome, { ruleId: 3, rulesetId: 'system-unbreak' });
  // Dynamic rules have ranges of their own: the allowlist, the header tweaks.
  fire(chrome, { ruleId: 990_001, rulesetId: '_dynamic' });
  fire(chrome, { ruleId: 800_003, rulesetId: '_dynamic' });
  assert.equal(hooks.tabStats.get(TAB).blocked, 0);
  // A user's own block rule is counted.
  fire(chrome, { ruleId: 900_004, rulesetId: '_dynamic' });
  assert.equal(hooks.tabStats.get(TAB).blocked, 1);
  assert.deepEqual(logged(chrome), ['allow', 'allow', 'modify', 'block']);
  hooks.cancelPendingStatsPersistForTest();
});

test('the worker reads the range the compiler writes', () => {
  // Two files, one number: the compiler's is the one with the name.
  const source = fs.readFileSync(new URL('../../src/background/service-worker.js', import.meta.url), 'utf8');
  assert.ok(source.includes(`if (id >= ${HEADER_RULE_ID_START}) {`),
    `the statistics listener must test ids against ${HEADER_RULE_ID_START} (HEADER_RULE_ID_START)`);
});
