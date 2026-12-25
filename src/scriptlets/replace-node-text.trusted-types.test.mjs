/**
 * `rmnt` / `rpnt` under Trusted Types (docs/REVIEW-2026-12.md Y10).
 *
 * YouTube sends `content-security-policy: require-trusted-types-for 'script'`.
 * In such a document, assigning a plain string to a <script>'s `textContent`
 * throws. The scriptlet did exactly that, so the two rules uBO ships for
 * www.youtube.com through this family could not work — and because the throw
 * came out of the MutationObserver callback, it threw again for every
 * matching <script> the page added, for the life of the tab.
 *
 * Each scenario gets its own fake document; the scriptlet reads `document`,
 * `MutationObserver` and `trustedTypes` off the global at call time.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { removeNodeText, replaceNodeText } from './replace-node-text.js';

const TRUSTED = Symbol('TrustedScript');

/** A <script> in a document that enforces `require-trusted-types-for 'script'`. */
function makeEnforcedScript(text) {
  let current = text;
  return {
    nodeName: 'SCRIPT',
    get textContent() { return current; },
    set textContent(value) {
      if (typeof value === 'string') {
        throw new TypeError("This document requires 'TrustedScript' assignment.");
      }
      assert.equal(value?.[TRUSTED], true, 'only a policy-made value is acceptable');
      current = value.text;
    },
  };
}

function installDocument({ existing = [], trustedTypes } = {}) {
  const observers = [];
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback; this.connected = false; observers.push(this); }
    observe() { this.connected = true; }
    disconnect() { this.connected = false; }
    takeRecords() { return []; }
  };
  globalThis.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4 };
  globalThis.document = {
    readyState: 'loading',
    documentElement: {},
    currentScript: null,
    createTreeWalker() { let i = 0; return { nextNode: () => existing[i++] ?? null }; },
    addEventListener() {},
    removeEventListener() {},
  };
  if (trustedTypes === undefined) delete globalThis.trustedTypes;
  else globalThis.trustedTypes = trustedTypes;
  return {
    observers,
    /** Deliver a parser-inserted node the way the observer would. */
    add(node) { observers.at(-1).callback([{ addedNodes: [node] }]); },
  };
}

/** `trustedTypes` as Chrome exposes it when any policy name may be created. */
function makeOpenTrustedTypes() {
  const created = [];
  return {
    created,
    getPropertyType: (tag, prop) => (tag === 'script' && prop === 'textContent' ? 'TrustedScript' : null),
    createPolicy(name, rules) {
      created.push(name);
      return { createScript: (text) => ({ [TRUSTED]: true, text: rules.createScript(text) }) };
    },
  };
}

test('Y10: rmnt blanks a matching <script> in a Trusted-Types document', () => {
  // corpus: www.youtube.com##+js(rmnt, script, window\,"fetch")
  const trustedTypes = makeOpenTrustedTypes();
  const existing = makeEnforcedScript('a(window,"fetch")');
  const page = installDocument({ existing: [existing], trustedTypes });

  removeNodeText('script', 'window,"fetch"');
  assert.equal(existing.textContent, '', 'the script already in the document is blanked');

  const later = makeEnforcedScript('b(window,"fetch")');
  assert.doesNotThrow(() => page.add(later));
  assert.equal(later.textContent, '', 'and so is one the parser adds afterwards');
});

test('Y10: trusted-rpnt rewrites a matching <script> in a Trusted-Types document', () => {
  // The shape of uBO's YouTube rule: prepend code to the inline script that
  // starts with `(function serverContract()`.
  const trustedTypes = makeOpenTrustedTypes();
  const page = installDocument({ trustedTypes });

  replaceNodeText('script', '(function serverContract()', 'PATCH;(function serverContract()', 'sedCount', '1');

  const inline = makeEnforcedScript('(function serverContract(){ /* … */ })();');
  page.add(inline);

  assert.equal(inline.textContent, 'PATCH;(function serverContract(){ /* … */ })();');
});

test('Y10: the policy is created once, and only when a <script> is actually rewritten', () => {
  const trustedTypes = makeOpenTrustedTypes();
  const page = installDocument({ trustedTypes });

  removeNodeText('script', 'needle', 'stay', '1');
  page.add(makeEnforcedScript('nothing to see'));
  assert.deepEqual(trustedTypes.created, [], 'no match, no policy');

  page.add(makeEnforcedScript('has needle'));
  page.add(makeEnforcedScript('has needle too'));
  assert.equal(trustedTypes.created.length, 1);
  assert.match(trustedTypes.created[0], /^p[a-z0-9]+$/, 'an anonymous policy name');
});

test('Y10: when the page forbids new policies the scriptlet stops instead of throwing forever', () => {
  // `trusted-types some-name` — createPolicy rejects anything not listed.
  const trustedTypes = makeOpenTrustedTypes();
  trustedTypes.createPolicy = () => { throw new TypeError('Policy disallowed'); };
  const page = installDocument({ trustedTypes });

  removeNodeText('script', 'needle', 'stay', '1');
  const observer = page.observers.at(-1);
  assert.equal(observer.connected, true);

  const script = makeEnforcedScript('has needle');
  assert.doesNotThrow(() => page.add(script), 'the failed write must not escape the observer callback');
  assert.equal(script.textContent, 'has needle', 'the script is left as it was');
  assert.equal(observer.connected, false, 'and the observer is gone, so it cannot fail again');
});

test('Y10 (didn\'t re-break): without Trusted Types the text is assigned as a plain string', () => {
  const page = installDocument({});
  const assigned = [];
  const script = {
    nodeName: 'SCRIPT',
    get textContent() { return 'var copyRProtection":true;'; },
    set textContent(value) { assigned.push(value); },
  };

  replaceNodeText('script', 'copyRProtection":true', 'copyRProtection":false');
  page.add(script);

  assert.deepEqual(assigned, ['var copyRProtection":false;']);
});

test('Y10 (didn\'t re-break): non-script nodes never go through the policy', () => {
  const trustedTypes = makeOpenTrustedTypes();
  const page = installDocument({ trustedTypes });
  const assigned = [];
  const text = {
    nodeName: '#text',
    get textContent() { return 'Sponsored content'; },
    set textContent(value) { assigned.push(value); },
  };

  replaceNodeText('#text', 'Sponsored', '');
  page.add(text);

  assert.deepEqual(assigned, [' content']);
  assert.deepEqual(trustedTypes.created, []);
});
