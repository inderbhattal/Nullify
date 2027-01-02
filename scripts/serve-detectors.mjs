#!/usr/bin/env node
/**
 * serve-detectors.mjs — serve the detector fixture on loopback.
 *
 *   node scripts/serve-detectors.mjs [--port 8787]
 *
 * The fixture (tests/fixtures/detectors/) is a page that runs the checks an
 * anti-adblock script runs — first-inline-script race, script `onerror` bait,
 * ad-API presence, native `toString`, timer id type, bait elements, new
 * globals, extension URLs — and reports which of them could tell a blocker is
 * there. It needs a real server rather than file:// because content blockers
 * only act on http(s) pages, and because one of the two variants is defined
 * by a response header:
 *
 *   /       no Content-Security-Policy
 *   /csp/   a strict one: nonce'd inline script, `'self'`, the ad hosts the
 *           probes load from, and no `data:` — the policy under which a
 *           `data:` stub and an extension-served stub stop being equivalent
 *
 * The page posts its result to /report; the last one per variant is printed
 * here and kept at /results.json, so a run can be read without the page.
 *
 * `stubs/<file>` hands out the clips and images from web_accessible_resources/
 * — the files a `$redirect=` rule answers a media or image request with — so
 * the page can play them as a site's player would. Scripts are not served
 * from there: a script stand-in has to come from the blocker under test.
 *
 * Loopback only, by construction: it binds 127.0.0.1 and ::1 and refuses any
 * request whose Host is not a loopback name, so nothing on the network — and
 * no page using DNS rebinding — can reach it. That does not keep out a page
 * in another tab, which can address loopback like any other host; so a report
 * is accepted only from the fixture's own origin, and what it says is reduced
 * to printable text before it reaches this terminal. No dependencies.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { REDIRECT_RESOURCE_DIR, redirectResourceFiles, resolveRedirectResource } from '../src/shared/redirect-resources.js';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(REPO_DIR, 'tests/fixtures/detectors');
const STAND_IN_DIR = path.join(REPO_DIR, REDIRECT_RESOURCE_DIR);

export const DEFAULT_PORT = 8787;
/** `*.localhost` resolves to loopback in Chrome with no hosts-file entry. */
export const FIXTURE_HOSTNAME = 'detectors.localhost';
export const MAX_REPORT_BYTES = 256 * 1024;
export const VARIANTS = Object.freeze(['plain', 'strict-csp']);

/** Hosts the ad-script probe loads from: allowed by the strict policy so the
 *  blocker, not the page's own CSP, decides what happens to those requests. */
export const AD_SCRIPT_ORIGINS = Object.freeze([
  'https://pagead2.googlesyndication.com',
  'https://securepubads.g.doubleclick.net',
  'https://imasdk.googleapis.com',
  'https://www.google-analytics.com',
]);

/** The stand-ins served at `stubs/<file>`: clips and images, file → content type. */
export const STAND_IN_MEDIA_TYPES = new Map(
  redirectResourceFiles()
    .map((file) => [file, resolveRedirectResource(file).mime])
    .filter(([, mime]) => /^(?:audio|video|image)\//.test(mime)),
);

const CONTENT_TYPES = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
});

/** Is this Host header a loopback name? Anything else is refused. */
export function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader === '') return false;
  let hostname;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  return hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === '127.0.0.1'
    || hostname === '[::1]';
}

/**
 * May this request write a report? Only the fixture's own page may.
 *
 * `isLoopbackHost` is not enough for a write: a page on any site can send
 * `fetch('http://127.0.0.1:8787/report', { method: 'POST', mode: 'no-cors' })`
 * and it arrives on loopback with a loopback Host. What that page cannot
 * choose is `Origin`, which a browser attaches to every cross-origin request
 * and to every POST, nor `Sec-Fetch-Site`. A request with neither is not from
 * a browser — curl, the test suite — and is somebody already on this machine.
 */
export function isOwnPagePost(headers) {
  const site = headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const { origin, host } = headers;
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || typeof host !== 'string') return false;
  return origin.toLowerCase() === `http://${host.toLowerCase()}`;
}

// Control characters (C0, DEL, C1 — ESC and the one-byte CSI among them),
// format characters (the bidi overrides) and the Unicode line separators.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * One posted value as it may be printed: a single line of plain characters,
 * bounded. A report is text some page chose; printed raw, an escape sequence
 * in it could repaint the terminal and a newline could forge a result line.
 */
export function printable(value, max = 200) {
  const text = String(value ?? '').replace(UNPRINTABLE, '?');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function contentSecurityPolicy(nonce) {
  return [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}' ${AD_SCRIPT_ORIGINS.join(' ')}`,
    "style-src 'self'",
    "img-src 'self'",
    // The stand-in clips the page plays come from this server (`stubs/`).
    "media-src 'self'",
    // example.com is the probes' "is there a network at all" control request.
    "connect-src 'self' https://example.com",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join('; ');
}

/**
 * Map a request path to `{ variant, rel }`, where `rel` is the path inside
 * the fixture — or null when the path is not one this server answers.
 */
export function resolveRequestPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  let variant = 'plain';
  let rel = decoded;
  if (rel === '/csp' || rel.startsWith('/csp/')) {
    variant = 'strict-csp';
    rel = rel.slice(4) || '';
  }
  const segments = rel.split('/').filter((segment) => segment !== '');
  // No dot-segments and no dotfiles: nothing outside the fixture, nothing hidden in it.
  if (segments.some((segment) => segment.startsWith('.'))) return null;
  return { variant, rel: segments.join('/'), needsSlash: decoded === '/csp' };
}

function summaryLine(report) {
  const s = report.summary || {};
  const count = (value) => printable(value ?? '?', 12);
  return `${count(s.detected)} detected, ${count(s.pass)} pass, ${count(s.skipped)} skipped`;
}

/** Print one report the way the page shows it: status, probe, one line each. */
export function formatReport(variant, report) {
  const lines = [`[detectors] ${printable(variant, 16)}: ${summaryLine(report)}`];
  for (const probe of Array.isArray(report.probes) ? report.probes : []) {
    const status = printable(probe?.status || '', 12).toUpperCase().padEnd(8);
    lines.push(`  ${status} ${printable(probe?.id || '', 40).padEnd(22)} ${printable(probe?.summary || '', 300)}`);
  }
  return lines.join('\n');
}

/**
 * The request handler and its state, without a socket — which is what lets
 * the test drive it on an ephemeral port.
 */
export function createDetectorHandler({ log = () => {} } = {}) {
  const lastReports = { plain: null, 'strict-csp': null };

  const send = (res, status, headers, body) => {
    res.writeHead(status, {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    });
    res.end(body);
  };
  const sendText = (res, status, text) => send(res, status, { 'Content-Type': 'text/plain; charset=utf-8' }, text);

  function servePage(res, variant) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const html = fs.readFileSync(path.join(FIXTURE_DIR, 'index.html'), 'utf8')
      .replaceAll('__VARIANT__', variant)
      .replaceAll('__NONCE__', nonce);
    const headers = { 'Content-Type': CONTENT_TYPES['.html'] };
    if (variant === 'strict-csp') headers['Content-Security-Policy'] = contentSecurityPolicy(nonce);
    send(res, 200, headers, html);
  }

  function serveFile(res, rel) {
    const file = path.resolve(FIXTURE_DIR, rel);
    const type = CONTENT_TYPES[path.extname(file)];
    // Belt and braces: `resolveRequestPath` already refused dot-segments.
    const inside = file.startsWith(FIXTURE_DIR + path.sep);
    if (!inside || !type || path.basename(file) === 'index.html') return sendText(res, 404, 'Not found');
    let body;
    try {
      if (!fs.statSync(file).isFile()) return sendText(res, 404, 'Not found');
      body = fs.readFileSync(file);
    } catch {
      return sendText(res, 404, 'Not found');
    }
    return send(res, 200, { 'Content-Type': type }, body);
  }

  /** One stand-in clip or image, by its exact name in the resource table. */
  function serveStandIn(res, name) {
    const type = STAND_IN_MEDIA_TYPES.get(name);
    if (!type) return sendText(res, 404, 'Not found');
    let body;
    try {
      body = fs.readFileSync(path.join(STAND_IN_DIR, name));
    } catch {
      return sendText(res, 404, 'Not found');
    }
    return send(res, 200, { 'Content-Type': type }, body);
  }

  function receiveReport(req, res, variant) {
    const chunks = [];
    let size = 0;
    let refused = false;
    req.on('data', (chunk) => {
      if (refused) return;
      size += chunk.length;
      if (size > MAX_REPORT_BYTES) {
        refused = true;
        sendText(res, 413, 'Report too large');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (refused) return;
      let report;
      try {
        report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return sendText(res, 400, 'Not JSON');
      }
      if (!report || typeof report !== 'object' || !Array.isArray(report.probes)) {
        return sendText(res, 400, 'Not a detector report');
      }
      lastReports[variant] = report;
      log(formatReport(variant, report));
      return send(res, 204, {}, '');
    });
    req.on('error', () => { /* the client went away; nothing to answer */ });
  }

  return function handle(req, res) {
    if (!isLoopbackHost(req.headers.host)) return sendText(res, 403, 'Loopback only');

    let url;
    try {
      url = new URL(req.url, 'http://loopback');
    } catch {
      return sendText(res, 400, 'Bad request');
    }
    const target = resolveRequestPath(url.pathname);
    if (!target) return sendText(res, 404, 'Not found');
    const { variant, rel } = target;

    if (req.method === 'POST') {
      if (rel !== 'report') return sendText(res, 404, 'Not found');
      // Before a byte of the body is read: see isOwnPagePost.
      if (!isOwnPagePost(req.headers)) return sendText(res, 403, 'Reports are accepted from the fixture page only');
      return receiveReport(req, res, variant);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, { Allow: 'GET, HEAD, POST', 'Content-Type': 'text/plain; charset=utf-8' }, 'Method not allowed');
    }

    // `/csp` without the slash would resolve the page's relative URLs against `/`.
    if (target.needsSlash) return send(res, 308, { Location: `/csp/${url.search}` }, '');
    if (rel === '') return servePage(res, variant);
    // What the page's marked fetch gets when no rule intercepts it.
    if (rel === '__probe-fetch-blocked') return sendText(res, 200, 'real');
    if (rel === 'results.json') {
      return send(res, 200, { 'Content-Type': 'application/json; charset=utf-8' }, JSON.stringify(lastReports, null, 2));
    }
    if (rel.startsWith('stubs/')) return serveStandIn(res, rel.slice('stubs/'.length));
    return serveFile(res, rel);
  };
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    });
  });
}

/**
 * Start listening on IPv4 loopback, and on IPv6 loopback when the machine has
 * one (Chrome may try either for a `.localhost` name). Port 0 picks a free one.
 */
export async function startDetectorServer({ port = DEFAULT_PORT, log = () => {} } = {}) {
  const handle = createDetectorHandler({ log });
  const servers = [http.createServer(handle)];
  const boundPort = await listen(servers[0], port, '127.0.0.1');
  const v6 = http.createServer(handle);
  try {
    await listen(v6, boundPort, '::1');
    servers.push(v6);
  } catch {
    // No IPv6 loopback, or the port is taken there: IPv4 alone is enough.
  }
  return {
    port: boundPort,
    origin: `http://${FIXTURE_HOSTNAME}:${boundPort}`,
    addresses: servers.map((server) => server.address().address),
    close: () => Promise.all(servers.map((server) => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }))),
  };
}

function parsePort(argv) {
  const at = argv.indexOf('--port');
  if (at === -1) return DEFAULT_PORT;
  const port = Number(argv[at + 1]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port needs a number between 0 and 65535, got ${JSON.stringify(argv[at + 1])}`);
  }
  return port;
}

async function main() {
  const running = await startDetectorServer({
    port: parsePort(process.argv.slice(2)),
    log: (text) => console.log(text),
  });
  console.log([
    'Detector fixture (loopback only)',
    `  no CSP       ${running.origin}/`,
    `  strict CSP   ${running.origin}/csp/`,
    `  results      ${running.origin}/results.json`,
    '',
    'Paste tests/fixtures/detectors/user-filters.txt into the blocker\'s own filters first.',
    'Each page load prints its result here. Ctrl+C to stop.',
  ].join('\n'));
  process.on('SIGINT', () => { void running.close().then(() => process.exit(0)); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
