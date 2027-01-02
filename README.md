# Nullify

**Reduce ads to nothing.** A powerful, privacy-focused Chrome ad blocker built on **Manifest V3** — achieving near-uBlock Origin parity within MV3's constraints.

## Install (no build needed)

1. Go to [**Releases**](https://github.com/inderbhattal/nullify/releases)
2. Download the latest `nullify-vX.X.X.zip`
3. Unzip to a folder
4. Open `chrome://extensions` → enable **Developer mode**
5. Click **Load unpacked** → select the unzipped folder
6. Done! Nullify is active.

## Features

| Feature | Status | Notes |
|---|---|---|
| Ad blocking (EasyList) | ✅ | Via DNR static rulesets |
| Tracker blocking (EasyPrivacy) | ✅ | Via DNR static rulesets |
| Malware blocking | ✅ | Via DNR static rulesets |
| Annoyances (cookie banners, popups) | ✅ | Via DNR + cosmetic |
| Cosmetic filtering (##) | ✅ | Content script CSS injection |
| Generic element hiding | ✅ | 12,000+ generic selectors compiled from the lists |
| Domain-specific element hiding | ✅ | Per-domain rules |
| MutationObserver (dynamic content) | ✅ | Hides dynamically injected ads |
| Procedural cosmetics `:has()` `:upward()` | ✅ | JS-based fallback engine |
| Scriptlet injection | ✅ | MAIN world via `chrome.scripting` |
| abort-on-property-read/write | ✅ | Anti-adblock-detection |
| set-constant | ✅ | Force property values |
| json-prune | ✅ | Strip ad data from JSON APIs |
| prevent-fetch / prevent-xhr | ✅ | Block network requests by pattern |
| Element picker | ✅ | Interactive point-and-click rule creation |
| Import / Export filters | ✅ | Backup and share your custom rules |
| Per-site disable / allowlist | ✅ | DNR allowAllRequests rule |
| Custom user filters | ✅ | Parsed to dynamic DNR rules |
| Filter list enable/disable | ✅ | `updateEnabledRulesets()` |
| HTTP → HTTPS upgrade | ✅ | DNR `upgradeScheme` action |
| WebRTC IP leak blocking | ✅ | `chrome.privacy` API |
| Hyperlink auditing blocking | ✅ | `chrome.privacy` API |
| Redirect rules ($redirect=) | ✅ | Answered from a library of stand-ins under uBO's resource names — see [Redirect resources](#redirect-resources-redirect). `$redirect-rule=` is emitted only where a shipped block stands behind it: the host-anchored form where a block rule covers the same URL, and the site-wide `*$script,redirect-rule=noopjs,domain=…` form over the hosts each ruleset file blocks outright. The other site-wide groups are dropped |
| Response headers ($csp=, $inline-script) | ✅ | DNR `modifyHeaders` rules that append a `Content-Security-Policy` to the pages and frames a filter names — see [Response headers](#response-headers-csp-inline-script). `@@…$csp` exceptions narrow those rules at build time; `$permissions=` is refused |
| removeparam ($removeparam=) | ✅ | DNR queryTransform |
| Blocked count badge | ✅ | Per-tab stats |
| Dashboard UI | ✅ | Filter lists, My Filters, Allowlist, Settings |
| Live Logger | ✅ | Real-time network & cosmetic event feed |
| Shadow DOM support | ✅ | Element picker can see through shadow roots |
| :remove() operator | ✅ | Physically delete elements from DOM |
| Bloom Filter | ✅ | Instant $O(1)$ domain lookup optimization |
| IndexedDB Indexing | ✅ | Offload rules from RAM to disk |
| Stealth Mode | ✅ | Strip CSP & rotate Browser Personas |
| CNAME uncloaking | ❌ | Needs DNS resolution; no MV3 API exposes it |
| Dynamic filtering matrix | ❌ | Requires blocking webRequest (MV2 only) |
| Response body inspection | ❌ | Not possible in MV3 |

## Architecture

```
nullify/
├── manifest.json                    # MV3 manifest — declarativeNetRequest + scripting
├── scripts/
│   └── build-rules.mjs             # Downloads EasyList/EasyPrivacy/uBO → DNR JSON
├── src/
│   ├── background/
│   │   └── service-worker.js       # SW: stats, message bus, dynamic rules, privacy
│   ├── content/
│   │   ├── content-main.js         # Entry point, coordinates cosmetic + scriptlets
│   │   └── cosmetic-engine.js      # Procedural filters, MutationObserver
│   ├── scriptlets/                 # uBO-compatible scriptlets (run in MAIN world)
│   │   ├── registry.js             # Registry + dispatcher, shared by the two boots
│   │   ├── index.js                # Boot-key boot (dispatcher under a per-session key)
│   │   ├── main-boot.js            # Document-start boot, no global (flag docStartScriptlets)
│   │   ├── main-gate.js            # What that bundle starts with: is this document served at all?
│   │   ├── abort-on-property-read.js
│   │   ├── abort-on-property-write.js
│   │   ├── set-constant.js
│   │   ├── abort-current-inline-script.js
│   │   ├── json-prune.js
│   │   ├── prevent-fetch.js
│   │   ├── prevent-xhr.js
│   │   └── ...one module per scriptlet family
│   ├── popup/                      # Extension popup (stats, toggle, dashboard link)
│   └── options/                    # Dashboard (filter lists, My Filters, settings)
├── web_accessible_resources/        # Stand-ins served by $redirect= (uBO's resource names)
├── rules/                          # Generated DNR rulesets (build output)
│   ├── easylist.json
│   ├── easyprivacy.json
│   ├── cosmetic-rules.json         # Cosmetic rules for content script
│   └── scriptlet-rules.json        # Scriptlet rules for per-site injection
└── dist/                           # Webpack output (bundled JS/CSS)
```

**Who carries the public-suffix table.** `src/shared/psl.js` (84 KB of source)
is built into the service worker's bundle only. The content script, the popup
and the options page name hosts with `src/shared/hostname-core.js`, which
needs no table, and ask the worker for the table's answers with one
`ARE_PUBLIC_SUFFIXES` message (`src/shared/suffix-answers.js`): at most 1,000
hosts a message, and a name over 253 characters is never asked about.
`dist/content.js`, loaded in every frame of every site, is 55 KB instead of
138 KB; the popup is 6 KB instead of 90 KB. Importing `src/shared/hostname.js`
into any of the three brings the table back whole, and
`tests/bundle-contents.test.mjs` fails when that happens. The element picker
asks as it is opened and as an element is picked. If the worker has not
answered within 250 ms the dialog opens on the narrower rule (the `www.` label
stays in the scope) and is drawn again when the answer arrives; the worker
still decides what is saved. The picker itself is still part of the content
script (32 KB of the 55); loading it only when it is opened is not in this
release.

## How It Works

### Network Blocking (declarativeNetRequest)
Filter lists are pre-compiled at build time into Chrome's `declarativeNetRequest` format. A list can own several ruleset files (EasyList has four, EasyPrivacy three, uBO filters two), each at most 25,000 rules.

Four filters in five are a bare `||host^`. Those do not get a rule each: hosts whose filters agree on everything else (block or exception, band, resource types, party, initiator sites, methods) share one rule that names them in `requestDomains`, in rules of equal size and at most 10,000 hosts, which is how uBO Lite compiles hostname filters too. A `requestDomains` entry means the host or any subdomain of it, on any scheme and port, which is what `||host^` means. Anything that is not exactly that keeps a rule of its own: a pattern without the `^`, a path, an address, a single label, a host with an underscore, a root dot or a punycode label, `$match-case`, a block a `$redirect-rule=` stands on.

A line that is only a host is that filter too. The malware list writes the hosts and addresses it lists one to a line with nothing else on it (`1.92.101.221`, `bad.example.com`), and uBlock Origin, which it is written for, reads such a line as `||host^`. Compiled as text to look for anywhere in a URL, which is what it used to be, that address also blocked `21.92.101.221` and every URL with the digits in it. Only a line that is nothing else counts: an address of four numbers, or a name whose last label is in the public suffix list, with no option on it. `adsbygoogle.js`, `img.example.com$image` and `/ads.js` are read as they always were. The names then share a rule like any other bare host; an address keeps its own.

One thing changes with it. Chromium takes a trailing dot off a request's host before it compares it with `requestDomains`, and `^` does not match a dot, so a merged host is also blocked when it is written `ads.example.`, which `||ads.example^` let through. It is the same server, and a spelling pages do not use. A bare host exception is compiled the same way, alone or not, so an excepted host stays excepted in that spelling; an exception with a path keeps its pattern and does not cover it (894 such exceptions sit over a merged host in the vendored snapshots), and neither does an exception of the user's own, which is compiled at run time to a `urlFilter`. That run-time compiler also still reads a bare host among the user's own filters as text, not as `||host^`; `tests/fixtures/filter-vectors.mjs` pins both readings, so the difference cannot change unnoticed.

The ruleset files are written one rule to a line, not indented. On the vendored snapshots of 4 August 2026 all of this turns 136,321 rules into 28,819 and 32.5 MB of rulesets into 9.0 MB, and every list fits its first file. The later files are still declared, and empty, because a ruleset id that disappears from the manifest is a ruleset Chrome forgets the state of.

Two things come on top of that. The `$csp=` and `$inline-script` filters are 141 `modifyHeaders` rules (see [Response headers](#response-headers-csp-inline-script)). The site-wide `$redirect-rule=` join is 31 rules that name every blocked host once more, 2.5 MB of them (see [Redirect resources](#redirect-resources-redirect)). As shipped the rulesets are 28,991 rules and 11.6 MB, 2.4 MB gzipped, of which the join is 0.87 MB.

The manifest declares 16 static rulesets and marks 8 of them enabled, which is what Chrome turns on before the service worker runs. On its first start the service worker applies its own defaults (`getDefaultEnabledRulesets`): every one of the ten filter lists is on, which is all 16 ruleset files. It enables them in priority order and skips any shard that does not fit Chrome's static-rule budget, retrying on a later start. `system-unbreak` is pinned on and cannot be switched off.

Chrome guarantees an extension 30,000 enabled static rules and shares one pool between all extensions for the rest. The vendored snapshots come to 28,991 rules with every list on (27,291 in the rulesets the manifest enables), which is inside the guarantee, so with them nothing depends on that pool. That is a fact about those snapshots and not something the build promises: the lists decide it, and a refresh changes it. Refreshed on 1 January 2027 in a scratch copy, the same build came to 44,999 rules, 24,295 of them the malware list at its limit of 25,000 filters, because upstream that list is now some 390,000 single files under two code-hosting domains and a path cannot share a rule. `npm run build:rules` prints both totals against the guarantee, with the margin, every time, and warns when either is over; nothing fails. A list over its limit keeps its exceptions, then every line that names a whole host or address, then as many paths as fit, a path for each host in turn, so the number to choose when that happens is the malware list's limit in `LIST_CONFIG`.

### Cosmetic Filtering
Hiding by CSS is the service worker's job: at a frame's commit it inserts the generic sheet and the site's rules as one user-origin style sheet (`chrome.scripting.insertCSS`), which is in no list a page can read and which a page cannot override. The content script adds a `<style>` copy only when the worker cannot confirm that insertion. Rules a style sheet cannot express (`:has-text()`, `:upward()`, …) go to the procedural engine in the content script, which is constructed only on pages that have such rules.

A selector is written into a sheet only if it is self-contained: a CSS parser that starts at its first character must be back at the top level at the rule's own closing brace (`src/shared/css-self-contained.js`). One that is not costs its own rule; before, it could take every rule after it in the sheet with it.

The generic sheet is 221 KB and every frame is handed it. The worker keeps the joined text and no longer builds it anew for each frame; what Chrome then pays to parse it per frame cannot be measured outside a browser, and the release checklist has the measurement that decides whether anything more is worth building.

Two flags ship off (`featureFlags` in `chrome.storage.local`):
- `declarativeStyleRules`: a plain selector with a trailing `:style(…)` (2,284 of the 4,216 procedural rules in the vendored lists) is written into that sheet, not applied as inline styles. A declaration that hides is kept off `<html>`, `<head>` and `<body>` by the selector. About half the sites with procedural rules then need no engine. When the sheet cannot be confirmed, these rules go to the engine as before: the fallback `<style>` never holds one.
- `attributeHides`: the engine hides by setting an attribute whose name is drawn per document, not by an inline style. The attribute's rule is a user-origin sheet of its own for that document, and the name is told only once that insertion has been fulfilled; otherwise the engine hides inline as before. A page that takes the attribute off has the element looked at again, and it is hidden again only if a rule still matches, at most four times in any second.

### Scriptlet Injection (MAIN world)
The service worker injects the `scriptlets-world.js` bundle into the page's MAIN JavaScript context with `chrome.scripting.executeScript({ world: 'MAIN', files })`. There is no `<script>` tag and the bundle is not a web-accessible resource, so a page cannot fetch it by URL. The bundle registers its dispatcher on `window` under a random per-session key (non-enumerable; there is no fixed `window.__adblockScriptlets` global), and a second `executeScript` call hands that dispatcher the scriptlets for the current page.

Behind the `docStartScriptlets` flag (off in this release) the same scriptlets take a second route that uses no `executeScript` at all. The worker registers two `document_start` content scripts, `scriptlets-main.js` in the MAIN world and `scriptlet-relay.js` in the isolated one. They meet on a single DOM event before any page script runs and keep a random event name between them; the page's scriptlets then arrive in the content script's one start-up reply and cross over on that name. Nothing is put on `window`, and a document the pair did not reach falls back to the route above. The second route serves top-level documents only. A frame keeps the first route and today's timing, unchanged: its window can be reached by a parent, a sibling or any other window of its origin before a `document_start` script runs in it, in more ways than a script can tell from inside, so nothing is registered for frames and the worker injects a frame when it asks, exactly as it does without the flag. The same goes for a page that is being prerendered, and for a top-level window whose opener is of its own origin and could have prepared it: there the relay and the tables say nothing at all, because whatever answered them could be the page, and the MAIN-world bundle asks the same question before it evaluates anything else of itself, so a window that is declined sees a script run and nothing of what it holds; the content script says so in its first message, so such a document is injected as early as it is without the flag. The relay and the tables are the ones that decide, from worlds the page cannot write to. One case they cannot see is a limit of this route and is recorded as such: a window of the page's own origin that merely keeps a handle to the tab (a pop-up it opened) and gets into a reloaded document before any `document_start` script can answer in the boot's place, and the page then runs without scriptlets; the detector fixture's `opener-reach` probe says whether a given Chrome lets it in that early. The other side of the same limit: a page can open an empty window, prepare it, set its `opener` to null (a real disowning, which reads null in every world) and only then load a page into it. If Chrome keeps that window's object for the page, nothing tells the relay that it was prepared. The fixture's `window-reuse` probe has a pop-up variant that settles what Chrome does, and the flag does not go on by default while a disowned pop-up keeps a prepared window and this route cannot tell such a window apart. What is registered is kept on record, so a worker whose flag has been switched off, or removed, still cleans up, and keeps handing scriptlets over until it has: the worker never injects a frame in which a registered boot may already have run some of them.

On that route the scriptlets still land after the reply, so a page's first inline script can run ahead of them. Where the user has allowed user scripts (Chrome's per-extension "Allow User Scripts" toggle, or Developer mode before Chrome 138), the worker closes that gap: it compiles its scriptlet index and the user's own rules into tables — 64 for the lists, keyed by a hash of each host's registrable domain, and one for the user — and registers each through `chrome.userScripts` for the top-level documents of the hosts it has rules for, in the user-script world: a table holds rules for many hosts, the user's own for other sites among them, and a page must not be able to read it. A table hands its document's scriptlets to the same boot at `document_start`, before the worker has been asked anything; the reply's complete list follows and is deduplicated against it, so a scriptlet runs once whichever way it arrives. The boot also tells the relay what it ran from a table, so that if the reply's hand-over fails afterwards (a page that calls `document.open()` erases every listener on the document) the worker's own injection leaves exactly those out. A table that cannot be kept right, because its rules will not compile or Chrome rejects its exclusions, is removed rather than left as it was. Nothing waits for the tables: start-up and the popup are answered first, a change to the rules only notes, in the stored record, that the tables are behind it, and the compile follows — in that worker life or, if it is stopped first, the next. An entity-scoped rule (`name.*`) is in the tables for the hosts the lists themselves name for that entity: `fmovies.to`, once any scriptlet rule mentions it or a host below it, in a scope or an exclusion, or a cosmetic rule is scoped to it. There it is entered exactly as if the rule had named the host, its exclusions and the stop at a public suffix included, so a table still answers what the worker would; with every list on that is 1,008 of the 3,693 entity scopes, on 583 hosts. On every other host such a rule keeps the reply, and so do the YouTube hosts. The user's own entity-scoped rules go by the hosts the user's own rules name, so that the user's table never depends on the lists. The compile's work is kept in proportion to the rules it is given; what multiplies in them, an entity against the hosts it stands for, is bounded at 100,000 steps for the lists' tables and as many for the user's, and what is past the bound keeps the reply too. The About line says when that has happened. Without the toggle nothing is lost but the head start.

The registry in `src/scriptlets/registry.js` dispatches 100 registry names (uBO aliases included) over 53 implementations — uBO ships more, and rules naming one we do not have resolve to nothing rather than failing the page.

Five implementations intercept a call rather than a property: `noeval-if`,
`prevent-bab` (`nobab`), `nowebrtc`, and the trusted `trusted-replace-argument`
and `trusted-suppress-native-method`. They are built on
`src/scriptlets/call-hooks.js`: a Proxy over the native that traps calls and
`new`, installed where the method lives (a rule naming
`document.getElementById` or `HTMLScriptElement.prototype.setAttribute`
replaces the slot on the prototype that holds the method and decides only
calls made on, or through, the object the rule named). Arguments are matched
with natives captured at load, and no hook is ever switched off while a
page's `toString` runs. Two limits are shared with uBlock Origin and written
down in that file: a value whose `toString` answers differently the second
time it is asked, and a receiver taken out of the named prototype's chain,
leave a call undecided. A rule that takes a stack reads it with the page's
`Error.prepareStackTrace` and `Error.stackTraceLimit` shadowed for that one
read, so a page can neither watch nor forge it.

None of the five is dispatched on the YouTube shield's hosts unless the flag
`shieldHostNewScriptlets` is on (off in this release); rules held back are
counted in the error report as `scriptlets.heldOnShieldHosts`.

### Redirect resources (`$redirect=`)
A blocked request fails, and "did the ad script fail to load" is the first thing an anti-adblock check asks. `$redirect=<name>` answers the request instead, with a stand-in from `web_accessible_resources/`: a script that defines the API the page is about to call (`google.ima`, `googletag`, `adsbygoogle`, `ga`, …), a silent clip a player can play to the end, a transparent pixel, an empty document. The names are uBlock Origin's, because that is what the lists write; `src/shared/redirect-resources.js` maps every name and alias to a file, and a filter that names one it does not have keeps its block and loses only the stand-in (`redirect-unknown-resource` in the skip log — zero in the vendored lists).

How a filter compiles:

- **Every request type but two goes to the packaged file** (`redirect.extensionPath`). The files are web-accessible one by one and declared `use_dynamic_url`: that serves them at a per-session id only, so that a page cannot fetch them at the extension's own. Chrome honors the key from version 130, which is why the manifest asks for at least that: earlier versions ignore it and serve the files at the extension's id.
- **An XHR or `fetch()` is answered inline**, with a `data:` URL carrying the same bytes. `XMLHttpRequest.responseURL` and `Response.url` report where a redirect ended, and an extension URL there is readable by the page; uBO makes the same exception. The one stand-in over 8 KB (the IMA SDK) is inlined as an empty script.
- **A navigation is never redirected.** Where a filter names the document (`$doc`, `$all`) the navigation is blocked instead, as the filter blocks it in uBO; a typeless filter covers every other type.
- **`redirect=none`** is a block that no stand-in may answer.
- **`:N`** (uBO's rank among competing redirects) lifts a redirect one priority, so a specific stand-in wins over a site-wide `noopjs`. Ranks are not ordered among themselves.
- **`@@…$redirect-rule`** withholds a stand-in: on the sites it names the request stays blocked. It is resolved across lists at build time, as `$badfilter` is, into a block at the redirect's own priority. An exception that matches no shipped redirect is listed in the skip log.
- **`$redirect-rule=`** means "if another filter blocks this, serve the stand-in instead", which DNR cannot say. What the other filters block is known at build time, though: a host-anchored filter (`||host/path$script,redirect-rule=noopjs`) is emitted as a redirect when a block rule in the shipped lists covers the same URL, narrowed to the request types, the party and the sites it shares with that block (43 of the 87 in the vendored lists; the rest are listed as `redirect-rule-no-block`). The redirect is compiled directly behind the block it stands on, in that block's ruleset file — not in the list that wrote it — so the two are switched on and off together and a request nothing blocks is never rewritten. The cost of that placement: with EasyList on and uBO Filters off, a stand-in uBO Filters asked for is still served. The site-wide form (`*$script,redirect-rule=noopjs,domain=site`, 346 filters) asks for a stand-in for whatever is blocked on a site. The one part of "whatever is blocked" a rule can name is the hosts a ruleset file blocks outright, so each file gets redirect rules over exactly those hosts, for the sites of the filters, one band above a plain block: a script nothing blocks is left alone, a script blocked by a filter with a path stays blocked and unanswered, and the rules go when their file is switched off. DNR has no way for two rules to share a list, so every group of filters repeats every file's hosts: 2.5 MB of rules (0.87 MB gzipped) a group. One group is built, `script` / any party / `noop.js`: 153 filters, 436 sites, 23 redirects and 2 blocks for `@@…$redirect-rule` exceptions. The sites are those of every list's filters whatever is switched on, as with the host-anchored join: a rule can live in one file only, and it lives with the blocks. The other groups are listed as `redirect-rule-site-group-not-built`; which are built is `SHIPPED_SITE_GROUPS` in `scripts/redirect-rule-sites.mjs`.
  - **It never takes a request from a `$redirect=` stand-in.** The join sits in the band of every unranked stand-in, and between two redirects of one priority DNR promises nothing (Chromium gives it to the rule without a `urlFilter`, which would be the join, and `static.chartbeat.com/js/chartbeat.js` would be answered with `noop.js` on 436 sites). There is no number between the blocks and the stand-ins, and the compiler for the user's own filters is pinned to the same scale, so the join keeps clear by what it names: the hosts that a stand-in serving something else is anchored on are left out of it (14 hosts, `imasdk.googleapis.com` among them), the sites of a site-scoped one would be, and a stand-in that is neither (`/prebid-ads.js$script,redirect=prebid-ads.js`, a path on any host) is written once more for the joined sites, one band up, where a rank would have put it (6 filters). The build checks the rules it is about to write, every file together, and fails if a join rule could still be level with a stand-in that answers differently. One thing is not exact: for a URL that two filters with a path both name, such a copy may answer where a ranked stand-in answered before.
  - **`@@…$redirect-rule` still withholds it**: a block at the join's own priority for the exception's URL, where the file blocks that host or hosts under it; `@@*$script,redirect-rule,domain=site` takes the site out of the join.
  - **With site access withheld it turns a block into nothing.** A redirect needs access to the page and to the URL; when the user sets the extension to "On click" or "On specific sites", Chrome drops a winning redirect and does not fall back to the block under it. That has been so for every `$redirect=` stand-in since they were introduced: on such a profile a request a stand-in would answer is let through. The join widens it: on its 436 sites, scripts from the 100,000 hosts it names load, where before this release they were blocked. Nothing in a static rule can say "only if the redirect is allowed". A profile with site access on all sites, which is the default and what every other part of the extension needs, is not affected.

Not verified in a browser, because nothing in this repository runs one: that the two clips (`noop-0.1s.mp3`, `noop-1s.mp4`, both generated by `scripts/generate-media-stubs.mjs`) play — their structure is tested; that a redirect lands on these files on every Chrome this manifest allows (the Chromium extensions team announced `use_dynamic_url` as honoured from Chrome 130 and silently ignored before, and 130 is this manifest's floor; uBO Lite ships the same arrangement from Chrome 128); and that a script served from the extension loads beneath a strict page CSP. The detector fixture (`tests/fixtures/detectors/`) measures all three: `stand-in-media`, `web-accessible-files`, and `ad-scripts` on its `/csp/` page. See `web_accessible_resources/README.md` for where each file comes from — `google-ima.js` is a modified Mozilla shim under MPL-2.0, everything else is this project's.

### Response headers (`$csp=`, `$inline-script`)

Some filters block nothing. Where they match a page or a frame, the document is sent on with one more response header: `$csp=<policy>` adds a `Content-Security-Policy` (a browser enforces every policy it is given, so one more can only take away), and `$inline-script` / `$inline-font` add a policy that lets scripts or fonts load from anywhere and refuses the ones written into the document. They compile to `modifyHeaders` rules that append to that header. Of the 78 such filters in the vendored lists 75 are written, as 141 rules, and one of the 75 only in part: it names 47 sites, 20 of them as entities (`name.*`), which a DNR rule cannot name, and gets its policy on the other 27. Two filters name entities only and one keeps an entity out; those three are not written. `rules/skipped/*.log` lists each under `header-modifier-not-converted` or `header-modifier-partial`.

- **In the block band.** Chrome applies a header rule only when the request was not blocked, and only above every matching `allow` and `allowAllRequests` rule. So a site on the allowlist, and a page a `@@…$document` exception covers, get no injected policy. Neither does a frame that any exception of the lists matches, which is less than uBO injects there.
- **Whose site `domain=` is.** For a page it is the page itself (`requestDomains`, and a party option says nothing); for a frame it is the document that embeds it (`initiatorDomains`). A filter scoped by `domain=` with no URL is therefore two rules. `$inline-script` is about the document the scripts are in, page or frame. A filter with both `domain=` and `to=` is written for frames only: for a page both name the same thing, and DNR has one list for it.
- **Exceptions narrow, they never allow.** `@@…$csp` as an `allow` rule would switch off blocking where the list asked for no injected policy. It is applied at build time instead, across lists, by taking what it names out of the rules it can meet: hosts into `excludedRequestDomains`, embedding sites into `excludedInitiatorDomains`. DNR cannot leave out a path, so `@@||google.com/recaptcha/$csp,subdocument` leaves out the host; the skip log says which exceptions were widened (2 of the 5 in the lists), applied for only some of their sites, or met no rule (2). Which lists are switched on is not known at build time: an exception from a list that is off still applies.
- **Not counted.** Header rules are numbered from 2,000,000 and the statistics show a match as `modify`; the badge counts blocked requests only.
- **What it replaced.** `inline-script` used to be dropped from its line and the rest shipped: `||au.ign.com^$inline-script` was a block of every request to that host, and `@@||host^$inline-script` an allow of every one. The user-filter compiler still reads the option that way (`tests/fixtures/filter-vectors.mjs` pins the difference).
- **Refused.** A policy that names `report-uri` or `report-to`; a filter with no pattern and no site, which would be a policy for every document; and `$permissions=` altogether. A browser reads all the `Permissions-Policy` lines of a response as one dictionary in which the last member wins, so an appended `camera=*` would relax a site's own `camera=()`, and an appended value it cannot parse drops the site's header with it. No filter in the lists uses the option (one exception does, and is skipped under `permissions-modifier`).

Not verified in a browser: that an appended policy is enforced beside the site's own (`sandbox` included), that an allowlisted site gets none, and the frame half of a `domain=` filter. The release checklist has the steps.

### What the worker asks of Chrome

Four flags, all off in this release (`FEATURE_DEFAULTS` in the service worker). None changes what is blocked.

| flag | off | on |
|---|---|---|
| `quietStats` | every blocked request sets the badge text and colour, writes every tab's counters to `storage.session` and broadcasts to the logger: 400 calls for 100 requests | the badge at the start and end of a burst, one `storage.session` write, and no broadcast unless the Live Logger is open: 3 calls |
| `privacyApplyOnChange` | every worker start writes the three `chrome.privacy` controls | a control is written when it differs from what this browser session last got Chrome to accept; a start on an unchanged profile makes no `privacy` call |
| `userFiltersOneUpdate` | saving My Filters removes every user rule, then adds fifty at a time | one `updateDynamicRules` call, which Chrome applies whole or not at all |
| `injectByDocument` | a scriptlet injection names the frame | it names the document that asked, so one that loses a race with a reload or a navigation is refused instead of landing in the next page |

With `quietStats` the worker paces itself at a quarter of a second. A worker Chrome stops for being idle has written everything; one that is stopped abruptly loses the counts of the last quarter second at most. The options page tells the worker when the logger is open and answers every event it is sent; the first event nobody answers ends the subscription.

Two of these keep a record in `storage.session` (who is reading the logger; what the privacy controls were last told). A record is believed only while the flag has been on since it was written: the value each flag had at the last worker start is kept under `flagsSeen`, and a start that finds it switched removes the record first.

With no flag set, a worker start on an unchanged profile makes 18 Chrome calls, down from 24: the stored filter, the settings, the enabled rulesets and the dynamic rules are each read once. One thing moved for everyone: which way a settings change is applied is decided by two keys of storage, `featureFlags` and `flagsSeen`, so a change that arrives before the worker's start has read them reads them itself, in one call, and is applied then. It does not wait for the start, which after an install or an update may be rebuilding the index for seconds. Such a change makes as many Chrome calls as it did (eight): that read stands where a second read of the settings was, and the other calls and their arguments are the same.

### MV3 Rule Limits
| Type | Limit | Our Usage |
|---|---|---|
| Static rulesets | 50 enabled max | 16 declared / 8 enabled in the manifest / 16 requested at runtime |
| Static rules | 30,000 guaranteed | 25,000+ rules across all 16 declared rulesets; 25,000+ in the 8 the manifest enables (a rule counts once, however many hosts it names) |
| Dynamic rules | 30,000 (Chrome 121+) | User rules + allowlist |
| Regex rules | 1,000 per type | Minimal |

## Development

### Prerequisites
- Node.js 24+
- Chrome 130+ (the first to serve the `$redirect=` stand-ins at a per-session id only; MAIN-world scriptlets need less)

### Quick Start

```bash
# Install dependencies
npm install

# Build the Rust core (wasm-pack; needed by the SW, the content engine
# and the production rule build)
npm run build:wasm

# Generate sample rules (no network, for local dev)
npm run build:sample-rules

# Build the extension
npm run build:ext

# Or watch mode during development
npm run dev
```

### Full Build (compiles the vendored filter lists)

`npm run build:rules` does **not** touch the network. It compiles the
fully-expanded list snapshots committed under `scripts/filter-lists/`, after
verifying each one against `scripts/filter-lists.lock.json`.

It also needs the Rust parser, and refuses to run without it — "Rust parser
unavailable — run `npm run build:wasm` before `npm run build:rules`". It used
to warn once and carry on with a JS extraction fallback, which produced a
different `filter-sources.json` from the one CI produces: two developers could
ship different cosmetic bundles from the same snapshots. Only `--sample` is
exempt.

```bash
# Build the Rust core first — the production rule build requires it.
npm run build:wasm

# Compile EasyList, EasyPrivacy, uBO filters, … to DNR rulesets. Offline.
# Output is staged and only swapped into rules/ on success — as one directory
# rename — so a failed build never destroys or half-replaces the previous
# good rulesets.
npm run build:rules

# Then build extension
npm run build:ext
```

#### Refreshing the upstream lists

Upstream rotates constantly: measured, **6 of 8 lists changed within ~48 h** of
a lock refresh (that was before `ubo-quick-fixes`; there are nine lists now).
When the build fetched at build time, any list rotating between `git tag` and
the CI build failed SRI and killed the release — a success window of minutes.
Fetching is now a separate, deliberate step whose output is reviewed and
committed:

```bash
# 1. Fetch upstream, expand every !#include, and write BOTH the snapshots and
#    the SRI lock from the same bytes (they can never disagree).
npm run refresh:lists

# 2. Review what actually changed. This is the one moment upstream content
#    enters the repo, and it is a plain text diff.
git diff --stat scripts/filter-lists/
git diff scripts/filter-lists/ubo-unbreak.txt

# 3. Recompile and run the gates.
npm run build:rules && npm test

# 4. Commit the snapshots and the lock together.
git add scripts/filter-lists scripts/filter-lists.lock.json
```

A missing snapshot, or a snapshot whose hash does not match the lock, fails the
build with the command to run. Nothing falls back to the network.

#### What ships, and what refreshes afterwards

A release carries two compiled things: the **static DNR rulesets** under
`rules/`, and `rules/filter-sources.json` — a packaged snapshot of every
list's cosmetic and scriptlet rules, stamped with the time it was built. Both
are compiled from the vendored snapshots, so both are as old as the release.

Beside the snapshot the build writes `rules/filter-sources.version.json`, the
SHA-256 and size of the snapshot. The service worker reads that small record
to learn whether the packaged lists changed, and so does not have to parse and
hash 7 MB on every start. The two files must come from the same build (a test
checks it, locally and in the build workflow): run `npm run build:rules`, never
copy one of them alone. If the record is missing or cannot be read, the worker
takes the same digest from the snapshot's bytes and arrives at the same
version, at about 20 ms a start; if the snapshot cannot be read either, that
worker life has no version and rebuilds nothing.

After install the service worker refreshes the nine lists in
`REMOTE_FILTER_LISTS` over the network and stores the result in IndexedDB.
**Only the cosmetic and scriptlet halves travel that path.** Network rules are
static DNR, and static rules can only change when the extension updates — so a
new *block* reaches users on a release, while a new hide or scriptlet reaches
them on the next refresh.

The refresh runs off a `chrome.alarms` alarm whose cadence is gated on the
`refreshCadenceV2` feature flag (`FEATURE_DEFAULTS` in the service worker
records which way it is set in this build):

| | flag off | flag on |
|---|---|---|
| First refresh on a profile that has never checked | a full interval (24 h) after the alarm is created | within a minute |
| Alarm period | fixed 24 h (`CONFIG.FILTER_UPDATE_INTERVAL_MINUTES`) | the shortest `! Expires:` among the stored lists |
| Per-list skip | none — every list is fetched every time | a list inside its own `! Expires:` window is skipped |
| After an extension update | every stored list is overwritten with the packaged snapshot | the fresher of (stored copy, packaged snapshot) wins per list, and a refresh is re-armed for +1 min |

Declared `Expires` values are clamped to **2 h–24 h**
(`CONFIG.FILTER_EXPIRES_FLOOR_MINUTES` … `CONFIG.FILTER_UPDATE_INTERVAL_MINUTES`),
so a list asking for 1 hour does not hammer its mirror and one asking for 7
days still gets checked daily. The options page's "Update All" ignores the
windows and fetches everything.

#### `ubo-quick-fixes` is the volatile one — a deliberate trade-off

`scripts/filter-lists/ubo-quick-fixes.txt` is a snapshot of uAssets'
[`quick-fixes.txt`](https://github.com/uBlockOrigin/uAssets/blob/master/filters/quick-fixes.txt),
which declares:

```
! Expires: 8 hours
```

That is **by far the shortest expiry of anything we carry** — the other eight
snapshots declare 12 h (malware), 4 days (EasyList, EasyPrivacy), 5 days
(badware, uBO filters, uBO unbreak) and 7 days (uBO annoyances, uBO cookie
notices). quick-fixes.txt is where uBO lands its *same-day*
counter-moves, and it is the only place uBO's modern YouTube machinery lives
(`json-prune-fetch-response` / `json-prune-xhr-response` on `/youtubei/v1/player`,
`trusted-json-edit-xhr-request` request shaping, `trusted-prevent-dom-bypass`);
none of it is in `filters.txt`, which we ingest as `ubo-filters`.

The consequence of vendoring it is real and is stated here rather than left
implicit: **a snapshot of this list goes stale within a working day, and its
static DNR rules only reach users on a release.** We accept that because:

- The alternative — fetching at build time — did not merely go stale, it broke
  releases outright (see above). Staleness degrades; a failed SRI check ships
  nothing at all.
- Its network rules are a minority of the list: at the last refresh, 60 of its
  463 lines are network filters against 228 cosmetic/scriptlet ones. Almost
  everything that matters is cosmetic/scriptlet, and **those are re-fetched by
  the service worker** — `ubo-quick-fixes` is registered in
  `REMOTE_FILTER_LISTS`, so a fresh YouTube counter-move reaches installed
  users without a release, on the cadence tabulated above.
- `npm run refresh:lists` immediately before tagging keeps the snapshot within
  hours of upstream, and the diff is small enough to actually read.

If YouTube breaks and the fix is known to be in quick-fixes.txt, the response is
`npm run refresh:lists && npm run build:rules` and a release — not a build-time
fetch.

The list is treated as **trusted** (`TRUSTED_FILTER_LIST_IDS` in the service
worker): it is a `ublock-*` list, matching uBO's own `trustedListPrefixes:
'ublock-'` gate, and its YouTube rules depend on `trusted-replace-*`,
`trusted-json-edit-*` and `trusted-rpnt`, which are trust-gated.

### Load in Chrome

1. Navigate to `chrome://extensions/`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select the `nullify/` root directory (not `dist/`)

## Release & Versioning

To release a new version, use the automated bump script. This will update `package.json`, `manifest.json`, and `package-lock.json`, commit the changes, and create a git tag.

```bash
# Bump a patch version (1.0.0 -> 1.0.1)
npm run version:bump patch

# Bump a minor version (1.0.0 -> 1.1.0)
npm run version:bump minor

# Bump a major version (1.0.0 -> 2.0.0)
npm run version:bump major

# Sync local branch and tags to GitHub
git push origin main --follow-tags
```

### Project Scripts

| Script | Description |
|---|---|
| `npm run build` | Full build (Rust core + compile rules + webpack) |
| `npm run build:rules` | Compile the vendored lists to DNR rulesets (offline, SRI-verified) |
| `npm run refresh:lists` | Fetch upstream and rewrite `scripts/filter-lists/` + the SRI lock (review and commit the diff) |
| `npm run build:sample-rules` | Generate minimal rules for local testing |
| `npm run build:ext` | Webpack bundle only |
| `npm run build:wasm` | Build the Rust core with `wasm-pack` into `src/shared/wasm/` |
| `npm run dev` | Rust core + sample rules, then webpack watch mode |
| `npm run perf:baseline` | Measure what the extension costs: bundle bytes, Chrome calls and storage reads per frame and per worker start, reply sizes (see `scripts/perf/README.md`) |
| `npm run perf:diff` | Compare two such runs and print what moved beyond noise |

Counts and bytes from the harness are exact and `tests/perf-budget.test.mjs`
puts ceilings on them in `npm test`. Its timings are Node timings against test
stubs: they rank costs, they are not what Chrome pays.

## Filter Syntax Support

This extension uses the standard **ABP/EasyList filter syntax** with uBlock Origin extensions:

### Network Rules
```
||ads.example.com^                    # Block domain
||ads.example.com^$script,image       # Block specific resource types
||ads.example.com^$third-party        # Block only third-party requests
@@||safe.example.com^                 # Exception (allow)
||example.com^$redirect=1x1.gif       # Answer with a transparent pixel
||example.com^$removeparam=utm_source # Strip query parameter
```

### Cosmetic Rules
```
##.ad-banner                          # Generic element hiding
example.com##.sidebar-ad             # Domain-specific hiding
example.com#@#.false-positive        # Exception
##[class*="advertisement"]           # Attribute selector
##.ads:upward(2)                     # Procedural: hide grandparent
##.ad-container:has(.ad-slot)        # Procedural: :has()
```

### Scriptlet Rules
```
example.com##+js(abort-on-property-read, _sp_)
example.com##+js(set-constant, adblockEnabled, false)
example.com##+js(json-prune, data.ads data.tracking)
example.com##+js(prevent-fetch, /analytics/)
```

## MV3 Limitations vs uBlock Origin

| Feature | uBlock Origin (MV2) | Nullify | Notes |
|---|---|---|---|
| Network blocking | ✅ Full webRequest | ✅ DNR | ~95% parity |
| Cosmetic filtering | ✅ Full + procedural | ✅ CSS + JS procedural | Minor gaps |
| Scriptlets | ✅ | ✅ 92 names / 48 implementations | A rule naming one we do not have resolves to nothing |
| Dynamic filtering matrix | ✅ | ❌ | Core MV2 feature |
| CNAME uncloaking | ✅ | ❌ | DNS-level, MV3 impossible |
| Response inspection | ✅ | ❌ | No body access in MV3 |
| Rule count | 100K+ | 30K static + 30K dynamic | Per-Chrome limits |

### `$all` blocks the navigation, not just the page's requests

`||host^$all` compiles to a DNR block over every resource type **including
`main_frame`**, on every list that carries it — which is what the option means
in uBO. In the vendored snapshots that is 1,385 rules on the badware list
(`anti-adblock`, covering 1,353 hosts) and 7,748 on the malware list, almost
all of the latter URL-specific rather than whole-host.

So a host on the badware list does not load with its subresources stripped:
**the navigation to it is blocked** and Chrome shows its own error page. That
is the intent — those two lists exist to stop the user reaching the host at
all — but it is the one place a filter list changes what typing a URL does.
The malware list has done this for several releases; the badware list has
since v4.9.0. Allowlisting the site turns it off, as with any other rule.

### Genuinely impossible under MV3

Not "not yet" — no MV3 API expresses these, so they are not on a roadmap:

- **Dynamic filtering matrix** — uBO's per-site rule grid needs blocking `webRequest`.
- **CNAME uncloaking** — needs DNS resolution; DNR matches the URL as written.
- **`$replace=`, HTML filtering (`##^`), any response-body inspection** — MV3 never hands an extension a response body.
- **`$ipaddress=`** — DNR conditions match URLs, not resolved addresses.
- **Exact `$strict1p` / `$strict3p`** — DNR's `domainType` compares registrable domains, so `a.example.com` → `b.example.com` is first-party to it either way.
- **True `$popup` semantics** — DNR has no window-open signal. `$popup` is approximated by a `main_frame` block on the popped URL, which also blocks a deliberate navigation to it.
- **`$urlskip=`** beyond what a DNR `regexSubstitution` can express safely.

Filters using these are dropped at compile time rather than shipped with the
modifier stripped: a half-understood rule blocks more than its author wrote.

## License

MIT
