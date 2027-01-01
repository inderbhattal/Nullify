/**
 * The document-start channel, both ends (flag `docStartScriptlets`).
 *
 * The boot lives in the page's MAIN world and the relay in the extension's
 * isolated world; they share one document and Chrome documents no order
 * between them. These tests run the real code of both ends over one fake
 * document, in either order, and then play the page: what it can see, forge,
 * or provoke once its scripts are running.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeDocument, makeWorld, settle } from '../../tests/helpers/fake-worlds.mjs';
import { GREETING, RELAY_HOOK, ROLE_BOOT, ROLE_RELAY, encodeScriptletSpecs } from '../shared/scriptlet-channel.js';
import { startBoot } from '../scriptlets/boot-channel.js';
import { installRelayHook, startRelay } from './relay-channel.js';

const FORGED = 'f0'.repeat(16);
const SPECS = [{ name: 'set-constant', args: ['adsEnabled', 'false'] }, { name: 'noeval', args: [] }];
const PAYLOAD = encodeScriptletSpecs(SPECS);
const AS_RUN = [['set-constant', ['adsEnabled', 'false']], ['noeval', []]];

const rawDispatch = (doc, event) => EventTarget.prototype.dispatchEvent.call(doc, event);
const greeting = (role, name) => new CustomEvent(GREETING, { detail: `${role}:${name}`, cancelable: true });

function bootIn(page) {
  const ran = [];
  startBoot(makeWorld(page), (name, args) => { ran.push([name, args]); });
  return ran;
}

for (const order of ['boot first', 'relay first']) {
  test(`${order}: the two meet inside document_start and the specs cross once`, () => {
    const page = makeDocument();
    let ran;
    let relay;
    if (order === 'boot first') {
      ran = bootIn(page);
      relay = startRelay(makeWorld(page));
    } else {
      relay = startRelay(makeWorld(page));
      ran = bootIn(page);
    }

    // The meeting is over before either script returns to the parser.
    assert.equal(page.listenerCount(GREETING), 0, 'neither side is still listening on the fixed name');
    assert.equal(page.observerCount(), 0, 'and neither is still waiting on the DOM');
    const [channel, ...others] = page.listenedTypes();
    assert.match(channel, /^[0-9a-f]{32}$/, 'the only listener left is on the random name');
    assert.deepEqual(others, []);

    const greetings = page.dispatched.filter((event) => event.type === GREETING);
    assert.equal(greetings.length, 2, 'one greeting each, and no answer event');
    for (const event of greetings) assert.equal(typeof event.detail, 'string', 'only strings cross the world boundary');
    assert.equal(page.dispatched.length, 2);

    assert.equal(relay.deliver(PAYLOAD), true, 'the boot took the delivery');
    assert.deepEqual(ran, AS_RUN);
    const sent = page.dispatched[2];
    assert.equal(sent.type, channel);
    assert.equal(sent.detail, PAYLOAD);
    assert.deepEqual(page.listenedTypes(), [], 'after the one delivery nothing of ours is attached to the document');
  });

  test(`${order}: a page cannot forge a delivery, read one, or get an answer`, () => {
    const page = makeDocument();
    let ran;
    let relay;
    if (order === 'boot first') {
      ran = bootIn(page);
      relay = startRelay(makeWorld(page));
    } else {
      relay = startRelay(makeWorld(page));
      ran = bootIn(page);
    }
    const [channel] = page.listenedTypes();

    // The page's scripts are running. It knows GREETING and both roles; it
    // does not know the channel.
    const overheard = [];
    EventTarget.prototype.addEventListener.call(page.doc, GREETING, (event) => overheard.push(event.detail));
    EventTarget.prototype.addEventListener.call(page.doc, FORGED, (event) => overheard.push(event.detail));

    assert.equal(rawDispatch(page.doc, greeting(ROLE_RELAY, FORGED)), true, 'a forged relay greeting is not answered');
    assert.equal(rawDispatch(page.doc, greeting(ROLE_BOOT, FORGED)), true, 'nor a forged boot greeting');
    assert.equal(rawDispatch(page.doc, new CustomEvent(FORGED, { detail: PAYLOAD, cancelable: true })), true,
      'and a delivery on a name the page chose runs nothing');
    assert.equal(rawDispatch(page.doc, new CustomEvent(GREETING, { detail: PAYLOAD, cancelable: true })), true);
    assert.deepEqual(ran, []);
    assert.deepEqual(page.listenedTypes().filter((type) => type !== FORGED && type !== GREETING), [channel],
      'the channel did not move');

    const heardBefore = overheard.length;
    assert.equal(relay.deliver(PAYLOAD), true, 'the real delivery still arrives');
    assert.deepEqual(ran, AS_RUN);
    assert.equal(overheard.length, heardBefore, 'and the page, listening on every name it knows, did not see it');
  });
}

test('no boot in the frame: the relay reports the specs undelivered and dispatches nothing', async () => {
  const page = makeDocument();
  const relay = startRelay(makeWorld(page));

  assert.deepEqual(page.listenedTypes(), [GREETING], 'waiting for a boot that may still run in this batch');
  assert.equal(page.observerCount(), 1);
  page.mutate(); // the parser inserts <head>
  await settle();
  assert.deepEqual(page.listenedTypes(), [], 'the wait ends before the page\'s first script');
  assert.equal(page.observerCount(), 0);

  // The page's first script pretends to be a boot.
  assert.equal(rawDispatch(page.doc, greeting(ROLE_BOOT, FORGED)), true, 'not answered');
  const before = page.dispatched.length;
  assert.equal(relay.deliver(PAYLOAD), false, 'the content script falls back to the worker');
  assert.equal(page.dispatched.length, before, 'with no channel nothing is dispatched at all');
});

test('no boot and no mutation yet: handing over ends the wait on its own', () => {
  const page = makeDocument();
  const relay = startRelay(makeWorld(page));
  assert.equal(relay.deliver(PAYLOAD), false);
  assert.deepEqual(page.listenedTypes(), []);
  assert.equal(page.observerCount(), 0);
  assert.equal(rawDispatch(page.doc, greeting(ROLE_BOOT, FORGED)), true);
});

test('no MutationObserver: the relay does not wait at all', () => {
  const page = makeDocument();
  const world = makeWorld(page);
  world.MutationObserver = undefined;
  const relay = startRelay(world);
  assert.deepEqual(page.listenedTypes(), []);
  assert.equal(relay.deliver(PAYLOAD), false);
});

test('before the first mutation the first well-formed greeting wins: the bounded window', () => {
  // The relay's half of the window boot-channel.test.mjs pins: no page script
  // exists yet, and the wait ends at the first mutation.
  const page = makeDocument();
  startRelay(makeWorld(page));
  assert.equal(rawDispatch(page.doc, greeting(ROLE_BOOT, FORGED)), false);
  assert.deepEqual(page.listenedTypes(), [], 'and it stops listening at once: one partner per document');
});

test('a boot that cannot read the delivery leaves it unacknowledged', () => {
  const page = makeDocument();
  const ran = bootIn(page);
  const relay = startRelay(makeWorld(page));
  assert.equal(relay.deliver('not json'), false, 'so the worker is asked to inject instead');
  assert.deepEqual(ran, []);
});

test('one delivery per document, and only a string is ever sent', () => {
  const page = makeDocument();
  const ran = bootIn(page);
  const relay = startRelay(makeWorld(page));

  assert.equal(relay.deliver(SPECS), false, 'an object is refused, not cloned across the boundary');
  assert.equal(relay.deliver(''), false);
  assert.equal(page.dispatched.length, 2, 'neither reached the document');

  const second = startRelay(makeWorld(makeDocument()));
  assert.equal(second.deliver(PAYLOAD), false);

  const third = makeDocument();
  const ranThird = bootIn(third);
  const relayThird = startRelay(makeWorld(third));
  assert.equal(relayThird.deliver(PAYLOAD), true);
  assert.equal(relayThird.deliver(PAYLOAD), false, 'the channel is spent');
  assert.deepEqual(ranThird, AS_RUN);
  assert.deepEqual(ran, []);
});

test('the relay leaves one hook in its own world, and the hook is spent on first use', () => {
  const page = makeDocument();
  const ran = bootIn(page);
  const world = makeWorld(page);

  installRelayHook(world);

  const desc = Object.getOwnPropertyDescriptor(world, RELAY_HOOK);
  assert.equal(typeof desc.value, 'function');
  assert.equal(desc.enumerable, false);
  assert.equal(world[RELAY_HOOK](PAYLOAD), true);
  assert.deepEqual(ran, AS_RUN);
  assert.equal(RELAY_HOOK in world, false, 'nothing is left to call a second time');
});

test('a world the relay cannot start in gets no hook, and nothing throws', () => {
  const bare = {};
  assert.doesNotThrow(() => installRelayHook(bare));
  assert.equal(RELAY_HOOK in bare, false, 'the content script then reports the specs undelivered');

  const page = makeDocument();
  const world = makeWorld(page);
  world.crypto = { getRandomValues() { throw new Error('no entropy'); } };
  assert.doesNotThrow(() => installRelayHook(world));
  assert.equal(RELAY_HOOK in world, false);
  assert.deepEqual(page.listenedTypes(), []);
  assert.equal(page.dispatched.length, 0);
});
