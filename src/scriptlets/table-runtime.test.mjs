/**
 * table-runtime.js — what a scriptlet table runs in the page (flag
 * `docStartScriptlets`): take the data out of the hand-off, look the frame's
 * hostname up in it, and announce the result to the boot.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeDocument, makeWorld, otherWindow, settle } from '../../tests/helpers/fake-worlds.mjs';
import {
  GREETING, ROLE_BOOT, ROLE_TABLE, TABLE_CLEANUP_SOURCE, TABLE_HANDOFF,
  encodeScriptletSpec, encodeScriptletSpecs, partnerName, tableDataSource,
} from '../shared/scriptlet-channel.js';
import { announceTable, lookupPayload, startTable, takeHandoff } from './table-runtime.js';

const rawListen = (doc, type, fn) => EventTarget.prototype.addEventListener.call(doc, type, fn);
const rawDispatch = (doc, event) => EventTarget.prototype.dispatchEvent.call(doc, event);

const spec = (name, ...args) => ({ name, args });
const S = [spec('aopr', '_sp_'), spec('set-constant', 'ads', 'false'), spec('noeval'), spec('nostif', 'ad"s', '100')];
const table = (hosts) => ({ s: S.map(encodeScriptletSpec), h: hosts });
const found = (tbl, host) => {
  const payload = lookupPayload(tbl, host);
  return payload === '' ? [] : JSON.parse(payload).map(([name]) => name);
};

// ---------------------------------------------------------------------------
// The lookup
// ---------------------------------------------------------------------------

test('a plain key applies to its host and every host below it, and to nothing beside it', () => {
  const tbl = table({ 'example.com': [0], 'shop.example.com': [1] });
  assert.deepEqual(found(tbl, 'example.com'), ['aopr']);
  assert.deepEqual(found(tbl, 'www.example.com'), ['aopr']);
  assert.deepEqual(found(tbl, 'shop.example.com'), ['aopr', 'set-constant']);
  assert.deepEqual(found(tbl, 'a.b.shop.example.com'), ['aopr', 'set-constant']);
  assert.deepEqual(found(tbl, 'notexample.com'), []);
  assert.deepEqual(found(tbl, 'example.com.evil.test'), []);
  assert.deepEqual(found(tbl, 'com'), []);
});

test('an = key applies to exactly that host: a public suffix\'s rules do not reach the sites below it', () => {
  const tbl = table({ '=github.io': [0], 'user.github.io': [1] });
  assert.deepEqual(found(tbl, 'github.io'), ['aopr']);
  assert.deepEqual(found(tbl, 'user.github.io'), ['set-constant']);
  assert.deepEqual(found(tbl, 'other.github.io'), []);
});

test('a * key applies everywhere', () => {
  const tbl = table({ '*': [2], 'example.com': [0] });
  assert.deepEqual(found(tbl, 'example.com'), ['aopr', 'noeval']);
  assert.deepEqual(found(tbl, 'anything.test'), ['noeval']);
  assert.deepEqual(found(tbl, 'localhost'), ['noeval']);
});

test('an entry is left out on the hosts it is excluded on, and below them', () => {
  const tbl = table({ 'example.com': [[0, 'music.example.com', 'tv.example.com'], 1], '*': [[2, 'example.com']] });
  assert.deepEqual(found(tbl, 'example.com'), ['aopr', 'set-constant']);
  assert.deepEqual(found(tbl, 'music.example.com'), ['set-constant']);
  assert.deepEqual(found(tbl, 'live.tv.example.com'), ['set-constant']);
  assert.deepEqual(found(tbl, 'xmusic.example.com'), ['aopr', 'set-constant'], 'a label boundary, not a string suffix');
  assert.deepEqual(found(tbl, 'other.test'), ['noeval']);
});

test('a spec reached through two keys, or excluded through one of them only, comes out once', () => {
  const tbl = table({ 'example.com': [0, [1, 'a.example.com']], 'a.example.com': [0, 1] });
  assert.deepEqual(found(tbl, 'a.example.com'), ['aopr', 'set-constant'],
    'excluded under the parent\'s entry, present through its own');
  assert.deepEqual(found(tbl, 'b.example.com'), ['aopr', 'set-constant']);
});

test('specs come out in compiled order, whichever key they were found under', () => {
  const tbl = table({ 'a.example.com': [3, 1], 'example.com': [2, 0] });
  assert.deepEqual(found(tbl, 'a.example.com'), ['aopr', 'set-constant', 'noeval', 'nostif']);
});

test('the hostname is read the way the worker reads it: lower case, no dot at either end', () => {
  const tbl = table({ 'example.com': [0] });
  assert.deepEqual(found(tbl, 'WWW.Example.COM'), ['aopr']);
  assert.deepEqual(found(tbl, 'www.example.com.'), ['aopr']);
  assert.deepEqual(found(tbl, ''), []);
  assert.deepEqual(found(tbl, undefined), []);
});

test('the payload is string-identical to what the worker sends for the same rules', () => {
  const tbl = table({ 'example.com': [0, 1, 2, 3] });
  assert.equal(lookupPayload(tbl, 'example.com'), encodeScriptletSpecs(S),
    'so the dispatcher\'s double-execution key is the same whichever path delivers a rule');
});

test('a hostname that is also a property of every object finds nothing it was not given', () => {
  const tbl = table({ 'example.com': [0] });
  for (const host of ['constructor', 'tostring', '__proto__', 'hasownproperty', 'valueof.example.org']) {
    assert.deepEqual(found(tbl, host), [], host);
  }
  assert.deepEqual(found(table(JSON.parse('{"__proto__":[0],"constructor":[1]}')), 'constructor'), ['set-constant']);
});

test('a table that is not a table yields nothing and throws nothing', () => {
  for (const bad of [null, 7, 'x', [], {}, { s: [] }, { h: {} }, { s: 'x', h: {} }, { s: [], h: 7 },
    { s: [7], h: { 'example.com': [0] } }, { s: ['[]'], h: { 'example.com': 'x' } },
    { s: ['["a",[]]'], h: { 'example.com': [-1, 9, 'x', null, {}, [null], [0, 7]] } }]) {
    assert.doesNotThrow(() => lookupPayload(bad, 'example.com'));
  }
  assert.equal(lookupPayload({ s: ['["a",[]]'], h: { 'example.com': [-1, 9, 'x', [0, 7]] } }, 'example.com'), '[["a",[]]]',
    'a bad entry is skipped; a good one beside it still counts');
});

// ---------------------------------------------------------------------------
// The hand-off
// ---------------------------------------------------------------------------

function pageWorld(hostname = 'example.com') {
  const page = makeDocument();
  const world = makeWorld(page); // a top-level window; a copy of it would not be its own `top`
  world.location = { hostname };
  return { page, world };
}

const park = (world, json) => new Function('self', tableDataSource(json))(world);
const cleanUp = (world) => new Function('self', TABLE_CLEANUP_SOURCE)(world);

test('the data source parks the table out of sight, and the runtime takes it away before anything else', () => {
  const { world } = pageWorld();
  const json = JSON.stringify(table({ 'example.com': [0] }));
  park(world, json);

  const desc = Object.getOwnPropertyDescriptor(world, TABLE_HANDOFF);
  assert.equal(desc.value, json);
  assert.equal(desc.enumerable, false, 'not in a for-in or Object.keys of the global');
  assert.equal(desc.configurable, true, 'so it can be removed');

  assert.equal(takeHandoff(world), json);
  assert.equal(TABLE_HANDOFF in world, false);
  assert.equal(takeHandoff(world), null, 'nothing to take twice');
});

test('the cleanup source removes a hand-off the runtime never took, and is harmless otherwise', () => {
  const { world } = pageWorld();
  park(world, '{}');
  cleanUp(world);
  assert.equal(TABLE_HANDOFF in world, false);
  assert.doesNotThrow(() => cleanUp(world));
  assert.doesNotThrow(() => cleanUp(Object.freeze({})));
  assert.doesNotThrow(() => park(Object.freeze({}), '{}'), 'a global that refuses the property costs the table, not the page');
});

test('the generated sources name nothing and survive any table text', () => {
  const awkward = JSON.stringify({ s: ['["x",["\u2028</script>\\\\\\"\'`${1}"]]'], h: { 'example.com': [0] } });
  const { world } = pageWorld();
  park(world, awkward);
  assert.equal(world[TABLE_HANDOFF], awkward, 'the text arrives exactly as compiled');
  for (const source of [tableDataSource(awkward).replace(JSON.stringify(awkward), '""'), TABLE_CLEANUP_SOURCE]) {
    assert.doesNotMatch(source, /nullify|adblock|ublock|\bubo\b|scriptlet|table/i);
  }
});

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

test('a frame the table has nothing for hears nothing from it: no greeting, no listener, no global', () => {
  const { page, world } = pageWorld('unrelated.test');
  park(world, JSON.stringify(table({ 'example.com': [0] })));
  const before = Reflect.ownKeys(world).filter((key) => key !== TABLE_HANDOFF);

  startTable(world);

  assert.equal(page.dispatched.length, 0);
  assert.deepEqual(page.listenedTypes(), []);
  assert.equal(page.observerCount(), 0);
  assert.deepEqual(Reflect.ownKeys(world), before, 'the hand-off is gone and nothing took its place');
});

test('with a boot already listening the table greets as a table and delivers at once', () => {
  const { page, world } = pageWorld('www.example.com');
  const received = [];
  rawListen(page.doc, GREETING, (event) => {
    const name = partnerName(event.detail, ROLE_TABLE);
    if (name === null) return;
    rawListen(page.doc, name, (delivery) => received.push(delivery.detail));
    event.preventDefault();
  });
  park(world, JSON.stringify(table({ 'example.com': [0, 2] })));

  startTable(world);

  assert.deepEqual(received, ['[["aopr",["_sp_"]],["noeval",[]]]']);
  assert.deepEqual(page.listenedTypes(), [], 'done: it listens for nothing');
  assert.equal(page.observerCount(), 0);
  assert.equal(page.dispatched.length, 2, 'one greeting, one delivery');
  assert.equal(page.dispatched[1].cancelable, true);
  assert.equal(typeof page.dispatched[1].detail, 'string');
});

test('a table that loads before the boot waits for its greeting, then greets again and delivers', async () => {
  const { page, world } = pageWorld();
  park(world, JSON.stringify(table({ 'example.com': [0] })));
  startTable(world);
  assert.deepEqual(page.listenedTypes(), [GREETING], 'waiting, bounded by the first mutation');
  assert.equal(page.observerCount(), 1);
  assert.equal(page.dispatched.length, 1);

  // Another table, a relay: not its business.
  rawDispatch(page.doc, new CustomEvent(GREETING, { detail: `r:${'a1'.repeat(16)}`, cancelable: true }));
  rawDispatch(page.doc, new CustomEvent(GREETING, { detail: `t:${'a1'.repeat(16)}`, cancelable: true }));
  assert.equal(page.dispatched.length, 1, 'nothing was said in reply');

  // The boot loads: it listens, then greets.
  const received = [];
  rawListen(page.doc, GREETING, (event) => {
    const name = partnerName(event.detail, ROLE_TABLE);
    if (name === null) return;
    rawListen(page.doc, name, (delivery) => received.push(delivery.detail));
    event.preventDefault();
  });
  rawDispatch(page.doc, new CustomEvent(GREETING, { detail: `${ROLE_BOOT}:${'b2'.repeat(16)}`, cancelable: true }));

  assert.deepEqual(received, ['[["aopr",["_sp_"]]]']);
  assert.deepEqual(page.listenedTypes(), []);
  assert.equal(page.observerCount(), 0);
  await settle();
});

test('no boot: the table gives up at the first DOM mutation and is deaf to the page', async () => {
  const { page, world } = pageWorld();
  park(world, JSON.stringify(table({ 'example.com': [0] })));
  startTable(world);

  page.mutate(); // the parser inserts <head>
  await settle();

  assert.deepEqual(page.listenedTypes(), []);
  assert.equal(page.observerCount(), 0);
  const before = page.dispatched.length;
  // The page's first script pretends to be a boot.
  assert.equal(rawDispatch(page.doc, new CustomEvent(GREETING, { detail: `${ROLE_BOOT}:${'f0'.repeat(16)}`, cancelable: true })), true);
  assert.equal(page.dispatched.length, before, 'no greeting in reply, and no delivery');
});

test('without a MutationObserver a table that finds no boot does not wait', () => {
  const { page, world } = pageWorld();
  world.MutationObserver = undefined;
  park(world, JSON.stringify(table({ 'example.com': [0] })));
  startTable(world);
  assert.deepEqual(page.listenedTypes(), []);
});

test('a waiting table uses only what it captured: the page cannot stop or watch the delivery', () => {
  const { page, world } = pageWorld();
  announceTable(world, '[["aopr",["_sp_"]]]');

  const seen = [];
  const spy = (name) => function replaced(...args) {
    seen.push([name, this, args]);
    throw new Error(`page-controlled ${name}`);
  };
  world.EventTarget.prototype.addEventListener = spy('addEventListener');
  world.EventTarget.prototype.removeEventListener = spy('removeEventListener');
  world.EventTarget.prototype.dispatchEvent = spy('dispatchEvent');
  Object.defineProperty(world.CustomEvent.prototype, 'detail', { get: spy('detail') });
  const RealCustomEvent = world.CustomEvent;
  world.CustomEvent = spy('CustomEvent');
  world.MutationObserver = spy('MutationObserver');

  // The boot, which reads with what it captured before the page replaced it.
  const detailOf = (event) => Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail').get.call(event);
  const received = [];
  rawListen(page.doc, GREETING, (event) => {
    const name = partnerName(detailOf(event), ROLE_TABLE);
    if (name === null) return;
    rawListen(page.doc, name, (delivery) => received.push(detailOf(delivery)));
    Event.prototype.preventDefault.call(event);
  });
  const real = Reflect.apply;
  Reflect.apply = spy('Reflect.apply');
  try {
    rawDispatch(page.doc, new CustomEvent(GREETING, { detail: `${ROLE_BOOT}:${'b2'.repeat(16)}`, cancelable: true }));
  } finally {
    Reflect.apply = real;
  }

  assert.deepEqual(received, ['[["aopr",["_sp_"]]]']);
  assert.deepEqual(seen.map(([name]) => name), []);
  assert.ok(RealCustomEvent);
});

test('text that is not a table, or a world that cannot be read, costs the frame its table and nothing else', () => {
  for (const text of ['not json', '7', 'null', '{"s":1}', '']) {
    const { page, world } = pageWorld();
    park(world, text);
    assert.doesNotThrow(() => startTable(world), text);
    assert.equal(TABLE_HANDOFF in world, false, 'the hand-off is removed whatever it held');
    assert.equal(page.dispatched.length, 0);
  }
  assert.doesNotThrow(() => startTable({}), 'no hand-off at all');
  const { page, world } = pageWorld();
  park(world, JSON.stringify(table({ 'example.com': [0] })));
  world.crypto = { getRandomValues() { throw new Error('no entropy'); } };
  assert.doesNotThrow(() => startTable(world));
  assert.deepEqual(page.listenedTypes(), [], 'without a name there is no greeting');
  Object.defineProperty(world, 'location', { get() { throw new Error('no location'); } });
  park(world, JSON.stringify(table({ 'example.com': [0] })));
  assert.doesNotThrow(() => startTable(world));
});

// ---------------------------------------------------------------------------
// Documents the path does not serve: frames, and windows that may be prepared
// ---------------------------------------------------------------------------

test('in a frame, and in a window another same-origin window could have prepared, a table takes its data away and says nothing', () => {
  for (const place of [
    (world) => { world.top = world; world.parent = world; world.opener = otherWindow({ sameOrigin: true }); },
    (world) => { world.opener = null; world.top = otherWindow({ sameOrigin: true, children: [world] }); },
    (world) => { world.opener = null; world.top = otherWindow({ sameOrigin: false, children: [world, otherWindow({ sameOrigin: true })] }); },
    // A frame nobody could have prepared is not served either: a registration
    // left by a build that registered every frame must find this file inert.
    (world) => { world.opener = null; world.top = otherWindow({ sameOrigin: false, children: [world] }); },
    (world) => { world.top = world; world.parent = world; world.opener = null; world.document.prerendering = true; },
  ]) {
    const { page, world } = pageWorld('www.example.com');
    place(world);
    // Whatever is listening on the fixed name there, it is not to be trusted.
    const heard = [];
    rawListen(page.doc, GREETING, (event) => { heard.push(event.detail); event.preventDefault(); });
    park(world, JSON.stringify(table({ 'example.com': [0, 2] })));

    startTable(world);

    assert.equal(TABLE_HANDOFF in world, false, 'the hand-off is removed all the same');
    assert.deepEqual(heard, [], 'no greeting: nothing can pose as the boot and take the specs');
    assert.equal(page.dispatched.length, 0);
    assert.deepEqual(page.listenedTypes(), []);
    assert.equal(page.observerCount(), 0);
  }
});
