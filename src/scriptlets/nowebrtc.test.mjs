/**
 * nowebrtc (uBO: `nowebrtc`): `new RTCPeerConnection()` gives an object that
 * connects to nothing. 59 shipped rules, none with an argument.
 *
 * Node has no RTCPeerConnection, so the platform's is stood in for by a class
 * whose methods and accessors refuse a receiver that is not a real instance,
 * the way a platform object's do ("Illegal invocation"): private fields give
 * exactly that behaviour.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;

const { noWebrtc } = await import('./nowebrtc.js');

function makePlatformPeerConnection() {
  const constructed = [];
  class RTCPeerConnection {
    #state = 'new';

    constructor(configuration) { constructed.push(configuration); }
    close() { this.#state = 'closed'; return 'really closed'; }
    createDataChannel(label) { return { label, state: this.#state }; }
    createOffer() { return Promise.resolve(`offer:${this.#state}`); }
    setRemoteDescription() { return Promise.resolve(this.#state); }
    addIceCandidate() { return `candidate:${this.#state}`; }
    get connectionState() { return this.#state; }
    get onicecandidate() { return this.#state === '' ? null : null; }
    set onicecandidate(value) { this.#state = `${this.#state}`; }
    static generateCertificate() { return 'certificate'; }
  }
  Object.defineProperty(RTCPeerConnection.prototype, Symbol.toStringTag, {
    value: 'RTCPeerConnection', configurable: true,
  });
  return { RTCPeerConnection, constructed };
}

/** Install a platform stand-in under both names, run, and take both away again. */
function withPeerConnection(run, { alias = true } = {}) {
  const platform = makePlatformPeerConnection();
  globalThis.RTCPeerConnection = platform.RTCPeerConnection;
  if (alias) globalThis.webkitRTCPeerConnection = platform.RTCPeerConnection;
  try {
    return run(platform.RTCPeerConnection, platform.constructed);
  } finally {
    delete globalThis.RTCPeerConnection;
    delete globalThis.webkitRTCPeerConnection;
  }
}

test('`new RTCPeerConnection()` builds nothing, and what it returns still is one', () => {
  withPeerConnection((Native, constructed) => {
    noWebrtc();
    const pc = new window.RTCPeerConnection({ iceServers: [] });

    assert.deepEqual(constructed, [], 'the platform constructor never ran');
    assert.equal(pc instanceof window.RTCPeerConnection, true);
    assert.equal(pc instanceof Native, true);
    assert.equal(Object.getPrototypeOf(pc), Native.prototype);
    assert.deepEqual(Reflect.ownKeys(pc), [], 'nothing of its own for a page to list');
    assert.equal(Object.prototype.toString.call(pc), '[object RTCPeerConnection]');
    assert.equal(typeof pc, 'object');
  });
});

test('its four methods exist and do nothing', () => {
  withPeerConnection((Native) => {
    noWebrtc();
    const pc = new window.RTCPeerConnection();

    for (const method of ['close', 'createDataChannel', 'createOffer', 'setRemoteDescription']) {
      assert.equal(typeof pc[method], 'function', method);
      assert.equal(pc[method]('x'), undefined, `${method}() returns nothing`);
      assert.equal(pc[method], Native.prototype[method], `${method} is the prototype's, not a copy on the object`);
    }
    // What rules were written against: there is no promise to chain on.
    assert.throws(() => pc.createOffer().then(() => {}), TypeError);
  });
});

test('a page can hang its handlers on it; nothing of the platform\'s runs for it', () => {
  withPeerConnection(() => {
    noWebrtc();
    const pc = new window.RTCPeerConnection();
    const handler = () => {};

    pc.onicecandidate = handler; // a platform setter would refuse this object
    assert.equal(pc.onicecandidate, handler);
    assert.deepEqual(Reflect.ownKeys(pc), ['onicecandidate']);
    assert.equal('onicecandidate' in pc, true);
    assert.equal('close' in pc, true);
    assert.equal('nonsense' in pc, false);

    assert.equal(pc.connectionState, undefined, 'a platform getter is not run on it');
    assert.equal(pc.nonsense, undefined);
    assert.throws(() => pc.addIceCandidate(), TypeError, 'a method it does not stub refuses it, as the platform would');
  });
});

test('both names keep meaning the same function, and the prototype still points at it', () => {
  withPeerConnection((Native) => {
    noWebrtc();
    assert.notEqual(window.RTCPeerConnection, Native, 'the hook is installed');
    assert.equal(window.webkitRTCPeerConnection, window.RTCPeerConnection);
    assert.equal(window.RTCPeerConnection.prototype, Native.prototype);
    assert.equal(Native.prototype.constructor, window.RTCPeerConnection,
      '`pc.constructor` is the function the page knows, and no way back to the platform\'s');
    assert.deepEqual(new window.webkitRTCPeerConnection().createOffer(), undefined);
    assert.equal(new (new window.RTCPeerConnection()).constructor() instanceof Native, true);
  });
});

test('two different platform constructors are each hooked', () => {
  const second = makePlatformPeerConnection();
  withPeerConnection((Native, constructed) => {
    globalThis.webkitRTCPeerConnection = second.RTCPeerConnection;
    noWebrtc();
    assert.notEqual(window.webkitRTCPeerConnection, window.RTCPeerConnection);
    assert.equal(new window.RTCPeerConnection() instanceof Native, true);
    assert.equal(new window.webkitRTCPeerConnection() instanceof second.RTCPeerConnection, true);
    assert.deepEqual([constructed, second.constructed], [[], []]);
  });
});

test('the hook keeps the platform constructor\'s own properties, name and source', () => {
  withPeerConnection((Native) => {
    const keys = Reflect.ownKeys(Native).map(String);
    noWebrtc();
    const hook = window.RTCPeerConnection;
    assert.deepEqual(Reflect.ownKeys(hook).map(String), keys);
    assert.equal(hook.name, Native.name);
    assert.equal(hook.length, Native.length);
    assert.equal(String(hook), String(Native));
    assert.equal(hook.generateCertificate, Native.generateCertificate);
    assert.equal(Object.getPrototypeOf(hook), Object.getPrototypeOf(Native));
  });
});

test('called without `new`, the platform constructor\'s own refusal is what the page gets', () => {
  withPeerConnection(() => {
    noWebrtc();
    assert.throws(() => window.RTCPeerConnection(), TypeError);
  });
});

test('a subclass is inert too, and is an instance of itself', () => {
  withPeerConnection((Native, constructed) => {
    noWebrtc();
    class Tracked extends window.RTCPeerConnection { label() { return 'tracked'; } }
    const pc = new Tracked();
    assert.deepEqual(constructed, []);
    assert.equal(pc instanceof Tracked, true);
    assert.equal(pc instanceof Native, true);
    assert.equal(pc.label(), 'tracked');
    assert.equal(pc.createOffer(), undefined);
  });
});

test('a real connection that exists anyway gets a data channel that does nothing', () => {
  withPeerConnection((Native) => {
    const before = new Native();
    noWebrtc();

    const channel = before.createDataChannel('probe');
    assert.deepEqual(Object.keys(channel).sort(), ['close', 'send']);
    assert.equal(channel.close(), undefined);
    assert.equal(channel.send('x'), undefined);
    assert.notEqual(before.createDataChannel('again'), channel, 'a fresh one each time');

    // Only the channel is taken from a real connection; the rest is its own.
    assert.equal(before.close(), 'really closed');
    assert.equal(before.connectionState, 'closed');
  });
});

test('a page without RTCPeerConnection: nothing happens', () => {
  assert.equal(globalThis.RTCPeerConnection, undefined);
  noWebrtc();
  assert.equal(globalThis.RTCPeerConnection, undefined);
  assert.equal(globalThis.webkitRTCPeerConnection, undefined);
});

test('applied twice, it still works', () => {
  withPeerConnection((Native, constructed) => {
    noWebrtc();
    noWebrtc();
    const pc = new window.RTCPeerConnection();
    assert.deepEqual(constructed, []);
    assert.equal(pc instanceof Native, true);
    assert.equal(pc.createDataChannel('x'), undefined);
    assert.equal(pc.close(), undefined);
    assert.equal(window.webkitRTCPeerConnection, window.RTCPeerConnection);
  });
});

// ---------------------------------------------------------------------------
// The stand-in as an object
// ---------------------------------------------------------------------------

test('`__proto__` reads and writes as on any object, and adds nothing of its own', () => {
  withPeerConnection((Native) => {
    noWebrtc();
    const pc = new window.RTCPeerConnection();
    class Other {}

    assert.equal(pc.__proto__, Native.prototype);
    pc.__proto__ = Other.prototype;

    assert.deepEqual(Reflect.ownKeys(pc), []);
    assert.equal(Object.getPrototypeOf(pc), Other.prototype);
    assert.equal(pc instanceof Other, true);
    assert.equal(pc instanceof Native, false);
  });
});

test('Object.setPrototypeOf moves it like any object', () => {
  withPeerConnection((Native) => {
    noWebrtc();
    const pc = new window.RTCPeerConnection();
    class Other { hello() { return 'hello'; } }

    Object.setPrototypeOf(pc, Other.prototype);

    assert.equal(Object.getPrototypeOf(pc), Other.prototype);
    assert.equal(pc.hello(), 'hello');
    assert.equal(pc.close, undefined, 'what it no longer inherits it no longer has');
    assert.equal(pc instanceof Native, false);
  });
});

test('frozen, sealed or made non-extensible, it still answers like an object, and no error names a Proxy', () => {
  withPeerConnection((Native) => {
    noWebrtc();
    for (const lock of [Object.freeze, Object.seal, Object.preventExtensions]) {
      const pc = new window.RTCPeerConnection();
      const handler = () => {};
      pc.onicecandidate = handler;
      lock(pc);

      const messages = [];
      const attempt = (run) => { try { return run(); } catch (err) { messages.push(`${err.name}: ${err.message}`); return err; } };

      assert.equal(attempt(() => pc instanceof Native), true, lock.name);
      assert.equal(attempt(() => Object.getPrototypeOf(pc)), Native.prototype, lock.name);
      assert.equal(attempt(() => pc.__proto__), Native.prototype, lock.name);
      assert.equal(attempt(() => typeof pc.close), 'function', lock.name);
      assert.equal(attempt(() => pc.createOffer()), undefined, lock.name);
      assert.equal(attempt(() => pc.onicecandidate), handler, lock.name);
      assert.equal(attempt(() => pc.connectionState), undefined, lock.name);
      assert.equal(attempt(() => 'close' in pc), true, lock.name);
      assert.deepEqual(attempt(() => Reflect.ownKeys(pc)), ['onicecandidate'], lock.name);
      assert.equal(attempt(() => Object.getOwnPropertyDescriptor(pc, 'onicecandidate').value), handler, lock.name);
      assert.equal(attempt(() => Object.prototype.toString.call(pc)), '[object RTCPeerConnection]', lock.name);
      assert.equal(attempt(() => JSON.stringify(pc)), '{}', lock.name);
      assert.equal(Object.isExtensible(pc), false, lock.name);
      assert.deepEqual(messages, [], lock.name);
    }
  });
});

test('nothing a page puts on Object.prototype becomes one of the stand-in\'s traps', () => {
  withPeerConnection(() => {
    noWebrtc();
    const pc = new window.RTCPeerConnection();
    const traps = ['has', 'getOwnPropertyDescriptor', 'ownKeys', 'getPrototypeOf', 'defineProperty', 'deleteProperty'];
    const called = [];
    try {
      for (const trap of traps) {
        const descriptor = Object.create(null);
        descriptor.configurable = true;
        descriptor.value = (...args) => { called[called.length] = trap; return Reflect[trap](...args); };
        Object.defineProperty(Object.prototype, trap, descriptor);
      }
      void ('close' in pc);
      Reflect.getOwnPropertyDescriptor(pc, 'close');
      Reflect.ownKeys(pc);
      Reflect.getPrototypeOf(pc);
      pc.mine = 1;
      delete pc.mine;
    } finally {
      for (const trap of traps) delete Object.prototype[trap];
    }
    assert.deepEqual(called, []);
  });
});

// ---------------------------------------------------------------------------
// What the page may have done to the platform first, or does afterwards
// ---------------------------------------------------------------------------

test('a page that replaces Proxy afterwards is not handed the stand-in\'s insides', () => {
  withPeerConnection(() => {
    noWebrtc();
    const NativeProxy = Proxy;
    const seen = [];
    globalThis.Proxy = new NativeProxy(NativeProxy, {
      construct(target, args) { seen.push(Reflect.ownKeys(args[1])); return new target(...args); },
    });
    try {
      const pc = new window.RTCPeerConnection();
      assert.equal(pc.createOffer(), undefined);
    } finally {
      globalThis.Proxy = NativeProxy;
    }
    assert.deepEqual(seen, []);
  });
});

test('a name or a `constructor` the page guards with an accessor is not handed the hook', () => {
  const { RTCPeerConnection: Native } = makePlatformPeerConnection();
  const handed = [];
  let alias = Native;
  let constructor = Native;
  globalThis.RTCPeerConnection = Native;
  Object.defineProperty(globalThis, 'webkitRTCPeerConnection', {
    configurable: true,
    get() { return alias; },
    set(value) { handed.push('webkitRTCPeerConnection'); alias = value; },
  });
  Object.defineProperty(Native.prototype, 'constructor', {
    configurable: true,
    get() { return constructor; },
    set(value) { handed.push('constructor'); constructor = value; },
  });
  try {
    noWebrtc();
    assert.deepEqual(handed, []);
    assert.equal(new window.RTCPeerConnection().createOffer(), undefined, 'the name that could be hooked is');
  } finally {
    delete globalThis.RTCPeerConnection;
    delete globalThis.webkitRTCPeerConnection;
  }
});

test('a connection the page tries to build while another rule is reading an argument is inert too', async () => {
  const { hookCallable, textOf } = await import('./call-hooks.js');
  withPeerConnection((_Native, constructed) => {
    noWebrtc();
    const host = { m() { return 'native'; } };
    hookCallable(host, 'm', (_thisArg, callArgs) => { textOf(callArgs[0]); return undefined; });

    let inside;
    host.m({ toString() { inside = new window.RTCPeerConnection(); return ''; } });

    assert.deepEqual(constructed, []);
    assert.equal(inside.createOffer(), undefined);
  });
});

test('…and so is one built from inside a new.target the page controls', () => {
  withPeerConnection((_Native, constructed) => {
    noWebrtc();
    let inside;
    const newTarget = new Proxy(function () {}, {
      get(target, prop, receiver) {
        if (prop === 'prototype' && inside === undefined) inside = new window.RTCPeerConnection();
        return Reflect.get(target, prop, receiver);
      },
    });

    Reflect.construct(window.RTCPeerConnection, [], newTarget);

    assert.deepEqual(constructed, []);
    assert.equal(inside.createOffer(), undefined);
  });
});

test('what a locked stand-in refuses, it refuses in the words an object uses', () => {
  withPeerConnection((Native) => {
    noWebrtc();
    const key = Symbol('key');
    // The same operations on the stand-in and on a plain object of the same
    // class, which is what the stand-in has to pass for.
    const refusals = (object) => {
      const said = [];
      const attempt = (run) => { try { run(); said.push('no error'); } catch (err) { said.push(`${err.name}: ${err.message}`); } };
      object.kept = 1;
      for (const lock of [Object.seal, Object.freeze]) {
        lock(object);
        attempt(() => { object.added = 1; });
        attempt(() => { object[key] = 1; });
        attempt(() => { object.kept = 2; });
        attempt(() => { Object.defineProperty(object, 'defined', { value: 1 }); });
        attempt(() => { delete object.kept; });
        attempt(() => { Object.setPrototypeOf(object, null); });
      }
      return said;
    };
    const standIn = refusals(new window.RTCPeerConnection());
    const ordinary = refusals(Object.create(Native.prototype));

    assert.deepEqual(standIn, ordinary);
    assert.deepEqual(standIn.filter((text) => /proxy/i.test(text)), []);
    assert.ok(standIn.some((text) => /not extensible/.test(text)), 'precondition: this is strict code, and the refusals are errors');
  });
});

test('the accessors it quiets stay shaped like the platform\'s, and still answer for a real connection', () => {
  withPeerConnection((Native) => {
    const before = Object.getOwnPropertyDescriptor(Native.prototype, 'connectionState');
    const handlerBefore = Object.getOwnPropertyDescriptor(Native.prototype, 'onicecandidate');
    noWebrtc();
    const after = Object.getOwnPropertyDescriptor(Native.prototype, 'connectionState');
    const handlerAfter = Object.getOwnPropertyDescriptor(Native.prototype, 'onicecandidate');

    for (const [was, is] of [[before, after], [handlerBefore, handlerAfter]]) {
      assert.deepEqual([is.enumerable, is.configurable, typeof is.get, typeof is.set],
        [was.enumerable, was.configurable, typeof was.get, typeof was.set]);
      assert.equal(is.get.name, was.get.name);
      assert.equal(is.get.length, was.get.length);
      assert.equal(String(is.get), String(was.get));
      assert.deepEqual(Reflect.ownKeys(is.get).sort(), Reflect.ownKeys(was.get).sort());
    }
    assert.equal(String(handlerAfter.set), String(handlerBefore.set));

    const real = Reflect.construct(Native, []);
    assert.equal(after.get.call(real), 'new', 'a real connection reads its own state');
    assert.equal(new window.RTCPeerConnection().connectionState, undefined);
  });
});
