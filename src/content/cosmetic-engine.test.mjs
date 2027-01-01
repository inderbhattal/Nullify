import test from 'node:test';
import assert from 'node:assert/strict';

import { CosmeticEngine, parseProceduralPlan } from './cosmetic-engine.js';

// Report timers fire after tests complete; give them working globals.
globalThis.chrome = { runtime: { sendMessage: () => Promise.resolve({}) } };

/**
 * Minimal stand-in for an Element. `_applyOp` only needs the query methods and
 * identity, so this avoids pulling in a full DOM just to pin operator
 * semantics.
 */
function makeEl({ matchesSelectors = [], descendants = [] } = {}) {
  const el = {
    tagName: 'DIV',
    textContent: '',
    matches: (sel) => matchesSelectors.includes(sel),
    querySelector: (sel) => descendants.find((d) => d.matches(sel)) || null,
    querySelectorAll: (sel) =>
      sel === '*' ? descendants : descendants.filter((d) => d.matches(sel)),
    closest: () => null,
    contains: () => false,
  };
  return el;
}

const engine = () => new CosmeticEngine();

// `:if()` and `:if-not()` are tokenized by PROC_OPS but had no case in
// `_applyOp`, so they fell through to `default: return el` — i.e. they reported
// "matched" unconditionally. `div:if-not(.keep)` then hid every div on the
// page instead of only those lacking `.keep`.

test(':if() matches only when a descendant matches — it is an alias of :has()', () => {
  const e = engine();
  const withSponsor = makeEl({ descendants: [makeEl({ matchesSelectors: ['.sponsor'] })] });
  const without = makeEl({ descendants: [makeEl({ matchesSelectors: ['.content'] })] });

  assert.equal(e._applyOp(withSponsor, 'if', '.sponsor', 'div:if(.sponsor)'), withSponsor);
  assert.equal(e._applyOp(without, 'if', '.sponsor', 'div:if(.sponsor)'), null);
});

test(':if-not() matches only when no descendant matches', () => {
  const e = engine();
  const withKeep = makeEl({ descendants: [makeEl({ matchesSelectors: ['.keep'] })] });
  const without = makeEl({ descendants: [makeEl({ matchesSelectors: ['.other'] })] });

  assert.equal(e._applyOp(withKeep, 'if-not', '.keep', 'div:if-not(.keep)'), null);
  assert.equal(e._applyOp(without, 'if-not', '.keep', 'div:if-not(.keep)'), without);
});

test(':if() and :has() agree on the same input', () => {
  const e = engine();
  const hit = makeEl({ descendants: [makeEl({ matchesSelectors: ['.ad'] })] });
  const miss = makeEl({ descendants: [] });

  assert.equal(!!e._applyOp(hit, 'if', '.ad', 's'), !!e._applyOp(hit, 'has', '.ad', 's'));
  assert.equal(!!e._applyOp(miss, 'if', '.ad', 's'), !!e._applyOp(miss, 'has', '.ad', 's'));
});

test('an unimplemented operator fails closed rather than hiding the element', () => {
  const e = engine();
  const el = makeEl({ descendants: [] });

  // Under-blocking is recoverable; blanking a page is not. Any planner/executor
  // drift must land on the safe side.
  assert.equal(e._applyOp(el, 'not-a-real-operator', 'x', 's'), null);
});

test('mid-chain :xpath() is not silently treated as a match', () => {
  const e = engine();
  const el = makeEl({ descendants: [] });

  // Only a leading :xpath() is supported; mid-chain must not pass through.
  assert.equal(e._applyOp(el, 'xpath', './/div', 'a:has-text(x):xpath(.//div)'), null);
});

test('implemented operators still behave (regression guard)', () => {
  const e = engine();

  const textEl = { ...makeEl(), textContent: 'Sponsored content' };
  assert.equal(e._applyOp(textEl, 'has-text', 'Sponsored', 's'), textEl);

  const otherEl = { ...makeEl(), textContent: 'Real article' };
  assert.equal(e._applyOp(otherEl, 'has-text', 'Sponsored', 's'), null);

  const hit = makeEl({ descendants: [makeEl({ matchesSelectors: ['.ad'] })] });
  assert.equal(e._applyOp(hit, 'has', '.ad', 's'), hit);
});

// ---------------------------------------------------------------------------
// Richer DOM stubs for the engine-level regressions below. These carry the
// members `_hideElement`/`_removeElement`/the observers touch, so full
// procedural runs can execute without a real DOM.
// ---------------------------------------------------------------------------

function domEl(overrides = {}) {
  return {
    tagName: 'DIV',
    nodeType: 1,
    textContent: '',
    className: '',
    parentElement: null,
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
    getAttribute: () => null,
    setAttribute: () => {},
    style: { setProperty: () => {} },
    ...overrides,
  };
}

/** Install document/location/rAF globals. rAF deliberately never flushes —
 *  background-tab semantics, which §5.27 depends on. */
function installDom({ queryResults = {} } = {}) {
  const doc = {
    documentElement: domEl({ tagName: 'HTML' }),
    head: domEl({ tagName: 'HEAD' }),
    body: domEl({ tagName: 'BODY' }),
    querySelectorAll: (sel) => queryResults[sel] || [],
    querySelector: (sel) => (queryResults[sel] || [])[0] || null,
  };
  globalThis.document = doc;
  globalThis.location = { href: 'https://example.test/', pathname: '/', search: '', hostname: 'example.test' };
  globalThis.requestAnimationFrame = () => 1;
  // `_startCacheSweep` arms a 5-minute interval. A real one keeps the Node
  // event loop alive forever whenever a test fails before reaching
  // `stopObserver()`, which turns any red test into a hung run. `setTimeout`
  // stays real — the debounce in `_scheduleProceduralRun` depends on it.
  globalThis.setInterval = () => 1;
  globalThis.clearInterval = () => {};
  return doc;
}

class StubMutationObserver {
  static lastInstance = null;
  constructor(cb) {
    this.cb = cb;
    this.options = null;
    StubMutationObserver.lastInstance = this;
  }
  observe(_target, options) { this.options = options; }
  disconnect() {}
}

// §4.11 — one bad rule must not kill the run, and a persistently bad rule is
// retired instead of failing forever.

test('a throwing rule is isolated and disabled after repeated failures (§4.11)', () => {
  const e = engine();
  let bombReads = 0;
  const bomb = domEl();
  Object.defineProperty(bomb, 'textContent', {
    get() { bombReads++; throw new Error('boom'); },
  });
  const victim = domEl({ textContent: 'Sponsored' });
  installDom({ queryResults: { '.bomb': [bomb], '.ad': [victim] } });

  e._proceduralRules = [
    { selector: '.bomb:has-text(x)', plan: parseProceduralPlan('.bomb:has-text(x)') },
    { selector: '.ad:has-text(Sponsored)', plan: parseProceduralPlan('.ad:has-text(Sponsored)') },
  ];

  e._applyAllProcedural();
  // Prior code: the exception aborted the loop and the second rule never ran.
  assert.equal(e._hideQueue.has(victim), true);
  assert.equal(e._proceduralRules[0].failures, 1);
  assert.notEqual(e._proceduralRules[0].disabled, true);

  e._applyAllProcedural();
  e._applyAllProcedural();
  assert.equal(e._proceduralRules[0].disabled, true);

  const readsAfterDisable = bombReads;
  e._applyAllProcedural();
  assert.equal(bombReads, readsAfterDisable); // a disabled rule stops running
});

test(':has-text() with an invalid regex literal matches nothing instead of throwing (§4.11)', () => {
  const e = engine();
  const el = { ...makeEl(), textContent: 'anything' };
  assert.doesNotThrow(() => {
    assert.equal(e._applyOp(el, 'has-text', '/[unclosed/', 's'), null);
  });
});

test(':has(> .x) rewrites the leading combinator as :scope (§4.11)', () => {
  const e = engine();
  const label = makeEl({ matchesSelectors: ['.label'] });
  const el = makeEl();
  el.querySelector = (sel) => {
    // Real querySelector throws on a leading combinator.
    if (/^\s*[>+~]/.test(sel)) throw new SyntaxError(`invalid selector: ${sel}`);
    return sel === ':scope > .label' ? label : null;
  };
  assert.equal(e._applyOp(el, 'has', '> .label', 'div:has(> .label)'), el);
});

// §4.12 — combinator semantics after a procedural operator.

test('a child combinator after an op queries :scope children, not matches() (§4.12)', () => {
  const e = engine();
  installDom();
  const span = domEl({ tagName: 'SPAN' });
  const div = domEl({
    textContent: 'Ad',
    querySelectorAll: (sel) => (sel === ':scope > span' ? [span] : []),
  });
  const sel = 'div:has-text(Ad) > span';
  const plan = parseProceduralPlan(sel);
  assert.deepEqual(plan[2], { type: 'css', kind: 'child', selector: '> span' });

  e._runPlanOnElement(div, plan.slice(1), sel);
  // Prior code called div.matches('> span'), swallowed the SyntaxError, and
  // the rule silently matched nothing forever.
  assert.equal(e._hideQueue.has(span), true);
  assert.equal(e._hideQueue.has(div), false);
});

test('a descendant continuation after an op uses a :scope query (§4.12)', () => {
  const e = engine();
  installDom();
  const inner = domEl({ tagName: 'SPAN' });
  const div = domEl({
    textContent: 'Ad',
    querySelectorAll: (sel) => (sel === ':scope span' ? [inner] : []),
  });
  const sel = 'div:has-text(Ad) span';
  const plan = parseProceduralPlan(sel);
  assert.deepEqual(plan[2], { type: 'css', kind: 'descendant', selector: 'span' });

  e._runPlanOnElement(div, plan.slice(1), sel);
  assert.equal(e._hideQueue.has(inner), true);
});

test('a compound continuation narrows the same element, not its descendants (§4.12)', () => {
  const e = engine();
  installDom();
  const decoy = domEl();
  const parent = domEl({
    matches: () => false, // the parent is NOT .product-ad
    querySelectorAll: (sel) => (sel.includes('.product-ad') ? [decoy] : []),
  });
  const span = domEl({ parentElement: parent });
  const sel = 'span.price:upward(1).product-ad';
  const plan = parseProceduralPlan(sel);
  assert.equal(plan[2].kind, 'compound');

  e._runPlanOnElement(span, plan.slice(1), sel);
  // Prior code additionally swept every .product-ad DESCENDANT of the parent.
  assert.equal(e._hideQueue.size, 0);

  const matchingParent = domEl({ matches: (s) => s === '.product-ad' });
  const span2 = domEl({ parentElement: matchingParent });
  e._runPlanOnElement(span2, plan.slice(1), sel);
  assert.equal(e._hideQueue.has(matchingParent), true);
});

// §4.29 — :watch-attr() must actually invalidate and must be found anywhere
// in the chain.

test(':watch-attr() mutations record dirty roots so the cache re-evaluates (§4.29)', () => {
  const e = engine();
  globalThis.MutationObserver = StubMutationObserver;
  installDom();
  const sel = '[data-ad-state]:watch-attr(data-ad-state):matches-attr(data-ad-state=active)';
  e._proceduralRules = [{ selector: sel, plan: parseProceduralPlan(sel) }];
  e._detectWatchAttrRules();

  const observer = StubMutationObserver.lastInstance;
  assert.ok(observer, 'attribute observer installed');
  assert.deepEqual(observer.options.attributeFilter, ['data-ad-state']);

  e._scheduleProceduralRun = () => {}; // keep the test synchronous
  const flipped = domEl();
  observer.cb([{ type: 'attributes', target: flipped }]);
  // Prior code scheduled a run but recorded nothing, so `_getCachedMatch`
  // served the stale pre-change verdict.
  assert.equal(e._dirtyRoots.has(flipped), true);
});

test(':watch-attr() is detected anywhere in the plan chain (§4.29)', () => {
  const e = engine();
  globalThis.MutationObserver = StubMutationObserver;
  StubMutationObserver.lastInstance = null;
  installDom();
  const sel = 'div:has-text(Ads):watch-attr(data-visible)';
  e._proceduralRules = [{ selector: sel, plan: parseProceduralPlan(sel) }];
  e._detectWatchAttrRules();

  // Prior code only recognized :watch-attr as the FIRST operator; chained
  // forms installed no observer at all.
  const observer = StubMutationObserver.lastInstance;
  assert.ok(observer, 'attribute observer installed for chained :watch-attr');
  assert.deepEqual(observer.options.attributeFilter, ['data-visible']);
  assert.equal(e._watchAttrRules.length, 1);
});

// §5.24 — :semantic() verdicts must not share a map with the op WeakMaps.

test(':semantic() verdicts live in a dedicated cache and cannot clobber the op cache (§5.24)', async () => {
  const e = engine();
  globalThis.chrome = { runtime: { sendMessage: () => Promise.resolve({ isAd: true }) } };

  // The element's text equals the operator argument — exactly the collision
  // that used to overwrite the `semantic|sponsored` WeakMap with `true`.
  const el = domEl({ textContent: 'sponsored' });
  assert.equal(e._applyOp(el, 'semantic', 'sponsored', 's'), null);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(e._semanticCache.get('sponsored'), true);
  for (const value of e._matchCache.values()) {
    assert.equal(value instanceof WeakMap, true, 'op cache must only hold WeakMaps');
  }
  // Prior code: opCache was now the boolean `true` and `.has()` threw.
  const el2 = domEl({ textContent: 'sponsored' });
  assert.doesNotThrow(() => e._applyOp(el2, 'semantic', 'sponsored', 's'));
});

test(':semantic() verdict cache participates in eviction (§5.24)', () => {
  const e = engine();
  e._cacheAccessLimit = 3;
  e._setSemanticVerdict('a', true);
  e._setSemanticVerdict('b', false);
  e._setSemanticVerdict('c', true);
  e._setSemanticVerdict('d', true);
  assert.equal(e._semanticCache.size, 3);
  assert.equal(e._getSemanticVerdict('a'), undefined); // oldest evicted
  assert.equal(e._getSemanticVerdict('d'), true);
});

// §5.25 — dirty-roots overflow must not discard invalidation data or run
// synchronously inside the observer callback.

test('dirty-root overflow invalidates the cache and defers the run (§5.25)', () => {
  const e = engine();
  globalThis.MutationObserver = StubMutationObserver;
  installDom();
  e._proceduralRules = [{ selector: 'div:has-text(x)', plan: parseProceduralPlan('div:has-text(x)') }];
  e._startObserver();
  const observer = StubMutationObserver.lastInstance;

  let syncRuns = 0;
  e._applyAllProcedural = () => { syncRuns++; };

  // A hydration burst: the cap's worth of dirty roots plus cached verdicts.
  for (let i = 0; i < 1000; i++) e._dirtyRoots.add({ i });
  e._matchCache.set('has-text|x', new WeakMap());
  e._mruKey = 'has-text|x';

  observer.cb([{ type: 'childList', target: domEl(), addedNodes: [domEl()] }]);

  // Prior code ran a full scan synchronously against the PREVIOUS dirty
  // snapshot and then cleared the set — the stale cache survived.
  assert.equal(syncRuns, 0);
  assert.equal(e._matchCache.size, 0);
  assert.equal(e._mruKey, null);
  assert.ok(e._proceduralDebounce, 'run deferred to the debounced path');
  e.stopObserver();
});

// §5.26 — an op-first plan seeds document.documentElement.

test('an op-first plan cannot blanket-hide the page scaffolding (§5.26)', () => {
  const e = engine();
  const doc = installDom();
  doc.documentElement.textContent = 'Sponsored appears somewhere on this page';
  const sel = ':has-text(Sponsored)'; // a user's natural first attempt: `##:has-text(Sponsored)`
  e._proceduralRules = [{ selector: sel, plan: parseProceduralPlan(sel) }];

  e._applyAllProcedural();
  // Prior code queued <html> for display:none.
  assert.equal(e._hideQueue.size, 0);
  assert.equal(e._hiddenCount, 0);
});

// §5.27 — dedupe must not depend on the rAF flush (it never runs in hidden tabs).

test('hidden/removed counters do not inflate when the rAF flush never runs (§5.27)', () => {
  const e = engine();
  installDom(); // requestAnimationFrame stub never invokes its callback

  const el = domEl();
  e._hideElement(el, '.ad');
  e._hideElement(el, '.ad');
  // Prior code counted 2: ELEMENT_ATTR is only stamped inside the rAF flush.
  assert.equal(e._hiddenCount, 1);
  assert.equal(e._selectorHits.get('.ad').count, 1);

  const child = domEl({ parentElement: domEl() });
  e._removeElement(child, '.rm');
  e._removeElement(child, '.rm');
  assert.equal(e._hiddenCount, 2);
  assert.equal(e._selectorHits.get('.rm').count, 1);
});

// §5.28 — in-place text updates must be observable, gated on need.

test('characterData observation is enabled iff a text-matching rule exists (§5.28)', () => {
  globalThis.MutationObserver = StubMutationObserver;
  installDom();

  const textEngine = engine();
  textEngine.init({ generic: ['div:has-text(Promoted)'], domainSpecific: [] }, true);
  assert.equal(StubMutationObserver.lastInstance.options.characterData, true);
  textEngine.stopObserver();

  const attrEngine = engine();
  attrEngine.init({ generic: ['div:matches-attr(data-x=1)'], domainSpecific: [] }, true);
  assert.equal(StubMutationObserver.lastInstance.options.characterData, false);
  attrEngine.stopObserver();
});

test('a characterData mutation dirties the parent element and schedules a run (§5.28)', () => {
  const e = engine();
  globalThis.MutationObserver = StubMutationObserver;
  installDom();
  e._proceduralRules = [{ selector: 'div:has-text(Promoted)', plan: parseProceduralPlan('div:has-text(Promoted)') }];
  e._hasTextRules = true;
  e._startObserver();
  const observer = StubMutationObserver.lastInstance;

  const parent = domEl();
  observer.cb([{ type: 'characterData', target: { nodeType: 3, parentElement: parent }, addedNodes: [] }]);
  // Prior code only reacted to addedNodes, so a recycled row whose text
  // became "Promoted" was never re-evaluated.
  assert.equal(e._dirtyRoots.has(parent), true);
  assert.ok(e._proceduralDebounce);
  e.stopObserver();
});

// §5.29 — :matches-path verdicts must not survive SPA navigations.

test(':matches-path verdicts are dropped when the URL changes (§5.29)', () => {
  const e = engine();
  const el = domEl();
  installDom({ queryResults: { div: [el] } });
  globalThis.location = { href: 'https://s.test/', pathname: '/', search: '', hostname: 's.test' };

  const sel = 'div:matches-path(watch)';
  e._proceduralRules = [{ selector: sel, plan: parseProceduralPlan(sel) }];

  e._applyAllProcedural();
  assert.equal(e._hideQueue.size, 0); // '/' does not match — a miss is cached

  // SPA navigation via pushState: no mutation, no dirty root.
  globalThis.location = { href: 'https://s.test/watch?v=1', pathname: '/watch', search: '?v=1', hostname: 's.test' };
  e._applyAllProcedural();
  // Prior code served the cached miss forever without a hard reload.
  assert.equal(e._hideQueue.has(el), true);
});

// ---------------------------------------------------------------------------
// §3.3 — subtree-reading operators are evaluated on the CONTAINER, which is an
// ANCESTOR of the mutation. `_isInDirtySubtree` only asked whether an element
// sits *inside* a mutated subtree, so a container was invalidated only when the
// insertion happened to be its direct child — the one shape the §5.28 test
// above pins. Anything deeper served the stale verdict for the element's
// lifetime.
// ---------------------------------------------------------------------------

/** container > section > p — the mutation lands two levels below the container. */
function nestedCard() {
  const container = domEl({ tagName: 'DIV' });
  const section = domEl({ tagName: 'SECTION', parentElement: container });
  const p = domEl({ tagName: 'P', parentElement: section });
  container.contains = (x) => x === section || x === p;
  section.contains = (x) => x === p;
  return { container, section, p };
}

test('a mutation two levels down invalidates the container verdict (§3.3)', async () => {
  const e = engine();
  globalThis.MutationObserver = StubMutationObserver;
  const { container, section, p } = nestedCard();
  installDom({ queryResults: { div: [container] } });

  const sel = 'div:has-text(Sponsored)';
  e._proceduralRules = [{ selector: sel, plan: parseProceduralPlan(sel) }];
  e._hasTextRules = true;
  e._startObserver();

  // Run #1: the card was created empty, so the miss is cached.
  e._applyAllProcedural();
  assert.equal(e._hideQueue.size, 0);

  // Hydration fills <p> with the ad label. The observer sees the insertion at
  // <p>; the card is two levels above it.
  const span = domEl({ tagName: 'SPAN', textContent: 'Sponsored', parentElement: p });
  for (const node of [p, section, container]) node.textContent = 'Sponsored';
  StubMutationObserver.lastInstance.cb([{ type: 'childList', target: p, addedNodes: [span] }]);

  // Prior code: dirty roots were [p, span], neither of which contains the
  // card, so the cached "no ad text" verdict was served forever.
  assert.equal(e._dirtyRoots.has(container), true, 'container recorded as dirty');

  await new Promise((resolve) => setTimeout(resolve, 150)); // let the debounce fire
  assert.equal(e._hideQueue.has(container), true);
  e.stopObserver();
});

test('an unrelated subtree mutation does not invalidate a cached verdict (§3.3)', () => {
  const e = engine();
  globalThis.MutationObserver = StubMutationObserver;
  const { container } = nestedCard();
  const elsewhere = domEl({ tagName: 'FOOTER' });
  installDom({ queryResults: { div: [container] } });

  e._proceduralRules = [{ selector: 'div:has-text(x)', plan: parseProceduralPlan('div:has-text(x)') }];
  e._startObserver();
  StubMutationObserver.lastInstance.cb([
    { type: 'childList', target: elsewhere, addedNodes: [domEl({ parentElement: elsewhere })] },
  ]);

  // The invalidation must stay bounded — dirtying every ancestor up to <html>
  // (what a `contains()` test would do) throws away the whole cache each tick.
  assert.equal(e._dirtyRoots.has(container), false);
  e._lastDirtyRoots = e._dirtyRoots;
  assert.equal(e._isInDirtySubtree(container), false);
  e.stopObserver();
});

test('init() starts the observer before the first procedural scan (§3.3)', () => {
  globalThis.MutationObserver = StubMutationObserver;
  StubMutationObserver.lastInstance = null;
  let e;
  const seen = [];
  const el = domEl();
  Object.defineProperty(el, 'textContent', {
    get() { seen.push(e._observer !== null); return 'Ad'; },
  });
  installDom({ queryResults: { div: [el] } });

  e = engine();
  e.init({ generic: ['div:has-text(Ad)'], domainSpecific: [] }, true);

  // Prior code scanned first, so any mutation racing that scan was never
  // recorded as a dirty root and its stale verdict stuck.
  assert.deepEqual(seen, [true]);
  e.stopObserver();
});

// ---------------------------------------------------------------------------
// §4.23 — `:style()` and post-op continuations bypassed the §5.26 root guard.
// ---------------------------------------------------------------------------

test('a subject-less :has-text() rule cannot :style() the document root (§4.23)', () => {
  const e = engine();
  const doc = installDom();
  const written = {};
  doc.documentElement.textContent = 'Buy now — Sponsored content everywhere';
  doc.documentElement.style = { setProperty: (p, v) => { written[p] = v; } };

  const sel = ':has-text(Sponsored):style(display: none !important)';
  e._proceduralRules = [{ selector: sel, plan: parseProceduralPlan(sel) }];
  e._applyAllProcedural();

  // Prior code wrote display:none onto <html> — a blank page from one user
  // filter line. `_hideElement`'s §5.26 guard is never reached by `:style()`.
  assert.deepEqual(written, {});
});

test('a subject-less op cannot sweep the page through a descendant continuation (§4.23)', () => {
  const e = engine();
  const doc = installDom();
  const spans = [domEl({ tagName: 'SPAN' }), domEl({ tagName: 'SPAN' })];
  doc.documentElement.textContent = 'Sponsored';
  doc.documentElement.querySelectorAll = (s) => (s === ':scope span' ? spans : []);

  const sel = ':has-text(Sponsored) span';
  e._proceduralRules = [{ selector: sel, plan: parseProceduralPlan(sel) }];
  e._applyAllProcedural();

  // Prior code hid every span on the page.
  assert.equal(e._hideQueue.size, 0);
});

test('a subject-less :matches-path() rule still applies — it is document-scoped (§4.23)', () => {
  const e = engine();
  const doc = installDom();
  const ad = domEl({ tagName: 'DIV' });
  doc.documentElement.querySelectorAll = (s) => (s === ':scope div.ad' ? [ad] : []);
  globalThis.location = { href: 'https://s.test/watch', pathname: '/watch', search: '', hostname: 's.test' };

  // 7 rules of this exact shape ship in EasyList/uBO today, so the guard must
  // reject subtree-reading seeds, not every subject-less rule.
  const sel = ':matches-path(/watch/) div.ad';
  e._proceduralRules = [{ selector: sel, plan: parseProceduralPlan(sel) }];
  e._applyAllProcedural();

  assert.equal(e._hideQueue.has(ad), true);
});

test(':style() on <body> is refused only when the declaration blanks the page (§4.23)', () => {
  const e = engine();
  const doc = installDom();
  const written = {};
  doc.body.style = { setProperty: (p, v) => { written[p] = v; } };

  // uBO ships ~100 anti-adblock rules that *restore* a scroll-locked page.
  e._applyOp(doc.body, 'style', 'overflow: auto !important', 'body:style(overflow: auto !important)');
  assert.equal(written.overflow, 'auto');

  e._applyOp(doc.body, 'style', 'display: none !important', 'body:style(display: none !important)');
  assert.equal(written.display, undefined);
});

test(':STYLE() in capitals restyles and does not hide, as :style() does', () => {
  const written = {};
  const p = domEl({ tagName: 'P', style: { setProperty: (prop, value) => { written[prop] = value; } } });
  installDom({ queryResults: { p: [p] } });
  const e = engine();
  e.init({ generic: [], domainSpecific: ['p:STYLE(color: red)', 'p:Style(margin: 0)'], exceptions: [] }, true);

  assert.deepEqual(written, { color: 'red', margin: '0' }, 'precondition: the operator is read whatever its case');
  // Prior code: whether a rule had ended in a restyle was asked of its text,
  // and in lower case only. `p:STYLE(…)` restyled the element and then hid it.
  assert.equal(e._hideQueue.has(p), false);
  assert.equal(e._hiddenCount, 0);
  e.stopObserver();

  // Didn't re-break: a rule without the operator still hides.
  const ad = domEl({ textContent: 'Ad' });
  installDom({ queryResults: { div: [ad] } });
  const hides = engine();
  hides.init({ generic: [], domainSpecific: ['div:has-text(Ad)'], exceptions: [] }, true);
  assert.equal(hides._hideQueue.has(ad), true);
  hides.stopObserver();
});

test(':style() on <body>: `! important` with a space is still a hide, and still refused (§4.23)', () => {
  const e = engine();
  const doc = installDom();
  const written = {};
  doc.body.style = { setProperty: (p, v) => { written[p] = v; } };

  // CSS allows white space after the `!`, and lists use it (`0px! important`).
  // Prior code compared `none ! important` with `none`, found them different,
  // and handed the declaration to `setProperty`. That call happens to reject
  // the value, so nothing was blanked; the refusal, though, is one predicate
  // shared with the service worker, which writes the same declarations into
  // a style sheet where `! important` is read as what it says.
  e._applyOp(doc.body, 'style', 'display: none ! important', 'body:style(display: none ! important)');
  e._applyOp(doc.body, 'style', 'height:0px! Important', 'body:style(height:0px! Important)');
  assert.deepEqual(written, {});

  // Didn't over-refuse: the same spelling on a declaration that restores.
  e._applyOp(doc.body, 'style', 'overflow: auto ! important', 'body:style(overflow: auto ! important)');
  assert.deepEqual(Object.keys(written), ['overflow']);
});

// ---------------------------------------------------------------------------
// §5.15 — `_recordCacheAccess` was the dominant cost of a procedural run:
// indexOf + splice on a 500-entry array, once per element per operator step.
// ---------------------------------------------------------------------------

test('LRU bookkeeping is O(1) per access, not a 500-entry array scan (§5.15)', () => {
  // What is asserted is the work itself, not how long it took. This test used
  // to time 250,000 accesses and require them under 200 ms: true of the code,
  // and false of a busy machine, where the same code took 210 to 380 ms.
  const KEYS = 500;
  const ACCESSES = 5000;
  const e = engine();
  const work = { get: 0, delete: 0, set: 0, walks: 0 };
  const cache = new (class extends Map {
    get(key) { work.get += 1; return super.get(key); }
    delete(key) { work.delete += 1; return super.delete(key); }
    set(key, value) { work.set += 1; return super.set(key, value); }
    keys() { work.walks += 1; return super.keys(); }
    values() { work.walks += 1; return super.values(); }
    entries() { work.walks += 1; return super.entries(); }
    forEach(...args) { work.walks += 1; return super.forEach(...args); }
    [Symbol.iterator]() { work.walks += 1; return super[Symbol.iterator](); }
  })();
  e._matchCache = cache;
  const order = [];
  for (let k = 0; k < KEYS; k++) {
    cache.set(`has-text|arg${k}`, new WeakMap());
    order.push(`has-text|arg${k}`);
  }
  for (const count of Object.keys(work)) work[count] = 0;

  for (let i = 0; i < ACCESSES; i++) {
    const key = `has-text|arg${(i * 7) % KEYS}`;
    e._recordCacheAccess(key);
    // The test's own model of "least recently used first": a list, moved by hand.
    order.splice(order.indexOf(key), 1);
    order.push(key);
  }

  // One lookup, one removal and one insertion for an access, whatever the
  // number of keys, and never a walk over them. The prior implementation
  // searched and spliced a 500-entry array each time.
  assert.deepEqual(work, { get: ACCESSES, delete: ACCESSES, set: ACCESSES, walks: 0 });
  // The cache's own order is the order of use...
  assert.deepEqual([...Map.prototype.keys.call(cache)], order);
  // ...and the engine keeps no second record of it that grows with the keys.
  for (const [name, value] of Object.entries(e)) {
    const size = Array.isArray(value) ? value.length : (value instanceof Set || (value instanceof Map && value !== cache) ? value.size : 0);
    assert.ok(size < KEYS, `engine.${name} holds ${size} entries after ${KEYS} keys were cached`);
  }
  // So the first key is the one to give up (`_evictCacheIfNeeded`).
  e._cacheAccessLimit = KEYS - 1;
  e._evictCacheIfNeeded();
  assert.equal(cache.has(order[0]), false);
  assert.equal(cache.has(order[1]), true);
});

test('a rule step reorders the LRU once, not once per element (§5.15)', () => {
  const e = engine();
  let reorders = 0;
  const spy = new (class extends Map {
    delete(key) { reorders++; return super.delete(key); }
  })();
  e._matchCache = spy;
  e._matchCache.set('other|x', new WeakMap());

  // One operator step applied across 100 candidates: the cache key is
  // per-rule, so the access only has to be recorded once.
  for (let i = 0; i < 100; i++) {
    e._applyOp(domEl({ textContent: 'Sponsored' }), 'has-text', 'Sponsored', 's');
  }
  assert.ok(reorders <= 1, `expected at most one LRU reorder, saw ${reorders}`);
});

test('cache eviction still drops the least recently used key (§5.15)', () => {
  const e = engine();
  e._cacheAccessLimit = 3;
  const el = domEl({ textContent: 'x' });
  for (const arg of ['a', 'b', 'c']) e._applyOp(el, 'has-text', arg, 's');
  e._applyOp(el, 'has-text', 'a', 's'); // refresh 'a'
  e._applyOp(el, 'has-text', 'd', 's'); // overflows — 'b' is now oldest

  assert.equal(e._matchCache.size, 3);
  assert.equal(e._matchCache.has('has-text|b'), false);
  assert.equal(e._matchCache.has('has-text|a'), true);
  assert.equal(e._matchCache.has('has-text|d'), true);
});

// ---------------------------------------------------------------------------
// §5.18 — the characterData gate never looked inside operator arguments.
// ---------------------------------------------------------------------------

test('a text operator nested in :has() still enables characterData (§5.18)', () => {
  globalThis.MutationObserver = StubMutationObserver;
  installDom();

  const e = engine();
  // Prior code checked only top-level `step.op`, so this very common uBO shape
  // reported `_hasTextRules === false` and the §5.28 fix never applied to it.
  e.init({ generic: ['div:has(span:has-text(Ad))'], domainSpecific: [] }, true);
  assert.equal(e._hasTextRules, true);
  assert.equal(StubMutationObserver.lastInstance.options.characterData, true);
  e.stopObserver();
});

// ---------------------------------------------------------------------------
// §5.19 — dirty-root snapshots pinned up to 1,000 elements, detached ones
// included, until the 5-minute sweep.
// ---------------------------------------------------------------------------

test('the dirty-root snapshot is released once the run consumes it (§5.19)', () => {
  const e = engine();
  installDom();
  e._proceduralRules = [{ selector: 'div:has-text(x)', plan: parseProceduralPlan('div:has-text(x)') }];
  e._lastDirtyRoots = new Set([domEl(), domEl(), domEl()]);

  e._applyAllProcedural();
  // Prior code held the array until `_startCacheSweep` fired, five minutes on.
  assert.equal(e._lastDirtyRoots.size, 0);
});

test('stopObserver() drops every element reference the engine holds (§5.19)', () => {
  const e = engine();
  globalThis.MutationObserver = StubMutationObserver;
  installDom();
  e._proceduralRules = [{ selector: 'div:has-text(x)', plan: parseProceduralPlan('div:has-text(x)') }];
  e._startObserver();
  e._startCacheSweep();
  e._dirtyRoots.add(domEl());
  e._lastDirtyRoots.add(domEl());
  e._hideQueue.add(domEl());

  e.stopObserver();
  assert.equal(e._observer, null);
  assert.equal(e._cacheSweepInterval, null);
  assert.equal(e._dirtyRoots.size, 0);
  assert.equal(e._lastDirtyRoots.size, 0);
  assert.equal(e._hideQueue.size, 0);
});

// ---------------------------------------------------------------------------
// §5.20 — a malformed line became a different, valid rule.
// ---------------------------------------------------------------------------

test('an unterminated operator argument rejects the whole selector (§5.20)', () => {
  // Prior code returned `[{css div}, {op has-text, arg "A"}]` — it silently
  // dropped the last character and matched a rule nobody wrote.
  assert.equal(parseProceduralPlan('div:has-text(Ad'), null);
  assert.equal(parseProceduralPlan('div:has(span:has-text(Ad)'), null);
  assert.equal(parseProceduralPlan('div:upward(2'), null);
});

test('a malformed procedural rule is dropped at ingestion, not half-applied (§5.20)', () => {
  globalThis.MutationObserver = StubMutationObserver;
  installDom();
  const e = engine();
  e.init({ generic: ['div:has-text(Ad', 'div:has-text(Ad)'], domainSpecific: [] }, true);

  assert.equal(e._proceduralRules.length, 1);
  assert.equal(e._proceduralRules[0].selector, 'div:has-text(Ad)');
  e.stopObserver();
});

test('well-formed selectors are unaffected by the malformed-input guard (§5.20)', () => {
  assert.deepEqual(parseProceduralPlan('div:has-text(Ad)'), [
    { type: 'css', kind: 'compound', selector: 'div' },
    { type: 'op', op: 'has-text', arg: 'Ad' },
  ]);
  assert.equal(parseProceduralPlan('div:has-text(Ad) span').length, 3);
  assert.equal(parseProceduralPlan('div:semantic(x)')[1].op, 'semantic');
  assert.equal(parseProceduralPlan(':xpath(//div[contains(text(),"Ad")])')[0].op, 'xpath');
});

// ---------------------------------------------------------------------------
// docs/REVIEW-2026-09.md §3.2 — one shared operator list; unknown operators
// are tokenized as procedural (so they never reach a CSS joiner) and fail
// closed in `_applyOp`.
// ---------------------------------------------------------------------------

const UNIMPLEMENTED_OPS = ['matches-media', 'shadow', 'matches-prop', 'others', 'remove-attr', 'remove-class'];

test('3.2: :matches-media()/:shadow()/:matches-prop()/:others()/:remove-*() are procedural and fail closed', () => {
  globalThis.MutationObserver = StubMutationObserver;
  const target = domEl({ matches: () => true, getAttribute: () => 'x', className: 'cls' });
  installDom({ queryResults: { div: [target] } });
  const e = engine();
  const rules = [
    'div:matches-media((min-width: 800px))',
    'div:shadow(.x)',
    'div:matches-prop(foo)',
    'div:others(.x)',
    'div:remove-attr(data-x)',
    'div:remove-class(cls)',
  ];
  // `div:semantic(x)` in string form rode the same hand-kept literal (§5.20).
  e.init({ generic: rules, domainSpecific: ['div:semantic(x)'] }, true);

  // Prior code: none of these was a known operator, so `div:shadow(.x)` and
  // its siblings were pushed to `_cssSelectors` — and, on the SW/WASM path,
  // comma-joined into a declaration the browser then discarded whole.
  assert.deepEqual(e._cssSelectors, []);
  assert.deepEqual(e._proceduralRules.map((r) => r.selector), [...rules, 'div:semantic(x)']);
  assert.deepEqual(e._proceduralRules.map((r) => r.plan[1].op), [...UNIMPLEMENTED_OPS, 'semantic']);

  // init() ran the first procedural scan; every rule matched `div` and every
  // operator is unimplemented, so nothing may be hidden.
  assert.equal(e._hideQueue.size, 0);
  assert.equal(e._hiddenCount, 0);
  for (const op of UNIMPLEMENTED_OPS) {
    assert.equal(e._applyOp(target, op, 'x', `div:${op}(x)`), null, `${op} fails closed`);
  }
  e.stopObserver();
});

test('3.2: ABP aliases plan as their uBO equivalents', () => {
  // The JS planner canonicalizes the step name.
  assert.deepEqual(parseProceduralPlan('div:-abp-has(.x)'), [
    { type: 'css', kind: 'compound', selector: 'div' },
    { type: 'op', op: 'has', arg: '.x' },
  ]);
  assert.equal(parseProceduralPlan('div:-abp-contains(ad)')[1].op, 'has-text');
  assert.equal(parseProceduralPlan('div:-abp-properties(width: 300px)')[1].op, 'matches-css');

  // The Rust planner emits the alias name unchanged, so `_applyOp` maps it too.
  const e = engine();
  const hit = makeEl({ descendants: [makeEl({ matchesSelectors: ['.x'] })] });
  const miss = makeEl({ descendants: [] });
  assert.equal(e._applyOp(hit, '-abp-has', '.x', 's'), hit);
  assert.equal(e._applyOp(miss, '-abp-has', '.x', 's'), null);

  const sponsored = { ...makeEl(), textContent: 'Sponsored ad' };
  const article = { ...makeEl(), textContent: 'Real article' };
  assert.equal(e._applyOp(sponsored, '-abp-contains', 'ad', 's'), sponsored);
  assert.equal(e._applyOp(article, '-abp-contains', 'ad', 's'), null);

  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '300px' });
  const wide = makeEl();
  assert.equal(e._applyOp(wide, '-abp-properties', 'width: 300px', 's'), wide);
  assert.equal(e._applyOp(wide, '-abp-properties', 'width: 728px', 's'), null);
});

test('3.2: the JS planner tokenises operator names case-insensitively', () => {
  // The Rust planner (B1) matches case-insensitively; the two must agree on
  // what is procedural or `DIV:Has-Text(x)` is a valid-looking CSS selector
  // to one engine and a plan to the other.
  assert.deepEqual(parseProceduralPlan('DIV:Has-Text(x)'), [
    { type: 'css', kind: 'compound', selector: 'DIV' },
    { type: 'op', op: 'has-text', arg: 'x' },
  ]);
  assert.equal(parseProceduralPlan('div:-ABP-HAS(.x)')[1].op, 'has');
});

test('3.2 (didn\'t re-break): native pseudo-classes stay CSS and known operators still plan', () => {
  globalThis.MutationObserver = StubMutationObserver;
  installDom();
  const e = engine();
  e.init({
    generic: ['.plain-ad', 'div:has(.x)', 'div:not(:is(.a, .b))', 'li:nth-child(2n+1)'],
    domainSpecific: ['div:has-text(Ad)', 'div:upward(2)', 'div:if-not(.keep)', 'div:matches-css(width: 1px)'],
  }, true);

  assert.deepEqual(e._cssSelectors, ['.plain-ad', 'div:has(.x)', 'div:not(:is(.a, .b))', 'li:nth-child(2n+1)']);
  assert.deepEqual(e._proceduralRules.map((r) => r.plan[1].op), ['has-text', 'upward', 'if-not', 'matches-css']);
  e.stopObserver();
});

// ---------------------------------------------------------------------------
// docs/REVIEW-2026-09.md §3.2 (C1b) — the three action operators.
// `:remove-attr()` / `:remove-class()` act on the element and hide nothing;
// `:others()` is set-level: evaluated once per rule over every subject.
// ---------------------------------------------------------------------------

/** A stub element with a real parent/child tree, a classList and attributes. */
function treeEl(tag, { className = '', attrs = {}, children = [] } = {}) {
  const classes = new Set(className.split(/\s+/).filter(Boolean));
  const attributes = new Map(Object.entries(attrs));
  const el = domEl({
    tagName: tag.toUpperCase(),
    className,
    children,
    classList: {
      contains: (c) => classes.has(c),
      remove: (c) => classes.delete(c),
      [Symbol.iterator]: () => classes[Symbol.iterator](),
    },
    getAttribute: (n) => (attributes.has(n) ? attributes.get(n) : null),
    hasAttribute: (n) => attributes.has(n),
    removeAttribute: (n) => attributes.delete(n),
    getAttributeNames: () => [...attributes.keys()],
    contains: (other) => other === el || children.some((c) => c.contains(other)),
  });
  for (const c of children) c.parentElement = el;
  return el;
}

function flatten(el, out = []) {
  out.push(el);
  for (const c of el.children) flatten(c, out);
  return out;
}

/** body > div.a > p.s1, body > div.c > p.s2, body > div.b > span — the brief's fixture. */
function othersFixture() {
  const s1 = treeEl('p', { className: 's1' });
  const s2 = treeEl('p', { className: 's2' });
  const span = treeEl('span');
  const a = treeEl('div', { className: 'a', children: [s1] });
  const c = treeEl('div', { className: 'c', children: [s2] });
  const b = treeEl('div', { className: 'b', children: [span] });
  const body = treeEl('body', { children: [a, c, b] });
  const head = treeEl('head');
  const html = treeEl('html', { children: [head, body] });
  return { html, head, body, a, b, c, s1, s2, span };
}

function installTree(tree, queryResults) {
  const all = flatten(tree.html);
  const doc = installDom({ queryResults: { '*': all, ...queryResults } });
  doc.documentElement = tree.html;
  doc.head = tree.head;
  doc.body = tree.body;
  return doc;
}

test('3.2: :remove-attr() strips the named attribute and hides nothing', () => {
  globalThis.MutationObserver = StubMutationObserver;
  const el = treeEl('div', { attrs: { 'data-ad': '1', 'data-track-id': 'x', role: 'x' } });
  installDom({ queryResults: { div: [el] } });
  const e = engine();
  e.init({ generic: ['div:remove-attr(data-ad)'], domainSpecific: [] }, true);

  // Prior code: `remove-attr` fell through to the fail-closed default.
  assert.equal(el.hasAttribute('data-ad'), false);
  assert.equal(el.hasAttribute('role'), true);
  assert.equal(e._hideQueue.size, 0);
  assert.equal(e._hiddenCount, 0);

  // Returns the element when something was removed, null otherwise.
  assert.equal(e._applyOp(el, 'remove-attr', 'data-ad', 's'), null);
  assert.equal(e._applyOp(el, 'remove-attr', '/^data-track/', 's'), el);
  assert.equal(el.hasAttribute('data-track-id'), false);
  e.stopObserver();
});

test('3.2: :remove-class() strips one class and hides nothing', () => {
  globalThis.MutationObserver = StubMutationObserver;
  const html = treeEl('html', { className: 'show-intro-popup other' });
  installDom({ queryResults: { 'html.show-intro-popup': [html] } });
  const e = engine();
  e.init({ generic: ['html.show-intro-popup:remove-class(show-intro-popup)'], domainSpecific: [] }, true);

  assert.equal(html.classList.contains('show-intro-popup'), false);
  assert.equal(html.classList.contains('other'), true);
  assert.equal(e._hideQueue.size, 0);
  assert.equal(e._hiddenCount, 0);
  e.stopObserver();
});

test('3.2: :remove-class() takes one name or a regex, not a list', () => {
  const e = engine();
  const el = treeEl('div', { className: 'a b ad-slot' });

  // uBO's contract: one class name. A space-separated list is not a name.
  assert.equal(e._applyOp(el, 'remove-class', 'a b', 's'), null);
  assert.deepEqual([...el.classList], ['a', 'b', 'ad-slot']);

  assert.equal(e._applyOp(el, 'remove-class', 'a', 's'), el);
  assert.deepEqual([...el.classList], ['b', 'ad-slot']);
  assert.equal(e._applyOp(el, 'remove-class', 'a', 's'), null); // nothing left to remove

  assert.equal(e._applyOp(el, 'remove-class', '/^ad-/', 's'), el);
  assert.deepEqual([...el.classList], ['b']);
});

test('3.2: :others() keeps every subject of a selector-list base and their paths', () => {
  globalThis.MutationObserver = StubMutationObserver;
  const t = othersFixture();
  installTree(t, { 'p.s1, p.s2': [t.s1, t.s2] });
  const e = engine();
  e.init({ generic: [], domainSpecific: ['p.s1, p.s2:others()'] }, true);

  // A per-element complement would have hidden p.s2 (and div.c) while
  // evaluating p.s1, and vice versa — the set-level reading keeps both.
  assert.equal(e._hideQueue.has(t.b), true);
  assert.equal(e._hideQueue.has(t.span), true);
  for (const kept of [t.a, t.c, t.s1, t.s2, t.body]) {
    assert.equal(e._hideQueue.has(kept), false, `${kept.tagName}.${kept.className} is kept`);
  }
  assert.equal(e._hiddenCount, 2);
  e.stopObserver();
});

test('3.2: :others() never touches the document scaffolding', () => {
  globalThis.MutationObserver = StubMutationObserver;
  const t = othersFixture();
  installTree(t, { 'p.s2': [t.s2] });
  const e = engine();
  e.init({ generic: ['p.s2:others()'], domainSpecific: [] }, true);

  for (const root of [t.html, t.head, t.body]) {
    assert.equal(e._hideQueue.has(root), false, root.tagName);
    assert.equal(e._hiddenElements.has(root), false, root.tagName);
  }
  // Everything off p.s2's path is hidden: div.a, p.s1, div.b, span.
  assert.deepEqual([t.a, t.s1, t.b, t.span].map((x) => e._hideQueue.has(x)), [true, true, true, true]);
  assert.equal(e._hideQueue.has(t.c), false);
  e.stopObserver();
});

test('3.2: :others() skips and reports once above the element budget', () => {
  globalThis.MutationObserver = StubMutationObserver;
  const t = othersFixture();
  const doc = installTree(t, { 'p.s2': [t.s2] });
  const huge = flatten(t.html);
  while (huge.length <= 5000) huge.push(treeEl('div'));
  doc.querySelectorAll = (sel) => (sel === '*' ? huge : sel === 'p.s2' ? [t.s2] : []);

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    const e = engine();
    e.init({ generic: ['p.s2:others()'], domainSpecific: [] }, true);
    e._applyAllProcedural();
    e._applyAllProcedural();
    assert.equal(e._hideQueue.size, 0);
    assert.equal(warnings.filter((w) => /budget/.test(w)).length, 1);
    e.stopObserver();
  } finally {
    console.warn = origWarn;
  }
});

test('3.2: a trailing step after an action operator is rejected at ingestion', () => {
  for (const sel of [
    'div:remove-attr(x):upward(1)',
    'div:remove-class(a) > p',
    'div:others() span',
    'div:remove():has-text(x)',
  ]) {
    assert.equal(parseProceduralPlan(sel), null, sel);
  }
  // The action operator as the last step is the supported shape.
  assert.equal(parseProceduralPlan('div:has-text(x):remove-attr(y)').at(-1).op, 'remove-attr');
  assert.equal(parseProceduralPlan('p.s1, p.s2:others()').length, 2);

  globalThis.MutationObserver = StubMutationObserver;
  installDom();
  const e = engine();
  e.init({ generic: ['div:remove-attr(x):upward(1)', 'div:others() span'], domainSpecific: [] }, true);
  assert.equal(e._proceduralRules.length, 0);
  e.stopObserver();
});

test('3.2: action operator results are never cached', () => {
  const e = engine();
  const el = treeEl('div');
  assert.equal(e._applyOp(el, 'remove-attr', 'data-x', 's'), null);
  el.getAttributeNames = () => ['data-x'];
  el.hasAttribute = (n) => n === 'data-x';
  // A cached "no attribute" verdict would return null here.
  assert.equal(e._applyOp(el, 'remove-attr', 'data-x', 's'), el);
  assert.equal(e._matchCache.has('remove-attr|data-x'), false);
});

test('3.2 (didn\'t re-break): :matches-media()/:shadow()/:matches-prop() still fail closed and :others() is not per-element', () => {
  const e = engine();
  const el = treeEl('div');
  for (const op of ['matches-media', 'shadow', 'matches-prop', 'others']) {
    assert.equal(e._applyOp(el, op, 'x', `div:${op}(x)`), null, op);
  }
  // `:remove()` still removes (regression guard for the existing action op).
  const child = domEl({ parentElement: domEl() });
  assert.equal(e._applyOp(child, 'remove', '', 'div:remove()'), null);
  assert.equal(e._removeQueue.has(child), true);
});

// ---------------------------------------------------------------------------
// docs/REVIEW-2026-09.md §5.10 — page-visible fixed markers. Every element the
// engine hid was stamped `__adblock_hidden__="1"` and the sheets it injects
// carried fixed ids, so `document.querySelector('[__adblock_hidden__]')` was a
// one-line blocker detector. The `_hiddenElements` WeakSet (§5.27) was already
// the dedupe.
// ---------------------------------------------------------------------------

/** Unlike `installDom`'s rAF, this one can be flushed by hand. */
function installFlushableRaf() {
  let pending = null;
  globalThis.requestAnimationFrame = (cb) => { pending = cb; return 1; };
  return () => {
    const cb = pending;
    pending = null;
    cb?.();
    return typeof cb === 'function';
  };
}

/** Give the stub document just enough to mount <style> nodes, in DOM order. */
function installStyleSink(doc) {
  const mounted = [];
  doc.createElement = () => ({
    id: '',
    textContent: '',
    remove() {
      const i = mounted.indexOf(this);
      if (i !== -1) mounted.splice(i, 1);
    },
  });
  doc.head.prepend = (node) => { mounted.unshift(node); };
  doc.head.appendChild = (node) => { mounted.push(node); };
  return mounted;
}

test('5.10: hidden elements carry no attribute a page can query', () => {
  const e = engine();
  installDom();
  const flush = installFlushableRaf();

  const attrs = new Map();
  const styled = {};
  const el = domEl({
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => { attrs.set(name, String(value)); },
    style: { setProperty: (prop, value, priority) => { styled[prop] = `${value} !${priority}`; } },
  });

  e._hideElement(el, '.ad');
  assert.equal(flush(), true, 'the hide was flushed');

  // Prior code stamped `__adblock_hidden__="1"` in the flush.
  assert.deepEqual([...attrs.keys()], []);
  // Didn't re-break: the element is still hidden, by the inline style alone.
  assert.deepEqual(styled, { display: 'none !important', visibility: 'hidden !important' });
});

test('5.10: a marker the page stamps itself does not switch hiding off', () => {
  const e = engine();
  installDom();

  // `_hideElement` read the attribute back as a second dedupe, so a page could
  // stamp `__adblock_hidden__` on its own ad containers and have the engine
  // skip every one of them as "already hidden".
  const el = domEl({ getAttribute: (name) => (name === '__adblock_hidden__' ? '1' : null) });
  e._hideElement(el, '.ad');
  assert.equal(e._hideQueue.has(el), true);
  assert.equal(e._hiddenCount, 1);

  // Didn't re-break (§5.27): the WeakSet alone still dedupes.
  e._hideElement(el, '.ad');
  assert.equal(e._hiddenCount, 1);
});

test('5.10: injected style ids are not fixed strings', async () => {
  const rules = { generic: ['.plain-ad'], domainSpecific: [], exceptions: ['.keep'] };
  const mounted = installStyleSink(installDom());
  const e = engine();
  e.init(rules); // `proceduralOnly` off: the engine injects its own sheets
  assert.equal(mounted.length, 2);
  const [hide, exception] = mounted;

  // Prior code: the same two names on every page, so
  // `document.getElementById('__adblock_cosmetic_styles__')` both detected the
  // blocker and handed the page the sheet to remove.
  assert.notEqual(hide.id, '__adblock_cosmetic_styles__');
  assert.notEqual(exception.id, '__adblock_exception_styles__');

  // One token per document: a second module instance is what a second
  // document's content script gets, and it rolls its own.
  const other = await import('./cosmetic-engine.js?a-second-document');
  const otherMounted = installStyleSink(installDom());
  const otherEngine = new other.CosmeticEngine();
  otherEngine.init(rules);
  assert.equal(otherMounted.length, 2);
  for (const node of otherMounted) {
    assert.equal(mounted.some((m) => m.id === node.id), false, `"${node.id}" is the same in every document`);
  }

  for (const { id } of [...mounted, ...otherMounted]) {
    assert.doesNotMatch(id, /adblock|nullify/i);
    // Still a usable id: non-empty, and never starting with a digit.
    assert.match(id, /^[a-z][0-9a-z]*$/);
  }
  e.stopObserver();
  otherEngine.stopObserver();
});

test('5.10 (didn\'t re-break): re-injection replaces the engine\'s own sheets and keeps their order', () => {
  const mounted = installStyleSink(installDom());
  const e = engine();
  e._injectCSS(['.a']);
  e._injectExceptionCSS(['.keep']);
  const ids = mounted.map((node) => node.id);

  // The tokens are rolled once and held in module scope, so a re-injection
  // lands under the same ids instead of stacking a second pair of sheets.
  e._injectCSS(['.b']);
  e._injectExceptionCSS(['.keep-too']);
  assert.equal(mounted.length, 2);
  assert.deepEqual(mounted.map((node) => node.id), ids);
  // The hide sheet stays first and the exception sheet last, so it still wins.
  assert.match(mounted[0].textContent, /^\.b\{display:none!important/);
  assert.match(mounted[1].textContent, /^\.keep-too\{display:revert!important/);
});

// ---------------------------------------------------------------------------
// `attributeHides` — hiding by an attribute whose name the service worker drew
// for this document, and whose rule is in the user-origin sheet it inserted.
// The engine used to hide with an inline style only: readable by the page as
// the element's `style` attribute, and undone for good by one
// `style.removeProperty('display')`, because an element the engine has hidden
// is never looked at again.
// ---------------------------------------------------------------------------

const TOKEN = 'k4x9q2m7ab';

/** An element whose attributes and inline style writes can be read back. */
function attrEl(overrides = {}) {
  const attrs = new Map();
  const styled = {};
  const styleWrites = [];
  let writes = 0;
  return domEl({
    attrs,
    styled,
    styleWrites,
    attributeWrites: () => writes,
    hasAttribute: (name) => attrs.has(name),
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => { writes += 1; attrs.set(name, String(value)); },
    removeAttribute: (name) => { attrs.delete(name); },
    style: { setProperty: (prop, value, priority) => { styled[prop] = `${value} !${priority}`; styleWrites.push(prop); } },
    ...overrides,
  });
}

/**
 * Stand in for the timers, so that the engine's debounced run can be made to
 * happen now. Returns a function that runs everything that is waiting.
 */
function installTimers(t) {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  let waiting = new Map();
  let ids = 0;
  globalThis.setTimeout = (fn) => { waiting.set(++ids, fn); return ids; };
  globalThis.clearTimeout = (id) => { waiting.delete(id); };
  t.after(() => { Object.assign(globalThis, real); });
  return () => {
    const due = [...waiting.values()];
    waiting = new Map();
    for (const fn of due) fn();
    return due.length;
  };
}

/** Count what the engine reports as blocked from here on (its report timer empties its own counter). */
function countReports(t) {
  const real = globalThis.chrome;
  let reported = 0;
  globalThis.chrome = {
    runtime: {
      sendMessage: (message) => {
        if (message?.type === 'CONTENT_BLOCKED') reported += message.payload.count;
        return Promise.resolve({});
      },
    },
  };
  t.after(() => { globalThis.chrome = real; });
  return () => reported;
}

class RecordingObserver {
  static instances = [];
  constructor(callback) {
    this.callback = callback;
    this.options = null;
    this.connected = false;
    RecordingObserver.instances.push(this);
  }
  observe(_target, options) { this.options = options; this.connected = true; }
  disconnect() { this.connected = false; }
}

/** Install the observer double; returns the list every observer the engine makes is added to. */
function installObservers() {
  RecordingObserver.instances = [];
  globalThis.MutationObserver = RecordingObserver;
  return RecordingObserver.instances;
}
const watchingToken = (observers) => observers.filter((o) => o.connected && o.options?.attributeFilter?.includes(TOKEN));

/** The page takes the attribute off, and the observer is told, as a browser tells it. */
function pageRemoves(observer, el) {
  el.removeAttribute(TOKEN);
  observer.callback([{ type: 'attributes', attributeName: TOKEN, target: el }]);
}

test('attributeHides: with a token an element is hidden by the attribute, and its style is not touched', () => {
  installDom();
  installObservers();
  const flush = installFlushableRaf();
  const e = new CosmeticEngine({ hideToken: TOKEN });
  const el = attrEl();

  e._hideElement(el, 'div:has-text(Ad)');
  assert.equal(flush(), true, 'the hide was flushed');

  // Prior code: no attribute, and `display` and `visibility` written inline.
  assert.deepEqual([...el.attrs], [[TOKEN, '']]);
  assert.deepEqual(el.styled, {});
  // The counters and the dedupe are what they were.
  assert.equal(e._hiddenCount, 1);
  e._hideElement(el, 'div:has-text(Ad)');
  assert.equal(e._hiddenCount, 1);
  e.stopObserver();
});

test('attributeHides (didn\'t re-break): without a token an element is hidden exactly as before', () => {
  for (const options of [undefined, {}, { hideToken: null }, { hideToken: undefined }]) {
    installDom();
    const observers = installObservers();
    const flush = installFlushableRaf();
    const e = options === undefined ? new CosmeticEngine() : new CosmeticEngine(options);
    const el = attrEl();

    e._hideElement(el, '.ad');
    flush();

    assert.deepEqual([...el.attrs], []);
    assert.deepEqual(el.styled, { display: 'none !important', visibility: 'hidden !important' });
    // The two writes, in the order they were always made: a page that
    // watches `style` sees one record after the other.
    assert.deepEqual(el.styleWrites, ['display', 'visibility']);
    assert.equal(observers.length, 0, 'and nothing is observed on its account');
    e.stopObserver();
  }
});

test('attributeHides: a token that is not of the shape the worker draws is not used', () => {
  // The name goes straight into `setAttribute`. Anything but ten characters of
  // the worker's alphabet, with its digit in second place, is not a name the
  // worker made, and the engine then hides the way that needs no name.
  for (const bad of ['', 'onclick', 'spellcheck', 'style', 'K4x9q2m7ab', 'k4x9q2m7a', 'k4x9q2m7abc', '4kx9q2m7ab', 'k4x9 2m7ab', 'k4x9q2m7a]', 42, {}, ['k4x9q2m7ab']]) {
    installDom();
    installObservers();
    const flush = installFlushableRaf();
    const e = new CosmeticEngine({ hideToken: bad });
    const el = attrEl();
    e._hideElement(el, '.ad');
    flush();
    assert.deepEqual([...el.attrs], [], `token ${JSON.stringify(bad)}`);
    assert.deepEqual(el.styled, { display: 'none !important', visibility: 'hidden !important' });
    e.stopObserver();
  }
});

test('attributeHides: an element the page takes the token off is asked of the rules again, and not hidden unasked', (t) => {
  const runTimers = installTimers(t);
  const reported = countReports(t);
  const node = attrEl({ textContent: 'Sponsored' });
  installDom({ queryResults: { div: [node] } });
  const observers = installObservers();
  const flush = installFlushableRaf();
  const e = new CosmeticEngine({ hideToken: TOKEN });
  e.init({ generic: [], domainSpecific: ['div:has-text(Sponsored)'], exceptions: [] }, true);
  flush();
  assert.equal(node.hasAttribute(TOKEN), true, 'precondition: hidden by the token');
  const [observer] = watchingToken(observers);
  assert.ok(observer, 'the token is watched once something is hidden by it');
  assert.deepEqual(observer.options, { attributes: true, attributeFilter: [TOKEN], subtree: true });

  // The page reuses the node for other content, and rebuilds its attributes.
  node.textContent = 'An article the reader came for';
  pageRemoves(observer, node);
  // A put-back that does not ask: the token is on the node again before the
  // page's next statement runs, and the article is hidden for good, since an
  // element the engine has hidden is never looked at again.
  assert.equal(node.hasAttribute(TOKEN), false, 'not put back unasked');
  assert.equal(runTimers() > 0, true, 'a run of the rules was scheduled');
  flush();
  assert.equal(node.hasAttribute(TOKEN), false, 'no rule matches it now: it stays as the page left it');
  assert.equal(node.attributeWrites(), 1);

  // The node is an ad again (the tree observer reports such a change; here it is reported by hand).
  node.textContent = 'Sponsored';
  e._markDirty(node);
  e._scheduleProceduralRun();
  runTimers();
  flush();
  assert.equal(node.hasAttribute(TOKEN), true, 'a rule matches it again: hidden again');
  // Counted when it was first hidden, and not a second time.
  runTimers();
  assert.equal(reported(), 1);
  e.stopObserver();
});

test('attributeHides: an ad the page strips the token off is hidden again at the next run, four times in any second', (t) => {
  const runTimers = installTimers(t);
  const reported = countReports(t);
  let now = 10_000;
  t.mock.method(performance, 'now', () => now);
  const ad = attrEl({ textContent: 'Sponsored' });
  installDom({ queryResults: { div: [ad] } });
  const observers = installObservers();
  const flush = installFlushableRaf();
  const e = new CosmeticEngine({ hideToken: TOKEN });
  e.init({ generic: [], domainSpecific: ['div:has-text(Sponsored)'], exceptions: [] }, true);
  flush();
  const [observer] = watchingToken(observers);
  /** The page takes the token off; the rules are asked; the frame is drawn. */
  const strip = () => { pageRemoves(observer, ad); runTimers(); flush(); return ad.hasAttribute(TOKEN); };

  // Prior code (and the inline style today): taken off once, visible for good.
  assert.equal(strip(), true, 'hidden again');
  now += 100;
  assert.equal(strip(), true);
  now += 100;
  assert.equal(strip(), true);
  now += 100;
  assert.equal(strip(), true, 'the fourth time in the second too');
  now += 100;
  assert.equal(strip(), false, 'not the fifth');
  // Released, not forgotten: once a second has passed since the first of the
  // four, the next run hides it again without the page doing anything.
  now = 10_000 + 999;
  e._scheduleProceduralRun(); runTimers(); flush();
  assert.equal(ad.hasAttribute(TOKEN), false, 'not inside the second');
  now = 10_000 + 1000;
  e._scheduleProceduralRun(); runTimers(); flush();
  assert.equal(ad.hasAttribute(TOKEN), true, 'a second after the first of the four');
  // The window slides: three of the last four are still inside it, so one
  // more now is the fourth, and the next is refused. No boundary lets eight
  // through in a row.
  assert.equal(strip(), false);
  now += 100;                      // 10,100 + 1000: the second of the first four has left the window
  e._scheduleProceduralRun(); runTimers(); flush();
  assert.equal(ad.hasAttribute(TOKEN), true);
  assert.equal(strip(), false);
  runTimers();
  assert.equal(reported(), 1, 'and all of it was one hide to the counters');
  e.stopObserver();
});

test('attributeHides: the engine\'s own writes, and elements it did not hide, cause no write', () => {
  installDom();
  const observers = installObservers();
  const flush = installFlushableRaf();
  const e = new CosmeticEngine({ hideToken: TOKEN });
  const el = attrEl();
  const stranger = attrEl();
  e._hideElement(el, 'div:has-text(Ad)');
  flush();
  const [observer] = watchingToken(observers);
  const writesAfterHide = el.attributeWrites();
  assert.equal(writesAfterHide, 1);

  // The record a browser delivers for the engine's own `setAttribute`: the
  // attribute is there. Answering it with another write would be a loop.
  observer.callback([{ type: 'attributes', attributeName: TOKEN, target: el }]);
  observer.callback([{ type: 'attributes', attributeName: TOKEN, target: el }]);
  assert.equal(el.attributeWrites(), writesAfterHide);

  // The page plays with the name on an element of its own.
  stranger.setAttribute(TOKEN, '');
  const strangerWrites = stranger.attributeWrites();
  pageRemoves(observer, stranger);
  assert.equal(stranger.attributeWrites(), strangerWrites);
  assert.equal(stranger.hasAttribute(TOKEN), false);
  // And none of it made the engine run its rules again: only an element of
  // its own that has lost the token is a reason for that.
  assert.equal(e._proceduralDebounce, null);
  e.stopObserver();
});

test('attributeHides: the token is not a reason for the engine\'s other observers to run', () => {
  const ad = attrEl({ textContent: 'Ad' });
  installDom({ queryResults: { div: [ad], '[data-state]': [] } });
  const observers = installObservers();
  const flush = installFlushableRaf();
  const e = new CosmeticEngine({ hideToken: TOKEN });
  e.init({ generic: [], domainSpecific: ['div:has-text(Ad)', '[data-state]:watch-attr(data-state):has-text(x)'], exceptions: [] }, true);
  flush();
  assert.equal(ad.hasAttribute(TOKEN), true, 'precondition: the rule hid the element by the token');

  const others = observers.filter((o) => !o.options?.attributeFilter?.includes(TOKEN));
  assert.equal(others.length, 2, 'the tree observer and the watch-attr observer');
  for (const observer of others) {
    // Neither is told about an attribute unless a rule named it.
    const told = observer.options.attributes === true
      && (observer.options.attributeFilter === undefined || observer.options.attributeFilter.includes(TOKEN));
    assert.equal(told, false, JSON.stringify(observer.options));
  }
  assert.deepEqual(others.find((o) => o.options.attributes).options.attributeFilter, ['data-state']);
  e.stopObserver();
});

test('attributeHides: the token is no longer watched once the document goes away', () => {
  installDom();
  const observers = installObservers();
  const flush = installFlushableRaf();
  const e = new CosmeticEngine({ hideToken: TOKEN });
  const el = attrEl();
  e._hideElement(el, 'div:has-text(Ad)');
  flush();
  assert.equal(watchingToken(observers).length, 1);

  e.stopObserver();
  assert.equal(watchingToken(observers).length, 0);
  // A hide that was still queued does not start it again.
  const late = attrEl();
  e._hideElement(late, 'div:has-text(Ad)');
  flush();
  assert.equal(watchingToken(observers).length, 0);
});

test('attributeHides (didn\'t re-break): :remove() still removes, token or not', () => {
  installDom();
  installObservers();
  const flush = installFlushableRaf();
  const e = new CosmeticEngine({ hideToken: TOKEN });
  let removed = 0;
  const el = attrEl({ parentElement: domEl(), remove: () => { removed += 1; } });
  e._removeElement(el, 'div:remove()');
  flush();
  assert.equal(removed, 1);
  assert.deepEqual([...el.attrs], []);
  e.stopObserver();
});
