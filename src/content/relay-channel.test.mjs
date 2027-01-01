/**
 * The document-start channel, relay and boot (flag `docStartScriptlets`).
 *
 * The boot lives in the page's MAIN world and the relay in the extension's
 * isolated world; they share one document and Chrome documents no order
 * between them. These tests run the real code of both ends over one fake
 * document, in either order, and then play the page: what it can see, forge,
 * or provoke once its scripts are running. Tables, the third party, join them
 * in src/scriptlets/channel-invariant.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeDocument, makeWorld, settle } from '../../tests/helpers/fake-worlds.mjs';
import { GREETING, RELAY_HOOK, ROLE_BOOT, ROLE_RELAY, ROLE_TABLE, encodeScriptletSpecs } from '../shared/scriptlet-channel.js';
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

function bothIn(page, order) {
  if (order === 'boot first') {
    const ran = bootIn(page);
    return { ran, relay: startRelay(makeWorld(page)) };
  }
  const relay = startRelay(makeWorld(page));
  return { ran: bootIn(page), relay };
}

test('the payload is what JSON.stringify would give for the pairs, byte for byte', () => {
  assert.equal(PAYLOAD, JSON.stringify(AS_RUN));
  assert.equal(encodeScriptletSpecs([]), '');
  assert.equal(encodeScriptletSpecs([{ name: 'noeval' }, null, { args: [] }]), '[["noeval",[]]]');
});

for (const order of ['boot first', 'relay first']) {
  test(`${order}: the two meet inside document_start and the specs cross once`, async () => {
    const page = makeDocument();
    const { ran, relay } = bothIn(page, order);

    // The meeting is over before either script returns to the parser. The
    // relay has stopped listening; the boot listens on for tables, but only
    // until the parser touches the document.
    assert.equal(page.listenerCount(GREETING), 1, 'the boot\'s, still open to the rest of the batch');
    assert.equal(page.observerCount(), 1, 'and bounded by the boot\'s observer alone');
    const channel = page.listenedTypes().find((type) => type !== GREETING);
    assert.match(channel, /^[0-9a-f]{32}$/, 'the relay\'s random name');
    for (const event of page.dispatched) {
      assert.equal(event.type, GREETING, 'greetings only: there is no answer event');
      assert.equal(typeof event.detail, 'string', 'only strings cross the world boundary');
    }
    assert.ok(page.dispatched.some((event) => event.detail === `${ROLE_RELAY}:${channel}`),
      'the channel is the name the relay announced');

    page.mutate(); // the parser inserts <head>
    await settle();
    assert.deepEqual(page.listenedTypes(), [channel], 'before the page\'s first script only the random name is left');
    assert.equal(page.observerCount(), 0);

    const before = page.dispatched.length;
    assert.equal(relay.deliver(PAYLOAD), true, 'the boot took the delivery');
    assert.deepEqual(ran, AS_RUN);
    assert.deepEqual(page.dispatched.slice(before), [{ type: channel, detail: PAYLOAD, cancelable: true }]);
    assert.deepEqual(page.listenedTypes(), [], 'after the one delivery nothing of ours is attached to the document');
  });

  test(`${order}: a page cannot forge a delivery, read one, or get an answer`, async () => {
    const page = makeDocument();
    const { ran, relay } = bothIn(page, order);
    page.mutate();
    await settle();
    const [channel] = page.listenedTypes();

    // The page's scripts are running. It knows GREETING and every role; it
    // does not know the channel.
    const overheard = [];
    EventTarget.prototype.addEventListener.call(page.doc, GREETING, (event) => overheard.push(event.detail));
    EventTarget.prototype.addEventListener.call(page.doc, FORGED, (event) => overheard.push(event.detail));

    for (const role of [ROLE_RELAY, ROLE_BOOT, ROLE_TABLE]) {
      assert.equal(rawDispatch(page.doc, greeting(role, FORGED)), true, `a forged greeting as "${role}" is not answered`);
    }
    assert.equal(rawDispatch(page.doc, new CustomEvent(FORGED, { detail: PAYLOAD, cancelable: true })), true,
      'and a delivery on a name the page chose runs nothing');
    assert.equal(rawDispatch(page.doc, new CustomEvent(GREETING, { detail: PAYLOAD, cancelable: true })), true);
    assert.deepEqual(ran, []);
    assert.deepEqual(page.listenedTypes(), [channel], 'the channel did not move, and nothing new is listening');
    assert.deepEqual(overheard.filter((detail) => /^[brt]:/.test(String(detail)) && !String(detail).endsWith(FORGED)), [],
      'the forged greetings provoked no greeting of ours');

    const heardBefore = overheard.length;
    assert.equal(relay.deliver(PAYLOAD), true, 'the real delivery still arrives');
    assert.deepEqual(ran, AS_RUN);
    assert.equal(overheard.length, heardBefore, 'and the page, listening on every name it knows, did not see it');
  });
}

test('the relay greets again only for a boot, and stops once a boot has heard it', () => {
  const page = makeDocument();
  startRelay(makeWorld(page));
  const greetings = () => page.dispatched.filter((event) => event.detail?.startsWith?.(`${ROLE_RELAY}:`)).length;
  assert.equal(greetings(), 1, 'once at load');

  rawDispatch(page.doc, greeting(ROLE_TABLE, FORGED));
  rawDispatch(page.doc, greeting(ROLE_RELAY, FORGED));
  assert.equal(greetings(), 1, 'a table or another relay is not its business');

  bootIn(page);
  assert.equal(greetings(), 2, 'the boot greeted; the relay said who it is again');
  assert.equal(page.listenerCount(GREETING), 1, 'heard, so only the boot is still listening');
});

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
  const before = page.dispatched.length;
  assert.equal(rawDispatch(page.doc, greeting(ROLE_BOOT, FORGED)), true, 'not answered');
  assert.equal(page.dispatched.length, before, 'and not greeted back: nothing of ours was dispatched');
  assert.equal(relay.deliver(PAYLOAD), false, 'the content script falls back to the worker');
  assert.equal(page.dispatched.length, before, 'with no boot nothing is dispatched at all');
});

test('no boot and no mutation yet: handing over ends the wait on its own', () => {
  const page = makeDocument();
  const relay = startRelay(makeWorld(page));
  assert.equal(relay.deliver(PAYLOAD), false);
  assert.deepEqual(page.listenedTypes(), []);
  assert.equal(page.observerCount(), 0);
  const before = page.dispatched.length;
  rawDispatch(page.doc, greeting(ROLE_BOOT, FORGED));
  assert.equal(page.dispatched.length, before, 'a boot that shows up now is not greeted');
});

test('no MutationObserver: the relay does not wait at all', () => {
  const page = makeDocument();
  const world = makeWorld(page);
  world.MutationObserver = undefined;
  const relay = startRelay(world);
  assert.deepEqual(page.listenedTypes(), []);
  assert.equal(relay.deliver(PAYLOAD), false);
});

test('before the first mutation a forged boot greeting is answered with a greeting: the bounded window', () => {
  // The relay's half of the window boot-channel.test.mjs pins. No page script
  // exists yet, and the wait ends at the first mutation. What the forger gets
  // is the relay's name; only cancelling the relay's greeting as well makes
  // the relay believe it.
  const page = makeDocument();
  const relay = startRelay(makeWorld(page));
  const before = page.dispatched.length;
  rawDispatch(page.doc, greeting(ROLE_BOOT, FORGED));
  assert.equal(page.dispatched.length, before + 1, 'the relay greeted again in reply');
  assert.match(page.dispatched.at(-1).detail, /^r:[0-9a-f]{32}$/);
  assert.deepEqual(page.listenedTypes(), [GREETING], 'nobody cancelled it, so the relay is still waiting');
  assert.equal(relay.deliver(PAYLOAD), false, 'and still has nobody to deliver to');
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
  const before = page.dispatched.length;

  assert.equal(relay.deliver(SPECS), false, 'an object is refused, not cloned across the boundary');
  assert.equal(relay.deliver(''), false);
  assert.equal(page.dispatched.length, before, 'neither reached the document');

  assert.equal(relay.deliver(PAYLOAD), true);
  assert.equal(relay.deliver(PAYLOAD), false, 'the channel is spent');
  assert.equal(page.dispatched.length, before + 1);
  assert.deepEqual(ran, AS_RUN);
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
