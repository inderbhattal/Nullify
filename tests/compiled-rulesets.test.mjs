import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as build from '../scripts/build-rules.mjs';
import { headerActions, outcome } from './helpers/dnr-reference.mjs';

const { MAX_PER_FILE, MAX_HOSTS_PER_MERGED_RULE, hostLineOf, DNR_PRIORITY, HEADER_RULE_ID_START } = build;

/**
 * Opens every compiled ruleset the manifest ships and checks the shapes Chrome
 * would otherwise reject *silently*: a static ruleset that fails to load is
 * dropped at extension load with a console line nobody reads, and the user
 * simply gets no blocking from that list (§5.16, second half).
 *
 * rules/*.json (all but system-unbreak.json) are gitignored build products,
 * so on a clone that has not run `npm run build:rules` this file SKIPS, the
 * way wasm-parity does for a missing artifact. In CI the release job compiles
 * the rules and runs this file right after (build.yml). To point it at another
 * directory — the red-first run against a deliberately corrupted copy — set
 * RULES_DIR=/path/to/dir.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RULES_DIR = process.env.RULES_DIR
  ? path.resolve(process.env.RULES_DIR)
  : path.join(ROOT, 'rules');

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const resources = manifest.declarative_net_request?.rule_resources ?? [];

const skip = fs.existsSync(path.join(RULES_DIR, 'easylist.json'))
  ? false
  : `compiled rulesets not built in ${RULES_DIR} (run \`npm run build:rules\`)`;

// chrome.declarativeNetRequest enums. Anything outside these makes Chrome
// reject the whole ruleset, not the one rule.
const RESOURCE_TYPES = new Set([
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport',
  'webbundle', 'other',
]);
const REQUEST_METHODS = new Set([
  'connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put', 'other',
]);
const ACTION_TYPES = new Set([
  'block', 'redirect', 'allow', 'upgradeScheme', 'modifyHeaders', 'allowAllRequests',
]);
const DOMAIN_LIST_KEYS = [
  'initiatorDomains', 'excludedInitiatorDomains',
  'requestDomains', 'excludedRequestDomains',
  'domains', 'excludedDomains', // pre-Chrome-101 spellings, still accepted
];

const isAscii = (s) => /^[\x00-\x7F]*$/.test(s);

function rulesetPath(entry) {
  // manifest paths are repo-relative (`rules/easylist.json`); RULES_DIR
  // stands in for the `rules/` directory.
  return path.join(RULES_DIR, path.basename(entry.path));
}

function loadRules(entry) {
  const file = rulesetPath(entry);
  assert.ok(fs.existsSync(file), `${entry.id}: ${entry.path} is missing`);
  let rules;
  try {
    rules = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    assert.fail(`${entry.id}: ${entry.path} is not valid JSON: ${err.message}`);
  }
  assert.ok(Array.isArray(rules), `${entry.id}: ${entry.path} must parse to an array`);
  return rules;
}

function checkRule(listId, rule) {
  const where = `${listId} rule #${rule?.id}`;
  assert.ok(rule && typeof rule === 'object', `${listId}: every rule must be an object`);
  assert.ok(Number.isInteger(rule.id) && rule.id >= 1, `${where}: id must be an integer >= 1`);
  if (rule.priority !== undefined) {
    assert.ok(Number.isInteger(rule.priority) && rule.priority >= 1,
      `${where}: priority must be an integer >= 1, got ${rule.priority}`);
  }

  const cond = rule.condition;
  assert.ok(cond && typeof cond === 'object', `${where}: missing condition`);
  const action = rule.action;
  assert.ok(action && ACTION_TYPES.has(action.type), `${where}: bad action.type ${action?.type}`);

  if (cond.regexFilter !== undefined) {
    assert.equal(typeof cond.regexFilter, 'string', `${where}: regexFilter must be a string`);
    assert.ok(isAscii(cond.regexFilter), `${where}: regexFilter must be ASCII: ${cond.regexFilter}`);
    assert.doesNotThrow(() => new RegExp(cond.regexFilter),
      `${where}: regexFilter does not compile: ${cond.regexFilter}`);
  }
  if (cond.urlFilter !== undefined) {
    assert.equal(typeof cond.urlFilter, 'string', `${where}: urlFilter must be a string`);
    assert.ok(cond.urlFilter.length > 0, `${where}: urlFilter must be non-empty`);
    assert.ok(isAscii(cond.urlFilter), `${where}: urlFilter must be ASCII: ${cond.urlFilter}`);
  }

  for (const key of DOMAIN_LIST_KEYS) {
    if (cond[key] === undefined) continue;
    assert.ok(Array.isArray(cond[key]) && cond[key].length > 0,
      `${where}: ${key} must be a non-empty array`);
    for (const d of cond[key]) {
      assert.ok(typeof d === 'string' && d.length > 0, `${where}: ${key} entry must be a non-empty string`);
      assert.ok(isAscii(d) && d === d.toLowerCase(), `${where}: ${key} entry must be lowercase ASCII: ${d}`);
    }
  }

  for (const key of ['requestMethods', 'excludedRequestMethods']) {
    if (cond[key] === undefined) continue;
    assert.ok(Array.isArray(cond[key]) && cond[key].length > 0, `${where}: ${key} must be a non-empty array`);
    for (const m of cond[key]) {
      assert.ok(REQUEST_METHODS.has(m), `${where}: ${key} has unknown method ${m}`);
    }
  }

  for (const key of ['resourceTypes', 'excludedResourceTypes']) {
    if (cond[key] === undefined) continue;
    assert.ok(Array.isArray(cond[key]) && cond[key].length > 0, `${where}: ${key} must be a non-empty array`);
    for (const t of cond[key]) {
      assert.ok(RESOURCE_TYPES.has(t), `${where}: ${key} has unknown resource type ${t}`);
    }
  }

  if (action.type === 'modifyHeaders') {
    // Chrome rejects the ruleset for a header rule with nothing to do, an
    // operation it does not know, or an append/set with no value.
    const lists = [action.requestHeaders, action.responseHeaders].filter((list) => list !== undefined);
    assert.ok(lists.length > 0, `${where}: modifyHeaders must modify a request or a response header`);
    for (const list of lists) {
      assert.ok(Array.isArray(list) && list.length > 0, `${where}: a header list must be a non-empty array`);
      for (const info of list) {
        assert.ok(typeof info.header === 'string' && /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(info.header),
          `${where}: header name must be a lower-case token, got ${info.header}`);
        assert.ok(['append', 'set', 'remove'].includes(info.operation), `${where}: unknown header operation ${info.operation}`);
        if (info.operation === 'remove') assert.equal(info.value, undefined, `${where}: remove takes no value`);
        else assert.ok(typeof info.value === 'string' && /^[\x20-\x7E]+$/.test(info.value), `${where}: ${info.operation} needs a printable ASCII value`);
      }
    }
  }

  if (action.type === 'allowAllRequests') {
    // Chrome rejects the ruleset if allowAllRequests names any other type.
    const types = cond.resourceTypes;
    assert.ok(Array.isArray(types) && types.length > 0,
      `${where}: allowAllRequests must declare resourceTypes`);
    for (const t of types) {
      assert.ok(t === 'main_frame' || t === 'sub_frame',
        `${where}: allowAllRequests may only carry main_frame/sub_frame, got ${t}`);
    }
  }
}

test('manifest declares at least one static ruleset', () => {
  assert.ok(resources.length > 0, 'manifest.json has no rule_resources');
});

for (const entry of resources) {
  test(`compiled ruleset ${entry.id} (${entry.path}) is a valid DNR ruleset`, { skip }, () => {
    const rules = loadRules(entry);
    assert.ok(rules.length <= MAX_PER_FILE,
      `${entry.id}: ${rules.length} rules exceeds MAX_PER_FILE (${MAX_PER_FILE})`);

    const ids = new Set();
    for (const rule of rules) {
      checkRule(entry.id, rule);
      assert.ok(!ids.has(rule.id), `${entry.id}: duplicate rule id ${rule.id}`);
      ids.add(rule.id);
    }
  });
}

// ---------------------------------------------------------------------------
// Bare `||host^` filters share `requestDomains` rules (scripts/build-rules.mjs,
// `mergeHostBlocks`). One such rule can name 10,000 hosts, so one entry Chrome
// cannot read would cost all of them: every entry is checked here as Chrome
// will see it, in what was actually written to disk.
//
// Nothing here is a count of rules. Whether the lists fit the 30,000 static
// rules Chrome guarantees is decided by the lists, not by the compiler, and
// the build reports it (`describeStaticRuleBudget`).
// ---------------------------------------------------------------------------

const BARE_HOST_FILTER = /^\|\|((?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+)\^$/;

test('every host a compiled rule names in requestDomains is one a request can have', { skip }, () => {
  let namedHosts = 0;
  let leftAlone = 0;
  for (const entry of resources) {
    for (const rule of loadRules(entry)) {
      const domains = rule.condition?.requestDomains;
      if (domains === undefined) {
        // A block that is still one bare hostname to a rule.
        const bare = rule.action.type === 'block' ? BARE_HOST_FILTER.exec(rule.condition?.urlFilter ?? '') : null;
        if (bare && !/^\d+$/.test(bare[1].slice(bare[1].lastIndexOf('.') + 1))) leftAlone += 1;
        continue;
      }
      const where = `${entry.id} rule #${rule.id}`;
      assert.ok(domains.length <= MAX_HOSTS_PER_MERGED_RULE,
        `${where}: ${domains.length} hosts in one rule, the cap is ${MAX_HOSTS_PER_MERGED_RULE}`);
      assert.equal(new Set(domains).size, domains.length, `${where}: a host is listed twice`);
      for (const host of domains) {
        let canonical = null;
        try { canonical = new URL(`http://${host}/`).hostname; } catch { /* reported below */ }
        assert.equal(canonical, host, `${where}: "${host}" is not the canonical form of a host`);
      }
      if (rule.action.type === 'block' && rule.condition.urlFilter === undefined && rule.condition.regexFilter === undefined) {
        namedHosts += domains.length;
      }
    }
  }
  if (isSampleBuild()) return; // a sample build has no lists to merge
  // Relative, so it holds for any lists: the hostnames still blocked one to a
  // rule (alone in their group, or standing under a joined redirect) are a
  // sliver of the hostnames blocked. If that stops being true, the merge did.
  assert.ok(namedHosts > 0, 'no block rule names its hosts in requestDomains: the build did not merge');
  assert.ok(leftAlone <= namedHosts / 20,
    `${leftAlone} bare hostname blocks have a rule each, against ${namedHosts} hosts in shared rules`);
});

test('a generated rule\'s id says what the rule does', { skip }, () => {
  // The compiler numbers header rules from 2,000,000, exceptions from
  // 1,000,000 and everything else below; the service worker's statistics
  // label a match by that alone (`onRuleMatchedDebug`). A merged rule takes
  // the id of its first host, so it has to be on the right side too.
  // system-unbreak.json is written by hand and is labelled by its ruleset
  // name instead.
  assert.equal(HEADER_RULE_ID_START, 2_000_000);
  const rangeOf = (id) => (id >= HEADER_RULE_ID_START ? 'header rule' : id >= 1_000_000 ? 'exception' : 'block or redirect');
  const kindOf = (type) => (type === 'modifyHeaders' ? 'header rule'
    : type === 'allow' || type === 'allowAllRequests' ? 'exception' : 'block or redirect');
  for (const entry of resources) {
    if (entry.id === 'system-unbreak') continue;
    for (const rule of loadRules(entry)) {
      assert.equal(rangeOf(rule.id), kindOf(rule.action.type),
        `${entry.id} rule #${rule.id} is a ${rule.action.type}`);
    }
  }
});

// ---------------------------------------------------------------------------
// `$csp=`, `$inline-script` and their kin are `modifyHeaders` rules
// (scripts/header-rules.mjs). What is checked here is what was written to
// disk: that each is the one shape the design allows, and that the over-block
// these filters used to compile to is gone.
// ---------------------------------------------------------------------------

test('a compiled header rule appends one policy to documents, from a block band', { skip }, () => {
  let headerRules = 0;
  for (const entry of resources) {
    for (const rule of loadRules(entry)) {
      if (rule.action.type !== 'modifyHeaders') continue;
      headerRules += 1;
      const where = `${entry.id} rule #${rule.id}`;
      // Above a matching allow Chrome applies it; in a block band an
      // exception for the document, and the user's allowlist, switch it off.
      assert.ok(rule.priority === DNR_PRIORITY.BLOCK || rule.priority === DNR_PRIORITY.IMPORTANT_BLOCK,
        `${where}: priority ${rule.priority} is not a block band`);
      assert.deepEqual(Object.keys(rule.action).sort(), ['responseHeaders', 'type'], where);
      assert.equal(rule.action.responseHeaders.length, 1, where);
      const [{ header, operation, value }] = rule.action.responseHeaders;
      // Only this header: a browser enforces every Content-Security-Policy it
      // is given, so one more can only take away. (`Permissions-Policy` is one
      // dictionary whose last member wins: appending to it can relax.)
      assert.equal(header, 'content-security-policy', where);
      // A policy is added beside the site's own. Setting or removing the
      // header would take the site's policy away.
      assert.equal(operation, 'append', where);
      assert.doesNotMatch(value, /report-(?:uri|to)\b/i, `${where}: an injected policy must not report anywhere`);
      const types = rule.condition.resourceTypes;
      assert.ok(Array.isArray(types) && types.length > 0 && types.every((type) => type === 'main_frame' || type === 'sub_frame'),
        `${where}: a policy is added to a page or a frame, got ${JSON.stringify(types)}`);
      if (types.includes('main_frame')) {
        assert.equal(rule.condition.initiatorDomains, undefined, `${where}: who started a navigation says nothing about the page`);
        assert.equal(rule.condition.excludedInitiatorDomains, undefined, where);
        assert.equal(rule.condition.domainType, undefined, where);
      }
    }
  }
  if (isSampleBuild()) return; // the sample rulesets carry no header rules
  // A floor, not a count: 75 filters in the lists as vendored.
  assert.ok(headerRules >= 60, `header rules in the build: ${headerRules}`);
});

test('the header rules on disk are the ones every list compiles to together', { skip }, () => {
  if (isSampleBuild()) return;
  // An exception narrows filters of other lists: `@@*$csp,domain=…` is in
  // ubo-unbreak and the filters it reaches are in four other lists. Compiled
  // one list at a time the rules look the same to every other check here and
  // have lost those exceptions. So: the lists' text, compiled as the build
  // compiles it, against what each ruleset file holds.
  const lists = build.FILTER_LISTS.map((list) => ({
    id: list.id,
    parsed: build.parseFilterList(fs.readFileSync(build.vendoredListPath(list.id), 'utf8')),
  }));
  const together = build.resolveHeaderFilters(lists.map((list) => list.parsed));
  const shape = ({ id: _id, ...rule }) => rule;
  let compared = 0;
  let narrowedAcrossLists = 0;
  for (const list of lists) {
    const expected = (together.rules.get(list.parsed) ?? []).map(shape);
    const files = resources.filter((entry) => entry.id === list.id || entry.id.startsWith(`${list.id}_`));
    const onDisk = files.flatMap((entry) => loadRules(entry)).filter((rule) => rule.action.type === 'modifyHeaders').map(shape);
    assert.deepEqual(onDisk, expected, `${list.id}: its header rules on disk`);
    compared += expected.length;
    // Alone, the list knows only its own exceptions.
    const alone = build.resolveHeaderFilters([build.parseFilterList(fs.readFileSync(build.vendoredListPath(list.id), 'utf8'))]);
    if (JSON.stringify([...alone.rules.values()][0].map(shape)) !== JSON.stringify(expected)) narrowedAcrossLists += 1;
  }
  assert.ok(compared >= 60, `header rules compared: ${compared}`);
  assert.ok(narrowedAcrossLists >= 1, 'no list has a header rule that another list\'s exception narrows: this test no longer tells the two ways of compiling apart');
});

test('nothing blocks au.ign.com outright, and its documents are sent on with the policy', { skip }, () => {
  if (isSampleBuild()) return;
  // `||au.ign.com^$inline-script` (ubo-filters) lost its option and shipped as
  // `||au.ign.com^`: every request to the host, blocked.
  const rules = resources.flatMap((entry) => loadRules(entry));
  const page = 'https://au.ign.com/articles/a-page';
  for (const type of ['main_frame', 'sub_frame', 'script', 'stylesheet', 'image', 'xmlhttprequest', 'font']) {
    const request = { url: type === 'main_frame' ? page : `https://au.ign.com/assets/file-${type}`, type, ...(type !== 'main_frame' && { initiator: page }) };
    assert.equal(outcome(rules, request), 'pass', `a ${type} request to the host`);
  }
  const policies = headerActions(rules, { url: page, type: 'main_frame' });
  assert.equal(policies.length, 1);
  assert.equal(policies[0].header, 'content-security-policy');
  assert.match(policies[0].value, /^script-src /);
  assert.ok(!policies[0].value.includes("'unsafe-inline'"));
});

test('every redirect in a compiled ruleset points at a file a page is allowed to load', { skip }, () => {
  // `redirect.extensionPath` to a file that is missing, or present but not
  // web-accessible, fails at request time: the page sees a network error
  // where the filter asked for a stand-in. Nothing reports it.
  const exposed = new Set((manifest.web_accessible_resources ?? [])
    .flatMap((entry) => entry.resources ?? [])
    .map((resource) => `/${resource.replace(/^\/+/, '')}`));
  const used = new Set();
  let redirects = 0;

  for (const entry of resources) {
    for (const rule of loadRules(entry)) {
      if (rule.action?.type !== 'redirect') continue;
      const where = `${entry.id} rule #${rule.id}`;
      const redirect = rule.action.redirect ?? {};
      if (redirect.transform) continue; // $removeparam
      redirects++;
      const types = rule.condition.resourceTypes;
      const excluded = rule.condition.excludedResourceTypes ?? [];
      assert.ok(!(types ?? []).includes('main_frame'), `${where}: a navigation must never be sent to a stand-in`);
      if (!types) assert.ok(excluded.includes('main_frame'), `${where}: no type list, so main_frame must be excluded by name`);

      if (redirect.extensionPath !== undefined) {
        assert.match(redirect.extensionPath, /^\/web_accessible_resources\/[\w.-]+$/, where);
        assert.ok(fs.existsSync(path.join(ROOT, redirect.extensionPath)), `${where}: ${redirect.extensionPath} is not in the package`);
        assert.ok(exposed.has(redirect.extensionPath), `${where}: ${redirect.extensionPath} is not web-accessible in manifest.json`);
        // XMLHttpRequest.responseURL would show the extension URL to the page.
        assert.ok(!(types ?? []).includes('xmlhttprequest'), `${where}: an XHR must be answered inline`);
        if (!types) assert.ok(excluded.includes('xmlhttprequest'), `${where}: an XHR must be answered inline`);
        used.add(redirect.extensionPath);
      } else {
        assert.match(redirect.url ?? '', /^data:[a-z]+\/[a-z0-9.+-]+(;base64)?,/, `${where}: an inline redirect is a data: URL`);
        assert.deepEqual(types, ['xmlhttprequest'], `${where}: only an XHR is answered inline`);
      }
    }
  }

  if (isSampleBuild()) return; // the sample rulesets carry no redirects
  assert.ok(redirects > 500, `redirect rules in the build: ${redirects}`);
  // Both directions. A file the rulesets point at must be exposed (above); a
  // file nothing points at must not be — it would answer a probe for no gain.
  assert.deepEqual([...exposed].filter((p) => !used.has(p)).sort(), [],
    'manifest.json exposes a redirect resource that no compiled rule uses — remove it from web_accessible_resources');
});

test('malware.json blocks navigations (has a main_frame block)', { skip }, () => {
  // A security list that cannot block a navigation is not doing its job —
  // the malware ruleset once shipped 5,888 rules that only matched
  // subresources. build-rules refuses to emit that; this checks what shipped.
  const entry = resources.find((r) => r.id === 'malware');
  assert.ok(entry, 'manifest must declare the malware ruleset');
  const rules = loadRules(entry);
  if (rules.length === 0) {
    // `npm run build:sample-rules` emits an empty malware shard (and a
    // one-rule easylist); a full build never does. Only the sample shape is
    // excused — an empty malware shard next to a real easylist is the dead
    // list this test exists to catch.
    const easylist = resources.find((r) => r.id === 'easylist');
    const sampleBuild = easylist && loadRules(easylist).length < 10;
    assert.ok(sampleBuild, 'malware.json is empty in a non-sample build');
    return;
  }
  assert.ok(
    rules.some((r) => r.action?.type === 'block' && (r.condition?.resourceTypes || []).includes('main_frame')),
    'malware.json has no block rule covering main_frame',
  );
});

test('malware.json looks for no host or address as text', { skip }, () => {
  // The list writes a host or an address alone on a line, and means the host.
  // Compiled as a substring, `1.92.101.221` also blocked `21.92.101.221` and
  // every URL with the digits in it, navigations included. A rules directory
  // built before that reading changed still has 1,769 of them.
  const entry = resources.find((r) => r.id === 'malware');
  assert.ok(entry, 'manifest must declare the malware ruleset');
  const asText = loadRules(entry)
    .map((rule) => rule.condition?.urlFilter)
    .filter((urlFilter) => typeof urlFilter === 'string' && hostLineOf(urlFilter) !== null);
  assert.deepEqual(asText.slice(0, 5), [], `${asText.length} rules match a host as text`);
});

// ---------------------------------------------------------------------------
// §5.17 — the two README figures that describe build products. Neither can be
// checked on a clone, which is why both had rotted: "~65K+" was measured
// against the manifest-enabled subset while claiming to describe the build,
// and "42+ selectors" predates compiling generic selectors from the lists at
// all.
//
// Both are stated as floors ("N+") and checked from BOTH sides: the floor has
// to be true, and it has to still be informative. A floor of 65,000 against a
// build of 136,168 is technically true and tells the reader nothing, which is
// exactly how the old figure survived so long.
// ---------------------------------------------------------------------------

const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const CLAIM_CEILING = 2; // a floor more than 2x below the truth has stopped informing
const parseCount = (text) => Number(text.replace(/,/g, ''));

/**
 * `npm run build:sample-rules` writes a one-rule easylist and an empty malware
 * shard into the same directory. The README figures describe a full build, so
 * they cannot be checked against a sample one.
 */
function isSampleBuild() {
  const easylist = resources.find((r) => r.id === 'easylist');
  return !!easylist && loadRules(easylist).length < 10;
}

function assertWithinClaim(label, floor, actual) {
  assert.ok(
    actual >= floor,
    `README claims ${label} of ${floor.toLocaleString()}+, but the build has ${actual.toLocaleString()} — `
    + 'either the build lost rules or the claim was never true');
  assert.ok(
    actual < floor * CLAIM_CEILING,
    `README claims ${label} of ${floor.toLocaleString()}+ but the build has ${actual.toLocaleString()}, `
    + `more than ${CLAIM_CEILING}x the claim — the figure is stale enough to mislead; raise it`);
}

test('5.17: the README compiled-rule figures are measured over the declared rulesets', { skip }, () => {
  if (isSampleBuild()) return;

  let total = 0;
  let manifestEnabled = 0;
  const perFile = {};
  for (const entry of resources) {
    const count = loadRules(entry).length;
    perFile[entry.id] = count;
    total += count;
    if (entry.enabled === true) manifestEnabled += count;
  }

  const claim = /([\d,]+)\+ rules across all (\d+) declared rulesets; ([\d,]+)\+ in the (\d+) the manifest enables/
    .exec(README);
  assert.ok(claim, 'README must state the compiled rule total and the manifest-enabled subtotal');

  // The two counts in the sentence come from the manifest, so this row cannot
  // drift from the "Static rulesets" row above it.
  assert.equal(Number(claim[2]), resources.length, 'README declared-ruleset count');
  assert.equal(
    Number(claim[4]), resources.filter((r) => r.enabled === true).length,
    'README manifest-enabled ruleset count');

  assertWithinClaim('a compiled rule total', parseCount(claim[1]), total);
  assertWithinClaim('a manifest-enabled rule subtotal', parseCount(claim[3]), manifestEnabled);

  // `rules/ruleset-counts.json` is what the service worker loads into
  // RULESET_RULE_COUNTS to decide which shards fit the static budget, so a
  // drift here is a wrong budget decision, not just a wrong number.
  const countsFile = path.join(RULES_DIR, 'ruleset-counts.json');
  assert.ok(fs.existsSync(countsFile), 'ruleset-counts.json is missing from the build');
  const counts = JSON.parse(fs.readFileSync(countsFile, 'utf8'));
  for (const [id, count] of Object.entries(perFile)) {
    assert.equal(counts[id], count, `ruleset-counts.json says ${id} has ${counts[id]} rules, but it has ${count}`);
  }
});

test('5.17: the README generic-selector figure matches the compiled cosmetic rules', { skip }, () => {
  if (isSampleBuild()) return;

  const cosmeticFile = path.join(RULES_DIR, 'cosmetic-rules.json');
  assert.ok(fs.existsSync(cosmeticFile), 'cosmetic-rules.json is missing from the build');
  const cosmetic = JSON.parse(fs.readFileSync(cosmeticFile, 'utf8'));
  assert.ok(Array.isArray(cosmetic.generic), 'cosmetic-rules.json has no generic selector array');

  // Generic selectors only. `genericExcludedDomains` is a list of DOMAINS on
  // which generic hiding is switched off, not selectors removed from the set,
  // so subtracting it would not be a selector count at all.
  const claim = /([\d,]+)\+ generic selectors compiled from the lists/.exec(README);
  assert.ok(claim, 'README must state the bundled generic-selector count');
  assertWithinClaim('a generic-selector count', parseCount(claim[1]), cosmetic.generic.length);
});
