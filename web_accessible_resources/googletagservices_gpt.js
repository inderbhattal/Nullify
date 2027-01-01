// The publisher-tag API with every call accepted and nothing rendered.
// Commands queued on `googletag.cmd` run, in order, as they would once the
// library had arrived.
(function () {
  'use strict';
  var noop = function () {};
  var self = function () { return this; };
  var nothing = function () { return null; };
  var list = function () { return []; };
  var text = function () { return ''; };

  var methods = function (target, names, fn) {
    names.forEach(function (name) { target[name] = fn; });
    return target;
  };

  var Slot = function () {};
  methods(Slot.prototype, [
    'addService', 'clearCategoryExclusions', 'clearTargeting', 'defineSizeMapping',
    'getSlotId', 'set', 'setCategoryExclusion', 'setClickUrl', 'setCollapseEmptyDiv',
    'setTargeting', 'updateTargetingFromMap',
  ], self);
  methods(Slot.prototype, ['get', 'getResponseInformation'], nothing);
  methods(Slot.prototype, [
    'getAttributeKeys', 'getCategoryExclusions', 'getTargeting', 'getTargetingKeys',
  ], list);
  methods(Slot.prototype, ['getAdUnitPath', 'getDomId', 'getSlotElementId'], text);

  var PassbackSlot = function () {};
  methods(PassbackSlot.prototype, [
    'set', 'setClickUrl', 'setTagForChildDirectedTreatment', 'setTargeting',
    'updateTargetingFromMap',
  ], self);
  methods(PassbackSlot.prototype, ['get'], nothing);
  methods(PassbackSlot.prototype, ['display'], noop);

  var SizeMappingBuilder = function () {};
  methods(SizeMappingBuilder.prototype, ['addSize'], self);
  methods(SizeMappingBuilder.prototype, ['build'], nothing);

  var pubAds = {};
  methods(pubAds, [
    'addEventListener', 'clearCategoryExclusions', 'clearTagForChildDirectedTreatment',
    'clearTargeting', 'set', 'setCategoryExclusion', 'setCookieOptions',
    'setForceSafeFrame', 'setLocation', 'setPrivacySettings', 'setPublisherProvidedId',
    'setRequestNonPersonalizedAds', 'setSafeFrameConfig',
    'setTagForChildDirectedTreatment', 'setTargeting', 'setVideoContent',
  ], self);
  methods(pubAds, [
    'clear', 'collapseEmptyDivs', 'disableInitialLoad', 'display', 'enableAsyncRendering',
    'enableLazyLoad', 'enableSingleRequest', 'enableSyncRendering', 'enableVideoAds',
    'refresh', 'removeEventListener', 'setCentering', 'updateCorrelator',
  ], noop);
  methods(pubAds, ['get'], nothing);
  methods(pubAds, ['getAttributeKeys', 'getSlots', 'getTargeting', 'getTargetingKeys'], list);
  pubAds.defineOutOfPagePassback = function () { return new PassbackSlot(); };
  pubAds.definePassback = function () { return new PassbackSlot(); };

  var companionAds = methods({}, ['enableSyncLoading', 'setRefreshUnfilledSlots'], noop);
  companionAds.addEventListener = self;
  var content = methods({}, ['setContent'], noop);
  content.addEventListener = self;

  var googletag = window.googletag || {};
  var queued = Array.isArray(googletag.cmd) ? googletag.cmd.slice() : [];

  var run = function (command) {
    try {
      command();
    } catch (e) { /* the page's command threw */ }
  };
  googletag.cmd = [];
  googletag.cmd.push = function (command) {
    run(command);
    return 1;
  };

  googletag.apiReady = true;
  googletag.pubadsReady = true;
  googletag.pubads = function () { return pubAds; };
  googletag.companionAds = function () { return companionAds; };
  googletag.content = function () { return content; };
  googletag.defineSlot = function () { return new Slot(); };
  googletag.defineOutOfPageSlot = function () { return new Slot(); };
  googletag.sizeMapping = function () { return new SizeMappingBuilder(); };
  googletag.getVersion = text;
  methods(googletag, [
    'destroySlots', 'disablePublisherConsole', 'display', 'enableServices',
    'setAdIframeTitle', 'setConfig',
  ], noop);

  window.googletag = googletag;
  queued.forEach(run);
})();
