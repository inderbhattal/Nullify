import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describeStaticRuleBudget, serializeRuleset, writeSampleOutputs } from './build-rules.mjs';

// ---------------------------------------------------------------------------
// How the ruleset files are written
// ---------------------------------------------------------------------------
// Chrome parses every enabled ruleset when the extension is installed or
// updated, and the files are a third of the release. Indented JSON spent a
// third of its bytes on spaces: a rule per line says the same, and still
// greps.

test('a ruleset is written one rule to a line, with nothing between the tokens', () => {
  const rules = [
    { id: 1, priority: 1, condition: { requestDomains: ['a.example', 'b.example'] }, action: { type: 'block' } },
    { id: 2, priority: 1, condition: { urlFilter: '||c.example/x', isUrlFilterCaseSensitive: false }, action: { type: 'block' } },
  ];
  const text = serializeRuleset(rules);
  assert.equal(text, [
    '[',
    '{"id":1,"priority":1,"condition":{"requestDomains":["a.example","b.example"]},"action":{"type":"block"}},',
    '{"id":2,"priority":1,"condition":{"urlFilter":"||c.example/x","isUrlFilterCaseSensitive":false},"action":{"type":"block"}}',
    ']',
    '',
  ].join('\n'));
  assert.deepEqual(JSON.parse(text), rules);
});

test('an empty ruleset is still a JSON array', () => {
  assert.deepEqual(JSON.parse(serializeRuleset([])), []);
});

test('the build writes its rulesets that way, and nothing else changes shape', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-ruleset-output-'));
  try {
    writeSampleOutputs(dir);
    const easylist = fs.readFileSync(path.join(dir, 'easylist.json'), 'utf8');
    const rules = JSON.parse(easylist);
    assert.ok(rules.length > 0);
    assert.equal(easylist, serializeRuleset(rules));
    assert.equal(easylist.split('\n').length, rules.length + 3, 'a line per rule, the two brackets, and the final newline');
    // The files the service worker reads itself keep the layout they had.
    const counts = fs.readFileSync(path.join(dir, 'ruleset-counts.json'), 'utf8');
    assert.equal(counts, JSON.stringify(JSON.parse(counts), null, 2));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// What the build says about Chrome's static-rule allowance
// ---------------------------------------------------------------------------
// Chrome guarantees an extension 30,000 enabled static rules; past that it
// draws on a pool shared with every other extension. Whether the lists fit is
// a fact about the snapshots, not something a test can hold a refresh to: the
// build states both totals and the margin every time, and warns when over.

test('the budget line gives both totals and how far each is from the guarantee', () => {
  const { lines, warnings } = describeStaticRuleBudget({ enabledSum: 27778, totalSum: 29480 });
  const text = lines.join('\n');
  assert.match(text, /30000/);
  assert.match(text, /enabled by default: 27778 \(2222 to spare\)/);
  assert.match(text, /every ruleset: 29480 \(520 to spare\)/);
  assert.deepEqual(warnings, []);
});

test('over the guarantee, the build warns for each total that is over', () => {
  const both = describeStaticRuleBudget({ enabledSum: 44151, totalSum: 45874 });
  assert.match(both.lines.join('\n'), /enabled by default: 44151 \(14151 over\)/);
  assert.match(both.lines.join('\n'), /every ruleset: 45874 \(15874 over\)/);
  assert.equal(both.warnings.length, 2);
  assert.match(both.warnings[0], /enabled-by-default sum \(44151\) exceeds GUARANTEED_MINIMUM_STATIC_RULES \(30000\)/);
  assert.match(both.warnings[1], /every ruleset together \(45874\) exceeds GUARANTEED_MINIMUM_STATIC_RULES \(30000\)/);

  // Only the lists the user can switch on are over: one warning, and it says which case.
  const optional = describeStaticRuleBudget({ enabledSum: 29000, totalSum: 30389 });
  assert.equal(optional.warnings.length, 1);
  assert.match(optional.warnings[0], /every ruleset together \(30389\)/);
  assert.match(optional.lines.join('\n'), /enabled by default: 29000 \(1000 to spare\)/);
  assert.match(optional.lines.join('\n'), /every ruleset: 30389 \(389 over\)/);
});

test('exactly at the guarantee is not over it', () => {
  const { lines, warnings } = describeStaticRuleBudget({ enabledSum: 30000, totalSum: 30000 });
  assert.match(lines.join('\n'), /enabled by default: 30000 \(0 to spare\)/);
  assert.deepEqual(warnings, []);
});
