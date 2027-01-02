/**
 * Which shipped scriptlet rules name a scriptlet this build does not have.
 *
 * A rule that names one is dropped without a sound (the worker leaves it out,
 * the page bundle counts a miss), so a family the lists use and the registry
 * lacks is invisible everywhere but here. Plan item 13's first leg adds the
 * five families below, 336 rules on the lists vendored at the time; what is
 * pinned is that none of their names is unknown any more, not a total, which
 * would move with every list refresh.
 *
 * Needs the compiled index (`npm run build:rules`); skipped where it has not
 * been built.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { KNOWN_SCRIPTLET_NAMES } from '../src/shared/scriptlet-names.js';

const INDEX = new URL('../rules/scriptlet-rules.json', import.meta.url);

// Every name and alias the first leg adds, by family.
const LEG_A = {
  'noeval-if': ['noeval-if', 'prevent-eval-if'],
  'prevent-bab': ['prevent-bab', 'nobab', 'bab-defuser'],
  'trusted-suppress-native-method': ['trusted-suppress-native-method'],
  'trusted-replace-argument': ['trusted-replace-argument'],
  nowebrtc: ['nowebrtc'],
};

test('every name the call-intercepting families go by is one the worker knows', () => {
  for (const names of Object.values(LEG_A)) {
    for (const name of names) assert.equal(KNOWN_SCRIPTLET_NAMES.has(name), true, name);
  }
});

test('no shipped rule names one of those families and finds nothing', { skip: !fs.existsSync(INDEX) }, () => {
  const rules = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
  const legNames = new Set(Object.values(LEG_A).flat());

  const unknown = new Map();
  let served = 0;
  for (const rule of rules) {
    if (legNames.has(rule.name)) served += 1;
    if (!KNOWN_SCRIPTLET_NAMES.has(rule.name)) unknown.set(rule.name, (unknown.get(rule.name) || 0) + 1);
  }

  assert.deepEqual([...unknown.keys()].filter((name) => legNames.has(name)), []);
  assert.ok(served > 0, 'the index still carries rules for these families: the pin is not vacuous');
  // A family is only "done" if its rules are reachable under the names the
  // lists actually write, whichever alias that is.
  for (const [family, names] of Object.entries(LEG_A)) {
    const used = rules.filter((rule) => names.includes(rule.name)).length;
    assert.ok(used > 0, `${family}: at least one shipped rule uses one of ${names.join(', ')}`);
  }
});
