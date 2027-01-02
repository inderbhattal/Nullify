/**
 * Shared by the recorded-behaviour test of src/shared/jsonpath.js.
 *
 * Nothing here knows any implementation. It holds three things:
 *   - how a recorded case names the document it runs on (`buildDoc`),
 *   - how any JavaScript value is written down so two of them can be compared
 *     (`encode`, `same`),
 *   - the clock the cases were recorded under (`FIXED_NOW`).
 */

/** What `Date.now()` returned while the cases were recorded. */
export const FIXED_NOW = 1700000000000;

/** The marker key of an encoded value that JSON cannot hold. No document uses it. */
export const TAG = '#!';

const tagged = (type, extra) => {
  const out = {};
  out[TAG] = type;
  if (extra !== undefined) Object.assign(out, extra);
  return out;
};

function defineOwn(target, key, value) {
  // Not `target[key] = value`: for the key `__proto__` that sets the prototype.
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Write a value down as JSON-safe data, keeping what JSON.stringify would lose:
 * undefined, functions, holes, cycles, own `__proto__` keys, key order.
 */
export function encode(value, ancestors = []) {
  if (value === null) return null;
  switch (typeof value) {
    case 'undefined': return tagged('undefined');
    case 'function': return tagged('function');
    case 'symbol': return tagged('symbol');
    case 'bigint': return tagged('bigint', { v: String(value) });
    case 'number':
      if (Number.isFinite(value)) return Object.is(value, -0) ? 0 : value;
      return tagged('number', { v: String(value) });
    case 'string':
    case 'boolean':
      return value;
    default: break;
  }
  const up = ancestors.lastIndexOf(value);
  if (up !== -1) return tagged('cycle', { up: ancestors.length - up });
  if (value instanceof Date) return tagged('Date', { v: value.getTime() });
  if (value instanceof Map) return tagged('Map', { size: value.size });
  if (value instanceof Set) return tagged('Set', { size: value.size });
  if (value instanceof RegExp) return tagged('RegExp', { v: String(value) });
  const inner = [...ancestors, value];
  if (Array.isArray(value)) {
    const items = [];
    for (let i = 0; i < value.length; i++) {
      items.push(Object.hasOwn(value, i) ? encodeMember(value, i, inner) : tagged('hole'));
    }
    const extra = Object.keys(value).filter((k) => !/^(?:0|[1-9]\d*)$/.test(k) || Number(k) >= value.length);
    if (extra.length === 0) return items;
    const props = {};
    for (const k of extra) defineOwn(props, k, encodeMember(value, k, inner));
    return tagged('array', { items, props });
  }
  const out = {};
  for (const k of Object.keys(value)) defineOwn(out, k, encodeMember(value, k, inner));
  return out;
}

/** A member that throws when read is written down as such, not thrown on. */
function encodeMember(owner, key, ancestors) {
  let member;
  try {
    member = owner[key];
  } catch {
    return tagged('throws');
  }
  return encode(member, ancestors);
}

/** Two values written down the same way, key order included. */
export function same(actual, expectedEncoded) {
  return JSON.stringify(encode(actual)) === JSON.stringify(expectedEncoded);
}

export function show(value) {
  const text = JSON.stringify(encode(value));
  return text.length > 600 ? `${text.slice(0, 600)}… (${text.length} chars)` : text;
}

/* -------------------------------------------------------------------------- */
/* Documents JSON cannot describe                                             */
/* -------------------------------------------------------------------------- */

const SPECIAL = {
  undefined: () => undefined,
  /** An object that contains itself twice, directly and through a child. */
  'cyclic-object': () => {
    const doc = { name: 'root', child: { flag: 1 } };
    doc.child.parent = doc;
    doc.self = doc;
    return doc;
  },
  /** An array that is its own second element. */
  'cyclic-array': () => {
    const list = [{ k: 1 }];
    list.push(list);
    return { list };
  },
  /** The same object reachable twice, with no cycle. */
  'shared-subtree': () => {
    const shared = { ad: { id: 7 } };
    return { first: shared, second: shared, list: [shared] };
  },
  /** One member throws when read. */
  'throwing-getter': () => {
    const doc = { safe: 1, list: [1, 2, 3] };
    Object.defineProperty(doc, 'boom', { enumerable: true, get() { throw new Error('nope'); } });
    return doc;
  },
  /** Members that hold `undefined`, which JSON has no word for. */
  'undefined-values': () => ({ a: undefined, b: { c: undefined, d: 1 }, list: [undefined, 1] }),
  /** Members that hold functions. */
  'function-values': () => ({ fn() { return 1; }, o: { g: () => 2, n: 1 } }),
  /** Objects with no prototype at all. */
  'null-prototype': () => {
    const doc = Object.create(null);
    doc.a = Object.create(null);
    doc.a.b = 1;
    doc.list = [Object.assign(Object.create(null), { ad: true })];
    return doc;
  },
  /** A frozen element between two ordinary ones: writing to it throws. */
  'frozen-middle': () => ({ items: [{ v: 1 }, Object.freeze({ v: 2 }), { v: 3 }] }),
  /** Own members named like the three forbidden keys, as JSON.parse makes them. */
  'own-forbidden-keys': () => JSON.parse(
    '{"a":{"__proto__":{"x":1},"safe":1,"constructor":2,"prototype":3},'
    + '"list":[{"__proto__":{"deep":true},"k":1}],"__proto__":{"top":1},"constructor":{"c":1},"z":0}',
  ),
  /** `n` nested objects under `next`, then `{ "leaf": 1 }`. */
  chain: (n) => {
    let doc = { leaf: 1 };
    for (let i = 0; i < n; i++) doc = { next: doc };
    return doc;
  },
  /** An array of `n` numbers under `items`. */
  'wide-array': (n) => ({ items: Array.from({ length: n }, (_, i) => i) }),
  /** `n` objects `{ "v": i }` under `items`. */
  'wide-objects': (n) => ({ items: Array.from({ length: n }, (_, i) => ({ v: i })) }),
  /** `n` references to ONE object of `m` members `k0`, `k1`, …: a document that is not a tree. */
  'same-object': (n, m) => {
    const one = {};
    for (let i = 0; i < m; i++) one[`k${i}`] = i;
    return Array.from({ length: n }, () => one);
  },
  /** `n` references to ONE array of the numbers 0 … `m` - 1. */
  'same-array': (n, m) => {
    const one = Array.from({ length: m }, (_, i) => i);
    return Array.from({ length: n }, () => one);
  },
  /** `n` different objects of `m` members `k0`, `k1`, … each: as large as `same-object`, and a tree. */
  'wide-rows': (n, m) => Array.from({ length: n }, () => {
    const row = {};
    for (let i = 0; i < m; i++) row[`k${i}`] = i;
    return row;
  }),
  /** An array that holds three elements and says it is `n` long, beside an ordinary array and an ordinary member. */
  'claimed-length': (n) => {
    const list = ['a', 'b', 'c'];
    list.length = n;
    return { other: ['p', 'q'], list, k: 1 };
  },
  /** `n` different arrays of the numbers 0 … `m` - 1. */
  'dense-arrays': (n, m) => Array.from({ length: n }, () => Array.from({ length: m }, (_, i) => i)),
  /**
   * `n` arrays that each say they are `m` long (the last one `last`) and hold four elements: three at the
   * start and one in the last place.
   */
  'sparse-arrays': (n, m, last = m) => Array.from({ length: n }, (_, i) => {
    const list = ['a', 'b', 'c'];
    list[(i === n - 1 ? last : m) - 1] = 'z';
    return list;
  }),
  /**
   * `depth` objects one inside the other under `next`, each with a `k`, down to `{ "leaf": 1 }`; and the
   * bottom one holds, under `up`, the object `back` levels below the top: the document leads back into itself.
   */
  'deep-cycle': (depth, back) => {
    const levels = [{ leaf: 1 }];
    for (let i = 0; i < depth; i++) levels.unshift({ next: levels[0], k: i });
    levels[depth].up = levels[back];
    return levels[0];
  },
  /**
   * A document that leads back into itself, written down the way `encode` writes one:
   * `{ "#!": "cycle", "up": n }` stands for the container `n` levels up from where it stands, 1 being the
   * container that holds it. With `below`, the document is put under that many objects, each holding the next
   * under `down`.
   */
  'leads-back': (text, below = 0) => {
    const build = (value, above) => {
      if (value === null || typeof value !== 'object') return value;
      if (!Array.isArray(value) && value[TAG] === 'cycle') return above[above.length - value.up];
      const out = Array.isArray(value) ? [] : {};
      const inner = [...above, out];
      for (const key of Object.keys(value)) defineOwn(out, key, build(value[key], inner));
      return out;
    };
    let doc = build(text, []);
    for (let i = 0; i < below; i++) doc = { down: doc };
    return doc;
  },
};

export const SPECIAL_NAMES = Object.keys(SPECIAL);

/**
 * A fresh copy of the document a case names. A case gives either the JSON
 * value itself, or `{ "#!": "doc", "name": …, "args": […] }` for one of the
 * builders above.
 */
export function buildDoc(ref) {
  if (ref !== null && typeof ref === 'object' && !Array.isArray(ref) && ref[TAG] === 'doc') {
    const make = SPECIAL[ref.name];
    if (make === undefined) throw new Error(`unknown special document "${ref.name}"`);
    return make(...(ref.args ?? []));
  }
  // Through text, so that an own `__proto__` key stays an own key.
  return ref === undefined ? undefined : JSON.parse(JSON.stringify(ref));
}

export function specialDoc(name, ...args) {
  const ref = {};
  ref[TAG] = 'doc';
  ref.name = name;
  if (args.length !== 0) ref.args = args;
  return ref;
}
