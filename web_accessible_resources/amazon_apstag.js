// Header-bidding pages hold their ad calls until `fetchBids` calls back, so
// the one thing this must do is answer: no bids.
(function () {
  'use strict';
  var noop = function () {};
  var queue = (window.apstag && window.apstag._Q) || [];

  var apstag = {
    _Q: queue,
    init: noop,
    setDisplayBids: noop,
    targetingKeys: function () { return []; },
    fetchBids: function (config, callback) {
      if (typeof callback === 'function') { callback([]); }
    },
  };
  window.apstag = apstag;

  // The loader snippet records calls made before the library arrives as
  // [prefix, arguments] and keeps pushing through its own closure afterwards.
  // Only 'f' (fetchBids) has a caller waiting on an answer.
  var run = function (entry) {
    if (!entry || entry[0] !== 'f') { return; }
    try {
      apstag.fetchBids.apply(apstag, entry[1] || []);
    } catch (e) { /* the page's callback threw */ }
  };
  var pending = Array.prototype.slice.call(queue);
  queue.length = 0;
  queue.push = function (entry) {
    run(entry);
    return 0;
  };
  pending.forEach(run);
})();
