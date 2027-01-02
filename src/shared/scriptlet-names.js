/**
 * scriptlet-names.js — every name the scriptlet registry dispatches (uBO
 * aliases included), and nothing else.
 *
 * The service worker cannot import src/scriptlets/registry.js: that module
 * pulls every scriptlet implementation into the worker bundle. It still has to
 * know which names exist. With `docStartScriptlets` on, a page's scriptlets
 * travel in the GET_INIT_DATA reply and no `executeScript` result comes back,
 * so the worker itself counts (and leaves out) a rule naming a scriptlet that
 * does not exist — the signal `executeScriptlets` used to return from the page
 * (§5.22).
 *
 * In registry order. src/shared/scriptlet-names.test.mjs pins this list
 * against the registry's keys, so adding a scriptlet to one and not the other
 * fails the suite.
 */
export const KNOWN_SCRIPTLET_NAMES = new Set([
  'abort-on-property-read', 'aopr', 'abort-on-property-write', 'aopw', 'set-constant', 'sc',
  'set', 'abort-current-inline-script', 'acis', 'abort-current-script', 'acs',
  'abort-on-stack-trace', 'aost', 'json-prune', 'json-prune-fetch-response',
  'json-prune-xhr-response', 'object-prune', 'prevent-fetch', 'no-fetch-if', 'prevent-xhr',
  'no-xhr-if', 'm3u-prune', 'remove-attr', 'ra', 'add-class', 'ac', 'remove-class', 'rc',
  'remove-node-text', 'rmnt', 'replace-node-text', 'rpnt', 'noeval', 'no-eval',
  'noeval-if', 'prevent-eval-if', 'prevent-bab', 'nobab', 'bab-defuser',
  'no-set-timeout-if', 'nostif', 'no-set-interval-if', 'nosiif', 'prevent-addEventListener',
  'aeld', 'addeventlistener-logger', 'adjust-set-timeout', 'ast', 'nano-setTimeout-booster',
  'nano-stb', 'adjust-set-interval', 'asi', 'nano-setInterval-booster', 'nano-sib',
  'set-cookie', 'set-cookie-reload', 'remove-cookie', 'cookie-remover',
  'set-local-storage-item', 'set-lsi', 'set-session-storage-item', 'set-ssi',
  'trusted-set-cookie', 'trusted-set-cookie-reload', 'trusted-set-local-storage-item',
  'trusted-set-session-storage-item', 'trusted-replace-node-text', 'trusted-rpnt',
  'no-window-open-if', 'nowoif', 'prevent-window-open', 'pwo', 'window.open-defuser',
  'disable-newtab-links', 'nowebrtc', 'trusted-set-constant', 'tsc', 'trusted-set',
  'trusted-click-element', 'tce', 'edit-inbound-object', 'trusted-edit-inbound-object',
  'trusted-prevent-dom-bypass', 'trusted-replace-argument',
  'trusted-suppress-native-method', 'spoof-css', 'trusted-replace-fetch-response', 'trfr',
  'trusted-rpfr', 'trusted-replace-xhr-response', 'trxr', 'hide-window-error', 'hwe',
  'fingerprint-noise', 'fpn', 'battery-spoof', 'bs', 'bot-stealth', 'stealth',
  'persona-spoof',
]);
