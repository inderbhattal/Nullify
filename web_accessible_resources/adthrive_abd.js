// The publisher script reads this short-lived cookie to decide what to show.
(function () {
  'use strict';
  var expires = new Date(Date.now() + 30000).toUTCString();
  document.cookie = '__adblocker=false; expires=' + expires + '; path=/';
})();
