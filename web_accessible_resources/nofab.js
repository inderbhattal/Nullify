// The detector library's surface with the verdict fixed: handlers registered
// for "not detected" run, handlers registered for "detected" never do.
(function () {
  'use strict';
  var noop = function () {};

  var Detector = function () {};
  Detector.prototype.check = noop;
  Detector.prototype.clearEvent = noop;
  Detector.prototype.emitEvent = noop;
  Detector.prototype.setOption = noop;
  Detector.prototype.options = { set: noop, get: noop };
  Detector.prototype.on = function (detected, handler) {
    if (!detected && typeof handler === 'function') { handler(); }
    return this;
  };
  Detector.prototype.onDetected = function () { return this; };
  Detector.prototype.onNotDetected = function (handler) {
    if (typeof handler === 'function') { handler(); }
    return this;
  };

  var instance = new Detector();

  // The page's own copy of the library assigns these names again when it
  // runs. Where the name is free, hold it with an accessor that ignores the
  // assignment; where the page already owns it, replace the value.
  var hold = function (name, value) {
    if (Object.prototype.hasOwnProperty.call(window, name)) {
      window[name] = value;
      return;
    }
    Object.defineProperty(window, name, {
      get: function () { return value; },
      set: noop,
    });
  };
  hold('FuckAdBlock', Detector);
  hold('BlockAdBlock', Detector);
  hold('SniffAdBlock', Detector);
  hold('fuckAdBlock', instance);
  hold('blockAdBlock', instance);
  hold('sniffAdBlock', instance);
})();
