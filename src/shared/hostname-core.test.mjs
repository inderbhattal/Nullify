/**
 * hostname-core.js is hostname.js without the public-suffix table, so that a
 * bundle can name a host without carrying 84 KB it never reads.
 *
 * Two things are pinned here. The module imports nothing, or the table comes
 * back the moment someone adds a convenient import. And the split changed no
 * answer: `normalizeHostname` and `normalizeAllowlist` as they stood before
 * it are kept below, verbatim, and the functions that replaced them are run
 * against those over every shape of input the allowlist and the lookups see.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { hostnameOf, restAfterWww, trimDots, uniqueHostnames, withoutWww } from './hostname-core.js';
import { normalizeAllowlist, normalizeHostname } from './hostname.js';
import { isPublicSuffix } from './psl.js';

const read = (relative) => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

// ---------------------------------------------------------------------------
// The functions as they were before the split (src/shared/hostname.js at
// 8ab2491). Not to be tidied: they are the reference.
// ---------------------------------------------------------------------------

function normalizeHostnameBeforeTheSplit(input, { stripWww = true } = {}) {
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

function normalizeAllowlistBeforeTheSplit(domains) {
  const seen = new Set();
  const normalized = [];

  for (const domain of Array.isArray(domains) ? domains : []) {
    const value = normalizeHostnameBeforeTheSplit(domain);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
  }

  return normalized;
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** The three tables of psl.js, read out of its source: it does not export them. */
function suffixTables() {
  const source = read('./psl.js');
  const block = (name) => {
    const match = new RegExp(`const ${name} = \`\\n([^\`]*)\\n\`;`).exec(source);
    assert.ok(match, `psl.js still declares ${name}`);
    return match[1].split('\n');
  };
  return {
    suffixes: block('PUBLIC_SUFFIX_DATA'),
    wildcards: block('WILDCARD_SUFFIX_DATA'),
    exceptions: block('SUFFIX_EXCEPTION_DATA'),
  };
}

const HAND_PICKED = [
  // What hostname.test.mjs feeds it.
  '  EXAMPLE.com  ', 'https://Example.com:8080/foo?q=1#frag', 'http://user:pw@example.com/', '//example.com/path',
  'www.example.com', 'https://www.example.com/', 'www.co.uk', 'news.bbc.co.uk', 'www.bbc.co.uk',
  null, undefined, 42, '', '   ', '.example.com.', '...example.com...', 'xn--bcher-kva.example', 'Bücher.example',
  // The `www.` rule's edges: a bare label, a label and a TLD, the label twice,
  // names that only begin like it, and the list's own exception `www.ck`.
  'www', 'www.', 'www.com', 'www.www.com', 'www.www.example.com', 'www.www.www.example.com', 'wwwexample.com',
  'www2.example.com', 'WWW.Example.COM', 'www.ck', 'www.www.ck', 'www.foo.ck', 'www.deep.foo.ck',
  'www.github.io', 'www.user.github.io', 'www.city.kobe.jp', 'www.x.kobe.jp', 'www.localhost', 'www.intranet',
  // Hosts that are not names.
  '192.168.1.1', 'www.192.168.1.1', '[::1]', 'http://[2001:db8::1]:8080/x', '2001:db8::1', 'localhost', 'localhost:3000',
  // Things a user pastes, and things that do not parse.
  'example.com:443', 'example.com:notaport', 'user@example.com', 'ftp://www.example.org/file', 'example.com/a/b?c#d',
  'www.example.com.', '.www.example.com', 'a b.com', 'http://', 'http:///x', '#', '?', '/', 'exa mple', 'www.exa mple.com',
  'https://www.example.com:8443/path?q=www.co.uk', 'WWW.EXAMPLE.CO.UK', '*.example.com', 'www.*.com', 'ex%41mple.com',
  'www.example.com\t', '\n www.example.org \n', 'www..example.com', 'www.-.com', 'www.a.b.c.d.e.example.co.jp',
  { toString: () => 'www.example.com' }, ['www.example.com'], true, 0, NaN,
];

function corpus() {
  const { suffixes, wildcards, exceptions } = suffixTables();
  assert.ok(suffixes.length > 6000, `the table has ${suffixes.length} plain rules`);
  const inputs = [...HAND_PICKED];
  // Every thirteenth rule of the table, and all of the two small ones: the
  // rule itself, under `www.` (the label must stay), and as a site's suffix
  // (the label must go).
  const sampled = [...suffixes.filter((_, i) => i % 13 === 0), ...wildcards, ...exceptions,
    ...wildcards.map((base) => `foo.${base}`)];
  for (const suffix of sampled) {
    inputs.push(suffix, `www.${suffix}`, `www.www.${suffix}`, `www.name.${suffix}`, `name.${suffix}`,
      `https://WWW.Name.${suffix.toUpperCase()}:8443/path?q=1#f`, ` www.${suffix}. `);
  }
  return inputs;
}

const show = (input) => (typeof input === 'string' ? JSON.stringify(input) : String(input));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/** Every module `source` pulls in, however it says so. */
async function modulesPulledIn(source) {
  const espree = await import('espree');
  const found = [];
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' ||
        (node.type === 'ExportNamedDeclaration' && node.source)) found.push(node.source.value);
    if (node.type === 'ImportExpression') found.push('import()');
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') found.push('require()');
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  };
  visit(espree.parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  return found;
}

test('hostname-core.js imports nothing, so a bundle that imports it gets no table with it', async () => {
  const source = read('./hostname-core.js');
  assert.deepEqual(await modulesPulledIn(source), []);
  // The check sees every way of pulling a module in, a re-export among them.
  for (const line of ["import { isPublicSuffix } from './psl.js';", "import './psl.js';", "export { isPublicSuffix } from './psl.js';",
    "export * from './psl.js';", "export * as psl from './psl.js';", "const psl = await import('./psl.js');", "const psl = require('./psl.js');"]) {
    assert.equal((await modulesPulledIn(`${source}\n${line}\n`)).length, 1, line);
  }
});

test('trimDots takes the dots off both ends, as the expression it replaced did, and nothing else', () => {
  const theOldWay = (value) => value.replace(/^\.+|\.+$/g, '');
  const dots = (n) => '.'.repeat(n);
  const inputs = corpus().filter((input) => typeof input === 'string');
  for (const n of [1, 2, 3, 40, 2500]) {
    for (const name of ['', 'a', 'example.com', 'a b', ' ', 'www.co.uk']) {
      inputs.push(`${dots(n)}${name}`, `${name}${dots(n)}`, `${dots(n)}${name}${dots(n)}`, `a${dots(n)}${name}`,
        `${dots(n)}a${dots(n)}${name}${dots(n)}`, ` ${dots(n)}${name}`, `${name}${dots(n)} `);
    }
  }
  for (const input of inputs) assert.equal(trimDots(input), theOldWay(input), JSON.stringify(input.slice(0, 40)));
  assert.equal(trimDots('..a.b..'), 'a.b');
  assert.equal(trimDots('....'), '');
});

test('hostnameOf and the www. rule take a name with 200,000 dots in the middle in their stride', () => {
  // The old expression needs about 22 s for this string (hostname-linear.test.mjs
  // says how the bound is chosen); these take a millisecond or two.
  const huge = `a${'.'.repeat(200_000)}a`;
  const quickest = (fn) => {
    let best = Infinity;
    for (let attempt = 0; attempt < 3 && best > 250; attempt++) {
      const started = process.hrtime.bigint();
      fn();
      best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
    }
    return best;
  };
  for (const [what, fn] of Object.entries({
    trimDots: () => trimDots(huge),
    hostnameOf: () => hostnameOf(huge),
    'hostnameOf, of a URL': () => hostnameOf(`https://${huge}/x.png`),
    'hostnameOf, of what is no URL': () => hostnameOf(`${huge} x`),
    'withoutWww and restAfterWww': () => withoutWww(`www.${huge}`, () => false) + restAfterWww(`www.${huge}`),
  })) {
    const ms = quickest(fn);
    assert.ok(ms < 250, `${what} took ${ms.toFixed(0)} ms`);
  }
});

test('normalizeHostname answers what it answered before the split, with and without the www rule', () => {
  const inputs = corpus();
  assert.ok(inputs.length > 3000, `${inputs.length} inputs`);
  let stripped = 0;
  let kept = 0;
  for (const input of inputs) {
    const before = normalizeHostnameBeforeTheSplit(input);
    assert.equal(normalizeHostname(input), before, show(input));
    assert.equal(normalizeHostname(input, { stripWww: false }),
      normalizeHostnameBeforeTheSplit(input, { stripWww: false }), `${show(input)}, stripWww: false`);
    const whole = normalizeHostnameBeforeTheSplit(input, { stripWww: false });
    if (whole.startsWith('www.') && whole.includes('.', 4)) {
      if (before === whole) kept += 1;
      else stripped += 1;
    }
  }
  // The corpus must exercise both answers to the one question the table is asked.
  assert.ok(stripped > 500, `${stripped} inputs lose their www. label`);
  assert.ok(kept > 500, `${kept} inputs keep it because the rest is a public suffix`);
});

test('hostnameOf is normalizeHostname without the www rule', () => {
  for (const input of corpus()) {
    assert.equal(hostnameOf(input), normalizeHostnameBeforeTheSplit(input, { stripWww: false }), show(input));
  }
});

test('withoutWww with the table\'s answers completes it', () => {
  for (const input of corpus()) {
    assert.equal(withoutWww(hostnameOf(input), isPublicSuffix), normalizeHostnameBeforeTheSplit(input), show(input));
  }
});

test('withoutWww asks about restAfterWww(host), once, and about nothing else', () => {
  // A page without the table sends exactly these hosts to the worker.
  for (const input of corpus()) {
    const host = hostnameOf(input);
    const asked = [];
    withoutWww(host, (rest) => { asked.push(rest); return false; });
    const rest = restAfterWww(host);
    assert.deepEqual(asked, rest === null ? [] : [rest], show(input));
  }
  assert.equal(restAfterWww('www.example.com'), 'example.com');
  assert.equal(restAfterWww('www.co.uk'), 'co.uk');
  assert.equal(restAfterWww('www.com'), null, 'a label and a TLD: nothing is left to be a site');
  assert.equal(restAfterWww('example.com'), null);
  assert.equal(restAfterWww('wwwexample.com'), null);
  assert.equal(restAfterWww(''), null);
});

test('the answer decides, and only for a host the rule applies to', () => {
  assert.equal(withoutWww('www.example.com', () => false), 'example.com');
  assert.equal(withoutWww('www.example.com', () => true), 'www.example.com');
  assert.equal(withoutWww('example.com', () => { throw new Error('not asked'); }), 'example.com');
  assert.equal(withoutWww('www.com', () => { throw new Error('not asked'); }), 'www.com');
});

test('normalizeAllowlist answers what it answered before the split', () => {
  const inputs = corpus();
  const lists = [
    inputs,
    [...inputs].reverse(),
    inputs.filter((_, i) => i % 7 === 0),
    ['www.example.com', 'example.com', 'EXAMPLE.com', 'https://www.example.com/x', '', null, 'b.example', 'www.co.uk', 'co.uk'],
    [],
    null, undefined, 'www.example.com', { 0: 'example.com', length: 1 },
  ];
  for (const list of lists) {
    assert.deepEqual(normalizeAllowlist(list), normalizeAllowlistBeforeTheSplit(list));
  }
  assert.deepEqual(normalizeAllowlist(lists[3]), ['example.com', 'b.example', 'www.co.uk', 'co.uk']);
});

test('uniqueHostnames drops the empty and the repeated, and keeps the first of each in order', () => {
  assert.deepEqual(uniqueHostnames(['b.example', '', 'a.example', 'b.example', 'a.example', 'c.example']),
    ['b.example', 'a.example', 'c.example']);
  assert.deepEqual(uniqueHostnames([]), []);
});
