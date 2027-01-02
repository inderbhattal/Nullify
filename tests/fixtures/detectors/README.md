# Detector fixture

A page that runs the checks an anti-adblock script runs, and reports which of
them could tell that a content blocker is there. It is not specific to
Nullify: the same page is a fair test of any blocker, and comparing two is
often the quickest way to see what one of them gives away.

It is a manual tool. Nothing in `npm test` opens a browser; what the test
suite pins (`tests/detector-fixture.test.mjs`) is the server, the filter
lines, and the logic that decides "detected".

## Run it

```bash
node scripts/serve-detectors.mjs            # or: --port 9000
```

1. Paste [`user-filters.txt`](user-filters.txt) into the blocker's own filters
   (Nullify: Options → My Filters) and save. Half of the probes test hooks
   that only exist when a rule asks for them. The lines are scoped to
   `detectors.localhost` and use no trusted scriptlet, so a user filter is
   allowed to carry them.
2. Open <http://detectors.localhost:8787/>. Chrome resolves `*.localhost` to
   loopback by itself; no hosts-file entry is needed.
3. Open the strict-CSP variant, <http://detectors.localhost:8787/csp/>.
4. Remove the lines from My Filters when you are done.

Each page load prints its result in the terminal and keeps it at
`/results.json`; the page shows the same thing as a table, with the full JSON
below it and on `window.__detectorResults`.

The server binds loopback addresses only and refuses any request whose `Host`
is not a loopback name.

## Reading a result

| Status | Meaning |
|---|---|
| `detected` | A page running this check would see a blocker, or tampering. |
| `pass` | A page running this check would see an unmodified browser. |
| `skipped` | The probe had nothing to test. The summary says what is missing. |
| `info` | Context only. |

With Nullify's `docStartScriptlets` flag on and user scripts allowed, the
filter lines above are compiled into a table and handed to the page at
`document_start`. `head-script-race` is the probe that shows whether that
worked; `handover-answer` and `new-globals` are the ones that show what
it cost.

A `skipped` probe proves nothing. If `filters-active` names no trap, the
filter lines did not apply — wrong hostname, not saved, or the site is
allowlisted — and every rule-driven probe below it is skipped.

## The probes

| Probe | The check a site would run |
|---|---|
| `filters-active` | Which of the six rule-driven hooks are in force. |
| `head-script-race` | Was each hook in place when the page's first inline `<head>` script ran? A hook that lands later can be beaten: the page reads the flag, or keeps its own reference to `setTimeout`/`fetch`, first. Reports how many milliseconds late each one was. |
| `native-shape` | `toString()`, `name`, `length` and own keys of twenty functions a blocker hooks, against the same functions from a fresh `about:blank` iframe. |
| `cross-realm-tostring` | The same, stringified with `Function.prototype.toString` borrowed from that iframe — which no same-realm mask can answer for. A Proxy over a native prints `function () { [native code] }`. |
| `timer-id` | `typeof setTimeout(fn)` for a callback a rule suppresses. A browser returns a number. |
| `new-globals` | Names on `window` (non-enumerable ones included) that were not there at the first script, or that a clean realm does not have; attributes added to `<html>`. |
| `window-reuse` | Not about a blocker: does this browser keep a frame's Window across its first same-origin load? The page writes to a new frame's initial about:blank three ways (a property, an intrinsic, a capturing listener), loads `frame.html` into it and looks again. If anything survives, a page can prepare a same-origin frame before any `document_start` script runs there. That is one of the reasons Nullify's document-start path serves top-level documents only, and leaves every frame to the worker's injection. `info` either way; skipped under `/csp/`, whose policy refuses frames. A pop-up variant runs from a click ("Prepare a pop-up"): the page opens an empty window, writes to it the same three ways, sets its `opener` to null and loads `popup.html` into it, and that document says at its first script what survived and whether it has an opener. Its outcome joins this line on the reload that follows. If a disowned pop-up keeps its Window, a page can hand a blocker's `document_start` scripts a prepared window that nothing tells from a fresh one. |
| `opener-reach` | Not about a blocker either, and not automatic: click "Watch a reload". `watcher.html` opens in a second window, reloads this page through `opener` and looks at the handle as often as the event loop lets it; when the new document appears it writes a property on the new window and listens on the document. The page's first script records whether either was there before it ran, and whether the document had a root element when the watcher got in, which is the side of `document_start` it was on. A window that merely holds a handle is in no frame tree, and a blocker whose `document_start` scripts meet through an event on the document cannot tell its listener from their own. `info` either way; `skipped` until asked for. |
| `handover-answer` | Nullify's scriptlet boot, its relay and its scriptlet tables meet on one fixed event name before the page runs (flag `docStartScriptlets`). Does anything still answer a page that dispatches that greeting as any of the three, by cancelling it or by greeting back, or take a delivery on the name it sent? The one probe here that knows a blocker's own protocol. |
| `stack-trace-url` | Does an error thrown from inside a hook carry a `chrome-extension://<id>/…` frame? |
| `web-accessible-files` | With that id (or `?ext=<id>`), can the page fetch anything out of the extension's package? The `$redirect=` stand-ins are asked for too: they have to be web-accessible, but only at a per-session id. |
| `bait-elements` | The classic bait `<div class="adsbox ad-banner …">`: is it hidden, and is the hiding itself readable (an injected `<style>`, an inline style, an attribute the page did not set)? One element is there for a filter no style sheet can express (`:has-text()`), so that the blocker has to hide it by hand: `details.elements['user-procedural-rule']` shows how. Nullify writes an inline `display: none !important` on it (`hiddenByInlineStyle`); with its `attributeHides` flag on, the inline style is gone and the element carries one attribute with a ten-character name that is different on every load (`hiddenByAttribute`). |
| `bait-scripts` | First-party scripts named like ad scripts (`ads.js`, `prebid-ads.js`, …): did any fail to load, firing `onerror`? |
| `ad-scripts` | The real ad scripts (AdSense, GPT, IMA, Analytics): did they load, and is the API a page looks for afterwards (`adsbygoogle.loaded`, `googletag.pubads`, `google.ima`, `ga`) there? Needs a network; reports `skipped` without one. |
| `stand-in-url` | An ad script that was answered with a stand-in loads and has its API — but where was the code served from? `querySelectorAll`, `setTimeout` and a few more are wrapped while the ad scripts load, and the caller is read off the stack: a stand-in served by an extension has the extension's URL there. With that origin the page then asks for other stand-ins by name. |
| `stand-in-media` | The clips and images a `$redirect=` rule answers with (`noop-0.1s.mp3`, `noop-1s.mp4`, `1x1.gif`, `2x2.png`, `32x32.png`), played and decoded as a site's player would: metadata, duration, playback to `ended`, decoded size. The files come from this server (`stubs/`), not from the blocker, so this tests the files themselves. |

`bait-elements`, `bait-scripts` and `ad-scripts` are `detected` under any
blocker that blocks: hiding an ad container and refusing an ad script is the
job. They are here because they are what sites test first, and because the
answer to them — neutered stand-ins for the scripts, `$generichide`
exceptions for the elements — is site by site. With Nullify, `ad-scripts`
is the one that moves: the lists redirect AdSense to a stand-in on every
site, so `adsbygoogle` loads with its API present here, while GPT, IMA and
Analytics are redirected only on the sites the lists name and still fail on
this page.

A stand-in trades one tell for another. The script no longer fails, but the
code that ran was served by the extension, and `stand-in-url` reads that off
a stack trace. Nullify declares its stand-ins `use_dynamic_url`, so the id
there should be a per-session one that says "some extension answered"
without naming which. Whether it is — or the extension's own id — is what
the probe is there to show.

## The two variants

`/` sends no `Content-Security-Policy`. `/csp/` sends a strict one: a nonce
for the one inline script, `'self'`, the four ad-script hosts, and nothing
else — in particular no `data:`. Under that policy a script redirected to a
`data:` URL is refused by the page, while a script served from the extension
is not, so the two stop being equivalent; `ad-scripts` on `/csp/` is where
that difference shows. `noeval` cannot be measured there, because the page's
own policy refuses `eval` first.

## Options

- `?ext=<id>[,<id>]` — extension ids to test web-accessible URLs against.
- `?settle=<ms>` — how long to wait before probing (default 1500).

## Files

- `index.html` — the page, and the inline first script that records what the
  page can see at its first instant.
- `probes.mjs` — the probes. No side effects at import; the pure parts are
  unit-tested from Node.
- `main.mjs` — runs them, renders, posts the result.
- `user-filters.txt` — the filter lines to paste.
- `bait/` — the first-party bait scripts.
- `stubs/<file>` — not a folder here: the server answers it with the clips
  and images in `web_accessible_resources/`, for `stand-in-media`.
- `../../../scripts/serve-detectors.mjs` — the server.
