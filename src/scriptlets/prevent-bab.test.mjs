/**
 * prevent-bab (uBO: `prevent-bab`, aliases `nobab` and `bab-defuser`): stop
 * BlockAdBlock, a packaged anti-adblock script, from starting. 21 shipped
 * rules, all under the alias `nobab`, none with an argument.
 *
 * BlockAdBlock hands its own code to `eval`, and arms its check with a string
 * given to `setTimeout`. Both are recognised by what that code always carries.
 * The samples below are written for this test from those markers; none is
 * BlockAdBlock's code.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;

const { isBlockAdBlockSource, preventBab } = await import('./prevent-bab.js');
const { noSetTimeout } = await import('./no-set-timeout-if.js');

// What the packed build's decoder and loader are made of: the fifteen things
// the recogniser votes on.
const PACKED_PARTS = [
  'n = s<<2|r>>4',
  '"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/="',
  '"AdBlock"',
  'd.documentElement.doScroll("left")',
  'w.sessionStorage',
  'el.clientWidth',
  '"DOMContentLoaded"',
  'String.fromCharCode(c)',                                          // counts for two: it contains `fromCharCode`
  'w.localStorage',
  'k.charAt(i)',
  'document.getElementById(id)',
  'w.addEventListener(e, f)',
  'Math.random()',                                                   // counts for two: `random` and `Math`
];
const packedSample = (parts) => `(function (w, d) { ${parts.join('; ')}; })(window, document)`;

test('the product name, its storage key and its stored flag each give it away', () => {
  assert.equal(isBlockAdBlockSource('var blockadblock = new BlockAdBlock();'), true);
  assert.equal(isBlockAdBlockSource('el.id = "babasbmsgx";'), true);
  assert.equal(isBlockAdBlockSource("if (localStorage.getItem('babn')) { show(); }"), true);
});

test('the packed build is recognised when four fifths of its markers are present, and not below that', () => {
  assert.equal(isBlockAdBlockSource(packedSample(PACKED_PARTS)), true, 'all fifteen');
  // Dropping the decoder's alphabet, its shift and `doScroll` leaves twelve.
  const twelve = PACKED_PARTS.filter((part) => !/ABCDEF|<<2|doScroll/.test(part));
  assert.equal(isBlockAdBlockSource(packedSample(twelve)), true, 'twelve of fifteen is four fifths');
  const eleven = twelve.filter((part) => !part.includes('clientWidth'));
  assert.equal(isBlockAdBlockSource(packedSample(eleven)), false, 'eleven is not');
});

test('ordinary code that shares some of those markers is left alone', () => {
  const base64Polyfill = 'var k = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/="; '
    + 'function dec(s) { return String.fromCharCode((k.indexOf(s.charAt(0)) << 2 | r >> 4)); } var n = s<<2|r>>4;';
  assert.equal(isBlockAdBlockSource(base64Polyfill), false);
  assert.equal(isBlockAdBlockSource('document.addEventListener("DOMContentLoaded", () => Math.random());'), false);
  assert.equal(isBlockAdBlockSource(''), false);
  for (const notText of [undefined, null, 7, {}, () => 'blockadblock']) {
    assert.equal(isBlockAdBlockSource(notText), false);
  }
});

/** A document with a hidden body and BlockAdBlock's message element in it. */
function withPage(run) {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const savedEval = Object.getOwnPropertyDescriptor(globalThis, 'eval');
  const savedTimer = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout');
  const removedStyles = [];
  const removedNodes = [];
  const message = { id: 'babasbmsgx', parentNode: { removeChild(node) { removedNodes.push(node.id); } } };
  const page = {
    removedStyles,
    removedNodes,
    hasMessage: true,
    timers: [],
  };
  globalThis.document = {
    body: { style: { removeProperty(name) { removedStyles.push(name); } } },
    getElementById(id) { return page.hasMessage && id === 'babasbmsgx' ? message : null; },
  };
  // A platform timer stand-in: method syntax, and it never really schedules.
  Object.defineProperty(globalThis, 'setTimeout', {
    ...savedTimer,
    value: ({ setTimeout(handler, delay) { page.timers.push({ handler, delay }); return 7000 + page.timers.length; } }).setTimeout,
  });
  try {
    return run(page);
  } finally {
    Object.defineProperty(globalThis, 'eval', savedEval);
    Object.defineProperty(globalThis, 'setTimeout', savedTimer);
    if (savedDocument === undefined) delete globalThis.document;
    else Object.defineProperty(globalThis, 'document', savedDocument);
    delete globalThis.__babRan;
  }
}

test('eval: BlockAdBlock\'s code is not evaluated, and what it had already done to the page is undone', () => {
  withPage((page) => {
    preventBab();
    globalThis.__babRan = 0;

    const result = window.eval(`globalThis.__babRan += 1; ${packedSample(PACKED_PARTS)}`);

    assert.equal(result, undefined);
    assert.equal(globalThis.__babRan, 0, 'not a line of it ran');
    assert.deepEqual(page.removedStyles, ['visibility'], 'the body it hid is shown again');
    assert.deepEqual(page.removedNodes, ['babasbmsgx'], 'and its message is taken out');
  });
});

test('eval: anything else is evaluated, and the page is not touched', () => {
  withPage((page) => {
    preventBab();
    assert.equal(window.eval('6 * 7'), 42);
    const notText = { toString() { return 'blockadblock'; } };
    assert.equal(window.eval(notText), notText, 'only a string can be its code');
    assert.deepEqual([page.removedStyles, page.removedNodes], [[], []]);
  });
});

test('eval: a page with no body and no message element is no reason to throw', () => {
  withPage((page) => {
    page.hasMessage = false;
    globalThis.document.body = null;
    preventBab();
    assert.equal(window.eval('var blockadblock;'), undefined);

    delete globalThis.document;
    assert.equal(window.eval('var blockadblock;'), undefined, 'nor is a missing document');
  });
});

test('setTimeout: the string that arms the check is swapped for nothing, and the id is still a number', () => {
  withPage((page) => {
    preventBab();

    const armed = window.setTimeout('x.check(x.bab_elementid)', 50);
    assert.equal(armed, 7001, 'the native still ran and gave its id');
    assert.equal(typeof page.timers[0].handler, 'function', 'but it was handed a function in place of the string');
    assert.equal(page.timers[0].handler(), undefined);
    assert.equal(page.timers[0].delay, 50);
  });
});

test('setTimeout: every other timer is the page\'s own', () => {
  withPage((page) => {
    preventBab();
    const callback = () => 'page';

    window.setTimeout(callback, 10);
    window.setTimeout('doSomething()', 20);
    window.setTimeout('x.bab_elementid', 30);          // the reference, not followed by anything
    window.setTimeout('x.bab_elementid); more()', 40);  // not at the end

    assert.deepEqual(page.timers.map((t) => t.handler),
      [callback, 'doSomething()', 'x.bab_elementid', 'x.bab_elementid); more()']);
  });
});

test('beside a timer rule on the same page, each keeps to its own', () => {
  withPage((page) => {
    noSetTimeout('adblock');
    preventBab();

    window.setTimeout('y.run(y.bab_elementid)', 1);
    window.setTimeout(function adblockProbe() {}, 1);
    const kept = function unrelated() {};
    window.setTimeout(kept, 1);

    assert.equal(typeof page.timers[0].handler, 'function');
    assert.notEqual(page.timers[1].handler.name, 'adblockProbe', 'the timer rule still suppresses what it names');
    assert.equal(page.timers[2].handler, kept);
  });
});

test('only a string can arm the check: anything else given to setTimeout is the page\'s own, and is not read', () => {
  withPage((page) => {
    preventBab();
    let asked = 0;
    const handler = { toString() { asked += 1; return 'x.check(x.bab_elementid)'; } };

    window.setTimeout(handler, 5);

    assert.equal(page.timers[0].handler, handler);
    assert.equal(asked, 0);
  });
});

test('each of the fifteen markers counts: with it the quorum is met, without it it is not', () => {
  // Written out again on purpose. A marker misspelt in the scriptlet is a
  // marker that no longer counts, and the recogniser is then one short.
  const MARKERS = [
    '<<2|r>>4', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'AdBlock', 'doScroll',
    'sessionStorage', 'clientWidth', 'DOMContentLoaded', 'String.fromCharCode', 'fromCharCode', 'localStorage',
    'charAt', 'getElementById', 'addEventListener', 'random', 'Math',
  ];
  const QUORUM = 12;
  const counted = (text) => MARKERS.filter((marker) => text.includes(marker)).length;

  for (const marker of MARKERS) {
    // This marker, and as many of the others as bring the count to the quorum exactly.
    const parts = [marker];
    for (const other of MARKERS) {
      // One that contains this marker would keep it present when it is taken out.
      if (other === marker || other.includes(marker) || counted(parts.join(' ; ')) === QUORUM) continue;
      if (counted([...parts, other].join(' ; ')) <= QUORUM) parts.push(other);
    }
    const text = parts.join(' ; ');
    assert.equal(counted(text), QUORUM, `the sample for ${marker} is at the quorum`);
    assert.equal(isBlockAdBlockSource(text), true, `${marker}: at the quorum`);

    const without = text.replace(marker, `${marker.slice(0, -1)}\u0000`);
    assert.ok(counted(without) < QUORUM);
    assert.equal(isBlockAdBlockSource(without), false, `${marker}: one short without it`);
  }
});

test('the markers are looked for without anything a page can replace', () => {
  withPage((page) => {
    preventBab();
    const slots = [
      [RegExp.prototype, 'exec'], [RegExp.prototype, 'test'],
      [String.prototype, 'includes'], [String.prototype, 'indexOf'],
    ];
    const natives = slots.map(([owner, prop]) => Object.getOwnPropertyDescriptor(owner, prop));
    const shown = [];
    let evaluated;
    try {
      for (const [owner, prop] of slots) {
        owner[prop] = function replaced() { shown[shown.length] = String(prop); return null; };
      }
      evaluated = [window.eval("storage.getItem('babn')"), window.eval('var blockadblock;')];
      window.setTimeout('x.check(x.bab_elementid)', 1);
    } finally {
      slots.forEach(([owner, prop], i) => Object.defineProperty(owner, prop, natives[i]));
    }
    assert.deepEqual(evaluated, [undefined, undefined]);
    assert.equal(typeof page.timers[0].handler, 'function');
    assert.deepEqual(shown, []);
  });
});

test('eval() and setTimeout() with no argument read no argument: a getter planted on Array.prototype is not run', () => {
  withPage((page) => {
    preventBab();
    let read = 0;
    Object.defineProperty(Array.prototype, '0', {
      configurable: true,
      get() { read += 1; return 'var blockadblock;'; },
      set(value) { Object.defineProperty(this, '0', { value, writable: true, enumerable: true, configurable: true }); },
    });
    let answers;
    try {
      answers = [window.eval(), window.setTimeout()];
    } finally {
      delete Array.prototype[0];
    }
    assert.equal(read, 0, 'the natives read nothing for a call with no argument');
    assert.deepEqual(answers, [undefined, 7001]);
    assert.equal(page.timers[0].handler, undefined);
  });
});

// Every scriptlet in the registry that puts an accessor on a property a rule
// can name and still lets the page call through it, on `setTimeout`, before
// this one and after it.
for (const [trap, args] of [
  ['abort-current-script', ['setTimeout', 'never-in-a-script']],
  ['abort-on-stack-trace', ['setTimeout', 'never-in-a-stack']],
  ['abort-on-property-write', ['setTimeout']],
]) {
  for (const first of [trap, 'nobab']) {
    test(`beside ${trap} on setTimeout, ${first} dispatched first: the arming string still never reaches the timer`, async () => {
      const { REGISTRY } = await import('./registry.js');
      withPage((page) => {
        globalThis.document.currentScript = null;
        if (first === trap) REGISTRY.get(trap)(...args);
        preventBab();
        if (first !== trap) REGISTRY.get(trap)(...args);

        window.setTimeout('x.check(x.bab_elementid)', 1);
        window.setTimeout('other()', 2);

        assert.equal(typeof page.timers[0].handler, 'function');
        assert.equal(page.timers[1].handler, 'other()');
      });
    });
  }
}
