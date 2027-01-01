// Page-side hot paths: what one call through a scriptlet's wrapper costs next
// to the unwrapped function, and what the YouTube shield adds to JSON.parse.
// Measured inside a node:vm global. The "natives" that would swamp a wrapper
// (timers, fetch, XHR) are replaced by empty stand-ins first, so the figure
// is the wrapper's own overhead; it is a Node figure, not a Chrome one.
// usage: node page-hot.mjs [--root repo] [--json]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { makePageContext } from './page-env.mjs';
import { repoRoot, metricStore, hasFlag, summarize, emitJson } from './lib.mjs';

const BOOT_KEY = `__n_${'0'.repeat(32)}`;
const PRELUDE = `
  window.setTimeout = function setTimeout(cb, ms) { return 1; };
  window.setInterval = function setInterval(cb, ms) { return 1; };
  window.fetch = function fetch(url, init) { return __pending; };
  var __pending = new Promise(function () {});
  XMLHttpRequest.prototype.open = function open(method, url) {};
  // a callback of ordinary size: the defusers match a needle against its text
  var __body = 'var total = 0; for (var i = 0; i < 10; i++) { total += i * 3; } ' + new Array(24).join('if (total > 1e9) { total = total % 97; } ') + ' return total;';
  var __same = new Function(__body);
  var __fresh = function () { return new Function(__body); };
  var __handler = function onScroll(e) { return e && e.type; };
  var __json1k = JSON.stringify({ items: new Array(20).fill(0).map(function (_, i) { return { id: i, title: 'item ' + i, tags: ['a', 'b'] }; }) });
  var __json50k = JSON.stringify({ contents: new Array(900).fill(0).map(function (_, i) { return { id: i, title: 'item number ' + i, meta: { a: 1, b: [1, 2, 3] } }; }) });
  var __player = JSON.stringify({ playerResponse: { videoDetails: { videoId: 'x' }, adPlacements: [{ a: 1 }], playerAds: [{ b: 2 }], streamingData: { formats: new Array(40).fill({ itag: 18, url: 'https://example.invalid/v' }) } } });
  function __bench(fn, n) {
    var samples = [];
    for (var r = 0; r < 9; r++) { var t0 = performance.now(); for (var i = 0; i < n; i++) fn(i); samples.push((performance.now() - t0) * 1000 / n); }
    return samples;
  }
`;
const CASES = {
  'setTimeout.same-callback': ['setTimeout(__same, 100)', 200000],
  'setTimeout.fresh-closure': ['setTimeout(__fresh(), 100)', 20000],
  'addEventListener': ['document.addEventListener("scroll", __handler)', 50000],
  'fetch': ['fetch("https://api.example.com/v1/data?x=" + i)', 100000],
  'xhr.open': ['new XMLHttpRequest().open("GET", "https://api.example.com/v1/data")', 100000],
  'JSON.parse.1k': ['JSON.parse(__json1k)', 20000],
  'JSON.parse.50k': ['JSON.parse(__json50k)', 400],
  'JSON.parse.player': ['JSON.parse(__player)', 5000],
};

function runCases(context, ids) {
  const out = {};
  for (const id of ids) {
    const [expr, n] = CASES[id];
    out[id] = summarize(vm.runInContext(`__bench(function (i) { ${expr}; }, ${n})`, context));
  }
  return out;
}

export async function measurePageHot(root, store) {
  const world = readFileSync(path.join(root, 'dist/scriptlets-world.js'), 'utf8');
  const shield = readFileSync(path.join(root, 'dist/youtube-shield.js'), 'utf8');
  const fresh = ({ hostname = 'example.com', scriptlets = [], loadShield = false } = {}) => {
    const env = makePageContext({ chrome: false, bootKey: BOOT_KEY, hostname });
    vm.runInContext(PRELUDE, env.context);
    if (loadShield) vm.runInContext(shield, env.context);
    if (scriptlets.length > 0) {
      vm.runInContext(world, env.context);
      for (const [name, ...args] of scriptlets) vm.runInContext(`window[${JSON.stringify(BOOT_KEY)}].run(${JSON.stringify(name)}, ${JSON.stringify(args)})`, env.context);
    }
    return env.context;
  };
  const all = Object.keys(CASES);
  const base = runCases(fresh(), all);
  const record = (label, ids, results, method) => {
    for (const id of ids) {
      store.timed(`page.${label}.${id}`, results[id], `${method}; unwrapped: ${base[id].median.toFixed(3)} µs per call`);
    }
  };
  for (const id of all) store.timed(`page.unwrapped.${id}`, base[id], 'the stand-in or native with nothing installed, per call');

  record('nostif-x1', ['setTimeout.same-callback', 'setTimeout.fresh-closure'], runCases(fresh({ scriptlets: [['nostif', 'adblock']] }), ['setTimeout.same-callback', 'setTimeout.fresh-closure']), 'one no-set-timeout-if rule installed');
  record('nostif-x5', ['setTimeout.same-callback', 'setTimeout.fresh-closure'], runCases(fresh({ scriptlets: [1, 2, 3, 4, 5].map((i) => ['nostif', `needle${i}`]) }), ['setTimeout.same-callback', 'setTimeout.fresh-closure']), 'five no-set-timeout-if rules installed, as a site with several timer rules has');
  record('aeld-x1', ['addEventListener'], runCases(fresh({ scriptlets: [['aeld', 'click', 'adblock']] }), ['addEventListener']), 'one addEventListener defuser installed');
  record('no-fetch-if-x1', ['fetch'], runCases(fresh({ scriptlets: [['no-fetch-if', 'doubleclick']] }), ['fetch']), 'one no-fetch-if rule installed');
  record('no-xhr-if-x1', ['xhr.open'], runCases(fresh({ scriptlets: [['no-xhr-if', 'doubleclick']] }), ['xhr.open']), 'one no-xhr-if rule installed');
  const jp = ['JSON.parse.1k', 'JSON.parse.50k', 'JSON.parse.player'];
  record('json-prune-x1', jp, runCases(fresh({ scriptlets: [['json-prune', 'adPlacements playerAds']] }), jp), 'one json-prune rule installed');
  record('youtube-shield', jp, runCases(fresh({ hostname: 'www.youtube.com', loadShield: true }), jp), 'the YouTube shield loaded');
  record('youtube-shield', ['fetch', 'xhr.open'], runCases(fresh({ hostname: 'www.youtube.com', loadShield: true }), ['fetch', 'xhr.open']), 'the YouTube shield loaded');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = metricStore();
  await measurePageHot(repoRoot(), store);
  if (hasFlag('--json')) emitJson(store.metrics);
  else for (const [id, m] of Object.entries(store.metrics)) console.log(id.padEnd(52), String(m.value).padStart(9), `µs  ±${Math.round(m.spread * 100)}%  ${m.method.slice(m.method.indexOf(';') + 1).trim()}`);
}
