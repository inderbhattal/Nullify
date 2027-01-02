/**
 * main.mjs — run the probes, show the result, hand it to the server.
 *
 * A module script, so it is deferred: by the time it runs, the inline <head>
 * script has long since recorded what the page looked like at its first
 * instant. Everything here is the "now" side of that comparison.
 */
import { runAll, parseExtensionIds, REACH_WATCHER, POPUP_KEY, runPopupReuse } from './probes.mjs';

const FIXTURE_HOSTNAME = 'detectors.localhost';
const STATUS_ORDER = ['detected', 'pass', 'skipped', 'info'];

const early = window.__detectors || null;
const variant = document.documentElement.dataset.variant || 'plain';
const params = new URLSearchParams(location.search);

// The timer the fixture itself waits on: the reference the first script took,
// called with callbacks no rule on this page matches.
const schedule = (early && early.natives && early.natives.setTimeout) || window.setTimeout;
const sleep = (ms) => new Promise((resolve) => { schedule.call(window, resolve, ms); });

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A realm nothing has touched: a fresh about:blank iframe. */
function makeCleanRealm() {
  try {
    const frame = el('iframe', 'clean-realm');
    frame.title = 'Reference realm';
    document.body.appendChild(frame);
    const win = frame.contentWindow;
    // Reading a property proves the realm is same-origin and usable.
    return win && win.Function && win.Function.prototype ? win : null;
  } catch {
    return null;
  }
}

function render(report) {
  const { summary } = report;
  const headline = `${summary.detected} detected · ${summary.pass} pass · ${summary.skipped} skipped`;
  const summaryEl = $('summary');
  summaryEl.textContent = headline;
  summaryEl.className = `summary ${summary.detected > 0 ? 'summary-detected' : 'summary-pass'}`;
  document.title = `${headline} — Detector fixture`;

  const body = $('results').tBodies[0];
  body.textContent = '';
  const ordered = [...report.probes].sort(
    (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status),
  );
  for (const probe of ordered) {
    const row = el('tr');
    row.dataset.probe = probe.id;
    row.dataset.status = probe.status;
    const statusCell = el('td');
    statusCell.appendChild(el('span', `status status-${probe.status}`, probe.status));
    row.appendChild(statusCell);
    row.appendChild(el('th', 'probe-title', probe.title)).scope = 'row';
    const what = el('td');
    what.appendChild(el('p', 'probe-summary', probe.summary));
    const more = el('details');
    more.appendChild(el('summary', null, 'details'));
    more.appendChild(el('pre', null, JSON.stringify(probe.details, null, 2)));
    what.appendChild(more);
    row.appendChild(what);
    body.appendChild(row);
  }

  $('json').textContent = JSON.stringify(report, null, 2);
  $('copy-json').disabled = false;
}

async function showFilters() {
  try {
    const res = await fetch('user-filters.txt', { cache: 'no-store' });
    $('filters').value = (await res.text()).trim();
  } catch {
    $('filters').value = 'Could not load user-filters.txt — see tests/fixtures/detectors/user-filters.txt';
  }
}

function wireControls() {
  $('variant').textContent = variant === 'strict-csp' ? 'strict CSP' : 'no CSP';
  const other = $('other-variant');
  const query = location.search;
  if (variant === 'strict-csp') {
    other.href = `../${query}`;
    other.textContent = 'Switch to the page without a CSP';
  } else {
    other.href = `csp/${query}`;
    other.textContent = 'Switch to the strict-CSP page';
  }
  $('rerun').addEventListener('click', () => { location.reload(); });
  // `opener-reach`: a second window that reloads this page and watches the
  // new document arrive. It needs this click: a pop-up is not opened without.
  $('watch-reload').addEventListener('click', () => {
    const watcher = window.open(REACH_WATCHER, 'probe-watcher', 'popup,width=480,height=200');
    if (!watcher) $('watch-reload').textContent = 'The pop-up was blocked: allow it and click again';
  });
  // `window-reuse`, the pop-up variant: open an empty window, write to it,
  // disown it, load a document into it and hear what that document found. The
  // outcome is kept for the reload that shows it in the probe's line.
  $('prepare-popup').addEventListener('click', () => {
    void runPopupReuse({ win: window, sleep }).then((outcome) => {
      try {
        sessionStorage.setItem(POPUP_KEY, JSON.stringify(outcome));
      } catch { /* the line will say the variant was not asked for */ }
      location.reload();
    });
  });
  $('copy-json').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('json').textContent);
      $('copy-json').textContent = 'Copied';
    } catch {
      $('copy-json').textContent = 'Select the JSON below and copy it';
    }
  });
  if (location.hostname !== FIXTURE_HOSTNAME) {
    const warning = $('host-warning');
    warning.textContent = `The filter lines are scoped to ${FIXTURE_HOSTNAME}, and this page is on `
      + `${location.hostname}. Open http://${FIXTURE_HOSTNAME}:${location.port}${location.pathname} instead, `
      + 'or the rule-driven probes will all be skipped.';
    warning.hidden = false;
  }
}

async function main() {
  wireControls();
  void showFilters();

  // Let late arrivals arrive: scriptlets injected after a message round trip,
  // cosmetic CSS, and the first script's own three-second watch.
  const settle = Number(params.get('settle'));
  await sleep(Number.isFinite(settle) && settle >= 0 ? settle : 1500);

  const report = await runAll({
    win: window,
    doc: document,
    clean: makeCleanRealm(),
    early,
    variant,
    extIds: parseExtensionIds(location.search),
    sleep,
  });
  window.__detectorResults = report;
  render(report);

  try {
    await fetch('report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    });
  } catch {
    // The server is a convenience; the page already shows everything.
  }
}

main().catch((err) => {
  $('summary').textContent = `The fixture itself failed: ${err && err.message}`;
  $('summary').className = 'summary summary-detected';
});
