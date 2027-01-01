// Publishers queue slots with `(adsbygoogle = window.adsbygoogle || []).push({})`
// and then look at what the library leaves behind: `adsbygoogle.loaded`, the
// status attributes on each <ins class="adsbygoogle">, and a frame inside it.
(function () {
  'use strict';
  var PENDING = 'ins.adsbygoogle:not([data-ad-status][data-adsbygoogle-status])';
  // What an ad frame is allowed to do, minus `allow-same-origin`: the empty
  // document inside gets an origin of its own, as an ad frame's does, so the
  // page cannot read into it.
  var SANDBOX = 'allow-forms allow-popups allow-popups-to-escape-sandbox allow-scripts ' +
    'allow-top-navigation-by-user-activation';
  var count = 0;

  var fill = function (slot) {
    count += 1;
    var frame = document.createElement('iframe');
    frame.id = 'aswift_' + count;
    frame.setAttribute('name', frame.id);
    frame.setAttribute('sandbox', SANDBOX);
    // Left unstyled a frame is 300x150 with a border. One pixel gives the
    // slot a size a page can measure and shows nothing where the slot is
    // not hidden. Set through the style object, which a page's
    // `style-src` policy does not govern.
    frame.style.setProperty('width', '1px', 'important');
    frame.style.setProperty('height', '1px', 'important');
    frame.style.setProperty('border', '0', 'important');
    slot.setAttribute('data-adsbygoogle-status', 'loading');
    slot.setAttribute('data-ad-status', 'loading');
    // Listen before attaching: a frame with no source can load at once.
    frame.addEventListener('load', function () {
      slot.setAttribute('data-adsbygoogle-status', 'done');
      slot.setAttribute('data-ad-status', 'filled');
      frame.setAttribute('data-load-complete', 'true');
    }, { once: true });
    slot.appendChild(frame);
  };

  // Runs inside the page's own call to push(), so nothing may escape it.
  var fillAll = function () {
    var slots;
    try {
      slots = document.querySelectorAll(PENDING);
    } catch (e) {
      return;
    }
    for (var i = 0; i < slots.length; i++) {
      try {
        fill(slots[i]);
      } catch (e) { /* a slot the page took back mid-way; the rest are still served */ }
    }
  };

  // The library replaces the page's queue with an object of its own. A push
  // is the page saying a slot is ready, and it is served before push()
  // returns: a page that then checks its slot from a timer finds it served
  // even in a background tab, where animation frames do not run.
  window.adsbygoogle = {
    loaded: true,
    push: function () { fillAll(); },
  };
  fillAll();

  // A stand-in is served from the package, so it can run before the parser
  // has reached the first slot. Slots parsed later announce themselves with
  // a push; one pass when the document is in catches any that do not. After
  // that nothing is left running — no observer, no timer.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', fillAll, { once: true });
  }
})();
