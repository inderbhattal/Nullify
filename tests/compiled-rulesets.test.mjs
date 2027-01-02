import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as build from '../scripts/build-rules.mjs';
import { decidingRule, headerActions, inManifestOrder, outcome, ruleMatches } from './helpers/dnr-reference.mjs';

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

// ---------------------------------------------------------------------------
// Site-wide `$redirect-rule=` filters (`*$script,redirect-rule=noopjs,domain=…`)
// are joined, per ruleset file, to the hosts that file blocks outright
// (scripts/redirect-rule-sites.mjs). `redirect-rule` means "only what is
// blocked anyway", and a ruleset file is switched on and off by itself, so
// the claim checked here is about each file as it was written: a stand-in
// names a host only if a block rule OF THE SAME FILE blocks every script
// request to that host.
// ---------------------------------------------------------------------------

/** The groups the build joins, with their sites, from the lists themselves. */
let siteGroupsMemo = null;
function siteGroups() {
  if (siteGroupsMemo === null) {
    const parsed = build.FILTER_LISTS.map((list) => build.parseFilterList(fs.readFileSync(build.vendoredListPath(list.id), 'utf8')));
    build.resolveRedirectExceptions(parsed);
    siteGroupsMemo = build.resolveSiteRedirectRules(parsed).groups;
  }
  return siteGroupsMemo;
}

const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((name, index) => name === b[index]);

/** A file's rules, split into the site-wide stand-ins of `group` and everything else. */
function splitSiteJoin(rules, group) {
  const joins = [];
  const rest = [];
  for (const rule of rules) {
    const c = rule.condition;
    const isJoin = rule.action.type === 'redirect' && c.urlFilter === undefined && c.regexFilter === undefined
      && c.requestDomains !== undefined && sameList(c.initiatorDomains, group.sites);
    (isJoin ? joins : rest).push(rule);
  }
  return { joins, rest };
}

const parentsOf = (host) => host.split('.').map((_, index, labels) => labels.slice(index).join('.')).slice(0, -1);

test('a site-wide stand-in names only hosts that a block rule of its own file blocks outright', { skip }, () => {
  if (isSampleBuild()) return; // the sample rulesets have no lists to join
  const [group, ...more] = siteGroups();
  assert.ok(group && more.length === 0, 'one group of site-wide redirect-rule filters is built');
  assert.deepEqual(group.types, ['script']);
  const standIn = `/web_accessible_resources/${group.resource.name}`;
  const site = `https://${group.sites[0]}/`;

  let joinRules = 0;
  let hostsNamed = 0;
  let bytes = 0;
  const unsound = [];
  for (const entry of resources) {
    const { joins, rest } = splitSiteJoin(loadRules(entry), group);
    if (joins.length === 0) continue;
    assert.notEqual(entry.id, 'system-unbreak', 'the hand-written ruleset is not joined');
    assert.ok(joins.length <= build.SITE_JOIN_ROOM, `${entry.id}: ${joins.length} stand-in rules in one file`);
    joinRules += joins.length;

    // host → the block rules of this file that name it, each cut down to that
    // one host: a rule that names 8,000 is asked about one of them at a time.
    const naming = new Map();
    const note = (host, rule) => naming.set(host, [...(naming.get(host) ?? []), rule]);
    for (const rule of rest) {
      if (rule.action.type !== 'block') continue;
      const c = rule.condition;
      if (c.requestDomains !== undefined && c.urlFilter === undefined && c.regexFilter === undefined) {
        for (const host of c.requestDomains) note(host, { ...rule, condition: { ...c, requestDomains: [host] } });
      } else {
        const bare = BARE_HOST_FILTER.exec(c.urlFilter ?? '');
        if (bare) note(bare[1], rule);
      }
    }

    for (const join of joins) {
      const where = `${entry.id} rule #${join.id}`;
      bytes += JSON.stringify(join).length + 2;
      hostsNamed += join.condition.requestDomains.length;
      assert.deepEqual(join.action, { type: 'redirect', redirect: { extensionPath: standIn } }, where);
      assert.deepEqual(join.condition.resourceTypes, ['script'], where);
      // One band above a plain block, and only there.
      assert.equal(join.priority, DNR_PRIORITY.REDIRECT, where);
      const blockBand = DNR_PRIORITY.BLOCK;
      const party = join.condition.domainType;
      for (const host of join.condition.requestDomains) {
        // The requests the stand-in answers for this host: a script from a
        // joined site to the host and to a name under it — and, where the
        // rule is for any party, a script the host asks of itself.
        const asked = [
          { url: `https://${host}/a.js`, type: 'script', initiator: party === 'firstParty' ? `https://www.${host}/` : site },
          { url: `https://cdn.${host}:8443/b/c.js?d=1`, type: 'script', initiator: party === 'firstParty' ? `https://${host}/` : site },
          ...(party === undefined ? [{ url: `https://${host}/a.js`, type: 'script', initiator: `https://www.${host}/` }] : []),
        ];
        // A first-party rule is only written where it can fire.
        if (party === 'firstParty') {
          assert.ok(group.sites.some((joined) => joined.split('.').slice(-2).join('.') === host.split('.').slice(-2).join('.')), `${where}: ${host} is first-party to no joined site`);
        }
        const blocks = [host, ...parentsOf(host)].flatMap((name) => naming.get(name) ?? []);
        const stoodOn = blocks.some((block) => block.priority === blockBand && asked.every((request) => ruleMatches(block, request)));
        if (!stoodOn) unsound.push(`${where}: ${host}`);
      }
    }

    // And the other way about, through the whole file: a script nothing
    // blocks is left alone on a joined site.
    for (const from of [group.sites[0], group.sites[group.sites.length - 1], group.sites[Math.floor(group.sites.length / 2)]]) {
      const unlisted = { url: 'https://not-in-any-list.example.org/app/main.js', type: 'script', initiator: `https://${from}/` };
      assert.equal(outcome([...rest, ...joins], unlisted), 'pass', `${entry.id}: a script that nothing blocks, on ${from}`);
    }
  }
  assert.deepEqual(unsound.slice(0, 10), [], `${unsound.length} hosts are named by a stand-in with no block behind them in the same file`);

  // Floors and a ceiling. The join repeats every blocked host once per group:
  // 2.5 MB as vendored. A list refresh must not be able to double that unseen.
  assert.ok(joinRules >= 8, `site-wide stand-in rules in the build: ${joinRules}`);
  assert.ok(hostsNamed >= 20_000, `hosts they name: ${hostsNamed}`);
  assert.ok(bytes < 4_000_000, `the site-wide join is ${bytes} bytes of rules; its budget is 4,000,000`);
});

test('on a joined site a blocked script gets the stand-in, on every other site it stays blocked', { skip }, () => {
  if (isSampleBuild()) return;
  const [group] = siteGroups();
  const standIn = `redirect ${JSON.stringify({ extensionPath: `/web_accessible_resources/${group.resource.name}` })}`;
  // Every rule of every file names every site: one list, so one site cannot
  // be left out of a file.
  let asked = 0;
  for (const entry of resources) {
    const rules = loadRules(entry);
    const { joins } = splitSiteJoin(rules, group);
    for (const join of joins) {
      if (join.condition.domainType !== undefined || join.priority !== DNR_PRIORITY.REDIRECT) continue;
      // A host of this rule that nothing else in the file has a say about:
      // no exception, no other redirect, no block in a higher band.
      const others = rules.filter((rule) => rule !== join);
      const quiet = join.condition.requestDomains.find((host) => {
        const deciding = decidingRule(others, { url: `https://${host}/a.js`, type: 'script', initiator: `https://${group.sites[0]}/` });
        return deciding !== null && deciding.action.type === 'block' && deciding.priority === DNR_PRIORITY.BLOCK;
      });
      assert.ok(quiet, `${entry.id} rule #${join.id}: no host that only a plain block decides`);
      const url = `https://${quiet}/a.js`;
      for (const site of [group.sites[0], group.sites[group.sites.length - 1], group.sites[Math.floor(group.sites.length / 3)]]) {
        assert.equal(outcome(rules, { url, type: 'script', initiator: `https://${site}/` }), standIn, `${entry.id}: ${url} on ${site}`);
        assert.equal(outcome(rules, { url, type: 'script', initiator: `https://www.${site}/path` }), standIn);
        // Not a script: blocked, as it was.
        assert.equal(outcome(rules, { url, type: 'image', initiator: `https://${site}/` }), 'block');
        asked += 1;
      }
      assert.equal(outcome(rules, { url, type: 'script', initiator: 'https://a-site-no-list-names.example.org/' }), 'block',
        `${entry.id}: ${url} on a site that is not joined`);
      break; // one rule of a file is enough: they differ only in the hosts
    }
  }
  assert.ok(asked >= 9, `requests asked: ${asked}`);
});

// A `$redirect=` stand-in keeps its requests. The join is a redirect of the
// plain redirect band, where every unranked stand-in sits; Chromium gives a
// tie there to the rule without a urlFilter, and across rulesets to the later
// one (tests/dnr-reference.test.mjs). So every file is asked together, in the
// manifest's order, with and without the join.

/** The rulesets as Chrome orders them, and the join's own rules among them. */
function withAndWithoutTheJoin(group) {
  const files = resources.map((entry) => loadRules(entry));
  const all = inManifestOrder(files);
  const isShield = (rule) => rule.action.type === 'redirect' && rule.priority === DNR_PRIORITY.REDIRECT + build.RANKED_REDIRECT_STEP
    && (rule.condition.urlFilter !== undefined || rule.condition.regexFilter !== undefined) && sameList(rule.condition.initiatorDomains, group.sites);
  const own = new Set(files.flatMap((rules) => splitSiteJoin(rules, group).joins));
  const shields = all.filter(isShield);
  for (const rule of shields) own.add(rule);
  // Only a rule above the plain blocks can decide a request a stand-in
  // answers, and only one that reaches a script is asked here.
  const reaches = (rule) => (rule.condition.resourceTypes ? rule.condition.resourceTypes.includes('script') : !(rule.condition.excludedResourceTypes ?? ['main_frame']).includes('script'));
  const above = all.filter((rule) => rule.action.type !== 'modifyHeaders' && (rule.priority ?? 1) > DNR_PRIORITY.BLOCK && reaches(rule));
  return { files, joins: [...own].filter((rule) => !shields.includes(rule)), shields, withJoin: above, without: above.filter((rule) => !own.has(rule)) };
}

const answerOf = (rules, request) => {
  try { return outcome(rules, request); } catch (err) { return `open: ${err.message}`; }
};

test('no shipped stand-in loses a script request to the site-wide join', { skip }, () => {
  if (isSampleBuild()) return;
  const [group] = siteGroups();
  const { joins, shields, withJoin, without } = withAndWithoutTheJoin(group);
  assert.ok(joins.length >= 8 && shields.length >= 1, `join rules ${joins.length}, shields ${shields.length}`);
  // Hosts the join names: one of the first join rule, one of the last (two rulesets).
  const joinedHosts = [joins[0], joins[joins.length - 1]].map((join) => join.condition.requestDomains[0]);
  const urlsFor = (c) => {
    if (c.regexFilter !== undefined) return [];
    if (c.urlFilter === undefined) return (c.requestDomains ?? joinedHosts).slice(0, 2).map((host) => `https://${host}/a/probe.js`);
    const fill = (text) => text.replace(/\|$/, '').replace(/\*/g, 'x').replace(/\^/g, '/');
    if (c.urlFilter.startsWith('||')) {
      const url = `https://${fill(c.urlFilter.slice(2))}`;
      return [/^https:\/\/[^/]+\//.test(url) ? url : `${url}/`];
    }
    if (c.urlFilter.startsWith('|')) return [fill(c.urlFilter.slice(1))];
    // No host in the pattern: on hosts the join does name.
    return joinedHosts.map((host) => `https://${host}/${fill(c.urlFilter).replace(/^\//, '')}`);
  };
  const spread = [group.sites[0], group.sites[Math.floor(group.sites.length / 2)], group.sites[group.sites.length - 1]];
  let standIns = 0;
  let asked = 0;
  const lost = [];
  for (const rule of without) {
    if (rule.action.type !== 'redirect' || rule.action.redirect.transform) continue;
    const c = rule.condition;
    const sites = c.initiatorDomains
      ? c.initiatorDomains.filter((site) => group.sites.some((joined) => site === joined || site.endsWith(`.${joined}`) || joined.endsWith(`.${site}`))).slice(0, 2)
      : spread;
    if (sites.length === 0) continue; // on no joined site: the join cannot meet it
    standIns += 1;
    for (const url of urlsFor(c)) {
      let valid = true;
      try { new URL(url); } catch { valid = false; }
      if (!valid) continue;
      for (const site of sites) {
        const request = { url, type: 'script', initiator: `https://${site}/` };
        const before = answerOf(without, request);
        if (!before.startsWith('redirect ')) continue; // not answered by a stand-in before either
        asked += 1;
        const after = answerOf(withJoin, request);
        if (after !== before) lost.push(`${url} on ${site}: ${before} ⇒ ${after}`);
      }
    }
  }
  assert.deepEqual(lost.slice(0, 10), [], `${lost.length} requests a stand-in answered are answered differently with the join`);
  assert.ok(standIns >= 100 && asked >= 200, `stand-ins that can be on a joined site: ${standIns}; requests asked: ${asked}`);
});

test('the two requests the review named: chartbeat.js, and a path stand-in on a blocked host', { skip }, () => {
  if (isSampleBuild()) return;
  const [group] = siteGroups();
  const { joins, withJoin, without } = withAndWithoutTheJoin(group);
  const shim = (file) => `redirect ${JSON.stringify({ extensionPath: `/web_accessible_resources/${file}` })}`;
  const naming = (host) => joins.filter((join) => join.condition.requestDomains.some((name) => host === name || host.endsWith(`.${name}`))
    && !(join.condition.excludedRequestDomains ?? []).some((out) => host === out || host.endsWith(`.${out}`)));

  // `||static.chartbeat.com/js/chartbeat.js$redirect=chartbeat.js,script` (EasyPrivacy),
  // on a host EasyPrivacy also blocks outright (`chartbeat.com`, third-party).
  assert.ok(joins.some((join) => join.condition.requestDomains.includes('chartbeat.com')), 'chartbeat.com left the join: pick another example');
  assert.deepEqual(naming('static.chartbeat.com'), [], 'the stand-in\'s host is left out of every join rule');
  assert.ok(naming('ping.chartbeat.com').length > 0, 'and the rest of chartbeat.com is not');
  for (const site of [group.sites[0], group.sites[group.sites.length - 1]]) {
    const request = { url: 'https://static.chartbeat.com/js/chartbeat.js', type: 'script', initiator: `https://${site}/` };
    assert.equal(outcome(withJoin, request), shim('chartbeat.js'), `on ${site}`);
    assert.equal(outcome(without, request), shim('chartbeat.js'));
  }

  // `/prebid-ads.js$script,redirect=prebid-ads.js` (uBO filters): any host,
  // any site. On a host each join rule names, in its own ruleset and others.
  for (const join of joins) {
    const host = join.condition.requestDomains.find((name) => naming(name).length > 0);
    const request = { url: `https://${host}/js/prebid-ads.js`, type: 'script', initiator: `https://${group.sites[0]}/` };
    assert.equal(outcome(withJoin, request), shim('prebid-ads.js'), `https://${host}/js/prebid-ads.js`);
  }
});

test('a redirect exception still withholds a site-wide stand-in', { skip }, () => {
  if (isSampleBuild()) return;
  // `@@||host/path$script,redirect-rule[,domain=site]`: that script stays
  // blocked (on that site). Where the host is one a file blocks outright and
  // the site is one the group joins, the build writes a block at the
  // stand-in's own priority, which wins the tie (scripts/redirect-exceptions.mjs).
  // Found here by their shape, in the files that have stand-ins.
  const [group] = siteGroups();
  const standIn = `redirect ${JSON.stringify({ extensionPath: `/web_accessible_resources/${group.resource.name}` })}`;
  const joinedSites = new Set(group.sites);
  let withheld = 0;
  let shown = 0;
  for (const entry of resources) {
    const rules = loadRules(entry);
    const { joins } = splitSiteJoin(rules, group);
    if (joins.length === 0) continue;
    for (const rule of rules) {
      const c = rule.condition;
      const anchored = /^\|\|([a-z0-9.-]+)([/^].*)$/.exec(c.urlFilter ?? '');
      if (rule.action.type !== 'block' || rule.priority !== DNR_PRIORITY.REDIRECT || !anchored) continue;
      if (!sameList(c.resourceTypes, ['script']) || !(c.initiatorDomains ?? []).every((site) => joinedSites.has(site))) continue;
      if (c.initiatorDomains === undefined) continue;
      const [, host, tail] = anchored;
      const named = joins.filter((join) => join.priority === rule.priority
        && [host, ...parentsOf(host)].some((name) => join.condition.requestDomains.includes(name)));
      if (named.length === 0) continue; // a block that withholds some other redirect
      const where = `${entry.id} rule #${rule.id} (${c.urlFilter})`;
      withheld += 1;

      // Never wider than the stand-in it takes the request back from.
      assert.ok(named.some((join) => join.condition.domainType === undefined || join.condition.domainType === c.domainType), where);

      // A request the exception names, on a site it names: not the stand-in.
      const site = c.initiatorDomains[0];
      const url = `https://${host}${tail.replace(/\^/g, '/').replace(/\*/g, 'x').replace(/\|$/, '')}${/[/.]$|\.js$/.test(tail) ? '' : 'tail.js'}`;
      const request = { url, type: 'script', initiator: `https://${site}/` };
      assert.ok(ruleMatches(rule, request), `${where} does not match ${url}: this test builds the wrong URL for it`);
      const decided = outcome(rules, request);
      assert.notEqual(decided, standIn, `${where}: ${url} on ${site} is answered with the stand-in`);

      // Where nothing above the stand-in has a say, it is the block that
      // decides — and another script on the same host gets the stand-in.
      const others = rules.filter((candidate) => candidate !== rule);
      if (outcome(others, request) === standIn) {
        assert.equal(decided, 'block', where);
        assert.equal(decidingRule(rules, request), rule, where);
        shown += 1;
      }
    }
  }
  assert.ok(withheld >= 1, 'no block that withholds a site-wide stand-in was found');
  assert.ok(shown >= 1, 'no exception was shown to take a request back from a stand-in');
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
