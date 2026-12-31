// Bait: a first-party script named the way ad scripts are named. If this runs,
// the page knows nothing blocked it; if it does not, its onerror has fired.
(function () {
  var d = window.__detectors;
  if (d && d.bait) d.bait['advertisement.js'] = true;
})();
