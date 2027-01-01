// The pop-under script publishes itself on two globals. Refuse both
// assignments, and keep the error the refusal raises out of the page's own
// error handling.
(function () {
  'use strict';
  var token = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var refuse = function () { throw new ReferenceError(token); };

  window.addEventListener('error', function (event) {
    if (event && typeof event.message === 'string' && event.message.indexOf(token) !== -1) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);

  ['PopAds', 'popns'].forEach(function (name) {
    try {
      delete window[name];
      Object.defineProperty(window, name, { set: refuse });
    } catch (e) { /* already pinned by the page */ }
  });
})();
