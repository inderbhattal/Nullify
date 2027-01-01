// Answers for analytics.js and for the tag manager: both are loaded by pages
// that then wait on a callback — `hitCallback` before following a link,
// `eventCallback` before submitting a form, `dataLayer.hide.end` before
// showing the page at all. Nothing is sent anywhere; every callback is called.
(function () {
  'use strict';
  var noop = function () {};
  var isFunction = function (value) { return typeof value === 'function'; };
  var isObject = function (value) { return value !== null && typeof value === 'object'; };
  var call = function (fn) {
    try {
      fn();
    } catch (e) { /* the page's callback threw */ }
  };

  // The last argument of a command may be a fields object carrying
  // `hitCallback`, or the callback may follow its name positionally.
  var hitCallbackOf = function (args) {
    var last = args[args.length - 1];
    if (isObject(last) && isFunction(last.hitCallback)) { return last.hitCallback; }
    var at = args.indexOf('hitCallback');
    if (at !== -1 && isFunction(args[at + 1])) { return args[at + 1]; }
    return null;
  };

  var Tracker = function () {};
  Tracker.prototype.get = noop;
  Tracker.prototype.set = noop;
  Tracker.prototype.send = function () {
    var callback = hitCallbackOf(Array.prototype.slice.call(arguments));
    if (callback) { call(callback); }
  };

  var name = window.GoogleAnalyticsObject || 'ga';
  var previous = window[name];

  var ga = function () {
    var args = Array.prototype.slice.call(arguments);
    if (args.length === 0) { return; }
    var last = args[args.length - 1];
    if (isFunction(last)) {
      // `ga(function (tracker) { ... })` — the "ready" form.
      call(function () { last(ga.create()); });
      return;
    }
    var callback = hitCallbackOf(args);
    if (callback) { call(callback); }
  };
  ga.create = function () { return new Tracker(); };
  ga.getByName = function () { return new Tracker(); };
  ga.getAll = function () { return [new Tracker()]; };
  ga.remove = noop;
  ga.loaded = true;
  window[name] = ga;

  var dataLayer = window.dataLayer;
  if (isObject(dataLayer)) {
    // The anti-flicker snippet hides the page until this is called.
    if (isObject(dataLayer.hide) && isFunction(dataLayer.hide.end)) {
      call(dataLayer.hide.end);
      dataLayer.hide.end = noop;
    }
    if (isFunction(dataLayer.push)) {
      // An event object may carry `eventCallback`; a gtag() call arrives as
      // its arguments, with `event_callback` in the parameters.
      var settle = function (item) {
        if (!isObject(item)) { return; }
        if (isFunction(item.eventCallback)) {
          setTimeout(item.eventCallback, 1);
          item.eventCallback = noop;
          return;
        }
        var params = item[0] === 'event' ? item[2] : null;
        if (isObject(params) && isFunction(params.event_callback)) {
          setTimeout(params.event_callback, 1);
        }
      };
      var nativePush = dataLayer.push;
      dataLayer.push = function () {
        for (var i = 0; i < arguments.length; i++) {
          settle(arguments[i]);
        }
        return nativePush.apply(this, arguments);
      };
      if (Array.isArray(dataLayer)) {
        dataLayer.slice().forEach(settle);
      }
    }
  }

  // Commands queued by the loader snippet before this arrived.
  if (isFunction(previous) && Array.isArray(previous.q)) {
    var queued = previous.q.slice();
    previous.q.length = 0;
    queued.forEach(function (entry) { ga.apply(null, entry); });
  }
})();
