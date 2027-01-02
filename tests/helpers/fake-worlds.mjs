/**
 * Two JavaScript worlds over one document, for the document-start channel
 * tests (flag `docStartScriptlets`).
 *
 * A page's MAIN world and an extension's isolated world share the DOM and
 * nothing else: each has its own `EventTarget.prototype`, its own
 * `CustomEvent`, its own `JSON`. `makeWorld()` hands out a set of classes per
 * world over one shared `document`, so a test can replace a "native" in the
 * page's world and see that the other world — and anything captured before the
 * replacement — is untouched, without ever modifying Node's own prototypes.
 *
 * The document records what a page could observe: listeners currently
 * attached per event type, and every event dispatched on it.
 */

/**
 * One document. `mutate()` stands for the parser (or anything else) adding a
 * node: observers are told in a microtask, which is when a real
 * MutationObserver callback runs — after the current script, before the next.
 */
// The bookkeeping reads an event the way the platform would, not through a
// world's own `detail` accessor, which a test may have replaced.
const readPlatformDetail = Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail').get;
function platformDetail(event) {
  try {
    return readPlatformDetail.call(event);
  } catch {
    return undefined; // not a CustomEvent
  }
}

export function makeDocument() {
  const listeners = new Map(); // type -> Set<listener>
  const observers = new Set();
  const dispatched = [];

  class DocumentTarget extends EventTarget {
    addEventListener(type, listener, options) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
      return super.addEventListener(type, listener, options);
    }

    removeEventListener(type, listener, options) {
      listeners.get(type)?.delete(listener);
      return super.removeEventListener(type, listener, options);
    }

    dispatchEvent(event) {
      dispatched.push({ type: event.type, detail: platformDetail(event), cancelable: event.cancelable });
      return super.dispatchEvent(event);
    }
  }

  const doc = new DocumentTarget();

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.records = [];
    }

    observe(target, options) {
      this.target = target;
      this.options = options;
      observers.add(this);
    }

    disconnect() {
      observers.delete(this);
      this.records = [];
    }

    takeRecords() {
      const records = this.records;
      this.records = [];
      return records;
    }
  }

  return {
    doc,
    DocumentTarget,
    MutationObserver: FakeMutationObserver,
    /** Listeners attached right now for `type`. */
    listenerCount: (type) => listeners.get(type)?.size ?? 0,
    /** Event types that have at least one listener right now. */
    listenedTypes: () => [...listeners].filter(([, set]) => set.size > 0).map(([type]) => type),
    dispatched,
    observerCount: () => observers.size,
    /**
     * What `document.open()` (or a late `document.write()`) does: every event
     * listener on the document is gone, whoever added it. Observers stay.
     */
    eraseListeners() {
      for (const [type, set] of listeners) {
        for (const listener of set) EventTarget.prototype.removeEventListener.call(doc, type, listener);
        set.clear();
      }
    },
    mutate(record = { type: 'childList' }) {
      for (const observer of observers) {
        observer.records.push(record);
        queueMicrotask(() => {
          if (!observers.has(observer) || observer.records.length === 0) return;
          observer.callback(observer.takeRecords(), observer);
        });
      }
    },
  };
}

/**
 * The globals one world sees. Every class is this world's own subclass, so
 * `world.CustomEvent.prototype` can be replaced or broken by a "page" without
 * reaching the other world.
 */
export function makeWorld(page) {
  class WorldEventTarget extends page.DocumentTarget {}
  class WorldEvent extends Event {}
  class WorldCustomEvent extends CustomEvent {
    // An own accessor, as in a browser: `CustomEvent.prototype` owns `detail`.
    get detail() { return super.detail; }
  }
  // `preventDefault` is reached through WorldEvent.prototype; give it an own
  // slot a test can overwrite.
  WorldEvent.prototype.preventDefault = function preventDefault() {
    return Event.prototype.preventDefault.call(this);
  };

  const world = {
    document: page.doc,
    EventTarget: WorldEventTarget,
    Event: WorldEvent,
    CustomEvent: WorldCustomEvent,
    MutationObserver: page.MutationObserver,
    crypto: globalThis.crypto,
    opener: null,
    length: 0,
  };
  // A top-level window that nobody opened, until a test places it elsewhere:
  // the document-start path serves no other kind.
  world.top = world;
  world.parent = world;
  return world;
}

/**
 * Another window, as script in this one sees it. Same-origin: its location
 * can be read. Cross-origin: reading `location.href` throws, while `length`,
 * indexed frames, `top`, `parent` and `opener` stay readable, as in a
 * browser. `children` may include a world's own global, which puts that world
 * into the tree (its `parent` is set; `top` is the caller's to set).
 */
export function otherWindow({ sameOrigin, children = [] }) {
  const win = { length: children.length, opener: null };
  children.forEach((child, index) => {
    win[index] = child;
    child.parent = win;
  });
  Object.defineProperty(win, 'location', {
    get() {
      if (sameOrigin) return { href: 'https://site.example/other' };
      return {
        get href() {
          const blocked = new Error('Blocked a frame from accessing a cross-origin frame.');
          blocked.name = 'SecurityError';
          throw blocked;
        },
      };
    },
  });
  return win;
}

/** Let queued microtasks (observer callbacks) run. */
export async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}
