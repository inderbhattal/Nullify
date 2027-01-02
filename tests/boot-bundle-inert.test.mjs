/**
 * dist/scriptlets-main.js does nothing at all in a document that is left to
 * the worker (flag `docStartScriptlets`).
 *
 * The bundle runs in the page's own realm. Where another window of the same
 * origin could have prepared that realm, its builtins may already be the
 * page's: a `Map.prototype.set` the page replaced would be called with every
 * scriptlet name and function while the registry builds its table, and a
 * stack trace taken inside it names the extension's URL. So the bundle's entry
 * asks `leftToWorker` before anything else of it is evaluated, and in a
 * declined window loading it must hand nothing to a builtin the page can
 * replace: not our tables, not a module's top-level `new Set([...])`, not the
 * bundler's own helpers. The build does that by putting a gate in front of
 * the boot (src/scriptlets/main-gate.js, `GateFirstPlugin` in
 * webpack.config.js).
 *
 * Tested on the bundle itself, built here the way a release build builds it:
 * the property is one of the emitted file, not of any one module. Every
 * function the realm offers is replaced by a recording stand-in first, and so
 * are the entry points of the DOM the boot uses.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { makeDocument, makeWorld, otherWindow } from './helpers/fake-worlds.mjs';
import { GREETING } from '../src/shared/scriptlet-channel.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let built = null;
/** The bundle, built once per run into a directory of its own (never dist/). */
function bootBundle() {
  if (built === null) {
    built = (async () => {
      const { default: webpack } = await import('webpack');
      const { default: makeConfig } = await import('../webpack.config.js');
      const config = makeConfig({}, { mode: 'production' });
      const out = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-bundle-'));
      try {
        const compiler = webpack({
          ...config,
          mode: 'production',
          context: ROOT,
          entry: {
            'scriptlets-main': config.entry['scriptlets-main'],
            'scriptlets-gate': config.entry['scriptlets-gate'],
          },
          output: { ...config.output, path: out, clean: false },
          // The stylesheet and WASM copies belong to other entries.
          plugins: config.plugins.filter((plugin) => plugin.constructor.name === 'GateFirstPlugin'),
        });
        const stats = await new Promise((resolve, reject) => {
          compiler.run((err, result) => (err ? reject(err) : resolve(result)));
        });
        await new Promise((resolve) => { compiler.close(resolve); });
        assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }));
        assert.deepEqual(fs.readdirSync(out), ['scriptlets-main.js'], 'one file: the gate is part of it, not beside it');
        return fs.readFileSync(path.join(out, 'scriptlets-main.js'), 'utf8');
      } finally {
        fs.rmSync(out, { recursive: true, force: true });
      }
    })();
  }
  return built;
}

/**
 * A window in a realm of its own, in which every function a page could have
 * replaced records how it is called.
 *
 * @param {(world: object) => void} place where the window sits: its opener,
 *   its top. `world.top === world` and `world.parent === world` are rewritten
 *   to the realm's own global.
 * @returns {{ run: (code: string) => void, seen: Array<{what: string, args: unknown[]}>, page: object }}
 */
function instrumentedWindow(place) {
  const seen = [];
  const wrapped = new WeakSet();
  const recording = (fn, what) => {
    const stand = new Proxy(fn, {
      apply(target, self, args) {
        seen.push({ what, self, args });
        return Reflect.apply(target, self, args);
      },
      construct(target, args, newTarget) {
        seen.push({ what: `new ${what}`, self: undefined, args });
        return Reflect.construct(target, args, newTarget);
      },
    });
    wrapped.add(stand);
    return stand;
  };
  /** Replace every function-valued member of `holder`, accessors included. */
  const instrument = (holder, label) => {
    for (const key of Reflect.ownKeys(holder)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(holder, key);
      if (!descriptor.configurable && !descriptor.writable) continue; // not replaceable by a page either
      const name = `${label}.${String(key)}`;
      const next = { ...descriptor };
      let changed = false;
      for (const slot of ['value', 'get', 'set']) {
        if (typeof descriptor[slot] === 'function' && !wrapped.has(descriptor[slot])) {
          next[slot] = recording(descriptor[slot], slot === 'value' ? name : `${slot} ${name}`);
          changed = true;
        }
      }
      if (changed && descriptor.configurable) Reflect.defineProperty(holder, key, next);
      else if (changed && 'value' in descriptor) holder[key] = next.value;
    }
  };

  const context = vm.createContext({});
  const realm = vm.runInContext('globalThis', context);
  // The language's own: every global, its statics and its prototype, and the
  // iterator prototypes no global names.
  const holders = new Map();
  for (const key of Reflect.ownKeys(realm)) {
    const value = Reflect.getOwnPropertyDescriptor(realm, key).value;
    if (value === realm || (typeof value !== 'function' && (typeof value !== 'object' || value === null))) continue;
    holders.set(value, String(key));
    if (typeof value === 'function' && value.prototype) holders.set(value.prototype, `${String(key)}.prototype`);
  }
  const hidden = vm.runInContext(`({
    ArrayIterator: Object.getPrototypeOf([][Symbol.iterator]()),
    MapIterator: Object.getPrototypeOf(new Map()[Symbol.iterator]()),
    SetIterator: Object.getPrototypeOf(new Set()[Symbol.iterator]()),
    StringIterator: Object.getPrototypeOf(''[Symbol.iterator]()),
    RegExpStringIterator: Object.getPrototypeOf(/x/[Symbol.matchAll]('')),
    Generator: Object.getPrototypeOf(function* () {}).prototype,
    AsyncFunction: Object.getPrototypeOf(async function () {}),
    TypedArray: Object.getPrototypeOf(Uint8Array),
    TypedArrayPrototype: Object.getPrototypeOf(Uint8Array.prototype),
  })`, context);
  for (const [label, value] of Object.entries(hidden)) holders.set(value, label);
  for (const [holder, label] of holders) instrument(holder, label);
  instrument(realm, 'globalThis'); // the constructors and functions themselves

  // The DOM the boot reaches for, from the fake worlds; its entry points
  // record too. A page replaces `EventTarget.prototype.addEventListener` as
  // easily as `Map.prototype.set`.
  const page = makeDocument();
  const world = makeWorld(page);
  place(world);
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent']) {
    Object.defineProperty(world.EventTarget.prototype, name, {
      configurable: true,
      writable: true,
      value: recording(world.EventTarget.prototype[name], `EventTarget.prototype.${name}`),
    });
  }
  for (const name of ['EventTarget', 'Event', 'CustomEvent', 'MutationObserver']) {
    world[name] = recording(world[name], name);
  }
  world.crypto = { getRandomValues: recording((array) => globalThis.crypto.getRandomValues(array), 'crypto.getRandomValues') };
  for (const [key, value] of Object.entries(world)) {
    realm[key] = value === world ? realm : value;
  }

  return {
    seen,
    page,
    run(code) {
      seen.length = 0;
      new vm.Script(code, { filename: 'scriptlets-main.js' }).runInContext(context);
    },
  };
}

const describe = (calls) => calls.slice(0, 12).map(({ what, args }) => {
  const shown = args.map((arg) => (typeof arg === 'function' ? `function ${arg.name || '(anonymous)'}` : typeof arg === 'string' ? JSON.stringify(arg.slice(0, 40)) : typeof arg));
  return `${what}(${shown.join(', ')})`;
});

const LEFT_TO_WORKER = [
  ['a top-level window whose opener can read it', (world) => { world.opener = otherWindow({ sameOrigin: true }); }],
  ['a frame', (world) => { world.top = otherWindow({ sameOrigin: false, children: [world] }); }],
  ['a frame under a top of its own origin', (world) => { world.top = otherWindow({ sameOrigin: true, children: [world] }); }],
  ['a document that is being prerendered', (world) => { world.document.prerendering = true; }],
];

for (const [what, place] of LEFT_TO_WORKER) {
  test(`in ${what}, loading the bundle calls nothing a page could have replaced`, async () => {
    const code = await bootBundle();
    const { run, seen, page } = instrumentedWindow(place);
    run(code);
    assert.deepEqual(describe(seen), [], 'no builtin was called at all, so nothing of ours can have reached one');
    assert.equal(page.dispatched.length, 0, 'nothing was said on the document');
    assert.deepEqual(page.listenedTypes(), [], 'and nothing listens on it');
    assert.equal(page.observerCount(), 0);
  });
}

test('in a document the path serves, the same instruments see the bundle at work', async () => {
  // The control: if the stand-ins recorded nothing here, the tests above would
  // pass for a bundle that did everything.
  const code = await bootBundle();
  const { run, seen, page } = instrumentedWindow(() => {});
  run(code);
  const names = new Set(seen.flatMap(({ args }) => args).filter((arg) => typeof arg === 'string'));
  assert.ok(seen.length > 100, `the registry alone is hundreds of calls; saw ${seen.length}`);
  assert.ok(names.has('set-constant') || names.has('noeval'),
    'a scriptlet\'s name reaches a builtin while the table is built: this is what a prepared window must not see');
  assert.ok(seen.some(({ args }) => args.some((arg) => typeof arg === 'function')), 'and so do its functions');
  assert.deepEqual(page.listenedTypes(), [GREETING], 'the boot is listening for its partners');
  assert.equal(page.dispatched.length, 1, 'and has greeted');
});
