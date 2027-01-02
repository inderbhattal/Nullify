/**
 * Loading the scriptlet registry must change nothing.
 *
 * The boot-key bundle is loaded only into frames that have a scriptlet to run.
 * The document-start bundle (flag `docStartScriptlets`) is evaluated in every
 * frame of every filtered site, in the page's own world, whether or not a rule
 * applies there — and on YouTube beside the shield, in either order. So
 * evaluating every scriptlet module has to be inert: a hook installed, a
 * global defined or a DOM call made as a module loads would be a change to
 * every page on the web, with no rule asking for it.
 *
 * Own file, own process: the snapshot has to be taken before anything has
 * imported a scriptlet.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// What the scriptlets reach for in a page. Each stand-in records every write,
// every definition and every call, and answers reads with nothing.
const touched = [];
function recorder(label) {
  return new Proxy(function stub() {}, {
    get: (_target, key) => (key === Symbol.toPrimitive || key === 'then' ? undefined : undefined),
    set: (_target, key) => { touched.push(`${label}.${String(key)} = …`); return true; },
    defineProperty: (_target, key) => { touched.push(`defineProperty(${label}, ${String(key)})`); return true; },
    deleteProperty: (_target, key) => { touched.push(`delete ${label}.${String(key)}`); return true; },
    apply: () => { touched.push(`${label}()`); return undefined; },
    construct: () => { touched.push(`new ${label}()`); return {}; },
  });
}

globalThis.window = globalThis;
for (const name of ['document', 'location', 'localStorage', 'sessionStorage', 'XMLHttpRequest', 'Element', 'Node', 'HTMLElement']) {
  if (!(name in globalThis)) globalThis[name] = recorder(name);
}

const WATCHED = {
  globalThis,
  'Object.prototype': Object.prototype,
  'Function.prototype': Function.prototype,
  'Array.prototype': Array.prototype,
  'String.prototype': String.prototype,
  'Promise.prototype': Promise.prototype,
  'Map.prototype': Map.prototype,
  'Set.prototype': Set.prototype,
  'EventTarget.prototype': EventTarget.prototype,
  'Event.prototype': Event.prototype,
  'CustomEvent.prototype': CustomEvent.prototype,
  'Response.prototype': Response.prototype,
  'Request.prototype': Request.prototype,
  JSON,
  Reflect,
  Object,
  Math,
  console,
};

const snapshot = () => Object.fromEntries(Object.entries(WATCHED).map(([label, object]) =>
  [label, Reflect.ownKeys(object).map((key) => [String(key), Object.getOwnPropertyDescriptor(object, key)])]));

test('evaluating every scriptlet module hooks nothing, defines nothing and touches no DOM', async () => {
  const before = snapshot();
  const toStringBefore = Function.prototype.toString;

  const { REGISTRY, createDispatcher } = await import('./registry.js');

  assert.ok(REGISTRY.size > 80, 'precondition: the whole table was loaded');
  const after = snapshot();
  for (const label of Object.keys(WATCHED)) {
    assert.deepStrictEqual(after[label], before[label], `${label} changed while the scriptlets loaded`);
  }
  assert.equal(Function.prototype.toString, toStringBefore, 'no toString mask is installed until a scriptlet needs one');
  assert.deepEqual(touched, [], 'nothing was written to, defined on, or called on a page object');

  // A dispatcher that is never asked to run anything is as inert as the table.
  createDispatcher();
  assert.deepStrictEqual(snapshot(), before);
  assert.deepEqual(touched, []);
});

test('the snapshot can see a hook being installed (the check above has teeth)', async () => {
  const before = snapshot();
  const original = JSON.parse;
  JSON.parse = new Proxy(original, {});
  try {
    assert.notDeepStrictEqual(snapshot().JSON, before.JSON);
  } finally {
    JSON.parse = original;
  }
  globalThis.document.title = 'x';
  assert.deepEqual(touched.splice(0), ['document.title = …']);
});
