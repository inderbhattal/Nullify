/**
 * `trusted-edit-inbound-object` / `edit-inbound-object` and
 * `trusted-prevent-dom-bypass` — the two scriptlets uBO's current YouTube
 * rules name that had no implementation here (docs/REVIEW-2026-12.md S2, Y10).
 * Semantics follow uBO's `editInboundObjectFn` and `trustedPreventDomBypass`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = globalThis;

// --- minimal DOM for the bypass scriptlet ----------------------------------
class Element { querySelectorAll() { return this.nested || []; } }
class HTMLElement extends Element {}
class DocumentFragment { querySelectorAll() { return this.nested || []; } }
class Node { appendChild(child) { Node.inserted.push(child); return child; } }
Node.inserted = [];
Object.assign(globalThis, { Element, HTMLElement, DocumentFragment, Node });
globalThis.location = { href: 'https://www.example.test/page' };

/** A fake same-origin frame window carrying its own pristine natives. */
function makeFrame({ href = 'about:blank', crossOrigin = false } = {}) {
  const pristine = { fetch() { return 'pristine fetch'; }, JSON: { parse() { return 'pristine parse'; } } };
  const win = {
    ...pristine,
    toString: () => '[object Window]',
    location: crossOrigin
      ? { get href() { throw new Error('cross-origin'); } }
      : { href },
  };
  const frame = new HTMLElement();
  frame.contentWindow = win;
  return { frame, win, pristine };
}

const { editInboundObject, trustedEditInboundObject } = await import('./edit-inbound-object.js');
const { trustedPreventDomBypass } = await import('./trusted-prevent-dom-bypass.js');
const { SCRIPTLETS, isTrustedScriptlet } = await import('./index.js').catch(() => ({}));

// ---------------------------------------------------------------------------
// trusted-edit-inbound-object
// ---------------------------------------------------------------------------

/** A fresh method to intercept, reachable by chain from the global object. */
let seq = 0;
function makeTarget() {
  const name = `__inbound${seq += 1}`;
  const seen = [];
  globalThis[name] = { send(...args) { seen.push(args); return args.length; } };
  return { chain: `${name}.send`, call: (...args) => globalThis[name].send(...args), seen };
}

test('edit-inbound: the method receives an edited clone; the caller\'s object is untouched', () => {
  const t = makeTarget();
  // One of uBO's shipped YouTube queries, verbatim.
  trustedEditInboundObject(t.chain, '0',
    '[?.attestationRequest][?.context.client.userAgent*="oaeb"]+={"params":"oAEBogYBLg"}');

  const mine = { attestationRequest: {}, context: { client: { userAgent: 'x oaeb y' } } };
  const snapshot = JSON.stringify(mine);
  assert.equal(t.call(mine, 'second'), 2, 'the return value is the real method\'s');

  assert.equal(t.seen[0][0].params, 'oAEBogYBLg');
  assert.notEqual(t.seen[0][0], mine, 'a clone is passed on');
  assert.equal(JSON.stringify(mine), snapshot, 'the page\'s own object must not change');
  assert.equal(t.seen[0][1], 'second', 'other arguments pass through');
});

test('edit-inbound: a payload the query does not select is passed through by identity', () => {
  const t = makeTarget();
  trustedEditInboundObject(t.chain, '0', '[?.attestationRequest]+={"params":"x"}');

  const other = { unrelated: true };
  t.call(other);
  t.call('a string');
  t.call(null);
  t.call();
  assert.equal(t.seen[0][0], other, 'no clone, no edit: the very same object');
  assert.deepEqual(t.seen.slice(1), [['a string'], [null], []]);
});

test('edit-inbound: `=repl()` rewrites a string leaf (uBO\'s referer rule)', () => {
  const t = makeTarget();
  trustedEditInboundObject(t.chain, '0',
    '[?.attestationRequest].playbackContext.contentPlaybackContext.referer=repl({"regex":"(?:#reloadxhr)?$","replacement":"#reloadxhr"})');
  t.call({ attestationRequest: {}, playbackContext: { contentPlaybackContext: { referer: 'https://y/watch' } } });
  assert.equal(t.seen[0][0].playbackContext.contentPlaybackContext.referer, 'https://y/watch#reloadxhr');
});

test('edit-inbound: a negative position counts from the last argument', () => {
  const t = makeTarget();
  trustedEditInboundObject(t.chain, '-1', '[?.tag]+={"edited":true}');
  t.call('first', { tag: 1 });
  t.call({ tag: 1 }, 'last');
  assert.equal(t.seen[0][1].edited, true);
  assert.equal(t.seen[1][0].edited, undefined, 'only the addressed argument is considered');
});

test('edit-inbound: an argument that cannot be cloned is passed through, and nothing throws', () => {
  const t = makeTarget();
  trustedEditInboundObject(t.chain, '0', '[?.tag]+={"edited":true}');
  const withFn = { tag: 1, cb() {} }; // structuredClone refuses functions
  assert.doesNotThrow(() => t.call(withFn));
  assert.equal(t.seen[0][0], withFn);
});

test('edit-inbound: intercepting JSON.stringify does not recurse into itself', () => {
  const original = JSON.stringify;
  try {
    trustedEditInboundObject('JSON.stringify', '0', '[?.attestationRequest]+={"params":"p"}');
    assert.equal(JSON.stringify({ attestationRequest: {} }), '{"attestationRequest":{},"params":"p"}');
    assert.equal(JSON.stringify({ a: 1 }), '{"a":1}');
    assert.equal(JSON.stringify([1, 2], null, 1), '[\n 1,\n 2\n]', 'replacer/indent arguments still work');
  } finally {
    JSON.stringify = original;
  }
});

test('edit-inbound: the untrusted form may remove but never write', () => {
  const removing = makeTarget();
  editInboundObject(removing.chain, '0', '.ads');
  removing.call({ ads: [1], keep: 2 });
  assert.deepEqual(removing.seen[0][0], { keep: 2 });

  const writing = makeTarget();
  const before = globalThis[writing.chain.split('.')[0]].send;
  editInboundObject(writing.chain, '0', '[?.tag]+={"injected":true}');
  assert.equal(globalThis[writing.chain.split('.')[0]].send, before, 'a value-writing query installs nothing untrusted');
});

test('edit-inbound: a malformed query, a bad position or a missing method installs nothing', () => {
  const t = makeTarget();
  const owner = globalThis[t.chain.split('.')[0]];
  const before = owner.send;
  trustedEditInboundObject(t.chain, 'x', '[?.tag]+={"a":1}');
  trustedEditInboundObject(t.chain, '0', '[?.tag');
  trustedEditInboundObject('', '0', 'a');
  assert.doesNotThrow(() => trustedEditInboundObject('__noSuchRoot.deep.method', '0', 'a'));
  assert.equal(owner.send, before);
});

// ---------------------------------------------------------------------------
// trusted-prevent-dom-bypass
// ---------------------------------------------------------------------------

test('dom-bypass: a blank frame inserted into the page gets this window\'s methods', () => {
  globalThis.fetch = function patchedFetch() { return 'patched fetch'; };
  trustedPreventDomBypass('Node.prototype.appendChild', 'fetch JSON.parse');

  const { frame, win } = makeFrame();
  const returned = new Node().appendChild(frame);
  assert.equal(returned, frame, 'the insertion itself is untouched');

  // Prior to this scriptlet a page read pristine copies straight off the frame.
  assert.equal(win.fetch, globalThis.fetch);
  assert.equal(win.JSON.parse, JSON.parse);
});

test('dom-bypass: frames nested in an inserted subtree or fragment are covered', () => {
  const inside = makeFrame();
  const wrapper = new HTMLElement();
  wrapper.nested = [inside.frame];
  new Node().appendChild(wrapper);
  assert.equal(inside.win.fetch, globalThis.fetch);

  const inFragment = makeFrame();
  const fragment = new DocumentFragment();
  fragment.nested = [inFragment.frame];
  new Node().appendChild(fragment);
  assert.equal(inFragment.win.fetch, globalThis.fetch);
});

test('dom-bypass: a cross-origin frame, or a real same-origin page, is left alone', () => {
  const cross = makeFrame({ crossOrigin: true });
  assert.doesNotThrow(() => new Node().appendChild(cross.frame));
  assert.equal(cross.win.fetch, cross.pristine.fetch);

  const realPage = makeFrame({ href: 'https://www.example.test/other-page' });
  new Node().appendChild(realPage.frame);
  assert.equal(realPage.win.fetch, realPage.pristine.fetch);

  const sameDoc = makeFrame({ href: globalThis.location.href });
  new Node().appendChild(sameDoc.frame);
  assert.equal(sameDoc.win.fetch, globalThis.fetch, 'a frame showing this very URL is scriptable');
});

test('dom-bypass: non-element arguments pass straight through', () => {
  const text = { nodeType: 3 };
  assert.equal(new Node().appendChild(text), text);
});

test('dom-bypass: with no property list, contentWindow answers with this window while same-origin', () => {
  class Host { insert(child) { return child; } }
  globalThis.__BypassHost = Host;
  trustedPreventDomBypass('__BypassHost.prototype.insert');

  const { frame, win } = makeFrame();
  new Host().insert(frame);
  assert.equal(frame.contentWindow, globalThis);

  // The frame navigates cross-origin: the real window is handed back.
  Object.defineProperty(win, 'location', { value: { get href() { throw new Error('cross-origin'); } } });
  assert.equal(frame.contentWindow, win);
});

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

test('both scriptlets are registered, and only trusted lists may invoke the trusted ones', async () => {
  const source = await (await import('node:fs/promises')).readFile(new URL('./registry.js', import.meta.url), 'utf8');
  for (const name of ['edit-inbound-object', 'trusted-edit-inbound-object', 'trusted-prevent-dom-bypass']) {
    assert.match(source, new RegExp(`\\['${name}',`), `${name} must be a registry key`);
  }
  const worker = await (await import('node:fs/promises'))
    .readFile(new URL('../background/service-worker.js', import.meta.url), 'utf8');
  for (const file of [source, worker]) {
    assert.match(file, /'trusted-edit-inbound-object', 'trusted-prevent-dom-bypass'/,
      'both trust tables must list the two trusted names');
  }
  void SCRIPTLETS; void isTrustedScriptlet;
});
