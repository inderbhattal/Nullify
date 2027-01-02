/**
 * left-to-worker.js — which documents the document-start path does not serve
 * (flag `docStartScriptlets`).
 *
 * Every script of ours that runs at `document_start` asks `leftToWorker`
 * before it does anything else, and does nothing more when the answer is yes:
 * no greeting, no listener, no delivery. Such a document gets its scriptlets
 * from the worker's own injection, at the time and in the way every document
 * does without the flag.
 *
 * The module is bundled into MAIN-world scripts, so it names neither the
 * product nor what it does. There it is also the first thing evaluated, in a
 * window that may already be the page's (src/scriptlets/main-gate.js), and
 * the only thing evaluated where the answer is yes. So it stands alone: it
 * imports nothing, its top level is two function declarations and a number,
 * and all it does is read properties. No builtin is called, and nothing of
 * ours is handed to one.
 */

// How many windows `windowMayBePrepared` will look at before it stops looking
// and answers yes.
const WINDOW_WALK_LIMIT = 64;

/**
 * Is this document left to the worker's own injection?
 *
 * The document-start path serves top-level documents only, in this release:
 *
 *   - A frame is left to the worker. Its window can be reached before a
 *     `document_start` script runs in it by its parent, by a sibling, by any
 *     window of its origin that holds a handle to it, in more ways than can
 *     be told from inside; and a frame that is declined after the fact gets
 *     its scriptlets later under the flag than without it. So a frame is not
 *     asked anything. Nothing but this window's own `top` is read to tell:
 *     a page cannot redefine `top`, not even in its own world.
 *   - A document that is being prerendered is left to the worker. The worker
 *     tells a frame from a top-level document by the frame id Chrome gives
 *     it, and Chrome is documented to give a prerendered document another id
 *     than the top-level one until it is activated. The two sides have to
 *     agree, or the worker would inject beside a boot that has already run.
 *     Declining here agrees with the worker whichever id it sees, because the
 *     content script says so as well.
 *   - A top-level window that another window of its origin could have
 *     prepared is left to the worker (`windowMayBePrepared`, below).
 *
 * The relay and the tables are the ones whose answer counts: they run in
 * worlds a page cannot write to. The content script, in the relay's world,
 * asks the same question, so the worker and the page never disagree about
 * which way a document is served.
 *
 * @param {object} env this world's global
 * @returns {boolean}
 */
export function leftToWorker(env) {
  try {
    if (env.top !== env) return true;
    const doc = env.document;
    if (!doc || doc.prerendering === true) return true;
  } catch {
    return true; // a world that will not say where it sits is not one to serve
  }
  return windowMayBePrepared(env);
}

/**
 * Could another window of this origin have reached into this one before our
 * `document_start` scripts ran?
 *
 * Everything the channel promises rests on "no page script has run here yet".
 * That is not true of every window. A browser may keep the Window of a frame's
 * (or a popup's) initial about:blank for the same-origin document loaded into
 * it next, and a same-origin window that already exists can in any case reach
 * a new one between its creation and its first script: replace
 * `EventTarget.prototype.addEventListener` there, or listen on the fixed name
 * and cancel whatever is said. Whether Chrome reuses the Window is what the
 * `window-reuse` probe of the detector fixture settles; until it has run in a
 * browser, such windows are left to the worker's own injection.
 *
 * So every party asks this first (through `leftToWorker`), and a party that
 * is told yes does not greet at all. The relay and the tables are the ones
 * whose answer counts: they run in worlds the page cannot write to, where
 * `top`, `parent` and `opener` are what the browser made them. In the
 * page's own world `parent` and `opener` are ordinary properties the
 * preparing window may have overwritten, so the boot's answer there is a
 * second line, not the first. (One write does reach every world, because the
 * browser itself acts on it: setting `opener` to null. See the second limit
 * below.)
 *
 * The answer is yes when any window other than this one can be read:
 *   - `parent` or `opener`;
 *   - any window in the tree below `top`, which finds a same-origin frame
 *     wherever it sits: a sibling under a cross-origin parent reaches this
 *     window through `parent.frames`, and is found the same way.
 * For the top-level documents this path serves, that comes down to an opener
 * that can be read: at `document_start` such a window has no frames yet. The
 * walk is kept whole, so that the answer is right for any window it is asked
 * about. It is bounded, and past the bound the answer is yes.
 *
 * What this cannot see, and what the channel therefore does not promise. A
 * window of this origin that merely holds a handle to this one is in no tree:
 * a pop-up this tab opened earlier, say, which still has `opener` when the tab
 * reloads. If its script runs between the new document's commit and the
 * `document_start` scripts, it can listen for the fixed greeting on the new
 * document, cancel the relay's greeting, read the name in it and cancel the
 * delivery. The relay is then told "taken", no fallback is asked for, and the
 * document runs no scriptlet. Nothing in the protocol closes that: whatever a
 * MAIN-world boot can say through the document, a window with its hands on
 * that document can say too, and nothing tells the two apart. (The same
 * window can defeat page-world scriptlets on the injected path as well, by
 * reaching what they hook before they do.) It is a limit of the design, not a
 * case this function misses: it is written down here and in the release
 * checklist, and the `opener-reach` probe of the detector fixture says
 * whether a given browser lets such a window in that early.
 *
 * The same limit seen from the other side: an opener can erase itself. For a
 * top-level window `opener` is all this function has to go by, and the window
 * that opened another can set that one's `opener` to null before it loads
 * anything into it (`const w = window.open(''); …; w.opener = null;
 * w.location = …`). That is a real disowning, which the browser records, so
 * `opener` then reads null in every world, this one included. If the browser
 * keeps the Window of the pop-up's first, empty document for the same-origin
 * document loaded next, whatever the opener wrote there first (a replaced
 * `EventTarget.prototype.addEventListener`, a listener on the fixed name) is
 * there when our scripts run, and nothing says so: the relay, the tables and
 * the bundle's gate all serve a window whose natives are the page's. Nothing
 * in the protocol closes that either, and no sign of it is known that a
 * `document_start` script could read and the opener could not erase: the
 * window's name, its referrer, its copy of the session storage and its
 * history are all the opener's to set or to clear, and which tab opened a tab
 * is known to the worker only, after the fact, and is true of every tab a
 * link opened. It is the same limit of the design, written down in the same
 * places. The pop-up variant of the `window-reuse` probe says whether a
 * given browser keeps such a Window, and the release checklist what follows
 * for the flag: it does not go on by default while a disowned pop-up keeps a
 * prepared Window and this path cannot tell such a window apart.
 *
 * Only what a cross-origin window lets anyone read is touched on another
 * window: `location` (whose `href` throws across origins, which is the
 * test), `length` and the indexed frames. No prototype method is called:
 * this also runs in the page's world.
 *
 * @param {object} env this world's global
 * @returns {boolean}
 */
export function windowMayBePrepared(env) {
  const readable = (other) => {
    if (!other || other === env) return false;
    try {
      return typeof other.location.href === 'string';
    } catch {
      return false; // a cross-origin window: it cannot reach into this one
    }
  };
  try {
    if (readable(env.parent) || readable(env.opener)) return true;
    const top = env.top;
    if (!top) return false; // no window tree: not a frame at all
    const queue = [top];
    for (let at = 0; at < queue.length; at++) {
      const win = queue[at];
      if (readable(win)) return true;
      const count = win.length;
      if (typeof count !== 'number') continue;
      for (let i = 0; i < count; i++) {
        if (queue.length >= WINDOW_WALK_LIMIT) return true; // more than we will look at
        const child = win[i];
        if (child) queue[queue.length] = child;
      }
    }
    return false;
  } catch {
    return true; // a window that will not say where it sits is not one to trust
  }
}
