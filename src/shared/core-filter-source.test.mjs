import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CORE_FILTER_SOURCE,
  CORE_FILTER_SOURCE_ID,
  COSMETIC_SELECTOR_DENYLIST,
  shouldSkipDomainCosmeticSelector,
  shouldSkipGenericCosmeticForHostname,
} from './core-filter-source.js';
import { scopeCoversHostname } from './hostname.js';

test('CORE_FILTER_SOURCE_ID is the sentinel string', () => {
  assert.equal(CORE_FILTER_SOURCE_ID, '__core');
});

test('shouldSkipDomainCosmeticSelector matches denylist entries case-insensitively on domain', () => {
  assert.equal(
    shouldSkipDomainCosmeticSelector('mail.google.com', '.nH.PS'),
    true
  );
  assert.equal(
    shouldSkipDomainCosmeticSelector('MAIL.GOOGLE.COM', '.nH.PS'),
    true
  );
});

test('shouldSkipDomainCosmeticSelector requires exact selector match', () => {
  // Whitespace gets trimmed.
  assert.equal(
    shouldSkipDomainCosmeticSelector('mail.google.com', '  .nH.PS  '),
    true
  );
  // But the selector text itself is matched literally — not a substring/CSS comparison.
  assert.equal(
    shouldSkipDomainCosmeticSelector('mail.google.com', '.nH'),
    false
  );
});

test('shouldSkipDomainCosmeticSelector returns false for unknown domains', () => {
  assert.equal(
    shouldSkipDomainCosmeticSelector('example.com', '.nH.PS'),
    false
  );
});

test('shouldSkipDomainCosmeticSelector tolerates non-string/empty input', () => {
  assert.equal(shouldSkipDomainCosmeticSelector(null, '.nH.PS'), false);
  assert.equal(shouldSkipDomainCosmeticSelector('mail.google.com', null), false);
  assert.equal(shouldSkipDomainCosmeticSelector('', ''), false);
});

test('shouldSkipGenericCosmeticForHostname matches exact and subdomain', () => {
  const excluded = ['mail.google.com'];
  assert.equal(shouldSkipGenericCosmeticForHostname('mail.google.com', excluded), true);
  assert.equal(shouldSkipGenericCosmeticForHostname('inbox.mail.google.com', excluded), true);
  assert.equal(shouldSkipGenericCosmeticForHostname('mail.example.com', excluded), false);
});

test('shouldSkipGenericCosmeticForHostname does not match prefix without dot boundary', () => {
  // "fakemail.google.com" must NOT be excluded by an entry for "mail.google.com"
  const excluded = ['mail.google.com'];
  assert.equal(shouldSkipGenericCosmeticForHostname('fakemail.google.com', excluded), false);
});

test('shouldSkipGenericCosmeticForHostname tolerates undefined excludedDomains', () => {
  assert.equal(shouldSkipGenericCosmeticForHostname('mail.google.com'), false);
  assert.equal(shouldSkipGenericCosmeticForHostname('mail.google.com', null), false);
});

test('shouldSkipGenericCosmeticForHostname is case-insensitive on hostname', () => {
  assert.equal(
    shouldSkipGenericCosmeticForHostname('MAIL.GOOGLE.COM', ['mail.google.com']),
    true
  );
});

// uBO's entity scope — `name.*`, one site under every public suffix — is how
// unbreak.txt names the streaming and link-shortener sites that hop between
// TLDs (`@@||userupload.*^$ghide`). The exclusion list was matched as literal
// hostnames only, so an entity entry could never match anything.

test('shouldSkipGenericCosmeticForHostname honours an entity entry under any public suffix', () => {
  const excluded = ['mail.google.com', 'userupload.*'];
  for (const host of ['userupload.io', 'www.userupload.co.uk', 'cdn.userupload.net']) {
    assert.equal(shouldSkipGenericCosmeticForHostname(host, excluded), true, host);
  }
  // The literal entry beside it still matches the way it always did.
  assert.equal(shouldSkipGenericCosmeticForHostname('inbox.mail.google.com', excluded), true);
});

test('shouldSkipGenericCosmeticForHostname does not widen an entity beyond the public suffix', () => {
  const excluded = ['userupload.*'];
  for (const host of [
    'userupload.evil.com',   // the name is not directly under a public suffix
    'notuserupload.io',      // no label boundary
    'useruploadx.io',
    'io',                    // a bare suffix
    'localhost',
    '192.168.1.1',
    '',
  ]) {
    assert.equal(shouldSkipGenericCosmeticForHostname(host, excluded), false, JSON.stringify(host));
  }
});

test('shouldSkipGenericCosmeticForHostname honours a subdomain-qualified entity', () => {
  const excluded = ['play.tv3.*'];
  assert.equal(shouldSkipGenericCosmeticForHostname('play.tv3.lt', excluded), true);
  assert.equal(shouldSkipGenericCosmeticForHostname('a.play.tv3.ee', excluded), true);
  assert.equal(shouldSkipGenericCosmeticForHostname('tv3.lt', excluded), false,
    'the parent site is not named by the entry');
});

test('shouldSkipGenericCosmeticForHostname agrees with scopeCoversHostname on every entry', () => {
  // One definition of "this scope covers that host" (src/shared/hostname.js);
  // this function must never drift from it, whatever shortcut it takes.
  const entries = ['mail.google.com', 'userupload.*', 'play.tv3.*', 'example.org', 'co.*'];
  const hosts = [
    'mail.google.com', 'x.mail.google.com', 'google.com', 'userupload.io', 'www.userupload.co.uk',
    'userupload.evil.com', 'play.tv3.lt', 'tv3.lt', 'example.org', 'a.example.org', 'example.org.evil.net',
    'co.com', 'x.co.uk', 'localhost', '',
  ];
  for (const host of hosts) {
    for (const entry of entries) {
      assert.equal(
        shouldSkipGenericCosmeticForHostname(host, [entry]),
        scopeCoversHostname(entry, host),
        `${JSON.stringify(host)} vs ${entry}`,
      );
    }
  }
});

test('shouldSkipGenericCosmeticForHostname ignores entries that are not usable scopes', () => {
  for (const junk of [null, undefined, 42, '', '*', '.*']) {
    assert.equal(shouldSkipGenericCosmeticForHostname('example.com', [junk]), false, String(junk));
  }
});

// The check runs for every frame of every navigation (GET_INIT_DATA and the
// early CSS injection both ask), against ~1,500 entries. As a linear scan that
// was ~25 µs a call — a string concatenation and an `endsWith` per entry; as a
// Set lookup over the hostname's own suffixes it is under 1 µs.

/** An array that counts how many of its elements are read. */
function countingList(entries) {
  const stats = { elementReads: 0 };
  const list = new Proxy([...entries], {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) stats.elementReads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  return { list, stats };
}

test('shouldSkipGenericCosmeticForHostname reads the list once, not once per call', () => {
  const entries = Array.from({ length: 500 }, (_, i) => `site${i}.example`);
  entries.push('userupload.*');
  const { list, stats } = countingList(entries);

  assert.equal(shouldSkipGenericCosmeticForHostname('www.site7.example', list), true);
  const afterFirst = stats.elementReads;
  assert.ok(afterFirst >= entries.length, 'the first call indexes the list');

  for (const host of ['www.site499.example', 'unlisted.example', 'userupload.io', 'a.b.c.d.e.example.co.uk']) {
    shouldSkipGenericCosmeticForHostname(host, list);
  }
  assert.equal(stats.elementReads, afterFirst, 'later calls must not walk the entries again');
});

test('shouldSkipGenericCosmeticForHostname follows the list it is handed, not one it remembers', () => {
  // The service worker replaces its list whenever rule data is rebuilt.
  const first = ['old.example'];
  assert.equal(shouldSkipGenericCosmeticForHostname('old.example', first), true);
  assert.equal(shouldSkipGenericCosmeticForHostname('new.example', first), false);

  const second = ['new.example'];
  assert.equal(shouldSkipGenericCosmeticForHostname('new.example', second), true, 'a replaced list is indexed afresh');
  assert.equal(shouldSkipGenericCosmeticForHostname('old.example', second), false);
  assert.equal(shouldSkipGenericCosmeticForHostname('old.example', first), true, 'and the earlier one still answers for itself');

  // Grown or shrunk in place: the index is rebuilt rather than trusted.
  first.push('added.example');
  assert.equal(shouldSkipGenericCosmeticForHostname('www.added.example', first), true);
  first.length = 0;
  assert.equal(shouldSkipGenericCosmeticForHostname('old.example', first), false);
});

test('shouldSkipGenericCosmeticForHostname matches a linear scan on a large mixed list', () => {
  // Deterministic pseudo-random lists and hosts; the reference is the plain
  // "does any entry cover this host" loop the index replaces.
  let seed = 0x2f6e2b1;
  const next = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed % n;
  };
  const names = ['alpha', 'beta', 'gamma', 'delta', 'stream', 'play', 'cdn', 'www', 'mail', 'news'];
  const suffixes = ['com', 'net', 'org', 'co.uk', 'com.au', 'io', 'de', 'tv'];
  const label = () => `${names[next(names.length)]}${next(40)}`;
  const entries = [];
  for (let i = 0; i < 1500; i++) {
    const kind = next(10);
    if (kind === 0) entries.push(`${label()}.*`);
    else if (kind === 1) entries.push(`${label()}.${label()}.*`);
    else if (kind === 2) entries.push(`${label()}.${label()}.${suffixes[next(suffixes.length)]}`);
    else entries.push(`${label()}.${suffixes[next(suffixes.length)]}`);
  }
  let covered = 0;
  for (let i = 0; i < 3000; i++) {
    const depth = next(3);
    const host = [...Array.from({ length: depth }, label), label(), suffixes[next(suffixes.length)]].join('.');
    const expected = entries.some((entry) => scopeCoversHostname(entry, host));
    if (expected) covered++;
    assert.equal(shouldSkipGenericCosmeticForHostname(host, entries), expected, host);
  }
  assert.ok(covered > 50, `the sample must exercise both answers (covered ${covered})`);
});

test('CORE_FILTER_SOURCE shape is well-formed', () => {
  assert.ok(CORE_FILTER_SOURCE.cosmetic);
  assert.ok(Array.isArray(CORE_FILTER_SOURCE.cosmetic.generic));
  assert.equal(typeof CORE_FILTER_SOURCE.cosmetic.domainSpecific, 'object');
  assert.ok(Array.isArray(CORE_FILTER_SOURCE.scriptlets));
  // No domain in domainSpecific should appear in the denylist for that domain.
  for (const [domain, selectors] of Object.entries(CORE_FILTER_SOURCE.cosmetic.domainSpecific)) {
    const denied = COSMETIC_SELECTOR_DENYLIST[domain];
    if (!denied) continue;
    for (const sel of selectors) {
      assert.ok(
        !denied.includes(sel),
        `core source ships denied selector ${sel} for ${domain}`
      );
    }
  }
});

test('CORE_FILTER_SOURCE has no procedural selectors leaked as raw CSS', () => {
  // Past regression: ":remove()" / ":has-text()" leaked into raw selector
  // arrays where they would never match. Catch any future leak by name.
  for (const [domain, selectors] of Object.entries(CORE_FILTER_SOURCE.cosmetic.domainSpecific)) {
    for (const sel of selectors) {
      for (const op of [':remove(', ':has-text(', ':matches-css(', ':upward(', ':xpath(']) {
        assert.ok(
          !sel.includes(op),
          `core source for ${domain} has procedural operator ${op} in raw selector: ${sel}`
        );
      }
    }
  }
});
