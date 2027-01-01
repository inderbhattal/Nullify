/**
 * redirect-resources.js — the one table of redirect resources.
 *
 * A `$redirect=<token>` filter asks for a request to be answered with a local
 * stand-in instead of an error: a script that defines the API the page is
 * about to call, a playable clip, a pixel. The lists name those stand-ins by
 * uBlock Origin's resource names and aliases, so the names here are uBO's —
 * that is what makes a list rule resolve. The files themselves live in
 * `web_accessible_resources/` and are our own (see the README there).
 *
 * Consumed by the rule compiler (`scripts/build-rules.mjs`) and by the tests
 * that keep the table, the folder and the manifest in step. Plain data and
 * pure functions, no imports, no DOM: it loads in Node and would load in a
 * worker. Nothing at runtime reads it — the compiler bakes the answer into
 * the static rulesets.
 *
 * One row per FILE. `aliases` are the other tokens lists use for it.
 *
 *   mime    what the body is, for the `data:` form (see `types` below)
 *   types   the DNR request types the body is a natural answer to. This is a
 *           description, not a gate: a filter that names its own types is
 *           compiled for exactly those, as uBO does (`$xhr,redirect=noopjs`
 *           is how a list answers a `fetch()` of an ad script). It never
 *           contains `main_frame` — a navigation is never sent to a stub.
 *   byType  only on `empty`: the typed file to use per request type, so an
 *           "empty" script is still served as JavaScript and an "empty"
 *           frame as a document. Everything else gets the zero-byte file.
 */

export const REDIRECT_RESOURCE_DIR = 'web_accessible_resources';

/**
 * uBO's "no redirect" token. `$redirect=none` blocks the request and says no
 * stand-in may answer it; it resolves to no file at all.
 */
export const REDIRECT_NONE = 'none';

const SCRIPT = ['script'];
const IMAGE = ['image'];
const MEDIA = ['media'];
const DATA = ['xmlhttprequest', 'other'];

// Plain literals, frozen once below. Key order is not significant.
const TABLE = {
  // --- pixels ----------------------------------------------------------------
  '1x1.gif': { aliases: ['1x1-transparent.gif'], mime: 'image/gif', types: IMAGE },
  '2x2.png': { aliases: ['2x2-transparent.png'], mime: 'image/png', types: IMAGE },
  '32x32.png': { aliases: ['32x32-transparent.png'], mime: 'image/png', types: IMAGE },

  // --- empty bodies of a given type --------------------------------------------
  'noop.js': { aliases: ['noopjs', 'abp-resource:blank-js'], mime: 'text/javascript', types: SCRIPT },
  'noop.css': { aliases: [], mime: 'text/css', types: ['stylesheet'] },
  'noop.html': { aliases: ['noopframe'], mime: 'text/html', types: ['sub_frame'] },
  'noop.txt': { aliases: ['nooptext'], mime: 'text/plain', types: DATA },
  'noop.json': { aliases: ['noopjson'], mime: 'application/json', types: DATA },
  empty: {
    aliases: [],
    mime: 'text/plain',
    types: [
      'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
      'xmlhttprequest', 'ping', 'media', 'websocket', 'other',
    ],
    byType: { script: 'noop.js', stylesheet: 'noop.css', sub_frame: 'noop.html' },
  },

  // --- ad-response documents ---------------------------------------------------
  'noop-vast2.xml': { aliases: ['noopvast-2.0'], mime: 'text/xml', types: DATA },
  'noop-vast3.xml': { aliases: ['noopvast-3.0'], mime: 'text/xml', types: DATA },
  'noop-vmap1.xml': { aliases: ['noop-vmap1.0.xml', 'noopvmap-1.0'], mime: 'text/xml', types: DATA },

  // --- playable clips ------------------------------------------------------------
  'noop-0.1s.mp3': { aliases: ['noopmp3-0.1s', 'abp-resource:blank-mp3'], mime: 'audio/mpeg', types: MEDIA },
  'noop-1s.mp4': { aliases: ['noopmp4-1s', 'abp-resource:blank-mp4'], mime: 'video/mp4', types: MEDIA },

  // --- API stand-ins ---------------------------------------------------------------
  'google-ima.js': { aliases: ['google-ima3'], mime: 'text/javascript', types: SCRIPT },
  'googlesyndication_adsbygoogle.js': {
    aliases: ['googlesyndication.com/adsbygoogle.js', 'googlesyndication-adsbygoogle'],
    mime: 'text/javascript',
    types: SCRIPT,
  },
  'googletagservices_gpt.js': {
    aliases: ['googletagservices.com/gpt.js', 'googletagservices-gpt'],
    mime: 'text/javascript',
    types: SCRIPT,
  },
  // analytics.js and gtm.js share one stand-in, as they do upstream: a page
  // that loads either may call `ga()` and push to `dataLayer`.
  'google-analytics_analytics.js': {
    aliases: ['google-analytics.com/analytics.js', 'googletagmanager_gtm.js', 'googletagmanager.com/gtm.js'],
    mime: 'text/javascript',
    types: SCRIPT,
  },
  'amazon_apstag.js': { aliases: [], mime: 'text/javascript', types: SCRIPT },
  'amazon_ads.js': { aliases: ['amazon-adsystem.com/aax2/amzn_ads.js'], mime: 'text/javascript', types: SCRIPT },
  'doubleclick_instream_ad_status.js': {
    aliases: ['doubleclick.net/instream/ad_status.js'],
    mime: 'text/javascript',
    types: SCRIPT,
  },
  'chartbeat.js': { aliases: ['static.chartbeat.com/chartbeat.js'], mime: 'text/javascript', types: SCRIPT },
  'nitropay_ads.js': { aliases: [], mime: 'text/javascript', types: SCRIPT },
  'sensors-analytics.js': { aliases: [], mime: 'text/javascript', types: SCRIPT },
  'hd-main.js': { aliases: [], mime: 'text/javascript', types: SCRIPT },
  'fingerprint2.js': { aliases: [], mime: 'text/javascript', types: SCRIPT },

  // --- bait scripts and detector defusers ----------------------------------------
  'prebid-ads.js': { aliases: [], mime: 'text/javascript', types: SCRIPT },
  'adthrive_abd.js': { aliases: [], mime: 'text/javascript', types: SCRIPT },
  'nofab.js': { aliases: ['fuckadblock.js-3.2.0'], mime: 'text/javascript', types: SCRIPT },
  'nobab2.js': { aliases: [], mime: 'text/javascript', types: SCRIPT },
  'popads.js': { aliases: ['popads.net.js', 'prevent-popads-net.js'], mime: 'text/javascript', types: SCRIPT },
};

for (const row of Object.values(TABLE)) {
  Object.freeze(row.aliases);
  Object.freeze(row.types);
  if (row.byType) Object.freeze(row.byType);
  Object.freeze(row);
}

/** Canonical file name → `{ aliases, mime, types, byType? }`. */
export const REDIRECT_RESOURCES = Object.freeze(TABLE);

const BY_TOKEN = new Map();
for (const [name, row] of Object.entries(TABLE)) {
  BY_TOKEN.set(name, name);
  for (const alias of row.aliases) BY_TOKEN.set(alias, name);
}

/** Every file the table names, sorted: what the folder and the manifest must hold. */
export function redirectResourceFiles() {
  return Object.keys(TABLE).sort();
}

/** The extension path a DNR `redirect.extensionPath` wants for a file. */
export function redirectResourcePath(file) {
  return `/${REDIRECT_RESOURCE_DIR}/${file}`;
}

/**
 * Split a `$redirect=` value into its token and uBO's optional `:N` rank.
 *
 * The rank only orders redirects that compete for one request; it is parsed
 * here so that `noopjs:10` resolves to `noopjs` rather than to nothing.
 * A leading `%` (uBO: "serve as a data: URI") is accepted and dropped — the
 * compiler decides the form per request type.
 *
 * @returns {{ token: string, priority: number }}
 */
export function parseRedirectValue(value) {
  let token = String(value ?? '').trim();
  if (token.startsWith('%')) token = token.slice(1);
  let priority = 0;
  const match = /:(-?\d+)$/.exec(token);
  if (match) {
    priority = Number.parseInt(match[1], 10);
    token = token.slice(0, match.index);
  }
  return { token, priority };
}

/**
 * Resolve a token (a file name or an alias) to its row.
 *
 * @returns {{ name: string, mime: string, types: readonly string[], byType?: object } | null}
 *   `null` for a token the table does not know — including `none`, which the
 *   caller has to treat on its own.
 */
export function resolveRedirectResource(token) {
  const name = BY_TOKEN.get(token);
  if (name === undefined) return null;
  return { name, ...TABLE[name] };
}

/**
 * The file that answers one request type for a resolved resource. Only
 * `empty` differs by type; see `byType` in the header.
 */
export function redirectFileForType(resource, requestType) {
  return resource.byType?.[requestType] ?? resource.name;
}
