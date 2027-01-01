/**
 * Taking the dots off the ends of a hostname takes time in proportion to the
 * hostname.
 *
 * Every normalizer here did it with `.replace(/^\.+|\.+$/g, '')`. On a run of
 * dots that is not at an end, that expression tries `\.+$` from each dot of
 * the run and fails each time: the cost grows with the square of the run
 * (57 ms at 10,000 dots, 3.5 s at 80,000). The strings are a page's to choose:
 * the host of an image's URL goes through the element picker, and a frame
 * without a URL of its own names its host to the service worker. One such
 * string kept the worker, which serves every tab, busy for seconds.
 *
 * Two things are checked. The answers are what they were: each function is
 * compared with the same function fed a string the old expression has already
 * trimmed, over runs of dots at the start, in the middle and at the end. And
 * the time is linear: a host with 200,000 dots in the middle, which the old
 * expression needs about 22 seconds for, is dealt with inside a quarter of a
 * second. Linear code takes a millisecond or two, so the bound is about a
 * hundred times away from both; it is taken as the best of three tries, and
 * only a machine that stalls a hundred-fold three times running fails it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { entityKeys, isValidAllowlistDomain, normalizeAllowlist, normalizeHostname } from './hostname.js';
import { ancestorDomains, isPublicSuffix, lookupDomains } from './psl.js';

/** The expression that was everywhere, on strings short enough for it. */
const trimmedTheOldWay = (value) => value.replace(/^\.+|\.+$/g, '');

const dots = (n) => '.'.repeat(n);
/** Names with runs of dots wherever a run can be, in lengths the old expression can still take. */
function dotted() {
  const names = ['example.com', 'www.example.com', 'co.uk', 'www.co.uk', 'a', 'www', 'www.ck', 'any.ck', 'github.io', ''];
  const out = [];
  for (const n of [1, 2, 3, 17, 400, 1200]) {
    for (const name of names) {
      out.push(`${dots(n)}${name}`, `${name}${dots(n)}`, `${dots(n)}${name}${dots(n)}`,
        `a${dots(n)}${name}`, `${name}${dots(n)}a`, `www${dots(n)}${name}`, `${dots(n)}a${dots(n)}${name}${dots(n)}`,
        ` ${dots(n)}${name.toUpperCase()}${dots(n)} `);
    }
    // No blank between two runs of dots: there one pass of the old code left a
    // blank at the end, which a second pass took off with more dots, so "what
    // the old code made of it" would not be one thing.
    out.push(dots(n), ` ${dots(n)} `);
  }
  return out;
}

const HUGE = `a${dots(200_000)}a`;
const BOUND_MS = 250;

/** Milliseconds `fn` takes, best of up to three tries. */
function quickest(fn) {
  let best = Infinity;
  for (let attempt = 0; attempt < 3 && best > BOUND_MS; attempt++) {
    const started = process.hrtime.bigint();
    fn();
    best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
  }
  return best;
}

test('the public-suffix lookups answer as they did for a name with dots at its ends, or anywhere', () => {
  const inputs = dotted();
  assert.ok(inputs.length > 400, `${inputs.length} inputs`);
  for (const input of inputs) {
    // What the old module made of the input before it looked anything up.
    const canonical = trimmedTheOldWay(input.trim().toLowerCase());
    const what = JSON.stringify(input.length > 60 ? `${input.slice(0, 30)}…(${input.length})` : input);
    assert.equal(isPublicSuffix(input), isPublicSuffix(canonical), what);
    assert.deepEqual([...ancestorDomains(input)], [...ancestorDomains(canonical)], what);
    assert.deepEqual([...lookupDomains(input)], [...lookupDomains(canonical)], what);
    if (canonical) assert.equal([...lookupDomains(input)][0], canonical, what);
  }
  // Didn't re-break: the answers themselves.
  assert.equal(isPublicSuffix('co.uk.'), true);
  assert.equal(isPublicSuffix('..CO.UK..'), true);
  assert.equal(isPublicSuffix('example.co.uk.'), false);
  assert.equal(isPublicSuffix('...'), true, 'nothing but dots is the root');
  assert.deepEqual([...ancestorDomains('.www.bbc.co.uk.')], ['www.bbc.co.uk', 'bbc.co.uk']);
});

test('entityKeys answers as it did', () => {
  for (const input of dotted()) {
    const canonical = trimmedTheOldWay(input.trim().toLowerCase());
    assert.deepEqual(entityKeys(input), entityKeys(canonical), JSON.stringify(input.slice(0, 40)));
  }
  assert.deepEqual(entityKeys('.www.google.co.uk.'), ['www.google.*', 'google.*']);
});

/** normalizeHostname as it stood at 8ab2491, old expression and all. Not to be tidied: it is the reference. */
function normalizeHostnameAsItWas(input, { stripWww = true } = {}) {
  if (typeof input !== 'string') return '';

  let value = input.trim().toLowerCase();
  if (!value) return '';

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    ? value
    : `${value.startsWith('//') ? 'http:' : 'http://'}${value}`;

  try {
    const url = new URL(withScheme);
    value = url.hostname.toLowerCase();
  } catch {
    const cutoff = value.search(/[/?#]/);
    if (cutoff !== -1) value = value.slice(0, cutoff);
    value = value.replace(/^[^@]*@/, '');

    const colonCount = (value.match(/:/g) || []).length;
    if (colonCount === 1) {
      value = value.replace(/:\d+$/, '');
    }
  }

  value = value.replace(/^\.+|\.+$/g, '');

  if (stripWww && value.startsWith('www.') && value.includes('.', 4)) {
    const stripped = value.slice(4);
    if (!isPublicSuffix(stripped)) {
      value = stripped;
    }
  }

  return value;
}

test('normalizeHostname answers as it did', () => {
  const inputs = [...dotted(), ...dotted().flatMap((name) => [`https://${name}/a?b#c`, `user@${name}:8080`, `//${name}/x`])];
  for (const input of inputs) {
    const what = JSON.stringify(input.length > 60 ? `${input.slice(0, 30)}…(${input.length})` : input);
    assert.equal(normalizeHostname(input), normalizeHostnameAsItWas(input), what);
    assert.equal(normalizeHostname(input, { stripWww: false }), normalizeHostnameAsItWas(input, { stripWww: false }), what);
  }
  assert.equal(normalizeHostname('...Example.COM...'), 'example.com');
  assert.equal(normalizeHostname('.www.example.com.'), 'example.com');
  assert.equal(normalizeHostname('www.co.uk.'), 'www.co.uk');
  assert.equal(normalizeHostname(`a${dots(5)}b`, { stripWww: false }), `a${dots(5)}b`, 'dots in the middle are the name\'s own');
  assert.deepEqual(normalizeAllowlist(['.example.com.', 'example.com', '..']), ['example.com']);
  assert.equal(isValidAllowlistDomain(`a${dots(5)}b`), false);
});

test('a name with 200,000 dots in the middle costs what its length costs, not the square of it', () => {
  const linear = {
    'isPublicSuffix': () => isPublicSuffix(HUGE),
    'ancestorDomains, first step': () => ancestorDomains(HUGE).next(),
    'lookupDomains, first step': () => lookupDomains(HUGE).next(),
    'normalizeHostname': () => normalizeHostname(HUGE),
    'normalizeHostname, www. rule off': () => normalizeHostname(HUGE, { stripWww: false }),
    'normalizeHostname, under www.': () => normalizeHostname(`www.${HUGE}`),
    'entityKeys, of a name that is not one': () => entityKeys(`${HUGE}:`),
    'isValidAllowlistDomain': () => isValidAllowlistDomain(HUGE),
  };
  for (const [what, fn] of Object.entries(linear)) {
    const ms = quickest(fn);
    assert.ok(ms < BOUND_MS, `${what} took ${ms.toFixed(0)} ms on a ${HUGE.length}-character name; the old expression takes about 22,000`);
  }
});
