# Redirect resources

Stand-ins that a `$redirect=` filter serves in place of the request it
matched: a script that defines the API a page is about to call, a clip that
plays, a pixel. A request that is merely blocked fails, and "did the ad script
fail" is the first thing an anti-adblock check asks.

The file names are uBlock Origin's resource names, because that is what the
filter lists write. `src/shared/redirect-resources.js` maps every name and
alias to a file here; the rule compiler (`scripts/build-rules.mjs`) turns a
filter into a DNR `redirect.extensionPath` pointing at one.

## Rules for a file in this folder

- It is listed in `src/shared/redirect-resources.js`. If a compiled rule
  points at it, it is also listed, by name, in the `web_accessible_resources`
  entry of `manifest.json` — and only then: the four documents that are only
  ever answered inline (`noop.json` and the VAST/VMAP stubs) are not exposed.
  That entry carries `use_dynamic_url`, and it lists files rather than the
  folder so that nothing else placed here (this README, for one) becomes
  reachable from a page. `tests/compiled-rulesets.test.mjs` fails when the
  manifest and the rulesets disagree in either direction.
- It is served into pages. It does nothing but answer the API it stands in
  for: no network requests, no storage beyond what that API's contract
  requires, and no string that names this extension or any other content
  blocker.
- It is written here. The names come from uBlock Origin; the contents do not.

`tests/redirect-resources.test.mjs` checks all of the above and runs every
script in a sandbox against the checks pages make.

## Where the bytes come from

| Files | Source |
|---|---|
| `1x1.gif`, `2x2.png`, `32x32.png`, `noop-0.1s.mp3`, `noop-1s.mp4` | Written byte by byte by `scripts/generate-media-stubs.mjs`. `node scripts/generate-media-stubs.mjs --check` compares them. |
| `google-ima.js` | Modified copy of Mozilla's webcompat shim, see below. |
| Everything else | Written for this project. |

The two clips are silent MPEG-1 Layer III frames, bare in the `.mp3` and as
the single audio track of the `.mp4` (there is no video track). Their
structure is tested; **that a browser plays them is not**, because nothing in
this repository can decode audio. The detector fixture
(`tests/fixtures/detectors/`) plays both in a real page.

## Licences

This project is MIT licensed, with one exception in this folder:

- **`google-ima.js`** is a modified copy of
  `browser/extensions/webcompat/shims/google-ima.js` from Firefox and is
  licensed under the **Mozilla Public License 2.0**. The notice at the top of
  the file must stay, the changes made to it are listed under that notice, and
  the licence text is at <https://mozilla.org/MPL/2.0/>.
  - Fetched from
    `https://raw.githubusercontent.com/mozilla-firefox/firefox/main/browser/extensions/webcompat/shims/google-ima.js`
  - SHA-256 of the unmodified original:
    `56f6a413141da3021a41ed0cf5788da69cdce43fa358e88ac6176bf84682fede`
