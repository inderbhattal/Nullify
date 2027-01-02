/**
 * The element picker and the public-suffix table it no longer carries.
 *
 * The picker is part of the content script, which every frame of every site
 * loads, and it imported the table (84 KB of source) to make three decisions
 * when, and only when, someone opens it: may the page's `www.` label be
 * dropped from a rule's scope, is the site itself a public suffix, is the host
 * a picked element loads from one. It asks the service worker now.
 *
 * What is pinned here:
 *   - what it asks, and when: the page's host as the picker opens, an
 *     element's host as it is picked;
 *   - that with the answers the dialog is what it was with the table;
 *   - that a worker which is slow, asleep or gone delays the dialog by a
 *     bounded wait and never breaks it, and what the dialog offers then.
 *
 * What it offers then is checked against the worker's gate in
 * tests/picker-gate-crosscheck.test.mjs; element-picker.test.mjs is the
 * picker with all answers in hand.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import { isPublicSuffix } from '../shared/psl.js';
import { SUFFIX_QUESTION, answerSuffixQuestion } from '../shared/suffix-answers.js';

// ---------------------------------------------------------------------------
// A page, as far as the picker touches one
// ---------------------------------------------------------------------------

const DIALOG_ID = '__adblock_picker_dialog__';
const HIGHLIGHT_ID = '__adblock_picker_highlight__';

const mounted = new Map();       // id -> node on documentElement (the dialog aside)
const docListeners = new Map();  // type -> Set<fn>
let matches = new Map();         // selector -> elements
let pointed = null;              // what elementFromPoint returns
// Dialogs that are in the document. A list, not a slot: two at once is a
// failure a map keyed by id could not show.
let live = [];
let focused = null;              // document.activeElement

/** A control inside the dialog: an input, a button, the footer. */
function control(extra = {}) {
  return {
    value: '', checked: false, disabled: false, placeholder: '', textContent: '', innerHTML: '', className: '',
    selectionStart: 0, selectionEnd: 0,
    children: [],
    listeners: new Map(),
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    querySelector(sel) { return this.children.find((child) => `.${child.className}` === sel) ?? null; },
    focus() { focused = this; },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    ...extra,
  };
}

/**
 * A node. Writing `innerHTML` replaces what is inside it, as in a document:
 * the radios are made from the markup, and every control is a new one.
 */
function makeNode(tag = 'div') {
  let html = '';
  let controls = new Map();
  let radios = [];
  const radio = (value, checked) => {
    const r = control({ value });
    let on = checked;
    Object.defineProperty(r, 'checked', {
      get: () => on,
      set(next) {
        if (next) for (const other of radios) other.checked = false;
        on = Boolean(next);
      },
    });
    return r;
  };
  return {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    style: {},
    children: [],
    parentNode: null,
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = value;
      controls = new Map();
      radios = [...value.matchAll(/<input type="radio" name="selector" value="(\d+)" (checked)?/g)]
        .map((m) => radio(m[1], Boolean(m[2])));
    },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    addEventListener() {},
    removeEventListener() {},
    remove() {
      live = live.filter((node) => node !== this);
      if (mounted.get(this.id) === this) mounted.delete(this.id);
      const siblings = this.parentNode?.children;
      if (siblings?.includes(this)) siblings.splice(siblings.indexOf(this), 1);
    },
    closest: () => null,
    querySelectorAll: (sel) => (sel === 'input[type="radio"]' ? radios : []),
    querySelector(sel) {
      if (sel === 'input[type="radio"]') return radios[0] ?? null;
      if (sel === 'input[type="radio"]:checked') return radios.find((r) => r.checked) ?? null;
      if (!controls.has(sel)) {
        controls.set(sel, control(sel === '#adblock-scope-site'
          ? { checked: /id="adblock-scope-site" checked/.test(html), disabled: /id="adblock-scope-site" disabled/.test(html) }
          : {}));
      }
      return controls.get(sel);
    },
  };
}

globalThis.document = {
  querySelectorAll: (sel) => (sel === '*' ? [] : matches.get(sel) || []),
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  getElementById: (id) => (id === DIALOG_ID ? live[0] ?? null : mounted.get(id) ?? null),
  createElement: (tag) => makeNode(tag),
  documentElement: {
    appendChild(node) {
      if (node?.id === DIALOG_ID) { if (!live.includes(node)) live.push(node); } else if (node?.id) mounted.set(node.id, node);
      return node;
    },
  },
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  elementFromPoint: () => pointed,
  get activeElement() { return focused; },
  baseURI: 'https://example.test/articles/',
};
globalThis.location = { hostname: 'example.test', href: 'https://example.test/articles/' };
globalThis.CSS = { escape: (s) => s };
globalThis.ShadowRoot = class {};
globalThis.window = {};
globalThis.window.top = globalThis.window;

// The picker's wait is a timer. Kept here and fired by hand.
let timers = [];
globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; };
globalThis.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; };
const pendingWaits = () => timers.filter((timer) => timer.ms === 250 && !timer.cleared && !timer.fired);
function fireWaits() {
  for (const timer of pendingWaits()) { timer.fired = true; timer.fn(); }
}

const dialog = () => live.at(-1) ?? null;
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** An element stub. `src` makes it an image that loads from there. */
function element({ tagName = 'DIV', classList = ['ad-slot'], src = null, parentElement = null } = {}) {
  return {
    tagName: src ? 'IMG' : tagName,
    id: '',
    classList,
    textContent: '',
    parentElement,
    children: [],
    style: {},
    currentSrc: '',
    rectReads: 0,
    getAttribute: (name) => (name === 'src' ? src : null),
    getRootNode: () => globalThis.document,
    getBoundingClientRect() { this.rectReads += 1; return { top: 0, left: 0, width: 10, height: 10 }; },
    closest: () => null,
    matches: () => false,
    querySelectorAll: () => [],
  };
}

let instance = 0;
/**
 * A picker of its own (its answers are module state), on `hostname`, with a
 * worker that behaves as `worker` says:
 *   'answers'  replies from the table, a tick later
 *   'silent'   never replies
 *   'gone'     sendMessage throws (the extension was reloaded)
 *   'absent'   there is no `chrome` at all
 *   a function handed each message, whose return value is the reply promise
 */
async function pickerOn(hostname, worker = 'answers') {
  mounted.clear();
  docListeners.clear();
  matches = new Map();
  timers = [];
  pointed = null;
  live = [];
  focused = null;
  globalThis.window.top = globalThis.window;
  globalThis.location.hostname = hostname;
  const sent = [];
  const fromTable = (message) => Promise.resolve(answerSuffixQuestion(message.payload, isPublicSuffix));
  const reply = typeof worker === 'function' ? worker : {
    answers: fromTable,
    silent: () => new Promise(() => {}),
    gone: () => { throw new Error('Extension context invalidated.'); },
  }[worker];
  if (worker === 'absent') delete globalThis.chrome;
  else {
    globalThis.chrome = {
      runtime: {
        sendMessage(message) {
          sent.push(message);
          return message.type === SUFFIX_QUESTION ? reply(message) : new Promise(() => {});
        },
      },
    };
  }
  const picker = await import(`./element-picker.js?suffixes=${++instance}`);
  const asked = () => sent.filter((m) => m.type === SUFFIX_QUESTION).map((m) => m.payload.hosts);
  const saved = () => sent.filter((m) => m.type === 'APPEND_USER_FILTER').map((m) => m.payload.line);
  /** Click on `target` the way the page's user does. */
  const pick = (target) => {
    pointed = target;
    matches.set(`.${target.classList[0]}`, [target]);
    for (const fn of docListeners.get('click') || []) {
      fn({ type: 'click', clientX: 1, clientY: 1, target: { closest: () => null }, preventDefault() {}, stopPropagation() {} });
    }
  };
  /** The rows the dialog offers for `target` right now, in its order. */
  const rows = (target) => [...picker.generateNetworkCandidates(target), ...picker.generateSelectors(target)];
  /** Tick the row whose rule or selector is `text`. */
  const choose = (target, text) => {
    const index = rows(target).findIndex((c) => (c.rule ?? c.selector) === text);
    assert.notEqual(index, -1, `${text} is offered`);
    const radio = dialog().querySelectorAll('input[type="radio"]')[index];
    radio.checked = true;
    radio.listeners.get('change')?.();
  };
  const pressCreate = () => dialog().querySelector('#adblock-picker-create').listeners.get('click')();
  /** Press Create on the hide `.ad-slot`, whatever else is offered. */
  const create = (target) => {
    choose(target, `.${target.classList[0]}`);
    pressCreate();
  };
  return { picker, sent, asked, saved, pick, rows, choose, pressCreate, create, fromTable };
}

/** A worker whose answers are held until `release()`; `only` says which questions to hold. */
function heldWorker(only = () => true) {
  const held = [];
  const worker = (message) => {
    const answer = () => answerSuffixQuestion(message.payload, isPublicSuffix);
    if (!only(message.payload.hosts)) return Promise.resolve(answer());
    return new Promise((resolve) => { held.push(() => resolve(answer())); });
  };
  return { worker, release: () => held.splice(0).forEach((go) => go()), waiting: () => held.length };
}

const checkedRow = () => dialog().querySelector('input[type="radio"]:checked');
const errorText = () => dialog().querySelector('.adblock-picker-footer').children.map((note) => note.textContent).join(' ');
const preview = () => dialog().querySelector('#adblock-rule-preview').textContent;
const scopeBox = () => dialog().querySelector('#adblock-scope-site');
const scopeReason = () => dialog().querySelector('#adblock-scope-reason').textContent;

// ---------------------------------------------------------------------------
// What is asked, and when
// ---------------------------------------------------------------------------

test('opening the picker asks the worker about the page\'s host, with and without its www label, in one message', async () => {
  for (const [hostname, hosts] of [
    ['www.example.com', ['www.example.com', 'example.com']],
    ['WWW.Example.com', ['www.example.com', 'example.com']],
    ['example.test', ['example.test']],
    ['www.com', ['www.com']],
    ['www.co.uk', ['www.co.uk', 'co.uk']],
    ['', []],
  ]) {
    const { picker, asked, sent } = await pickerOn(hostname);
    assert.deepEqual(asked(), [], `${hostname}: nothing is asked by a picker nobody opened`);
    picker.activatePicker();
    assert.deepEqual(asked(), hosts.length > 0 ? [hosts] : [], hostname);
    assert.equal(sent.length, hosts.length > 0 ? 1 : 0, 'and nothing else is sent');
    await flush();
    picker.deactivatePicker();
  }
});

test('the module that every frame loads imports neither the table nor the module that imports it', async () => {
  const source = await readFile(new URL('./element-picker.js', import.meta.url), 'utf8');
  const imported = [...source.matchAll(/^import\s.*?from\s+'([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(imported.sort(), ['../shared/hostname-core.js', '../shared/proc-ops.js', '../shared/suffix-answers.js']);
});

// ---------------------------------------------------------------------------
// With the answers: the dialog the table gave
// ---------------------------------------------------------------------------

test('with the answers in, a click opens the dialog in the same task, scoped as the table scopes', async () => {
  for (const [hostname, line, scoped] of [
    ['www.example.com', 'example.com##.ad-slot', true],
    ['example.test', 'example.test##.ad-slot', true],
    ['www.ck', 'www.ck##.ad-slot', true],           // `ck` is a suffix, `www.ck` the list's exception to it
    ['www.co.uk', 'www.co.uk##.ad-slot', true],     // the label stays: `co.uk` is a suffix
    ['www.bbc.co.uk', 'bbc.co.uk##.ad-slot', true],
    ['github.io', '##.ad-slot', false],             // a suffix that is also a site: nothing is scoped to it
    ['www.github.io', 'www.github.io##.ad-slot', true],
  ]) {
    const { picker, pick, create, saved, asked } = await pickerOn(hostname);
    picker.activatePicker();
    await flush();
    const target = element();
    pick(target);
    assert.ok(dialog(), `${hostname}: the dialog is up before the click handler returns`);
    assert.equal(preview(), line, hostname);
    assert.equal(scopeBox().checked, scoped, hostname);
    if (!scoped) assert.match(scopeReason(), /public suffix/, hostname);
    create(target);
    assert.deepEqual(saved(), [line], hostname);
    assert.equal(asked().length, 1, `${hostname}: the click asked nothing more`);
    assert.equal(pendingWaits().length, 0, 'and nothing is waiting');
    picker.deactivatePicker();
  }
});

test('an element that loads from another host: that host is asked about as it is picked, and the dialog opens on the answer', async () => {
  const { picker, pick, asked, fromTable } = await pickerOn('example.test');
  picker.activatePicker();
  await flush();

  // A host the table calls a suffix: no block of it is offered.
  const fromSuffix = element({ src: 'https://co.uk/banner.png' });
  pick(fromSuffix);
  assert.deepEqual(asked(), [['example.test'], ['co.uk']]);
  assert.equal(dialog(), null, 'not before the answer');
  await flush();
  assert.ok(dialog(), 'and with it, without waiting out the timer');
  assert.equal(pendingWaits().length, 0);
  assert.deepEqual(picker.generateNetworkCandidates(fromSuffix), []);
  assert.equal(preview(), 'example.test##.ad-slot', 'a hide is the first line offered');

  // An ordinary host: its block is the first line, as it was.
  const fromAdHost = element({ src: 'https://cdn.ads.example/a.png' });
  pick(fromAdHost);
  await flush();
  assert.equal(preview(), '||cdn.ads.example/a.png^$image,domain=example.test');

  // A host already answered for costs nothing: same task, no message.
  const again = element({ src: 'https://cdn.ads.example/other.png' });
  const before = asked().length;
  pick(again);
  assert.equal(preview(), '||cdn.ads.example/other.png^$image,domain=example.test');
  assert.equal(asked().length, before);
  assert.equal(typeof fromTable, 'function');
  picker.deactivatePicker();
});

test('the lines the dialog offers with the worker\'s answers are the lines the table gives', async () => {
  // Every site and resource the gate cross-check uses, picked through the
  // asking path and compared with a picker that is handed the table.
  const sites = ['example.test', 'www.ck', 'www.example.com', 'localhost', '192.168.1.1', 'www.github.io',
    'sub.shop.example.co.uk', 'github.io', 'intranet', 'www.co.uk', 'www.www.example.com'];
  const sources = [null, 'https://cdn.ads.example/a/banner.png?bust=1', 'https://co.uk/b.png', 'https://github.io/ad.png',
    'https://ads.example./x.png', 'https://www.ck/x.png', 'https://any.ck/x.png', 'https://[::1]/x.png', 'http://intranet/ad.png'];
  for (const hostname of sites) {
    for (const src of sources) {
      const asking = await pickerOn(hostname);
      asking.picker.activatePicker();
      const target = element({ src });
      asking.pick(target);
      await flush();
      const lines = (picker) => [...picker.generateNetworkCandidates(target), ...picker.generateSelectors(target)]
        .map((c) => picker.candidateLine(c, c.domain));
      const offered = lines(asking.picker);
      const shown = preview();
      asking.picker.deactivatePicker();

      const knowing = await pickerOn(hostname, 'absent');
      knowing.picker.pickerSuffixes().answerFrom(isPublicSuffix);
      assert.deepEqual(offered, lines(knowing.picker), `${hostname}, ${src}`);
      knowing.picker.activatePicker();
      knowing.pick(target);
      assert.equal(shown, preview(), `${hostname}, ${src}: the dialog's own line`);
      knowing.picker.deactivatePicker();
    }
  }
});

// ---------------------------------------------------------------------------
// Without the answers
// ---------------------------------------------------------------------------

test('a worker that does not answer: the dialog opens after the wait, and scopes to the page\'s whole host', async () => {
  const { picker, pick, create, saved } = await pickerOn('www.example.com', 'silent');
  picker.activatePicker();
  await flush();
  const target = element();
  pick(target);
  assert.equal(dialog(), null, 'it waits for the answer first');
  assert.deepEqual(pendingWaits().map((timer) => timer.ms), [250], 'for a bounded time');
  await flush();
  assert.equal(dialog(), null);

  fireWaits();
  assert.ok(dialog(), 'and then opens without it');
  // `www.` is dropped only on the table's word that `example.com` is no
  // suffix. Without it the rule is scoped to this host alone: narrower than
  // the table would have made it, and it still covers the page it was made on.
  assert.equal(preview(), 'www.example.com##.ad-slot');
  assert.equal(scopeBox().checked, true);
  assert.equal(scopeReason(), '');
  create(target);
  assert.deepEqual(saved(), ['www.example.com##.ad-slot']);
  picker.deactivatePicker();
});

test('without answers nothing is called a suffix: the scoped line is offered, and the gate is what refuses it', async () => {
  // On a site that is a public suffix the table would have unticked "Apply
  // only to". The alternative to offering the scoped line here is offering
  // only the unscoped one, which hides the selector on every site. The scoped
  // line is the narrower mistake, and the worker's gate does not store it
  // (tests/picker-gate-crosscheck.test.mjs).
  const { picker, pick } = await pickerOn('github.io', 'silent');
  picker.activatePicker();
  const target = element({ src: 'https://co.uk/banner.png' });
  pick(target);
  fireWaits();
  assert.equal(scopeBox().checked, true);
  assert.deepEqual(picker.generateSelectors(target).map((c) => c.domain).filter((d) => d !== 'github.io'), []);
  assert.deepEqual(picker.generateNetworkCandidates(target).map((c) => c.rule),
    ['||co.uk/banner.png^$image,domain=github.io', '||co.uk^$image,domain=github.io']);
  picker.deactivatePicker();
});

test('a worker that is gone, or no extension API at all: the same, and nothing is thrown or left unhandled', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const worker of ['gone', 'absent', () => Promise.resolve(undefined), () => Promise.resolve({ error: 'nope' }),
      () => Promise.reject(new Error('Could not establish connection.')), () => Promise.resolve({ answers: ['yes', 'no'] })]) {
      const { picker, pick } = await pickerOn('www.example.com', worker);
      assert.doesNotThrow(() => picker.activatePicker());
      await flush();
      const target = element();
      assert.doesNotThrow(() => pick(target));
      await flush();
      // A failed question is an answer of a kind: the dialog does not sit out
      // the timer for a reply that is not coming.
      assert.ok(dialog(), `worker ${String(worker).slice(0, 40)}: the dialog opened when the question failed`);
      assert.equal(preview(), 'www.example.com##.ad-slot');
      picker.deactivatePicker();
    }
    await flush();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ---------------------------------------------------------------------------
// An answer that comes after the dialog opened
// ---------------------------------------------------------------------------
// The dialog's lines are made from the answers each time they are needed: when
// it is drawn, when a row is ticked, and when Create is pressed. A dialog that
// was drawn without the answers and left as it was when they came would show
// one rule and send another, or send nothing. So it is drawn again.

test('an answer that comes after the dialog opened draws it again, as the table would have drawn it', async () => {
  const { worker, release } = heldWorker();
  const { picker, pick, pressCreate, saved } = await pickerOn('www.example.com', worker);
  picker.activatePicker();
  const target = element();
  pick(target);
  fireWaits();
  assert.equal(preview(), 'www.example.com##.ad-slot', 'drawn without the answer: the whole host');
  const shown = dialog();

  release();
  await flush();
  assert.equal(live.length, 1);
  assert.equal(dialog(), shown, 'the same dialog, not a second one');
  assert.equal(preview(), 'example.com##.ad-slot', 'and now the site the table scopes to');
  pressCreate();
  assert.deepEqual(saved(), ['example.com##.ad-slot'], 'Create sends the line that is showing');
  picker.deactivatePicker();
});

test('a row the table forbids is gone once the answer is in, and Create sends what is showing', async () => {
  // The page is example.test and the image comes from a host that is a public
  // suffix. Left as first drawn, this dialog had its block rows ticked and a
  // Create button that did nothing at all once the answer had arrived.
  const { worker, release } = heldWorker();
  const { picker, pick, pressCreate, saved } = await pickerOn('example.test', worker);
  picker.activatePicker();
  const target = element({ src: 'https://github.io/ad.png' });
  pick(target);
  fireWaits();
  assert.equal(preview(), '||github.io/ad.png^$image,domain=example.test', 'offered while nothing is known about the host');

  release();
  await flush();
  assert.ok(!dialog().innerHTML.includes('||github.io'), 'no block of a public suffix is offered any more');
  assert.equal(preview(), 'example.test##.ad-slot');
  assert.equal(checkedRow().value, '0');
  pressCreate();
  assert.deepEqual(saved(), ['example.test##.ad-slot']);
  assert.equal(errorText(), '');
  picker.deactivatePicker();
});

test('a row the user had ticked that the answers take away: the first row is ticked in its place', async () => {
  const { worker, release } = heldWorker();
  const { picker, pick, choose, pressCreate, saved } = await pickerOn('example.test', worker);
  picker.activatePicker();
  const target = element({ src: 'https://github.io/ad.png' });
  pick(target);
  fireWaits();
  choose(target, '||github.io^$image,domain=example.test');
  assert.equal(preview(), '||github.io^$image,domain=example.test');
  release();
  await flush();
  assert.equal(checkedRow().value, '0');
  assert.equal(preview(), 'example.test##.ad-slot');
  pressCreate();
  assert.deepEqual(saved(), ['example.test##.ad-slot']);
  picker.deactivatePicker();
});

test('on a page that is itself a public suffix the late answer unticks "Apply only to" and says why', async () => {
  // Without this the hide rows stayed scoped to the suffix, and Create got the
  // gate's "cannot be added from the page picker", where the remedy was to
  // untick a box the dialog still showed ticked.
  const { worker, release } = heldWorker();
  const { picker, pick, pressCreate, saved } = await pickerOn('github.io', worker);
  picker.activatePicker();
  pick(element());
  fireWaits();
  assert.equal(scopeBox().checked, true);
  assert.equal(preview(), 'github.io##.ad-slot');

  release();
  await flush();
  assert.equal(scopeBox().checked, false);
  assert.equal(scopeBox().disabled, true);
  assert.match(scopeReason(), /public suffix/);
  assert.equal(preview(), '##.ad-slot');
  pressCreate();
  assert.deepEqual(saved(), ['##.ad-slot']);
  picker.deactivatePicker();
});

test('what the user had chosen is kept when the dialog is drawn again: the row and the box', async () => {
  const { worker, release } = heldWorker();
  const { picker, pick, rows, choose, pressCreate, saved } = await pickerOn('www.example.com', worker);
  picker.activatePicker();
  const target = element({ src: 'https://cdn.ads.example/a.png' });
  pick(target);
  fireWaits();
  assert.equal(preview(), '||cdn.ads.example/a.png^$image,domain=www.example.com', 'the first row, by default');
  choose(target, '.ad-slot');
  const box = scopeBox();
  box.checked = false;
  box.listeners.get('change')();
  assert.equal(preview(), '##.ad-slot');

  release();
  await flush();
  assert.notEqual(scopeBox(), box, 'the dialog was drawn again');
  assert.equal(rows(target)[Number(checkedRow().value)].selector, '.ad-slot', 'the row that was ticked is the row that is ticked');
  assert.equal(scopeBox().checked, false, 'and the box is as it was left');
  assert.equal(preview(), '##.ad-slot');
  pressCreate();
  assert.deepEqual(saved(), ['##.ad-slot']);
  picker.deactivatePicker();
});

test('a selector the user was typing is kept too, with the caret, and gets the scope the answers give', async () => {
  const { worker, release } = heldWorker();
  const { picker, pick, pressCreate, saved } = await pickerOn('www.example.com', worker);
  picker.activatePicker();
  pick(element());
  fireWaits();
  const input = dialog().querySelector('#adblock-picker-custom');
  input.value = '.my-own';
  input.focus();
  input.setSelectionRange(3, 5);
  input.listeners.get('input')();
  assert.equal(preview(), 'www.example.com##.my-own');

  release();
  await flush();
  const redrawn = dialog().querySelector('#adblock-picker-custom');
  assert.notEqual(redrawn, input, 'the dialog was drawn again');
  assert.equal(redrawn.value, '.my-own');
  assert.equal(focused, redrawn, 'the field the user was in has the focus again');
  assert.deepEqual([redrawn.selectionStart, redrawn.selectionEnd], [3, 5]);
  assert.equal(preview(), 'example.com##.my-own');
  pressCreate();
  assert.deepEqual(saved(), ['example.com##.my-own']);
  picker.deactivatePicker();
});

test('a dialog drawn with the answers is not drawn a second time', async () => {
  // Didn't re-break: the redraw is for the dialog that opened without them.
  const { picker, pick } = await pickerOn('www.example.com');
  picker.activatePicker();
  await flush();
  const target = element({ src: 'https://cdn.ads.example/a.png' });
  pick(target);
  await flush();
  const box = scopeBox();
  const reads = target.rectReads;
  fireWaits();
  await flush();
  assert.equal(scopeBox(), box, 'the controls are the ones that were drawn');
  assert.equal(target.rectReads, reads);
  picker.deactivatePicker();
});

test('Create never does nothing: a press that cannot save says why', async () => {
  // A block row whose host turns out to be a suffix after the row was drawn.
  // (With the redraw above this takes a table that changes its mind, which is
  // what the test arranges; the press must not be silent all the same.)
  const blocked = await pickerOn('example.test', 'absent');
  blocked.picker.pickerSuffixes().answerFrom(() => false);
  blocked.picker.activatePicker();
  blocked.pick(element({ src: 'https://co.uk/banner.png' }));
  assert.equal(preview(), '||co.uk/banner.png^$image,domain=example.test');
  blocked.picker.pickerSuffixes().answerFrom(isPublicSuffix);
  blocked.pressCreate();
  assert.deepEqual(blocked.saved(), []);
  assert.match(errorText(), /can't be blocked by a rule from the picker/);
  blocked.picker.deactivatePicker();

  // No row ticked and nothing typed.
  const empty = await pickerOn('example.test');
  empty.picker.activatePicker();
  await flush();
  empty.pick(element());
  for (const radio of dialog().querySelectorAll('input[type="radio"]')) radio.checked = false;
  empty.pressCreate();
  assert.deepEqual(empty.saved(), []);
  assert.match(errorText(), /Nothing to save/);

  // Didn't re-break: a press that can save sends the line and says nothing.
  const target = element();
  empty.pick(target);
  empty.create(target);
  assert.deepEqual(empty.saved(), ['example.test##.ad-slot']);
  assert.equal(errorText(), '');
  empty.picker.deactivatePicker();
});

test('closing the picker while a dialog waits: nothing opens afterwards', async () => {
  for (const finish of ['answer', 'timer']) {
    let release = null;
    const held = (message) => new Promise((resolve) => {
      release = () => resolve(answerSuffixQuestion(message.payload, isPublicSuffix));
    });
    const { picker, pick } = await pickerOn('www.example.com', held);
    picker.activatePicker();
    pick(element());
    picker.deactivatePicker();
    if (finish === 'answer') release();
    else fireWaits();
    await flush();
    assert.equal(dialog(), null, `after the ${finish}`);

    // Reopened at once: still nothing for the element picked before.
    picker.activatePicker();
    fireWaits();
    release();
    await flush();
    assert.equal(dialog(), null, `reopened, after the ${finish}`);
    picker.deactivatePicker();
  }
});

test('a second pick while the first waits: one dialog, for the second', async () => {
  const releases = [];
  const held = (message) => new Promise((resolve) => {
    releases.push(() => resolve(answerSuffixQuestion(message.payload, isPublicSuffix)));
  });
  const { picker, pick } = await pickerOn('example.test', held);
  picker.activatePicker();
  const first = element({ src: 'https://first.ads.example/a.png' });
  const second = element({ src: 'https://second.ads.example/b.png' });
  pick(first);
  pick(second);
  for (const release of releases) release();
  await flush();
  assert.ok(dialog());
  assert.equal(preview(), '||second.ads.example/b.png^$image,domain=example.test');
  fireWaits();
  assert.equal(preview(), '||second.ads.example/b.png^$image,domain=example.test', 'the first pick\'s timer opens nothing either');
  picker.deactivatePicker();
});

test('widening the selection to a parent that loads from a host not asked about yet waits for that answer too', async () => {
  const { picker, pick, asked } = await pickerOn('example.test');
  picker.activatePicker();
  await flush();
  const root = element({ tagName: 'MAIN', classList: ['page'] });
  const frame = element({ tagName: 'IFRAME', classList: ['ad-frame'], parentElement: root });
  frame.getAttribute = (name) => (name === 'src' ? 'https://frames.ads.example/slot.html' : null);
  const inner = element({ parentElement: frame });
  pick(inner);
  assert.equal(preview(), 'example.test##.ad-slot');

  dialog().querySelector('#adblock-picker-expand').listeners.get('click')();
  assert.deepEqual(asked().at(-1), ['frames.ads.example']);
  assert.equal(preview(), 'example.test##.ad-slot', 'the dialog shows the element it had until the answer is in');
  await flush();
  assert.equal(preview(), '||frames.ads.example/slot.html^$subdocument,domain=example.test');

  // And back down: nothing new to ask, so it is redrawn at once.
  dialog().querySelector('#adblock-picker-shrink').listeners.get('click')();
  assert.equal(preview(), 'example.test##.ad-slot');
  picker.deactivatePicker();
});

// ---------------------------------------------------------------------------
// Turns: which pick a late answer or timer belongs to
// ---------------------------------------------------------------------------

test('closed and opened again before the answer or the timer: the dialog that was waiting never opens', async () => {
  // The picker is open again when they arrive, so "is the picker open" cannot
  // be what stops them.
  for (const first of ['answer', 'timer']) {
    const { worker, release } = heldWorker();
    const { picker, pick } = await pickerOn('www.example.com', worker);
    picker.activatePicker();
    pick(element());
    picker.deactivatePicker();
    picker.activatePicker();
    if (first === 'answer') release(); else fireWaits();
    await flush();
    assert.equal(dialog(), null, `after the ${first}`);
    if (first === 'answer') fireWaits(); else release();
    await flush();
    assert.equal(dialog(), null, 'and after the other');
    picker.deactivatePicker();
  }
});

test('a pick that has nothing to wait for retires the one that is waiting', async () => {
  // The page's own answers are in; only the first element's host is held.
  const { worker, release, waiting } = heldWorker((hosts) => hosts.some((host) => host.endsWith('ads.example')));
  const { picker, pick } = await pickerOn('example.test', worker);
  picker.activatePicker();
  await flush();
  pick(element({ src: 'https://first.ads.example/a.png' }));
  assert.equal(dialog(), null);
  assert.equal(waiting(), 1);

  pick(element({ classList: ['other-slot'] }));
  const second = dialog();
  assert.ok(second, 'nothing to ask: it opens in the click\'s own task');
  assert.equal(preview(), 'example.test##.other-slot');

  release();
  fireWaits();
  await flush();
  assert.equal(live.length, 1, 'one dialog in the document');
  assert.equal(dialog(), second);
  assert.equal(preview(), 'example.test##.other-slot');
  assert.ok(!dialog().innerHTML.includes('first.ads.example'));
  picker.deactivatePicker();
});

test('the picked element stays outlined while its dialog waits', async () => {
  const { picker, pick } = await pickerOn('www.example.com', 'silent');
  picker.activatePicker();
  const target = element();
  assert.equal(mounted.get(HIGHLIGHT_ID), undefined);
  pick(target);
  assert.equal(dialog(), null);
  assert.ok(mounted.get(HIGHLIGHT_ID), 'the outline is up');
  assert.ok(target.rectReads > 0, 'and it was put around the element that was picked');
  picker.deactivatePicker();
});

test('a frame that declines the picker asks the worker nothing', async () => {
  // A broadcast ACTIVATE_PICKER reaches every frame; only the top one opens.
  const { picker, asked } = await pickerOn('frame.example');
  globalThis.window.top = {};
  try {
    picker.activatePicker();
    assert.deepEqual(asked(), []);
    assert.equal((docListeners.get('click') || new Set()).size, 0, 'it did not open either');
    // Opted in, it opens and asks as the top frame does.
    picker.activatePicker({ allowInFrame: true });
    assert.deepEqual(asked(), [['frame.example']]);
    picker.deactivatePicker();
  } finally {
    globalThis.window.top = globalThis.window;
  }
});

// ---------------------------------------------------------------------------
// Names no site can have
// ---------------------------------------------------------------------------

test('a host longer than a hostname can be is not asked about, gets no rule, and costs the page no time', async () => {
  const { picker, pick, asked } = await pickerOn('example.test');
  picker.activatePicker();
  await flush();
  // The URL parser takes these; a page can put them in a `src`. The first kept
  // the worker busy for 18.7 s and the page's own thread for seconds.
  for (const src of [`https://a${'.'.repeat(160_000)}a/x.png`, `https://${'a'.repeat(300)}.ck/x.png`, `https://${'a.'.repeat(130)}example/x.png`]) {
    const target = element({ src });
    const started = process.hrtime.bigint();
    pick(target);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(dialog(), 'nothing to ask: the dialog opens in the click\'s own task');
    assert.ok(ms < 1000, `the click took ${ms.toFixed(0)} ms for a host of ${new URL(src).hostname.length} characters`);
    assert.deepEqual(picker.generateNetworkCandidates(target), []);
    assert.equal(preview(), 'example.test##.ad-slot');
  }
  assert.deepEqual(asked(), [['example.test']], 'only the page\'s own host was ever sent');
  picker.deactivatePicker();

  // A page at such a host: nothing is asked, and no rule is scoped to it.
  const long = await pickerOn(`${'a.'.repeat(130)}example`);
  long.picker.activatePicker();
  long.pick(element());
  assert.deepEqual(long.asked(), []);
  assert.equal(scopeBox().checked, false);
  assert.match(scopeReason(), /can't scope a rule/);
  assert.equal(preview(), '##.ad-slot');
  long.picker.deactivatePicker();
});

test('a page with no host asks nothing, whatever is picked on it', async () => {
  const { picker, pick, asked } = await pickerOn('');
  picker.activatePicker();
  pick(element({ src: 'https://cdn.ads.example/a.png' }));
  assert.ok(dialog());
  assert.deepEqual(asked(), [], 'no rule can be scoped and no request blocked from such a page: no answer could matter');
  assert.equal(preview(), '##.ad-slot');
  picker.deactivatePicker();
});

test('the answer store is made when the picker first needs it, not when the module is loaded', async () => {
  // This module is evaluated in every frame of every site. The store is two
  // Maps and a handful of closures: small, and multiplied by every frame.
  const RealMap = globalThis.Map;
  let made = 0;
  globalThis.Map = class extends RealMap {
    constructor(...args) { super(...args); made += 1; }
  };
  try {
    const picker = await import(`./element-picker.js?suffixes=${++instance}`);
    assert.equal(made, 0, 'loading the picker makes no store');
    const store = picker.pickerSuffixes();
    assert.equal(made, 2, 'the first use does');
    assert.equal(picker.pickerSuffixes(), store, 'and later uses get the same one');
    assert.equal(made, 2);
  } finally {
    globalThis.Map = RealMap;
  }
});

// ---------------------------------------------------------------------------
// Whatever a user and a worker do, in whatever order
// ---------------------------------------------------------------------------

// About half of what the seeded walk below reaches, so that a change which
// empties it (an action that no longer does anything) is noticed.
const WALK_FLOOR = { steps: 3000, dialogs: 600, openedByTimer: 15, sent: 60 };

test('a random walk over opening, picking, widening, closing, answers, failures and timers keeps the picker whole', async () => {
  // Seeded, so a failure reproduces. After every step: nothing thrown and
  // nothing left unhandled; never two dialogs; none while the picker is
  // closed; a dialog that is not waiting for anything shows the element the
  // picker holds; and a press on Create either sends the line the dialog is
  // showing or says why not.
  let seed = 0x20270101;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const oneOf = (list) => list[Math.floor(rnd() * list.length)];
  const errors = [];
  const onUnhandled = (reason) => errors.push(`unhandled: ${reason?.message ?? reason}`);
  process.on('unhandledRejection', onUnhandled);

  const counts = { steps: 0, dialogs: 0, openedByTimer: 0, presses: 0, sent: 0, refused: 0 };
  const violations = [];
  try {
    for (const site of ['www.example.com', 'example.test', 'github.io', 'www.co.uk', 'www.ck']) {
      for (const mode of ['prompt', 'erratic']) {
        const pending = [];
        const worker = (message) => {
          const answer = () => answerSuffixQuestion(message.payload, isPublicSuffix);
          const kind = mode === 'prompt' ? 'now' : oneOf(['now', 'hold', 'hold', 'fail', 'never', 'garbage']);
          if (kind === 'now') return Promise.resolve(answer());
          if (kind === 'fail') return Promise.reject(new Error('Could not establish connection.'));
          if (kind === 'garbage') return Promise.resolve({ answers: ['x'] });
          if (kind === 'never') return new Promise(() => {});
          return new Promise((resolve, reject) => {
            pending.push({ resolve: () => resolve(answer()), reject: () => reject(new Error('The message port closed before a response was received.')) });
          });
        };
        const env = await pickerOn(site, worker);
        const { picker } = env;
        for (let sequence = 0; sequence < 60 && violations.length === 0; sequence++) {
          mounted.clear(); live = []; timers = []; matches = new Map();
          // Half the walks start with the picker open, or most steps would be
          // spent on a picker nobody opened.
          let open = rnd() < 0.5;
          if (open) picker.activatePicker();
          let held = null;       // the element the picker holds
          const below = [];      // what Shrink goes back to
          const trail = [];
          let serial = 0;
          const fresh = () => {
            serial += 1;
            const host = () => oneOf(['co.uk', 'github.io', 's3.amazonaws.com', `r${Math.floor(rnd() * 1e6)}.ads.example`, 'cdn.ads.example']);
            const grand = element({ tagName: 'SECTION', classList: [`g${sequence}x${serial}`] });
            const parent = element({ classList: [`p${sequence}x${serial}`], parentElement: grand, src: rnd() < 0.5 ? `https://${host()}/bg.png` : null });
            return element({ classList: [`e${sequence}x${serial}`], parentElement: parent, src: rnd() < 0.7 ? `https://${host()}/a.png` : null });
          };
          const steps = 4 + Math.floor(rnd() * 14);
          for (let step = 0; step < steps; step++) {
            counts.steps += 1;
            const action = oneOf(['open', 'open', 'pick', 'pick', 'pick', 'pick', 'pick', 'close', 'expand', 'expand', 'shrink',
              'answer', 'answer', 'fail', 'timer', 'timer', 'timer', 'create', 'create', 'create', 'cancel', 'esc', 'idle']);
            trail.push(action);
            let pressed = null;
            try {
              if (action === 'open') { picker.activatePicker(); open = true; }
              else if (action === 'close') { picker.deactivatePicker(); open = false; held = null; below.length = 0; }
              else if (action === 'esc') {
                for (const fn of docListeners.get('keydown') || []) fn({ type: 'keydown', key: 'Escape', target: { closest: () => null }, preventDefault() {}, stopPropagation() {} });
                open = false; held = null; below.length = 0;
              } else if (action === 'pick' && open) { held = fresh(); below.length = 0; env.pick(held); }
              else if (action === 'expand' && dialog() && held?.parentElement) {
                dialog().querySelector('#adblock-picker-expand').listeners.get('click')?.();
                below.push(held); held = held.parentElement;
              } else if (action === 'shrink' && dialog() && below.length > 0) {
                dialog().querySelector('#adblock-picker-shrink').listeners.get('click')?.();
                held = below.pop();
              } else if (action === 'cancel' && dialog()) {
                dialog().querySelector('#adblock-picker-cancel').listeners.get('click')?.();
                open = false; held = null; below.length = 0;
              } else if (action === 'answer') pending.splice(0).forEach((reply) => reply.resolve());
              else if (action === 'fail') pending.splice(0).forEach((reply) => reply.reject());
              else if (action === 'timer') {
                const before = live.length;
                fireWaits();
                if (live.length > before) counts.openedByTimer += 1;
              } else if (action === 'create' && dialog() && dialog().innerHTML) {
                dialog().querySelector('.adblock-picker-footer').children.length = 0;
                pressed = { showing: preview(), before: env.saved().length };
                env.pressCreate();
                counts.presses += 1;
              }
              await flush();
            } catch (err) {
              errors.push(`thrown by ${action}: ${err.stack.split('\n').slice(0, 3).join(' | ')}`);
            }

            const problems = errors.splice(0);
            if (live.length > 1) problems.push(`${live.length} dialogs in the document`);
            if (!open && live.length > 0) problems.push('a dialog is up while the picker is closed');
            if (live.length === 1) {
              counts.dialogs += 1;
              const html = dialog().innerHTML;
              const settled = pendingWaits().length === 0 && pending.length === 0;
              if (held && html && settled && !html.includes(held.classList[0])) problems.push(`the dialog does not show the element held (${held.classList[0]})`);
            }
            if (pressed) {
              const sent = env.saved().slice(pressed.before);
              if (sent.length === 1 && sent[0] === pressed.showing) counts.sent += 1;
              else if (sent.length === 0 && errorText() !== '') counts.refused += 1;
              else problems.push(`Create sent ${JSON.stringify(sent)} while the dialog showed ${JSON.stringify(pressed.showing)} and said ${JSON.stringify(errorText())}`);
            }
            if (problems.length > 0) {
              violations.push(`on ${site}, worker ${mode}, after [${trail.join(', ')}]:\n   ${problems.join('\n   ')}`);
              break;
            }
          }
          picker.deactivatePicker();
          pending.splice(0).forEach((reply) => reply.resolve());
          await flush();
          errors.splice(0);
        }
      }
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(violations, []);
  // The walk has to have been somewhere.
  if (process.env.NULLIFY_WALK_PRINT === '1') console.log(JSON.stringify(counts));
  assert.ok(counts.steps > WALK_FLOOR.steps, JSON.stringify(counts));
  assert.ok(counts.dialogs > WALK_FLOOR.dialogs, JSON.stringify(counts));
  assert.ok(counts.openedByTimer > WALK_FLOOR.openedByTimer, JSON.stringify(counts));
  assert.ok(counts.sent > WALK_FLOOR.sent && counts.presses >= counts.sent + counts.refused, JSON.stringify(counts));
});
