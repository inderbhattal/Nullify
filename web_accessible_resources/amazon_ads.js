(function () {
  'use strict';
  var noop = function () {};
  var api = {};
  [
    'appendScriptTag', 'appendTargetingToAdServerUrl', 'appendTargetingToQueryString',
    'clearTargetingFromGPTAsync', 'detectIframeAndGetURL', 'doAllTasks', 'doGetAdsAsync',
    'doTask', 'getAdForSlot', 'getAds', 'getAdsAsync', 'getAdsCallback', 'getDisplayAds',
    'getDisplayAdsAsync', 'getDisplayAdsCallback', 'getKeys', 'getReferrerURL',
    'getScriptSource', 'getTargeting', 'getTokens', 'getValidMilliseconds', 'getVideoAds',
    'getVideoAdsAsync', 'getVideoAdsCallback', 'handleCallBack', 'hasAds', 'renderAd',
    'saveAds', 'setTargeting', 'setTargetingForGPTAsync', 'setTargetingForGPTSync',
    'tryGetAdsAsync', 'updateAds',
  ].forEach(function (name) { api[name] = noop; });
  window.amznads = api;
  window.amzn_ads = window.amzn_ads || noop;
  window.aax_write = window.aax_write || noop;
  window.aax_render_ad = window.aax_render_ad || noop;
})();
