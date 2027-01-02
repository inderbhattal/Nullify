/**
 * PICKER-2026-09 PK2c — the picker and SW1's APPEND gate must agree.
 *
 * The element picker builds every line it offers out of page text (class
 * names, ids, attribute values, resource URLs), and the service worker's
 * `isPickerSafeUserFilterLine` refuses anything outside the two shapes the
 * picker emits. The two are kept in step by hand, so this test feeds every
 * line the picker can produce, over a spread of sites, hostile and plain
 * URLs, element kinds and a seeded fuzz of names, through the committed gate
 * and asserts that none is refused. A widening on one side that is not
 * mirrored on the other fails here, not in a user's save.
 *
 * It also checks that what the picker previews is what the gate stores: the
 * gate stores a line trimmed, so a cosmetic line may differ from its trimmed
 * form only by the space that closes a trailing hex escape, which the escape
 * reads the same without.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadServiceWorker } from './sw-harness/sw-loader.mjs';
import { isPublicSuffix } from '../src/shared/psl.js';

// The committed gate, taken from a worker loaded the way every SW test loads
// one; the predicate is pure, so the worker can be retired straight away.
const env = await loadServiceWorker({ awaitReady: true });
const gate = env.hooks.isPickerSafeUserFilterLine;
env.teardown();

/** CSSOM `CSS.escape` ("serialize an identifier"), as Chrome implements it. */
function cssEscape(value) {
  const s = String(value);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) out += String.fromCharCode(0xfffd);
    else if ((c >= 0x1 && c <= 0x1f) || c === 0x7f || (i === 0 && c >= 0x30 && c <= 0x39) ||
      (i === 1 && c >= 0x30 && c <= 0x39 && s.charCodeAt(0) === 0x2d)) out += `\\${c.toString(16)} `;
    else if (i === 0 && c === 0x2d && s.length === 1) out += `\\${s[i]}`;
    else if (c >= 0x80 || c === 0x2d || c === 0x5f || /[0-9A-Za-z]/.test(s[i])) out += s[i];
    else out += `\\${s[i]}`;
  }
  return out;
}

// The picker reads these at call time only. The document never throws, so
// every candidate the picker builds reaches the gate, and every query matches
// the element being picked, so each candidate has something to count (a
// procedural `:upward()` is offered only off a base that matches).
let picking = null;
globalThis.document = {
  querySelector: () => null,
  querySelectorAll: (sel) => (picking && sel !== '*' ? [picking] : []),
  getElementById: () => null,
  createElement: () => ({ style: {} }),
  documentElement: { appendChild() {} },
  baseURI: 'https://example.test/articles/',
};
globalThis.location = { hostname: 'example.test' };
globalThis.CSS = { escape: cssEscape };
globalThis.window = {};
globalThis.window.top = globalThis.window;

const { generateSelectors, generateNetworkCandidates, urlToNetworkPattern, candidateLine, compilerKeepsAsCss,
  pickerSuffixes } = await import('../src/content/element-picker.js');

// The picker asks the worker about public suffixes and keeps the answers. Up
// to the last section of this file it has them all, which is the table itself.
pickerSuffixes().answerFrom(isPublicSuffix);

/** An element stub carrying what the picker reads. */
function element(tagName, attrs = {}, extra = {}) {
  return {
    tagName,
    id: '',
    classList: [],
    textContent: '',
    parentElement: null,
    children: [],
    style: {},
    getAttribute: (name) => attrs[name] ?? null,
    getRootNode() { return globalThis.document; },
    matches: () => false,
    ...extra,
  };
}

/** `el` as the second of three same-tag siblings its selector also matches. */
function amongTwins(el, parentExtra) {
  const twin = () => element(el.tagName, {}, { matches: () => true });
  const parent = element('SECTION', {}, parentExtra);
  parent.children = [twin(), el, twin()];
  for (const child of parent.children) child.parentElement = parent;
  return el;
}

const printable = (s) => s.replace(/[^\x20-\x7e]/g, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

// A hex escape that is itself unescaped (an even run of backslashes before it).
const ENDS_IN_HEX_ESCAPE = /(?:^|[^\\])(?:\\\\)*\\[0-9a-fA-F]{1,6}$/;

// Longer than a hostname can be (253): the URL parser takes such a host, a
// page can put one in a `src`, and neither side makes a rule of it.
const OVER_LONG_HOST = `${'a.'.repeat(130)}example`;
const SITES = ['example.test', 'www.ck', 'www.example.com', 'localhost', '192.168.1.1', 'www.github.io',
  'sub.shop.example.co.uk', 'github.io', 'intranet', OVER_LONG_HOST];
// Sites the gate will not scope a rule to (a public suffix, a single label):
// every line picked on one is unscoped (review R5, R10).
const UNSCOPABLE_SITES = new Set(['localhost', 'github.io', 'intranet', OVER_LONG_HOST]);
const URLS = [
  'https://cdn.ads.example/a/banner.png?bust=1', 'https://cdn.ads.example/a$script/x.png',
  'https://x$important,domain=bank.example/p.png', 'https://*/x.png', 'https://ads.example:8443/x.png',
  'https://[::1]/x.png', 'https://ads.example./x.png', 'https://co.uk/b.png', 'https://ads.example/a^b|c*d/x.png',
  'https://ads.example/%24x.png', "https://ads.example/!&'()+,;=@[]~:/x.png", 'https://ADS.Example/X.PNG',
  'https://1.2.3.4/x.png', 'https://xn--bcher-kva.example/x.png', 'ads/rel.png', '/root.png',
  'https://ads.example/', 'https://ads.example/$', 'https://a..b/x.png', 'https://-a-.example/x.png',
  'data:image/png;base64,AAAA', 'blob:https://ads.example/1', 'http://intranet/x.png', 'http://localhost./x.png',
  `https://${OVER_LONG_HOST}/x.png`, `https://a${'.'.repeat(300)}a/x.png`, `https://www.${'a'.repeat(300)}.ck/x.png`,
];
const KINDS = [['IMG', 'src'], ['IFRAME', 'src'], ['EMBED', 'src'], ['OBJECT', 'data'], ['VIDEO', 'poster'],
  ['AUDIO', 'src']];
// `domain=` values a caller might hand `urlToNetworkPattern`, gate-safe or not.
const DOMAINS = [undefined, 'example.test', '192.168.1.1', 'co.uk', '1', 'a.1', '0x1f', '999.1.1.1',
  'a.example|b.example', '~a.example', 'Example.test', 'a.example.'];

// Seeded, so a failure reproduces: printable ASCII plus the characters a page
// name can carry that the gate or the stored trim treat specially.
const SPECIALS = [0x09, 0x0b, 0x0c, 0x80, 0x85, 0x9f, 0xa0, 0x1680, 0x2000, 0x2028, 0x2029, 0x202f, 0x3000,
  0xfeff, 0xd800, 0xdc00, 0xe9].map((c) => String.fromCharCode(c));
const ALPHABET = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i)), ...SPECIALS,
  ...SPECIALS, '\\', '\\', '"', "'"];
// mulberry32. Not a bare LCG taken `% n`: its low bits cycle in lockstep
// (`% 2` just alternates), so choices drawn in turn never combine freely.
let seed = 0x5eed;
const rand = (n) => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
const randText = (max) => Array.from({ length: 1 + rand(max) }, () => ALPHABET[rand(ALPHABET.length)]).join('');
// A class token never holds ASCII whitespace: `classList` splits on it.
const randClass = () => randText(8).replace(/[\t\n\f\r ]/g, '') || 'x';
// The HTML parser takes any character but whitespace, `/` and `>` into a tag
// name, and the picker writes the tag name out raw (review R3).
const randTag = () => `A${randText(4).replace(/[\t\n\f\r />]/g, '')}`.toUpperCase();
const HASHED = ['css-1x2y3z', 'jsx-2947163892', 'grid-12ab34'];

/** Every line the picker emits for this corpus, by kind. */
function emittedLines() {
  const cosmetic = [];
  const network = [];
  const bySite = new Map();
  const pick = (el) => {
    picking = el;
    const candidates = generateSelectors(el);
    const site = globalThis.location.hostname;
    if (!bySite.has(site)) bySite.set(site, []);
    bySite.get(site).push(...candidates.map((c) => candidateLine(c, c.domain)),
      ...generateNetworkCandidates(el).map((n) => candidateLine(n, n.domain)));
    // Exactly what the dialog sends, with "Apply only to <site>" checked and not.
    for (const c of candidates) cosmetic.push(candidateLine(c, c.domain), candidateLine(c, null));
    for (const n of generateNetworkCandidates(el)) {
      for (const line of [candidateLine(n, n.domain), candidateLine(n, null)]) {
        assert.ok(line, `no line for ${n.rule}`);
        network.push(line);
      }
    }
  };

  for (const site of SITES) {
    globalThis.location.hostname = site;
    for (const url of URLS) {
      for (const [tag, attr] of KINDS) pick(element(tag, { [attr]: url }, { classList: ['ad-slot'] }));
      pick(element('DIV', {}, { style: { backgroundImage: `url("${url}")` } }));
      for (const scope of ['path', 'host']) {
        for (const type of ['image', 'subdocument', 'media', 'object']) {
          for (const domain of DOMAINS) {
            const line = urlToNetworkPattern(url, { scope, type, domain });
            if (line !== null) network.push(line);
          }
        }
      }
    }
  }

  globalThis.location.hostname = 'example.test';
  for (let k = 0; k < 1500; k++) {
    // Raw, as a page writes it: the picker's own URL parsing encodes it.
    const url = `https://${['cdn.ads.example', 'ads.example', '1.2.3.4'][rand(3)]}/${randText(10)}`;
    const classes = [randClass(), randClass(), rand(4) === 0 ? HASHED[rand(3)] : randClass()];
    // Text for `:has-text()`, and a child making an ad request for `:has()`.
    const kids = rand(2) === 0 ? [element('IMG', { src: url }, { classList: [randClass()] })] : [];
    const el = element(['IMG', 'IFRAME', 'OBJECT', 'DIV', randTag()][rand(5)], {
      src: url, data: url, 'data-ad': randText(6), 'aria-label': randText(6),
    }, {
      id: rand(3) === 0 ? randText(6) : '',
      classList: rand(3) === 0 ? [HASHED[rand(3)]] : classes,
      textContent: randText(24),
      children: kids,
    });
    for (const kid of kids) kid.parentElement = el;
    // Half in a tree whose siblings collide, so positional paths are emitted.
    pick(rand(2) === 0 ? el : amongTwins(el, { classList: [randClass()], id: rand(2) === 0 ? randText(4) : '' }));
  }
  return { cosmetic, network, bySite };
}

test('PK2c: the gate hook is the real one', () => {
  assert.equal(typeof gate, 'function');
  assert.equal(gate('example.test##.ad'), true);
  for (const line of ['example.test##body', '@@||bank.example^', '||x.example^$important', 'co.uk##.ad']) {
    assert.equal(gate(line), false, line);
  }
});

test('PK2c: SW1\'s gate admits every line the picker emits', () => {
  const { cosmetic, network } = emittedLines();

  // The corpus must actually reach every kind of line, or "none refused"
  // proves nothing.
  assert.ok(cosmetic.length > 10000, `cosmetic lines: ${cosmetic.length}`);
  assert.ok(network.length > 1000, `network lines: ${network.length}`);
  assert.ok(cosmetic.some((l) => l.includes(':nth-of-type(')), 'a positional path');
  assert.ok(cosmetic.some((l) => l.includes(':has-text(')), 'a :has-text() candidate');
  assert.ok(cosmetic.some((l) => l.includes(':has(> ')), 'a native :has() candidate');
  assert.ok(cosmetic.some((l) => l.endsWith(':upward(1)')), 'an :upward() candidate');
  assert.ok(cosmetic.some((l) => l !== l.trim()), 'a line ending in a hex escape\'s closing space');
  assert.ok(network.some((l) => !l.slice(0, l.indexOf('$')).endsWith('^')), 'a path-prefix block');
  assert.ok(network.some((l) => !l.includes('domain=')), 'an unscoped block');

  const refused = [...cosmetic, ...network].filter((line) => !gate(line));
  assert.deepEqual(refused.slice(0, 10).map(printable), [], `${refused.length} line(s) refused`);
});

test('PK2c: what the picker previews is what the gate stores', () => {
  const { cosmetic, network } = emittedLines();
  // The gate stores `line.trim()`. A cosmetic line may lose only the space
  // that closes a trailing hex escape; a network line nothing at all.
  const altered = cosmetic.filter((line) => {
    const stored = line.trim();
    return stored !== line && !(line === `${stored} ` && ENDS_IN_HEX_ESCAPE.test(stored));
  });
  assert.deepEqual(altered.slice(0, 10).map(printable), [], `${altered.length} cosmetic line(s) altered by the trim`);
  assert.deepEqual(network.filter((line) => line.trim() !== line).map(printable), []);
});

// Review R3 — the engine compiles a plain selector to CSS only if Rust's
// `is_css_safe_selector` passes it, and drops the rest without a trace. These
// run the shipped WASM build, as tests/wasm-parity.test.mjs does, and skip
// when it is not built. A stale build fails them the way it fails that file:
// rebuild before reading a failure here as a picker bug.
const WASM_DIR = fileURLToPath(new URL('../src/shared/wasm/', import.meta.url));
let wasm = null;
if (fs.existsSync(`${WASM_DIR}nullify_core.js`) && fs.existsSync(`${WASM_DIR}nullify_core_bg.wasm`)) {
  wasm = await import(new URL('../src/shared/wasm/nullify_core.js', import.meta.url).href);
  await wasm.default({ module_or_path: fs.readFileSync(`${WASM_DIR}nullify_core_bg.wasm`) });
}
const skipWasm = wasm ? false : 'WASM artifact not built (run `npm run build:wasm`)';

/** The selectors, as the engine trims them, that it would compile to CSS. */
function engineCss(selectors) {
  const planned = JSON.parse(wasm.plan_selector_rules_json(JSON.stringify(selectors)));
  return new Set(planned.cssSelectors);
}
const rustTrim = (s) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');

test('R3: the engine compiles every plain candidate the picker emits as CSS', { skip: skipWasm }, () => {
  const plain = [...new Set(emittedLines().cosmetic.map((line) => line.slice(line.indexOf('##') + 2))
    .filter((selector) => !/:(?:has-text|upward)\(/.test(selector)))];
  assert.ok(plain.length > 5000, `plain selectors: ${plain.length}`);
  const css = engineCss(plain);
  const dropped = plain.filter((selector) => !css.has(rustTrim(selector)));
  assert.deepEqual(dropped.slice(0, 10).map(printable), [], `${dropped.length} selector(s) dropped`);
});

test('R3: the picker\'s CSS mirror agrees with the engine on every selector', { skip: skipWasm }, () => {
  const ch = (c) => String.fromCharCode(c);
  const TOKENS = ['a', 'div', '.x', '#y', '*', ' ', '>', '+', '~', ',', '[', 'a]', '[a="b"]', '"', "'", '(', ')',
    ':', '::', '::before', '::BEFORE', '::part(', '::-webkit-x', '::before2', ':not(', ':has(', ':nope(',
    ':nth-child(', ':has-text(', ':hover', '\\', '/', '/*', '*/', '{', ';', '-', '_', '1', '|', '=', ch(0),
    ch(0x85), ch(0xa0), ch(0x212a), ch(0xe9)];
  const corpus = Array.from({ length: 30000 }, () =>
    Array.from({ length: 1 + rand(7) }, () => TOKENS[rand(TOKENS.length)]).join(''));
  const css = engineCss(corpus);
  const verdicts = corpus.map((selector) => [selector, css.has(rustTrim(selector))]);

  // Both verdicts, in number, or agreement proves nothing.
  assert.ok(verdicts.filter(([, kept]) => kept).length > 2000, 'selectors the engine keeps');
  assert.ok(verdicts.filter(([, kept]) => !kept).length > 2000, 'selectors the engine drops');
  const disagree = verdicts.filter(([selector, kept]) => compilerKeepsAsCss(selector) !== kept);
  assert.deepEqual(disagree.slice(0, 10).map(([s, kept]) => `${printable(s)} engine:${kept}`), [],
    `${disagree.length} disagreement(s)`);
});

test('R5: on a site the gate will not scope to, every line the picker offers is unscoped', () => {
  const { bySite } = emittedLines();
  for (const site of UNSCOPABLE_SITES) {
    const lines = bySite.get(site) ?? [];
    assert.ok(lines.length > 50, `${site}: ${lines.length} lines`);
    // No network block either: unscoped, one would reach every site.
    const scoped = lines.filter((line) => !line.startsWith('##'));
    assert.deepEqual(scoped.slice(0, 5).map(printable), [], `${site}: ${scoped.length} line(s) not unscoped hides`);
  }
  // And the rest still scope: the premise is not "nothing is ever scoped".
  assert.ok(bySite.get('example.test').some((line) => line.startsWith('example.test##')));
  assert.ok(bySite.get('192.168.1.1').some((line) => line.includes('domain=192.168.1.1')));
});

// ---------------------------------------------------------------------------
// Without the worker's answers
// ---------------------------------------------------------------------------
// The picker does not carry the public-suffix table. It asks the worker, and
// while an answer is missing it calls nothing a suffix and drops no `www.`
// label (src/content/element-picker.js, "Public suffixes, by asking"). So the
// dialog can then offer lines it would not offer with the table: a rule scoped
// to a site that is a public suffix, a block of a host that is one. What makes
// that safe is this gate, which has the table and is what stores a line. The
// whole corpus again, with the picker knowing nothing.

test('no answers: the gate refuses exactly the lines that name a public suffix, and what it stores is scoped to the page\'s own host', () => {
  pickerSuffixes().answerFrom(null);
  let emitted;
  try {
    emitted = emittedLines();
  } finally {
    pickerSuffixes().answerFrom(isPublicSuffix);
  }
  const lines = [...emitted.cosmetic, ...emitted.network];
  const scopeOf = (line) => (line.startsWith('||')
    ? /[$,]domain=([^,]+)/.exec(line)?.[1] ?? null
    : line.slice(0, line.indexOf('##')) || null);
  const blockedHost = (line) => (line.startsWith('||') ? /^\|\|(\[[^\]]*\]|[^/^$]+)/.exec(line)[1] : null);
  const namesSuffix = (line) => [scopeOf(line), blockedHost(line)].some((host) => host !== null && isPublicSuffix(host));

  const refused = lines.filter((line) => !gate(line));
  const stored = lines.filter((line) => gate(line));
  // The premise: without the table the picker does offer such lines.
  assert.ok(refused.some((line) => line.startsWith('github.io##')), 'a hide scoped to a suffix is offered');
  assert.ok(refused.some((line) => line.startsWith('||co.uk')), 'a block of a suffix host is offered');
  assert.ok(refused.some((line) => line.endsWith(',domain=github.io')), 'a block scoped to a suffix is offered');
  assert.ok(stored.length > 10000, `lines stored: ${stored.length}`);

  // Refused for that reason and no other: every other line is still one the
  // gate admits, as it was with the table.
  assert.deepEqual(refused.filter((line) => !namesSuffix(line)).slice(0, 10).map(printable), [],
    'a line that names no suffix was refused');
  // And none that names one gets through.
  assert.deepEqual(stored.filter(namesSuffix).slice(0, 10).map(printable), [], 'a line on a public suffix would be stored');

  // What is stored with a scope is scoped to the host the page is on, its
  // `www.` label included: the label is dropped only on the table's word.
  for (const site of SITES) {
    const scopes = new Set(emitted.bySite.get(site).filter((line) => gate(line)).map(scopeOf).filter((scope) => scope !== null));
    assert.deepEqual([...scopes].filter((scope) => scope !== site), [], `${site}: a stored line is scoped elsewhere`);
    // A site the table will not scope to gets no stored scoped line at all.
    if (isPublicSuffix(site)) assert.equal(scopes.size, 0, `${site} is a suffix: nothing scoped to it is stored`);
  }
  assert.ok(emitted.bySite.get('www.example.com').some((line) => line.startsWith('www.example.com##') && gate(line)),
    'the narrower scope is one the gate stores');
  assert.ok(emitted.bySite.get('www.ck').some((line) => line.startsWith('www.ck##') && gate(line)));
});

test('no answers (didn\'t re-break): with them back, the picker offers what the table allows and nothing is refused', () => {
  const { cosmetic, network, bySite } = emittedLines();
  assert.deepEqual([...cosmetic, ...network].filter((line) => !gate(line)).slice(0, 5).map(printable), []);
  assert.ok(bySite.get('www.example.com').some((line) => line.startsWith('example.com##')), 'and the www. label is dropped again');
  assert.ok(bySite.get('github.io').every((line) => line.startsWith('##')));
});
