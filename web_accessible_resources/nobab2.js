// Stands in for one specific script, which defines the value the page looks
// for. It does nothing when it is answering for any other URL.
(function () {
  'use strict';
  var script = document.currentScript;
  if (!script || typeof script.src !== 'string') { return; }
  var hosts = /^https?:\/\/[\w-]+\.(?:adclixx\.net|adnetasia\.com|adtrackers\.net|bannertrack\.net)\/./;
  if (!hosts.test(script.src)) { return; }
  window.nH7eXzOsG = 858;
})();
