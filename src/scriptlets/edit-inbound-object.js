import { compile } from '../shared/jsonpath.js';
import { proxyApplyPath } from './shared-utils.js';

/**
 * edit-inbound-object.js
 *
 * uBlock Origin equivalents: `edit-inbound-object`, `trusted-edit-inbound-object`.
 *
 * Edits an object on its way INTO a method: the argument at `argPos` of every
 * call to `propChain` is cloned, run through a uBO JSONPath query, and the
 * edited clone is what the real method receives. The caller's own object is
 * never touched.
 *
 *   www.youtube.com##+js(trusted-edit-inbound-object, JSON.stringify, 0,
 *       [?.attestationRequest][?.context.client.userAgent*="oaeb"]+={"params":"…"})
 *
 * @param {boolean} trusted  May the query write values (`=`, `+=`, `=repl()`)?
 *                           The untrusted form may only remove.
 * @param {string} propChain Method to intercept, as a chain from the global
 *                           object (`JSON.stringify`).
 * @param {string} argPosRaw 0-based argument position; negative counts from
 *                           the end (`-1` is the last argument).
 * @param {string} jsonq     uBO JSONPath query.
 */
function editInboundObjectCore(trusted, propChain = '', argPosRaw = '', jsonq = '') {
  if (propChain === '') return;

  const query = compile(jsonq);
  if (!query.ok) return;
  // A query with no action removes what it resolves to; anything else writes
  // a list-supplied value into the page and so needs a trusted list.
  if (query.hasAction && query.action !== 'remove' && trusted !== true) return;

  const argPos = parseInt(argPosRaw, 10);
  if (Number.isNaN(argPos)) return;
  const resolveArgPos = (args) => {
    if (argPos >= 0) return args.length <= argPos ? -1 : argPos;
    return args.length < -argPos ? -1 : args.length + argPos;
  };

  // Captured at install. Later page code may replace any of them, and the
  // common target of this scriptlet is `JSON.stringify` itself — the clone
  // below must not go back through the method being intercepted.
  const nativeStructuredClone = typeof globalThis.structuredClone === 'function'
    ? globalThis.structuredClone
    : null;
  const nativeStringify = JSON.stringify;
  const nativeParse = JSON.parse;
  const clone = (obj) => {
    if (nativeStructuredClone) return nativeStructuredClone(obj);
    return nativeParse(nativeStringify(obj));
  };

  let editing = false;
  proxyApplyPath(propChain, (context) => {
    // Re-entrancy guard: the JSON fallback clone above, or a getter on the
    // page's object, can call the intercepted method again.
    if (editing) return context.reflect();
    editing = true;
    try {
      const i = resolveArgPos(context.callArgs);
      const before = i === -1 ? null : context.callArgs[i];
      // Test first, clone second. uBO clones every object argument of every
      // call; on a hot method such as `JSON.stringify` that is a deep copy of
      // every payload the page serializes. `matches()` is read-only and
      // answers "would this query touch it?" — for the predicate-led queries
      // the lists ship, usually after one property lookup.
      if (before !== null && typeof before === 'object' && query.matches(before)) {
        const result = query.apply(clone(before));
        if (result.ok && result.changed) context.callArgs[i] = result.root;
      }
    } catch {
      // Uncloneable argument (it holds a function or a DOM node), or a page
      // getter that throws: pass the call through exactly as it was made.
    } finally {
      editing = false;
    }
    return context.reflect();
  });
}

export function editInboundObject(propChain, argPos, jsonq) {
  editInboundObjectCore(false, propChain, argPos, jsonq);
}

export function trustedEditInboundObject(propChain, argPos, jsonq) {
  editInboundObjectCore(true, propChain, argPos, jsonq);
}
