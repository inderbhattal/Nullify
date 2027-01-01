/**
 * boot-channel.js — the MAIN-world hub of the document-start channel (flag
 * `docStartScriptlets`).
 *
 * The boot runs in the page's own world before any page script. These tests
 * drive it alone, against scripted partners: what it leaves behind, how long
 * it listens, when it runs what a table hands it, and what a page can do to it
 * once the page's scripts are running. The real relay and the real table
 * runtime are run against it in src/content/relay-channel.test.mjs and
 * src/scriptlets/channel-invariant.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeDocument, makeWorld, otherWindow, settle } from '../../tests/helpers/fake-worlds.mjs';
import {
  GREETING, ROLE_BOOT, ROLE_RELAY, ROLE_TABLE, earlyNoticeName, partnerName,
} from '../shared/scriptlet-channel.js';
import { leftToWorker as realmMayBePrepared } from '../shared/left-to-worker.js';
import { startBoot } from './boot-channel.js';

globalThis.window = globalThis;

const RELAY = 'a1'.repeat(16);
const RELAY_2 = 'd4'.repeat(16);
const TABLE = 'b2'.repeat(16);
const TABLE_2 = 'c3'.repeat(16);
const FORGED = 'f0'.repeat(16);

// What a page (or a scripted partner) does is done with the platform's own
// methods, so the document's bookkeeping only ever counts the boot's listeners.
const rawListen = (doc, type, fn) => EventTarget.prototype.addEventListener.call(doc, type, fn);
const rawDispatch = (doc, event) => EventTarget.prototype.dispatchEvent.call(doc, event);
const greeting = (role, name) => new CustomEvent(GREETING, { detail: `${role}:${name}`, cancelable: true });
const delivery = (name, detail) => new CustomEvent(name, { detail, cancelable: true });
const payload = (...specs) => JSON.stringify(specs);
const greet = (page, role, name) => rawDispatch(page.doc, greeting(role, name)) === false;
const deliver = (page, name, ...specs) => rawDispatch(page.doc, delivery(name, payload(...specs))) === false;

function boot(page, world = makeWorld(page)) {
  const ran = [];
  startBoot(world, (name, args) => { ran.push([name, args]); });
  return { world, ran };
}

/** A party that loaded before the boot: it waits for the boot's greeting, then greets again. */
function waitingParty(page, role, name) {
  const answers = [];
  rawListen(page.doc, GREETING, (event) => {
    if (partnerName(event.detail, ROLE_BOOT) === null) return;
    answers.push(greet(page, role, name));
  });
  return answers;
}

// ---------------------------------------------------------------------------
// What it leaves in the page
// ---------------------------------------------------------------------------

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
  assert.equal(sent.cancelable, true);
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

// ---------------------------------------------------------------------------
// How long it listens
// ---------------------------------------------------------------------------

test('alone: the boot stops listening at the first DOM mutation, before any page script', async () => {
  const page = makeDocument();
  const { ran } = boot(page);

  assert.deepEqual(page.listenedTypes(), [GREETING], 'listening for parties that may still load in this batch');
  assert.equal(page.observerCount(), 1);

  // The parser inserts <head>. The observer callback is a microtask: it runs
  // before the parser can execute the first script.
  page.mutate();
  await settle();

  assert.deepEqual(page.listenedTypes(), [], 'nothing of the boot\'s is attached any more');
  assert.equal(page.observerCount(), 0, 'and the observer is disconnected');

  // The page's first script now tries every role.
  for (const role of [ROLE_RELAY, ROLE_TABLE, ROLE_BOOT]) {
    assert.equal(greet(page, role, FORGED), false, `a forged greeting as "${role}" is not answered`);
  }
  assert.equal(deliver(page, FORGED, ['set-constant', ['x', '1']]), false, 'and a delivery on the forged name is not taken');
  assert.deepEqual(ran, []);
});

test('the boot keeps listening after it has heard a relay: a table may still load', async () => {
  const page = makeDocument();
  boot(page);

  assert.equal(greet(page, ROLE_RELAY, RELAY), true, 'cancelled: the relay knows it was heard');
  assert.deepEqual(page.listenedTypes(), [GREETING, RELAY], 'one channel, and still open to the rest of the batch');
  assert.equal(greet(page, ROLE_TABLE, TABLE), true);
  assert.equal(greet(page, ROLE_TABLE, TABLE_2), true);
  assert.deepEqual(page.listenedTypes(), [GREETING, RELAY, TABLE, TABLE_2], 'each party has a name of its own');

  page.mutate();
  await settle();
  assert.deepEqual(page.listenedTypes(), [RELAY, TABLE, TABLE_2],
    'after the first mutation only the random names are left');
  assert.equal(greet(page, ROLE_TABLE, FORGED), false);
});

test('parties that loaded first are waiting for the boot, and are heard while it greets', () => {
  const page = makeDocument();
  const relayAnswers = waitingParty(page, ROLE_RELAY, RELAY);
  const tableAnswers = waitingParty(page, ROLE_TABLE, TABLE);

  boot(page);

  assert.deepEqual(relayAnswers, [true], 'the relay greeted again and was heard');
  assert.deepEqual(tableAnswers, [true]);
  assert.deepEqual(page.listenedTypes(), [GREETING, RELAY, TABLE]);
});

test('without a MutationObserver the boot hears who is already there and does not wait', () => {
  const page = makeDocument();
  const world = makeWorld(page);
  world.MutationObserver = undefined;
  const relayAnswers = waitingParty(page, ROLE_RELAY, RELAY);

  const { ran } = boot(page, world);

  assert.deepEqual(relayAnswers, [true]);
  assert.deepEqual(page.listenedTypes(), [RELAY], 'a wait it cannot bound is a wait it must not start');
  assert.equal(greet(page, ROLE_TABLE, TABLE), false, 'a party that loads later is not heard');
  assert.equal(deliver(page, RELAY, ['noeval', []]), true);
  assert.deepEqual(ran, [['noeval', []]]);
});

test('a greeting that is not exactly a role and a 32-hex name is ignored', () => {
  const page = makeDocument();
  boot(page);
  const shapes = [
    `${ROLE_BOOT}:${RELAY}`,             // its own role
    `${ROLE_RELAY}:${RELAY.slice(1)}`,   // short
    `${ROLE_RELAY}:${RELAY}0`,           // long
    `${ROLE_RELAY}:${'G'.repeat(32)}`,   // not hex
    `${ROLE_TABLE}:${RELAY.toUpperCase()}`,
    `x:${RELAY}`,
    `${ROLE_RELAY}${RELAY}:`,
    '', 7, null, { role: ROLE_RELAY, name: RELAY },
  ];
  for (const detail of shapes) {
    assert.equal(rawDispatch(page.doc, new CustomEvent(GREETING, { detail, cancelable: true })), true,
      `taken: ${JSON.stringify(detail)}`);
  }
  // Not a CustomEvent at all: reading `detail` off it throws in a browser.
  assert.equal(rawDispatch(page.doc, new Event(GREETING, { cancelable: true })), true);
  assert.deepEqual(page.listenedTypes(), [GREETING], 'still listening for a real one');
});

test('before the first mutation a well-formed greeting is taken, whoever sent it: the bounded window', () => {
  // No page script exists in this window in a parsed document; what can reach
  // it is another same-origin window's script. Pinned so the bound stays a
  // decision: the listening ends at the first mutation and not one event later.
  const page = makeDocument();
  boot(page);
  assert.equal(greet(page, ROLE_RELAY, FORGED), true);
});

// ---------------------------------------------------------------------------
// The relay's delivery
// ---------------------------------------------------------------------------

test('the relay\'s delivery is run, acknowledged by cancelling it, and its name released', async () => {
  const page = makeDocument();
  const { ran } = boot(page);
  greet(page, ROLE_RELAY, RELAY);
  page.mutate();
  await settle();

  assert.equal(deliver(page, RELAY, ['set-constant', ['x', '1']], ['noeval', []]), true);
  assert.deepEqual(ran, [['set-constant', ['x', '1']], ['noeval', []]]);
  assert.deepEqual(page.listenedTypes(), [], 'one delivery per party: nothing of ours is attached to the document');
  assert.equal(deliver(page, RELAY, ['aopr', ['x']]), false, 'a second one is neither run nor acknowledged');
  assert.deepEqual(ran.length, 2);
});

test('a delivery that cannot be read is not acknowledged, and a good one still gets through', () => {
  const page = makeDocument();
  const { ran } = boot(page);
  greet(page, ROLE_RELAY, RELAY);

  for (const detail of [7, null, { a: 1 }, 'not json', '{"a":1}', '"text"']) {
    assert.equal(rawDispatch(page.doc, delivery(RELAY, detail)), true,
      `not acknowledged, so the relay reports it undelivered: ${JSON.stringify(detail)}`);
  }
  assert.equal(rawDispatch(page.doc, new Event(RELAY, { cancelable: true })), true);
  assert.deepEqual(ran, []);

  assert.equal(deliver(page, RELAY, ['noeval', []]), true);
  assert.deepEqual(ran, [['noeval', []]]);
});

test('entries that are not [name, args] are skipped; the rest still run', () => {
  const page = makeDocument();
  const { ran } = boot(page);
  greet(page, ROLE_RELAY, RELAY);

  const mixed = JSON.stringify([
    ['noeval', []], 'noeval', [7, []], ['aopr'], ['aopr', 'x'], null, { name: 'aopr', args: [] }, ['aopw', ['y']],
  ]);
  assert.equal(rawDispatch(page.doc, delivery(RELAY, mixed)), false);
  assert.deepEqual(ran, [['noeval', []], ['aopw', ['y']]]);
});

// ---------------------------------------------------------------------------
// Tables: at most once
// ---------------------------------------------------------------------------

test('with a relay heard, a table\'s specs run the moment they are delivered', () => {
  const page = makeDocument();
  const { ran } = boot(page);
  greet(page, ROLE_RELAY, RELAY);

  assert.equal(greet(page, ROLE_TABLE, TABLE), true);
  assert.equal(deliver(page, TABLE, ['aopr', ['_sp_']]), true);
  assert.deepEqual(ran, [['aopr', ['_sp_']]], 'at document_start, ahead of the worker\'s reply');
});

test('a table that delivers before any relay is held, and runs when the relay is heard', () => {
  const page = makeDocument();
  const { ran } = boot(page);

  greet(page, ROLE_TABLE, TABLE);
  assert.equal(deliver(page, TABLE, ['aopr', ['_sp_']]), true, 'taken, so the table is done');
  greet(page, ROLE_TABLE, TABLE_2);
  deliver(page, TABLE_2, ['noeval', []]);
  assert.deepEqual(ran, [], 'nothing runs until a relay vouches for the frame');

  greet(page, ROLE_RELAY, RELAY);
  assert.deepEqual(ran, [['aopr', ['_sp_']], ['noeval', []]], 'in the order the tables delivered');
});

test('held specs are dropped, unrun, when the listening ends without a relay', async () => {
  const page = makeDocument();
  const { ran } = boot(page);
  greet(page, ROLE_TABLE, TABLE);
  deliver(page, TABLE, ['aopr', ['_sp_']]);

  page.mutate();
  await settle();

  // No relay can be heard now, so the content script will report the specs
  // undelivered and the worker's own injection will run the whole list. What
  // the table brought must never have run here.
  assert.equal(greet(page, ROLE_RELAY, RELAY), false);
  assert.deepEqual(ran, []);
  assert.deepEqual(page.listenedTypes(), []);
});

test('a scriptlet that touches the DOM as it runs does not end the wait for the rest of the batch', async () => {
  const page = makeDocument();
  const world = makeWorld(page);
  const ran = [];
  startBoot(world, (name, args) => {
    ran.push([name, args]);
    if (name === 'spoof-css') page.mutate(); // inserts a <style>, say
  });
  greet(page, ROLE_RELAY, RELAY);
  greet(page, ROLE_TABLE, TABLE);
  deliver(page, TABLE, ['spoof-css', ['.ad']]);

  // The table's script ends; the microtask checkpoint before the next one.
  await settle();

  assert.deepEqual(page.listenedTypes(), [GREETING, RELAY], 'our own mutation was taken back, not counted');
  assert.equal(greet(page, ROLE_TABLE, TABLE_2), true, 'the next table in the batch is still heard');

  page.mutate(); // the parser's, this time
  await settle();
  assert.deepEqual(page.listenedTypes(), [RELAY, TABLE_2]);
});

test('an unreadable relay delivery is never acknowledged, whatever has already run here', () => {
  // Unacknowledged means the worker injects the frame's list itself. It may,
  // even after a table's specs have run here: the relay was told which, and
  // the worker leaves exactly those out.
  const untouched = makeDocument();
  const first = boot(untouched);
  greet(untouched, ROLE_RELAY, RELAY);
  assert.equal(rawDispatch(untouched.doc, delivery(RELAY, 'not json')), true);
  assert.deepEqual(first.ran, []);

  const touched = makeDocument();
  const told = [];
  rawListen(touched.doc, earlyNoticeName(RELAY), (event) => told.push(event.detail));
  const second = boot(touched);
  greet(touched, ROLE_RELAY, RELAY);
  greet(touched, ROLE_TABLE, TABLE);
  deliver(touched, TABLE, ['aopr', ['_sp_']]);
  assert.equal(rawDispatch(touched.doc, delivery(RELAY, 'not json')), true, 'refused here too');
  assert.deepEqual(second.ran, [['aopr', ['_sp_']]]);
  assert.deepEqual(told, [payload(['aopr', ['_sp_']])], 'the relay knows what must not be injected again');

  // The worker's list speaks for the frame from here on: a table that loads
  // after the relay has tried is acknowledged, and not run.
  assert.equal(greet(touched, ROLE_TABLE, TABLE_2), true);
  assert.equal(deliver(touched, TABLE_2, ['noeval', []]), true);
  assert.deepEqual(second.ran, [['aopr', ['_sp_']]]);
  assert.equal(told.length, 1);
});

test('what the boot runs from a table it first reports to the relay, exactly as delivered', () => {
  const page = makeDocument();
  const events = [];
  rawListen(page.doc, earlyNoticeName(RELAY), (event) => events.push(['told', event.detail, event.cancelable]));
  startBoot(makeWorld(page), (name, args) => { events.push(['ran', name, args]); });

  // One table before the relay, which is held, and one after it.
  greet(page, ROLE_TABLE, TABLE);
  deliver(page, TABLE, ['aopr', ['_sp_']]);
  assert.deepEqual(events, [], 'nothing is run, and nothing reported, until a relay is heard');
  greet(page, ROLE_RELAY, RELAY);
  greet(page, ROLE_TABLE, TABLE_2);
  deliver(page, TABLE_2, ['noeval', []], ['set', ['a', '1']]);

  assert.deepEqual(events, [
    ['told', payload(['aopr', ['_sp_']]), false],
    ['ran', 'aopr', ['_sp_']],
    ['told', payload(['noeval', []], ['set', ['a', '1']]), false],
    ['ran', 'noeval', []],
    ['ran', 'set', ['a', '1']],
  ], 'told first and run second, as one string, on a name only that relay holds');
  assert.ok(page.dispatched.every((event) => typeof event.detail === 'string'), 'only strings cross');
});

test('a relay that loads after another one is told what has already run', () => {
  const page = makeDocument();
  const told = { [RELAY]: [], [RELAY_2]: [] };
  for (const name of [RELAY, RELAY_2]) rawListen(page.doc, earlyNoticeName(name), (event) => told[name].push(event.detail));
  boot(page);
  greet(page, ROLE_RELAY, RELAY);
  greet(page, ROLE_TABLE, TABLE);
  deliver(page, TABLE, ['aopr', ['_sp_']]);
  greet(page, ROLE_RELAY, RELAY_2);
  greet(page, ROLE_TABLE, TABLE_2);
  deliver(page, TABLE_2, ['noeval', []]);

  const first = payload(['aopr', ['_sp_']]);
  const second = payload(['noeval', []]);
  assert.deepEqual(told[RELAY], [first, second]);
  assert.deepEqual(told[RELAY_2], [first, second], 'whichever relay ends up reporting, it can say all of it');
});

// ---------------------------------------------------------------------------
// A window somebody else got to first
// ---------------------------------------------------------------------------

const sameOriginWindow = () => ({ location: { href: 'https://site.example/' } });
const crossOriginWindow = () => ({
  get location() {
    return {
      get href() {
        const blocked = new Error('Blocked a frame from accessing a cross-origin frame.');
        blocked.name = 'SecurityError';
        throw blocked;
      },
    };
  },
});

test('a window another same-origin window could have prepared gets no channel at all', async () => {
  // If the browser keeps the Window of a frame's initial about:blank for the
  // same-origin document loaded into it, the page that made the frame can
  // replace this realm's natives, or listen on the fixed name, before we run.
  for (const [what, around, declined] of [
    ['a top window that nobody opened', {}, false],
    ['a frame under a same-origin top', { top: sameOriginWindow(), parent: sameOriginWindow() }, true],
    ['a frame whose top and parent are cross-origin', { top: crossOriginWindow(), parent: crossOriginWindow() }, true],
    ['a same-origin parent below a cross-origin top', { top: crossOriginWindow(), parent: sameOriginWindow() }, true],
    ['a window with a same-origin opener', { opener: sameOriginWindow() }, true],
    ['a window with a cross-origin opener', { opener: crossOriginWindow() }, false],
  ]) {
    const page = makeDocument();
    const world = makeWorld(page);
    world.top = world;
    world.parent = world;
    world.opener = null;
    Object.assign(world, around);
    const ran = [];
    startBoot(world, (name, args) => { ran.push([name, args]); });

    assert.equal(realmMayBePrepared(world), declined, what);
    if (declined) {
      assert.equal(page.dispatched.length, 0, `${what}: no greeting`);
      assert.deepEqual(page.listenedTypes(), [], `${what}: no listener`);
      assert.equal(page.observerCount(), 0, `${what}: no observer`);
      assert.equal(greet(page, ROLE_RELAY, RELAY), false, `${what}: the relay is not heard, so the worker injects`);
      assert.equal(greet(page, ROLE_TABLE, TABLE), false, `${what}: nor is a table`);
    } else {
      assert.equal(page.dispatched.length, 1, `${what}: the boot greets`);
      assert.equal(greet(page, ROLE_RELAY, RELAY), true, `${what}: and hears a relay`);
    }
    assert.deepEqual(ran, []);
    page.mutate();
    await settle();
  }
});

test('a same-origin sibling under a cross-origin parent: the boot declines there too', () => {
  const page = makeDocument();
  const world = makeWorld(page);
  world.opener = null;
  world.top = otherWindow({ sameOrigin: false, children: [world, otherWindow({ sameOrigin: true })] });
  startBoot(world, () => {});
  assert.equal(page.dispatched.length, 0, 'the sibling reaches this window through the parent\'s frames');
  assert.deepEqual(page.listenedTypes(), []);
});

test('a window that will not say where it sits is treated as prepared', () => {
  const world = makeWorld(makeDocument());
  Object.defineProperty(world, 'top', { get() { throw new Error('no'); } });
  assert.equal(realmMayBePrepared(world), true);
  assert.equal(realmMayBePrepared({}), true, 'and so is a world with no window at all');
});

test('an unreadable table delivery is ignored, and a table\'s second delivery too', () => {
  const page = makeDocument();
  const { ran } = boot(page);
  greet(page, ROLE_RELAY, RELAY);
  greet(page, ROLE_TABLE, TABLE);

  assert.equal(rawDispatch(page.doc, delivery(TABLE, 'not json')), true);
  assert.equal(deliver(page, TABLE, ['noeval', []]), true);
  assert.equal(deliver(page, TABLE, ['aopr', ['x']]), false);
  assert.deepEqual(ran, [['noeval', []]]);
});

test('a spec that arrives from a table and again from the relay runs once', async () => {
  const { createDispatcher, REGISTRY } = await import('./registry.js');
  const calls = [];
  REGISTRY.set('__test-once', (...args) => { calls.push(args); });
  try {
    const page = makeDocument();
    startBoot(makeWorld(page), createDispatcher().run);
    greet(page, ROLE_RELAY, RELAY);
    greet(page, ROLE_TABLE, TABLE);
    deliver(page, TABLE, ['__test-once', ['1']], ['__test-once', ['1']]);
    deliver(page, RELAY, ['__test-once', ['1']], ['__test-once', ['2']]);
  } finally {
    REGISTRY.delete('__test-once');
  }
  assert.deepEqual(calls, [['1'], ['2']]);
});

// ---------------------------------------------------------------------------
// A hostile page
// ---------------------------------------------------------------------------

test('natives the page replaces after load cannot stop, forge or watch a delivery', async () => {
  const page = makeDocument();
  const world = makeWorld(page);
  const { ran } = boot(page, world);
  greet(page, ROLE_RELAY, RELAY);
  page.mutate();
  await settle();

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
  world.MutationObserver.prototype.takeRecords = spy('takeRecords');
  world.MutationObserver = spy('MutationObserver');

  const real = { parse: JSON.parse, isArray: Array.isArray, apply: Reflect.apply };
  let acknowledged;
  JSON.parse = spy('JSON.parse');
  Array.isArray = spy('Array.isArray');
  Reflect.apply = spy('Reflect.apply');
  try {
    acknowledged = rawDispatch(page.doc, delivery(RELAY, payload(['aopr', ['_sp_']]))) === false;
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
