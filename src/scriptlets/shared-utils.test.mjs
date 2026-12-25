import test from 'node:test';
import assert from 'node:assert/strict';

import { patternToRegex, toMatcher, toRegex } from './shared-utils.js';

// Regression: patternToRegex used to return a `g`-flagged regex for plain
// string patterns. `RegExp.prototype.test` advances `lastIndex` on a global
// regex, so a matcher reused across calls alternated true/false and let every
// second matching request through (prevent-fetch, prevent-xhr,
// hide-window-error all hold one regex for the page lifetime).

test('patternToRegex: plain-string matcher is stable across repeated test() calls', () => {
  const re = patternToRegex('doubleclick');
  const url = 'https://ad.doubleclick.net/pagead';

  for (let i = 0; i < 4; i++) {
    assert.equal(re.test(url), true, `call ${i} should still match`);
  }
});

test('patternToRegex: plain-string matcher does not carry lastIndex state', () => {
  const re = patternToRegex('ads');
  assert.equal(re.global, false, 'plain-string patterns must not be global');

  re.test('https://example.com/ads.js');
  assert.equal(re.lastIndex, 0, 'test() must not advance lastIndex');
});

test('patternToRegex: escapes regex metacharacters in plain strings', () => {
  const re = patternToRegex('a.b+c');
  assert.equal(re.test('a.b+c'), true);
  assert.equal(re.test('axbbc'), false, 'metacharacters must be literal');
});

test('patternToRegex: /regex/flags syntax still parsed, and a global one is reset per call', () => {
  const re = patternToRegex('/ads?/g');
  const url = 'https://example.com/ad';

  // An author-supplied /g regex keeps its flag, but callers must still get a
  // stable answer, so the helper rewinds it.
  for (let i = 0; i < 4; i++) {
    assert.equal(re.test(url), true, `call ${i} should still match`);
  }
});

test('patternToRegex: non-string input returns null rather than throwing', () => {
  assert.equal(patternToRegex(undefined), null);
  assert.equal(patternToRegex(42), null);
});

// Regression (§4.31): "starts with / and contains a second /" treated every
// path-like argument as /regex/flags. `/gampad/ads?` parsed as body "gampad"
// with flags "ads?" -> SyntaxError -> null -> the whole rule silently died.
// Only a pattern matching /^\/(.*)\/([dgimsuvy]*)$/ is a regex literal.

test('patternToRegex: path-like pattern is a literal, not /regex/flags', () => {
  const re = patternToRegex('/gampad/ads?');
  assert.notEqual(re, null, 'path-like pattern must not be dropped');
  assert.equal(re.test('https://pubads.g.doubleclick.net/gampad/ads?x=1'), true);
  assert.equal(re.test('https://example.com/gampadXads'), false, '? must be literal');
});

test('patternToRegex: regex literal requires valid flags only', () => {
  const re = patternToRegex('/showAds/i');
  assert.equal(re.test('window.showads()'), true, 'i flag must be honored');
  assert.equal(patternToRegex('/a/x').test('/a/x'), true, 'invalid flag char means literal');
});

test('patternToRegex: malformed regex literal falls back to literal matching, not null', () => {
  const re = patternToRegex('/[/');
  assert.notEqual(re, null, 'silent total failure is worse than a literal match');
  assert.equal(re.test('path/[/x'), true);
});

test('toMatcher: path-like pattern matches by substring, not as regex', () => {
  const match = toMatcher('/gampad/ads?');
  assert.equal(match('https://pubads.g.doubleclick.net/gampad/ads?x=1'), true);
  assert.equal(match('https://example.com/other'), false);
});

test('toMatcher: malformed regex literal falls back to substring, not never-match', () => {
  const match = toMatcher('/[/');
  assert.equal(match('path/[/x'), true);
});

test('toRegex: path-like pattern is a literal find pattern', () => {
  assert.equal('x /a/b y'.replace(toRegex('/a/b'), ''), 'x  y');
});

test('toMatcher: repeated calls on a /regex/ pattern are stable', () => {
  const match = toMatcher('/gampad/g');
  for (let i = 0; i < 4; i++) {
    assert.equal(match('https://pubads.g.doubleclick.net/gampad/ads'), true, `call ${i}`);
  }
});

test('toRegex: keeps the global flag — it feeds String.replace, not test()', () => {
  assert.equal(toRegex('ad').global, true);
  assert.equal('ad ad ad'.replace(toRegex('ad'), 'x'), 'x x x');
});

// ---------------------------------------------------------------------------
// REVIEW-2026-12 S9 — memoizePerInstance
// ---------------------------------------------------------------------------

test('memoizePerInstance caches per instance and per input value', async () => {
  const { memoizePerInstance } = await import('./shared-utils.js');
  const calls = [];
  const transform = memoizePerInstance((value, instance) => {
    calls.push([value, instance.id]);
    return `${value}!`;
  });
  const a = { id: 'a' };
  const b = { id: 'b' };

  assert.equal(transform('x', a), 'x!');
  assert.equal(transform('x', a), 'x!');
  assert.equal(calls.length, 1, 'same instance, same input: cached');

  assert.equal(transform('x', b), 'x!');
  assert.equal(calls.length, 2, 'another instance does not share the entry');

  assert.equal(transform('xy', a), 'xy!');
  assert.equal(calls.length, 3, 'a new input for the same instance is recomputed');

  assert.equal(transform('x', a), 'x!');
  assert.equal(calls.length, 4, 'only the latest input is kept per instance');
});

test('memoizePerInstance tolerates a receiver it cannot key on', async () => {
  const { memoizePerInstance } = await import('./shared-utils.js');
  const transform = memoizePerInstance((value) => value.toUpperCase());

  assert.equal(transform('x', undefined), 'X');
  assert.equal(transform('x', 'primitive'), 'X');
});
