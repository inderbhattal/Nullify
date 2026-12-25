/**
 * The extension's own CSP must let the service worker reach its filter lists
 * (docs/REVIEW-2026-12.md N1).
 *
 * `content_security_policy.extension_pages` applies to the service worker as
 * well as to the HTML pages. Commit b3b1b8b added `default-src 'self'` with no
 * `connect-src`, so `connect-src` fell back to `'self'` and every `fetch()` of
 * a remote list was refused. In Chrome: `securitypolicyviolation`,
 * `violatedDirective: connect-src`, and CHECK_FILTER_UPDATES answering
 * "No filter lists could be downloaded" in 3 ms for all nine lists — from
 * v4.4.0 on, no install could refresh its cosmetic or scriptlet rules.
 *
 * Nothing here can evaluate a CSP the way Chrome does, so the test does the
 * part that went wrong: it takes the URLs the worker will actually fetch and
 * checks each against the policy the manifest actually ships.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { loadServiceWorker } from './sw-loader.mjs';

const manifest = JSON.parse(
  fs.readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'),
);

/** `{directive: [source, …]}` for one serialized policy. */
function parsePolicy(policy) {
  const directives = {};
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/).filter(Boolean);
    if (name) directives[name.toLowerCase()] = sources;
  }
  return directives;
}

/** Does one CSP source expression admit `url`? Covers the forms a manifest uses. */
function sourceAdmits(source, url) {
  if (source === '*') return url.protocol === 'https:' || url.protocol === 'http:';
  if (source.startsWith("'")) return false; // 'self', 'none', … never a remote host
  if (/^[a-z][a-z0-9+.-]*:$/i.test(source)) return url.protocol === source.toLowerCase();

  const match = /^(?:([a-z][a-z0-9+.-]*):\/\/)?([^/:]+)(?::(\d+|\*))?(\/.*)?$/i.exec(source);
  if (!match) return false;
  const [, scheme, host, port, path] = match;
  if (scheme && `${scheme.toLowerCase()}:` !== url.protocol) return false;
  if (port && port !== '*' && port !== (url.port || (url.protocol === 'https:' ? '443' : '80'))) return false;
  if (path && path !== '/' && !url.pathname.startsWith(path)) return false;
  if (host.startsWith('*.')) return url.hostname.endsWith(host.slice(1));
  return url.hostname === host.toLowerCase();
}

function connectSources(policy) {
  const directives = parsePolicy(policy);
  // The fallback is the whole bug: with no connect-src, default-src decides.
  return directives['connect-src'] ?? directives['default-src'] ?? ['*'];
}

const POLICY = manifest.content_security_policy.extension_pages;

test('N1: every list the runtime downloads is reachable under the extension CSP', async () => {
  const { hooks } = await loadServiceWorker({ awaitReady: true });
  const sources = connectSources(POLICY);

  assert.ok(hooks.REFRESHABLE_FILTER_LISTS.length > 0);
  for (const list of hooks.REFRESHABLE_FILTER_LISTS) {
    const url = new URL(list.url);
    assert.ok(
      sources.some((source) => sourceAdmits(source, url)),
      `${list.id}: ${url.origin} is refused by connect-src [${sources.join(' ')}] — ` +
        'the service worker cannot download this list',
    );
  }

  hooks.cancelPendingStatsPersistForTest();
});

test('N1: the policy is not opened wider than the lists need', async () => {
  // The fix is three origins, not `connect-src *`.
  const { hooks } = await loadServiceWorker({ awaitReady: true });
  const sources = connectSources(POLICY);
  const needed = new Set(hooks.REFRESHABLE_FILTER_LISTS.map((list) => new URL(list.url).origin));

  for (const source of sources) {
    if (source === "'self'") continue;
    assert.ok(needed.has(source), `connect-src admits ${source}, which no filter list is fetched from`);
  }
  assert.ok(sources.includes("'self'"), 'the worker still loads its own packaged files');

  hooks.cancelPendingStatsPersistForTest();
});

test('N1 (didn\'t re-break): the script policy is unchanged', () => {
  const directives = parsePolicy(POLICY);
  assert.deepEqual(directives['script-src'], ["'self'", "'wasm-unsafe-eval'"]);
  assert.deepEqual(directives['object-src'], ["'self'"]);
  assert.deepEqual(directives['default-src'], ["'self'"]);
});

test('the source matcher used above rejects what Chrome would reject', () => {
  // Guards the check itself against degrading into a tautology.
  const list = new URL('https://easylist.to/easylist/easylist.txt');
  assert.equal(sourceAdmits("'self'", list), false);
  assert.equal(sourceAdmits('https://easylist.to', list), true);
  assert.equal(sourceAdmits('https://example.com', list), false);
  assert.equal(sourceAdmits('http://easylist.to', list), false, 'scheme must match');
  assert.equal(sourceAdmits('https://*.easylist.to', list), false, 'a wildcard does not cover the bare host');
  assert.equal(sourceAdmits('https:', list), true);
  assert.deepEqual(connectSources("default-src 'self'; script-src 'self'"), ["'self'"],
    'with no connect-src the default-src fallback applies');
});
