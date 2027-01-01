/**
 * left-to-worker.js — which documents the document-start path does not serve.
 *
 * `leftToWorker`: every party of the channel asks it before it says a word,
 * and stays silent when the answer is yes. The path serves top-level documents
 * only; a frame, a prerendering document and a window another same-origin
 * window could have prepared are left to the worker's own injection.
 *
 * `windowMayBePrepared`: could another window of this origin have reached
 * into this one before our document_start scripts ran? The channel stands on
 * "no page script has run here yet", and a same-origin window that already
 * exists — an opener, and for a frame a parent or a sibling — can make that
 * false.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { otherWindow } from '../../tests/helpers/fake-worlds.mjs';
import { leftToWorker, windowMayBePrepared } from './left-to-worker.js';

const same = (...children) => otherWindow({ sameOrigin: true, children });
const cross = (...children) => otherWindow({ sameOrigin: false, children });
/** This world's own global: a top window with nothing around it, until a test says otherwise. */
function self() {
  const win = { length: 0, opener: null };
  win.top = win;
  win.parent = win;
  return win;
}
const under = (win, top) => { win.top = top; return win; };

test('a top window that nobody opened is not prepared', () => {
  assert.equal(windowMayBePrepared(self()), false);
});

test('a readable top, parent or opener means prepared; an unreadable one does not', () => {
  const inSameTop = self();
  under(inSameTop, same(inSameTop));
  assert.equal(windowMayBePrepared(inSameTop), true, 'a frame of the page itself');

  const inCrossTop = self();
  under(inCrossTop, cross(inCrossTop));
  assert.equal(windowMayBePrepared(inCrossTop), false, 'a third-party frame, alone in its parent');

  const opened = self();
  opened.opener = same();
  assert.equal(windowMayBePrepared(opened), true, 'a popup of a same-origin page');

  const openedAcross = self();
  openedAcross.opener = cross();
  assert.equal(windowMayBePrepared(openedAcross), false);
});

test('a same-origin sibling under a cross-origin parent is found by walking the frames', () => {
  // top (cross-origin) holds this frame and another of this frame's origin.
  // The sibling reaches this window through `parent.frames`, which a
  // cross-origin parent lets it index.
  const me = self();
  under(me, cross(me, same()));
  assert.equal(windowMayBePrepared(me), true);

  const alone = self();
  under(alone, cross(alone, cross()));
  assert.equal(windowMayBePrepared(alone), false, 'two unrelated third-party frames');
});

test('it is found however deep it sits, and under whichever branch', () => {
  const me = self();
  const mine = cross(me); // my cross-origin parent
  under(me, cross(cross(cross(same())), mine));
  assert.equal(windowMayBePrepared(me), true, 'a cousin three frames down another branch');

  const nested = self();
  const parent = same(nested); // a same-origin parent below a cross-origin top
  under(nested, cross(parent));
  assert.equal(windowMayBePrepared(nested), true);
});

test('a same-origin parent that hid itself is still found from the top', () => {
  // `parent` and `opener` are ordinary properties in the page's own world:
  // the window that prepared this one can have overwritten both there.
  const me = self();
  const parent = same(me);
  under(me, cross(parent));
  me.parent = me;
  me.opener = null;
  assert.equal(windowMayBePrepared(me), true, 'the top\'s frames are not the page\'s to rewrite');
});

test('the walk is bounded, and past the bound the answer is yes', () => {
  const me = self();
  const many = Array.from({ length: 80 }, () => cross());
  under(me, cross(me, ...many));
  assert.equal(windowMayBePrepared(me), true, 'more windows than it will look at: not known to be clean');

  const few = self();
  under(few, cross(few, ...Array.from({ length: 20 }, () => cross())));
  assert.equal(windowMayBePrepared(few), false);
});

test('a window that will not be counted or indexed is treated as prepared', () => {
  const me = self();
  const top = cross(me);
  Object.defineProperty(top, 'length', { get() { throw new Error('no'); } });
  under(me, top);
  assert.equal(windowMayBePrepared(me), true);

  const odd = self();
  const oddTop = cross(odd);
  Object.defineProperty(oddTop, 1, { get() { throw new Error('no'); } });
  oddTop.length = 2;
  under(odd, oddTop);
  assert.equal(windowMayBePrepared(odd), true);

  const blind = self();
  Object.defineProperty(blind, 'top', { get() { throw new Error('no'); } });
  assert.equal(windowMayBePrepared(blind), true, 'a world that will not say where it sits');
  assert.equal(windowMayBePrepared({}), false, 'no window tree at all: a test harness, not a frame');
});

test('only what a cross-origin window lets anyone read is touched on another window', () => {
  const touched = new Set();
  const watch = (win) => new Proxy(win, {
    get(target, key, receiver) {
      touched.add(String(key));
      return Reflect.get(target, key, receiver);
    },
  });
  const me = self();
  const top = watch(cross(me, watch(cross(watch(cross()))), watch(cross())));
  under(me, top);
  me.opener = watch(cross());
  assert.equal(windowMayBePrepared(me), false);
  const allowed = new Set(['location', 'length', '0', '1', '2']);
  assert.deepEqual([...touched].filter((key) => !allowed.has(key)), [], 'nothing else is read off another window');
});

// ---------------------------------------------------------------------------
// leftToWorker: top-level documents only
// ---------------------------------------------------------------------------

test('a top-level document that nobody opened is served', () => {
  const win = self();
  win.document = {};
  assert.equal(leftToWorker(win), false);
});

test('a frame is left to the worker, without a look at any other window', () => {
  // Whatever stands around it: nothing but its own `top` is read, and that
  // only to see that it is another window.
  const untouchable = new Proxy({}, {
    get() { throw new Error('another window was touched'); },
    has() { throw new Error('another window was touched'); },
    ownKeys() { throw new Error('another window was touched'); },
  });
  const win = { length: 0, document: {} };
  for (const key of ['parent', 'opener']) {
    Object.defineProperty(win, key, { get() { throw new Error(`${key} was read`); } });
  }
  win.top = untouchable;
  assert.equal(leftToWorker(win), true);
});

test('a frame is left to the worker even alone among windows it cannot read', () => {
  const win = self();
  win.document = {};
  under(win, cross(win));
  assert.equal(windowMayBePrepared(win), false, 'nobody could have prepared it');
  assert.equal(leftToWorker(win), true, 'and still: frames are not served in this release');
});

test('a document that is being prerendered is left to the worker', () => {
  const win = self();
  win.document = { prerendering: true };
  assert.equal(leftToWorker(win), true);
  win.document = { prerendering: false };
  assert.equal(leftToWorker(win), false);
});

test('a top-level window with an opener it can read is left to the worker; with one it cannot, it is served', () => {
  const opened = self();
  opened.document = {};
  opened.opener = same();
  assert.equal(leftToWorker(opened), true);
  opened.opener = cross();
  assert.equal(leftToWorker(opened), false);
});

test('a world that will not say where it sits, or has no window at all, is left to the worker', () => {
  const win = self();
  Object.defineProperty(win, 'top', { get() { throw new Error('no'); } });
  assert.equal(leftToWorker(win), true);
  assert.equal(leftToWorker({}), true);
  const noDocument = self();
  Object.defineProperty(noDocument, 'document', { get() { throw new Error('no'); } });
  assert.equal(leftToWorker(noDocument), true);
});
