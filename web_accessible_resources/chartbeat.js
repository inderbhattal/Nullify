(function () {
  'use strict';
  var noop = function () {};
  window.pSUPERFLY = { activity: noop, virtualPage: noop };
  // The headline-testing snippet hides the page behind a style element until
  // its library arrives to remove it.
  var hiders = document.querySelectorAll('style[id^="chartbeat-flicker-control"]');
  for (var i = 0; i < hiders.length; i++) {
    hiders[i].remove();
  }
})();
