import { entityKeys } from './hostname.js';

export const CORE_FILTER_SOURCE_ID = '__core';

export const COSMETIC_SELECTOR_DENYLIST = {
  'mail.google.com': [
    // EasyList periodically ships Gmail layout selectors that now match the
    // active reading pane/message body. Drop them at ingestion instead of
    // relying on exception CSS to undo a bad hide rule after it is emitted.
    '.nH.PS',
    '.aeF > .nH > .nH[role="main"] > .aKB',
  ],
};

const COSMETIC_SELECTOR_DENYSETS = new Map(
  Object.entries(COSMETIC_SELECTOR_DENYLIST).map(([domain, selectors]) => [
    domain,
    new Set(selectors),
  ])
);

export function shouldSkipDomainCosmeticSelector(domain, selector) {
  const normalizedDomain = String(domain || '').trim().toLowerCase();
  const normalizedSelector = String(selector || '').trim();
  return COSMETIC_SELECTOR_DENYSETS.get(normalizedDomain)?.has(normalizedSelector) === true;
}

// One index per exclusion list, built on first use. Keyed by the list object
// itself, so a caller that replaces its list (the service worker does, on
// every rule-data rebuild) gets a fresh index and the old one is collected
// with the old list. `length` is kept to notice a list grown or emptied in
// place; an entry overwritten in place is not noticed — replace the list.
const excludedScopeIndexes = new WeakMap();

function excludedScopeIndex(excludedDomains) {
  let index = excludedScopeIndexes.get(excludedDomains);
  if (index === undefined || index.length !== excludedDomains.length) {
    const scopes = new Set();
    for (const domain of excludedDomains) {
      if (typeof domain === 'string' && domain) scopes.add(domain);
    }
    index = { scopes, length: excludedDomains.length };
    excludedScopeIndexes.set(excludedDomains, index);
  }
  return index.scopes;
}

/**
 * Is generic cosmetic filtering switched off on `hostname`?
 *
 * `excludedDomains` is what the lists' `@@…$generichide` / `$elemhide`
 * exceptions name: literal hostnames (the host itself and its subdomains) and
 * uBO entities (`name.*` — the name under any public suffix). Coverage is
 * `scopeCoversHostname`'s definition, the same one the scriptlet and cosmetic
 * lookups use; the list was matched as literal hostnames only, so an entity
 * entry could never match and the sites named that way kept their generic
 * hides — bait elements included.
 *
 * This runs for every frame of every navigation, against ~1,500 entries.
 * Asking each entry "do you cover this host" cost ~25 µs a call; asking the
 * host "which scopes could cover you" — itself, each parent domain, and its
 * entity keys, a handful of Set lookups — costs under 1 µs and gives the same
 * answer (pinned against `scopeCoversHostname` in the tests).
 */
export function shouldSkipGenericCosmeticForHostname(hostname, excludedDomains = []) {
  if (!Array.isArray(excludedDomains) || excludedDomains.length === 0) return false;
  const normalizedHostname = String(hostname || '').trim().toLowerCase();
  const scopes = excludedScopeIndex(excludedDomains);

  // Literal entries: the host itself, then each parent domain.
  let candidate = normalizedHostname;
  for (;;) {
    if (scopes.has(candidate)) return true;
    const dot = candidate.indexOf('.');
    if (dot === -1) break;
    candidate = candidate.slice(dot + 1);
  }
  // Entity entries. Derived last: most pages are decided above or not at all.
  for (const key of entityKeys(normalizedHostname)) {
    if (scopes.has(key)) return true;
  }
  return false;
}

export const CORE_FILTER_SOURCE = {
  cosmetic: {
    generic: [
      '.ad', '.ads', '.ad-block', '.ad-container', '.ad-banner', '.ad-unit',
      '.ad-wrapper', '.adsbygoogle', '.advertisement', '.advertisements',
      '.advertising', '.banner-ads', '.display-ads', '#ad', '#ads',
      '#ad-container', '#ad-banner', '#advertisement', '#sidebar-ad',
      '.sponsored', '.sponsor', '[id^="ad_"]', '[class^="ad_"]',
      '[id*="advertisement"]', '[class*="advertisement"]',
      '#google_ads_iframe_*', '.google-ad', '#carbonads', '.carbon-ads',
      '#cookie-banner', '.cookie-banner', '.cookie-notice', '#gdpr-banner',
      '.gdpr-notice', '.privacy-banner', '#privacy-notice',
      '.newsletter-overlay', '.newsletter-popup', '#newsletter-modal',
      '.social-share-bar', '.social-floating', '.addthis_toolbox',
    ],
    domainSpecific: {
      'google.com': [
        'div[data-text-ad]',
        'div[data-ad-block]',
        '.commercial-unit-desktop-top',
        '.commercial-unit-desktop-rhs',
        '#tads',
        '#tadsb',
        '#res .g .psli',
        '#res .g .pslt',
        '#center_col .mitem',
        '.commercial-unit-mobile-top',
        '.commercial-unit-mobile-bottom',
        '.mod > ._e4b',
        'div[data-pcu]',
        'div[data-hveid] > div:has(div[data-pcu])',
        '#media_result_grouping',
        '.mnr-c > .O9S7Ff',
        '.pla-unit-container',
        '.pla-unit',
      ],
      'youtube.com': [
        '.ytd-promoted-video-renderer',
        '.ytd-ad-slot-renderer',
        'ytd-action-companion-ad-renderer',
        'ytd-display-ad-renderer',
        'ytd-video-masthead-ad-v3-renderer',
        '#masthead-ad',
        // `.ytp-ad-module` is deliberately absent. It is the player's permanent
        // ad container — YouTube shows and hides it itself — and it holds the
        // skip button the shield's ad skipper has to be able to click.
      ],
      'reddit.com': [
        '.promotedlink', '[data-promoted="true"]', '.ad-result',
        '[data-adtype]', '.ad-container--reddit',
      ],
      'facebook.com': [
        '._7jyg._7jyi', '._5jmm._3ah0',
        '[data-pagelet="AdsFeedUnit"]',
      ],
      'twitter.com': [
        '[data-testid="placementTracking"]',
        '[data-testid="UserCell"] + [data-testid="UserCell"]',
      ],
      'x.com': [
        '[data-testid="placementTracking"]',
      ],
      'cnn.com': [
        // `.ad-slot-header:remove()` was invalid as a raw selector —
        // `:remove()` is a uBO procedural operator, not CSS. Removed; the
        // `.ad-slot-header` rule below still hides the element.
        'div.ad-slot-header',
        '.ad-slot',
        '.ad-slot-header',
        '[class*="ad-slot"]',
        '.ad-slot__wrapper',
        '.ad-slot__ad-wrapper',
        '.ad-slot-dynamic',
        '.ad-slot-header__wrapper',
        '[class*="banner-ad"]',
        '[data-ad-format]',
        '.ad-container',
        '.el__ad',
        '.cnn-ad',
        '.commercialContent',
        '.ad-feedback-link',
        '.ad-feedback__modal',
        '.zn-body__paragraph--sponsored',
        '#ad-slot-header',
        '#js-outbrain-rightrail-ads-module',
        '#partner-zone',
        '#sponsored-outbrain-1',
        '.stack__ads',
        '.zone__ads',
        '[data-zone-label="Paid Partner Content"]',
        '[data-zone-label="PAID PARTNER CONTENT"]',
        '.featured-product__card',
        '.product-offer-card-container_related-products',
      ],
      'greenhouse.io': [
        // `section:has(h2:has-text(Featured Jobs))` was invalid:
        // `:has-text(...)` is a uBO procedural operator whose argument
        // also needs quoting. Raw CSS fallbacks below cover the
        // straightforward cases.
        '.featured-jobs',
        '.job-post:has(.featured)',
        '.featured',
      ],
      'greenhouse.com': [
        '#api-v1-tracking',
        '.tracking-pixel',
      ],
      'nytimes.com': [
        '.ad-container', '.ad-unit-wrapper', '#dfp-ad-top',
        '[id^="dfp-ad"]', '.nytd-ads-wrapper',
      ],
      'forbes.com': [
        '.fbs-ad', '.fbs-ad--slot', '[data-ad-unit]',
      ],
      'dailymail.co.uk': [
        '.article-text .sponsored-links', '.mol-ads-below-module',
        '[data-mol-fe-page-type="ad"]',
      ],
    },
    exceptions: {
      // `#player-ads` is bait: YouTube renders it and then checks whether
      // anything hid it, treating a hidden one as a blocker signal. uBO ships
      // `youtube.com#@##player-ads` for exactly this reason. Nothing we ship
      // hides it today, but a remote list revision could, so carve it out
      // here rather than relying on that staying true.
      'youtube.com': ['#player-ads'],
    },
  },
  scriptlets: [
    { type: 'scriptlet', domains: ['example.com'], name: 'abort-on-property-read', args: ['_sp_'] },
    { type: 'scriptlet', domains: ['somesite.com'], name: 'set-constant', args: ['adblockEnabled', 'false'] },
  ],
};
