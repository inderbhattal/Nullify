/**
 * boot-channel.js — the MAIN-world end of the document-start channel (flag
 * `docStartScriptlets`).
 *
 * The boot runs in the page's own world before any page script. These tests
 * drive it alone, against a scripted partner: what it leaves behind, how long
 * it waits for a relay that never comes, and what a page can do to it once the
 * page's scripts are running. The real relay is exercised against it in
 * src/content/relay-channel.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeDocument, makeWorld, settle } from '../../tests/helpers/fake-worlds.mjs';
import { GREETING, ROLE_BOOT, ROLE_RELAY, partnerName } from '../shared/scriptlet-channel.js';
import { startBoot } from './boot-channel.js';

globalThis.window = globalThis;

const HEX_NAME = 'a1'.repeat(16);
const OTHER_NAME = 'b2'.repeat(16);

// What a page (or a scripted partner) does is done with the platform's own
// methods, so the document's bookkeeping only ever counts the boot's listeners.
const rawListen = (doc, type, fn) => EventTarget.prototype.addEventListener.call(doc, type, fn);
const rawDispatch = (doc, event) => EventTarget.prototype.dispatchEvent.call(doc, event);
const greeting = (role, name) => new CustomEvent(GREETING, { detail: `${role}:${name}`, cancelable: true });
const delivery = (name, detail) => new CustomEvent(name, { detail, cancelable: true });
const payload = (...specs) => JSON.stringify(specs);

function boot(page, world = makeWorld(page)) {
  const ran = [];
  startBoot(world, (name, args) => { ran.push([name, args]); });
  return { world, ran };
}

/** A relay that ran first: it is listening, and takes the boot's greeting. */
function relayAlreadyListening(page) {
  const heard = [];
  rawListen(page.doc, GREETING, (event) => {
    const name = partnerName(event.detail, ROLE_BOOT);
    if (name === null) return;
    heard.push(name);
    event.preventDefault();
  });
  return heard;
}

test('the boot greets once at load and adds nothing to the global', () => {
  const page = makeDocument();
  const world = makeWorld(page);
  const before = Reflect.ownKeys(world);

  boot(page, world);

  assert.deepEqual(Reflect.ownKeys(world), before, 'no property was added to the world\'s global');
  assert.equal(page.dispatched.length, 1);
  const [sent] = page.dispatched;
  assert.equal(sent.type, GREETING);
  assert.match(sent.detail, /^b:[0-9a-f]{32}$/, 'a string, and nothing but a role and a random name');
  assert.equal(sent.cancelable, true, 'the partner answers by cancelling it');
});

test('at load the boot changes nothing another document_start script could see', () => {
  // The YouTube shield is a MAIN-world document_start script on the same
  // pages, and Chrome documents no order between the two. Whichever runs
  // first, the boot must leave the world as it found it: no property defined,
  // no prototype method replaced, nothing added to the DOM.
  const page = makeDocument();
  const world = makeWorld(page);
  const reachable = [
    world, world.EventTarget.prototype, world.Event.prototype, world.CustomEvent.prototype,
    world.MutationObserver.prototype, EventTarget.prototype, Event.prototype, CustomEvent.prototype,
    Object.prototype, Function.prototype, Array.prototype, Map.prototype, Set.prototype, JSON, Reflect,
  ];
  const snapshot = () => reachable.map((object) =>
    Reflect.ownKeys(object).map((key) => [key, Object.getOwnPropertyDescriptor(object, key)]));
  const before = snapshot();

  boot(page, world);

  assert.deepStrictEqual(snapshot(), before);
  // What it did do: one listener and one event, both of its own type, on the document.
  assert.deepEqual(page.listenedTypes(), [GREETING]);
  assert.deepEqual(page.dispatched.map((event) => event.type), [GREETING]);
});

test('two documents never share a name', () => {
  const names = new Set();
  for (let i = 0; i < 20; i++) {
    const page = makeDocument();
    boot(page);
    names.add(page.dispatched[0].detail);
  }
  assert.equal(names.size, 20);
});

test('relay absent: the boot stops listening at the first DOM mutation, before any page script', async () => {
  const page = makeDocument();
  const { ran } = boot(page);

  assert.deepEqual(page.listenedTypes(), [GREETING], 'waiting for a relay that may still run in this batch');
  assert.equal(page.observerCount(), 1);

  // The parser inserts <head>. The observer callback is a microtask: it runs
  // before the parser can execute the first script.
  page.mutate();
  await settle();

  assert.deepEqual(page.listenedTypes(), [], 'nothing of the boot\'s is attached any more');
  assert.equal(page.observerCount(), 0, 'and the observer is disconnected');

  // The page's first script now tries both roles.
  assert.equal(rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME)), true, 'a forged relay greeting is not answered');
  assert.equal(rawDispatch(page.doc, greeting(ROLE_BOOT, HEX_NAME)), true);
  assert.equal(rawDispatch(page.doc, delivery(HEX_NAME, payload(['set-constant', ['x', '1']]))), true,
    'and a delivery on the forged name is not taken');
  assert.deepEqual(ran, []);
});

test('relay absent: without a MutationObserver the boot does not wait at all', () => {
  const page = makeDocument();
  const world = makeWorld(page);
  world.MutationObserver = undefined;

  boot(page, world);

  assert.deepEqual(page.listenedTypes(), [], 'a wait it cannot bound is a wait it must not start');
});

test('relay first: the boot learns it was heard and listens on its own name only', () => {
  const page = makeDocument();
  const heard = relayAlreadyListening(page);

  const { ran } = boot(page);

  assert.equal(heard.length, 1);
  const own = heard[0];
  assert.deepEqual(page.listenedTypes(), [own], 'the fixed name is released the moment the two have met');
  assert.equal(page.observerCount(), 0);

  assert.equal(rawDispatch(page.doc, delivery(own, payload(['set-constant', ['x', '1']], ['noeval', []]))), false,
    'the delivery is acknowledged by cancelling it');
  assert.deepEqual(ran, [['set-constant', ['x', '1']], ['noeval', []]]);
  assert.deepEqual(page.listenedTypes(), [], 'one delivery per document: the name is released too');
});

test('relay second: the boot takes the relay\'s greeting and listens on the relay\'s name', () => {
  const page = makeDocument();
  const { ran } = boot(page);

  assert.equal(rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME)), false, 'cancelled: the relay knows it was heard');
  assert.deepEqual(page.listenedTypes(), [HEX_NAME]);
  assert.equal(page.observerCount(), 0, 'nothing left to bound');

  assert.equal(rawDispatch(page.doc, delivery(HEX_NAME, payload(['aopr', ['_sp_']]))), false);
  assert.deepEqual(ran, [['aopr', ['_sp_']]]);
});

test('once the two have met, a second greeting is ignored', () => {
  const page = makeDocument();
  const { ran } = boot(page);
  rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME));

  assert.equal(rawDispatch(page.doc, greeting(ROLE_RELAY, OTHER_NAME)), true, 'not cancelled');
  assert.deepEqual(page.listenedTypes(), [HEX_NAME], 'and the channel did not move');
  assert.equal(rawDispatch(page.doc, delivery(OTHER_NAME, payload(['noeval', []]))), true);
  assert.deepEqual(ran, []);
});

test('a greeting that is not exactly a role and a 32-hex name is ignored', () => {
  const page = makeDocument();
  boot(page);
  const shapes = [
    `${ROLE_BOOT}:${HEX_NAME}`,            // its own role
    `${ROLE_RELAY}:${HEX_NAME.slice(1)}`,  // short
    `${ROLE_RELAY}:${HEX_NAME}0`,          // long
    `${ROLE_RELAY}:${'G'.repeat(32)}`,     // not hex
    `${ROLE_RELAY}:${HEX_NAME.toUpperCase()}`,
    `${ROLE_RELAY}${HEX_NAME}:`,
    '', 7, null, { role: ROLE_RELAY, name: HEX_NAME },
  ];
  for (const detail of shapes) {
    assert.equal(rawDispatch(page.doc, new CustomEvent(GREETING, { detail, cancelable: true })), true,
      `taken: ${JSON.stringify(detail)}`);
  }
  // Not a CustomEvent at all: reading `detail` off it throws in a browser.
  assert.equal(rawDispatch(page.doc, new Event(GREETING, { cancelable: true })), true);
  assert.deepEqual(page.listenedTypes(), [GREETING], 'still waiting for a real one');
});

test('before the first mutation the first well-formed greeting wins: the bounded window', () => {
  // No page script exists in this window in a parsed document; what can reach
  // it is another same-origin window's script. Pinned so the bound stays a
  // decision: the wait ends at the first mutation and not one event later.
  const page = makeDocument();
  boot(page);
  assert.equal(rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME)), false);
});

test('a delivery that cannot be read is not acknowledged, and a good one still gets through', () => {
  const page = makeDocument();
  const { ran } = boot(page);
  rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME));

  for (const detail of [7, null, { a: 1 }, 'not json', '{"a":1}', '"text"']) {
    assert.equal(rawDispatch(page.doc, delivery(HEX_NAME, detail)), true,
      `not acknowledged, so the relay reports it undelivered: ${JSON.stringify(detail)}`);
  }
  assert.equal(rawDispatch(page.doc, new Event(HEX_NAME, { cancelable: true })), true);
  assert.deepEqual(ran, []);

  assert.equal(rawDispatch(page.doc, delivery(HEX_NAME, payload(['noeval', []]))), false);
  assert.deepEqual(ran, [['noeval', []]]);
});

test('entries that are not [name, args] are skipped; the rest still run', () => {
  const page = makeDocument();
  const { ran } = boot(page);
  rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME));

  const mixed = JSON.stringify([
    ['noeval', []], 'noeval', [7, []], ['aopr'], ['aopr', 'x'], null, { name: 'aopr', args: [] }, ['aopw', ['y']],
  ]);
  assert.equal(rawDispatch(page.doc, delivery(HEX_NAME, mixed)), false);
  assert.deepEqual(ran, [['noeval', []], ['aopw', ['y']]]);
});

test('one delivery per document: a second one is neither run nor acknowledged', () => {
  const page = makeDocument();
  const { ran } = boot(page);
  rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME));
  rawDispatch(page.doc, delivery(HEX_NAME, payload(['noeval', []])));

  assert.equal(rawDispatch(page.doc, delivery(HEX_NAME, payload(['aopr', ['x']]))), true);
  assert.deepEqual(ran, [['noeval', []]]);
});

test('a spec named twice in one delivery runs once, through the registry\'s own dedupe', async () => {
  const { createDispatcher, REGISTRY } = await import('./registry.js');
  const calls = [];
  REGISTRY.set('__test-once', (...args) => { calls.push(args); });
  try {
    const page = makeDocument();
    startBoot(makeWorld(page), createDispatcher().run);
    rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME));
    rawDispatch(page.doc, delivery(HEX_NAME, payload(
      ['__test-once', ['1']], ['__test-once', ['1']], ['__test-once', ['2']],
    )));
  } finally {
    REGISTRY.delete('__test-once');
  }
  assert.deepEqual(calls, [['1'], ['2']]);
});

test('natives the page replaces after load cannot stop, forge or watch a delivery', () => {
  const page = makeDocument();
  const world = makeWorld(page);
  const { ran } = boot(page, world);
  rawDispatch(page.doc, greeting(ROLE_RELAY, HEX_NAME));

  // The page's scripts are running now, and it replaces everything it can.
  const seen = [];
  const spy = (label) => function replaced(...args) {
    seen.push([label, this, args]);
    throw new Error(`page-controlled ${label}`);
  };
  world.EventTarget.prototype.addEventListener = spy('addEventListener');
  world.EventTarget.prototype.removeEventListener = spy('removeEventListener');
  world.EventTarget.prototype.dispatchEvent = spy('dispatchEvent');
  world.Event.prototype.preventDefault = spy('preventDefault');
  Object.defineProperty(world.CustomEvent.prototype, 'detail', { get: spy('detail') });
  world.CustomEvent = spy('CustomEvent');
  world.MutationObserver = spy('MutationObserver');

  const real = { parse: JSON.parse, isArray: Array.isArray, apply: Reflect.apply };
  let acknowledged;
  JSON.parse = spy('JSON.parse');
  Array.isArray = spy('Array.isArray');
  Reflect.apply = spy('Reflect.apply');
  try {
    acknowledged = rawDispatch(page.doc, delivery(HEX_NAME, payload(['aopr', ['_sp_']]))) === false;
  } finally {
    JSON.parse = real.parse;
    Array.isArray = real.isArray;
    Reflect.apply = real.apply;
  }

  assert.equal(acknowledged, true, 'the relay still learns the delivery was taken');
  assert.deepEqual(ran, [['aopr', ['_sp_']]]);
  assert.deepEqual(seen.map(([label]) => label), [], 'no replacement was called, so none saw the event or the specs');
  assert.deepEqual(page.listenedTypes(), [], 'and the listener was still released');
});

test('a world with no document, or one that throws, is left alone', () => {
  assert.doesNotThrow(() => startBoot({}, () => {}));
  const page = makeDocument();
  const world = makeWorld(page);
  world.crypto = { getRandomValues() { throw new Error('no entropy'); } };
  assert.doesNotThrow(() => startBoot(world, () => {}));
  assert.deepEqual(page.listenedTypes(), [], 'without a name there is no channel, and nothing is attached');
  assert.equal(page.dispatched.length, 0);
});
