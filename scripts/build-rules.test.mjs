import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseLine,
  parseFilterList,
  buildDNRRules,
  networkFilterToDNR,
  prepareRedirectException,
  resolveRedirectExceptions,
  reportUnmatchedRedirectExceptions,
  resolveRedirectRuleCandidates,
  reportUnshippedRedirectRules,
  sliceIntoShards,
  orderRulesForSharding,
  applyBadfilterSuppression,
  DNR_PRIORITY,
  buildSourceBundleFallback,
  verifySriHash,
  effectiveListLimit,
  commitStagedRules,
  fetchAndExpand,
  vendoredListPath,
  conversionOptionsFor,
  writeSampleOutputs,
  stampGeneratedAt,
  assertRustParserAvailable,
  FILTER_LISTS,
  LIST_CONFIG,
  MAX_PER_FILE,
} from './build-rules.mjs';
// The site-wide redirect-rule join, by name: a test that needs it fails
// without it, and the rest of this file still runs.
import * as build from './build-rules.mjs';
import { patternCovers } from './redirect-exceptions.mjs';
import { shouldSkipGenericCosmeticForHostname } from '../src/shared/core-filter-source.js';

// redirect-rule= is conditional on another filter blocking (something DNR
// cannot express), so on its own it compiles to nothing (§5.42) — including
// the legacy global sprite-killer form that used to need its own guard. The
// host-anchored form is kept as a candidate for the build to resolve against
// the block rules that ship; every other form is skipped at parse time.
test('redirect-rule= lines never ship on their own', () => {
  const global = parseLine('*.svg#$image,redirect-rule=1x1.gif');
  assert.equal(global.skip, true, 'the global form must be skipped');
  assert.match(global.reason || '', /redirect-rule/);

  const anchored = parseLine('||example.com/assets/*.svg#$image,redirect-rule=1x1.gif');
  assert.equal(anchored.type, 'redirect-rule', 'the host-anchored form waits for the corpus');
  assert.equal(networkFilterToDNR(anchored), null);
  const list = parseFilterList('||example.com/assets/*.svg#$image,redirect-rule=1x1.gif\n*.svg#$image,redirect-rule=1x1.gif');
  assert.deepEqual(list.networkRules, [], 'neither is a network rule');
  assert.equal(list.redirectRuleCandidates.length, 1);
  assert.equal(list.skippedRecords.length, 1);
});

test('drops legacy global fragment image redirects that overmatch DNR sprite URLs', () => {
  const parsed = parseLine('*.svg#$image,redirect=1x1.gif');
  assert.equal(parsed?.type, 'network');
  assert.equal(networkFilterToDNR(parsed), null);
});

test('keeps narrower fragment image redirects that are scoped to a specific host path', () => {
  const parsed = parseLine('||example.com/assets/*.svg#$image,redirect=1x1.gif');
  assert.equal(parsed?.type, 'network');

  const dnr = networkFilterToDNR(parsed);
  assert.ok(dnr);
  assert.equal(dnr.action.type, 'redirect');
  assert.equal(dnr.condition.urlFilter, '||example.com/assets/*.svg#');
  assert.deepEqual(dnr.condition.resourceTypes, ['image']);
});

test('drops denied Gmail cosmetic selectors during source bundle generation', () => {
  const parsed = {
    cosmeticRules: [
      {
        type: 'cosmetic',
        domains: ['mail.google.com'],
        selector: '.nH.PS',
        exception: false,
      },
      {
        type: 'cosmetic',
        domains: ['mail.google.com'],
        selector: '.aeF > .nH > .nH[role="main"] > .aKB',
        exception: false,
      },
      {
        type: 'cosmetic',
        domains: ['mail.google.com'],
        selector: 'a[href^="http://li.blogtrottr.com/click?"]',
        exception: false,
      },
    ],
    cosmeticExceptions: [],
    genericCosmeticExceptionDomains: ['mail.google.com'],
    scriptletRules: [],
  };

  const bundle = buildSourceBundleFallback(parsed);
  assert.deepEqual(bundle.cosmetic.domainSpecific['mail.google.com'], [
    'a[href^="http://li.blogtrottr.com/click?"]',
  ]);
  assert.deepEqual(bundle.cosmetic.genericExcludedDomains, ['mail.google.com']);
});

test('parses EasyList generichide as generated generic cosmetic exclusion', () => {
  const parsed = parseLine('@@||mail.google.com^$generichide');
  assert.equal(parsed?.type, 'cosmetic-scope-exception');
  assert.deepEqual(parsed.domains, ['mail.google.com']);
  assert.deepEqual(parsed.scopes, ['generichide']);
});

test('parses domain-scoped generichide exceptions without URL pattern', () => {
  const parsed = parseLine('@@$generichide,domain=androidpolice.com|~excluded.example|xda-developers.com');
  assert.equal(parsed?.type, 'cosmetic-scope-exception');
  assert.deepEqual(parsed.domains, ['androidpolice.com', 'xda-developers.com']);
});

// uBO's entity form in a cosmetic-scope exception. Lines taken verbatim from
// scripts/filter-lists/ubo-unbreak.txt, where 82 of them were being logged as
// `cosmetic-scope-exception: unsupported domain pattern` and dropped.
test('parses entity-scoped generichide exceptions in both shapes the lists use', () => {
  const anchored = parseLine('@@||userupload.*^$ghide');
  assert.equal(anchored?.type, 'cosmetic-scope-exception');
  assert.deepEqual(anchored.domains, ['userupload.*']);
  assert.deepEqual(anchored.scopes, ['generichide']);

  const optionOnly = parseLine('@@*$ghide,domain=empire-anime.*|empire-stream.*|empire-streaming.*|empire-streamz.*');
  assert.equal(optionOnly?.type, 'cosmetic-scope-exception');
  assert.deepEqual(optionOnly.domains,
    ['empire-anime.*', 'empire-stream.*', 'empire-streaming.*', 'empire-streamz.*']);
});

test('an entity entry is no longer dropped from a mixed generichide domain list', () => {
  // This one parsed before, minus its entity entries: the line survived and
  // most of what it named was lost without a skip record.
  const parsed = parseLine('@@$generichide,domain=f1stream.*|androidpolice.com|~excluded.example');
  assert.equal(parsed?.type, 'cosmetic-scope-exception');
  assert.deepEqual(parsed.domains, ['f1stream.*', 'androidpolice.com']);
});

test('a URL wildcard in a generichide exception is still refused, with a reason', () => {
  for (const line of [
    '@@||anime-update*.*^$ghide',     // wildcard inside the name
    '@@||ads*.example.com^$ghide',
    '@@||*.example.com^$ghide',
    '@@||example.*/path^$ghide',      // entity plus a path is a URL pattern
    '@@://192.168.$generichide',      // EasyList's LAN prefixes
  ]) {
    const parsed = parseLine(line);
    assert.equal(parsed?.skip, true, `${line} must be skipped`);
    assert.match(parsed.reason || '', /cosmetic-scope-exception/, line);
  }
});

test('entity exclusions survive into the source bundle and switch generic hiding off', () => {
  const bundle = buildSourceBundleFallback({
    cosmeticRules: [],
    cosmeticExceptions: [],
    genericCosmeticExceptionDomains: ['UserUpload.*', 'mail.google.com', 'userupload.*', 'bad*.example.*'],
    scriptletRules: [],
  });
  assert.deepEqual(bundle.cosmetic.genericExcludedDomains, ['userupload.*', 'mail.google.com'],
    'normalised, deduplicated, and anything that is not a hostname or an entity dropped');

  const excluded = bundle.cosmetic.genericExcludedDomains;
  assert.equal(shouldSkipGenericCosmeticForHostname('www.userupload.co.uk', excluded), true);
  assert.equal(shouldSkipGenericCosmeticForHostname('userupload.evil.com', excluded), false);
});

test('skips generic cosmetic CSS using generated excluded domains', () => {
  const excludedDomains = ['mail.google.com'];
  assert.equal(shouldSkipGenericCosmeticForHostname('mail.google.com', excludedDomains), true);
  assert.equal(shouldSkipGenericCosmeticForHostname('inbox.mail.google.com', excludedDomains), true);
  assert.equal(shouldSkipGenericCosmeticForHostname('mail.example.com', excludedDomains), false);
  assert.equal(shouldSkipGenericCosmeticForHostname('mail.google.com'), false);
});

// ---------------------------------------------------------------------------
// Per-list limits vs shard capacity (§5.47)
// ---------------------------------------------------------------------------

test('effectiveListLimit clamps totalLimit to what the shards can hold', () => {
  // A single-part list used to declare 30000 against a 25000 write capacity,
  // so up to 5000 rules vanished at the shard writer with no skip record.
  assert.equal(effectiveListLimit({ parts: 1, totalLimit: 30000 }), 25000);
  assert.equal(effectiveListLimit({ parts: 2, totalLimit: 40000 }), 40000);
  assert.equal(effectiveListLimit({ parts: 1 }), 25000);
});

test('every configured list limit fits its shard capacity', () => {
  for (const [id, config] of Object.entries(LIST_CONFIG)) {
    const capacity = (config.parts || 1) * MAX_PER_FILE;
    assert.ok(
      config.totalLimit <= capacity,
      `${id}: totalLimit ${config.totalLimit} exceeds shard capacity ${capacity}`,
    );
  }
});

// ---------------------------------------------------------------------------
// SRI lock file (§5.39)
// ---------------------------------------------------------------------------

test('a missing SRI hash is a failure, not a silent pass', () => {
  // The old behaviour returned { valid: true } with no hash — and since the
  // hash file was gitignored and absent, SRI was dead code in every build.
  const result = verifySriHash('some list content', 'no-such-list', {});
  assert.equal(result.valid, false);
  assert.match(result.error || '', /filter-lists\.lock\.json/);
});

test('SRI verification accepts matching content and rejects tampered content', async () => {
  const { createHash } = await import('node:crypto');
  const content = '! title: test list\n||ads.example^\n';
  const hashes = {
    'test-list': {
      sha384: `sha384-${createHash('sha384').update(content, 'utf8').digest('base64')}`,
    },
  };

  assert.equal(verifySriHash(content, 'test-list', hashes).valid, true);
  assert.equal(verifySriHash(content + '||evil.example^\n', 'test-list', hashes).valid, false);
});

test('the committed lock file pins a hash for every fetched list', async () => {
  const lockPath = new URL('./filter-lists.lock.json', import.meta.url);
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const { FILTER_LISTS } = await import('./build-rules.mjs');
  for (const list of FILTER_LISTS) {
    assert.match(
      lock[list.id]?.sha384 || '',
      /^sha384-[A-Za-z0-9+/]+=*$/,
      `${list.id} must have a pinned sha384 in scripts/filter-lists.lock.json`,
    );
  }
});

// ---------------------------------------------------------------------------
// Staged build promotion (§5.48)
// ---------------------------------------------------------------------------

test('commitStagedRules swaps staged output in and preserves hand-maintained files', () => {
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-staging-'));
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-rules-'));
  try {
    // Previous good build + hand-maintained file + a stale shard the new
    // build no longer produces.
    fs.writeFileSync(path.join(targetDir, 'system-unbreak.json'), '[{"id":1}]');
    fs.writeFileSync(path.join(targetDir, 'easylist.json'), '["old"]');
    fs.writeFileSync(path.join(targetDir, 'easylist_4.json'), '["stale"]');
    fs.mkdirSync(path.join(targetDir, 'skipped'));
    fs.writeFileSync(path.join(targetDir, 'skipped', 'old-list.log'), 'old');

    fs.writeFileSync(path.join(stagingDir, 'easylist.json'), '["new"]');
    fs.writeFileSync(path.join(stagingDir, 'ruleset-counts.json'), '{"easylist":1}');
    fs.mkdirSync(path.join(stagingDir, 'skipped'));
    fs.writeFileSync(path.join(stagingDir, 'skipped', 'easylist.log'), 'fresh');

    commitStagedRules(stagingDir, targetDir);

    assert.equal(fs.readFileSync(path.join(targetDir, 'easylist.json'), 'utf8'), '["new"]');
    assert.equal(
      fs.readFileSync(path.join(targetDir, 'system-unbreak.json'), 'utf8'),
      '[{"id":1}]',
      'hand-maintained files must never be touched',
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, 'easylist_4.json')),
      false,
      'generated files the new build did not produce must be removed',
    );
    assert.equal(fs.readFileSync(path.join(targetDir, 'skipped', 'easylist.log'), 'utf8'), 'fresh');
    assert.equal(
      fs.existsSync(path.join(targetDir, 'skipped', 'old-list.log')),
      false,
      'stale skip logs must be replaced wholesale',
    );
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
});

test('a build that never commits leaves the previous rules untouched', () => {
  // The §5.48 failure mode: the old build wiped rules/ up front, so a flaky
  // fetch destroyed the previous good artifacts. Staging means the target dir
  // is only modified by an explicit successful commit.
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-rules-'));
  try {
    fs.writeFileSync(path.join(targetDir, 'easylist.json'), '["good"]');
    // Simulated failed build: staging dir written, commit never called,
    // staging discarded — exactly what main() does on a throw.
    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-staging-'));
    fs.writeFileSync(path.join(stagingDir, 'easylist.json'), '["partial"]');
    fs.rmSync(stagingDir, { recursive: true, force: true });

    assert.equal(fs.readFileSync(path.join(targetDir, 'easylist.json'), 'utf8'), '["good"]');
  } finally {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// !#include failures fail CLOSED (§5.10)
// ---------------------------------------------------------------------------

test('a failed !#include aborts the build instead of silently truncating the list', async () => {
  // The catch used to warn and continue, so a persistent 404 on one sub-file
  // was skipped identically when the lock was generated and when the build
  // ran: the truncated corpus hashed consistently and shipped "verified".
  const fakeFetch = async (url) => {
    if (url.endsWith('top.txt')) return '||keep.example^\n!#include sub.txt\n';
    throw new Error('HTTP 404');
  };
  await assert.rejects(
    () => fetchAndExpand('https://lists.example/top.txt', 0, fakeFetch),
    /!#include .*sub\.txt failed/,
  );
});

test('!#include nesting past the depth limit throws instead of returning empty text', async () => {
  // `return ''` at depth > 5 was the same fail-open shape: a cycle silently
  // truncated every list that reached it.
  const fakeFetch = async () => '!#include deeper.txt\n';
  await assert.rejects(
    () => fetchAndExpand('https://lists.example/top.txt', 0, fakeFetch),
    /nesting deeper than 5 levels/,
  );
});

test('a resolvable !#include is still inlined', async () => {
  const fakeFetch = async (url) => (url.endsWith('sub.txt')
    ? '||from-include.example^\n'
    : '||top.example^\n!#include sub.txt\n');
  const text = await fetchAndExpand('https://lists.example/top.txt', 0, fakeFetch);
  assert.match(text, /\|\|top\.example\^/);
  assert.match(text, /\|\|from-include\.example\^/);
});

// ---------------------------------------------------------------------------
// Vendored list snapshots (§4.6)
// ---------------------------------------------------------------------------

test('every fetched list has a committed snapshot whose hash matches the lock', async () => {
  // build:rules compiles these instead of fetching, so a release cannot lose
  // a race with upstream rotation. The pair must be refreshed together —
  // `npm run refresh:lists` writes both from the same bytes.
  const { createHash } = await import('node:crypto');
  const lock = JSON.parse(fs.readFileSync(new URL('./filter-lists.lock.json', import.meta.url), 'utf8'));
  for (const list of FILTER_LISTS) {
    const snapshot = vendoredListPath(list.id);
    assert.ok(
      fs.existsSync(snapshot),
      `${list.id}: missing scripts/filter-lists/${list.id}.txt — run \`npm run refresh:lists\``,
    );
    const text = fs.readFileSync(snapshot, 'utf8');
    const actual = `sha384-${createHash('sha384').update(text, 'utf8').digest('base64')}`;
    assert.equal(
      actual,
      lock[list.id]?.sha384,
      `${list.id}: snapshot and lock disagree — regenerate both with \`npm run refresh:lists\``,
    );
  }
});

test('a missing snapshot fails the build with the refresh instructions', () => {
  // The failure has to name the command, because the build no longer has a
  // network fallback that would quietly paper over the missing file.
  const result = verifySriHash('anything', 'no-such-list', {});
  assert.equal(result.valid, false);
  assert.match(result.error || '', /filter-lists\.lock\.json/);
});

// ---------------------------------------------------------------------------
// Crash-atomic promotion (§5.27)
// ---------------------------------------------------------------------------

test('commitStagedRules swaps rules/ as one directory, not file by file', () => {
  // Delete-then-rename per file left rules/ mixed-generation on a crash:
  // shards from two builds, plus a stale ruleset-counts.json that the service
  // worker's budget fallback trusts. A directory swap has no such window.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-swap-'));
  const stagingDir = fs.mkdtempSync(path.join(parent, 'staging-'));
  const targetDir = fs.mkdtempSync(path.join(parent, 'rules-'));
  try {
    fs.writeFileSync(path.join(targetDir, 'easylist.json'), '["old"]');
    fs.writeFileSync(path.join(targetDir, 'ruleset-counts.json'), '{"easylist":1}');
    fs.writeFileSync(path.join(targetDir, 'system-unbreak.json'), '[{"id":1}]');
    const inodeBefore = fs.statSync(targetDir).ino;

    fs.writeFileSync(path.join(stagingDir, 'easylist.json'), '["new"]');
    fs.writeFileSync(path.join(stagingDir, 'ruleset-counts.json'), '{"easylist":2}');

    commitStagedRules(stagingDir, targetDir);

    assert.notEqual(
      fs.statSync(targetDir).ino,
      inodeBefore,
      'rules/ must be replaced as a whole directory, so no half-swapped state can exist',
    );
    assert.equal(fs.readFileSync(path.join(targetDir, 'easylist.json'), 'utf8'), '["new"]');
    assert.equal(fs.readFileSync(path.join(targetDir, 'ruleset-counts.json'), 'utf8'), '{"easylist":2}');
    assert.equal(
      fs.readFileSync(path.join(targetDir, 'system-unbreak.json'), 'utf8'),
      '[{"id":1}]',
      'hand-maintained files are carried into the new generation',
    );
    assert.deepEqual(
      fs.readdirSync(parent).filter((e) => e.includes('.old-')),
      [],
      'the retired generation must be cleaned up',
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('a promotion that cannot complete leaves the previous generation whole', { skip: process.getuid?.() === 0 ? 'runs as root, permissions are not enforced' : false }, () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-swap-'));
  const stagingDir = fs.mkdtempSync(path.join(parent, 'staging-'));
  const targetDir = fs.mkdtempSync(path.join(parent, 'rules-'));
  try {
    fs.writeFileSync(path.join(targetDir, 'easylist.json'), '["old"]');
    fs.writeFileSync(path.join(targetDir, 'easylist_4.json'), '["stale"]');
    fs.writeFileSync(path.join(stagingDir, 'easylist.json'), '["new"]');

    // Renames inside `parent` now fail. The old per-file promotion had already
    // deleted the stale shard by this point; the directory swap has not
    // touched the target at all.
    fs.chmodSync(parent, 0o555);
    assert.throws(() => commitStagedRules(stagingDir, targetDir));
    fs.chmodSync(parent, 0o755);

    assert.equal(fs.readFileSync(path.join(targetDir, 'easylist.json'), 'utf8'), '["old"]');
    assert.equal(
      fs.existsSync(path.join(targetDir, 'easylist_4.json')),
      true,
      'a failed promotion must not leave rules/ mixed-generation',
    );
  } finally {
    fs.chmodSync(parent, 0o755);
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// uAssets quick-fixes.txt (`ubo-quick-fixes`)
//
// uBO's modern YouTube ad-blocking machinery is NOT in filters.txt — the list
// we already ingest as `ubo-filters`. It is in quick-fixes.txt: the live
// json-prune-fetch-response / json-prune-xhr-response rules on
// /youtubei/v1/player, the trusted-json-edit-xhr-request request shaping and
// the trusted-prevent-dom-bypass counters. Every assertion below fails on the
// code that shipped eight lists.
// ---------------------------------------------------------------------------

test('ubo-quick-fixes is configured, vendored and sized within its shard capacity', () => {
  const list = FILTER_LISTS.find((l) => l.id === 'ubo-quick-fixes');
  assert.ok(list, 'FILTER_LISTS must carry ubo-quick-fixes');
  assert.equal(
    list.url,
    'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/quick-fixes.txt',
  );

  const config = LIST_CONFIG['ubo-quick-fixes'];
  assert.ok(config, 'LIST_CONFIG must carry ubo-quick-fixes');
  // The declared totalLimit has to stay honest against what the shard writer
  // can physically emit, or rules vanish with no skip-log record (§5.47).
  assert.ok(
    config.totalLimit <= config.parts * MAX_PER_FILE,
    `totalLimit ${config.totalLimit} exceeds shard capacity ${config.parts * MAX_PER_FILE}`,
  );
  assert.equal(effectiveListLimit(config), config.totalLimit);

  const snapshot = vendoredListPath('ubo-quick-fixes');
  assert.ok(
    fs.existsSync(snapshot),
    'missing scripts/filter-lists/ubo-quick-fixes.txt — run `npm run refresh:lists`',
  );
});

test('the committed quick-fixes snapshot is fully preprocessed, not raw', () => {
  // The snapshot is what `build:rules` compiles and what the SRI lock covers,
  // so preprocessor evaluation has already happened at refresh time. A residual
  // `!#if` would mean the branch was neither taken nor dropped — it would reach
  // the parser as a comment and the whole guarded section would ship.
  const text = fs.readFileSync(vendoredListPath('ubo-quick-fixes'), 'utf8');
  const residual = text.split('\n').filter((l) => /^!#(if|else|endif)\b/.test(l.trim()));
  assert.deepEqual(residual, [], 'no preprocessor directive may survive into the snapshot');
});

test('preprocessor branches resolve the way a Chromium MV3 build needs', async () => {
  // The exact condition strings quick-fixes.txt uses. Asserted through the
  // shared evaluator so build, service worker and Rust core cannot disagree.
  const { evaluatePreprocessorCondition } = await import('../src/shared/filter-syntax.js');

  // We ARE MV3, so `!env_mv3` is false: the Firefox-era json-prune fallback is
  // dropped rather than layered on top of the modern rules.
  assert.equal(evaluatePreprocessorCondition('!env_mv3'), false);
  // We have no HTML/response filtering, so `!cap_html_filtering` is TRUE — we
  // take the +js(trusted-replace-*-response) branch, and the `!#else` branch
  // (the `$replace=` network rules, which DNR cannot express) is excluded.
  assert.equal(evaluatePreprocessorCondition('cap_html_filtering'), false);
  assert.equal(evaluatePreprocessorCondition('!cap_html_filtering'), true);
  // We are not Firefox and not uBO Lite.
  assert.equal(evaluatePreprocessorCondition('env_firefox'), false);
  assert.equal(evaluatePreprocessorCondition('ext_ubol'), false);
  assert.equal(evaluatePreprocessorCondition('env_mobile'), false);
});

test('fetchAndExpand takes the MV3 branch of quick-fixes.txt nesting shapes', async () => {
  // Mirrors the four shapes quick-fixes.txt actually uses, including the
  // triple-nested `!#if !env_mv3 / !#if !cap_html_filtering / !#if env_firefox`
  // header and the `!#if cap_html_filtering / !#else / !#if ext_ubol / !#else`
  // double nesting. A synthetic fixture rather than the live list, because an
  // 8-hour-expiry list rotates faster than this test could be maintained.
  const source = [
    '!#if !env_mv3',
    '!#if !cap_html_filtering',
    '!#if env_firefox',
    'DROP_firefox_json_prune',
    '!#endif',
    '!#endif',
    '!#endif',
    '!#if !cap_html_filtering',
    'KEEP_trusted_replace_xhr_response',
    '!#else',
    'DROP_replace_network_rule',
    '!#endif',
    '!#if ext_ubol',
    'DROP_ubol_only',
    '!#else',
    'KEEP_full_ublock',
    '!#endif',
    '!#if cap_html_filtering',
    'DROP_html_filtering',
    '!#else',
    '!#if ext_ubol',
    'DROP_ubol_nested',
    '!#else',
    'KEEP_nested_fallback',
    '!#endif',
    '!#endif',
    '!#if env_mobile',
    'DROP_mobile_only',
    '!#endif',
    'KEEP_unconditional',
  ].join('\n');

  const text = await fetchAndExpand('https://lists.example/quick-fixes.txt', 0, async () => source);
  const kept = text.split('\n').filter(Boolean);

  assert.deepEqual(kept, [
    'KEEP_trusted_replace_xhr_response',
    'KEEP_full_ublock',
    'KEEP_nested_fallback',
    'KEEP_unconditional',
  ]);
});

test('$replace= network rules are dropped rather than shipped broadened', () => {
  // The `!#else` escape hatch above removes most of them, but quick-fixes.txt
  // also carries unconditional `$replace=` rules (fbcdn, pvpoke, novelpia).
  // DNR cannot rewrite response bodies; keeping the rule minus the option would
  // turn "rewrite this script" into "block this script".
  for (const line of [
    '||static.xx.fbcdn.net/rsrc.php/$script,domain=web.facebook.com,replace=/a/b/',
    '||www.youtube.com/youtubei/v1/player?$xhr,1p,replace=/"adPlacements"/"no_ads"/',
  ]) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, `${line} must be skipped`);
    assert.match(parsed.reason || '', /unsupported-option: replace=/);
  }
});

// ---------------------------------------------------------------------------
// §4.5 — every packaged source carries the lock's generatedAt (D2)
// ---------------------------------------------------------------------------
// The SW's freshness model (A2a) needs to know how old a packaged list is;
// the lock already records when each snapshot was taken, but the bundle
// written to filter-sources.json never carried it, so the runtime could only
// guess from the build date.

test('4.5: every packaged source carries the lock\'s generatedAt', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-d2-'));
  try {
    const lock = {};
    for (const [i, list] of FILTER_LISTS.entries()) {
      lock[list.id] = { url: list.url, sha384: 'sha384-x', generatedAt: `2026-09-0${(i % 9) + 1}T00:00:00.000Z` };
    }
    // Drive the sample build path with the temp lock, as `--sample` would.
    writeSampleOutputs(outDir, { lock });

    const sources = JSON.parse(fs.readFileSync(path.join(outDir, 'filter-sources.json'), 'utf8'));
    assert.ok(Object.keys(sources).length > 0, 'the sample build must package at least one source');
    for (const [id, bundle] of Object.entries(sources)) {
      assert.equal(
        bundle.generatedAt,
        lock[id]?.generatedAt ?? null,
        `${id}: packaged source must carry the lock's generatedAt`,
      );
      assert.ok(bundle.generatedAt, `${id}: the sample build stamps every configured list`);
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('4.5: a list missing from the lock is stamped null, not undefined', () => {
  // `null` is an explicit "unknown" the SW can test for; an absent field
  // would be indistinguishable from a bundle built before D2.
  const stamped = stampGeneratedAt({ 'not-in-lock': { cosmetic: {}, scriptlets: [] } }, {});
  assert.equal(stamped['not-in-lock'].generatedAt, null);
  assert.ok(Object.hasOwn(stamped['not-in-lock'], 'generatedAt'));
});

test('4.5 (didn\'t re-break): stamping does not disturb the bundle\'s cosmetic and scriptlet halves', () => {
  const bundle = { cosmetic: { generic: ['.ad'] }, scriptlets: [{ name: 'set' }] };
  const stamped = stampGeneratedAt({ easylist: bundle }, { easylist: { generatedAt: '2026-01-01T00:00:00.000Z' } });
  assert.deepEqual(stamped.easylist, {
    cosmetic: { generic: ['.ad'] },
    scriptlets: [{ name: 'set' }],
    generatedAt: '2026-01-01T00:00:00.000Z',
  });
});

// ---------------------------------------------------------------------------
// §5.14 — build:rules output must not depend on whether a WASM artifact
// happens to be present (D3)
// ---------------------------------------------------------------------------
// With the artifact, filter-sources.json comes from the Rust parser; without
// it, from the JS fallback — and when the artifact files were simply absent
// the build did not even warn. Two developers could ship different bundles
// from the same snapshots. The production build now refuses to run without
// the Rust parser; the sample build never needed it and still runs.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A throwaway checkout holding only what `build-rules.mjs` reads, with NO
 * `src/shared/wasm/` — the state of a clone that never ran build:wasm.
 */
function artifactlessCheckout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-5.14-'));
  const copy = (rel) => fs.cpSync(path.join(REPO_ROOT, rel), path.join(root, rel), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'shared'), { recursive: true });
  for (const name of fs.readdirSync(path.join(REPO_ROOT, 'src', 'shared'))) {
    if (name.endsWith('.js')) copy(path.join('src', 'shared', name));
  }
  copy(path.join('scripts', 'build-rules.mjs'));
  copy(path.join('scripts', 'redirect-exceptions.mjs'));
  copy(path.join('scripts', 'redirect-rule-join.mjs'));
  copy(path.join('scripts', 'header-rules.mjs'));
  copy(path.join('scripts', 'redirect-rule-sites.mjs'));
  copy('web_accessible_resources');
  copy(path.join('scripts', 'filter-lists.lock.json'));
  copy(path.join('scripts', 'filter-lists'));
  copy('manifest.json');
  copy(path.join('rules', 'system-unbreak.json'));
  assert.ok(!fs.existsSync(path.join(root, 'src', 'shared', 'wasm')), 'the checkout must carry no artifact');
  return root;
}

function runBuild(root, ...args) {
  return spawnSync(process.execPath, [path.join('scripts', 'build-rules.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('5.14: a production build without the Rust parser fails instead of falling back', () => {
  const root = artifactlessCheckout();
  try {
    const run = runBuild(root);
    assert.notEqual(run.status, 0, `the build must fail with no artifact, but exited 0:\n${run.stdout}`);
    assert.match(run.stderr, /Rust parser unavailable/, run.stderr);
    assert.match(run.stderr, /npm run build:wasm/, 'the failure must say how to fix it');
    // Nothing may reach rules/: a failed build leaves only the hand-maintained file.
    const written = fs.readdirSync(path.join(root, 'rules')).filter((f) => f.endsWith('.json'));
    assert.deepEqual(written, ['system-unbreak.json']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5.14: assertRustParserAvailable is the gate — ready passes, missing refuses with the fix', () => {
  assert.throws(
    () => assertRustParserAvailable(false, { sampleMode: false }),
    /Rust parser unavailable[\s\S]*npm run build:wasm/,
  );
  assert.doesNotThrow(() => assertRustParserAvailable(true, { sampleMode: false }));
});

test('5.14 (didn\'t re-break): the sample build still runs without the artifact', () => {
  assert.doesNotThrow(() => assertRustParserAvailable(false, { sampleMode: true }));

  const root = artifactlessCheckout();
  try {
    const run = runBuild(root, '--sample');
    assert.equal(run.status, 0, `--sample must not need the artifact:\n${run.stdout}${run.stderr}`);
    for (const file of ['easylist.json', 'filter-sources.json', 'system-unbreak.json']) {
      assert.ok(fs.existsSync(path.join(root, 'rules', file)), `the sample build must write ${file}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// `@@…$redirect-rule` — an exception to a redirect, resolved across lists
// ---------------------------------------------------------------------------
// uBO reads it as "here, do not serve the stand-in; the request stays
// blocked". The lists write it for sites a stand-in breaks, and they write it
// in unbreak.txt against redirects that filters.txt defines — so, like
// $badfilter, it only works corpus-wide. Before there were real stand-ins the
// lines were dropped as an unsupported option, which was harmless: every
// redirect served the same empty body.

/** Compile `lists` (id → text) the way the build does: parse all, then convert each. */
function compileWithRedirectExceptions(lists) {
  const parsed = Object.fromEntries(Object.entries(lists).map(([id, text]) => [id, parseFilterList(text)]));
  const redirectExceptions = resolveRedirectExceptions(Object.values(parsed));
  const rules = {};
  for (const [id, list] of Object.entries(parsed)) {
    rules[id] = buildDNRRules(list.networkRules, { redirectExceptions }).dnrRules
      .map(({ id: _id, ...rest }) => rest);
  }
  const unmatched = reportUnmatchedRedirectExceptions(redirectExceptions);
  return { parsed, rules, redirectExceptions, unmatched };
}

test('a redirect exception in one list withholds another list\'s redirect — there, and only there', () => {
  const { rules, parsed, unmatched } = compileWithRedirectExceptions({
    filters: '||ads.example/lib.js$script,redirect=googlesyndication_adsbygoogle.js\n||ads.example/lib.js$script',
    unbreak: '@@||ads.example/lib.js$script,redirect-rule,domain=broken.example',
  });

  // The exception compiles to nothing in its own list…
  assert.deepEqual(rules.unbreak, []);
  assert.deepEqual(parsed.unbreak.skippedRecords, [], 'and is not a skip: it was applied');
  assert.equal(unmatched, 0);

  // …and to a block beside the redirect it withholds.
  const redirect = rules.filters.find((r) => r.action.type === 'redirect');
  const blocks = rules.filters.filter((r) => r.action.type === 'block');
  const withheld = blocks.find((r) => r.priority === DNR_PRIORITY.REDIRECT);
  assert.ok(redirect && withheld, 'a redirect, and the block that withholds it');
  assert.deepEqual(withheld.condition, {
    urlFilter: '||ads.example/lib.js',
    isUrlFilterCaseSensitive: false,
    resourceTypes: ['script'],
    initiatorDomains: ['broken.example'],
  });
  // DNR at equal priority: allow > block > redirect. So on broken.example the
  // request is blocked, as uBO leaves it; everywhere else the redirect stands;
  // and an allow would still beat both.
  assert.equal(withheld.priority, redirect.priority);
  assert.ok(DNR_PRIORITY.ALLOW > withheld.priority);
  assert.equal(redirect.condition.initiatorDomains, undefined, 'the redirect itself is untouched');
  assert.equal(rules.filters.filter((r) => r.action.type === 'allow').length, 0, 'never a network allow');
});

test('a redirect exception never blocks more than the redirect it withholds', () => {
  // The exception is wider than the redirect on every axis: host-wide,
  // typeless, unscoped. What ships is the redirect's own condition.
  const { rules } = compileWithRedirectExceptions({
    filters: '||ads.example/lib.js$script,3p,redirect=noopjs,domain=a.example|b.example',
    unbreak: '@@||ads.example^$redirect-rule',
  });
  const withheld = rules.filters.find((r) => r.action.type === 'block');
  const redirect = rules.filters.find((r) => r.action.type === 'redirect');
  assert.deepEqual(withheld.condition, redirect.condition);
});

test('an exception naming a resource excepts that resource only', () => {
  const lists = (token) => ({
    filters: '||ads.example/lib.js$script,redirect=noopjs',
    unbreak: `@@||ads.example/lib.js$script,redirect-rule=${token},domain=broken.example`,
  });
  assert.equal(compileWithRedirectExceptions(lists('noopjs')).rules.filters.length, 2, 'same resource, by alias');
  assert.equal(compileWithRedirectExceptions(lists('noop.js:5')).rules.filters.length, 2, 'a rank does not change which resource');
  const other = compileWithRedirectExceptions(lists('google-ima.js'));
  assert.equal(other.rules.filters.length, 1, 'another resource\'s exception leaves this redirect alone');
  assert.equal(other.unmatched, 1);
});

test('a redirect exception that matches nothing is reported in its own list\'s skip log', () => {
  const { parsed, rules, unmatched } = compileWithRedirectExceptions({
    filters: '||ads.example/lib.js$script,redirect=noopjs',
    unbreak: '@@||googletagmanager.com/gtm.js$script,redirect-rule,domain=site.example',
  });
  assert.equal(unmatched, 1);
  assert.equal(rules.filters.length, 1, 'nothing was withheld');
  assert.deepEqual(parsed.unbreak.skippedRecords.map((r) => [r.reason.split(':')[0], r.line]), [
    ['redirect-exception-unmatched', '@@||googletagmanager.com/gtm.js$script,redirect-rule,domain=site.example'],
  ]);
  assert.deepEqual(parsed.filters.skippedRecords, []);
});

test('a redirect exception the build cannot write down exactly is refused, not widened', () => {
  const refused = (line) => {
    const prepared = prepareRedirectException(parseLine(line));
    assert.ok(prepared.unusable, `${line} must be refused`);
    return prepared.unusable.split(':')[0];
  };
  // Would need one block per redirect in the corpus.
  assert.equal(refused('@@*$xhr,redirect-rule,method=head,domain=site.example'), 'redirect-exception-wildcard');
  // An entity is not a DNR domain. Dropping it would leave the exception unscoped.
  assert.equal(refused('@@||ads.example/lib.js$xhr,redirect-rule,domain=carousell.*'), 'redirect-exception-entity');
  // Dropping an excluded entity would apply the exception where it says not to.
  assert.equal(refused('@@||ads.example/lib.js$redirect-rule,domain=~site.*'), 'redirect-exception-entity');
  assert.equal(refused('@@||ads.example/lib.js$redirect-rule=no-such-resource'), 'redirect-exception-unknown-resource');

  // A mixed list keeps its literal entries: narrower, never wider.
  const mixed = prepareRedirectException(parseLine('@@||ads.example/lib.js$redirect-rule,domain=site.example|carousell.*'));
  assert.deepEqual(mixed.initiatorDomains, ['site.example']);

  const { parsed } = compileWithRedirectExceptions({
    unbreak: '@@*$xhr,redirect-rule,domain=site.example\n@@||ads.example/x$redirect-rule,domain=carousell.*',
  });
  assert.deepEqual(parsed.unbreak.skippedRecords.map((r) => r.reason.split(':')[0]),
    ['redirect-exception-wildcard', 'redirect-exception-entity']);
});

test('$badfilter on a redirect exception cancels that exception, wherever it is written', () => {
  // `X$badfilter` cancels the filter X. X here withholds a stand-in, so
  // cancelling it gives the stand-in back — the directive must never be
  // applied as one more exception.
  const exceptionLine = '@@||ads.example/lib.js$script,redirect-rule,domain=broken.example';
  const acrossLists = compileWithRedirectExceptions({
    filters: '||ads.example/lib.js$script,redirect=noopjs',
    unbreak: exceptionLine,
    quickfixes: `${exceptionLine},badfilter`,
  });
  assert.deepEqual(acrossLists.rules.filters.map((r) => r.action.type), ['redirect'], 'nothing is withheld');
  assert.equal(acrossLists.redirectExceptions.length, 0, 'neither the directive nor its target is an exception');
  assert.equal(acrossLists.unmatched, 0);
  assert.deepEqual(acrossLists.parsed.unbreak.skippedRecords.map((r) => [r.reason.split(':')[0], r.line]),
    [['badfilter-suppressed-cross-list', exceptionLine]]);
  assert.deepEqual(acrossLists.parsed.quickfixes.skippedRecords, [], 'the directive did its job; it is not a skip');

  const sameList = compileWithRedirectExceptions({
    filters: '||ads.example/lib.js$script,redirect=noopjs',
    unbreak: `${exceptionLine}\n@@||ads.example/lib.js$badfilter,domain=broken.example,redirect-rule,script`,
  });
  assert.deepEqual(sameList.rules.filters.map((r) => r.action.type), ['redirect'], 'option order does not matter');
  assert.deepEqual(sameList.parsed.unbreak.skippedRecords.map((r) => r.reason.split(':')[0]), ['badfilter-suppressed']);

  // uBO reads `@@…$redirect=x` and `@@…$redirect-rule=x` as the same exception.
  const eitherSpelling = compileWithRedirectExceptions({
    filters: '||ads.example/lib.js$script,redirect=noopjs',
    unbreak: '@@||ads.example/lib.js$script,redirect=noopjs\n@@||ads.example/lib.js$script,redirect-rule=noopjs,badfilter',
  });
  assert.deepEqual(eitherSpelling.rules.filters.map((r) => r.action.type), ['redirect']);
});

test('$badfilter on a redirect exception (didn\'t re-break): only the exception it names is cancelled', () => {
  const { rules, redirectExceptions, parsed } = compileWithRedirectExceptions({
    filters: '||ads.example/lib.js$script,redirect=noopjs',
    unbreak: [
      '@@||ads.example/lib.js$script,redirect-rule,domain=broken.example',
      // A different scope, a different resource, and a directive with nothing to cancel.
      '@@||ads.example/lib.js$script,redirect-rule,domain=other.example,badfilter',
      '@@||ads.example/lib.js$script,redirect-rule=noopjs,domain=broken.example,badfilter',
    ].join('\n'),
  });
  assert.equal(redirectExceptions.length, 1, 'the exception stands; the two directives are not exceptions');
  assert.deepEqual(rules.filters.map((r) => r.action.type), ['redirect', 'block']);
  assert.deepEqual(rules.filters[1].condition.initiatorDomains, ['broken.example']);
  assert.deepEqual(parsed.unbreak.skippedRecords, []);
});

test('prepareRedirectException reads the exception\'s own scope', () => {
  const prepared = prepareRedirectException(parseLine(
    '@@||securepubads.g.doubleclick.net/tag/js/gpt.js$script,3p,redirect-rule=googletagservices_gpt.js:5,from=WebMD.com|~m.webmd.com'));
  assert.equal(prepared.pattern, '||securepubads.g.doubleclick.net/tag/js/gpt.js');
  assert.equal(prepared.urlFilter, '||securepubads.g.doubleclick.net/tag/js/gpt.js');
  assert.equal(prepared.resourceName, 'googletagservices_gpt.js');
  assert.deepEqual(prepared.types, ['script']);
  assert.equal(prepared.thirdParty, true);
  assert.deepEqual(prepared.initiatorDomains, ['webmd.com']);
  assert.deepEqual(prepared.excludedInitiatorDomains, ['m.webmd.com']);
  assert.equal(prepared.matches, 0);

  const bare = prepareRedirectException(parseLine('@@||outbrain.com^$redirect-rule,domain=stuff.co.nz'));
  assert.equal(bare.resourceName, null, 'a bare redirect-rule excepts every resource');
  assert.equal(bare.types, null);
});

// ---------------------------------------------------------------------------
// The vendored snapshots, compiled
// ---------------------------------------------------------------------------

test('every $redirect= filter in the vendored lists compiles to a resource this project has', () => {
  const parsed = FILTER_LISTS.map((list) => ({
    id: list.id,
    list: parseFilterList(fs.readFileSync(vendoredListPath(list.id), 'utf8')),
  }));
  const redirectExceptions = resolveRedirectExceptions(parsed.map((p) => p.list));

  const targets = new Map();
  let redirectFilters = 0;
  const refused = [];
  for (const { id, list } of parsed) {
    redirectFilters += list.networkRules.filter((r) => !r.exception && r.options.redirect !== null).length;
    const { dnrRules, droppedRecords } = buildDNRRules(list.networkRules, { redirectExceptions });
    for (const drop of droppedRecords) {
      if (/^redirect-(unknown-resource|navigation)/.test(drop.reason)) refused.push(`${id}: ${drop.pattern} — ${drop.reason}`);
    }
    for (const rule of dnrRules) {
      const redirect = rule.action.redirect;
      if (rule.action.type !== 'redirect' || redirect.transform) continue;
      assert.equal(typeof (redirect.extensionPath ?? redirect.url), 'string');
      if (redirect.url) assert.match(redirect.url, /^data:[a-z]+\/[a-z0-9.+-]+(;base64)?,/, 'inline redirects are data: URLs');
      const key = redirect.extensionPath ?? 'inline';
      targets.set(key, (targets.get(key) ?? 0) + 1);
      assert.ok(!(rule.condition.resourceTypes ?? []).includes('main_frame'), `${id}: a redirect answers a navigation`);
      if (!rule.condition.resourceTypes) {
        assert.ok(rule.condition.excludedResourceTypes?.includes('main_frame'),
          `${id}: a typeless redirect must exclude the navigation explicitly`);
      }
      if (redirect.extensionPath) {
        assert.ok(!(rule.condition.resourceTypes ?? []).includes('xmlhttprequest'), `${id}: an XHR sent to a packaged file`);
        assert.ok(fs.existsSync(path.join(REPO_ROOT, redirect.extensionPath)), `${redirect.extensionPath} does not exist`);
      }
    }
  }

  assert.deepEqual(refused, [], 'a list names a resource the table lacks, or redirects only a navigation');
  assert.ok(redirectFilters > 800, `expected the snapshots to carry redirect filters, saw ${redirectFilters}`);
  // The stand-in most filters ask for, and the one that used to be an empty script.
  assert.ok(targets.get('/web_accessible_resources/google-ima.js') > 150);
  assert.ok(targets.get('/web_accessible_resources/noop-1s.mp4') > 20);
  assert.ok(targets.get('inline') > 100);

  // The exceptions that can be applied are, and the rest are accounted for.
  const applied = redirectExceptions.filter((e) => e.matches > 0).length;
  assert.ok(applied >= 10, `redirect exceptions applied: ${applied}`);
});

// ---------------------------------------------------------------------------
// `$redirect-rule=` joined to the block rules that ship
// ---------------------------------------------------------------------------
// The filter says "if this is blocked, serve a stand-in instead". Which
// requests are blocked is known when the lists are compiled together, so the
// host-anchored form can be decided then — and only then: the same line with
// no block behind it would rewrite a request nothing blocks.
//
// Rulesets are switched on and off at run time, one file at a time, so "a
// block behind it" has to mean a block in the same file. The redirect ships
// directly after the block rule it stands on, in that rule's list.

/** Parse `lists` (id → text) and run the corpus passes the build runs, in its order. */
function settleLists(lists) {
  const shipped = Object.entries(lists).map(([id, text]) => ({ id, parsed: parseFilterList(text) }));
  const badfilterKeys = new Set(shipped.flatMap(({ parsed }) => [...parsed.badfilterKeys]));
  for (const entry of shipped) {
    entry.networkRules = applyBadfilterSuppression(entry.parsed.networkRules, badfilterKeys).rules;
  }
  const join = resolveRedirectRuleCandidates(shipped);
  const redirectExceptions = resolveRedirectExceptions(shipped.map((entry) => entry.parsed));
  const siteRedirects = build.resolveSiteRedirectRules(shipped.map((entry) => entry.parsed));
  const built = {};
  const siteJoin = {};
  const strip = ({ id: _id, ...rest }) => rest;
  for (const entry of shipped) {
    built[entry.id] = buildDNRRules(entry.networkRules, { redirectExceptions, joinedRedirects: join.joined });
    // Each list is one ruleset file here; the site-wide stand-ins are made
    // from it once it is complete, as the build makes them.
    siteJoin[entry.id] = build.joinSiteRedirects(built[entry.id].dnrRules, siteRedirects, { redirectExceptions }).map(strip);
  }
  reportUnmatchedRedirectExceptions(redirectExceptions);
  const unshipped = reportUnshippedRedirectRules(join.candidates);
  build.reportSiteRedirectRules(siteRedirects);
  return {
    // Of the host-anchored filters: how many became rules, how many did not.
    totals: { emitted: unshipped.emitted, skipped: join.skipped + unshipped.skipped },
    built,
    // What the site-wide filters added to each list's file.
    siteJoin,
    rules: Object.fromEntries(shipped.map((entry) => [entry.id, built[entry.id].dnrRules.map(strip)])),
    skips: Object.fromEntries(shipped.map((entry) => [
      entry.id,
      entry.parsed.skippedRecords.map((record) => [record.reason.split(':')[0], record.line]),
    ])),
  };
}

test('a host-anchored redirect-rule ships next to the block that covers it, in that block\'s list', () => {
  const { totals, rules, built, skips } = settleLists({
    easylist: '||first.example^\n||coinzillatag.example^$third-party\n||last.example^',
    filters: '||coinzillatag.example^$script,redirect-rule=noopjs',
  });
  assert.deepEqual(totals, { emitted: 1, skipped: 0 });
  assert.deepEqual(skips.filters, []);

  // Not in the list that wrote it: that list can be on while the block is off.
  assert.deepEqual(rules.filters, []);
  // In the block's list, directly behind the block, one band above it.
  assert.deepEqual(rules.easylist.map((r) => [r.condition.urlFilter, r.action.type]), [
    ['||first.example^', 'block'],
    ['||coinzillatag.example^', 'block'],
    ['||coinzillatag.example^', 'redirect'],
    ['||last.example^', 'block'],
  ]);
  assert.deepEqual(rules.easylist[2], {
    priority: DNR_PRIORITY.REDIRECT,
    condition: {
      urlFilter: '||coinzillatag.example^',
      isUrlFilterCaseSensitive: false,
      resourceTypes: ['script'],
      domainType: 'thirdParty',
    },
    action: { type: 'redirect', redirect: { extensionPath: '/web_accessible_resources/noop.js' } },
  });
  assert.ok(rules.easylist[2].priority > rules.easylist[1].priority, 'the stand-in replaces the block');
  assert.equal(rules.easylist[2].condition.domainType, 'thirdParty',
    'only where the block applies: first-party requests to the host are not blocked');

  // The build is told which rules must not be cut off from the one before.
  const { dnrRules, tied } = built.easylist;
  assert.deepEqual(dnrRules.map((rule) => tied.has(rule)), [false, false, true, false]);
  assert.equal(built.filters.tied.size, 0);
});

test('a redirect-rule with nothing to replace stays out of the build, with the reason logged', () => {
  const { totals, rules, skips, siteJoin } = settleLists({
    easylist: '||something-else.example^',
    filters: '||coinzillatag.example^$script,redirect-rule=noopjs\n*$script,redirect-rule=noopjs,domain=site.example',
  });
  assert.deepEqual(totals, { emitted: 0, skipped: 1 });
  assert.deepEqual(rules.filters, [], 'an unconditional redirect would rewrite a request nothing blocks');
  assert.equal(rules.easylist.length, 1);
  assert.deepEqual(skips.filters, [
    ['redirect-rule-no-block', '||coinzillatag.example^$script,redirect-rule=noopjs'],
  ]);
  // The site-wide filter stands on whatever is blocked outright, so it has
  // something to stand on here: in the file of the block, for that host, on
  // its site — and nothing in the list that wrote it, which blocks nothing.
  assert.deepEqual(siteJoin.filters, []);
  assert.deepEqual(siteJoin.easylist, [{
    priority: DNR_PRIORITY.REDIRECT,
    condition: { requestDomains: ['something-else.example'], initiatorDomains: ['site.example'], resourceTypes: ['script'] },
    action: { type: 'redirect', redirect: { extensionPath: '/web_accessible_resources/noop.js' } },
  }]);

  // With no block anywhere it is logged, as the host-anchored one is.
  const alone = settleLists({ filters: '*$script,redirect-rule=noopjs,domain=site.example' });
  assert.deepEqual(alone.siteJoin.filters, []);
  assert.deepEqual(alone.skips.filters, [['redirect-rule-site-no-block', '*$script,redirect-rule=noopjs,domain=site.example']]);
});

test('$badfilter: a cancelled block is not stood on, and a cancelled redirect-rule is not joined', () => {
  // The join reads what ships, so it runs after corpus-wide suppression.
  const cancelledBlock = settleLists({
    easylist: '||coinzillatag.example^',
    unbreak: '||coinzillatag.example^$badfilter',
    filters: '||coinzillatag.example^$script,redirect-rule=noopjs',
  });
  assert.deepEqual(cancelledBlock.totals, { emitted: 0, skipped: 1 });
  assert.deepEqual(cancelledBlock.rules.easylist, []);

  // The directive may sit in any list, and names the filter it cancels in full.
  const cancelledFilter = settleLists({
    easylist: '||coinzillatag.example^',
    filters: '||coinzillatag.example^$script,redirect-rule=noopjs\n||coinzillatag.example^$image,redirect-rule=1x1.gif',
    unbreak: '||coinzillatag.example^$redirect-rule=noopjs,script,badfilter',
  });
  assert.deepEqual(cancelledFilter.totals, { emitted: 1, skipped: 1 }, 'the directive is not itself a filter to emit');
  assert.deepEqual(cancelledFilter.skips.filters, [
    ['badfilter-suppressed-cross-list', '||coinzillatag.example^$script,redirect-rule=noopjs'],
  ]);
  assert.deepEqual(cancelledFilter.rules.easylist.map((r) => [r.action.type, r.condition.resourceTypes]), [
    ['block', undefined],
    ['redirect', ['image']],
  ]);
  assert.deepEqual(cancelledFilter.rules.unbreak, []);
});

test('a joined redirect-rule is an ordinary redirect: split for XHR, ranked, and open to exceptions', () => {
  const { rules, built } = settleLists({
    easylist: '||mstm.example.com^',
    filters: '||mstm.example.com^$script,xhr,redirect-rule=noopjs:5',
    unbreak: '@@||mstm.example.com^$script,redirect-rule,domain=broken.example',
  });
  assert.deepEqual(rules.filters, []);
  const redirects = rules.easylist.filter((r) => r.action.type === 'redirect');
  assert.deepEqual(redirects.map((r) => r.condition.resourceTypes), [['script'], ['xmlhttprequest']]);
  assert.equal(redirects[0].action.redirect.extensionPath, '/web_accessible_resources/noop.js');
  assert.match(redirects[1].action.redirect.url, /^data:text\/javascript;base64,/, 'an XHR is answered inline');
  assert.ok(redirects.every((r) => r.priority === DNR_PRIORITY.REDIRECT + 1), 'the rank applies');

  // The block that withholds the stand-in on the excepted site travels with it.
  const withheld = rules.easylist.filter((r) => r.action.type === 'block' && r.priority !== DNR_PRIORITY.BLOCK);
  assert.equal(withheld.length, 1);
  assert.deepEqual(withheld[0].condition.initiatorDomains, ['broken.example']);
  assert.deepEqual(withheld[0].condition.resourceTypes, ['script']);
  assert.equal(withheld[0].priority, redirects[0].priority);
  const { dnrRules, tied } = built.easylist;
  assert.deepEqual(dnrRules.map((rule) => tied.has(rule)), [false, true, true, true]);
});

test('the band of a joined redirect is the block\'s, and $important on the filter only shields it from exceptions', () => {
  // Over an $important block: the important band, or the block would win.
  // The filter is not $important itself, so an exception may still withhold it.
  const lifted = settleLists({
    easylist: '||imp.example^$important',
    filters: '||imp.example^$script,redirect-rule=noopjs',
    unbreak: '@@||imp.example^$script,redirect-rule,domain=broken.example',
  });
  assert.deepEqual(lifted.rules.easylist.map((r) => [r.action.type, r.priority, r.condition.initiatorDomains]), [
    ['block', DNR_PRIORITY.IMPORTANT_BLOCK, undefined],
    ['redirect', DNR_PRIORITY.IMPORTANT_REDIRECT, undefined],
    ['block', DNR_PRIORITY.IMPORTANT_REDIRECT, ['broken.example']],
  ]);

  // Over a plain block: the plain band, where an ordinary exception for the
  // request still un-blocks it — $important on a redirect-rule never blocked
  // anything. What it does do is refuse `@@…$redirect-rule`.
  const shielded = settleLists({
    easylist: '||plain.example^',
    filters: '||plain.example^$script,important,redirect-rule=noopjs',
    unbreak: '@@||plain.example^$script,redirect-rule,domain=broken.example',
  });
  assert.deepEqual(shielded.rules.easylist.map((r) => [r.action.type, r.priority]), [
    ['block', DNR_PRIORITY.BLOCK],
    ['redirect', DNR_PRIORITY.REDIRECT],
  ]);
  assert.ok(DNR_PRIORITY.REDIRECT < DNR_PRIORITY.ALLOW);
  assert.deepEqual(shielded.skips.unbreak.map(([reason]) => reason), ['redirect-exception-unmatched']);
});

test('a join is only as good as its block: one that does not ship carries nothing', () => {
  // A duplicate block is dropped by the build; its twin carries the redirect, once.
  const twins = settleLists({
    easylist: '||dup.example^\n||other.example^\n||dup.example^',
    filters: '||dup.example^$script,redirect-rule=noopjs',
  });
  assert.deepEqual(twins.totals, { emitted: 1, skipped: 0 });
  assert.deepEqual(twins.rules.easylist.map((r) => [r.condition.urlFilter, r.action.type]), [
    ['||dup.example^', 'block'],
    ['||dup.example^', 'redirect'],
    ['||other.example^', 'block'],
  ]);

  // A block the converter refuses takes its redirect with it, and the filter
  // is logged in its own list as not shipped.
  const block = parseLine('||gone.example^');
  const candidate = { line: '||gone.example^$script,redirect-rule=noopjs', source: { skippedRecords: [] }, shipped: 0 };
  const redirect = parseLine('||gone.example^$script,redirect=noopjs');
  const refused = { ...block, options: { ...block.options, badfilter: true } }; // converts to nothing
  const { dnrRules, tied } = buildDNRRules([refused], { joinedRedirects: new Map([[refused, [{ rule: redirect, candidate }]]]) });
  assert.deepEqual(dnrRules, []);
  assert.equal(tied.size, 0);
  assert.deepEqual(reportUnshippedRedirectRules([candidate]), { emitted: 0, skipped: 1 });
  assert.equal(candidate.source.skippedRecords.length, 1);
  assert.match(candidate.source.skippedRecords[0].reason, /^redirect-rule-not-shipped:/);
  assert.equal(candidate.source.skippedRecords[0].line, candidate.line);

  // The same join over a block that does ship.
  const kept = buildDNRRules([block], { joinedRedirects: new Map([[block, [{ rule: redirect, candidate }]]]) });
  assert.deepEqual(kept.dnrRules.map((r) => r.action.type), ['block', 'redirect']);
  assert.equal(candidate.shipped, 1);
});

test('a joined redirect is deduplicated only against its own block\'s', () => {
  const shape = (rules) => rules.map((r) => [r.condition.urlFilter, r.action.type, r.condition.domainType ?? 'any']);

  // Two blocks cover the filter with the same overlap. They may ship in
  // different files, so each keeps its own copy.
  const twoBlocks = settleLists({
    easylist: '||ads.example^\n||between.example^\n||ads.example^$third-party',
    filters: '||ads.example^$script,3p,redirect-rule=noopjs',
  });
  assert.deepEqual(shape(twoBlocks.rules.easylist), [
    ['||ads.example^', 'block', 'any'],
    ['||ads.example^', 'redirect', 'thirdParty'],
    ['||between.example^', 'block', 'any'],
    ['||ads.example^', 'block', 'thirdParty'],
    ['||ads.example^', 'redirect', 'thirdParty'],
  ]);
  assert.deepEqual(twoBlocks.totals, { emitted: 1, skipped: 0 });

  // A `$redirect=` filter the list wrote itself is not conditional on any
  // block. It is neither dropped for looking like a joined one, nor is the
  // joined one dropped for looking like it — in either order.
  for (const easylist of [
    '||ads.example^\n||ads.example^$script,redirect=noopjs',
    '||ads.example^$script,redirect=noopjs\n||ads.example^',
  ]) {
    const { rules, built } = settleLists({ easylist, filters: '||ads.example^$script,redirect-rule=noopjs' });
    assert.equal(rules.easylist.filter((r) => r.action.type === 'redirect').length, 2, easylist);
    const { dnrRules, tied } = built.easylist;
    const blockAt = dnrRules.findIndex((r) => r.action.type === 'block');
    assert.equal(tied.has(dnrRules[blockAt + 1]), true, 'the joined one is the one behind the block');
    assert.equal(tied.size, 1);
  }

  // The same line in two lists is one redirect behind the block, and both
  // lines count as emitted.
  const sameLine = settleLists({
    easylist: '||ads.example^',
    filters: '||ads.example^$script,redirect-rule=noopjs',
    unbreak: '||ads.example^$redirect-rule=noopjs,script',
  });
  assert.deepEqual(shape(sameLine.rules.easylist), [
    ['||ads.example^', 'block', 'any'],
    ['||ads.example^', 'redirect', 'any'],
  ]);
  assert.deepEqual(sameLine.totals, { emitted: 2, skipped: 0 });
  assert.deepEqual([sameLine.skips.filters, sameLine.skips.unbreak], [[], []]);
});

test('files are cut so that a joined redirect stays with its block', () => {
  const rule = (name) => ({ name });
  const [a, b, rb1, rb2, c, d] = ['a', 'b', 'rb1', 'rb2', 'c', 'd'].map(rule);
  const tied = new Set([rb1, rb2]);
  const names = ({ shards }) => shards.map((shard) => shard.map((r) => r.name).join(' '));

  // A cut that would fall between `b` and what stands on it moves back to before `b`.
  assert.deepEqual(names(sliceIntoShards([a, b, rb1, rb2, c, d], 3, 3, tied)), ['a', 'b rb1 rb2', 'c d']);
  assert.deepEqual(names(sliceIntoShards([a, b, rb1, rb2, c, d], 3, 2, tied)).slice(0, 1), ['a']);
  // Where no rule is tied this is plain slicing, empty trailing files included.
  assert.deepEqual(names(sliceIntoShards([a, b, c, d], 3, 2)), ['a b', 'c d', '']);
  assert.deepEqual(names(sliceIntoShards([a, b, c, d], 3, 3, tied)), ['a b c', 'd', '']);
  assert.deepEqual(names(sliceIntoShards([], 2, 3, tied)), ['', '']);

  // What does not fit is counted, never dropped without a number.
  assert.equal(sliceIntoShards([a, b, c, d], 1, 3).overflow, 1);
  assert.equal(sliceIntoShards([a, b, rb1, rb2, c, d], 2, 3, tied).overflow, 2, 'the early cut costs room at the end');
  assert.equal(sliceIntoShards([a, b, rb1, rb2, c, d], 3, 3, tied).overflow, 0);
  // A group longer than a file cannot be kept whole; it is cut rather than lost.
  const long = sliceIntoShards([b, rb1, rb2, c], 2, 2, tied);
  assert.deepEqual(names(long), ['b rb1', 'rb2 c']);
  assert.equal(long.overflow, 0);

  // Exceptions are hoisted to the front for sharding; a tied rule is never one,
  // so it stays behind its block.
  const allow = { action: { type: 'allow' } };
  const blockRule = { action: { type: 'block' } };
  const redirectRule = { action: { type: 'redirect' } };
  const lastBlock = { action: { type: 'block' } };
  assert.deepEqual(orderRulesForSharding([blockRule, redirectRule, allow, lastBlock]), [allow, blockRule, redirectRule, lastBlock]);
});

test('files are cut so that everything one filter compiles to stays together', () => {
  // A `$redirect=` filter can be several rules: one per target, a block for
  // a navigation, and a block for each site an exception withholds the
  // stand-in on. Cut between them, and a file that ships alone — the first
  // shard of a large list, or as many as the rule budget allows — serves the
  // stand-in on the very site the lists said it breaks.
  const filters = parseFilterList([
    '||a.example^',
    '||b.example^',
    '||cdn.example/trace$xhr,redirect=noop.txt',
    '||c.example^',
    '||d.example^',
  ].join('\n'));
  const unbreak = parseFilterList('@@||cdn.example/trace$xhr,redirect-rule,domain=site.example');
  const redirectExceptions = resolveRedirectExceptions([filters, unbreak]);
  const { dnrRules, tied } = buildDNRRules(filters.networkRules, { redirectExceptions });
  assert.deepEqual(dnrRules.map((r) => [r.action.type, r.priority]), [
    ['block', DNR_PRIORITY.BLOCK], ['block', DNR_PRIORITY.BLOCK],
    ['redirect', DNR_PRIORITY.REDIRECT], ['block', DNR_PRIORITY.REDIRECT],
    ['block', DNR_PRIORITY.BLOCK], ['block', DNR_PRIORITY.BLOCK],
  ]);
  assert.deepEqual(dnrRules.map((r) => tied.has(r)), [false, false, false, true, false, false],
    'the block that withholds the stand-in is tied to the redirect before it');

  // Three to a file would end the first file on the redirect.
  const { shards } = sliceIntoShards(orderRulesForSharding(dnrRules), 2, 3, tied);
  assert.deepEqual(shards.map((shard) => shard.map((r) => r.action.type)), [
    ['block', 'block'],
    ['redirect', 'block', 'block'],
  ]);
  assert.deepEqual(shards[1][1].condition.initiatorDomains, ['site.example']);

  // The same for a filter that is one rule per target, and one that also blocks a navigation.
  const twoTargets = buildDNRRules([parseLine('||cdn.example/lib.js$script,xhr,redirect=noopjs')]);
  assert.deepEqual(twoTargets.dnrRules.map((r) => twoTargets.tied.has(r)), [false, true]);
  const withNavigation = buildDNRRules([parseLine('||cdn.example^$doc,frame,redirect=noop.html')]);
  assert.deepEqual(withNavigation.dnrRules.map((r) => withNavigation.tied.has(r)), [false, true]);

  // A filter that is one rule ties nothing, and a duplicate that was dropped
  // is not what the next rule is tied to.
  const plain = buildDNRRules([parseLine('||a.example^'), parseLine('||a.example^'), parseLine('||b.example^')]);
  assert.equal(plain.dnrRules.length, 2);
  assert.equal(plain.tied.size, 0);
});

test('the vendored lists: every joined redirect-rule sits in one file with a block that covers it', () => {
  const shipped = FILTER_LISTS.map((list) => ({
    id: list.id,
    parsed: parseFilterList(fs.readFileSync(vendoredListPath(list.id), 'utf8')),
  }));
  const badfilterKeys = new Set(shipped.flatMap(({ parsed }) => [...parsed.badfilterKeys]));
  for (const entry of shipped) {
    entry.networkRules = applyBadfilterSuppression(entry.parsed.networkRules, badfilterKeys).rules;
  }
  const candidates = shipped.reduce((n, entry) => n + entry.parsed.redirectRuleCandidates.length, 0);
  const join = resolveRedirectRuleCandidates(shipped);
  assert.equal(join.candidates.length + join.skipped, candidates, 'every candidate is either joined or skipped');
  assert.equal(shipped.flatMap((entry) => entry.parsed.skippedRecords)
    .filter((r) => /^redirect-rule-(no-block|unsupported)/.test(r.reason) && r.line.startsWith('||')).length,
  join.skipped, 'and every skipped one is in its list\'s log');

  const subsetOf = (inner, outer) => !outer || (inner ?? []).length > 0 && inner.every((x) => outer.includes(x));
  const plainBlock = (rule) => rule.action.type === 'block'
    && (rule.priority === DNR_PRIORITY.BLOCK || rule.priority === DNR_PRIORITY.IMPORTANT_BLOCK);
  let tiedRules = 0;
  let ownRules = 0;
  for (const entry of shipped) {
    const config = LIST_CONFIG[entry.id] || { parts: 1 };
    // Converted the way the build converts, bare hosts merged: a block that a
    // redirect stands on must come out of that as a rule of its own.
    const { dnrRules, tied } = buildDNRRules(entry.networkRules, conversionOptionsFor(entry.id, { joinedRedirects: join.joined }));
    const { shards } = sliceIntoShards(orderRulesForSharding(dnrRules), config.parts, MAX_PER_FILE, tied);
    for (const shard of shards) {
      let anchor = null;
      for (const rule of shard) {
        if (!tied.has(rule)) { anchor = rule; continue; }
        const where = `${entry.id}: ${rule.condition.urlFilter}`;
        assert.ok(anchor, `${where} opens a file, cut off from the rule it belongs with`);
        if (!plainBlock(anchor)) {
          // The rest of one `$redirect=` filter's own rules: another target
          // at the same priority, or a block (see the test above).
          ownRules += 1;
          assert.equal(anchor.action.type, 'redirect', `${where} is tied to neither a block nor its own filter`);
          assert.ok(rule.action.type === 'block' || rule.priority === anchor.priority, where);
          continue;
        }
        tiedRules += 1;
        // Enabled together, one band apart, and never wider than the block.
        assert.equal(anchor.action.type, 'block', where);
        assert.equal(rule.action.type, 'redirect', where);
        assert.ok(rule.priority > anchor.priority && rule.priority < DNR_PRIORITY.IMPORTANT_BLOCK
          || rule.priority > DNR_PRIORITY.IMPORTANT_BLOCK && anchor.priority === DNR_PRIORITY.IMPORTANT_BLOCK, where);
        assert.ok(patternCovers(anchor.condition.urlFilter, rule.condition.urlFilter), `${where} is not covered by ${anchor.condition.urlFilter}`);
        assert.ok(!anchor.condition.domainType || anchor.condition.domainType === rule.condition.domainType, where);
        assert.ok(!rule.condition.resourceTypes?.includes('main_frame'), where);
        if (anchor.condition.resourceTypes) assert.ok(subsetOf(rule.condition.resourceTypes, anchor.condition.resourceTypes), where);
        assert.ok(subsetOf(rule.condition.initiatorDomains, anchor.condition.initiatorDomains), where);
        for (const field of ['requestDomains', 'excludedRequestDomains', 'requestMethods', 'excludedRequestMethods', 'responseHeaders']) {
          assert.equal(anchor.condition[field], undefined, `${where}: a block limited by ${field} is not stood on`);
        }
      }
    }
  }

  const totals = reportUnshippedRedirectRules(join.candidates);
  assert.equal(totals.emitted + totals.skipped, join.candidates.length);
  assert.ok(candidates >= 60, `host-anchored redirect-rule filters in the snapshots: ${candidates}`);
  // A floor and a ceiling: the join must find the third-party ad hosts the
  // lists plainly block, and must not start emitting what nothing covers.
  assert.ok(totals.emitted >= 30, `emitted ${totals.emitted} of ${candidates}`);
  assert.ok(candidates - totals.emitted >= 20, `left skipped: ${candidates - totals.emitted} of ${candidates}`);
  assert.ok(tiedRules >= totals.emitted, 'each emitted filter added at least one rule');
  assert.ok(ownRules >= 50, `rules kept with the first rule of their own filter: ${ownRules}`);

  // The site-wide form is untouched by this: it has a join of its own
  // (scripts/redirect-rule-sites.test.mjs), and none is skipped at parse time.
  const siteWide = shipped.reduce((n, entry) => n + entry.parsed.redirectRuleSiteCandidates.length, 0);
  assert.ok(siteWide > 300, `site-wide redirect-rule filters kept for their join: ${siteWide}`);
  assert.deepEqual(shipped.flatMap((entry) => entry.parsed.skippedRecords)
    .filter((record) => /^redirect-rule-unsupported/.test(record.reason) && /^\*?\$/.test(record.line)), []);
});
