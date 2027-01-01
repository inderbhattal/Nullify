// The library's surface, answering with no components and an identifier that
// is random for each page load.
(function () {
  'use strict';
  var hex = function (length) {
    var out = '';
    while (out.length < length) {
      out += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
    }
    return out.slice(0, length);
  };
  var id = hex(32);
  var later = function (fn) { setTimeout(fn, 1); };

  var Fingerprint = function () {};
  Fingerprint.prototype.get = function (options, callback) {
    var done = typeof callback === 'function' ? callback : options;
    if (typeof done !== 'function') { return; }
    later(function () { done(id, []); });
  };
  Fingerprint.get = function (options, callback) {
    var done = typeof callback === 'function' ? callback : options;
    if (typeof done !== 'function') { return; }
    later(function () { done([]); });
  };
  Fingerprint.getPromise = function () { return Promise.resolve([]); };
  Fingerprint.getV18 = function () { return id; };
  Fingerprint.x64hash128 = function () { return id; };

  window.Fingerprint2 = window.Fingerprint = Fingerprint;
})();
