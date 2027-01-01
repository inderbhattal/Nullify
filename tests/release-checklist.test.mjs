import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ruleMatches } from './helpers/dnr-reference.mjs';
import { loadServiceWorker } from './sw-harness/sw-loader.mjs';

/**
 * Runs the console snippets of the release checklist's static-ruleset section
 * against the rules that were built, with a model of Chrome's matching where
 * the checklist has Chrome.
 *
 * The section is the one part of the static rules that is checked by hand, in
 * a browser, by somebody following it line by line. A step that cannot pass
 * sends that person looking for a fault that is not there: the step for a
 * listed address once took its address from an ad list, whose rules do not
 * reach a navigation, and asked about a navigation. Nothing here could tell.
 * Now every list a step ends in is computed here first, from the same text.
 *
 * rules/*.json are build products: without them, or with the one-rule sample
 * build, this file skips, as tests/compiled-rulesets.test.mjs does.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RULES_DIR = process.env.RULES_DIR ? path.resolve(process.env.RULES_DIR) : path.join(ROOT, 'rules');
const SECTION = '## Static rulesets — merged host rules';

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const resources = manifest.declarative_net_request?.rule_resources ?? [];
const rulesFile = (resource) => path.join(RULES_DIR, path.basename(resource.path));

function skipReason() {
  if (!fs.existsSync(path.join(RULES_DIR, 'easylist.json'))) {
    return `compiled rulesets not built in ${RULES_DIR} (run \`npm run build:rules\`)`;
  }
  if (JSON.parse(fs.readFileSync(path.join(RULES_DIR, 'easylist.json'), 'utf8')).length < 10) {
    return 'sample rulesets: the checklist is for a full build';
  }
  return false;
}
const skip = skipReason();

/** The ```js blocks under one heading of the checklist, in order, without their list item's indentation. */
function snippetsUnder(heading) {
  const lines = fs.readFileSync(path.join(ROOT, 'docs', 'RELEASE_CHECKLIST.md'), 'utf8').split('\n');
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `the checklist has no section "${heading}"`);
  const snippets = [];
  let open = null;
  for (const line of lines.slice(start + 1)) {
    if (open === null && line.startsWith('## ')) break;
    if (open === null) {
      const fence = /^(\s*)```js\s*$/.exec(line);
      if (fence) open = { indent: fence[1].length, lines: [] };
    } else if (/^\s*```\s*$/.test(line)) {
      snippets.push(open.lines.join('\n'));
      open = null;
    } else {
      open.lines.push(line.slice(Math.min(open.indent, line.length - line.trimStart().length)));
    }
  }
  assert.equal(open, null, 'a ```js block of the section is not closed');
  return snippets;
}

const ACTION_ORDER = ['allow', 'allowAllRequests', 'block', 'upgradeScheme', 'redirect'];

/**
 * The dynamic rules a default profile has, from the worker that installs
 * them: started in the harness on empty storage, and asked.
 *
 * The person following the checklist has them too. They are `modifyHeaders`
 * rules at priority 100 on every page, frame and third-party script, and
 * `testMatchOutcome` names them before any static header rule and where no
 * static rule matches at all. A step that reads Chrome's whole answer as an
 * answer about the static rulesets is wrong on every real profile, and a
 * model without these rules cannot tell.
 */
async function defaultDynamicRules() {
  const worker = await loadServiceWorker({ awaitReady: true });
  try {
    return structuredClone(await worker.chrome.declarativeNetRequest.getDynamicRules());
  } finally {
    worker.hooks.cancelPendingStatsPersistForTest?.();
    worker.teardown?.();
  }
}

/**
 * `chrome`, as far as the snippets use it: every declared ruleset enabled,
 * which is how the extension runs, and no dynamic rule.
 */
function chromeWith(staticRulesets, dynamicRules = []) {
  const counts = new Map(staticRulesets.map((set) => [set.id, set.rules.length]));
  const enabled = new Set(counts.keys());
  const ALLOWANCE = 330_000;
  // The dynamic ruleset is always on, is no static ruleset, and is asked
  // with the others. (Its id is below every static one: it loses a tie.)
  const DYNAMIC = '_dynamic';
  const rulesets = [{ id: DYNAMIC, rules: dynamicRules }, ...staticRulesets];
  const isOn = (id) => id === DYNAMIC || enabled.has(id);

  /** The rules that decide a request: one, or several that are as strong as each other. */
  const decidedBy = ({ url, type, initiator }) => {
    let best = [];
    for (const set of rulesets) {
      if (!isOn(set.id)) continue;
      for (const rule of set.rules) {
        // A header rule decides nothing (see `headerRulesFor`).
        if (rule.action.type === 'modifyHeaders') continue;
        if (!ruleMatches(rule, { url, type, initiator })) continue;
        const rank = [-(rule.priority ?? 1), ACTION_ORDER.indexOf(rule.action.type)];
        const order = best.length === 0 ? -1 : (rank[0] - best[0].rank[0] || rank[1] - best[0].rank[1]);
        if (order < 0) best = [{ rule, set: set.id, rank }];
        else if (order === 0) best.push({ rule, set: set.id, rank });
      }
    }
    return best;
  };

  /** The header rules that apply to a request: the matching ones above `allowed`, strongest first. */
  const headerRulesFor = ({ url, type, initiator }, allowed) => {
    const applying = [];
    for (const set of rulesets) {
      if (!isOn(set.id)) continue;
      for (const rule of set.rules) {
        if (rule.action.type !== 'modifyHeaders' || (rule.priority ?? 1) <= allowed) continue;
        if (ruleMatches(rule, { url, type, initiator })) applying.push({ rule, set: set.id });
      }
    }
    return applying.sort((a, b) => (b.rule.priority ?? 1) - (a.rule.priority ?? 1));
  };

  const chrome = {
    runtime: {
      getManifest: () => manifest,
      getURL: (file) => path.join(RULES_DIR, path.basename(file)),
    },
    declarativeNetRequest: {
      // Chrome names one rule. Which, among equals, is its business: here it
      // is the first. The exception is a request that is let through and has
      // header rules to apply: Chromium's `testMatchOutcome` answers with "no
      // action, a list of modifyHeaders actions or a single action of any
      // other type", the header rules being those above any matching allow.
      testMatchOutcome: async (request) => {
        const [decided] = decidedBy(request);
        const type = decided?.rule.action.type;
        const headers = type === 'block' || type === 'redirect' || type === 'upgradeScheme'
          ? []
          : headerRulesFor(request, decided ? decided.rule.priority ?? 1 : 0);
        const named = headers.length > 0 ? headers : (decided ? [decided] : []);
        return { matchedRules: named.map((b) => ({ ruleId: b.rule.id, rulesetId: b.set })) };
      },
      getEnabledRulesets: async () => [...enabled],
      getAvailableStaticRuleCount: async () => ALLOWANCE - [...enabled].reduce((sum, id) => sum + counts.get(id), 0),
      updateEnabledRulesets: async ({ disableRulesetIds = [], enableRulesetIds = [] }) => {
        for (const id of disableRulesetIds) enabled.delete(id);
        for (const id of enableRulesetIds) enabled.add(id);
      },
    },
  };
  const fetch = async (file) => ({ json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) });

  /**
   * Watch the snippets' `by`. A step that asks whether Chrome answers with
   * one particular rule has to ask about a request that rule alone decides:
   * where another rule is as strong, the answer is whichever of the two
   * Chrome happens to name. Returns the list such requests are noted in.
   */
  const watch = (scope) => {
    const undecided = [];
    const { by } = scope;
    scope.by = (rule, url, type = 'script', initiator = 'https://example.com') => {
      const equals = decidedBy({ url, type, initiator });
      if (equals.length > 1 && equals.some((b) => b.set === rule.set && b.rule.id === rule.id)) {
        undecided.push(`${type} ${url}: ${equals.map((b) => `${b.set}#${b.rule.id}`).join(', ')}`);
      }
      return by(rule, url, type, initiator);
    };
    return undecided;
  };
  return { chrome, fetch, enabled, counts, watch };
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/**
 * Run one snippet the way the DevTools console runs a paste: what it declares
 * stays for the snippets after it (and may be declared again), `await` works
 * at the top, and its value is the value of its last statement.
 */
async function run(snippet, scope) {
  const lines = snippet.split('\n');
  assert.ok(!lines.some((line) => /^(?:const|let|var)\s+[^\w$]/.test(line)),
    `this test follows one name to a declaration, not a destructuring one:\n${snippet}`);
  // The last statement starts on the last line that starts at the margin and
  // is not the closing bracket of something above it.
  let last = lines.length - 1;
  while (last > 0 && !/^[^\s\])}/]/.test(lines[last])) last -= 1;
  const body = lines.map((line, index) => {
    const declared = line.replace(/^(?:const|let|var)\s+([\w$]+)\s*=/, 'scope.$1 =');
    return index === last && declared === line ? `return ${line}` : declared;
  });
  return new AsyncFunction('scope', `with (scope) {\n${body.join('\n')}\n}`)(scope);
}

function builtRulesets() {
  return resources.map((resource) => ({
    id: resource.id,
    rules: JSON.parse(fs.readFileSync(rulesFile(resource), 'utf8')),
  }));
}

test('every step of the checklist\'s static-ruleset section that ends in a list ends in a list of true', { skip }, async () => {
  const snippets = snippetsUnder(SECTION);
  assert.ok(snippets.length >= 6, `snippets found: ${snippets.length}`);

  const { chrome, fetch, enabled, counts, watch } = chromeWith(builtRulesets(), await defaultDynamicRules());
  const scope = { chrome, fetch };
  const values = [await run(snippets[0], scope)];
  const undecided = watch(scope);
  for (const snippet of snippets.slice(1)) values.push(await run(snippet, scope));

  // The opening snippet finds its own examples, and says which.
  assert.ok(scope.merged?.condition.requestDomains.length > 100, 'no merged block rule was found');
  assert.ok(scope.address && scope.exception, 'no address rule, or no exception over a merged host, was found');
  assert.deepEqual(values[0], {
    merged: [scope.merged.set, scope.merged.id, scope.host],
    address: scope.address.condition.urlFilter,
    exception: scope.exception.condition,
  });

  let lists = 0;
  for (const [index, value] of values.entries()) {
    if (!Array.isArray(value)) continue;
    lists += 1;
    assert.ok(value.length > 0, `snippet ${index + 1} ends in an empty list`);
    for (const [entry, passed] of value.entries()) {
      assert.equal(passed, true, `entry ${entry + 1} of this step cannot pass on the rules that were built:\n${snippets[index]}`);
    }
  }
  assert.ok(lists >= 3, `steps that end in a list: ${lists}`);

  assert.deepEqual(undecided, [], 'a step asks whether one rule decides a request that another rule decides as well');

  // The counting step frees what the build counted, and the timing step puts
  // every ruleset back.
  assert.equal(scope.freed, counts.get(scope.id), 'the counting step does not compute the ruleset\'s count');
  assert.ok(counts.get(scope.id) > 0);
  assert.equal(enabled.size, resources.length, 'a snippet left a ruleset disabled');
  assert.ok(values.some((value) => typeof value === 'number' && value >= 0 && value !== scope.freed) || scope.t0 !== undefined);
});

test('a step that cannot pass is told from one that can', { skip }, async () => {
  const [opening] = snippetsUnder(SECTION);
  const dynamicRules = await defaultDynamicRules();
  const { chrome, fetch } = chromeWith(builtRulesets(), dynamicRules);
  const scope = { chrome, fetch };
  await run(opening, scope);

  // The profile this is modelled on has rules of the worker's own, and Chrome
  // names them: first on a page, and alone on a third-party script that no
  // static rule matches. A step has to look past them to speak of the static
  // rulesets, which is what the snippets' `ask` does.
  assert.ok(dynamicRules.some((rule) => rule.action.type === 'modifyHeaders' && rule.condition.resourceTypes?.includes('main_frame')),
    'a default profile no longer has a header rule on every page: this model, and the steps, can be simpler');
  const raw = (url, type) => chrome.declarativeNetRequest.testMatchOutcome({ url, type, initiator: 'https://example.com' });
  assert.equal((await raw('https://a-page-no-list-names.example.org/', 'main_frame')).matchedRules[0]?.rulesetId, '_dynamic');
  assert.equal((await raw('https://not-in-any-list.example.org/a.js', 'script')).matchedRules[0]?.rulesetId, '_dynamic');
  assert.deepEqual(await scope.ask('https://not-in-any-list.example.org/a.js'), [], 'the snippets\' `ask` answers for the static rulesets');
  assert.equal(await scope.verdict('https://not-in-any-list.example.org/a.js'), 'none');
  // The host the snippet picks is one no other rule names for every site. (A
  // site-wide stand-in names it too, for the sites in its `initiatorDomains`.)
  assert.ok(scope.host, 'the opening snippet found no host that only the merged rule names');
  const naming = builtRulesets().flatMap((set) => set.rules)
    .filter((rule) => rule.condition.initiatorDomains === undefined
      && (rule.condition.requestDomains ?? []).some((domain) => scope.host === domain || scope.host.endsWith(`.${domain}`)));
  assert.equal(naming.length, 1, `rules that name ${scope.host}`);

  // The step this file was written for: the first `||address^` rule in
  // manifest order is an ad list's. It blocks a script and not a navigation,
  // so a step that asks it about a navigation fails whatever Chrome does.
  const { address } = scope;
  assert.notEqual(address.set, 'malware');
  assert.equal(address.condition.resourceTypes, undefined);
  const value = await run([
    'const ip = address.condition.urlFilter.slice(2, -1);',
    '[',
    '  await by(address, `https://${ip}/a.js`),',
    '  await by(address, `https://${ip}/`, \'main_frame\'),',
    '];',
  ].join('\n'), scope);
  assert.deepEqual(value, [true, false]);

  // Nor can a step that asks for one rule where two are as strong: two lists
  // that block the same host, and a step that expects the second one's rule.
  // (The snippets' `ask` looks `chrome` up when it is called.)
  const blocking = (id, ruleId, host) => ({
    id, rules: [{ id: ruleId, priority: 1, action: { type: 'block' }, condition: { requestDomains: [host] } }],
  });
  const doubled = chromeWith([blocking('one', 7, 'twice.example.com'), blocking('two', 7, 'twice.example.com'), blocking('three', 9, 'once.example.com')]);
  scope.chrome = doubled.chrome;
  const undecided = doubled.watch(scope);
  assert.equal(await scope.by({ set: 'three', id: 9 }, 'https://once.example.com/a.js'), true);
  assert.deepEqual(undecided, []);
  await scope.by({ set: 'two', id: 7 }, 'https://twice.example.com/a.js');
  assert.deepEqual(undecided, ['script https://twice.example.com/a.js: one#7, two#7']);

  // And the console's habits this relies on: a name can be declared twice,
  // and a snippet that ends in a declaration has no value.
  assert.equal(await run('const ip = \'again\';\nip;', scope), 'again');
  assert.equal(await run('const last = 1;', scope), undefined);
  await assert.rejects(run('const { a } = { a: 1 };\na;', scope), /destructuring/);
});
