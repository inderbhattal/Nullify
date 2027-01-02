# Nullify — Release Checklist

Sign-off required before tagging any release. Some user journeys cannot
be automated reliably (live YouTube, banking sites, anti-adblock pages),
so they live here.

The release branch is gated on a copy of this file with every box ticked
and the operator's name + date filled in.

---

**Release version:** vX.Y.Z
**Operator:** _________________
**Date:** ____________________

---

## Flags this release adds — all eight ship off

Nothing below changes for a user until a flag is stored. Each has a flag-on
run in the section named; the flag-off run is the rest of this checklist.
A flag is stored from the service-worker console (`NAME` is the flag):

```js
const { featureFlags = {} } = await chrome.storage.local.get('featureFlags');
await chrome.storage.local.set({ featureFlags: { ...featureFlags, NAME: true } });
chrome.runtime.reload();
```

| flag | what it changes | where its steps are |
|---|---|---|
| `docStartScriptlets` | scriptlets are handed to a top-level document at `document_start` through a registered boot and, where user scripts are allowed, through scriptlet tables | Anti-adblock walls |
| `shieldHostNewScriptlets` | the five new call-intercepting scriptlets are dispatched on the YouTube shield's hosts too | Anti-adblock walls, "Shield hosts" |
| `declarativeStyleRules` | plain `:style()` rules go into the worker's style sheet | Cosmetic flags |
| `attributeHides` | the procedural engine hides by a per-document attribute | Cosmetic flags |
| `quietStats` | the badge, the session copy of the counters and the logger are paced | Worker flags |
| `privacyApplyOnChange` | the `chrome.privacy` controls are written on change only | Worker flags |
| `userFiltersOneUpdate` | the user's network rules are replaced in one call | Worker flags |
| `injectByDocument` | a scriptlet injection names the document, not the frame | Worker flags |

- [ ] **Flags unset is the release.** With no flag stored, run the whole
      checklist once before any flag-on run, and record the flag-off
      result of every step that has both.
- [ ] Each flag-on run is made with that flag alone, then once with all
      eight on together: YouTube section, the detector fixture, ten minutes
      of ordinary browsing, then `GET_ERROR_REPORT` from the options page's
      console shows no new entry.

## Pre-flight

- [ ] `npm test` passes locally
- [ ] `npm run lint` passes locally
- [ ] CI green on the tagged commit (test.yml + build.yml)
- [ ] `docs/REVIEW-2026-09.md` and `docs/IMPLEMENTATION.md` reviewed for any
      newly-applicable items since the last release
- [ ] No P0 from `docs/REVIEW-2026-09.md` §3 regressed in this cycle
- [ ] Every item this release claims from `docs/REMEDIATION-2026-09.md` is
      landed, and the ones it does not claim are still listed there
- [ ] `CHROME_MAJOR_FALLBACK` in `src/shared/personas.js` bumped to the
      current stable Chrome major. It is the persona reported when the
      browser's own version cannot be read, so a stale value is a
      fingerprint that says "this profile is not what it claims".
- [ ] *(once the PSL vendoring lands)* `scripts/psl-source/public_suffix_list.dat`
      refreshed if it is more than a quarter old — check the date in its
      header line, then regenerate with `node scripts/generate-psl.mjs`. It
      is the one vendored input with no SRI lock behind it.

## Manual smoke — fresh install

> Use a fresh Chrome profile (or `chrome://settings/resetProfileSettings`).
> Load the unpacked extension from the build artifact ZIP, NOT from the
> dev `dist/` directory.

- [ ] Extension loads without errors in `chrome://extensions` inspector
- [ ] Service worker reaches "active" state within 5 s of install
- [ ] Popup opens and shows a non-zero blocked count after 30 s of
      browsing five reference sites:
      - [ ] cnn.com
      - [ ] nytimes.com
      - [ ] twitch.tv
      - [ ] youtube.com
      - [ ] gmail.com
- [ ] Compare each site against the screenshot baselines in
      `docs/baselines/` (if any). Note visible regressions:
      _______________________________________________________________

## Static rulesets — merged host rules

The build names bare `||host^` filters in shared `requestDomains` rules, up
to 10,000 hosts to a rule. That is tested against the lists, and against a
model of Chrome's matching, but never against Chrome. All of this runs in the
service-worker console (chrome://extensions → Nullify → "service worker").
Start with this, which finds its own examples in whatever was built:

```js
const sets = chrome.runtime.getManifest().declarative_net_request.rule_resources;
const rules = (await Promise.all(sets.map(async (s) =>
  (await (await fetch(chrome.runtime.getURL(s.path))).json()).map((r) => ({ ...r, set: s.id }))))).flat();
const named = (r, type) => r.action.type === type && r.condition.requestDomains
  && !r.condition.urlFilter && !r.condition.regexFilter;
const only = (r, ...keys) => Object.keys(r.condition).every((k) => keys.includes(k));
// A merged block with no other condition, and the first host in it that no
// other rule names, so that this rule is the one Chrome answers with. (A
// site-wide stand-in names the same hosts for its own sites only, which is
// what `initiatorDomains` on it says; it has a step of its own below.)
const merged = rules.find((r) => named(r, 'block') && only(r, 'requestDomains') && r.condition.requestDomains.length > 100);
const elsewhere = new Set(rules.filter((r) => r !== merged && !r.condition.initiatorDomains).flatMap((r) => r.condition.requestDomains ?? []));
const host = merged.condition.requestDomains.find((h) => !h.split('.').some((_, i, parts) => elsewhere.has(parts.slice(i).join('.'))));
// A host that kept a rule of its own: an address.
const address = rules.find((r) => /^\|\|\d+\.\d+\.\d+\.\d+\^$/.test(r.condition.urlFilter ?? ''));
// A bare host exception written against a merged host.
const blocked = new Set(rules.filter((r) => named(r, 'block') && only(r, 'requestDomains')).flatMap((r) => r.condition.requestDomains));
const under = (h) => h.split('.').some((_, i, parts) => blocked.has(parts.slice(i).join('.')));
const exception = rules.find((r) => named(r, 'allow') && only(r, 'requestDomains', 'resourceTypes', 'initiatorDomains')
  && r.condition.requestDomains.some(under));
// What Chrome says of a request, as far as the static rulesets go: the rules
// of theirs it names, whether `rule` is one of them, and what the first of
// them does ('block', 'allow', …; 'none' when it names none). The worker has
// dynamic rules of its own on a default profile (header rules at priority 100
// on every page, frame and third-party script). Chrome names those too, ahead
// of any static header rule and where no static rule matches; they are left
// out here, because these steps are about the static rulesets. (Chrome keeps
// ids that start with `_` for its own: `_dynamic`, `_session`.)
const ask = async (url, type = 'script', initiator = 'https://example.com') =>
  (await chrome.declarativeNetRequest.testMatchOutcome({ url, type, initiator })).matchedRules
    .filter((m) => !m.rulesetId.startsWith('_'));
const by = async (rule, ...request) =>
  (await ask(...request)).some((m) => m.rulesetId === rule.set && m.ruleId === rule.id);
const verdict = async (...request) => {
  const [m] = await ask(...request);
  return m ? rules.find((r) => r.set === m.rulesetId && r.id === m.ruleId).action.type : 'none';
};
({ merged: [merged.set, merged.id, host], address: address?.condition.urlFilter, exception: exception?.condition });
```

`testMatchOutcome` exists on unpacked installs only. The steps that ask it
end in a list, and **every entry of every list should be `true`**. For a
`false`, run `await ask(…)` with that line's URL to see the static rule
Chrome names instead, and `chrome.declarativeNetRequest.testMatchOutcome`
itself for its whole answer, dynamic rules included.
(`tests/release-checklist.test.mjs` runs these same snippets against the
built rules, the dynamic rules a default profile has, and a model of Chrome's
matching, so a step that could not pass is found before anybody opens a
browser.)

- [ ] **Every ruleset loaded.** chrome://extensions shows no "Errors"
      button for Nullify, and no warning naming a rule id or a rules file.
      `(await chrome.declarativeNetRequest.getEnabledRulesets()).sort()`
      lists all 16 ids. A ruleset Chrome could not index is missing here.
- [ ] **Chrome counts what the build counts.** For `easylist`,
      `easyprivacy` and `anti-adblock` in turn:

      ```js
      const id = 'easylist';
      const before = await chrome.declarativeNetRequest.getAvailableStaticRuleCount();
      await chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: [id] });
      const freed = (await chrome.declarativeNetRequest.getAvailableStaticRuleCount()) - before;
      await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: [id] });
      freed;
      ```

      `freed` is that ruleset's number in `rules/ruleset-counts.json`. A
      smaller number means Chrome dropped rules from the file: stop, that
      is a release blocker. Note the three numbers.
- [ ] **A merged host is blocked the way its filter was.**

      ```js
      [
        await by(merged, `https://${host}/a.js`),
        await by(merged, `https://cdn.${host}:8443/a.js`),        // a subdomain, any port
        !(await by(merged, `https://${host}.example.org/a.js`)),  // another host that begins with the name
        !(await by(merged, `https://not${host}/a.js`)),           // another host that ends with it
      ];
      ```
- [ ] **The root dot, which is the one thing that changed.** Chromium takes
      a trailing dot off the host before it matches `requestDomains`, so a
      merged host is also blocked as `host.`; `||host^` was not. Confirm it,
      and that a host which kept its own rule is blocked as before:

      ```js
      const ip = address.condition.urlFilter.slice(2, -1);
      [
        await by(merged, `https://${host}./a.js`),
        await verdict(`https://${ip}/a.js`) === 'block',
      ];
      ```

      If the first entry is `false`, Chrome differs from Chromium's own
      tests: note the Chrome version. Nothing breaks, but the README and
      `scripts/build-rules.mjs` say otherwise and want correcting.
- [ ] **A listed address is blocked as a host, and only as one.** The
      malware list writes an address alone on a line; it compiled to text
      looked for anywhere in a URL, and is now `||address^`. The address is
      taken from the malware ruleset, whose rules reach a navigation (the
      `address` above is an ad list's, and does not):

      ```js
      const listed = rules.find((r) => r.set === 'malware' && /^\|\|\d+\.\d+\.\d+\.\d+\^$/.test(r.condition.urlFilter ?? ''));
      const addr = listed.condition.urlFilter.slice(2, -1);
      [
        await by(listed, `https://${addr}/`, 'main_frame'),
        await by(listed, `https://${addr}:8443/x.exe`, 'main_frame'),              // any port
        !(await by(listed, `https://example.org/log/${addr}.txt`, 'main_frame')),  // an address in a path is not that address
        !(await by(listed, `https://example.org/?ip=${addr}`)),                    // nor in a query
      ];
      ```

      A `false` in the last two is the old reading: the build that made
      these rulesets predates the change.
- [ ] **An excepted host stays excepted in that spelling.** Bare host
      exceptions are written as `requestDomains` rules for this reason:

      ```js
      const site = exception.condition.requestDomains.find(under);
      const type = exception.condition.resourceTypes?.[0] ?? 'script';
      const from = `https://${exception.condition.initiatorDomains?.[0] ?? 'example.com'}`;
      [
        (await verdict(`https://${site}/a`, type, from)).startsWith('allow'),
        (await verdict(`https://${site}./a`, type, from)).startsWith('allow'),
      ];
      ```

      A `false` in the second entry is a bug in this release: an excepted
      host is being blocked.
- [ ] **A site-wide stand-in answers a blocked script on its sites, and
      nowhere else.** `*$script,redirect-rule=noopjs,domain=…` filters are
      joined, in every ruleset file, to the hosts that file blocks
      outright: redirect rules with up to 10,000 `requestDomains` and a
      list of some 430 sites. Chrome has never indexed one. (The hosts a
      `$redirect=` stand-in of another kind is anchored on are left out of
      them, so `host` may be one no such rule names: the snippet looks.)

      ```js
      const standIn = rules.find((r) => r.action.type === 'redirect' && r.priority === 2 && !r.condition.domainType
        && r.condition.initiatorDomains?.length > 100
        && (r.condition.requestDomains ?? []).some((d) => host === d || host.endsWith(`.${d}`)));
      const joined = `https://${standIn.condition.initiatorDomains[0]}`;
      [
        standIn.set === merged.set,                                                // in the file of the block it stands on
        await by(standIn, `https://${host}/a.js`, 'script', joined),                // a blocked script, on a joined site
        await by(standIn, `https://cdn.${host}:8443/a.js`, 'script', `${joined}/a/page`),
        await by(merged, `https://${host}/a.gif`, 'image', joined),                 // not a script: blocked, as before
        await by(merged, `https://${host}/a.js`),                                   // not a joined site: blocked, as before
        await verdict('https://not-in-any-list.example.org/a.js', 'script', joined) === 'none',  // nothing blocks it: left alone
      ];
      ```

      A `false` in the second or third entry with the rest `true` means
      Chrome did not take the rule: look for a warning that names its id
      (`standIn.id`) on chrome://extensions, and note the Chrome version.
      Then open `joined` in a tab with DevTools → Network: a blocked ad
      script there ends as a redirect to `chrome-extension://…/noop.js`
      (status 307) instead of `(blocked:other)`, and the page's own
      "ad blocker detected" check, if it has one, does not fire.
- [ ] **A stand-in of its own keeps its request on a joined site.** The
      join is level with every unranked `$redirect=` stand-in, and Chrome
      gives such a tie to the rule without a `urlFilter`. The build keeps
      the join clear of them; this asks Chrome:

      ```js
      const shimFor = (pattern) => rules.find((r) => r.action.type === 'redirect' && r.priority === 2 && r.condition.urlFilter === pattern);
      const chartbeat = shimFor('||static.chartbeat.com/js/chartbeat.js');
      const prebid = shimFor('/prebid-ads.js');
      const shield = rules.find((r) => r.action.type === 'redirect' && r.priority === 3 && r.condition.urlFilter === '/prebid-ads.js'
        && r.condition.initiatorDomains?.length > 100);
      [
        await by(chartbeat, 'https://static.chartbeat.com/js/chartbeat.js', 'script', joined),   // chartbeat.js, not noop.js
        !(await by(standIn, 'https://static.chartbeat.com/js/chartbeat.js', 'script', joined)),
        await by(shield, `https://${host}/js/prebid-ads.js`, 'script', joined),                   // a path stand-in on a blocked host
        await by(prebid, `https://${host}/js/prebid-ads.js`),                                     // and as it was on any other site
      ];
      ```

      If `chartbeat` or `prebid` is undefined the lists dropped that
      filter: take another `redirect` rule of priority 2 that serves
      something other than `noop.js`.
- [ ] **With site access withheld, a stand-in is not a block.** Known, and
      in the README; this is to see it once. chrome://extensions → Nullify
      → Details → Site access → "On click". A redirect needs access to the
      page and to the URL; without it Chrome drops the redirect and does
      not fall back to the block under it. Open `joined` in a tab without
      clicking the extension: in DevTools → Network a script from `host`
      loads, where on a site that is not joined it is `(blocked:other)`.
      That is every `$redirect=` stand-in since they were introduced, and
      with this release the hosts of the site-wide join on its sites. Set
      site access back to "On all sites" and confirm the same request ends
      at `noop.js` again.
- [ ] **A `$csp=` or `$inline-script` filter adds its policy and blocks
      nothing.** They are `modifyHeaders` rules that append a
      `Content-Security-Policy` to a page and its frames. One of them used
      to compile to a block of every request to `au.ign.com`:

      ```js
      const policy = rules.find((r) => r.action.type === 'modifyHeaders' && r.condition.urlFilter === '||au.ign.com^');
      const page = 'https://au.ign.com/';
      [
        await by(policy, page, 'main_frame'),                    // Chrome names the header rule for the page
        await verdict(page, 'main_frame') === 'modifyHeaders',   // and, of the static rules, none that blocks it
        await verdict('https://au.ign.com/a.js', 'script', page) === 'none',   // the host is not blocked
        policy.id >= 2000000,                                    // the ids the badge does not count
        policy.action.responseHeaders[0].operation === 'append',
      ];
      ```

      If `policy` is undefined the list dropped that filter: take any of
      `rules.filter((r) => r.action.type === 'modifyHeaders')` on a site
      you are willing to open. Then load the page in a tab. DevTools →
      Network → the document → Response Headers shows one more
      `content-security-policy` with the value of
      `policy.action.responseHeaders[0].value`, beside the site's own; the
      console has "Refused to execute inline script" lines that name it;
      the badge does not count the page load, and Options → Logger lists
      the match as `modify`. Add the site to the allowlist and reload: the
      extra header is gone.
- [ ] **Load time.** With DevTools open on the worker, time a full cycle
      and note it beside the previous release's figure:

      ```js
      const ids = await chrome.declarativeNetRequest.getEnabledRulesets();
      const t0 = performance.now();
      await chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: ids });
      await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: ids });
      Math.round(performance.now() - t0);
      ```

      Also note how long chrome://extensions takes to finish "Reload" on
      the extension: that is when Chrome reads and indexes the JSON.
- [ ] **Blocking still counts.** Browse cnn.com for 30 s: the popup's
      blocked count rises as before, and the logger (Options → Logger)
      shows `easylist#<id>` entries. A merged rule reports one id for all
      of its hosts, so the id no longer identifies a filter. A match from
      `anti-adblock` or `ubo-unbreak` with an id below 1,000,000 is now
      shown, and counted, as the block it is (both used to be listed as
      allows whatever the rule did).

## YouTube — the high-blast-radius journey

These are the scenarios the unit harness cannot reach.

- [ ] **Cold:** open https://www.youtube.com/watch?v=<short ad-bearing
      video>. Pre-roll ad does NOT play. Mid-roll skipped silently.
- [ ] **Allowlist add (live):** with the YT video tab open, click the
      popup's "Allow on this site" toggle. **Without reloading the
      page**, navigate to a new video. Ads now appear. (Catches the
      `b327340`/`3a35970`/`f9b4f39` regression class.)
- [ ] **Allowlist remove (live):** with allowlist on, toggle it off.
      **Without reloading**, navigate to a new video. Ads suppressed
      again.
- [ ] **Music subdomain:** allowlist `music.youtube.com` only. Confirm
      `www.youtube.com` ads are still blocked, `music.youtube.com` ads
      are allowed.
- [ ] **SW restart:** in `chrome://extensions`, click the service-worker
      "Inspect" link, then in DevTools → Application → Service Workers
      → click "stop". Within 30 s open a new YT tab; ads suppressed
      without manual extension reload.
- [ ] **Upgrade-in-place:** install vN-1 from the prior release ZIP,
      browse YT for a minute, then in `chrome://extensions` click
      "Reload" on Nullify with the new vN unzipped (or load vN over the
      top via the button). YT continues blocking with no manual page
      refresh.

## Gmail — the cosmetic regression class (commit 9447103)

- [ ] Open mail.google.com. Inbox renders correctly; no missing message
      bodies, no missing left rail, no missing toolbar.
- [ ] Compose a new email. Compose pane renders correctly.
- [ ] Open a thread. Message body and reply box visible.

## Security lists — the navigation block

`$all` compiles to a block over every resource type *including*
`main_frame`, so a host on `anti-adblock` (uAssets' badware.txt) or on
`malware` does not load with its subresources stripped — the navigation
itself is refused. It is the one filter-list behavior that changes what
typing a URL does (README, "`$all` blocks the navigation", carries the
measured host counts), and no automated test exercises it against a real
Chrome. Both directions matter: the block must fire, and it must not fire
on anything else.

Pick a host from the build being shipped — the list rotates on every
`npm run refresh:lists`, so do not reuse last release's:

```bash
grep -m1 -oP '^\|\|\K[^/^*]+(?=\^\$all$)' scripts/filter-lists/anti-adblock.txt
```

- [ ] **The block fires:** type `http://<that host>/` in the address bar.
      Chrome shows its own error page (`ERR_BLOCKED_BY_CLIENT`) — not the
      site, not a partly-rendered page, and no download begins.
- [ ] **The allowlist still outranks it:** from the popup on that error
      page, allow the site and reload — it loads. Then remove it again.
      (`tests/build-artifacts.test.mjs` pins the priority band; this is the
      live half of it.)
- [ ] **No false positive:** with both lists enabled, `https://example.com/`
      and the five reference sites above still load normally. A block that
      fires too widely is worse than one that does not fire.
- [ ] **Malware list:** its entries are mostly URL-specific rather than
      whole-host, so check one *without navigating to it* — if the block had
      regressed, navigating would actually fetch the file. From the
      service-worker console, with a `||host/path^$all` URL taken from
      `scripts/filter-lists/malware.txt`:

          await chrome.declarativeNetRequest.testMatchOutcome({
            url: 'https://<that URL>',
            type: 'main_frame',
            initiator: 'https://example.com',
          })

      `matchedRules` is non-empty. (`testMatchOutcome` needs the
      `declarativeNetRequestFeedback` permission, which the manifest holds,
      and an unpacked load — which is how this smoke runs.)

## Anti-adblock walls

Not the list above: `anti-adblock` is an id kept for compatibility, its
source is badware.txt and the UI calls it "uBO Badware Risks". Walls that
demand you switch the blocker off are handled by the scriptlets —
`abort-on-property-read` and friends. Pick a target from the build:

```bash
grep -hoP '^[a-z0-9.-]+(?=##\+js\(aopr,)' scripts/filter-lists/*.txt | head -5
```

- [ ] Visit one of those domains. No "disable your ad blocker"
      interstitial; the page's own content renders.

A clean page there only says the site did not notice this time. What a site
*could* notice is measured by the detector fixture — a local page that runs
the checks anti-adblock scripts run and reports which of them would fire
(`tests/fixtures/detectors/README.md` explains each probe):

```bash
node scripts/serve-detectors.mjs   # loopback only; prints each page load's result
```

- [ ] Paste `tests/fixtures/detectors/user-filters.txt` into Options → My
      Filters and save. The lines are scoped to `detectors.localhost` and use
      no trusted scriptlet; without them half the probes have nothing to test.
- [ ] Open http://detectors.localhost:8787/ and its strict-CSP variant
      (`/csp/`, linked from the page). On each, `filters-active` names every
      trap — six, or five under `/csp/`, where the page's own policy refuses
      eval. If it names none, the filters did not apply and the rest of the
      run means nothing.
- [ ] **Must be `pass`.** Each of these was `detected` before it was
      fixed, so a regression shows here first:
      - `native-shape` — no hooked function prints anything but native
        code, on both variants;
      - `timer-id` — a suppressed timer still returns a number, on both
        variants;
      - `handover-answer` — nothing answers a greeting or a delivery the
        page forges in the extension's own document-start protocol, on
        both variants. With `docStartScriptlets` off there is nothing that
        could; it has to stay `pass` in the flag-on run below;
      - `web-accessible-files` — nothing in the package can be fetched by
        URL, on the no-CSP page (under `/csp/` the page's own policy can
        refuse the request first, and the probe says so). It takes the
        extension id from a stack trace when one leaks it; if it reports
        `skipped` for want of an id, add `?ext=<id>` and reload, because a
        skipped probe proves nothing. The `$redirect=` stand-ins are among
        the files it asks for: they are web-accessible, but declared
        `use_dynamic_url`, so at the extension's own id they must not
        answer. If one does, that key is not honoured by this Chrome:
        the manifest's floor is 130, the first version that honours it,
        so that is a finding. Note the version.
- [ ] **First run in a browser: record what each says.** These came with
      the `$redirect=` stand-ins (`web_accessible_resources/`), which were
      written and tested without one:
      - `stand-in-media` — must be `pass`, on both variants: the two clips
        play to their end and the three images decode. The clips were built
        by `scripts/generate-media-stubs.mjs` with no encoder at hand and
        checked by structure only; `detected` here means a player handed
        the stand-in sees it fail, and the summary says how.
      - `stand-in-url` — expected `detected` on the no-CSP page: the
        AdSense stand-in is served from the extension, and a page that
        wraps a DOM function before loading it reads that URL off the
        stack. The id in it should be a per-session one, not the id on
        chrome://extensions; note it, and whether other stand-ins are
        fetchable from it. Under `/csp/` it also tells whether an
        extension-served script loads at all beneath a strict page policy:
        `skipped` with "no ad script was answered" means it does not.
- [ ] **Expected to be `detected` for now.** Record the figures in the
      failure-mode log rather than failing the release on them, and move a
      probe up to the list above the day it turns `pass`:
      - `head-script-race` — scriptlets are injected after the page's first
        inline script (`docs/REVIEW-2026-09.md` §4.6). Note the worst
        "+N ms".
      - `new-globals` — the scriptlet bootstrap leaves `__nullifyBootKey`
        on `window`. It is gone on the `docStartScriptlets` path (the
        flag-on run below), which ships off in this release.
      - `stack-trace-url` — an error thrown from a hook can name the
        extension's own script.
      - `bait-scripts`, `bait-elements` — a blocked ad script fails to load
        and a bait element is hidden. That is the blocker working;
        `$redirect=` resources and `$generichide` exceptions exist to soften
        it on the sites that test for it (same review, §7.4).
      - `ad-scripts` — AdSense is answered with a stand-in on any site, so
        `adsbygoogle` must read `load` with its API present. GPT, IMA and
        Analytics are answered only on the sites the lists name, and this
        page is not one: those three still fail here.
      - `cross-realm-tostring` — inherent to Proxy-based hooks.
- [ ] **`docStartScriptlets`: the flag-off run.** Everything above is it.
      The flag ships off, and a profile that never stored it must make the
      same Chrome calls as the last release. In the service-worker console
      (chrome://extensions → Nullify → "service worker"),
      `await chrome.scripting.getRegisteredContentScripts()` lists
      `nullify-youtube-shield` and nothing else, and
      `await chrome.storage.local.get(['featureFlags', 'docStartRegistered'])`
      is empty.
- [ ] **`docStartScriptlets`: the flag-on run.** No UI writes the flag.
      In the same console:

      ```js
      const { featureFlags = {} } = await chrome.storage.local.get('featureFlags');
      await chrome.storage.local.set({ featureFlags: { ...featureFlags, docStartScriptlets: true } });
      chrome.runtime.reload();
      ```

      The worker reads flags when it starts, so nothing changes until it
      does; `chrome.runtime.reload()` restarts it at once (and closes this
      console — open it again). Without the reload the flag takes effect
      the next time Chrome starts the worker, some 30 s after its last
      event. Then:
  - [ ] `await chrome.scripting.getRegisteredContentScripts()` now also
        lists `nullify-scriptlet-boot` (`world: "MAIN"`) and
        `nullify-scriptlet-relay` (`world: "ISOLATED"`), both
        `document_start` and both with `allFrames: false`: this path
        serves top-level documents only. Note the order Chrome lists them
        in.
  - [ ] Reload both fixture pages. None of this path has run in a
        browser, so record each line:
      - `filters-active` — names every trap, as in the flag-off run. On
        `/csp/` this is also the answer to whether a registered
        MAIN-world script and an event hand-over work beneath a strict
        page policy. If it names none, the hand-over failed *and* the
        fallback did not cover it: stop, that is a release blocker.
      - `new-globals` — now `pass`: no `__nullifyBootKey`. If the key
        is still reported, the page was served by the fallback, which
        means the boot and the relay did not meet. Note which variant.
      - `handover-answer` — `pass`. `detected` means one side was
        still listening when the page's scripts ran; the summary says
        which.
      - `window-reuse` — not about Nullify: it says whether this Chrome
        keeps a frame's Window across its first same-origin load (`/`
        only; `/csp/` refuses frames and skips it). Record the line. It
        changes nothing in this release, which serves no frame on this
        path whatever the line says (next step). It is evidence for the
        release that looks at frames again: if anything "survived", a
        page can prepare a same-origin frame before a `document_start`
        script runs in it. The line has a second half that is about this
        release: click "Prepare a pop-up" on `/` (allow the pop-up). The
        page opens an empty window, writes to it, sets its `opener` to
        null and loads a document into it; after the reload the line says
        whether that pop-up kept what was written and whether its opener
        read null. Record it. The step "A pop-up that was prepared and
        disowned" below says what each outcome means for the flag.
      - `opener-reach` — not about Nullify either, and not automatic:
        on `/`, click "Watch a reload" and allow the pop-up. A second
        window reloads the page and watches the new document arrive; the
        line then says whether that window was in the document before its
        first script, and on which side of `document_start`. Record it.
        The step "A window that only holds a handle" below says what each
        outcome means for the flag.
      - `head-script-race` — depends on user scripts, see the next step.
        Without them it is still `detected`: the specs arrive with the
        worker's reply. Note the worst "+N ms" beside the flag-off figure;
        it should be smaller, and by how much is the result of this run.
      - `stack-trace-url` — note the file it names
        (`scriptlets-main.js` on this path).
  - [ ] Frames. The path serves top-level documents only. A frame's window
        can be reached by its parent, a sibling or any window of its origin
        before a `document_start` script runs in it, in more ways than a
        script can tell from inside, and a frame that is turned away after
        the fact gets its scriptlets later with the flag than without. So
        nothing is registered for frames, and the worker injects a frame
        when its content script asks: today's timing, unchanged. In the
        fixture's page console:
        `const f = document.createElement('iframe'); f.src = location.pathname; document.body.appendChild(f);`
        In that frame's console `'__nullifyBootKey' in window` is `true`
        and its table names every trap, while the top page's `new-globals`
        stays `pass`. The same for a frame under another origin: the
        fixture's server answers under any `*.localhost` name, so open
        http://other.localhost:8787/ (the same page, with none of the
        fixture's filters) and in its console
        `const a = document.createElement('iframe'); a.src = 'http://detectors.localhost:8787/'; document.body.appendChild(a);`
        The key is there too. DevTools → Sources → Page shows no
        `scriptlets-main.js` and no `scriptlet-relay.js` under either
        frame: no relay, no boot and no table runs in a frame at all.
  - [ ] A window that was opened. A top-level window whose opener is of
        its own origin could have been prepared by it, so it is left to the
        worker as a frame is. The relay (isolated world) and the tables
        (user-script world) are the ones that decide; the bundle's own
        check in the page's world is a second line. In the fixture's page
        console (allow the pop-up): `window.open(location.href)`. In the
        new window's console `'__nullifyBootKey' in window` is `true` and
        every trap is named. It is not served later than without the flag
        either: its content script tells the worker in its first message
        that no relay will take a hand-over there, so the worker injects
        at once. Compare the worst "+N ms" of its `head-script-race` with
        the flag-off figure for the same window: it should not be the
        larger one. Then
        `window.open(location.href, '_blank', 'noopener')`: that window has
        no opener, is served through the channel, and its `new-globals` is
        `pass`.
  - [ ] A pop-up that was prepared and disowned: the other side of the
        limit in the step "A window that only holds a handle", and like
        it not a check that can fail. `opener` is all a top-level window
        has to show that another window made it, and the window that made
        it can erase that: `const w = window.open(''); w.opener = null;`
        is a real disowning, and `opener` then reads null in every world,
        the relay's included. (An earlier version of this checklist
        expected the relay to see through it. It cannot.) What matters is
        what Chrome does with the Window the opener wrote to before it
        loaded a page into it. The probe's pop-up reads its own `opener` in
        the page's world only, so check the other world by hand once: in
        the fixture's page console run
        `const w = window.open(''); w.opener = null; w.location = location.href;`
        and in the new window's console switch the context from "top" to
        Nullify's content script: `window.opener` is `null` there as well.
        If it is not, the relay still sees the opener and this limit does
        not arise; note the version. Then read the second half of the
        `window-reuse` line:
      - "started with a fresh Window": what an opener writes to an empty
        pop-up does not survive the load. A disowned pop-up is then an
        ordinary fresh window, and serving it through the channel is
        right. Nothing follows for the flag.
      - "kept its Window … and its opener reads null": a page can hand the
        relay, the tables and the boot a window whose natives it has
        already replaced, with nothing to tell it from a fresh one. It can
        then answer in the boot's place and take the delivery, and that
        window runs no scriptlet and asks for no fallback. The flag does
        not go on by default until this path can tell such a window apart;
        no sign of it is known today that a `document_start` script can
        read and the opener cannot erase.
      - "its opener can still be read after being set to null": the
        disowning did not take in this Chrome, the window is left to the
        worker like any opened window, and this limit does not arise.
        Note the version.
      - "did not run", or "not asked for": the pop-up was blocked, or the
        button was not clicked.
  - [ ] A prepared window sees nothing of the document-start bundle. In a
        window that is left to the worker, `scriptlets-main.js` asks where
        it is and evaluates nothing else of itself: it hands no scriptlet
        name and no function to a builtin the opener may have replaced. In
        the fixture's page console (allow the pop-up):
        `const w = window.open(''); const set = w.Map.prototype.set; w.__seen = []; w.Map.prototype.set = function (...a) { w.__seen.push(new w.Error().stack); return set.apply(this, a); }; w.location = location.href;`
        When it has loaded, in its console
        `__seen.some((stack) => stack.includes('scriptlets-main.js'))` is
        `false`. Stacks that name `scriptlets-world.js` are expected: the
        worker's injection builds its table in the page's world, late, as
        it does without the flag. If `__seen` is not defined there, this
        Chrome gave the opened window a fresh Window for the load, and the
        step says nothing either way: note that.
  - [ ] A window that only holds a handle: a limit of this design, not a
        check that can fail. A window of the page's own origin that keeps a
        reference to the tab (a pop-up the page opened, which still has
        `opener` after the tab reloads) is in no frame tree, and nothing in
        the new document can tell that it exists. If its script runs
        between the new document's commit and `document_start`, it can
        listen for the fixed greeting on that document, cancel the relay's
        greeting, read the name in it and cancel the delivery: the relay is
        told "taken", no fallback is asked for, and the page runs without
        scriptlets. Nothing in the protocol closes that: whatever the boot
        can say through the document, a window with its hands on that
        document can say too. The same window can defeat the injected
        scriptlets of the flag-off path as well, by getting to what they
        hook before they do; what the flag adds is that it need not know
        what they hook. Read the `opener-reach` line:
      - "did not get into the reloaded document before its first script",
        or "got in after its root element existed": in this Chrome such a
        window is not ahead of a `document_start` script on a reload. The
        limit stays on paper for this kind of navigation; say so in the
        release notes of the build that turns the flag on.
      - "was in the reloaded document before it had a root element": the
        limit is real here. A site that wants to switch its scriptlets off
        can, by keeping a same-origin window open. Whether the flag may be
        turned on by default with that is a decision to take before it is,
        not after; the flag-off path is the fallback for a site that is
        found doing it (its pages can be left to the worker).
      - Skipped: the pop-up was blocked, or the button was not clicked.
  - [ ] The fallback. In the worker console run
        `await chrome.scripting.unregisterContentScripts({ ids: ['nullify-scriptlet-boot', 'nullify-scriptlet-relay'] })`
        and reload the fixture: `filters-active` still names every trap
        and `new-globals` reports the boot key again. `chrome.runtime.reload()`
        puts the pair back.
  - [ ] Back/forward cache. Open the fixture, follow a link away, press
        Back: in the page console `__probeSetConstant === true` on the
        restored page.
  - [ ] A tab open across a reload. With a fixture tab open, reload the
        extension from chrome://extensions, then reload the tab at once:
        every trap is named, whichever path served it.
  - [ ] Allowlist. Pause Nullify on `detectors.localhost` from the popup,
        reload: no trap is named, and `handover-answer` is `pass`.
        Resume, reload: every trap is back.
  - [ ] Prerender, if this Chrome prerenders the page (DevTools →
        Application → Speculative loads shows it). A page that is being
        prerendered is left to the worker, as a frame is: the worker tells
        a frame by the frame id Chrome gives it, and a prerendered
        document's is expected not to be the top one until it is
        activated. Activate the prerendered fixture: every trap is named,
        each once, and `'__nullifyBootKey' in window` is `true`. Note the
        result either way; nothing here could run it.
  - [ ] Run the YouTube section above again with the flag on.
  - [ ] `chrome.runtime.sendMessage({type:'GET_ERROR_REPORT'})` shows no
        `scriptlet:registration` entry.
- [ ] **`docStartScriptlets`: with and without user scripts.** The flag-on
      run has two halves. With user scripts allowed, the worker also
      registers scriptlet tables through `chrome.userScripts`, which hand a
      page its scriptlets at `document_start`; without, the run above is
      all there is. Options → Settings → About says which half you are in,
      and how to switch. Chrome 138 and later: chrome://extensions →
      Nullify → Details → "Allow User Scripts". Earlier versions: Developer
      mode, which an unpacked install already has, so only the first half
      can be run there. The switch takes effect when the extension next
      starts: `chrome.runtime.reload()`.
  - [ ] **Not allowed.** About reads "user scripts are not allowed".
        In the worker console `chrome.userScripts` is `undefined`.
        Reload both fixture pages and record:
      - `filters-active` — every trap, on both pages.
      - `head-script-race` — `detected`, on both pages.
      - `new-globals` — `pass`, on both pages.
      - `handover-answer` — `pass`, on both pages.
  - [ ] **Chrome 130 to 137 only: Developer mode switched off.** There the
        API is gated on Developer mode, and reading `chrome.userScripts`
        without it is documented to throw rather than to be `undefined`.
        Nothing here has run that. With the flag stored, switch Developer
        mode off on chrome://extensions and restart Chrome. About reads
        "user scripts are not allowed", and the fixture's lines are as in
        the step above. Switch Developer mode on again:
        `GET_ERROR_REPORT` shows no `scriptlet:registration` entry from
        the time it was off, and after `chrome.runtime.reload()` About
        shows the tables registered.
  - [ ] **Allowed.** About reads "user scripts are allowed, N tables
        registered"; with the fixture's lines in My Filters N is at least
        one, the user's table.
        `(await chrome.userScripts.getScripts({ ids: ['nullify-scriptlet-table-stamp'] }))[0].js[0].code`
        lists the table ids, and every id in it is registered with
        `world: "USER_SCRIPT"`, three `js` sources and the four YouTube
        patterns in `excludeMatches`. The tables run in the user-script
        world so that a page never holds one: a table carries rules for
        many hosts, the user's own for other sites among them. Reload both
        fixture pages and record:
      - `filters-active` — every trap, on both pages.
      - `head-script-race` — this is the probe the tables exist for. On
        `/` it should now be `pass`: every active trap in place before
        the first inline script. On `/csp/` it should be `pass` as well:
        Chrome documents the user-script world as exempt from the page's
        policy. `detected` there with `pass` on `/` means the table's
        delivery, an event on the document, did not reach the boot under
        that policy; note it.
      - `new-globals` — `pass`, on both pages. The table's hand-off
        (`__c7b1e09f`) lives in the user-script world, which the page
        cannot see, and only while its three sources run.
      - `handover-answer` — `pass`, on both pages: the boot now listens
        until the document's first mutation, so this is the run that shows
        it stops there.
  - [ ] Frame cost, allowed against not allowed. In DevTools → Performance,
        record a reload of the fixture in each half and note the time under
        "Evaluate script" before the first inline script
        (`scriptlets-main.js`, `scriptlet-relay.js`, and with tables the
        three table sources). Note the extension's and one tab's memory in
        Chrome's Task Manager before and after the tables are registered:
        with every list on they are about 66 user scripts, 2.4 MB of code
        and 27,100 match patterns (about 190 of those patterns are hosts
        that only an entity-scoped rule brings in), and what Chrome pays to hold and match
        them is not known. A frame on a table host also gets one more
        JavaScript world, the user-script world the table runs in: what
        that costs in time and memory per frame is not known either, and
        this is the step that measures it.
  - [ ] A rule change. Switch one filter list off in Options, read the
        record again: some table ids changed, most did not. Switch it back.
        Edit My Filters: only the `…-table-user-…` id changes.
  - [ ] An update. Reload the extension from chrome://extensions (Chrome
        clears user scripts on an update): About shows the tables
        registered again, and the fixture still passes `head-script-race`.
        Nothing waits for them any more: open the fixture in the same
        second as the reload, with every list on. It is served at once
        (every trap named; `head-script-race` may read `detected` on that
        one load); the tables follow, and the next reload passes it.
  - [ ] Pause Nullify on `detectors.localhost`: no trap is named and the
        record's tables all carry the host in `excludeMatches`. Resume.
        The popup answers when the pair is excluded there; the tables
        follow a moment later, so read their `excludeMatches` after the
        popup has closed, not in the same breath.
  - [ ] A worker stopped in the middle. Edit My Filters (add one scriptlet
        line for `detectors.localhost`) and, as soon as it is saved, stop
        the worker: chrome://serviceworker-internals → Stop. Open the
        fixture, which starts it again: the new trap is named, and once
        About shows the tables the record's `…-table-user-…` id is not the
        one from before the edit. `(await chrome.storage.local.get('docStartRegistered')).docStartRegistered`
        and the stamp carry the same `src` and `usr`.
  - [ ] A rule deleted while user scripts were off. Switch "Allow User
        Scripts" off, delete one of the fixture's scriptlet lines from My
        Filters, switch it on again and `chrome.runtime.reload()`. The
        `…-table-user-…` id in the record has changed, and on the fixture
        the deleted trap is no longer named: an old table must not keep a
        deleted rule running. Put the line back.
  - [ ] An allowlist entry that is no host. In Options add `192.168.1.300`
        to the allowlist, then pause Nullify on `detectors.localhost`:
        `GET_ERROR_REPORT` shows no `scriptlet:registration` entry, the
        pair and the tables carry `detectors.localhost` in
        `excludeMatches`, and no trap is named. Remove both entries.
- [ ] **`docStartScriptlets`: entity-scoped rules in the tables.** With the
      flag on and user scripts allowed:
  - [ ] An entity-scoped rule at `document_start`. Add
        `detectors.*##+js(set-constant, __probeEntity, true)` to My
        Filters beside the fixture's lines and save. The fixture's own
        lines name `detectors.localhost`, so the user's table carries
        the rule there. In DevTools → Sources → Event Listener
        Breakpoints tick Script → "Script First Statement", reload the
        fixture, and at the first stop inside the page's own first
        inline script evaluate `__probeEntity`: `true` with user scripts
        allowed, `undefined` without (the reply brings it later; it is
        `true` once the page has loaded either way). Then change the line
        to `detectors-elsewhere.*##+js(…)`: nothing names a host for that
        entity, the `…-table-user-…` id changes, and `__probeEntity`
        stays `undefined` on the fixture. Remove the line.
  - [ ] The same for a list rule, as far as the registrations show it. In
        the worker console:
        `(await chrome.userScripts.getScripts()).filter((s) => s.matches.includes('*://*.notebookcheck.net/*')).length`
        is 1. No scriptlet rule names that host: a rule scoped to
        `notebookcheck.*` is entered there because a cosmetic rule is
        scoped to it. (The call reads every table's code, megabytes of it;
        once, by hand, is fine.)
  - [ ] The compiler's number. The stamp
        (`(await chrome.userScripts.getScripts({ ids: ['nullify-scriptlet-table-stamp'] }))[0].js[0].code`)
        carries `"c":3`. Tables a build without that number left behind
        are replaced whole on the first start of this one, whatever
        Chrome did with them on the update: note whether the reload
        itself had already cleared them (the stamp is gone before the
        worker's first sync) or not (it is there, without `c`, and is
        replaced). Nobody has observed which it is for an unpacked copy.
  - [ ] The bound. Paste 501 lines into My Filters: one
        `many.t0,many.t1,…##+js(noeval)` naming 250 hosts, and 500 of
        `many.*##+js(aopr, k0)` … `k499`. Saving answers at once; About
        then reads "… The compile of the tables met its bound: 100
        entries were left out and arrive with the page's first message."
        and `GET_ERROR_REPORT` has one `scriptlet:tableBound` entry.
        Remove the lines: the sentence goes, and no second entry appears.
- [ ] **`docStartScriptlets`: off again.** Store `false`. (Removing the
      key now works too: what was registered is on record under
      `docStartRegistered`, and a worker that finds that record with no
      flag cleans up the same way. Try it once as well.)

      ```js
      const { featureFlags = {} } = await chrome.storage.local.get('featureFlags');
      await chrome.storage.local.set({ featureFlags: { ...featureFlags, docStartScriptlets: false } });
      chrome.runtime.reload();
      ```

      `getRegisteredContentScripts()` is back to the shield alone,
      `await chrome.storage.local.get('docStartRegistered')` is empty, and
      `chrome.userScripts.getScripts()` lists nothing. The worker life that
      cleaned up still hands scriptlets over, because a page that loaded
      before it may hold a boot; after one more `chrome.runtime.reload()`
      the fixture's `new-globals` reports the boot key again.
- [ ] **Call-intercepting scriptlets.** Add to My Filters:
      `detectors.localhost##+js(noeval-if, zzmarker)`,
      `detectors.localhost##+js(nobab)`, `detectors.localhost##+js(nowebrtc)`.
      Reload the fixture, then in its console:
  - [ ] `eval('"zzmarker"')` and `eval('var blockadblock = 1')` are
        `undefined`; `eval('1+1')` is `2`;
        `typeof setTimeout('x.bab_elementid)', 0)` is `'number'`.
  - [ ] `const pc = new RTCPeerConnection(); [pc instanceof RTCPeerConnection, pc.createOffer(), Object.getOwnPropertyNames(pc).length]`
        is `[true, undefined, 0]`, and chrome://webrtc-internals lists no
        connection. Then
        `'use strict'; Object.freeze(pc); try { pc.x = 1 } catch (e) { e.message }`
        reads "Cannot add property x, object is not extensible", and
        `pc instanceof RTCPeerConnection` is still `true`.
  - [ ] `[eval, setTimeout, RTCPeerConnection].map(String)` all read as
        native code; `RTCPeerConnection === webkitRTCPeerConnection` is
        `true`.
  - [ ] Trusted Types:
        `const p = trustedTypes.createPolicy('probe', { createScript: (s) => s }); eval(p.createScript('"zzmarker"'))`
        is `undefined`. Note what it returns without the rule.
  - [ ] Add `detectors.localhost##+js(acs, eval, zz)` above the
        `noeval-if` line, reload, then below it, reload: in either order
        `eval('"zzmarker"')` is `undefined`.
  - [ ] The fixture's verdicts match the run without these lines.
- [ ] **Stack-conditioned rules.** With
      `detectors.localhost##+js(aost, Error, /stackDepth:1\s/)` in My Filters
      (or on cgaa.org, where the lists ship that rule), `typeof Error` in the
      console answers at once. Before this release it took over a minute.
  - [ ] `Error.prepareStackTrace = () => { console.log('asked'); return ''; }`,
        then trigger the rule: nothing is logged, and
        `Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace').value` is
        still the function you set.
  - [ ] `Object.prototype.re = /$^/` in the console does not switch the rule
        off. Delete the property afterwards.
- [ ] **The two trusted ones run only from a list.** On a site with a
      `trusted-replace-argument, document.…` rule:
      `Object.getOwnPropertyNames(document)` has no method name, and
      `document.getElementById === Document.prototype.getElementById`. On a
      site with a `Function.prototype.constructor, "debugger", abort` rule: no
      debugger loop with DevTools open, `Function.prototype.constructor ===
      Function`, and `Object.getPrototypeOf((async () => {}).constructor) ===
      Function`. Note whether the thrown error's `stack` shows a
      `chrome-extension://` frame.
- [ ] **An object edited on its way into a method.** The path language
      behind `edit-inbound-object` (`src/shared/jsonpath.js`) was written
      again for this release, from a description of its behaviour
      (`tests/jsonpath-corpus/SPEC.md`), and has never run in a browser.
      No flag stands in front of it. Add to My Filters
      `detectors.localhost##+js(edit-inbound-object, JSON.stringify, 0, ..feed[?.adSlot])`,
      reload the fixture, then in its console:
  - [ ] `const o = { feed: [{ adSlot: { id: 7 }, id: 1 }, { id: 2 }] }; [JSON.stringify(o), o.feed.length]`
        is `['{"feed":[{"id":2}]}', 2]`: the tile with the slot is gone
        from what is serialized, and the caller's own object still has
        both.
  - [ ] `JSON.stringify({ feed: [{ id: 2 }], n: 1 })` is
        `'{"feed":[{"id":2}],"n":1}'`, and `String(JSON.stringify)` reads as
        native code.
  - [ ] An object that leads back into itself still fails as it does
        without the rule:
        `const a = { feed: [{ adSlot: 1 }] }; a.self = a; try { JSON.stringify(a) } catch (e) { e.name }`
        is `'TypeError'`, and it answers at once.
  - [ ] The fixture's verdicts match the run without this line. Remove
        the line.
  - [ ] The one rule the lists ship for it. On dobreprogramy.pl the page
        loads and its own content renders, and in its console
        `[Object.keys({ context: { bidRequestId: 'x' }, a: 1 }), Object.keys({ a: 1 })]`
        is `[[], ['a']]`
        (`trusted-edit-inbound-object, Object.keys, 0, [?.context.bidRequestId].*`).
        `GET_ERROR_REPORT` shows no new entry.
- [ ] **Shield hosts.** With `www.youtube.com##+js(noeval-if, zzmarker)` and
      `www.youtube.com##+js(nowebrtc)` in My Filters, `eval('"zzmarker"')` on
      www.youtube.com returns `"zzmarker"` (held back), and from the options
      page's console
      `(await chrome.runtime.sendMessage({type:'GET_ERROR_REPORT'})).scriptlets.heldOnShieldHosts`
      counts both names. Set `shieldHostNewScriptlets` the way the
      `docStartScriptlets` step sets its flag and reload: the `eval` returns
      `undefined`; play three videos, the shield behaves as before. Set it
      back off.
- [ ] Remove the fixture's lines from My Filters.

## Cosmetic flags — both ship off

Switched the same way as the worker flags below (`declarativeStyleRules`,
`attributeHides`). The options page's console reads the counters:
`const r = await chrome.runtime.sendMessage({type:'GET_ERROR_REPORT'})`,
then `r.earlyCss`, `r.earlySheets`, `r.hideTokens`.

- [ ] **`declarativeStyleRules`: the flag-on run.**
  - [ ] nytimes.com, on an article that locks scrolling: the page scrolls,
        and `document.body.getAttribute('style')` holds no `overflow` the page
        did not write. With the flag off the same attribute shows
        `overflow: initial !important`.
  - [ ] cnn.com: `getComputedStyle(document.querySelector('.ad-slot-header__wrapper')).display`
        is `none` and the element has no inline `display`.
  - [ ] u.gg, businessinsider.de, orange.fr: their rules carry a declaration
        without `!important`, which the page's own CSS may now override. Note
        what is visible with the flag off and on.
  - [ ] A page with `*::selection:style(…)` (indiatimes.com): selected text
        is visible. These rules did nothing before.
  - [ ] `earlyCss`: `applied` still far outnumbers `notApplied`, and the
        error report has no new entry.
  - [ ] Set the flag to `false`, reload: the same pages are as they were.
- [ ] **`attributeHides`: the flag-on run.**
  - [ ] Detector fixture: paste `user-filters.txt` again (it has one more
        line) and reload. In `bait-elements`, flag off: `hiddenByInlineStyle`
        names `user-procedural-rule`. Flag on: `hiddenByAttribute` names it
        with one ten-character attribute, `hiddenByInlineStyle` does not, and
        the name changes on reload.
  - [ ] In the fixture's console:

        ```js
        const el = document.querySelector('.probe-user-procedural');
        const name = el.getAttributeNames().find((n) => /^[a-z][0-9][a-z0-9]{8}$/.test(n));
        el.style.setProperty('display', 'block', 'important'); getComputedStyle(el).display   // 'none'
        el.removeAttribute(name); await new Promise((r) => setTimeout(r, 300)); el.hasAttribute(name)   // true
        ```

        Five removals inside one second leave it off until the second has
        passed.
  - [ ] A page that reuses a hidden node for other content (an infinite feed
        that recycles its rows): the new content shows. Note any row that
        stays blank.
  - [ ] yahoo.com, bing.com (search "insurance"), a linkedin.com feed:
        sponsored items are hidden, and carry that attribute and no inline
        `display`.
  - [ ] Open one of them in a background tab, wait, switch to it: note
        whether an item flashes.
  - [ ] `hideTokens.refused` is 0. Any other number means Chrome refuses an
        insertion that names a document: say on which pages. `earlyCss`
        against the flag-off run: `applied` has not fallen.
- [ ] **What the generic sheet costs a frame** (no flag; this decides whether
      a per-page selection of generic selectors is ever built). In the service
      worker's console, which keeps the worker alive while it is open:

      ```js
      const { genericCss } = await chrome.storage.local.get('genericCss');
      const own = chrome.scripting.insertCSS;
      globalThis.withoutGenericSheet = (off) => {
        chrome.scripting.insertCSS = off
          ? (i) => own.call(chrome.scripting, i.css?.startsWith(genericCss) ? { ...i, css: i.css.slice(genericCss.length).trimStart() || 'x{}' } : i)
          : own;
      };
      ```

      `withoutGenericSheet(true)` makes every frame get its page CSS alone;
      `withoutGenericSheet(false)` puts today's behaviour back. If Chrome
      does not let the method be replaced, note that and skip this step.
      With the detector fixture open, in the page's console:

      ```js
      for (let i = 0; i < 50; i++) { const f = document.createElement('iframe'); f.src = `/frame.html?n=${i}`; f.width = 60; f.height = 20; document.body.append(f); }
      ```

      Three times with the sheet and three times without, each in a fresh
      tab, record the tab's total main-thread time for the load (DevTools →
      Performance) and its memory footprint ten seconds later (Chrome's Task
      Manager); divide each difference by 50.
  - [ ] Result per frame: ____ ms, ____ MB. At 1.5 ms or 1 MB a frame a
        per-page selection is worth building for subframes; under 0.5 ms and
        0.3 MB it is not worth building at all.
  - [ ] After ten minutes of ordinary browsing, `earlySheets`: how many
        sheets went to top-level documents and how many to frames, and the
        bytes. Note the numbers.

## Worker flags — all four ship off

Each is switched the way `docStartScriptlets` is, in the service-worker
console; replace `NAME`, and reopen the console after the reload:

```js
const { featureFlags = {} } = await chrome.storage.local.get('featureFlags');
await chrome.storage.local.set({ featureFlags: { ...featureFlags, NAME: true } });
chrome.runtime.reload();
```

- [ ] **Flags unset.** `await chrome.storage.local.get(['featureFlags','flagsSeen'])`
      is empty, and `await chrome.storage.session.get(null)` holds neither
      `nullify:loggerPages` nor `nullify:privacyApplied`. Open the options
      page, wait 40 s for the worker to stop, close the page: closing it does
      not start the worker (chrome://serviceworker-internals).
- [ ] **`quietStats`: badge.** Load a page with ads: the badge counts up in
      a few steps and ends on the popup's number, red. Navigate: it clears,
      then counts the new page. Two tabs each show their own count. First, by
      hand: `chrome.action.setBadgeText({text:'x', tabId})`, navigate, and
      note whether Chrome cleared it (the flag's badge handling assumes it
      does).
- [ ] **`quietStats`: stopped worker.** Load a page, stop the worker in
      chrome://serviceworker-internals, open the popup: the count is the one
      from before, or within a quarter second of it.
- [ ] **`quietStats`: logger.** Open Options → Live Logger, load a page:
      rows stream, and `nullify:loggerPages` in `storage.session` lists one
      id. Open a second options tab and close it: the first still gets rows.
      Stop the worker, load a page: rows from its first request. End the
      options tab's process from Chrome's Task Manager, load a page: the key
      is `[]` after the first blocked request.
- [ ] **`quietStats`: on, off, on.** With the flag on and no logger open,
      load a page. Store `false` and reload; open the logger. Store `true`
      and let the worker restart without closing the page: rows stream.
- [ ] **`privacyApplyOnChange`.**
      `await chrome.privacy.network.webRTCIPHandlingPolicy.get({})` says
      `disable_non_proxied_udp`, `controlled_by_this_extension`: after the
      start, after a stopped worker wakes, after a browser restart, after a
      reload, and after disabling and enabling the extension. With the worker
      stopped and the options page open, untick WebRTC protection and tick it
      again at once: still `controlled_by_this_extension`.
- [ ] **`userFiltersOneUpdate`.** Save 120 network lines in My Filters:
      `(await chrome.declarativeNetRequest.getDynamicRules()).filter(r => r.id >= 900000 && r.id < 990000).length`
      is 120, and they block. Save again unchanged: 120. Remove them: 0. A
      picker save on a profile with no network filter still hides the element.
- [ ] **`injectByDocument`.** The detector fixture passes in the top frame
      and in an iframe. Hold F5 on a page with scriptlets for five seconds;
      at once, `GET_ERROR_REPORT` (from the options page's console) shows no
      `scriptlet:inject` entry, and `scriptlets.injectionsPastTheirDocument`
      says how many injections found their document gone. After ordinary
      browsing, read within thirty seconds, it is zero or near. A large number
      with pages that visibly lack scriptlets means the flag stays off.
- [ ] **A settings change that starts the worker** (no flag). With the worker
      stopped and the options page open, change a privacy switch: the page
      answers at once and the setting is applied
      (`await chrome.privacy.network.webRTCIPHandlingPolicy.get({})` in the
      worker console says which). Do it again during the first start after
      an update, while the index is being rebuilt: the answer does not wait
      for the rebuild, and the setting is applied before it ends.

## Settings & UI

- [ ] Open Options page; all sections render, no console errors.
- [ ] Toggle a filter list off then on; popup blocked count updates.
- [ ] Add a domain to the allowlist via the options page; popup
      reflects it on a tab matching that domain.
- [ ] Live Logger view streams events; Export writes a file.
- [ ] My Filters export → import round-trip preserves the filter text.
- [ ] Allowlist export → import round-trip preserves the domains, and an
      import containing an invalid entry (e.g. `co.uk`) reports it as
      rejected rather than silently dropping it.
- [ ] Each Import refuses the other tab's export: an Allowlist export on My
      Filters, and a My Filters export on the Allowlist, each show an error
      naming the right tab and leave the filters and the allowlist unchanged.
      An allowlist file with any line that is not a site (a filter rule such
      as `example.com##.ad`, or a page URL) imports nothing and lists that
      line; `example.com` is never added from it.

- [ ] **Site names without the table in the page.** Popup on
      `https://www.wikipedia.org/`: the site bar shows `wikipedia.org`, never
      stays on "Loading...", and Pause/Resume works. On `https://www.gov.uk/`
      it shows `www.gov.uk` (`gov.uk` is a public suffix).
- [ ] Options → Allowlist: `www.example.com` is listed as `example.com`;
      `www.gov.uk` as `www.gov.uk`; `co.uk` is refused with a reason. An
      import file with those three lines gives the same, with the right
      "added" count.
- [ ] **A pick after the worker has gone idle.** Stop the worker at
      `chrome://serviceworker-internals` (or wait 40 s), open the picker from
      the popup and click an element at once. The dialog opens within a
      quarter of a second. On a `www.` site the preview may read
      `www.example.com##…` for a moment and then `example.com##…`; the row
      that was ticked and anything typed stay. Create saves the line that is
      showing. Note how often the longer name is seen: it says how long a
      worker start takes here.
- [ ] The same on an image served from `s3.amazonaws.com`: once the answer is
      in, no `||s3.amazonaws.com…` row is offered, and Create is never a
      dead button.
- [ ] `dist/content.js` is about 55 KB, and searching it for `hokkaido`
      finds nothing.

## Diagnostics

- [ ] `chrome://extensions` inspector shows zero unhandled errors over
      5 minutes of normal browsing.
- [ ] From the DevTools console of the options page, `await
      chrome.runtime.sendMessage({type:'GET_ERROR_REPORT'})` returns
      `criticalCount === 0` on a clean install, and `scriptlets.unknown` is
      empty or small. (Not from the service worker's own console: a message
      is never delivered to the context that sent it, and the worker answers
      this one to extension pages only.)

      There is no options-page diagnostic surface, so this step is
      console-only. `GET_ERROR_REPORT` now aggregates the unknown-scriptlet
      counter and the refused-untrusted-scriptlet counter, neither of which
      any UI displays — worth building a view for, since a coverage
      regression is only observable if somebody looks.
- [ ] **Early sheet against page reply.** In the same console run
      `(await chrome.runtime.sendMessage({type:'GET_ERROR_REPORT'})).earlyCss`.
      Load twenty ordinary pages with iframes in other tabs and run it again
      within thirty seconds of the last load (the counters start at zero
      whenever the worker restarts). What the five numbers mean:
  - `applied` / `notApplied`: how many page replies said the style sheet
    injected at commit was already in the page, and how many had to carry
    the sheet themselves. `applied` should far outnumber `notApplied`.
  - `waited`: replies held because that injection was still out. `gaveUp`:
    how many of those hit the 250 ms bound. It should be 0; the bound is a
    guess that no browser run has tested, so write down any other number.
  - `notHeld`: replies that carried scriptlets and so went out without
    waiting. Expected only with `docStartScriptlets` on.
  - A high `notApplied` with a low `notHeld` means replies still beat the
    commit, and those frames are sent the sheet twice.
- [ ] **A package without its version record.** Remove
      `rules/filter-sources.version.json` from an unpacked copy and reload it
      over an indexed profile: nothing is rebuilt, and each worker start shows
      one request for `rules/filter-sources.json` (service worker DevTools,
      Network). Put the file back and reload: nothing is rebuilt and the
      request is gone.
- [ ] **First start after the update.** Update over an installed copy (reload
      the unpacked extension). The worker rebuilds its cosmetic index once,
      because the packaged lists' version is now taken from
      `rules/filter-sources.version.json` and the stored stamp was computed the
      old way. Restart the worker (chrome://extensions → service worker → stop,
      then open a page): no second rebuild, and `GET_ERROR_REPORT` shows no
      new entry.

## Incognito (separate storage)

- [ ] Enable extension in incognito (`chrome://extensions` → details →
      "Allow in Incognito"). Open an incognito window. Extension boots
      cleanly; ads suppressed on cnn.com.

---

## Sign-off

By ticking the boxes above, I confirm Nullify vX.Y.Z is safe to ship.

**Operator signature:** _________________

---

## Failure-mode log

If any item failed, do NOT tag the release. File issues against the
relevant items in `docs/REVIEW-2026-09.md` / `docs/IMPLEMENTATION.md`. Notes:

_______________________________________________________________________
_______________________________________________________________________
_______________________________________________________________________
