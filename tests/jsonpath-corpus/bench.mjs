// What src/shared/jsonpath.js costs: compile and use, on the expressions the
// filter lists ship and on the largest work the default limits allow.
//
//   node tests/jsonpath-corpus/bench.mjs              the module in src/shared/
//   JSONPATH_IMPL=/path/to/jsonpath.js node …         another file
//   node … --out results.json                         also write the figures
//
// bench-baseline.json, beside this file, holds the same rows measured on the
// implementation this one replaces (same machine, Node 24, other work running
// beside it: read the ratio, not the third digit). Each row prints its median
// of 15 rounds (7 for the slow ones), the fastest and slowest round, and the
// baseline's median. Timings are Node timings of pure computation. They say
// nothing about a browser beyond proportion.
//
// Three rows are marked "must fall": in them a filter tests one object and the
// test fails. That test is to be made once (SPEC.md, "Limits"), and these rows
// then cost about what the row named beside each costs.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildDoc } from './corpus-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const asUrl = (p) => (p.startsWith('file:') ? p : pathToFileURL(path.resolve(p)).href);
const IMPL = process.env.JSONPATH_IMPL ? asUrl(process.env.JSONPATH_IMPL) : new URL('../../src/shared/jsonpath.js', import.meta.url).href;
const { compile } = await import(IMPL);

const readJson = (name) => JSON.parse(fs.readFileSync(path.join(HERE, name), 'utf8'));
const cases = readJson('cases/paths.json');
const docs = readJson('cases/docs.json');
const baselineFile = path.join(HERE, 'bench-baseline.json');
const baseline = fs.existsSync(baselineFile) ? new Map(readJson('bench-baseline.json').rows.map((r) => [r.label, r])) : new Map();
const outIndex = process.argv.indexOf('--out');
const outFile = outIndex === -1 ? null : process.argv[outIndex + 1];

const shipped = cases.filter((g) => g.section === 'shipped' && g.compiled.ok).map((g) => g.expr);
const rows = [];
const micros = (ms) => ms * 1000;
const show = (us) => (us < 10 ? us.toFixed(2) : us < 100 ? us.toFixed(1) : us.toFixed(0));

function time(label, fn, { rounds = 15, inner = 1, mustFall = null } = {}) {
  const samples = [];
  for (let r = 0; r < rounds + 3; r++) {
    const t0 = performance.now();
    for (let i = 0; i < inner; i++) fn();
    const dt = (performance.now() - t0) / inner;
    if (r >= 3) samples.push(micros(dt));
  }
  samples.sort((a, b) => a - b);
  const row = { label, median: samples[samples.length >> 1], min: samples[0], max: samples[samples.length - 1] };
  if (mustFall !== null) row.mustFall = mustFall;
  rows.push(row);
  const was = baseline.get(label);
  const against = was ? `   baseline ${show(was.median).padStart(8)}   x${(row.median / was.median).toFixed(2)}` : '';
  const flag = mustFall !== null ? `   must fall to about "${mustFall}"` : '';
  console.log(`${label.padEnd(72)} ${show(row.median).padStart(8)} µs  (${show(row.min)} to ${show(row.max)})${against}${flag}`);
  return row;
}

console.log(`implementation: ${process.env.JSONPATH_IMPL ? IMPL : 'src/shared/jsonpath.js'}\nnode ${process.version}\n`);

// ---- compiling
time(`compile all ${shipped.length} accepted shipped expressions`, () => { for (const e of shipped) compile(e); }, { inner: 20 });
const longest = shipped.reduce((a, b) => (a.length > b.length ? a : b));
time(`compile the longest shipped expression (${longest.length} characters)`, () => compile(longest), { inner: 500 });
time('compile ".a.b.c=1"', () => compile('.a.b.c=1'), { inner: 2000 });
time('compile a 128-step expression', () => compile(`$${'.a'.repeat(127)}`), { inner: 200 });
time('compile a refused 4096-character expression', () => compile(`.${'a['.repeat(2047)}`), { inner: 200 });

// ---- a player request body, the document the YouTube rules are written for
const player = () => buildDoc(docs['yt-player']);
const playerChannel = () => buildDoc(docs['yt-player-channel']);
const eight = compile(longest);
const channel = compile('[?..userAgent*="channel"]..client[?.clientName=="WEB"]+={"clientScreen":"CHANNEL"}');
const repl = compile('[?..userAgent=/adunit|channel|lactmilli|instream|eafg/]..referer=repl({"regex":"(?:#reloadxhr)?$","replacement":"#reloadxhr"})');
const absent = compile('.isAdFree=true');
const body = player();
const bodyWithMarker = playerChannel();
console.log(`\nplayer body: ${JSON.stringify(body).length} bytes`);
time('matches: eight-predicate rule, body it applies to', () => eight.matches(body), { inner: 2000 });
time('matches: channel rule, body with the marker', () => channel.matches(bodyWithMarker), { inner: 2000 });
time('matches: channel rule, body without the marker (the usual case)', () => channel.matches(body), { inner: 2000, mustFall: 'matches: channel rule, body with the marker' });
time('apply:   channel rule, body with the marker, fresh body each time', () => channel.apply(playerChannel()), { inner: 500 });
time('         ... of which building the body', () => playerChannel(), { inner: 500 });
time('apply:   repl rule, body with the marker, fresh body each time', () => repl.apply(playerChannel()), { inner: 500 });
time('matches: ".isAdFree=true" on a body without it', () => absent.matches(body), { inner: 2000 });

// ---- a large response: 300 feed items
function feed(n) {
  const contents = [];
  for (let i = 0; i < n; i++) {
    const video = { videoRenderer: { videoId: `v${i}`, title: { runs: [{ text: `Title ${i}` }] }, thumbnail: { thumbnails: [{ url: `https://i.example/${i}.jpg`, width: 320, height: 180 }, { url: `https://i.example/${i}b.jpg`, width: 640, height: 360 }] }, lengthText: { simpleText: '10:00' }, viewCountText: { simpleText: `${i * 1000} views` }, navigationEndpoint: { watchEndpoint: { videoId: `v${i}` }, commandMetadata: { webCommandMetadata: { url: `/watch?v=v${i}`, rootVe: 3832 } } }, badges: [{ metadataBadgeRenderer: { label: 'New' } }], trackingParams: 'CAAQ' } };
    const ad = { adSlotRenderer: { adSlotMetadata: { slotId: `${i}` }, fulfillmentContent: { fulfilledLayout: { inFeedAdLayoutRenderer: { renderingContent: { promotedVideoRenderer: { videoId: `ad${i}` } } } } } } };
    contents.push({ richItemRenderer: { content: i % 10 === 3 ? ad : video, trackingParams: 'CBAQ' } });
  }
  return { responseContext: { serviceTrackingParams: [{ service: 'GFEEDBACK', params: [{ key: 'logged_in', value: '0' }] }] }, contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { richGridRenderer: { contents } } } }] } }, trackingParams: 'CAAQhGci' };
}
const big = feed(300);
let locations = 0;
(function count(v) { if (v !== null && typeof v === 'object') for (const k of Object.keys(v)) { locations += 1; count(v[k]); } }(big));
console.log(`\nfeed response: ${JSON.stringify(big).length} bytes, ${locations} locations`);
const nothing = compile('..zz');
const adTile = compile('$..richItemRenderer[?@..adSlotRenderer]');
const cutTile = compile('..richGridRenderer.contents[-][?@..adSlotRenderer]');
const deepFlag = compile('..adSlotMetadata.slotId="0"');
time('matches: "..zz", one search that finds nothing', () => nothing.matches(big), { inner: 20 });
time('matches: $..richItemRenderer[?@..adSlotRenderer] (30 of 300 tiles)', () => adTile.matches(big), { inner: 20 });
time('apply:   the same, on a fresh copy', () => adTile.apply(feed(300)), { inner: 10 });
time('         ... of which building the copy', () => feed(300), { inner: 10 });
time('apply:   ..contents[-][?@..adSlotRenderer], fresh copy', () => cutTile.apply(feed(300)), { inner: 10 });
time('apply:   ..adSlotMetadata.slotId="0", fresh copy', () => deepFlag.apply(feed(300)), { inner: 10 });
time('matches: the channel rule on the feed (no userAgent anywhere)', () => channel.matches(big), { inner: 20, mustFall: 'matches: "..zz", one search that finds nothing' });

// ---- what the default limits allow
const wide = { items: Array.from({ length: 249990 }, (_, i) => i) };
const wideOver = { items: Array.from({ length: 250001 }, (_, i) => i) };
const writeNothing = compile('..zz=1');
time('matches: "..zz", 249,991 locations (just inside maxNodes)', () => nothing.matches(wide), { rounds: 7 });
time('apply:   "..zz=1", 250,002 locations (over maxNodes: refused)', () => writeNothing.apply(wideOver), { rounds: 7 });
const tenThousand = () => ({ items: Array.from({ length: 10000 }, (_, i) => ({ v: i })) });
const removeAll = compile('.items[*]');
const writeAll = compile('.items[*].v=0');
time('apply:   ".items[*]", removing 10,000 elements (at maxResults)', () => removeAll.apply(tenThousand()), { rounds: 7 });
time('apply:   ".items[*].v=0", 10,000 writes', () => writeAll.apply(tenThousand()), { rounds: 7 });
time('         ... of which building the 10,000', () => tenThousand(), { rounds: 7 });
let chain = { leaf: 1 };
for (let i = 0; i < 256; i++) chain = { next: chain };
const leaf = compile('..leaf');
time('matches: "..leaf", 256 levels down (at maxDepth)', () => leaf.matches(chain), { inner: 50 });

// ---- a test of one object that fails, on an object with many members
const members = (n) => { const o = {}; for (let i = 0; i < n; i++) o[`k${i}`] = { a: { b: { c: i } } }; return o; };
const many = members(200);
const passes = compile('[?..c]');
const fails = compile('[?..zz]');
time('matches: "[?..c]", object with 200 members, 800 locations (passes)', () => passes.matches(many), { inner: 50 });
time('matches: "[?..zz]", the same object (fails)', () => fails.matches(many), { inner: 5, mustFall: 'matches: "[?..c]", object with 200 members, 800 locations (passes)' });
const more = members(400);
const result = fails.apply(more);
console.log(`\napply: "[?..zz]" on 400 members, 1,600 locations -> ${JSON.stringify({ ok: result.ok, changed: result.changed, error: result.error })}   (one search of 1,600 locations is far inside maxNodes: ok, unchanged, no error)`);

if (outFile) {
  fs.writeFileSync(outFile, `${JSON.stringify({ node: process.version, rows }, null, 2)}\n`);
  console.log(`\nwritten: ${outFile}`);
}
