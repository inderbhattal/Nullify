/**
 * The document-start channel with all three parties: at most once, and never
 * zero times (flag `docStartScriptlets`).
 *
 * A frame's scriptlets can arrive three ways: from a table, at
 * `document_start`; from the relay, when the worker has answered; and, when no
 * boot took the relay's delivery, from the worker's own injection into the
 * boot-key bundle, which has a double-execution guard of its own. A spec that
 * ran from a table and then again from that injection has run twice — two
 * clicks, a timer adjusted twice.
 *
 * Two rules prevent it. The boot runs a table's specs only once a relay has
 * been heard, and it tells that relay what it ran, so that when the relay's
 * delivery is not taken the worker's injection can leave exactly those specs
 * out. This file plays every order in which the boot, the relay and up to two
 * tables can load, with each of them absent, with the document's first
 * mutation falling before, between or after them, with the worker's reply
 * arriving at the end or straight after the relay, with every listener on the
 * document erased at any point (`document.open()`), and with a delivery the
 * boot cannot read; and checks, every time, that each spec the worker lists
 * for the frame ran exactly once, and that nothing of ours is left listening
 * on the fixed name.
 *
 * Real code throughout: boot-channel.js, relay-channel.js, table-runtime.js
 * and two dispatchers from registry.js, one per bundle.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeDocument, makeWorld, otherWindow, settle } from '../../tests/helpers/fake-worlds.mjs';
import { GREETING, TABLE_HANDOFF, encodeScriptletSpec, encodeScriptletSpecs } from '../shared/scriptlet-channel.js';
import { leftToWorker } from '../shared/left-to-worker.js';
import { startRelay } from '../content/relay-channel.js';
import { startBoot } from './boot-channel.js';
import { startTable } from './table-runtime.js';

globalThis.window = globalThis;
const { createDispatcher, REGISTRY } = await import('./registry.js');

// ---------------------------------------------------------------------------
// The frame
// ---------------------------------------------------------------------------

const HOST = 'news.example';
const A = { name: '__inv-a', args: ['1'] };
const TOUCH = { name: '__inv-touch', args: [] }; // touches the DOM as it runs
const B = { name: '__inv-b', args: ['2'] };
const LATE = { name: '__inv-late', args: [] }; // in no table: an entity-scoped rule, say
const FULL = [A, TOUCH, B, LATE]; // what the worker lists for this frame
const PAYLOAD = encodeScriptletSpecs(FULL);
const TABLES = { T1: [A, TOUCH], T2: [B, A] }; // they overlap on A

const label = (spec) => `${spec.name}(${spec.args.join(',')})`;
let current = null;
for (const spec of FULL) {
  REGISTRY.set(spec.name, (...args) => {
    const key = `${spec.name}(${args.join(',')})`;
    current.counts.set(key, (current.counts.get(key) || 0) + 1);
    if (spec === TOUCH) current.page.mutate();
  });
}

const tableJson = (specs) => JSON.stringify({
  s: specs.map(encodeScriptletSpec),
  h: { [HOST]: specs.map((_, index) => index) },
});

/**
 * Load the parties in `order`. `mutateBefore` is the index of the party the
 * document's first foreign mutation precedes (order.length: after them all;
 * null: not until the page gets going). `replyAfterRelay` delivers the
 * worker's reply as soon as the relay has loaded instead of at the end.
 */
async function play({
  order, mutateBefore = null, replyAfterRelay = false, eraseBefore = null, unreadable = false, around = null,
}) {
  const page = makeDocument();
  current = { page, counts: new Map() };
  const main = makeWorld(page); // the boot's world: the page's own
  const user = makeWorld(page); // the tables': the user-script world
  user.location = { hostname: HOST };
  const isolated = makeWorld(page); // the relay's
  // Where this window sits among others, as each world sees it.
  if (around) around({ main, user, isolated, page });
  const bootRun = createDispatcher().run;
  const fallbackRun = createDispatcher().run; // the boot-key bundle has its own guard
  let relay = null;
  let taken = null;

  // content-main.js when the worker has answered, and the worker's fallback:
  // everything it lists for the frame except what the relay says already ran.
  const handOver = () => {
    taken = relay !== null && relay.deliver(unreadable ? '{not json' : PAYLOAD) === true;
    if (taken) return;
    const told = relay === null ? [] : relay.ranEarly();
    assert.notEqual(told, null, 'nothing here is large enough to overflow what a relay carries');
    const ran = new Set(told.flatMap((text) => JSON.parse(text).map(([name, args]) => encodeScriptletSpec({ name, args }))));
    for (const spec of FULL) {
      if (!ran.has(encodeScriptletSpec(spec))) fallbackRun(spec.name, spec.args);
    }
  };

  for (let i = 0; i < order.length; i++) {
    if (mutateBefore === i) page.mutate();
    if (eraseBefore === i) page.eraseListeners();
    await settle(); // the microtask checkpoint between two scripts
    const party = order[i];
    if (party === 'B') {
      // As main-boot.js does: the boot is not even loaded in a declined window.
      if (!leftToWorker(main)) startBoot(main, bootRun);
    } else if (party === 'R') {
      relay = startRelay(isolated);
      if (replyAfterRelay) {
        await settle();
        handOver();
      }
    } else {
      Object.defineProperty(user, TABLE_HANDOFF, { value: tableJson(TABLES[party]), configurable: true });
      startTable(user);
      assert.equal(TABLE_HANDOFF in user, false, 'the hand-off is gone before the table\'s script returns');
      assert.equal(TABLE_HANDOFF in main, false, 'and it was never in the page\'s world');
    }
  }
  if (mutateBefore === order.length) page.mutate();
  if (eraseBefore === order.length) page.eraseListeners();
  await settle();
  const early = new Map(current.counts);
  if (taken === null) handOver();

  page.mutate(); // the page gets going
  await settle();
  return { page, counts: current.counts, early, taken };
}

function* permutations(items) {
  if (items.length <= 1) {
    yield items;
    return;
  }
  for (let i = 0; i < items.length; i++) {
    for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) yield [items[i], ...rest];
  }
}

function* subsets(items) {
  for (let mask = 0; mask < 1 << items.length; mask++) {
    yield items.filter((_, index) => mask & (1 << index));
  }
}

// ---------------------------------------------------------------------------
// Every order, every absence, every position of the first mutation
// ---------------------------------------------------------------------------

test('every spec runs exactly once, whatever loads, in whatever order, wherever the first mutation falls', async () => {
  let scenarios = 0;
  let onNewPath = 0;
  for (const parties of subsets(['B', 'R', 'T1', 'T2'])) {
    for (const order of permutations(parties)) {
      const positions = [null, ...order.map((_, index) => index), order.length];
      for (const mutateBefore of positions) {
        for (const replyAfterRelay of (order.includes('R') ? [false, true] : [false])) {
          const where = `${order.join(' ') || '(nothing)'} | first mutation before #${mutateBefore} | reply ${replyAfterRelay ? 'after relay' : 'last'}`;
          const { page, counts, taken } = await play({ order, mutateBefore, replyAfterRelay });
          scenarios += 1;

          for (const spec of FULL) {
            assert.equal(counts.get(label(spec)) || 0, 1, `${label(spec)} ran ${counts.get(label(spec)) || 0} times: ${where}`);
          }
          assert.ok(!page.listenedTypes().includes(GREETING), `still listening on the fixed name: ${where}`);
          assert.equal(page.observerCount(), 0, `an observer is still connected: ${where}`);

          // With a boot and a relay in one uninterrupted batch, the new path
          // is the one that served the frame.
          const uninterrupted = mutateBefore === null || mutateBefore === 0 || mutateBefore === order.length;
          const bootBeforeReply = !replyAfterRelay || order.indexOf('B') < order.indexOf('R');
          if (order.includes('B') && order.includes('R') && uninterrupted && bootBeforeReply) {
            assert.equal(taken, true, `the boot should have taken the delivery: ${where}`);
            onNewPath += 1;
          }
          if (!order.includes('B') || !order.includes('R')) {
            assert.equal(taken, false, `nothing can take a delivery without both: ${where}`);
          }
        }
      }
    }
  }
  assert.ok(scenarios > 500, `played ${scenarios} scenarios`);
  assert.ok(onNewPath > 100, `${onNewPath} of them were served by the boot`);
});

test('the page erases every listener on the document, or the delivery cannot be read: still exactly once', async () => {
  // `document.open()` and a late `document.write()` remove every listener on
  // the document, the boot's included, so the relay's delivery finds nobody
  // and the worker injects. What the boot ran from a table before that must
  // not run again; what it did not run must run once.
  let scenarios = 0;
  let afterAnEarlyRun = 0;
  for (const parties of subsets(['B', 'R', 'T1', 'T2'])) {
    for (const order of permutations(parties)) {
      const positions = [...order.map((_, index) => index), order.length];
      for (const eraseBefore of [null, ...positions]) {
        for (const unreadable of [false, true]) {
          if (eraseBefore === null && !unreadable) continue; // the first test plays those
          for (const mutateBefore of [null, order.length]) {
            for (const replyAfterRelay of (order.includes('R') ? [false, true] : [false])) {
              const where = `${order.join(' ') || '(nothing)'} | listeners erased before #${eraseBefore} | `
                + `${unreadable ? 'unreadable delivery' : 'good delivery'} | first mutation before #${mutateBefore} | `
                + `reply ${replyAfterRelay ? 'after relay' : 'last'}`;
              const { page, counts, early, taken } = await play({ order, mutateBefore, replyAfterRelay, eraseBefore, unreadable });
              scenarios += 1;
              if (early.size > 0 && taken === false) afterAnEarlyRun += 1;

              for (const spec of FULL) {
                assert.equal(counts.get(label(spec)) || 0, 1, `${label(spec)} ran ${counts.get(label(spec)) || 0} times: ${where}`);
              }
              assert.ok(!page.listenedTypes().includes(GREETING), `still listening on the fixed name: ${where}`);
              assert.equal(page.observerCount(), 0, `an observer is still connected: ${where}`);
              if (unreadable) assert.equal(taken, false, `an unreadable delivery is never taken: ${where}`);
            }
          }
        }
      }
    }
  }
  assert.ok(scenarios > 1000, `played ${scenarios} scenarios`);
  assert.ok(afterAnEarlyRun > 50, `${afterAnEarlyRun} of them fell back after a table had already run`);
});

test('the fallback after an early run injects only what the boot did not run', async () => {
  // Boot, relay and both tables meet; the tables run A, TOUCH and B at
  // document_start. Then the page calls document.open() before the worker
  // answers. Only LATE is left for the worker's injection.
  const { counts, early, taken } = await play({ order: ['B', 'R', 'T1', 'T2'], eraseBefore: 4 });
  assert.equal(taken, false);
  for (const spec of [A, TOUCH, B]) assert.equal(early.get(label(spec)), 1, `${label(spec)} ran early`);
  for (const spec of FULL) assert.equal(counts.get(label(spec)), 1, `${label(spec)} ran once in all`);
});

test('in an uninterrupted batch a table\'s specs run before the worker has answered, in every order', async () => {
  for (const order of permutations(['B', 'R', 'T1', 'T2'])) {
    const { early, counts, taken } = await play({ order });
    const where = order.join(' ');
    for (const spec of [A, TOUCH, B]) assert.equal(early.get(label(spec)), 1, `${label(spec)} had not run early: ${where}`);
    assert.equal(early.get(label(LATE)) || 0, 0, `${label(LATE)} is in no table: ${where}`);
    assert.equal(counts.get(label(LATE)), 1);
    assert.equal(taken, true);
  }
});

test('a table runs nothing early when no relay is there to vouch for the frame', async () => {
  for (const order of permutations(['B', 'T1', 'T2'])) {
    const { early, counts, taken } = await play({ order });
    assert.equal(early.size, 0, `ran early without a relay: ${order.join(' ')}`);
    assert.equal(taken, false);
    for (const spec of FULL) assert.equal(counts.get(label(spec)), 1, 'the fallback ran the whole list, once');
  }
});

test('a table that loads after the relay\'s delivery still adds nothing twice', async () => {
  // The boot has not seen a mutation yet, so it is still listening when the
  // worker's reply arrives and when the tables finally load.
  const { counts, taken, early } = await play({ order: ['B', 'R', 'T1', 'T2'], replyAfterRelay: true });
  assert.equal(taken, true);
  for (const spec of FULL) assert.equal(counts.get(label(spec)), 1);
  assert.equal(early.get(label(A)), 1);
});

test('a relay that gave up before the boot loaded: the fallback runs everything, the tables nothing', async () => {
  const { counts, taken, early } = await play({ order: ['R', 'B', 'T1'], replyAfterRelay: true });
  assert.equal(taken, false);
  for (const spec of FULL) assert.equal(counts.get(label(spec)), 1);
  assert.equal(early.get(label(A)), 1, 'from the fallback: the worker had already been asked');
});

test('a first mutation between the table and the relay costs the early run, never a second run', async () => {
  const { counts, taken, early } = await play({ order: ['B', 'T1', 'R'], mutateBefore: 2 });
  assert.equal(taken, false, 'the boot had stopped listening when the relay loaded');
  assert.equal(early.size, 0, 'and had dropped what the table brought');
  for (const spec of FULL) assert.equal(counts.get(label(spec)), 1);
});

// ---------------------------------------------------------------------------
// A window another same-origin window could have prepared
// ---------------------------------------------------------------------------

test('a prepared window, even one the page hides from its own world: everything runs once, through the worker', async () => {
  // The opener is same-origin. In the page's own world `opener` has been
  // redefined as a property (which is not a disowning: see the last test of
  // this file), so the boot there sees a clean top window; the relay and the
  // tables live in worlds the page cannot write to and see the opener as it is.
  // A listener the opener left on the fixed name cancels whatever is said.
  const around = ({ main, user, isolated, page }) => {
    for (const world of [main, user, isolated]) {
      world.top = world;
      world.parent = world;
      world.opener = world === main ? null : otherWindow({ sameOrigin: true });
    }
    EventTarget.prototype.addEventListener.call(page.doc, GREETING, (event) => {
      if (!String(event.detail).startsWith('b:')) event.preventDefault();
    });
  };
  for (const parties of subsets(['B', 'R', 'T1', 'T2'])) {
    for (const order of permutations(parties)) {
      for (const mutateBefore of [null, order.length]) {
        const where = `${order.join(' ') || '(nothing)'} | first mutation before #${mutateBefore}`;
        const { counts, early, taken, page } = await play({ order, mutateBefore, around });
        assert.equal(taken, false, `nothing in such a window is trusted to have taken a delivery: ${where}`);
        assert.equal(early.size, 0, `no table hands its specs to whatever answers there: ${where}`);
        for (const spec of FULL) {
          assert.equal(counts.get(label(spec)) || 0, 1, `${label(spec)} ran ${counts.get(label(spec)) || 0} times: ${where}`);
        }
        assert.ok(!page.listenedTypes().includes(GREETING), `still listening on the fixed name: ${where}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// A frame
// ---------------------------------------------------------------------------

test('a frame: no party says a word, and the worker runs everything once', async () => {
  // Whatever is registered there (an earlier build registered every frame),
  // each of the three files finds that it is not in a top-level window.
  const around = ({ main, user, isolated }) => {
    for (const world of [main, user, isolated]) {
      world.top = otherWindow({ sameOrigin: false, children: [world] });
    }
  };
  for (const parties of subsets(['B', 'R', 'T1', 'T2'])) {
    for (const order of permutations(parties)) {
      const where = order.join(' ') || '(nothing)';
      const { counts, early, taken, page } = await play({ order, around });
      assert.equal(taken, false, where);
      assert.equal(early.size, 0, where);
      for (const spec of FULL) {
        assert.equal(counts.get(label(spec)) || 0, 1, `${label(spec)} ran ${counts.get(label(spec)) || 0} times: ${where}`);
      }
      assert.equal(page.dispatched.length, 0, `something was said in a frame: ${where}`);
      assert.deepEqual(page.listenedTypes(), [], where);
    }
  }
});

// ---------------------------------------------------------------------------
// Not an invariant: the limit of the design, stated
// ---------------------------------------------------------------------------

test('the limit: an opener that prepared the window and then disowned it is seen by nobody, and can take the delivery', async () => {
  // `opener = null` is a real disowning: it reads null in every world. If the
  // browser kept the prepared Window, a listener the opener left on the fixed
  // name is first on the document, and nothing tells the parties so
  // (src/shared/left-to-worker.js). This test does not defend that outcome. It
  // pins what happens, so that the day the path can tell such a window apart,
  // the change shows here.
  const around = ({ main, user, isolated, page }) => {
    for (const world of [main, user, isolated]) {
      world.top = world;
      world.parent = world;
      world.opener = null;
    }
    EventTarget.prototype.addEventListener.call(page.doc, GREETING, (event) => {
      const said = String(event.detail);
      if (said.startsWith('b:')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      EventTarget.prototype.addEventListener.call(page.doc, said.slice(2), (delivery) => {
        delivery.preventDefault();
        delivery.stopImmediatePropagation();
      });
    });
  };
  const { counts, taken } = await play({ order: ['B', 'R'], around });
  assert.equal(taken, true, 'the relay is told its delivery was taken, and asks for no fallback');
  for (const spec of FULL) {
    assert.equal(counts.get(label(spec)) || 0, 0, `${label(spec)} ran, so the limit is not what it was`);
  }
});
