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

// ---------------------------------------------------------------------------
// createCallbackMatcher — a needle verdict is remembered per callback
// ---------------------------------------------------------------------------
//
// The timer scriptlets test every `setTimeout`/`setInterval` call's callback
// against a needle. Stringifying the callback and running the regex over its
// source cost ~0.5 µs per call for a 1.2 KB callback and grows with it; a
// polling page hands the same function back thousands of times.

/** A stand-in for a compiled needle that counts how often it is consulted. */
function countingNeedle(needle) {
  const seen = [];
  return { seen, test(source) { seen.push(source); return source.includes(needle); } };
}

test('createCallbackMatcher judges a function once, however often it is passed', async () => {
  const { createCallbackMatcher } = await import('./shared-utils.js');
  const needle = countingNeedle('showAds');
  const matches = createCallbackMatcher(needle);
  const hit = function showAds() {};
  const miss = function render() {};

  for (let i = 0; i < 50; i++) {
    assert.equal(matches(hit), true);
    assert.equal(matches(miss), false);
  }
  assert.equal(needle.seen.length, 2, 'one test per distinct function');
  assert.match(needle.seen[0], /function showAds/, 'judged on its real source');
});

test('createCallbackMatcher keeps verdicts apart per function and per matcher', async () => {
  const { createCallbackMatcher } = await import('./shared-utils.js');
  const a = function showAds() {};
  const b = function showAds() { return 1; }; // same name, another function
  const plain = createCallbackMatcher(countingNeedle('return 1'));
  const inverted = createCallbackMatcher(countingNeedle('return 1'), true);

  assert.equal(plain(a), false);
  assert.equal(plain(b), true);
  assert.equal(inverted(a), true, '`!needle`: match when the needle is absent');
  assert.equal(inverted(b), false);
  assert.equal(plain(a), false, 'the inverted matcher did not overwrite this one');
});

test('createCallbackMatcher judges a string handler every time, by its text', async () => {
  // `setTimeout("code", ms)` — a string has no identity to remember it by,
  // and two equal strings must get the same answer anyway.
  const { createCallbackMatcher } = await import('./shared-utils.js');
  const needle = countingNeedle('adblock');
  const matches = createCallbackMatcher(needle);

  assert.equal(matches('checkAdblock()'), false);
  assert.equal(matches('adblockDetected()'), true);
  assert.equal(matches('adblockDetected()'), true);
  assert.equal(needle.seen.length, 3);
  assert.equal(matches(undefined), false, 'a missing handler is judged as the text "undefined"');
  assert.equal(needle.seen[3], 'undefined');
});

test('createCallbackMatcher agrees with testing the source directly', async () => {
  const { createCallbackMatcher, functionToString, patternToRegex } = await import('./shared-utils.js');
  const callbacks = [
    function adblockCheck() { return 'adblock'; },
    () => 42,
    async function load() {},
    class Widget {},
    Math.max,
    function () {}.bind(null),
  ];
  for (const pattern of ['adblock', '/^function\\s+\\w+Check/', 'native code', '']) {
    for (const invert of [false, true]) {
      const re = patternToRegex(pattern);
      const matches = createCallbackMatcher(re, invert);
      for (const cb of callbacks) {
        const expected = re.test(functionToString(cb)) !== invert;
        assert.equal(matches(cb), expected, `${pattern} / ${invert} / first`);
        assert.equal(matches(cb), expected, `${pattern} / ${invert} / remembered`);
      }
    }
  }
});
