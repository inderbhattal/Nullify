import test from 'node:test';
import assert from 'node:assert/strict';
import { NATIVE_FUNCTIONAL_PSEUDO_CLASSES, isProceduralSelector } from '../shared/proc-ops.js';
import { isPublicSuffix } from '../shared/psl.js';

// element-picker.js reads DOM globals at call time only (its module top level
// just defines constants), so stubs installed here are in place before any
// exported function runs.

class FakeShadowRoot {
  constructor(host) { this.host = host; }
}

/** Minimal element stub carrying what the picker touches. */
function el(overrides = {}) {
  return {
    tagName: 'DIV',
    id: '',
    classList: [],
    textContent: '',
    parentElement: null,
    getAttribute: () => null,
    getRootNode() { return globalThis.document; },
    querySelectorAll: () => [],
    style: { setProperty: () => {} },
    ...overrides,
  };
}

// Mutable per-test document state: selector -> matches at the document level,
// plus the elements returned by a wildcard scan (used for shadow traversal).
const docState = { byLevel: new Map(), all: [] };

/**
 * Node stub with the two behaviours the picker's DOM writes depend on:
 * assigning `innerHTML` re-parses (and therefore *replaces*) the children —
 * which is how §5.16's listener loss happens — while `appendChild` does not.
 */
function makeNode(tag = 'div') {
  return {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    style: {},
    children: [],
    listeners: new Map(),
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(value) { this._html = value; this.children = []; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); },
    remove() {
      mountedById.delete(this.id);
      const siblings = this.parentNode?.children;
      if (siblings) siblings.splice(siblings.indexOf(this), 1);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
  };
}

// Elements the picker mounted on documentElement, keyed by id.
const mountedById = new Map();
// document-level listeners, keyed by `type` (all of the picker's are capture).
const docListeners = new Map();

globalThis.document = {
  querySelectorAll(sel) {
    if (sel === '*') return docState.all;
    return docState.byLevel.get(sel) || [];
  },
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  getElementById: (id) => mountedById.get(id) || null,
  createElement: (tag) => makeNode(tag),
  documentElement: {
    appendChild(node) { if (node?.id) mountedById.set(node.id, node); return node; },
  },
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  elementFromPoint: () => null,
};
globalThis.location = { hostname: 'example.test' };
globalThis.CSS = { escape: (s) => s };
globalThis.ShadowRoot = FakeShadowRoot;
globalThis.window = { top: globalThis.window ?? {} };
globalThis.window.top = globalThis.window; // top frame by default

const {
  generateSelectors, isShadowOnlySelector, savePickerRule, activatePicker, deactivatePicker,
  generateNetworkCandidates, urlToNetworkPattern, compilerKeepsSelector, compilerKeepsAsCss, looksHashed, selectorScore,
  candidateLine, escapeHasTextArg, pickerSuffixes,
} = await import('./element-picker.js');

// The picker does not carry the public-suffix table: it asks the service
// worker and keeps the answers (element-picker-suffixes.test.mjs is about the
// asking, and about the time before an answer). Everything in this file is
// about what the picker does once it knows, so it is given the table itself.
pickerSuffixes().answerFrom(isPublicSuffix);

/** Dispatch to whatever the picker registered on `document` for `type`. */
function fireDocEvent(type, event) {
  for (const fn of docListeners.get(type) || []) fn(event);
  return event;
}

/** An event stub that records which suppression calls it received. */
function makeEvent(overrides = {}) {
  const e = {
    type: 'keydown',
    key: 'k',
    target: { closest: () => null },
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    stopImmediatePropagation() { this.propagationStopped = true; },
    ...overrides,
  };
  return e;
}

function resetPickerEnv() {
  deactivatePicker();
  mountedById.clear();
  docListeners.clear();
  docState.byLevel = new Map();
  docState.all = [];
  globalThis.window.top = globalThis.window;
}

function makeDialog() {
  const footer = makeNode('div');
  footer.className = 'adblock-picker-footer';
  // The buttons `updatePickerDialog` wires listeners onto.
  footer.children = [makeNode('button'), makeNode('button')];
  footer._html = '<button id="adblock-picker-cancel2">Cancel</button>';
  return {
    footer,
    footerText: () => footer.children.map((c) => c.textContent).join(' '),
    querySelector: (sel) => (sel === '.adblock-picker-footer' ? footer : null),
  };
}

// §5.30 — the picker must not offer (or save) candidates that document-level
// CSS cannot apply because they only exist inside a shadow root.

test('picker offers only host-level candidates for shadow-DOM elements (§5.30)', () => {
  const host = el({ tagName: 'ASIDE', id: 'widget', classList: ['promo-box'] });
  const shadow = new FakeShadowRoot(host);
  const inner = el({
    tagName: 'SPAN',
    id: 'inner-ad',
    classList: ['ad-box', 'ad-label'],
    getRootNode: () => shadow,
  });
  docState.byLevel = new Map([
    ['#widget', [host]],
    ['.promo-box', [host]],
    ['aside', [host]],
  ]);
  docState.all = [];

  const candidates = generateSelectors(inner);
  assert.ok(candidates.length > 0, 'host-level candidates offered');
  assert.ok(candidates.some((c) => c.selector === '#widget'));
  // Prior code went on to offer #inner-ad / .ad-box — selectors a saved
  // document-level rule could never apply.
  for (const c of candidates) {
    assert.ok(
      !c.selector.includes('inner-ad') && !c.selector.includes('ad-box'),
      `shadow-internal candidate offered: ${c.selector}`
    );
  }
});

test('saving a shadow-only selector is refused with an explanation (§5.30)', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); } },
  };

  // `.ad-box` matches nothing at the document level, but the shadow-piercing
  // deep query (what the preview shows) finds a hit inside a shadow root.
  const hostEl = el();
  hostEl.shadowRoot = { querySelectorAll: (sel) => (sel === '.ad-box' ? [el()] : []) };
  docState.byLevel = new Map();
  docState.all = [hostEl];
  assert.equal(isShadowOnlySelector('.ad-box'), true);

  const dialog = makeDialog();
  await savePickerRule('example.test##.ad-box', '.ad-box', 'example.test', dialog);

  // Prior code persisted the dead rule and showed "Rule saved".
  assert.equal(sent.length, 0, 'nothing persisted');
  assert.match(dialog.footerText(), /shadow/i);
  assert.ok(!dialog.footer.innerHTML.includes('Rule saved'));
});

// §5.31 — the save path must be a single atomic append, not a
// read-modify-write that races other writers.

test('picker save is a single atomic APPEND_USER_FILTER message (§5.31)', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); } },
  };

  const target = el();
  docState.byLevel = new Map([['.ad-banner', [target]]]);
  docState.all = [];

  const dialog = makeDialog();
  await savePickerRule('example.test##.ad-banner', '.ad-banner', 'example.test', dialog);

  // Prior code issued GET_USER_FILTERS + SET_USER_FILTERS — two pickers (or a
  // picker plus an options-page edit) silently dropped one rule.
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    type: 'APPEND_USER_FILTER',
    payload: { line: 'example.test##.ad-banner' },
  });
  assert.match(dialog.footer.innerHTML, /Rule saved/);
});

test('an APPEND_USER_FILTER error response is surfaced, not shown as success (§5.31)', async () => {
  globalThis.chrome = {
    runtime: { sendMessage: () => Promise.resolve({ error: 'storage write failed' }) },
  };
  docState.byLevel = new Map([['.ad-banner', [el()]]]);
  docState.all = [];

  const dialog = makeDialog();
  await savePickerRule('##.ad-banner', '.ad-banner', 'example.test', dialog);

  assert.match(dialog.footerText(), /storage write failed/);
  assert.ok(!dialog.footer.innerHTML.includes('Rule saved'));
});

// §5.16 — the error path re-parsed the footer, replacing Cancel and Create
// with fresh nodes that carried none of the listeners wired in
// `updatePickerDialog`. The §5.30 refusal above goes through this path, so the
// user read "pick the outer element instead", picked it, clicked Create — and
// nothing happened.

test('showing an error keeps the footer buttons and their listeners (§5.16)', async () => {
  globalThis.chrome = {
    runtime: { sendMessage: () => Promise.resolve({ error: 'nope' }) },
  };
  docState.byLevel = new Map([['.ad-banner', [el()]]]);
  docState.all = [];

  const dialog = makeDialog();
  const buttonsBefore = dialog.footer.children.slice();
  await savePickerRule('##.ad-banner', '.ad-banner', 'example.test', dialog);

  // Prior code (`footer.innerHTML += …`) dropped both buttons on the floor.
  for (const button of buttonsBefore) {
    assert.ok(dialog.footer.children.includes(button), 'footer button survived');
  }
  assert.match(dialog.footerText(), /nope/);
});

test('a second error replaces the first instead of stacking (§5.16)', async () => {
  globalThis.chrome = {
    runtime: { sendMessage: () => Promise.resolve({ error: 'first' }) },
  };
  docState.byLevel = new Map([['.ad-banner', [el()]]]);
  docState.all = [];

  const dialog = makeDialog();
  // The stub's querySelector returns the footer for any selector, which is
  // enough for the de-dupe lookup inside showErrorInDialog.
  dialog.footer.querySelector = (sel) =>
    dialog.footer.children.find((c) => c.className && sel.includes(c.className)) || null;

  await savePickerRule('##.ad-banner', '.ad-banner', 'example.test', dialog);
  globalThis.chrome.runtime.sendMessage = () => Promise.resolve({ error: 'second' });
  await savePickerRule('##.ad-banner', '.ad-banner', 'example.test', dialog);

  const errors = dialog.footer.children.filter((c) => c.className.includes('error'));
  assert.equal(errors.length, 1);
  assert.match(errors[0].textContent, /second/);
});

// PICKER-2026-09 PK1 — the append recompiles the whole of My Filters, so the
// reply's `skippedNetwork`/`skippedRules` describe every stored line. The save
// must report its own line's drop, and must not blame a clean save for a line
// the user pasted long ago.

/**
 * Save with `setTimeout` captured, then fire what was queued, so the delayed
 * success toast lands inside the test. Returns the text of every toast
 * mounted; nested timers (the toast's own removal) are captured and dropped.
 */
async function saveAndFlushToasts(rule, selector, dialog, kind, elements) {
  const queued = [];
  const toasts = [];
  const root = globalThis.document.documentElement;
  const realSetTimeout = globalThis.setTimeout;
  const realAppend = root.appendChild;
  globalThis.setTimeout = (fn) => { queued.push(fn); return 0; };
  root.appendChild = function (node) {
    if (node?.className === '__adblock_picker_toast__') toasts.push(node.textContent);
    return realAppend.call(this, node);
  };
  try {
    await savePickerRule(rule, selector, 'example.test', dialog, kind, elements);
    for (const fn of queued.splice(0)) fn();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    root.appendChild = realAppend;
  }
  return toasts;
}

test('PK1: an unrelated dropped line does NOT block a clean save', async () => {
  const cases = [
    // A `$removeparam` line pasted into My Filters long ago.
    { rule: '##.ad-banner', counts: { network: 0, cosmetic: 1 },
      other: { id: null, line: '||facebook.com^$removeparam=fbclid', reason: 'unsupported option: removeparam' } },
    // A longer line that merely starts with the saved one: a prefix or
    // substring lookup blames the clean save for it.
    { rule: '||ads.example^', counts: { network: 1, cosmetic: 0 },
      other: { id: null, line: '||ads.example^$csp=x', reason: 'unsupported option: csp' } },
  ];
  for (const { rule, counts, other } of cases) {
    globalThis.chrome = {
      runtime: {
        sendMessage: () => Promise.resolve({
          ok: true,
          counts: { ...counts, skippedNetwork: 1, skippedRules: [other] },
        }),
      },
    };
    docState.byLevel = new Map([['.ad-banner', [el()]]]);
    docState.all = [];

    const dialog = makeDialog();
    await savePickerRule(rule, '.ad-banner', 'example.test', dialog);

    // A `skippedNetwork > 0` check reports an error here: the counts cover
    // every stored line, and this drop belongs to a different one.
    assert.match(dialog.footer.innerHTML, /Rule saved/, `${rule} blamed for ${other.line}`);
  }
});

test('PK1: the saved line\'s own drop is reported, not shown as saved', async () => {
  clearSheets(); // PK5: the applied sheet outlives a test
  const rule = '||x.example^$redirect=y';
  globalThis.chrome = {
    runtime: {
      sendMessage: () => Promise.resolve({
        ok: true,
        counts: {
          network: 0,
          cosmetic: 0,
          skippedNetwork: 2,
          // An older, unrelated drop listed first: reporting `skippedRules[0]`
          // shows its reason instead of this line's.
          skippedRules: [
            { id: null, line: '||facebook.com^$removeparam=fbclid', reason: 'unsupported option: removeparam' },
            { id: null, line: rule, reason: 'unsupported option: redirect' },
          ],
        },
      }),
    },
  };
  const hidden = [];
  docState.byLevel = new Map([['.ad-banner', [el({ style: { setProperty: (p) => hidden.push(p) } })]]]);
  docState.all = [];

  const dialog = makeDialog();
  const toasts = await saveAndFlushToasts(rule, '.ad-banner', dialog);

  // Prior code checked only `res.ok`, so a line the compiler dropped read as
  // "Rule saved".
  assert.match(dialog.footerText(), /unsupported option: redirect/);
  assert.doesNotMatch(dialog.footerText(), /removeparam/);
  assert.ok(!dialog.footer.innerHTML.includes('Rule saved'));
  // Nor the other two success signals: the element vanishing (a reload will
  // not hide it) and the toast.
  assert.deepEqual(hidden, [], 'nothing hidden inline');
  assert.doesNotMatch(appliedCss(), /ad-banner/, 'nothing hidden for a rule that is not applied');
  assert.ok(!toasts.some((t) => /Rule saved/.test(t)), `success toast shown: ${toasts}`);
});

test('PK1: a drop entry without a reason still reports the line as not applied', async () => {
  const rule = '||x.example^$csp=x';
  globalThis.chrome = {
    runtime: {
      sendMessage: () => Promise.resolve({
        ok: true,
        counts: { network: 0, cosmetic: 0, skippedNetwork: 1, skippedRules: [{ id: null, line: rule }] },
      }),
    },
  };
  docState.byLevel = new Map([['.ad-banner', [el()]]]);
  docState.all = [];

  const dialog = makeDialog();
  await savePickerRule(rule, '.ad-banner', 'example.test', dialog);

  assert.match(dialog.footerText(), /couldn.t be applied/);
  assert.ok(!dialog.footer.innerHTML.includes('Rule saved'));
});

test('PK1: the drop is matched on the line as the SW stores it, trimmed', async () => {
  // `appendUserFilterLine` stores `line.trim()` and the compiler reports that
  // trimmed text, so an untrimmed lookup misses the entry and reports success.
  const rule = '||x.example^$redirect=y';
  globalThis.chrome = {
    runtime: {
      sendMessage: () => Promise.resolve({
        ok: true,
        counts: {
          network: 0,
          cosmetic: 0,
          skippedNetwork: 1,
          skippedRules: [{ id: null, line: rule, reason: 'unsupported option: redirect' }],
        },
      }),
    },
  };
  docState.byLevel = new Map([['.ad-banner', [el()]]]);
  docState.all = [];

  const dialog = makeDialog();
  await savePickerRule(` ${rule}\t`, '.ad-banner', 'example.test', dialog);

  assert.match(dialog.footerText(), /unsupported option: redirect/);
});

test('PK1 (didn\'t re-break): a clean apply with no drops still shows success', async () => {
  clearSheets(); // PK5: the applied sheet outlives a test
  globalThis.chrome = {
    runtime: {
      sendMessage: () => Promise.resolve({
        ok: true,
        counts: { network: 1, skippedNetwork: 0, skippedRules: [] },
      }),
    },
  };
  const hidden = [];
  docState.byLevel = new Map([['.ad-banner', [el({ style: { setProperty: (p) => hidden.push(p) } })]]]);
  docState.all = [];

  const dialog = makeDialog();
  const toasts = await saveAndFlushToasts('example.test##.ad-banner', '.ad-banner', dialog);

  assert.match(dialog.footer.innerHTML, /Rule saved/);
  // The probes the drop test reads as silent do fire on a real save (PK5:
  // through the applied stylesheet, never inline).
  assert.deepEqual(hidden, []);
  assert.match(appliedCss(), /ad-banner/);
  assert.ok(toasts.some((t) => /Rule saved/.test(t)), `no success toast: ${toasts}`);
});

// PICKER-2026-09 PK1b — never save a line the pipeline will discard. Two
// independent ways to lose one: the browser cannot parse the selector (joined
// into the site's one CSS declaration, it voids every other hide there —
// REVIEW-2026-09 §3.2's mechanism), or the compiler refuses it, which it does
// without a `droppedLines` entry, so PK1 cannot report the drop.

/**
 * CSSOM `CSS.escape` ("serialize an identifier"). The harness stubs identity,
 * which hides every escape the picker relies on; tests that need the real
 * output install this.
 */
function cssEscape(value) {
  const s = String(value);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) out += '\uFFFD';
    else if ((c >= 0x1 && c <= 0x1f) || c === 0x7f || (i === 0 && c >= 0x30 && c <= 0x39) ||
      (i === 1 && c >= 0x30 && c <= 0x39 && s.charCodeAt(0) === 0x2d)) out += `\\${c.toString(16)} `;
    else if (i === 0 && c === 0x2d && s.length === 1) out += `\\${s[i]}`;
    else if (c >= 0x80 || c === 0x2d || c === 0x5f || /[0-9A-Za-z]/.test(s[i])) out += s[i];
    else out += `\\${s[i]}`;
  }
  return out;
}

/**
 * Run `fn` with the document parsing selectors the way Chrome does for the
 * shapes these tests use. The harness stub never throws, so without this a
 * test cannot tell "refused because the browser can't parse it" from "never
 * checked". Chrome throws a SyntaxError for a functional pseudo-class it does
 * not implement — every procedural operator (`:has-text(`) included — and for
 * a `|`, `^`, `$` or `=` outside an attribute selector (a network filter
 * pasted into the custom field). Escapes and strings are skipped, as the
 * tokenizer does.
 */
async function withBrowserParser(fn) {
  const doc = globalThis.document;
  const { querySelector, querySelectorAll } = doc;
  const parse = (sel) => {
    const bare = sel.replace(/\\[\s\S]/g, '_').replace(/"[^"]*"|'[^']*'/g, '""');
    const unknownFn = [...bare.matchAll(/:([\w-]+)\(/g)]
      .some(([, name]) => !NATIVE_FUNCTIONAL_PSEUDO_CLASSES.has(name.toLowerCase()));
    if (unknownFn || /[|^$=]/.test(bare.replace(/\[[^\]]*\]/g, ''))) {
      throw new SyntaxError(`'${sel}' is not a valid selector`);
    }
  };
  doc.querySelector = function (sel) { parse(sel); return querySelector.call(this, sel); };
  doc.querySelectorAll = function (sel) { parse(sel); return querySelectorAll.call(this, sel); };
  try {
    return await fn();
  } finally {
    doc.querySelector = querySelector;
    doc.querySelectorAll = querySelectorAll;
  }
}

test('PK1b: a custom selector the browser cannot parse is refused, and nothing is sent', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); } },
  };
  docState.byLevel = new Map();
  docState.all = [];

  await withBrowserParser(async () => {
    // A network filter pasted into the custom field, and a pseudo-class no
    // browser implements (§3.2's shape). Joined into the site's one CSS
    // declaration, either one voids every other hide rule there.
    for (const selector of ['||x.example^$redirect=noopjs', 'div:nope(x)']) {
      const dialog = makeDialog();
      await savePickerRule(`example.test##${selector}`, selector, 'example.test', dialog);
      assert.match(dialog.footerText(), /can.t be saved/, selector);
      assert.ok(!dialog.footer.innerHTML.includes('Rule saved'), selector);
    }
  });
  // Prior code sent both.
  assert.deepEqual(sent, []);
});

test('PK1b: a custom selector the compiler would drop is refused, and nothing is sent', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); } },
  };
  docState.byLevel = new Map();
  docState.all = [];

  await withBrowserParser(async () => {
    // Every plain one here parses as CSS (the escaped ones are exactly what a
    // real CSS.escape emits for a page's class), so only the compiler mirror
    // can refuse them; `is_valid_selector` drops each without a trace.
    for (const selector of [
      '.a\\{b', '.a\\}b', '[title="{"]', '.a\\;b', // { } ; outside any operator
      '.ad;div:has-text(x)', // `;` before an operator's argument
      'div:has-text(x);.y', // `;` after it
      'div:has-text(a;b', // `;` in an operator that never closes
      '.a\0b', // NUL
      '\u0085', // empty once trimmed the way Rust trims
    ]) {
      const dialog = makeDialog();
      await savePickerRule(`example.test##${selector}`, selector, 'example.test', dialog);
      // Invisible characters spelled out, so a failure names the case.
      const shown = selector.replace(/[^\x20-\x7e]/g, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
      assert.match(dialog.footerText(), /can.t be saved/, shown);
    }
  });
  // Prior code sent every one: dead lines reported as "Rule saved".
  assert.deepEqual(sent, []);
});

test('PK1b: a generated candidate carrying { } or ; is not offered', () => {
  const identity = globalThis.CSS.escape;
  globalThis.CSS.escape = cssEscape;
  try {
    docState.byLevel = new Map();
    docState.all = [];
    // The premise: a real escaper keeps these valid CSS, so only the compiler
    // mirror stands between the page's class and a dead "Rule saved".
    assert.equal(CSS.escape('ad{x'), 'ad\\{x');

    const target = el({
      classList: ['ad{x', 'ad}y', 'ad;z', 'clean'],
      getAttribute: (name) => (name === 'data-ad' ? 'slot;1' : null),
    });
    const offered = generateSelectors(target).map((c) => c.selector);

    assert.ok(offered.includes('.clean'), `clean class still offered: ${offered}`);
    for (const selector of offered) assert.doesNotMatch(selector, /[{};]/, selector);
  } finally {
    globalThis.CSS.escape = identity;
  }
});

test('PK1b (didn\'t re-break): a generated candidate the browser cannot parse is still not offered', async () => {
  docState.byLevel = new Map();
  docState.all = [];
  // The identity CSS.escape leaves this id raw, standing in for any candidate
  // the browser rejects: `add()` refused it before PK1b and still must.
  const target = el({ id: 'ad:nope(1)', classList: ['clean'] });
  const offered = await withBrowserParser(() => generateSelectors(target).map((c) => c.selector));

  assert.ok(offered.includes('.clean'), `clean class still offered: ${offered}`);
  assert.deepEqual(offered.filter((s) => s.includes('#ad:nope(1)')), []);
});

test('PK1b (didn\'t re-break): valid plain, native :has() and procedural selectors still save', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); } },
  };
  docState.byLevel = new Map([['.ad-banner', [el()]]]);
  docState.all = [];
  const selectors = [
    '.ad-banner',
    'div:has(> img.ad)', // native :has(): plain CSS the browser parses
    'div:has-text(Sponsored)', // procedural: the browser throws on it, the engine plans it
    'div:has-text(a;b)', // a `;` inside an operator's argument is kept by the compiler
    'div:has-text(/a(b);c/)', // ... even past a nested paren, which the depth scan skips
    'div:HAS-TEXT(a;b)', // ... and the operator matches case-insensitively, as in Rust
  ];

  await withBrowserParser(async () => {
    for (const selector of selectors) {
      const dialog = makeDialog();
      await saveAndFlushToasts(`example.test##${selector}`, selector, dialog);
      assert.match(dialog.footer.innerHTML, /Rule saved/, selector);
    }
  });
  assert.deepEqual(sent.map((m) => m.payload.line), selectors.map((s) => `example.test##${s}`));
});

// PICKER-2026-09 PK2a — network-block candidates for the picked element's own
// request, and the picker's site scope as the registrable host. Every line
// must be one SW1's APPEND gate admits, or the user's save is refused; the
// resource URL (host included) is the page's to choose, so nothing from it may
// reach the line but a validated host, a gate-safe path and the fixed tail.

/** SW1's network shape, with the picker's fixed `$type,domain=site` tail. */
const PICKER_NETWORK_LINE =
  /^\|\|(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?:\^|\/[\w!%&'()+,\-.:;=@[\]~/]*\^?)\$(?:image|subdocument|media|object),domain=[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

/** An element stub whose attributes come from `attrs`. */
function tagged(tagName, attrs = {}, overrides = {}) {
  return el({ tagName, getAttribute: (name) => attrs[name] ?? null, ...overrides });
}

/** Run `fn` with the page's `location.hostname` set to `hostname`. */
function onSite(hostname, fn) {
  const saved = globalThis.location.hostname;
  globalThis.location.hostname = hostname;
  try {
    return fn();
  } finally {
    globalThis.location.hostname = saved;
  }
}

const rulesOf = (candidates) => candidates.map((c) => c.rule);

/**
 * Open the picker's dialog on `target` the way a click does, with every
 * control `updatePickerDialog` reads or wires stubbed by selector. Returns the
 * lookup, so a test can read the rule preview and press Create.
 */
function openDialogFor(target) {
  const controls = new Map();
  const control = (sel) => {
    if (!controls.has(sel)) {
      controls.set(sel, {
        value: '',
        checked: sel === '#adblock-scope-site',
        placeholder: '',
        textContent: '',
        innerHTML: '',
        listeners: new Map(),
        addEventListener(type, fn) { this.listeners.set(type, fn); },
      });
    }
    return controls.get(sel);
  };
  const realCreate = globalThis.document.createElement;
  globalThis.document.createElement = (tag) =>
    Object.assign(makeNode(tag), { querySelector: control, querySelectorAll: () => [] });
  try {
    activatePicker();
    Object.assign(target, {
      closest: () => null,
      getBoundingClientRect: () => ({ top: 0, left: 0, width: 10, height: 10 }),
    });
    globalThis.document.elementFromPoint = () => target;
    fireDocEvent('click', makeEvent({ type: 'click', clientX: 1, clientY: 1 }));
  } finally {
    globalThis.document.createElement = realCreate;
  }
  return control;
}

test('PK2a: an ad image offers a domain-scoped path network candidate', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const img = tagged('IMG', { src: 'https://cdn.ads.example/a/banner.png?bust=1' }, { classList: ['banner'] });

  const network = generateNetworkCandidates(img);
  // The query is dropped: a cache-busting parameter must not escape the block.
  assert.deepEqual(rulesOf(network), [
    '||cdn.ads.example/a/banner.png^$image,domain=example.test',
    '||cdn.ads.example^$image,domain=example.test',
  ]);
  const [path, host] = network;
  assert.equal(path.kind, 'network');
  assert.equal(path.scope, 'path');
  assert.equal(host.scope, 'host');
  // Each label states the block's real reach.
  assert.equal(path.label, 'Block request (image)');
  assert.equal(host.label, 'Block host (image)');
  assert.equal(path.domain, 'example.test');
  assert.equal(path.count, 1);
  // The element itself is what the block hides until a reload applies it (R4).
  assert.deepEqual(path.matches, [img]);
  assert.equal('previewSelector' in path, false);
});

test('PK2a: a metacharacter in the path truncates to the longest safe prefix (not host-only)', () => {
  // `$` would open an option list; `*` and `|` are pattern syntax. The cut
  // keeps the prefix before the first one, strictly narrower than the host.
  for (const path of ['/a$script/x.png', '/a*b/x.png', '/a|b/x.png']) {
    const [candidate] = generateNetworkCandidates(tagged('IMG', { src: `https://cdn.ads.example${path}` }));
    assert.equal(candidate?.rule, '||cdn.ads.example/a$image,domain=example.test', path);
    assert.equal(candidate.scope, 'prefix', path);
    assert.equal(candidate.label, 'Block path prefix (image)', path);
    assert.ok(!candidate.rule.includes('script'), path);
  }
  // A prefix of just `/` is the whole host: offered once, as the host.
  assert.deepEqual(generateNetworkCandidates(tagged('IMG', { src: 'https://cdn.ads.example/$x/y.png' }))
    .map((c) => [c.rule, c.scope]), [['||cdn.ads.example^$image,domain=example.test', 'host']]);
});

test('PK2a: a path character the gate refuses truncates even where the URL parser keeps it', () => {
  // Node's URL percent-encodes `^ { } \`` in a path, a browser's parser has
  // not always: whatever survives literally, only the gate's class is emitted.
  const RealURL = globalThis.URL;
  globalThis.URL = class extends RealURL {
    get pathname() { return super.pathname.replace(/%(?:5E|7B|7D|60)/gi, decodeURIComponent); }
  };
  try {
    assert.equal(new URL('https://h.example/a{b').pathname, '/a{b'); // the premise
    for (const ch of ['^', '{', '}', '`']) {
      const [candidate] = generateNetworkCandidates(tagged('IMG', { src: `https://cdn.ads.example/a${ch}b/x.png` }));
      assert.equal(candidate?.rule, '||cdn.ads.example/a$image,domain=example.test', ch);
    }
  } finally {
    globalThis.URL = RealURL;
  }
});

test('PK2a: a hostile host rejects the candidate', () => {
  // WHATWG keeps `$ , =` in a hostname, so this whole string is the HOST.
  const img = tagged('IMG', { src: 'https://x$important,domain=bank.example/p.png' });
  assert.deepEqual(generateNetworkCandidates(img), []);
});

test('PK2a: a wildcard host is rejected', () => {
  assert.deepEqual(generateNetworkCandidates(tagged('IMG', { src: 'https://*/x.png' })), []);
});

test('PK2a: a data: URL yields no network candidate', () => {
  for (const src of ['data:image/png;base64,AAAA', 'blob:https://ads.example/1']) {
    assert.deepEqual(generateNetworkCandidates(tagged('IMG', { src })), [], src);
  }
});

test('PK2a: an iframe offers a subdocument network candidate', () => {
  const frame = tagged('IFRAME', { src: 'https://ads.example/f.html' });
  assert.equal(generateNetworkCandidates(frame)[0]?.rule, '||ads.example/f.html^$subdocument,domain=example.test');
});

test('PK2a: each element kind maps to the request it makes, with that request\'s type', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const baseURI = globalThis.document.baseURI;
  globalThis.document.baseURI = 'https://example.test/articles/';
  try {
    const cases = [
      [tagged('IMG', { src: 'https://ads.example/stale.png' }, { currentSrc: 'https://ads.example/live.png' }),
        '||ads.example/live.png^$image'],
      [tagged('IMG', { srcset: 'https://ads.example/a.png 1x, https://ads.example/b.png 2x' }),
        '||ads.example/a.png^$image'],
      // No descriptor: the list's comma is not part of the URL.
      [tagged('IMG', { srcset: 'https://ads.example/c.png, https://ads.example/d.png 2x' }),
        '||ads.example/c.png^$image'],
      [tagged('image', { href: 'https://ads.example/svg.png' }), '||ads.example/svg.png^$image'],
      [tagged('image', { 'xlink:href': 'https://ads.example/svg2.png' }), '||ads.example/svg2.png^$image'],
      [tagged('VIDEO', {}, { currentSrc: 'https://ads.example/v.mp4' }), '||ads.example/v.mp4^$media'],
      [tagged('VIDEO', { src: 'https://ads.example/v2.mp4' }), '||ads.example/v2.mp4^$media'],
      // A stream's blob: is no request; the poster is, and it is an image.
      [tagged('VIDEO', { poster: 'https://ads.example/poster.jpg' }, { currentSrc: 'blob:https://ads.example/1' }),
        '||ads.example/poster.jpg^$image'],
      [tagged('AUDIO', {}, { currentSrc: 'https://ads.example/a.mp3' }), '||ads.example/a.mp3^$media'],
      [tagged('AUDIO', { src: 'https://ads.example/a2.mp3' }), '||ads.example/a2.mp3^$media'],
      [tagged('SOURCE', { src: 'https://ads.example/s.mp4' }), '||ads.example/s.mp4^$media'],
      [tagged('EMBED', { src: 'https://ads.example/x.swf' }), '||ads.example/x.swf^$object'],
      [tagged('OBJECT', { data: 'https://ads.example/o.swf' }), '||ads.example/o.swf^$object'],
      [tagged('FRAME', { src: 'https://ads.example/fr.html' }), '||ads.example/fr.html^$subdocument'],
      // Relative to the document's base URL, as the browser resolves it.
      [tagged('IFRAME', { src: 'ads/f.html' }), '||example.test/articles/ads/f.html^$subdocument'],
      [el({ style: { backgroundImage: 'url("https://ads.example/bg.png")' } }), '||ads.example/bg.png^$image'],
      [el({ style: { backgroundImage: "none, url('https://ads.example/bg2.png')" } }), '||ads.example/bg2.png^$image'],
      // Serialized with `"` escaped: the escape is undone, not read as a path.
      [el({ style: { backgroundImage: 'url("https://ads.example/b\\"g.png")' } }), '||ads.example/b%22g.png^$image'],
    ];
    for (const [target, expected] of cases) {
      assert.equal(generateNetworkCandidates(target)[0]?.rule, `${expected},domain=example.test`, expected);
    }

    // No inline image: the computed style's, where the browser provides one.
    globalThis.getComputedStyle = () => ({ backgroundImage: 'url(https://ads.example/computed.png)' });
    assert.equal(generateNetworkCandidates(el())[0]?.rule, '||ads.example/computed.png^$image,domain=example.test');
  } finally {
    globalThis.document.baseURI = baseURI;
    delete globalThis.getComputedStyle;
  }
});

test('PK2a: a resource on a non-default port is blocked by host, never by a path that cannot match', () => {
  // `||ads.example/x.png^` never matches `ads.example:8443/x.png`; the gate
  // admits no port, and `^` in `||ads.example^` matches the `:`.
  assert.deepEqual(rulesOf(generateNetworkCandidates(tagged('IMG', { src: 'https://ads.example:8443/x.png' }))),
    ['||ads.example^$image,domain=example.test']);
  // The default port is no port.
  assert.equal(generateNetworkCandidates(tagged('IMG', { src: 'https://ads.example:443/x.png' }))[0]?.rule,
    '||ads.example/x.png^$image,domain=example.test');
});

test('PK2a: a public-suffix resource host yields no network candidate', () => {
  for (const src of ['https://co.uk/banner.png', 'https://github.io/ad.png']) {
    assert.deepEqual(generateNetworkCandidates(tagged('IMG', { src })), [], src);
  }
});

test('PK2a: a picked site that is itself a public suffix gets no network candidate', () => {
  onSite('github.io', () => {
    assert.deepEqual(generateNetworkCandidates(tagged('IMG', { src: 'https://cdn.ads.example/a.png' })), []);
  });
});

test('PK2a: urlToNetworkPattern emits nothing the gate would refuse, whatever it is handed', () => {
  const url = 'https://cdn.ads.example/a.png';
  assert.equal(urlToNetworkPattern(url, { type: 'image', domain: 'example.test' }),
    '||cdn.ads.example/a.png^$image,domain=example.test');
  // `domain=` is exactly one plain, registrable hostname: no list, negation,
  // upper case, trailing dot or suffix.
  for (const domain of ['co.uk', 'a.example|b.example', '~a.example', 'a.example,b.example', 'Example.test', 'a.example.']) {
    assert.equal(urlToNetworkPattern(url, { type: 'image', domain }), null, domain);
  }
  // The type comes from a closed set, never from page text.
  for (const type of ['important', 'image,domain=bank.example', 'IMAGE', undefined]) {
    assert.equal(urlToNetworkPattern(url, { type, domain: 'example.test' }), null, String(type));
  }
  // Only a web request: another scheme's host would still anchor `||host`.
  for (const other of ['ftp://ads.example/x.png', 'ws://ads.example/x', 'chrome-extension://abcdef/x.png']) {
    assert.equal(urlToNetworkPattern(other, { type: 'image', domain: 'example.test' }), null, other);
  }
  // PK2c: a scope whose last label is a number must be a whole IPv4 address,
  // as SW1 requires: `domain=1` would reach every x.x.x.1 host.
  for (const domain of ['1', 'a.1', '0x1f', '999.1.1.1']) {
    assert.equal(urlToNetworkPattern(url, { type: 'image', domain }), null, domain);
  }
  assert.equal(urlToNetworkPattern(url, { type: 'image', domain: '192.168.1.1' }),
    '||cdn.ads.example/a.png^$image,domain=192.168.1.1');
});

test('PK2a: with no plain site to scope to, no network candidate is offered', () => {
  // An unscoped block of a shared CDN path would reach every site.
  for (const site of ['', '[::1]']) {
    onSite(site, () => {
      assert.deepEqual(generateNetworkCandidates(tagged('IMG', { src: 'https://cdn.ads.example/a.png' })), [], site);
    });
  }
});

test('PK2a: on www.ck the cosmetic scope is www.ck, never the suffix ck', () => {
  resetPickerEnv();
  // No resource of its own, so a hide is the dialog's first candidate (PK2b).
  const target = tagged('DIV', {}, { classList: ['ad-slot'] });
  docState.byLevel = new Map([['.ad-slot', [target]]]);
  try {
    onSite('www.ck', () => {
      // `ck` is a suffix (`*.ck`) and `www.ck` the list's exception back out
      // of it: a `ck##` hide would reach every .ck site.
      for (const c of generateSelectors(target)) assert.equal(c.domain, 'www.ck', c.selector);

      const control = openDialogFor(target);
      assert.equal(control('#adblock-rule-preview').textContent, 'www.ck##.ad-slot');
      const sent = [];
      globalThis.chrome = { runtime: { sendMessage: (msg) => { sent.push(msg); return new Promise(() => {}); } } };
      control('#adblock-picker-custom').value = '.ad-slot';
      control('#adblock-picker-create').listeners.get('click')();
      assert.deepEqual(sent.map((m) => m.payload.line), ['www.ck##.ad-slot']);
    });
  } finally {
    resetPickerEnv();
  }
});

test('PK2a: on www.ck a network candidate is scoped domain=www.ck', () => {
  onSite('www.ck', () => {
    const network = generateNetworkCandidates(tagged('IMG', { src: 'https://cdn.ads.example/a.png' }));
    assert.deepEqual(rulesOf(network), [
      '||cdn.ads.example/a.png^$image,domain=www.ck',
      '||cdn.ads.example^$image,domain=www.ck',
    ]);
  });
});

test('PK2a (didn\'t re-break): on www.example.com the scope is still example.com', () => {
  resetPickerEnv();
  const target = tagged('IMG', { src: 'https://cdn.ads.example/a.png' }, { classList: ['ad-slot'] });
  const box = tagged('DIV', {}, { classList: ['ad-slot'] }); // a hide first in the dialog (PK2b)
  docState.byLevel = new Map([['.ad-slot', [target]]]);
  try {
    onSite('www.example.com', () => {
      for (const c of generateSelectors(target)) assert.equal(c.domain, 'example.com', c.selector);
      assert.equal(openDialogFor(box)('#adblock-rule-preview').textContent, 'example.com##.ad-slot');
      assert.equal(generateNetworkCandidates(target)[0]?.rule, '||cdn.ads.example/a.png^$image,domain=example.com');
    });
  } finally {
    resetPickerEnv();
  }
});

test('PK2a (Rec2): a real CSS.escape over hostile page text emits only gate-shaped lines', () => {
  const identity = globalThis.CSS.escape;
  globalThis.CSS.escape = cssEscape;
  try {
    docState.byLevel = new Map();
    docState.all = [];
    const target = tagged('IMG', {
      src: 'https://cdn.ads.example/a$important,domain=bank.example/x.png',
      'data-ad': 'a"]',
      'aria-label': 'x#@#y',
    }, {
      id: 'ad##x',
      // Single-class candidates come from the first four classes only.
      classList: ['x#@#y', '$image,domain=bank', 'ad{x', 'clean'],
      textContent: '$image,domain=bank',
    });
    const cosmetic = generateSelectors(target);
    const network = generateNetworkCandidates(target);

    assert.ok(cosmetic.some((c) => c.selector === '.clean'), 'cosmetic candidates still offered');
    for (const { selector } of cosmetic) {
      const line = `example.test##${selector}`;
      // `##` stays the line's only marker: `#@#`, `#?#`, `#$#`, `#%#` or
      // `#+js(` anywhere re-routes the line in the compiler.
      assert.equal(line.split('##').length, 2, line);
      assert.doesNotMatch(line, /#[@?$%+]/, line);
      assert.doesNotMatch(selector, /[{};]/, line);
    }
    // The page's `$important,domain=bank.example` never becomes options.
    assert.deepEqual(rulesOf(network), [
      '||cdn.ads.example/a$image,domain=example.test',
      '||cdn.ads.example^$image,domain=example.test',
    ]);
    for (const { rule } of network) assert.match(rule, PICKER_NETWORK_LINE, rule);
  } finally {
    globalThis.CSS.escape = identity;
  }
});

// Invisible characters spelled out, so a failure names the case.
const printable = (s) => s.replace(/[^\x20-\x7e]/g, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
const NEL = String.fromCharCode(0x85); // Rust's trim strips it; JS `trim()` keeps it

test('PK2a (didn\'t re-break): the compiler mirror still refuses NUL and blank selectors on its own', () => {
  // Pinned directly, not only through a save: a stricter check put in front
  // of it would hide these rules from every save-level test.
  for (const selector of [`.a${String.fromCharCode(0)}b`, NEL, ' ']) {
    assert.equal(compilerKeepsSelector(selector), false, printable(selector));
  }
  for (const selector of ['.a', `${NEL}.a${NEL}`, 'div:has-text(a;b)']) {
    assert.equal(compilerKeepsSelector(selector), true, printable(selector));
  }
});

test('PK2a (didn\'t re-break): a plain div offers cosmetic candidates and no network candidate', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const div = el({ tagName: 'DIV', classList: ['ad-slot'] });
  const cosmetic = generateSelectors(div);
  assert.ok(cosmetic.some((c) => c.selector === '.ad-slot'), 'the class candidate is still offered');
  assert.ok(cosmetic.every((c) => c.kind === 'cosmetic'));
  assert.deepEqual(generateNetworkCandidates(div), []);
});

// PICKER-2026-09 PK4 — stronger CSS candidates. A class a build hashed is
// de-ranked, never dropped; an ancestor path pins a structurally anonymous
// element with `:nth-of-type`, and that path ranks below every candidate that
// matches without one.

/**
 * Does `node` match `sel`, for the shapes `simpleSelector` emits (`#id`,
 * `tag`, `tag.a.b`)? Enough of `Element.matches` for the sibling test.
 */
function matchesSimple(node, sel) {
  const m = /^([a-z][a-z0-9-]*)?(?:#([\w-]+))?((?:\.[\w-]+)*)$/i.exec(sel);
  if (!m) return false;
  const [, tag, id, classes] = m;
  if (tag && tag.toLowerCase() !== node.tagName.toLowerCase()) return false;
  if (id && id !== node.id) return false;
  return classes.split('.').filter(Boolean).every((c) => node.classList.includes(c));
}

/** An element stub wired into a tree: `children`, `parentElement`, `matches`. */
function tree(tagName, props = {}, kids = []) {
  const node = el({ tagName, children: kids, ...props });
  node.matches = (sel) => matchesSimple(node, sel);
  for (const kid of kids) kid.parentElement = node;
  return node;
}

test('PK4: the ancestor path disambiguates colliding siblings with :nth-of-type', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const link = tree('A');
  // The link's item is the third child but the second `li`: position is
  // counted among same-tag siblings, as `:nth-of-type` counts it.
  tree('UL', { classList: ['list'] }, [tree('SPAN'), tree('LI'), tree('LI', {}, [link]), tree('LI')]);

  const offered = generateSelectors(link).map((c) => c.selector);
  // Only the step that collides is pinned: `a` and `ul.list` are unique.
  assert.ok(offered.includes('ul.list > li:nth-of-type(2) > a'), offered.join(' | '));
});

test('PK4: a step is pinned only when its own selector matches a sibling', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const link = tree('A');
  // A sibling of the same tag but other classes does not match `li.ad`.
  tree('UL', {}, [tree('LI', { classList: ['news'] }), tree('LI', { classList: ['ad'] }, [link])]);

  const offered = generateSelectors(link).map((c) => c.selector);
  assert.ok(offered.includes('ul > li.ad > a'), offered.join(' | '));
  assert.ok(offered.every((s) => !s.includes(':nth-of-type(')), offered.join(' | '));
});

test('PK4: a colliding id step is pinned with its tag written out', () => {
  docState.byLevel = new Map();
  docState.all = [];
  // A duplicate id: the position must be read among `div`s, not every type.
  const target = tree('DIV', { id: 'dup' });
  tree('SECTION', { classList: ['box'] }, [tree('P'), tree('DIV', { id: 'dup' }), target]);

  const offered = generateSelectors(target).map((c) => c.selector);
  assert.ok(offered.includes('section.box > div#dup:nth-of-type(2)'), offered.join(' | '));
});

test('PK4: looksHashed matches every hashed class and no plain class', () => {
  // The plan's eight, every one: the first draft's regex failed its own example.
  for (const name of ['css-1x2y3z', 'jsx-2947163892', 'grid-12ab34']) {
    assert.equal(looksHashed(name), true, name);
  }
  for (const name of ['col-md-6', 'ad-slot-300x250', 'sr-only', 'h1', 'MuiBox-root']) {
    assert.equal(looksHashed(name), false, name);
  }
  // None of those five turns on the two-digit rule, so its edges are pinned
  // here: six characters with two digits is hashed; five characters, one
  // digit or none is not.
  assert.equal(looksHashed('css-1a2bcd'), true);
  for (const name of ['css-1x2y3', 'nav-sidebar1', 'ad-banner']) {
    assert.equal(looksHashed(name), false, name);
  }
  // And its shape: a letters-only prefix, one hyphen, nothing after the run
  // (emotion's labelled `css-1x2y3z-Button` is not a bare hash).
  for (const name of ['h2-a1b2c3', 'css-1x2y3z-Button']) {
    assert.equal(looksHashed(name), false, name);
  }
});

test('PK4: a hashed-looking class is ranked below a stable class of equal count', () => {
  const target = el({ classList: ['css-1x2y3z', 'ad-banner'] });
  docState.byLevel = new Map([['.css-1x2y3z', [target]], ['.ad-banner', [target]]]);
  docState.all = [];

  const offered = generateSelectors(target).map((c) => c.selector);
  // Prior code kept insertion order on a tie: the hashed class came first.
  assert.ok(offered.indexOf('.ad-banner') < offered.indexOf('.css-1x2y3z'), offered.join(' | '));
  assert.ok(selectorScore({ selector: '.ad-banner', count: 1 }) > selectorScore({ selector: '.css-1x2y3z', count: 1 }));
});

test('PK4: only a candidate held by hashed classes alone is de-ranked', () => {
  const score = (selector) => selectorScore({ selector, count: 1 });
  // Something steadier is present: a stable class, an id, or an escape that
  // shows the name is not a bare hash.
  assert.equal(score('.ad-banner.css-1x2y3z'), score('.ad-banner.stable'));
  assert.equal(score('#main > div.css-1x2y3z'), score('#main > div.stable'));
  assert.equal(score('.css-1x2y3z\\:hover'), score('.stable\\:hover'));
  // Hashed classes alone, with or without a tag.
  assert.ok(score('div.css-1x2y3z') < score('div.stable'));
  assert.ok(score('.css-1x2y3z.jsx-2947163892') < score('.stable.other'));
  // No class at all is not "only hashed classes".
  assert.ok(score('li > a') > score('li > a.css-1x2y3z'));
});

test('PK4 (didn\'t re-break): a hashed class is de-ranked, never dropped', () => {
  // It may be all an element has.
  const target = el({ classList: ['css-1x2y3z'] });
  docState.byLevel = new Map([['.css-1x2y3z', [target]]]);
  docState.all = [];
  const offered = generateSelectors(target).map((c) => c.selector);
  assert.ok(offered.includes('.css-1x2y3z') && offered.includes('div.css-1x2y3z'), offered.join(' | '));
});

test('PK4: a positional path ranks below every candidate that matches without one', () => {
  const link = tree('A', { id: 'ad' });
  tree('UL', { classList: ['list'] }, [tree('LI'), tree('LI', {}, [link])]);
  const path = 'ul.list > li:nth-of-type(2) > #ad';
  docState.byLevel = new Map([
    ['#ad', [link]],
    ['[id*="ad"]', [link]],
    ['li > #ad', Array.from({ length: 60 }, () => link)], // broad, but no positional step
    [path, [link]],
  ]);
  docState.all = [];

  const candidates = generateSelectors(link);
  assert.equal(candidates[0].selector, '#ad', 'a clean id still ranks first');
  const at = candidates.findIndex((c) => c.selector === path);
  assert.ok(at > -1, candidates.map((c) => c.selector).join(' | '));
  // Above it: every candidate that matches something without a positional
  // step, even the one matching 60 elements. Below it: only what matches nothing.
  for (const c of candidates.slice(0, at)) assert.ok(c.count > 0, c.selector);
  for (const c of candidates.slice(at + 1)) assert.equal(c.count, 0, c.selector);
  assert.ok(candidates.slice(at + 1).length > 0, 'a candidate matching nothing still ranks lowest');
});

test('PK4 (didn\'t re-break): a clean id still scores highest, and the count bands still decide', () => {
  const target = el({ id: 'ad', classList: ['ad-banner'] });
  docState.byLevel = new Map([['#ad', [target]], ['.ad-banner', [target]]]);
  docState.all = [];
  assert.equal(generateSelectors(target)[0].selector, '#ad');
  assert.ok(selectorScore({ selector: '#ad', count: 1 }) > selectorScore({ selector: '.ad-banner', count: 1 }));

  const band = (count) => selectorScore({ selector: '.ad-banner', count });
  assert.ok(band(2) > band(5) && band(5) > band(20) && band(20) > band(60) && band(60) > band(0));
  // The hashed penalty is less than a band: a precise hashed class still
  // beats a broader stable one.
  assert.ok(selectorScore({ selector: '.css-1x2y3z', count: 2 }) > selectorScore({ selector: '.ad-banner', count: 5 }));
});

// Candidates take only an element's first few classes (four singles, three
// with the tag, three combined; two for a shadow host or a path step). Taken
// in page order, a stable class behind hashed ones was never offered — on
// exactly the sites PK4 is for.

test('PK4: a stable class behind four hashed ones is still offered', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const target = el({ classList: ['css-a1b2c3', 'css-d4e5f6', 'css-g7h8i9', 'css-j0k1l2', 'ad-banner'] });
  const offered = generateSelectors(target).map((c) => c.selector);
  // One per slice: single class, tag + class, all classes combined.
  for (const selector of ['.ad-banner', 'div.ad-banner', '.ad-banner.css-a1b2c3.css-d4e5f6']) {
    assert.ok(offered.includes(selector), `${selector} not in ${offered.join(' | ')}`);
  }
  assert.ok(offered.includes('.css-a1b2c3'), 'the hashed classes are still offered');
});

test('PK4: a shadow host with hashed classes first still offers its stable class', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const host = el({ tagName: 'ASIDE', classList: ['css-a1b2c3', 'css-d4e5f6', 'promo'] });
  const inner = el({ tagName: 'SPAN', getRootNode: () => new FakeShadowRoot(host) });
  const offered = generateSelectors(inner).map((c) => c.selector);
  assert.ok(offered.includes('.promo'), offered.join(' | '));
});

test('PK4: a path step prefers a stable class to hashed ones', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const link = tree('A');
  tree('UL', {}, [tree('LI', { classList: ['css-a1b2c3', 'css-d4e5f6', 'item'] }, [link])]);
  const offered = generateSelectors(link).map((c) => c.selector);
  assert.ok(offered.includes('li.item.css-a1b2c3 > a'), offered.join(' | '));
});

test('PK4 (didn\'t re-break): classes that all look stable keep their page order', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const offered = generateSelectors(el({ classList: ['b', 'a', 'c'] })).map((c) => c.selector);
  assert.deepEqual(offered.filter((s) => /^\.[abc]$/.test(s)), ['.b', '.a', '.c']);
  assert.ok(offered.includes('.b.a.c'), offered.join(' | '));
});

test('PK4: moving stable classes ahead keeps each group in page order', () => {
  docState.byLevel = new Map();
  docState.all = [];
  // Neither group is in alphabetical order, so a sort that reorders within a
  // group, not just between them, shows here.
  const offered = generateSelectors(el({ classList: ['css-g7h8i9', 'q', 'css-a1b2c3', 'p'] })).map((c) => c.selector);
  assert.ok(offered.includes('.q.p.css-g7h8i9'), offered.join(' | '));
});

// PICKER-2026-09 PK2c — the picker offers only lines SW1's gate admits, and
// what it previews is what the gate stores. The gate reads the line both trims
// agree on and stores it trimmed; `CSS.escape` leaves U+0080 and up raw, so a
// page's names can put a character a trim strips at the line's end. (Every
// emitted line is also fed through the real gate by
// tests/picker-gate-crosscheck.test.mjs.)

const NBSP = String.fromCharCode(0xa0); // both trims strip it
const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000); // both trims strip it
const LS = String.fromCharCode(0x2028); // a line separator: both trims strip it
const PS = String.fromCharCode(0x2029); // a paragraph separator
const C1 = String.fromCharCode(0x81); // a C1 control that is no whitespace
const LONE = String.fromCharCode(0xd800); // a lone surrogate
const BOM = String.fromCharCode(0xfeff); // JS `trim()` strips it, Rust's keeps it

/** An escaped CSS identifier read back the way the tokenizer reads it. */
const unescapeIdent = (text) => text.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([^\n\r\f]))/g,
  (_, hex, ch) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : ch));

/** The selector the gate stores for `site##selector`: the line, trimmed. */
const storedSelector = (selector) => `example.test##${selector}`.trim().slice('example.test##'.length);

test('PK2c: a name ending in a character a trim strips is stored as that exact name', () => {
  const identity = globalThis.CSS.escape;
  globalThis.CSS.escape = cssEscape;
  try {
    docState.byLevel = new Map();
    docState.all = [];
    // Prior code offered `.ad` + U+00A0, and the gate stored `.ad`: a broader
    // rule than the one previewed.
    for (const tail of [NBSP, IDEOGRAPHIC_SPACE, LS]) {
      const cls = `ad${tail}`;
      const single = generateSelectors(el({ classList: [cls] })).map((c) => c.selector).find((s) => s.startsWith('.'));
      assert.ok(single, printable(cls));
      assert.equal(unescapeIdent(storedSelector(single).slice(1)), cls, printable(single));
    }
    // An id may end in a plain space, which CSS.escape writes as `\ `.
    const byId = generateSelectors(el({ id: 'ad ' })).map((c) => c.selector).find((s) => s.startsWith('#'));
    assert.equal(unescapeIdent(storedSelector(byId).slice(1)), 'ad ', printable(byId));
    // And the last step of an ancestor path.
    const link = tree('A', { classList: [`ad${NBSP}`] });
    tree('UL', { classList: ['list'] }, [tree('LI', {}, [link])]);
    const path = generateSelectors(link).map((c) => c.selector).find((s) => s.startsWith('ul.list > li > a.'));
    assert.ok(path, 'the ancestor path is offered');
    assert.equal(unescapeIdent(storedSelector(path).split('a.').pop()), `ad${NBSP}`, printable(path));

    // Every candidate, from every builder (single class, tag + class, all
    // classes, id, tag + id, path steps, a shadow host's id and class), loses
    // nothing to the trim but a hex escape's closing space.
    const host = el({ tagName: 'ASIDE', id: `w${IDEOGRAPHIC_SPACE}`, classList: [`p${NBSP}`] });
    const item = tree('LI', { id: `ad${NBSP}` }); // "Parent > Element" ends in its id
    tree('UL', {}, [item]);
    for (const target of [
      el({ id: `ad${NBSP}`, classList: [`a${LS}`, `b${NBSP}`, `c${IDEOGRAPHIC_SPACE}`] }),
      el({ tagName: 'SPAN', getRootNode: () => new FakeShadowRoot(host) }),
      link,
      item,
    ]) {
      for (const { selector } of generateSelectors(target)) {
        const line = `example.test##${selector}`;
        const stored = line.trim();
        assert.ok(stored === line || (line === `${stored} ` && /\\[0-9a-f]{1,6}$/i.test(stored)), printable(line));
      }
    }
  } finally {
    globalThis.CSS.escape = identity;
  }
});

test('PK2c: where the two trims part, a name\'s last character is escaped rather than refused', () => {
  const identity = globalThis.CSS.escape;
  globalThis.CSS.escape = cssEscape;
  try {
    docState.byLevel = new Map();
    docState.all = [];
    // A raw U+0085 or U+FEFF at the end is a line the gate refuses: JS and
    // Rust would store different lines. Hex-escaped, it is plain text. The
    // whole trailing run is escaped: an unescaped U+0085 left inside it would
    // still be a control the gate refuses anywhere.
    for (const tail of [NEL, BOM, `${NEL}${NBSP}`]) {
      const cls = `ad${tail}`;
      const single = generateSelectors(el({ classList: [cls] })).map((c) => c.selector).find((s) => s.startsWith('.'));
      assert.ok(single, `${printable(cls)} is offered`);
      assert.ok(!single.includes(tail), printable(single));
      assert.equal(unescapeIdent(storedSelector(single).slice(1)), cls, printable(single));
    }
  } finally {
    globalThis.CSS.escape = identity;
  }
});

test('PK2c: a candidate carrying a control, separator or lone surrogate is not offered', () => {
  const identity = globalThis.CSS.escape;
  globalThis.CSS.escape = cssEscape;
  try {
    docState.byLevel = new Map();
    docState.all = [];
    // Not at the end, so not a trim's to strip: the gate refuses the line.
    const offered = generateSelectors(el({ classList: [`ad${NEL}x`, `ad${LS}y`, `ad${LONE}z`, 'clean'] }))
      .map((c) => c.selector);
    assert.ok(offered.includes('.clean'), offered.map(printable).join(' | '));
    for (const selector of offered) {
      assert.doesNotMatch(selector, /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u, printable(selector));
    }
  } finally {
    globalThis.CSS.escape = identity;
  }
});

test('PK2c: a custom selector the gate would refuse is refused, and nothing is sent', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); } },
  };
  docState.byLevel = new Map();
  docState.all = [];

  await withBrowserParser(async () => {
    // Each parses and survives the compiler mirror; only the gate refuses it.
    for (const selector of [
      `.a${NEL}b`, `.a${C1}b`, `.a${LS}b`, `.a${PS}b`, `.a${LONE}b`, // anywhere in the line
      `.ad${NEL}`, `.ad${BOM}`, // at the end, where the two trims part
      '.a\\', '.a\\\\\\', // an odd run of backslashes: the last escapes what the trim removed
      'div:has-text(a#@b)', // an extended-syntax marker, which would re-route the line
      '+js(set-constant, a, b)', // ... and one made with the `##` in front: `##+js(`
    ]) {
      const dialog = makeDialog();
      await savePickerRule(`example.test##${selector}`, selector, 'example.test', dialog);
      assert.match(dialog.footerText(), /can.t be saved/, printable(selector));
    }
  });
  assert.deepEqual(sent, []);
});

test('PK2c (didn\'t re-break): a hex escape\'s closing space is admitted, as the gate admits it', async () => {
  const identity = globalThis.CSS.escape;
  globalThis.CSS.escape = cssEscape;
  try {
    docState.byLevel = new Map();
    docState.all = [];
    // `<li id="7">`: SW1's first draft refused `li#\37 `, which HEAD stored as `li#7`.
    const offered = generateSelectors(el({ tagName: 'LI', id: '7' })).map((c) => c.selector);
    assert.ok(offered.includes('li#\\37 '), offered.map(printable).join(' | '));

    const sent = [];
    globalThis.chrome = {
      runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ error: 'stop' }); } },
    };
    for (const selector of ['li#\\37 ', '.a\\\\']) { // an even run of backslashes is two escaped ones
      await savePickerRule(`example.test##${selector}`, selector, 'example.test', makeDialog());
    }
    assert.deepEqual(sent.map((m) => m.payload.line), ['example.test##li#\\37 ', 'example.test##.a\\\\']);
  } finally {
    globalThis.CSS.escape = identity;
  }
});

// §4.24 — ACTIVATE_PICKER is broadcast to every frame; a page with 15 iframes
// got 16 pickers, and ESC (which does not cross frame boundaries) could only
// dismiss the focused one.

test('the picker refuses to mount in a subframe (§4.24)', () => {
  resetPickerEnv();
  globalThis.window.top = { differentFrame: true };

  activatePicker();
  // Prior code mounted a full-viewport overlay in every ad frame and embed.
  assert.equal(mountedById.size, 0, 'nothing mounted in the subframe');
  assert.equal(docListeners.size, 0, 'no capture handlers installed');

  resetPickerEnv();
});

test('an explicitly targeted subframe activation is still honoured (§4.24)', () => {
  resetPickerEnv();
  globalThis.window.top = { differentFrame: true };

  activatePicker({ allowInFrame: true });
  assert.ok(mountedById.size > 0, 'overlay mounted when explicitly targeted');

  resetPickerEnv();
});

test('DEACTIVATE_PICKER tears the picker down completely (§4.24)', () => {
  resetPickerEnv();
  activatePicker();
  assert.ok(mountedById.size > 0);
  assert.ok(docListeners.get('keydown')?.size > 0);

  deactivatePicker();
  assert.equal(mountedById.size, 0, 'overlay, highlight, dialog and styles removed');
  for (const [type, fns] of docListeners) {
    assert.equal(fns.size, 0, `no ${type} listener left behind`);
  }

  resetPickerEnv();
});

// §5.17 — only Escape was intercepted and only `click` was suppressed, so
// typing a selector on YouTube fired the page's k/j/space/f shortcuts and
// every press after the first click reached the page's own handlers.

test('page-bound key events are swallowed while the picker is active (§5.17)', () => {
  resetPickerEnv();
  activatePicker();

  for (const type of ['keydown', 'keypress', 'keyup']) {
    const event = fireDocEvent(type, makeEvent({ type, key: 'k' }));
    assert.equal(event.defaultPrevented, true, `${type} prevented`);
    assert.equal(event.propagationStopped, true, `${type} stopped`);
  }

  resetPickerEnv();
});

test('keys aimed at the picker dialog are left alone so typing works (§5.17)', () => {
  resetPickerEnv();
  activatePicker();

  const inDialog = makeEvent({ type: 'keydown', key: 'a', target: { closest: () => ({}) } });
  fireDocEvent('keydown', inDialog);
  assert.equal(inDialog.defaultPrevented, false);
  assert.equal(inDialog.propagationStopped, false);

  resetPickerEnv();
});

test('Escape still cancels the picker (§5.17 didn\'t re-break)', () => {
  resetPickerEnv();
  activatePicker();
  assert.ok(mountedById.size > 0);

  fireDocEvent('keydown', makeEvent({ type: 'keydown', key: 'Escape' }));
  assert.equal(mountedById.has('__adblock_picker_overlay__'), false);

  resetPickerEnv();
});

test('mousedown and pointerdown are suppressed, not just click (§5.17)', () => {
  resetPickerEnv();
  activatePicker();

  for (const type of ['mousedown', 'pointerdown']) {
    const event = fireDocEvent(type, makeEvent({ type }));
    assert.equal(event.defaultPrevented, true, `${type} prevented`);
    assert.equal(event.propagationStopped, true, `${type} stopped`);
  }

  resetPickerEnv();
});

test('the overlay stays mounted once the dialog opens (§5.17)', () => {
  resetPickerEnv();
  const target = el({ tagName: 'DIV' });
  target.closest = () => null;
  target.getRootNode = () => globalThis.document;
  target.getBoundingClientRect = () => ({ top: 0, left: 0, width: 10, height: 10 });
  globalThis.document.elementFromPoint = () => target;
  activatePicker();

  fireDocEvent('click', makeEvent({ type: 'click', clientX: 5, clientY: 5 }));

  const overlay = mountedById.get('__adblock_picker_overlay__');
  // Prior code removed the overlay here, after which every press landed on
  // the page's own handlers.
  assert.ok(overlay, 'overlay still mounted');
  assert.equal(overlay.style.pointerEvents, 'none', 'but no longer eating dialog clicks');

  resetPickerEnv();
});

// PICKER-2026-09 PK2b — the candidate's kind travels through the dialog,
// preview and save: a network candidate is offered, previewed and sent as
// its `||…` line, never rebuilt as a `##` rule.

test('PK2b: saving a network candidate sends the network line verbatim', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ error: 'stop' }); } },
  };
  // A network line is no CSS the browser parses: the cosmetic guards would
  // refuse it.
  docState.byLevel = new Map();
  docState.all = [];
  const rule = '||cdn.ads.example/a/banner.png^$image,domain=example.test';
  await withBrowserParser(() => savePickerRule(rule, null, 'example.test', makeDialog(), 'network', [el()]));
  assert.deepEqual(sent.map((m) => m.payload.line), [rule]);
});

test('PK2b (didn\'t re-break): a cosmetic save still goes through both guards', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ error: 'stop' }); } },
  };
  docState.byLevel = new Map();
  docState.all = [];
  await withBrowserParser(async () => {
    const dialog = makeDialog();
    await savePickerRule('example.test##||x^', '||x^', 'example.test', dialog, 'cosmetic');
    assert.match(dialog.footerText(), /can.t be saved/);
  });
  assert.deepEqual(sent, []);
});

test('PK2b: the dialog offers the network candidate first and sends its line', () => {
  resetPickerEnv();
  const img = tagged('IMG', { src: 'https://cdn.ads.example/a/banner.png' }, { classList: ['banner'] });
  docState.byLevel = new Map([['.banner', [img]]]);
  const sent = [];
  globalThis.chrome = { runtime: { sendMessage: (msg) => { sent.push(msg); return new Promise(() => {}); } } };
  try {
    const control = openDialogFor(img);
    // The best candidate is the network one; its line is the preview.
    assert.equal(control('#adblock-rule-preview').textContent, '||cdn.ads.example/a/banner.png^$image,domain=example.test');
    assert.match(control('#adblock-picker-preview').innerHTML, /applies now and on every reload/);

    control('input[type="radio"]:checked').value = '0';
    control('#adblock-picker-create').listeners.get('click')();
    // Unchecking "Apply only to <site>" drops the scope, as for a hide.
    control('#adblock-scope-site').checked = false;
    control('#adblock-picker-create').listeners.get('click')();
    // A cosmetic radio still builds a hide.
    control('input[type="radio"]:checked').value = '2';
    control('#adblock-scope-site').checked = true;
    control('#adblock-picker-create').listeners.get('click')();
    assert.deepEqual(sent.map((m) => m.payload.line), [
      '||cdn.ads.example/a/banner.png^$image,domain=example.test',
      '||cdn.ads.example/a/banner.png^$image',
      'example.test##.banner',
    ]);
  } finally {
    resetPickerEnv();
  }
});

test('PK2b: candidateLine builds the line the dialog sends, for either kind', () => {
  const [network] = generateNetworkCandidates(tagged('IMG', { src: 'https://cdn.ads.example/x.png' }));
  assert.equal(candidateLine(network, 'example.test'), network.rule);
  assert.equal(candidateLine(network, null), '||cdn.ads.example/x.png^$image');
  assert.equal(candidateLine({ kind: 'cosmetic', selector: '.ad' }, 'example.test'), 'example.test##.ad');
  assert.equal(candidateLine({ kind: 'cosmetic', selector: '.ad' }, null), '##.ad');
});

test('R4: a saved network block hides the picked element itself, by a mark, until a reload', async () => {
  clearSheets(); // PK5: the applied sheet outlives a test
  globalThis.chrome = { runtime: { sendMessage: () => Promise.resolve({ ok: true, counts: { skippedRules: [] } }) } };
  const hidden = [];
  const img = markable({ tagName: 'IMG', classList: ['banner'], style: { setProperty: (p) => hidden.push(p) } });
  const other = markable({ tagName: 'IMG', classList: ['banner'] });
  docState.byLevel = new Map([['.banner', [img, other]]]);
  docState.all = [];
  const dialog = makeDialog();
  await saveAndFlushToasts('||cdn.ads.example/b.png^$image,domain=example.test', null, dialog, 'network', [img]);
  assert.match(dialog.footer.innerHTML, /Rule saved/);
  assert.deepEqual(hidden, []);
  // The picker has gone (the toast flush tore it down); the element's mark and
  // the sheet hiding it stay, and nothing else is hidden. Prior code hid
  // every `.banner`: the block only stops this element's request.
  assert.deepEqual([...img.attrs.keys()].map(markKind), ['applied']);
  assert.deepEqual([...other.attrs.keys()], []);
  assert.doesNotMatch(appliedCss(), /banner/);
  assert.match(appliedCss(), new RegExp(`:is\\(\\[${[...img.attrs.keys()][0]}\\]\\)`));
});

test('PK2b: a bare element with no hide to preview still saves its network block', async () => {
  // No id, class or attribute: no cosmetic candidate, so no preview selector.
  // The cosmetic guards would throw on it and the save would never be sent.
  const sent = [];
  globalThis.chrome = { runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ error: 'stop' }); } } };
  docState.byLevel = new Map();
  docState.all = [];
  const img = tagged('IMG', { src: 'https://cdn.ads.example/bare.png' });
  const [candidate] = generateNetworkCandidates(img);
  assert.deepEqual(candidate.matches, [img]);
  await savePickerRule(candidate.rule, null, 'example.test', makeDialog(), 'network', candidate.matches);

  resetPickerEnv();
  // Through the dialog: Create does not await the save, so a reply that never
  // settles leaves nothing running after the test.
  globalThis.chrome = { runtime: { sendMessage: (msg) => { sent.push(msg); return new Promise(() => {}); } } };
  try {
    const control = openDialogFor(img);
    control('input[type="radio"]:checked').value = '0';
    control('#adblock-picker-create').listeners.get('click')();
    assert.deepEqual(sent.map((m) => m.payload.line), [candidate.rule, candidate.rule]);
  } finally {
    resetPickerEnv();
  }
});

// A page for the `:has-text()` count (review R7), which reads the document's
// text nodes rather than each element's `textContent`. `page(tag, props,
// kids)` builds an element whose kids are elements or strings (text nodes);
// its `textContent` is derived from them as the DOM derives it, and every read
// of it, or of a node's `parentElement`, is counted in `pageReads`.
const pageReads = { textContent: 0, parentElement: 0 };
function page(tagName, props = {}, kids = []) {
  const nodes = kids.map((k) => (typeof k === 'string' ? { nodeType: 3, data: k } : k));
  const node = el({ tagName, ...props, nodeType: 1, childNodes: nodes, children: nodes.filter((n) => n.nodeType === 1) });
  node.matches = (sel) => matchesSimple(node, sel);
  Object.defineProperty(node, 'textContent', {
    get() {
      pageReads.textContent++;
      return nodes.map((n) => (n.nodeType === 1 ? n.textContent : n.data)).join('');
    },
  });
  for (const kid of nodes) {
    let parent = node;
    Object.defineProperty(kid, 'parentElement', {
      get() { pageReads.parentElement++; return parent; },
      set(value) { parent = value; },
      configurable: true,
    });
  }
  return node;
}
/** Run `fn` with `roots` as the document's content (under documentElement). */
function onPage(roots, fn) {
  const docEl = globalThis.document.documentElement;
  docEl.nodeType = 1;
  docEl.childNodes = roots;
  for (const root of roots) root.parentElement = null;
  pageReads.textContent = 0;
  pageReads.parentElement = 0;
  try {
    return fn();
  } finally {
    delete docEl.childNodes;
  }
}
/** Every element under `root`, in document order. */
const elementsIn = (root) => [root, ...root.children.flatMap(elementsIn)];
/** The engine's `:has-text()` test, as cosmetic-engine.js runs it. */
const engineHasText = (node, arg) => new RegExp(arg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(node.textContent);

// PICKER-2026-09 PK3 — procedural candidates: `:has-text()` from the element's
// own text, native `:has(> child)` for a container whose child makes the ad
// request, and `:upward(1)` to hide the container. Page text becomes the
// argument, so it may carry nothing that closes the operator, adds a rule,
// turns into the engine's regex form or trips the gate.

test('PK3: an element with text but no id or stable class offers a :has-text candidate with a real count', () => {
  const target = page('DIV', {}, ['  Sponsored\n  by Acme']);
  // The engine matches every div whose text holds the argument, case-blind:
  // the wrapper counts, the unrelated div does not.
  const wrapper = page('DIV', {}, ['news SPONSORED ', page('SPAN', {}, ['by Acme']), target, ' more']);
  const other = page('DIV', {}, ['Weather']);
  docState.byLevel = new Map();
  docState.all = [];
  const c = onPage([page('MAIN', {}, [wrapper, other])],
    () => generateSelectors(target).find((x) => x.selector.includes(':has-text(')));
  assert.equal(c?.selector, 'div:has-text(Sponsored)');
  assert.equal(c.count, 2);
  assert.deepEqual(new Set(c.matches), new Set([wrapper, target]));
});

test('PK3: :has-text text is cut where it could close the operator, and refused when too short', () => {
  for (const [text, expected] of [
    [') evil', null], ['ab', null], ['Hello (world)', 'Hello'], ['Buy now # deal', 'Buy now'],
    ['a{b}cdef', null], ['Deals\\here', 'Deals'], ['one  two', 'one'], ['Sponsored\tads', 'Sponsored'],
    [`Spon${NEL}sored`, 'Spon'], [`Spon${C1}x`, 'Spon'], [`Offer${LS}x`, 'Offer'], [`Offer${LONE}x`, 'Offer'],
    ['Half / price', 'Half'], [`Offer${PS}x`, 'Offer'],
    [`Offer${NBSP}x`, 'Offer'], [`Offer${IDEOGRAPHIC_SPACE}x`, 'Offer'],
  ]) {
    assert.equal(escapeHasTextArg(text), expected, printable(text));
  }
  // At most 64 characters, cut by code point: never half a surrogate pair.
  const emoji = String.fromCodePoint(0x1f600);
  assert.equal(escapeHasTextArg('x'.repeat(100)), 'x'.repeat(64));
  assert.equal(escapeHasTextArg(`${'a'.repeat(63)}${emoji}bc`), `${'a'.repeat(63)}${emoji}`);
  docState.byLevel = new Map();
  docState.all = [];
  for (const text of [') evil', 'ab']) {
    const offered = generateSelectors(el({ textContent: text })).map((c) => c.selector);
    assert.ok(offered.every((s) => !s.includes(':has-text(')), offered.join(' | '));
  }
});

test('PK3 (REQUIRED 3): :has-text text beginning with / yields no candidate', () => {
  // The engine reads a leading `/` as a regex: `/.*/` would hide every div.
  for (const text of ['/.*/', ' /ad/', '/gi']) assert.equal(escapeHasTextArg(text), null, text);
  docState.byLevel = new Map();
  docState.all = [];
  const offered = generateSelectors(el({ textContent: '/.*/' })).map((c) => c.selector);
  assert.ok(offered.every((s) => !/:has-text\(\s*\//.test(s)), offered.join(' | '));
});

test('PK3: :has-text is offered only where the names are weak, and never on body or html', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const has = (target) => generateSelectors(target).some((c) => c.selector.includes(':has-text('));
  assert.equal(has(el({ textContent: 'Sponsored', classList: ['ad-box'] })), false, 'a stable class');
  assert.equal(has(el({ textContent: 'Sponsored', id: 'promo' })), false, 'an id');
  assert.equal(has(el({ textContent: 'Sponsored', classList: ['css-1x2y3z'] })), true, 'only hashed classes');
  // `body:has-text(x)` is no bare root to the gate, yet it blanks the page.
  assert.equal(has(el({ tagName: 'BODY', textContent: 'Sponsored' })), false, 'body');
});

test('PK3: a parent of an ad image offers a native :has() candidate', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const img = tagged('IMG', { src: 'https://cdn.ads.example/a.png' }, { classList: ['ad'] });
  const box = tree('DIV', {}, [tree('SPAN'), img]);
  const offered = generateSelectors(box).map((c) => c.selector);
  assert.ok(offered.includes('div:has(> img.ad)'), offered.join(' | '));
  assert.equal(isProceduralSelector('div:has(> img.ad)'), false);
});

test('PK3: :upward(1) blocks the container, with the containers counted', () => {
  const target = tree('SPAN', { classList: ['ad-box'] });
  const other = tree('SPAN', { classList: ['ad-box'] });
  const box = tree('DIV', {}, [target, other]); // both in one container
  tree('MAIN', {}, [box]);
  docState.byLevel = new Map([['.ad-box', [target, other]]]);
  docState.all = [];
  const c = generateSelectors(target).find((x) => x.selector.endsWith(':upward(1)'));
  assert.equal(c?.selector, '.ad-box:upward(1)');
  assert.equal(c.count, 1);
  // The container ranks below the element's own selector of equal count.
  assert.ok(selectorScore({ selector: '.ad-box:upward(1)', count: 1 }) < selectorScore({ selector: '.ad-box', count: 1 }));
  // Its container is the body: hiding it blanks the page.
  const top = tree('SPAN', { classList: ['ad-box'] });
  const body = tree('BODY', {}, [top]);
  globalThis.document.body = body;
  try {
    assert.ok(generateSelectors(top).every((x) => !x.selector.includes(':upward(')));
  } finally {
    delete globalThis.document.body;
  }
});

test('PK3: a text candidate ranks above a positional path, and a clean id still first', () => {
  const link = page('A', {}, ['Sponsored']);
  const list = page('UL', {}, [page('LI'), page('LI', {}, [link])]);
  const path = 'ul > li:nth-of-type(2) > a';
  docState.byLevel = new Map([['a', [link]], [path, [link]]]);
  docState.all = [];
  const order = onPage([list], () => generateSelectors(link).map((c) => c.selector));
  assert.ok(order.indexOf('a:has-text(Sponsored)') > -1 && order.indexOf('a:has-text(Sponsored)') < order.indexOf(path),
    order.join(' | '));

  const withId = tree('A', { id: 'ad', textContent: 'Sponsored', classList: ['css-1x2y3z'] });
  tree('DIV', {}, [withId]);
  docState.byLevel = new Map([['#ad', [withId]], ['.css-1x2y3z', [withId]]]);
  assert.equal(generateSelectors(withId)[0].selector, '#ad');
});

test('PK3: the dialog previews and sends a :has-text candidate', () => {
  resetPickerEnv();
  const target = page('DIV', {}, ['Sponsored']);
  docState.byLevel = new Map([['div', [target]]]);
  const sent = [];
  globalThis.chrome = { runtime: { sendMessage: (msg) => { sent.push(msg); return new Promise(() => {}); } } };
  try {
    const [control, index] = onPage([page('MAIN', {}, [target])], () => [openDialogFor(target),
      generateSelectors(target).findIndex((c) => c.selector === 'div:has-text(Sponsored)')]);
    // The browser cannot run `:has-text(`: the preview says who will.
    assert.match(control('#adblock-picker-preview').innerHTML, /1 element will be hidden by the page's rule engine/);
    control('input[type="radio"]:checked').value = String(index);
    control('#adblock-picker-create').listeners.get('click')();
    assert.deepEqual(sent.map((m) => m.payload.line), ['example.test##div:has-text(Sponsored)']);
  } finally {
    resetPickerEnv();
  }
});

// PICKER-2026-09 PK5 — the preview and the saved-rule hide go through
// picker-owned stylesheets, never an inline `style.display` the page can read
// or clear. A procedural candidate previews the elements the engine would
// actually hide, marked with a picker-owned attribute the preview sheet hides.

const PICKER_UI_STYLE = '__adblock_picker_style__';
const sheetsNamed = (prefix) => [...mountedById.values()].filter((n) => n.id?.startsWith(prefix));
const sheetText = (prefix) => sheetsNamed(prefix).map((n) => n.textContent).join('\n');
const appliedCss = () => sheetText('__adblock_picker_applied_');
const previewCss = () => sheetText('__adblock_picker_preview_');
function clearSheets() {
  for (const id of [...mountedById.keys()]) {
    if (id.startsWith('__adblock_picker_applied_') || id.startsWith('__adblock_picker_preview_')) mountedById.delete(id);
  }
}
/** Which picker mark an attribute name is: 'preview', 'applied', or the name. */
const markKind = (name) => /^data-adblock-picker-(preview|applied)-[a-z0-9]+$/.exec(name)?.[1] ?? name;

/** An element stub whose attributes can be set and removed, as marks are. */
function markable(overrides = {}) {
  const attrs = new Map();
  return el({
    attrs,
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
    ...overrides,
  });
}

test('PK5: applying a rule hides via an injected stylesheet, not an inline style', async () => {
  clearSheets();
  globalThis.chrome = { runtime: { sendMessage: () => Promise.resolve({ ok: true, counts: { skippedRules: [] } }) } };
  const inline = [];
  docState.byLevel = new Map([['.ad-banner', [el({ style: { setProperty: (p) => inline.push(p) } })]]]);
  docState.all = [];
  await saveAndFlushToasts('example.test##.ad-banner', '.ad-banner', makeDialog());
  // Prior code wrote `display:none !important` inline: a tell the page can read and undo.
  assert.deepEqual(inline, []);
  assert.match(appliedCss(), /:is\(\.ad-banner\)[^{]*\{\s*display:\s*none !important/);
  assert.notEqual(PICKER_UI_STYLE, sheetsNamed('__adblock_picker_applied_')[0]?.id);
  // A second save adds to the sheet; the first rule's hide stays.
  docState.byLevel.set('.ad-two', [el()]);
  await saveAndFlushToasts('example.test##.ad-two', '.ad-two', makeDialog());
  assert.match(appliedCss(), /ad-banner/);
  assert.match(appliedCss(), /ad-two/);
});

test('PK5: the preview never hides the picker\'s own UI', async () => {
  clearSheets();
  globalThis.chrome = { runtime: { sendMessage: () => Promise.resolve({ ok: true, counts: { skippedRules: [] } }) } };
  docState.byLevel = new Map([['div', [el()]]]);
  docState.all = [];
  await saveAndFlushToasts('example.test##div', 'div', makeDialog());
  // `div` would hide the dialog, overlay and highlight themselves.
  for (const id of ['__adblock_picker_dialog__', '__adblock_picker_overlay__', '__adblock_picker_highlight__']) {
    assert.ok(appliedCss().includes(`:not(#${id})`) && appliedCss().includes(`:not(#${id} *)`), id);
  }
  assert.ok(appliedCss().includes(':not(.__adblock_picker_toast__)'));
});

test('PK5: the dialog previews the selected candidate live, and cancel leaves no trace', () => {
  resetPickerEnv();
  clearSheets();
  const target = el({ tagName: 'DIV', classList: ['ad-slot'] });
  docState.byLevel = new Map([['.ad-slot', [target]], ['.other', [el()]]]);
  try {
    const control = openDialogFor(target);
    assert.match(previewCss(), /:is\(\.ad-slot\)/);
    // A typed selector previews in its place.
    control('#adblock-picker-custom').value = '.other';
    control('#adblock-picker-custom').listeners.get('input')();
    assert.match(previewCss(), /:is\(\.other\)/);
    assert.doesNotMatch(previewCss(), /ad-slot/);
    control('#adblock-picker-cancel').listeners.get('click')();
    assert.equal(sheetsNamed('__adblock_picker_preview_').length, 0, 'preview sheet removed');
    assert.equal(appliedCss(), '', 'nothing applied');
  } finally {
    resetPickerEnv();
  }
});

test('R4: a network candidate previews by marking the picked element, and nothing else', () => {
  resetPickerEnv();
  clearSheets();
  const attrs = { src: 'https://cdn.ads.example/a.png' };
  const img = markable({ tagName: 'IMG', classList: ['banner'], getAttribute: (name) => attrs[name] ?? null });
  const other = markable({ tagName: 'IMG', classList: ['banner'] });
  docState.byLevel = new Map([['.banner', [img, other]]]);
  try {
    openDialogFor(img);
    // Prior code previewed `:is(.banner)`, hiding `other` as well.
    assert.deepEqual([...img.attrs.keys()].map(markKind), ['preview']);
    assert.deepEqual([...other.attrs.keys()], []);
    assert.match(previewCss(), new RegExp(`^:is\\(\\[${[...img.attrs.keys()][0]}\\]\\)`));
  } finally {
    resetPickerEnv();
  }
  // Cancel took the mark with it.
  assert.deepEqual([...img.attrs.keys()], []);
});

test('R4: Create on a network candidate marks the element the dialog was opened on', async () => {
  resetPickerEnv();
  clearSheets();
  const attrs = { src: 'https://cdn.ads.example/a.png' };
  const img = markable({ tagName: 'IMG', classList: ['banner'], getAttribute: (name) => attrs[name] ?? null });
  docState.byLevel = new Map([['.banner', [img]]]);
  const sent = [];
  globalThis.chrome = { runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true, counts: { skippedRules: [] } }); } } };
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = () => 0; // the success toast is not under test
  try {
    const control = openDialogFor(img);
    control('input[type="radio"]:checked').value = '0';
    control('#adblock-picker-create').listeners.get('click')();
    for (let i = 0; i < 5; i++) await null;
    assert.deepEqual(sent.map((m) => m.payload.line), ['||cdn.ads.example/a.png^$image,domain=example.test']);
    assert.deepEqual([...img.attrs.keys()].map(markKind), ['applied']);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    resetPickerEnv();
  }
});

test('PK5: a procedural candidate previews the set it would hide, wrapper included, and every mark goes', async () => {
  resetPickerEnv();
  clearSheets();
  const marks = () => {
    const attrs = new Map();
    return { attrs, setAttribute: (n, v) => attrs.set(n, v), removeAttribute: (n) => attrs.delete(n) };
  };
  const target = page('DIV', marks(), ['Sponsored']);
  const wrapper = page('DIV', marks(), ['news ', target, ' more']);
  const other = page('DIV', marks(), ['Weather']);
  docState.byLevel = new Map([['div', [wrapper, target, other]]]);
  const docEl = globalThis.document.documentElement;
  docEl.childNodes = [page('MAIN', {}, [wrapper, other])];
  try {
    openDialogFor(target);
    // The engine's `div:has-text(Sponsored)` hides the wrapper too: the user sees it go.
    const [mark] = [...target.attrs.keys()];
    assert.ok(mark?.startsWith('data-adblock-picker-preview-'), 'target marked');
    assert.ok(wrapper.attrs.has(mark), 'wrapper marked');
    assert.equal(other.attrs.size, 0, 'unrelated div untouched');
    assert.match(previewCss(), new RegExp(`\\[${mark}\\]`));
    deactivatePicker();
    assert.equal(target.attrs.size + wrapper.attrs.size, 0, 'marks removed on deactivate');

    // And on save.
    openDialogFor(target);
    assert.equal(target.attrs.size, 1);
    globalThis.chrome = { runtime: { sendMessage: () => Promise.resolve({ ok: true, counts: { skippedRules: [] } }) } };
    // Checked before the save's delayed teardown runs, which would clear them anyway.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = () => 0;
    try {
      await savePickerRule('example.test##div:has-text(Sponsored)', 'div:has-text(Sponsored)', 'example.test', makeDialog());
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert.equal(target.attrs.size + wrapper.attrs.size, 0, 'marks removed on save');
    // The engine applies a procedural rule from the saved line: no CSS for it.
    assert.doesNotMatch(appliedCss(), /has-text/);
  } finally {
    delete docEl.childNodes;
    resetPickerEnv();
  }
});

test('PK5 (didn\'t re-break): deactivating removes the preview stylesheet', () => {
  resetPickerEnv();
  clearSheets();
  const target = el({ tagName: 'DIV', classList: ['ad-slot'] });
  docState.byLevel = new Map([['.ad-slot', [target]]]);
  openDialogFor(target);
  assert.equal(sheetsNamed('__adblock_picker_preview_').length, 1);
  deactivatePicker();
  assert.equal(sheetsNamed('__adblock_picker_preview_').length, 0);
  resetPickerEnv();
});

// Review R1 — `:upward(1)` was checked against the picked element's parent
// only. Its base selector can also match elements whose parent IS the body,
// and then the preview, or the saved rule, hides the whole page.

test('R1: :upward(1) is not offered when any match\'s container is a document root', () => {
  const target = tree('SPAN', { classList: ['promo'] });
  const third = tree('SPAN', { classList: ['promo'] });
  tree('MAIN', {}, [tree('DIV', {}, [target, third])]);
  const atTop = tree('SPAN', { classList: ['promo'] });
  const body = tree('BODY', {}, [atTop]);
  globalThis.document.body = body;
  docState.byLevel = new Map([['.promo', [target, atTop, third]]]);
  docState.all = [];
  try {
    const offered = generateSelectors(target).map((c) => c.selector);
    assert.ok(offered.includes('.promo'), offered.join(' | '));
    assert.ok(offered.every((s) => !s.includes(':upward(')), offered.join(' | '));
  } finally {
    delete globalThis.document.body;
  }
  // Didn't re-break: without the body child, the container rule is offered.
  docState.byLevel = new Map([['.promo', [target, third]]]);
  assert.ok(generateSelectors(target).some((c) => c.selector === '.promo:upward(1)'));
});

// Review R3 — the engine compiles a plain selector only if Rust's
// `is_css_safe_selector` passes it: balanced brackets, parens and quotes, no
// leading combinator, no malformed `*`, no unknown pseudo-element or
// functional pseudo-class, and no `/*`. It drops the rest without a
// `droppedLines` entry. The browser's parse, the picker's only other check,
// accepts several of those (it closes an open bracket or paren at the end of
// the input, and it reads a comment), so the picker said "Rule saved" for a
// rule that never ran.

test('R3: a custom selector the browser parses but the engine would drop is refused, and nothing is sent', async () => {
  const sent = [];
  globalThis.chrome = {
    runtime: { sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true }); } },
  };
  docState.byLevel = new Map();
  docState.all = [];

  await withBrowserParser(async () => {
    for (const selector of [
      '.a/*x*/', // a comment, which in the sheet would swallow the rules after it
      'div:not(.x', // a paren the browser closes at the end of the input
      '[title', // ... and a bracket
      '.a::-webkit-scrollbar', // a pseudo-element the engine does not know
      'div:has-text(a/*b)', // procedural: SW1's gate refuses a `/*` anywhere
    ]) {
      const dialog = makeDialog();
      await savePickerRule(`example.test##${selector}`, selector, 'example.test', dialog);
      assert.match(dialog.footerText(), /can.t be saved/, selector);
    }
  });
  // Prior code sent every one.
  assert.deepEqual(sent, []);
});

test('R3: a generated candidate the engine would drop is not offered', async () => {
  docState.byLevel = new Map();
  docState.all = [];
  // The HTML parser takes any character but whitespace, `/` and `>` into a
  // tag name, and the picker writes the tag name out raw: `<a:not(x id=ad>`
  // gave `a:not(x#ad`, which the browser reads with its paren closed.
  const target = el({ tagName: 'A:NOT(X', id: 'ad', classList: ['clean'] });
  const offered = await withBrowserParser(() => generateSelectors(target).map((c) => c.selector));

  assert.ok(offered.includes('.clean'), `clean class still offered: ${offered}`);
  assert.ok(offered.includes('#ad'), `the id still offered: ${offered}`);
  assert.deepEqual(offered.filter((s) => s.includes('a:not(x')), []);
});

test('R3: compilerKeepsAsCss mirrors is_css_safe_selector, clause by clause', () => {
  const refused = [
    // `/*` anywhere, even quoted or escaped after the slash.
    '.a/*x*/', 'div /* x */ .b', '[title="/*"]', '.a\\/*b',
    // A leading combinator or comma, after the trim Rust makes (U+0085 too).
    '> .a', '+ .a', '~ .a', ', .a', `${String.fromCharCode(0x85)}> .a`,
    // Unbalanced brackets, parens or quotes, or a nested bracket.
    'div:not(.x', '.a)', '[a', 'a]', '[a[b]]', '[title="x', "[title='x]",
    // A `*` glued to a name or a closing bracket, or followed by a stray.
    'div*', '.a*', '[a]*', ':not(.x)*', '* %', '.a */',
    // A pseudo-element the engine does not know, however near a known one.
    '.a::before2', '.a::-webkit-scrollbar', '.a::first-line-x', `.a::bac${String.fromCharCode(0x212a)}drop`,
    // A functional pseudo-class no browser implements, at any depth.
    'div:nope(x)', ':not(:bogus(x))',
    // What the compiler drops outright, and a procedural selector.
    '.a{', '.a;b', '', ' ', 'div:has-text(x)',
  ];
  const kept = [
    '.ad', 'div *', '.ad > *', '*', '*.a', '* > .a', 'div:has(> img.ad)', 'a:NOT(.b)', '.x::BEFORE',
    '::part(x)', '.a::before:hover', '[data-x=":bogus("]', '[x=a:bogus(y)]', '[title="*/"]', '.a\\/\\*b', ':is(a, b)',
    'li:nth-of-type(2) > .a', '.a\\(', ` .a${String.fromCharCode(0x85)}`, '.café',
  ];
  for (const selector of refused) assert.equal(compilerKeepsAsCss(selector), false, printable(selector));
  for (const selector of kept) assert.equal(compilerKeepsAsCss(selector), true, printable(selector));
});

// Review R5 — the gate scopes a rule only to a plain hostname that reaches no
// further than one site: not a public suffix, not a numeric tail short of an
// IPv4 address, and (R10) not a single label, `localhost` included, since the
// list's implicit `*` rule makes every unknown single label a suffix. On any
// other site "Apply only to <site>" offered a line the gate refuses, so the
// save failed; now the box is unchecked and disabled, with the reason.

/** Open the dialog on a plain `.ad-slot` element and press Create; returns the lines sent and the controls. */
function createOn(hostname, { thenCheck = false } = {}) {
  resetPickerEnv();
  const target = el({ tagName: 'DIV', classList: ['ad-slot'] });
  docState.byLevel = new Map([['.ad-slot', [target]]]);
  const sent = [];
  globalThis.chrome = { runtime: { sendMessage: (msg) => { sent.push(msg); return new Promise(() => {}); } } };
  try {
    return onSite(hostname, () => {
      const control = openDialogFor(target);
      const index = generateSelectors(target).findIndex((c) => c.selector === '.ad-slot');
      control('input[type="radio"]:checked').value = String(index);
      control('#adblock-picker-create').listeners.get('click')();
      if (thenCheck) {
        // Whatever ticks the box afterwards (the page can reach the dialog's DOM).
        control('#adblock-scope-site').checked = true;
        control('#adblock-picker-create').listeners.get('click')();
      }
      return { lines: sent.map((m) => m.payload.line), control };
    });
  } finally {
    resetPickerEnv();
  }
}

test('R5: where the gate will not scope to the site, "Apply only to" is unchecked and disabled, with the reason', () => {
  for (const [hostname, reason] of [
    ['localhost', /single-label/],
    ['intranet', /single-label/],
    ['github.io', /public suffix/],
    ['my_host.example', /can.t scope/],
  ]) {
    const { lines, control } = createOn(hostname);
    const box = control('#adblock-scope-site');
    assert.equal(box.checked, false, hostname);
    assert.equal(box.disabled, true, hostname);
    assert.match(control('#adblock-scope-reason').textContent, reason, hostname);
    // Prior code sent `<site>##.ad-slot`, which the gate refuses.
    assert.deepEqual(lines, ['##.ad-slot'], hostname);
    // A box ticked behind the dialog's back still scopes nothing.
    assert.deepEqual(createOn(hostname, { thenCheck: true }).lines, ['##.ad-slot', '##.ad-slot'], hostname);
  }
});

test('R5 (didn\'t re-break): on a site the gate scopes to, the box stays checked and the line is scoped', () => {
  for (const hostname of ['example.test', '192.168.1.1', 'www.ck']) {
    const { lines, control } = createOn(hostname);
    assert.equal(control('#adblock-scope-site').checked, true, hostname);
    assert.notEqual(control('#adblock-scope-site').disabled, true, hostname);
    assert.equal(control('#adblock-scope-reason').textContent, '', hostname);
    assert.deepEqual(lines, [`${hostname}##.ad-slot`], hostname);
  }
});

test('R5: no candidate carries a scope the gate refuses, of either kind', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const img = () => tagged('IMG', { src: 'https://ads.example/b.png' }, { classList: ['ad-slot'] });
  for (const hostname of ['localhost', 'intranet', 'github.io']) {
    onSite(hostname, () => {
      assert.ok(generateSelectors(img()).every((c) => c.domain === null), hostname);
      // Unscoped network blocks reach every site: none is offered.
      assert.deepEqual(generateNetworkCandidates(img()), [], hostname);
    });
  }
  // A single-label resource host or `domain=` is refused; a bracketed IPv6
  // literal is one host and stays.
  const opts = { type: 'image', domain: 'example.test' };
  assert.equal(urlToNetworkPattern('http://intranet/ad.png', opts), null);
  assert.equal(urlToNetworkPattern('http://localhost./ad.png', opts), null);
  assert.equal(urlToNetworkPattern('https://ads.example/b.png', { type: 'image', domain: 'localhost' }), null);
  assert.equal(urlToNetworkPattern('http://[::1]/ad.png', opts), '||[::1]/ad.png^$image,domain=example.test');
  onSite('example.test', () => {
    assert.ok(generateSelectors(img()).every((c) => c.domain === 'example.test'));
    assert.equal(generateNetworkCandidates(img())[0].domain, 'example.test');
  });
});

// Review R11 — the HTML parser takes any character but whitespace, `/` and `>`
// into a tag name, and the picker wrote the tag name out raw: `<a,b id=ad>`
// gave `a,b#ad`, a selector LIST that hides every `<a>` on the site, which
// both the browser and the engine accept. A tag outside `[a-z][a-z0-9-]*` is
// now never written; the element's id, classes and attributes still are.

const HOSTILE_TAGS = ['A,B', 'A:HOVER', 'A[X]', 'A*', 'A"B', 'SVG:RECT', 'MY_ELEM', 'A.B', 'A#B', `CAF${String.fromCharCode(0xc9)}`];

test('R11: a tag name outside [a-z][a-z0-9-]* is never written into a candidate', () => {
  for (const tagName of HOSTILE_TAGS) {
    const tag = tagName.toLowerCase();
    docState.byLevel = new Map();
    docState.all = [];
    const offered = [];

    // Its own id, class and attribute candidates, each with the tag.
    const named = tree(tagName, { id: 'ad', classList: ['clean', 'promo'], getAttribute: (n) => (n === 'role' ? 'banner' : null) });
    tree('SECTION', { classList: ['box'] }, [named]);
    offered.push(...generateSelectors(named).map((c) => c.selector));
    assert.ok(offered.includes('#ad') && offered.includes('.clean'), `${tag}: ${offered.join(' | ')}`);

    // Weak names: `tag:has-text()` and `tag:has(> child)`.
    const kid = tagged('IMG', { src: 'https://cdn.ads.example/a.png' }, { classList: ['pic'] });
    const weak = tree(tagName, { textContent: 'Sponsored story' }, [kid]);
    tree('SECTION', { classList: ['box'] }, [weak]);
    docState.byLevel = new Map([[tag, [weak]]]);
    offered.push(...generateSelectors(weak).map((c) => c.selector));

    // As a path step (with a class, bare, and as a colliding id step), and
    // as a parent.
    const leaf = tree('SPAN', { classList: ['leaf'] });
    const bare = tree(tagName, {}, [leaf]);
    tree('MAIN', { classList: ['m'] }, [tree(tagName, { classList: ['c'] }, [bare])]);
    offered.push(...generateSelectors(leaf).map((c) => c.selector));
    const dup = tree(tagName, { id: 'dup' });
    tree('SECTION', { classList: ['box'] }, [tree(tagName, { id: 'dup' }), dup]);
    offered.push(...generateSelectors(dup).map((c) => c.selector));

    // A shadow host, whose tag is one of its only candidates.
    const host = el({ tagName, classList: ['h'] });
    const inner = el({ getRootNode: () => new FakeShadowRoot(host) });
    offered.push(...generateSelectors(inner).map((c) => c.selector));

    // Nor a stand-in: a dropped tag must not leave `null` or `undefined` behind.
    const raw = offered.filter((s) => s.includes(tag) || /null|undefined/.test(s));
    assert.deepEqual(raw, [], `${tag}: ${raw.join(' | ')}`);
  }
});

test('R11 (didn\'t re-break): a plain or custom-element tag is still written', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const target = tree('AD-SLOT', { id: 'ad', classList: ['clean'] });
  tree('SECTION', { classList: ['box'] }, [target]);
  const offered = generateSelectors(target).map((c) => c.selector);
  for (const s of ['ad-slot#ad', 'ad-slot.clean', 'section.box > #ad']) {
    assert.ok(offered.includes(s), `${s}: ${offered.join(' | ')}`);
  }
  // As a bare path step, and a colliding id step with its tag written out.
  const leaf = tree('SPAN', { classList: ['leaf'] });
  tree('MAIN', { classList: ['m'] }, [tree('AD-SLOT', {}, [leaf])]);
  assert.ok(generateSelectors(leaf).some((c) => c.selector === 'main.m > ad-slot > span.leaf'));
  const dup = tree('AD-SLOT', { id: 'dup' });
  tree('SECTION', { classList: ['box'] }, [tree('AD-SLOT', { id: 'dup' }), dup]);
  assert.ok(generateSelectors(dup).some((c) => c.selector === 'section.box > ad-slot#dup:nth-of-type(2)'));
  // A weak custom element still gets its text candidate.
  const weak = tree('AD-SLOT', { textContent: 'Sponsored story' });
  tree('SECTION', { classList: ['box'] }, [weak]);
  docState.byLevel = new Map([['ad-slot', [weak]]]);
  assert.ok(generateSelectors(weak).some((c) => c.selector === 'ad-slot:has-text(Sponsored story)'));
});

// Review R12 — "Apply only to <site>" had no `change` listener, so the rule
// line shown under it kept the scope it was drawn with while Create sent the
// other: what the user read was not what was saved.

test('R12: toggling "Apply only to" redraws the rule line, for a hide, a network block and a typed selector', () => {
  resetPickerEnv();
  const img = tagged('IMG', { src: 'https://cdn.ads.example/a.png' }, { classList: ['banner'] });
  docState.byLevel = new Map([['.banner', [img]]]);
  try {
    const control = openDialogFor(img);
    const box = control('#adblock-scope-site');
    const line = () => control('#adblock-rule-preview').textContent;
    const toggle = (on) => { box.checked = on; box.listeners.get('change')?.(); };

    // The network candidate is selected first.
    assert.equal(line(), '||cdn.ads.example/a.png^$image,domain=example.test');
    toggle(false);
    assert.equal(line(), '||cdn.ads.example/a.png^$image');
    toggle(true);
    assert.equal(line(), '||cdn.ads.example/a.png^$image,domain=example.test');

    // A hide.
    const index = generateSelectors(img).findIndex((c) => c.selector === '.banner');
    control('input[type="radio"]:checked').value = String(index + generateNetworkCandidates(img).length);
    toggle(false);
    assert.equal(line(), '##.banner');
    toggle(true);
    assert.equal(line(), 'example.test##.banner');

    // A typed selector wins over the radio, as it does on Create.
    control('#adblock-picker-custom').value = ' .typed ';
    toggle(false);
    assert.equal(line(), '##.typed');
  } finally {
    resetPickerEnv();
  }
});

// Review R7 — the `:has-text()` count read `textContent` for every element of
// the tag, and each read walks that element's whole subtree: on a deep page
// that is quadratic, and it ran on every pick. It also lower-cased with
// `toLowerCase()`, where the engine tests `new RegExp(arg, 'i')`, which folds
// one UTF-16 unit at a time and never maps a non-ASCII character to ASCII
// (the Kelvin sign is not `k`). The count now comes from one pass over the
// document's text nodes: each occurrence, overlapping ones and ones that span
// several nodes included, and the ancestors of the tag holding it.

test('R7: the :has-text count and set equal the engine\'s on a nested page', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const k = String.fromCharCode(0x212a); // KELVIN SIGN
  const target = page('DIV', {}, ['Book deal']);
  const root = page('MAIN', {}, [
    page('DIV', {}, ['x ', page('DIV', {}, [target]), ' y']), // nested wrappers
    page('DIV', {}, ['BOOK DEAL']), // case-blind
    page('DIV', {}, ['Boo', page('B', {}, ['k d']), 'eal']), // spans three text nodes
    page('DIV', {}, ['Boo', page('DIV', {}, ['k deal'])]), // spans into a child div, which alone lacks it
    page('DIV', {}, [`Boo${k} deal`]), // the engine's /i does not fold K to k
    page('SECTION', {}, ['Book deal']), // another tag
    page('DIV', {}, ['Book dea']), page('DIV', {}, ['l']), // split across siblings
    page('DIV', {}, []),
  ]);
  const c = onPage([root], () => generateSelectors(target).find((x) => x.selector.includes(':has-text(')));
  assert.equal(c?.selector, 'div:has-text(Book deal)');
  const expected = elementsIn(root).filter((n) => n.tagName === 'DIV' && engineHasText(n, 'Book deal'));
  assert.equal(expected.length, 6); // the premise: the fixture exercises each case
  assert.deepEqual(new Set(c.matches), new Set(expected));
  assert.equal(c.count, expected.length);
});

test('R7: overlapping occurrences are all found, as each element tests its own text', () => {
  docState.byLevel = new Map();
  docState.all = [];
  // The page reads `ababab`; a scan that resumes after each match finds only
  // the `abab` at 0, which the inner div does not hold.
  const inner = page('DIV', {}, ['abab']);
  const outer = page('DIV', {}, ['ab', inner]);
  const c = onPage([page('MAIN', {}, [outer])],
    () => generateSelectors(inner).find((x) => x.selector.includes(':has-text(')));
  assert.equal(c?.selector, 'div:has-text(abab)');
  assert.deepEqual(new Set(c.matches), new Set([outer, inner]));
});

test('R7: the count is one pass, whatever the depth: no textContent per element', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const depth = 400;
  let node = page('DIV', {}, ['Sponsored']);
  const target = node;
  // Every level holds the text as well: an occurrence per level, each of
  // whose climbs must stop where an earlier one passed.
  for (let i = 0; i < depth - 1; i++) node = page('DIV', {}, ['Sponsored ', node]);
  const c = onPage([page('MAIN', {}, [node])], () => {
    const found = generateSelectors(target).find((x) => x.selector.includes(':has-text('));
    return { found, reads: { ...pageReads } };
  });
  assert.equal(c.found?.count, depth);
  // The picked element's own text is read once for the argument; the prior
  // count read every div's, each read walking its subtree (about 80,000 here).
  assert.ok(c.reads.textContent <= 2, `textContent reads: ${c.reads.textContent}`);
  assert.ok(c.reads.parentElement <= 4 * depth, `parentElement reads: ${c.reads.parentElement}`);
});

test('R7: the picker\'s own dialog and toast are not counted', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const target = page('DIV', {}, ['Sponsored']);
  // The dialog lists the picked element's text; the page will not hold it.
  const dialog = page('DIV', { id: '__adblock_picker_dialog__' }, [page('DIV', {}, ['Sponsored'])]);
  // And the toast a save leaves up for three seconds names the rule.
  const toastClasses = Object.assign(['__adblock_picker_toast__'], { contains(c) { return this.includes(c); } });
  const toast = page('DIV', { classList: toastClasses }, ['Rule saved: ##div:has-text(Sponsored)']);
  const c = onPage([page('MAIN', {}, [target]), dialog, toast],
    () => generateSelectors(target).find((x) => x.selector.includes(':has-text(')));
  assert.deepEqual(c?.matches, [target]);
});

// A name longer than a hostname can be (253 characters). The URL parser takes
// such a host and a page can put one in a `src`; no site has one. The gate
// refuses it as a host to block and as a scope, and so does the picker, before
// either asks anything about it. Judging a host also has to take time in
// proportion to its length: "has it a dot, its trailing dots aside" was a
// regular expression that is quadratic in a run of dots, and one click on an
// image with 160,000 of them in its host held the page's thread for about
// twenty seconds.

test('a host longer than a hostname can be is no host to block and no scope', () => {
  const label = (n) => 'a'.repeat(n);
  const at253 = `${label(63)}.${label(63)}.${label(63)}.${label(57)}.com`;
  const at254 = `${label(63)}.${label(63)}.${label(63)}.${label(58)}.com`;
  assert.deepEqual([at253.length, at254.length], [253, 254]);
  const opts = { type: 'image', domain: 'example.test' };
  assert.equal(urlToNetworkPattern(`https://${at253}/x.png`, opts), `||${at253}/x.png^$image,domain=example.test`);
  assert.equal(urlToNetworkPattern(`https://${at254}/x.png`, opts), null);
  assert.equal(urlToNetworkPattern('https://ads.example/x.png', { type: 'image', domain: at253 }), `||ads.example/x.png^$image,domain=${at253}`);
  assert.equal(urlToNetworkPattern('https://ads.example/x.png', { type: 'image', domain: at254 }), null);

  docState.byLevel = new Map();
  docState.all = [];
  const img = () => tagged('IMG', { src: 'https://ads.example/b.png' }, { classList: ['ad-slot'] });
  onSite(at254, () => {
    assert.ok(generateSelectors(img()).every((c) => c.domain === null), 'no hide is scoped to it');
    assert.deepEqual(generateNetworkCandidates(img()), [], 'and no block');
  });
  onSite(at253, () => {
    assert.ok(generateSelectors(img()).every((c) => c.domain === at253));
    assert.equal(generateNetworkCandidates(img())[0].domain, at253);
  });
});

test('judging a host with 160,000 dots in it takes no time, and single labels are judged as they were', () => {
  docState.byLevel = new Map();
  docState.all = [];
  const started = process.hrtime.bigint();
  const offered = generateNetworkCandidates(tagged('IMG', { src: `https://a${'.'.repeat(160_000)}a/x.png` }));
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.deepEqual(offered, []);
  assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms; it was about 19,500`);

  // Didn't re-break. A host is a single label when it has no dot once its
  // trailing dots are set aside; a bracketed IPv6 literal never is.
  const opts = { type: 'image', domain: 'example.test' };
  for (const host of ['intranet', 'localhost.', 'lan...']) {
    assert.equal(urlToNetworkPattern(`http://${host}/ad.png`, opts), null, host);
  }
  assert.equal(urlToNetworkPattern('http://ads.example./ad.png', opts), '||ads.example./ad.png^$image,domain=example.test');
  assert.equal(urlToNetworkPattern('http://a..b/ad.png', opts), '||a..b/ad.png^$image,domain=example.test');
  assert.equal(urlToNetworkPattern('http://[::1]/ad.png', opts), '||[::1]/ad.png^$image,domain=example.test');
  for (const domain of ['intranet', 'localhost']) {
    assert.equal(urlToNetworkPattern('https://ads.example/b.png', { type: 'image', domain }), null, domain);
  }
});
