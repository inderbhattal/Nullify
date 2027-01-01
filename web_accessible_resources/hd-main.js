// The player calls a long list of short-named methods on these two globals
// and uses none of the results. Any name answers with a function that does
// nothing.
(function () {
  'use strict';
  var noop = function () {};
  var api = new Proxy({}, {
    get: function (target, key) {
      // Not a thenable, and no symbol-keyed protocol: only plain method names.
      if (typeof key !== 'string' || key === 'then') { return undefined; }
      return noop;
    },
  });
  window.L = window.J = api;
})();
