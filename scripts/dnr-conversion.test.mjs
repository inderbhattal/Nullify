import assert from 'node:assert/strict';
import test from 'node:test';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseLine,
  networkFilterToDNR,
  networkFilterToDNRRules,
  parseFilterList,
  applyBadfilterSuppression,
  buildDNRRules,
  splitPatternAndOptions,
  estimateRegexNfaCost,
  MAX_REGEX_NFA_COST,
  MAX_INLINE_REDIRECT_BYTES,
  RANKED_REDIRECT_STEP,
  DNR_PRIORITY,
} from './build-rules.mjs';

const RESOURCE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web_accessible_resources');

/**
 * Golden-file suite for ABP filter line -> DNR rule conversion.
 *
 * The conversion pipeline had five tests and none of them touched modifier
 * dispatch, the priority scheme, pattern conversion or the regex path — which
 * is how `$ghide` came to emit a blanket network allow and `$badfilter` came to
 * emit an active block. This suite pins the behaviour that is correct so the
 * parity fixes that follow are verifiable rather than hopeful.
 *
 * Rule ids come from a module-level counter, so they are stripped before
 * comparison; only the semantic shape is asserted.
 */

/** Convert a filter line the way the build script does, minus the id. */
function convert(line) {
  const parsed = parseLine(line);
  if (!parsed) return null;
  if (parsed.type !== 'network') return parsed;

  const rule = networkFilterToDNR(parsed);
  if (!rule) return null;

  const { id, ...rest } = rule;
  assert.ok(Number.isInteger(id) && id > 0, `${line}: rule id must be a positive integer`);
  return rest;
}

/** True when the line ships no rule — refused at parse time or at conversion. */
function isDropped(line) {
  const parsed = parseLine(line);
  if (!parsed || parsed.skip) return true;
  return parsed.type === 'network' && networkFilterToDNR(parsed) === null;
}

// ABP filters are case-insensitive unless $match-case, and the emitted rule
// states that explicitly rather than relying on Chrome's version-dependent
// default (§5.46) — hence the field on every expected condition.
const block = (condition, priority = 1) => ({
  priority,
  condition: { isUrlFilterCaseSensitive: false, ...condition },
  action: { type: 'block' },
});

test('pattern anchors survive conversion unchanged', () => {
  assert.deepEqual(convert('||ads.example.com^'), block({ urlFilter: '||ads.example.com^' }));
  assert.deepEqual(convert('|https://ads.example.com'), block({ urlFilter: '|https://ads.example.com' }));
  assert.deepEqual(convert('/banner-'), block({ urlFilter: '/banner-' }));
});

test('resource types map to DNR names, negation to exclusions', () => {
  assert.deepEqual(
    convert('||ads.example.com^$script,image'),
    block({ urlFilter: '||ads.example.com^', resourceTypes: ['script', 'image'] }),
  );
  assert.deepEqual(
    convert('||ads.example.com^$~script'),
    block({ urlFilter: '||ads.example.com^', excludedResourceTypes: ['script'] }),
  );
  assert.deepEqual(
    convert('||ads.example.com^$subdocument'),
    block({ urlFilter: '||ads.example.com^', resourceTypes: ['sub_frame'] }),
  );
});

test('party modifiers map to domainType', () => {
  assert.deepEqual(
    convert('||ads.example.com^$third-party'),
    block({ urlFilter: '||ads.example.com^', domainType: 'thirdParty' }),
  );
  assert.deepEqual(
    convert('||ads.example.com^$first-party'),
    block({ urlFilter: '||ads.example.com^', domainType: 'firstParty' }),
  );
  // `~third-party` means first-party, not "no constraint".
  assert.deepEqual(
    convert('||ads.example.com^$~third-party'),
    block({ urlFilter: '||ads.example.com^', domainType: 'firstParty' }),
  );
});

test('$domain= splits into initiator includes and excludes', () => {
  assert.deepEqual(
    convert('||e.com^$domain=a.com|~b.com'),
    block({
      urlFilter: '||e.com^',
      initiatorDomains: ['a.com'],
      excludedInitiatorDomains: ['b.com'],
    }),
  );
});

test('$removeparam with a value becomes a queryTransform, not a block', () => {
  assert.deepEqual(convert('||example.com^$removeparam=utm_source'), {
    priority: 1,
    condition: { urlFilter: '||example.com^', isUrlFilterCaseSensitive: false },
    action: {
      type: 'redirect',
      redirect: { transform: { queryTransform: { removeParams: ['utm_source'] } } },
    },
  });
});

test('exceptions become allow rules that outrank plain blocks', () => {
  const exception = convert('@@||safe.example.com^');
  assert.equal(exception.action.type, 'allow');
  assert.ok(
    exception.priority > block({}).priority,
    'an exception must outrank a plain block',
  );
});

// Overriding an exception is the entire purpose of $important; the
// anti-circumvention lists depend on it. Priorities were block 1, important 2,
// exception 3 — so an exception always won and $important did nothing.
test('$important ordering matches uBO: important block beats a plain exception', () => {
  const plainBlock = convert('||ads.example.com^');
  const plainAllow = convert('@@||ads.example.com^');
  const importantBlock = convert('||ads.example.com^$important');
  const importantAllow = convert('@@||ads.example.com^$important');

  assert.ok(plainAllow.priority > plainBlock.priority, 'allow beats block');
  assert.ok(importantBlock.priority > plainAllow.priority, 'important block beats allow');
  assert.ok(
    importantAllow.priority > importantBlock.priority,
    'important allow beats important block',
  );

  assert.equal(importantBlock.action.type, 'block');
  assert.equal(importantAllow.action.type, 'allow');
});

test('regex filters are emitted as regexFilter, not urlFilter', () => {
  assert.deepEqual(
    convert('/banner[0-9]+\\.gif/'),
    block({ regexFilter: 'banner[0-9]+\\.gif' }),
  );
});

test('regex filters using RE2-incompatible syntax are dropped, not shipped', () => {
  // Chrome compiles regexFilter with RE2, which has no lookaround or
  // backreferences. Shipping one makes Chrome reject the rule at load.
  assert.equal(convert('/ads(?!good)/'), null);
  assert.equal(convert('/(a)\\1/'), null);
});

test('bare-TLD patterns are rejected — ||com^ would match every .com host', () => {
  assert.equal(convert('||com^'), null);
  assert.equal(convert('||co.uk^'), null);
});

test('non-ASCII patterns are dropped — DNR urlFilter must be ASCII', () => {
  assert.equal(convert('||пример.рф^'), null);
});

test('cosmetic and scriptlet lines are classified, never converted to network rules', () => {
  assert.deepEqual(parseLine('example.com##.ad'), {
    type: 'cosmetic',
    domains: ['example.com'],
    excludedDomains: [],
    selector: '.ad',
    exception: false,
  });
  assert.deepEqual(parseLine('example.com#@#.ad'), {
    type: 'cosmetic',
    domains: ['example.com'],
    excludedDomains: [],
    selector: '.ad',
    exception: true,
  });
  assert.deepEqual(parseLine('example.com##+js(aopr, x)'), {
    type: 'scriptlet',
    domains: ['example.com'],
    excludedDomains: [],
    name: 'aopr',
    args: ['x'],
  });
  assert.equal(parseLine('##.generic-ad').type, 'cosmetic');
});

// The domain-prefix character class excluded `*`, so uBO's wildcard-TLD form
// matched no cosmetic branch, fell through to the network path, and shipped as
// a block rule whose urlFilter was the entire filter line — 3,130 of them in
// the generated artifacts, consuming static-rule budget while matching nothing,
// and losing the cosmetic/scriptlet rule they were supposed to be.
test('wildcard-TLD cosmetic lines classify as cosmetic, not network', () => {
  const cosmetic = parseLine('read.amazon.*##.kw-ads-ftue-container');
  assert.equal(cosmetic.type, 'cosmetic');
  assert.deepEqual(cosmetic.domains, ['read.amazon.*']);
  assert.equal(cosmetic.selector, '.kw-ads-ftue-container');

  const scriptlet = parseLine('pelispedia.*##+js(aopw, document.oncontextmenu)');
  assert.equal(scriptlet.type, 'scriptlet');
  assert.deepEqual(scriptlet.domains, ['pelispedia.*']);
  assert.equal(scriptlet.name, 'aopw');

  const exception = parseLine('costco.*#@#.promo');
  assert.equal(exception.type, 'cosmetic');
  assert.equal(exception.exception, true);
});

test('a filter line containing ## never becomes a network rule', () => {
  // Backstop for the whole class: whatever the domain prefix looks like, a
  // cosmetic line must not reach urlFilter.
  for (const line of ['read.amazon.*##.ad', 'a.b.*##div', '~x.com##.ad']) {
    const parsed = parseLine(line);
    assert.notEqual(parsed.type, 'network', `${line} must not be a network rule`);
  }
});

// Chrome matches urlFilter against the canonicalized (still percent-encoded)
// URL, so decoding produced filters containing literal spaces that can never
// match — 60 dead rules including phishing blocks from the badware list.
test('percent-encoded patterns are not decoded', () => {
  assert.deepEqual(
    convert('||example.com/ad%20frame/'),
    block({ urlFilter: '||example.com/ad%20frame/' }),
  );
});

test('a percent-encoded non-ASCII pattern is kept, not decoded then rejected', () => {
  // Decoding turned this valid ASCII pattern into Cyrillic, which the ASCII
  // guard then dropped.
  assert.deepEqual(
    convert('||example.com/%D0%B0%D0%B4/'),
    block({ urlFilter: '||example.com/%D0%B0%D0%B4/' }),
  );
});

test('comments and blank lines are skipped, not converted', () => {
  for (const line of ['! comment', '[Adblock Plus 2.0]', '', '   ']) {
    assert.equal(parseLine(line).skip, true, `${JSON.stringify(line)} must be skipped`);
  }
});

test('$generichide is a cosmetic-scope exception, never a network allow', () => {
  const parsed = parseLine('@@||example.com^$generichide');
  assert.equal(parsed.type, 'cosmetic-scope-exception');
  assert.deepEqual(parsed.domains, ['example.com']);
  assert.deepEqual(parsed.scopes, ['generichide']);
});

// uBO's short spellings are used heavily by the lists this project fetches
// (unbreak.txt has a whole $ghide section). They were absent from the
// cosmetic-scope branch, so they fell through to networkFilterToDNR and became
// `allow` at a priority above every block — turning "don't apply generic
// cosmetics here" into "disable ad blocking on this domain entirely".
test('short cosmetic-scope aliases are not network allows', () => {
  for (const alias of ['ghide', 'ehide', 'shide']) {
    const parsed = parseLine(`@@||example.com^$${alias}`);
    assert.equal(
      parsed.type,
      'cosmetic-scope-exception',
      `$${alias} must not produce a network rule`,
    );
    assert.deepEqual(parsed.domains, ['example.com']);
  }
});

test('cosmetic-scope aliases normalise to their canonical scope name', () => {
  // Downstream matching tests for 'generichide'/'elemhide' by name, so an
  // alias that passes through raw would be silently ignored.
  assert.deepEqual(parseLine('@@||example.com^$ghide').scopes, ['generichide']);
  assert.deepEqual(parseLine('@@||example.com^$ehide').scopes, ['elemhide']);
  assert.deepEqual(parseLine('@@||example.com^$shide').scopes, ['specifichide']);
});

// Unknown options were dropped and the remaining rule shipped anyway, which
// makes the emitted rule *broader* than the filter author wrote. Every case
// below was a live block rule before this suite.
test('semantic modifiers we do not implement drop the whole rule', () => {
  const cases = [
    // Bare $removeparam strips every query parameter. Ignoring it turned a
    // parameter-hygiene rule into a hard block of the domain.
    '||example.com^$removeparam',
    // Conditional on the response; needs the header-conditions build flag
    // (§4.2) — off here, so the rule is dropped rather than unconditional.
    '||example.com^$header=via',
    '||example.com^$replace=/a/b/',
    '||example.com^$strict3p',
    // (`$permissions=` and `$csp=` are no longer here: they are header
    // filters now, and never network rules. scripts/header-rules.test.mjs.)
  ];

  for (const line of cases) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, `${line} must be skipped, not shipped broadened`);
    assert.match(parsed.reason || '', /unsupported-option/, `${line} must say why`);
  }
});

test('an unknown option drops the rule even alongside options we do understand', () => {
  // The dangerous shape: the recognised half looks fine, so the rule shipped.
  const parsed = parseLine('||example.com^$script,third-party,someFutureOption=1');
  assert.equal(parsed.skip, true);
});

test('an option beside a request type leaves that type\'s rule as it was', () => {
  // `inline-script` is a type of its own (a header filter, see
  // scripts/header-rules.test.mjs); the `script` half of the line is the
  // block it always was.
  assert.deepEqual(
    convert('||ads.example.com^$script,inline-script'),
    block({ urlFilter: '||ads.example.com^', resourceTypes: ['script'] }),
  );
  // $match-case is no longer merely ignorable — it is honoured (§5.46).
  assert.deepEqual(
    convert('||ads.example.com^$image,match-case'),
    block({
      urlFilter: '||ads.example.com^',
      resourceTypes: ['image'],
      isUrlFilterCaseSensitive: true,
    }),
  );
});

test('resource-type aliases are recognised rather than dropped', () => {
  const expectType = (line, types) =>
    assert.deepEqual(convert(line), block({ urlFilter: '||e.com^', resourceTypes: types }), line);

  expectType('||e.com^$xhr', ['xmlhttprequest']);
  expectType('||e.com^$css', ['stylesheet']);
  expectType('||e.com^$frame', ['sub_frame']);
  expectType('||e.com^$beacon', ['ping']);
  expectType('||e.com^$object-subrequest', ['object']);
});

// A DNR condition with no resourceTypes matches every type EXCEPT main_frame.
// Every rule in the URLhaus malware ruleset had no resourceTypes, so navigating
// to a listed malicious URL was not blocked — only subresources from that host
// were. That is the one thing the list exists to stop.
test('security lists cover main_frame so navigations are actually blocked', () => {
  const parsed = parseLine('0011.s3.cubbit.eu');
  const rule = networkFilterToDNR(parsed, { coverDocuments: true });

  assert.ok(rule.condition.resourceTypes, 'must pin resource types explicitly');
  assert.ok(
    rule.condition.resourceTypes.includes('main_frame'),
    'a malicious-URL rule must block the navigation itself',
  );
  assert.ok(rule.condition.resourceTypes.includes('sub_frame'));
  assert.ok(rule.condition.resourceTypes.includes('script'));
});

test('security-list coverage does not override an explicit resource type', () => {
  const parsed = parseLine('||evil.example^$script');
  const rule = networkFilterToDNR(parsed, { coverDocuments: true });

  assert.deepEqual(
    rule.condition.resourceTypes,
    ['script'],
    'an author-specified type must win over the list-wide default',
  );
});

test('ordinary lists are unaffected — no implicit main_frame', () => {
  const rule = networkFilterToDNR(parseLine('||ads.example.com^'));
  assert.equal(
    rule.condition.resourceTypes,
    undefined,
    'ad lists must not start blocking navigations',
  );
});

// §4.1 — `$all` means every resource type INCLUDING the document. The option
// used to be "ignorable", which yields a condition with no resourceTypes —
// every type EXCEPT main_frame — so on badware.txt (1,379 `||host^$all` lines,
// enabled by default) the navigation the rule exists to stop went through and
// only the page's subresources were blocked. Only the malware list had the
// list-level pin. `$all` now maps to the full set on every list.
const ALL_RESOURCE_TYPES = [
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font',
  'object', 'xmlhttprequest', 'ping', 'media', 'websocket', 'other',
];

test('4.1: $all covers main_frame on every list', () => {
  const rule = networkFilterToDNR(parseLine('||bad.example^$all'));
  assert.ok(rule, 'a $all rule must still convert');
  assert.ok(rule.condition.resourceTypes, '$all must pin resource types explicitly (no field = no main_frame)');
  assert.ok(rule.condition.resourceTypes.includes('main_frame'), '$all must block the navigation itself');
  assert.ok(rule.condition.resourceTypes.includes('script'));
  assert.deepEqual([...rule.condition.resourceTypes].sort(), [...ALL_RESOURCE_TYPES].sort());
  assert.equal(rule.action.type, 'block');
});

test('4.1: $all on an exception is an allow, not allowAllRequests', () => {
  // `allowAllRequests` is `$document`'s job (D3); `@@…$all` only un-blocks
  // the same set the block form covers.
  const rule = networkFilterToDNR(parseLine('@@||safe.example^$all'));
  assert.ok(rule);
  assert.equal(rule.action.type, 'allow');
  assert.deepEqual([...rule.condition.resourceTypes].sort(), [...ALL_RESOURCE_TYPES].sort());
});

test('4.1: $all keeps the superset when an explicit type sits alongside it', () => {
  // `$all,script` is contradictory; uBO treats $all as the superset.
  const rule = networkFilterToDNR(parseLine('||bad.example^$all,script'));
  assert.deepEqual([...rule.condition.resourceTypes].sort(), [...ALL_RESOURCE_TYPES].sort());
});

test('4.1: $all is no longer merely ignorable', () => {
  // The rule converts (it is not an unsupported option) but the option now
  // changes the emitted condition rather than vanishing.
  const parsed = parseLine('||bad.example^$all');
  assert.equal(parsed.type, 'network');
  assert.equal(parsed.options.all, true);
});

// §4.2 — modifiers DNR expresses one-to-one were dropped by the fail-closed
// default because the option table predated uBO's `$from=`/`$to=` spellings
// and never covered `$denyallow=`: 734 corpus rules, concentrated on the
// anti-circumvention and badware lists. Each arm maps to its DNR field and is
// normalised the way `$domain=` is; the shapes we still cannot express keep
// dropping. The Rust user-filter compiler (lib.rs parse_network_rule_to_dnr)
// is the contract mirrored here; tests/wasm-parity.test.mjs pins the seam.

test('4.2: $to= becomes requestDomains', () => {
  assert.deepEqual(
    convert('||example.com^$to=cdn.example'),
    block({ urlFilter: '||example.com^', requestDomains: ['cdn.example'] }),
  );
  // `~` entries are destination exclusions, normalised like $domain=.
  assert.deepEqual(
    convert('||example.com^$to=cdn.example|~Static.Example'),
    block({
      urlFilter: '||example.com^',
      requestDomains: ['cdn.example'],
      excludedRequestDomains: ['static.example'],
    }),
  );
});

test('4.2: $from= becomes initiatorDomains', () => {
  assert.deepEqual(
    convert('||example.com^$from=site.example|~mail.site.example'),
    block({
      urlFilter: '||example.com^',
      initiatorDomains: ['site.example'],
      excludedInitiatorDomains: ['mail.site.example'],
    }),
  );
});

test('4.2: $denyallow= becomes excludedRequestDomains', () => {
  // The CDN-preserving shape: block third-party scripts on x, except from
  // googleapis. Dropping it lost the site-unbreaking rule entirely.
  assert.deepEqual(
    convert('||example.com^$script,3p,denyallow=cdn.example|static.example'),
    block({
      urlFilter: '||example.com^',
      resourceTypes: ['script'],
      domainType: 'thirdParty',
      excludedRequestDomains: ['cdn.example', 'static.example'],
    }),
  );
});

test('4.2: $denyallow= has no negated form — a ~entry drops the rule', () => {
  // uBO defines no `~` for denyallow; the Rust compiler refuses it and so
  // do we rather than guessing which direction the author meant.
  assert.equal(isDropped('||example.com^$denyallow=~cdn.example'), true);
  assert.match(parseLine('||example.com^$denyallow=~cdn.example').reason, /unsupported-option: denyallow=/);
});

test('4.2: $method= becomes requestMethods (lowercased)', () => {
  assert.deepEqual(
    convert('||example.com^$method=POST|Put'),
    block({ urlFilter: '||example.com^', requestMethods: ['post', 'put'] }),
  );
});

test('4.2: ~method= becomes excludedRequestMethods', () => {
  assert.deepEqual(
    convert('||example.com^$method=~get|~head'),
    block({ urlFilter: '||example.com^', excludedRequestMethods: ['get', 'head'] }),
  );
});

test('4.2: an unknown method verb drops the rule', () => {
  const parsed = parseLine('||example.com^$method=brew');
  assert.equal(parsed.skip, true, 'an unknown verb must not ship the rule unconditionally');
  assert.match(parsed.reason, /unsupported-option: method=brew/);
});

test('4.2: an empty scoping value on the new arms drops the rule', () => {
  // `$to=` / `$to=~` / `$denyallow=` / `$method=` resolve to nothing, and a
  // rule shipped without the scope it asked for is the broadened shape.
  for (const line of [
    '||example.com^$to=',
    '||example.com^$to=~',
    '||example.com^$to=|',
    '||example.com^$denyallow=',
    '||example.com^$method=',
  ]) {
    assert.equal(isDropped(line), true, `${line} must be dropped`);
  }
});

test('4.2: a negated key on the new arms drops the rule', () => {
  // `$~to=x` is not a form uBO accepts; read as un-negated it scopes the
  // rule to the wrong hosts (the Rust compiler refuses every `~key=`).
  for (const line of ['||example.com^$~to=x.com', '||example.com^$~denyallow=x.com', '||example.com^$~method=get']) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, `${line} must be dropped`);
  }
});

test('4.2: $header= is dropped unless header conditions are enabled', () => {
  const prev = process.env.NULLIFY_ENABLE_HEADER_CONDITIONS;
  delete process.env.NULLIFY_ENABLE_HEADER_CONDITIONS;
  try {
    const parsed = parseLine('||example.com^$header=content-type:image');
    assert.equal(parsed.skip, true);
    assert.match(parsed.reason, /unsupported-option: header=/);
  } finally {
    if (prev !== undefined) process.env.NULLIFY_ENABLE_HEADER_CONDITIONS = prev;
  }
});

test('4.2: $header= becomes responseHeaders when enabled', () => {
  const prev = process.env.NULLIFY_ENABLE_HEADER_CONDITIONS;
  process.env.NULLIFY_ENABLE_HEADER_CONDITIONS = '1';
  try {
    assert.deepEqual(
      convert('||example.com^$header=Content-Type:image'),
      block({ urlFilter: '||example.com^', responseHeaders: [{ header: 'content-type', values: ['image'] }] }),
    );
    assert.deepEqual(
      convert('||example.com^$header=via'),
      block({ urlFilter: '||example.com^', responseHeaders: [{ header: 'via' }] }),
    );
    assert.deepEqual(
      convert('||example.com^$header=server:~nginx'),
      block({ urlFilter: '||example.com^', responseHeaders: [{ header: 'server', excludedValues: ['nginx'] }] }),
    );
    // A regex value has no DNR form; dropping is the fail-closed direction.
    assert.equal(isDropped('||example.com^$header=server:/^openresty\\//'), true);
    assert.equal(isDropped('||example.com^$header='), true);
  } finally {
    if (prev === undefined) delete process.env.NULLIFY_ENABLE_HEADER_CONDITIONS;
    else process.env.NULLIFY_ENABLE_HEADER_CONDITIONS = prev;
  }
});

test('4.2: *$script,3p,domain=x.com becomes a urlFilter-less scoped condition', () => {
  // "Block every third-party script on x.com" has no URL component; the
  // converter used to reject the pattern as matching everything before it
  // looked at the scope. 115 such corpus rules, all scoped.
  const expected = block({
    resourceTypes: ['script'],
    domainType: 'thirdParty',
    initiatorDomains: ['x.com'],
  });
  assert.deepEqual(convert('*$script,3p,domain=x.com'), expected);
  assert.deepEqual(convert('$script,3p,domain=x.com'), expected, 'the empty-pattern spelling is the same rule');
  assert.equal(convert('*$script,3p,domain=x.com').condition.urlFilter, undefined, 'no urlFilter on a scoped * rule');
  // Each scoping field on its own is enough.
  assert.deepEqual(convert('*$to=cdn.example'), block({ requestDomains: ['cdn.example'] }));
  // (`*$1p` spelled letter-first: the digit-first option head is §7.1, D1c.)
  assert.deepEqual(convert('*$first-party'), block({ domainType: 'firstParty' }));
  assert.deepEqual(convert('*$ping'), block({ resourceTypes: ['ping'] }));
});

test('4.2: a bare * with no scope is still dropped', () => {
  assert.equal(convert('*'), null);
  assert.equal(convert('$important'), null);
  // A type EXCLUSION alone still matches nearly everything — not a scope.
  assert.equal(convert('*$~script'), null);
  // Nor does a request-method or denyallow alone narrow it to a site.
  assert.equal(isDropped('*$method=post'), true);
  assert.equal(isDropped('*$denyallow=cdn.example'), true);
});

test('4.2: an unencodable ~to= exclusion drops the rule', () => {
  assert.equal(convert('||example.com^$to=cdn.example|~ex ample.com'), null);
  // …and an unencodable positive entry only narrows; if none survive, drop.
  assert.deepEqual(
    convert('||example.com^$to=cdn.example|ex ample.com'),
    block({ urlFilter: '||example.com^', requestDomains: ['cdn.example'] }),
  );
  assert.equal(convert('||example.com^$to=ex ample.com'), null);
  assert.equal(convert('||example.com^$denyallow=ex ample.com'), null);
});

test('4.2: a bare-TLD $to= entry is kept — narrower than dropping the rule', () => {
  // badware redirect chains: `.com/c/*?s1=$doc,to=com`. DNR accepts the
  // entry syntactically; whether Chrome honours a public suffix there is
  // REVIEW §9, and keeping it can only narrow the rule.
  assert.deepEqual(
    convert('||example.com^$to=com'),
    block({ urlFilter: '||example.com^', requestDomains: ['com'] }),
  );
});

test('4.2: dedup distinguishes rules by request domains, exclusions and methods', () => {
  const rules = [
    parseLine('||d.example^$to=a.example'),
    parseLine('||d.example^$to=b.example'),
    parseLine('||d.example^$denyallow=a.example'),
    parseLine('||d.example^$denyallow=b.example'),
    parseLine('||d.example^$method=get'),
    parseLine('||d.example^$method=post'),
    parseLine('||d.example^$method=~get'),
    parseLine('||d.example^$method=~post'),
    parseLine('||d.example^$method=post'), // true duplicate
  ];
  const { dnrRules, droppedRecords } = buildDNRRules(rules);
  assert.equal(dnrRules.length, 8);
  assert.equal(droppedRecords.filter((r) => r.reason.startsWith('dedup')).length, 1);
});

// §7.1 — `$3p`/`$1p` as the FIRST option never split. OPTION_LIST_HEAD wanted
// a letter first, so `||host^$3p` was emitted as a urlFilter carrying the
// literal text `$3p`, which matches nothing: 415 corpus lines, 56 of them
// exceptions whose sites were therefore over-blocked. The Rust compiler
// accepts `~?[13]p` as an option head; the build now does too.

test('7.1: $3p as the first option splits into options, not a dead urlFilter', () => {
  assert.deepEqual(
    convert('||example.com^$3p'),
    block({ urlFilter: '||example.com^', domainType: 'thirdParty' }),
  );
  assert.deepEqual(
    convert('||example.com^$1p'),
    block({ urlFilter: '||example.com^', domainType: 'firstParty' }),
  );
  assert.deepEqual(
    convert('||example.com^$~3p'),
    block({ urlFilter: '||example.com^', domainType: 'firstParty' }),
  );
  assert.deepEqual(
    convert('||example.com^$3p,script'),
    block({ urlFilter: '||example.com^', domainType: 'thirdParty', resourceTypes: ['script'] }),
  );
  assert.deepEqual(splitPatternAndOptions('||example.com^$3p'), ['||example.com^', '3p']);
});

test('7.1: an exception with $~3p first is a scoped allow', () => {
  const rule = convert('@@||example.com^$~3p,script');
  assert.deepEqual(rule, {
    priority: 3,
    condition: {
      urlFilter: '||example.com^',
      isUrlFilterCaseSensitive: false,
      domainType: 'firstParty',
      resourceTypes: ['script'],
    },
    action: { type: 'allow' },
  });
});

test('7.1 (didn\'t re-break): $1/$2 replacement tails and digit runs are not option heads', () => {
  // The wider head is exactly `~?[13]p` followed by `,`, `=` or the end —
  // a `$1` inside a replace= value, or a `$1p` that continues, stays put.
  assert.deepEqual(
    splitPatternAndOptions('||example.com/a$replace=/(a)/$1/'),
    ['||example.com/a', 'replace=/(a)/$1/'],
  );
  assert.deepEqual(
    splitPatternAndOptions('/x\\.js$/$script,replace=/^(.)$/$1$2/'),
    ['/x\\.js$/', 'script,replace=/^(.)$/$1$2/'],
  );
  assert.deepEqual(splitPatternAndOptions('||example.com/path$1proxy'), ['||example.com/path$1proxy', '']);
  assert.deepEqual(splitPatternAndOptions('||example.com/path$2p'), ['||example.com/path$2p', '']);
  assert.deepEqual(splitPatternAndOptions('||example.com/path$13p'), ['||example.com/path$13p', '']);
});

// §7.7 — three fail-open shapes the B1 second review found in Rust, which the
// build shared. Each shipped a rule that was either wrongly scoped or
// rejected by Chrome at index time (losing the whole rule silently).

test('7.7: $~domain=x is refused, not read as un-negated', () => {
  // Read as `domain=x` the rule is scoped TO x — the opposite of what was
  // written. uBO does not accept the form; neither do we.
  for (const line of ['||example.com^$~domain=a.com', '||example.com^$~from=a.com', '||example.com^$script,~domain=a.com']) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, `${line} must be refused`);
    assert.match(parsed.reason, /unsupported-option: ~(domain|from)=/, line);
  }
});

test('7.7: a $domain= entry that is exactly ~ refuses the rule', () => {
  // `~` alone would emit an empty-string domain, which Chrome rejects at
  // ruleset indexing — the whole rule vanished silently.
  for (const line of ['||example.com^$domain=~', '||example.com^$domain=a.com|~', '||example.com^$from=~']) {
    assert.equal(isDropped(line), true, `${line} must be dropped`);
    assert.match(parseLine(line).reason, /unsupported-option: (domain|from)=~/, line);
  }
});

test('7.7: an empty scoping value refuses the rule at parse time', () => {
  for (const line of ['||example.com^$domain=', '||example.com^$domain=|', '||example.com^$from=']) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, `${line} must be refused`);
    assert.match(parsed.reason, /unsupported-option: (domain|from)= \(empty\)/, line);
  }
});

test('7.7: $script,~script refuses the rule — every included type is excluded', () => {
  assert.equal(isDropped('||example.com^$script,~script'), true);
  assert.equal(isDropped('||example.com^$script,image,~image,~script'), true);
});

test('7.7: resourceTypes is the include set minus the exclusions, never both lists', () => {
  // A type in both lists is rejected by Chrome; with an include set, emit
  // include minus exclude and no excludedResourceTypes at all.
  assert.deepEqual(
    convert('||example.com^$script,image,~script'),
    block({ urlFilter: '||example.com^', resourceTypes: ['image'] }),
  );
  assert.deepEqual(
    convert('||bad.example^$all,~image'),
    block({ urlFilter: '||bad.example^', resourceTypes: ALL_RESOURCE_TYPES.filter((t) => t !== 'image') }),
  );
});

test('7.7 (didn\'t re-break): an exclusion with no include set is still excludedResourceTypes', () => {
  assert.deepEqual(
    convert('||example.com^$~script,~image'),
    block({ urlFilter: '||example.com^', excludedResourceTypes: ['script', 'image'] }),
  );
});

test('$csp exceptions are never converted to a network allow', () => {
  // An allow for the exception form disables all network blocking on the
  // domain, where the list asked for no injected policy. They are applied by
  // narrowing the header rules instead (scripts/header-rules.test.mjs); to
  // the network pipeline they are not filters at all.
  for (const line of ['@@||example.com^$csp', '@@||example.com^$csp=script-src', '@@||example.com^$inline-script']) {
    const parsed = parseLine(line);
    assert.equal(parsed.type, 'header-exception', line);
    assert.equal(networkFilterToDNR(parsed), null, `${line} must not convert as a network filter`);
    const list = parseFilterList(line);
    assert.deepEqual(list.networkRules, [], line);
    assert.deepEqual(buildDNRRules(list.networkRules).dnrRules, [], line);
  }
});

// ---------------------------------------------------------------------------
// $badfilter two-pass suppression (prior review 4.1)
// ---------------------------------------------------------------------------

test('$badfilter cancels its base rule instead of being dropped as unsupported', () => {
  const text = [
    '||ads.example.com^$script',
    '||ads.example.com^$script,badfilter',
    '||keep.example.com^',
  ].join('\n');

  const parsed = parseFilterList(text);
  const patterns = parsed.networkRules.map((r) => r.pattern);
  assert.deepEqual(patterns, ['||keep.example.com^'], 'the badfiltered base rule must be suppressed');

  const suppressed = parsed.skippedRecords.filter((r) => r.reason.startsWith('badfilter-suppressed'));
  assert.equal(suppressed.length, 1, 'the suppression must be recorded in the skip log');
});

test('$badfilter matching is canonical: option order and domain order do not matter', () => {
  const text = [
    '||a.example^$script,domain=b.com|c.com',
    '||a.example^$domain=c.com|b.com,script,badfilter',
  ].join('\n');

  const parsed = parseFilterList(text);
  assert.deepEqual(parsed.networkRules, [], 'reordered options must still match');
});

test('$badfilter does not cancel rules whose options differ', () => {
  const text = [
    '||a.example^$script',
    '||a.example^$image,badfilter',
  ].join('\n');

  const parsed = parseFilterList(text);
  assert.equal(parsed.networkRules.length, 1, 'a badfilter for a different form must not match');
  assert.equal(parsed.networkRules[0].pattern, '||a.example^');
});

test('a $badfilter rule itself never converts to a DNR rule', () => {
  const parsed = parseLine('||example.com^$badfilter');
  assert.equal(parsed.type, 'network', 'badfilter parses as a network directive');
  assert.equal(networkFilterToDNR(parsed), null, 'but must never ship');
});

// ---------------------------------------------------------------------------
// $popup (§4.22)
// ---------------------------------------------------------------------------

test('$popup converts only for ||domain^-anchored patterns', () => {
  assert.deepEqual(
    convert('||popupads.example^$popup'),
    block({ urlFilter: '||popupads.example^', resourceTypes: ['main_frame'] }),
  );

  // Broad patterns would block ordinary navigations (a full-page
  // ERR_BLOCKED_BY_CLIENT on a legitimate link click), where ABP $popup
  // matches only script-opened popup windows.
  for (const line of ['/r.php?u=https$popup', '.com/smartpop/$popup', '/?usid=*&utid=$popup']) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, `${line} must be skipped`);
    assert.match(parsed.reason || '', /popup/, `${line} must say why`);
  }
});

// ---------------------------------------------------------------------------
// $document exceptions (REVIEW-2026-09 §5.6)
// ---------------------------------------------------------------------------

// uBO's `@@…$document` switches ALL filtering off for the matching page. The
// build emitted `allow` on `main_frame`, which only lets the navigation
// through: every block still fired on the page the author asked to be left
// alone (the NAI opt-out page is EasyList's one). DNR's equivalent is
// `allowAllRequests` on the frame — main_frame/sub_frame are the only types
// Chrome accepts on it, the same pair the runtime allowlist writes.
const frameAllow = (condition, priority = 3) => ({
  priority,
  condition: {
    isUrlFilterCaseSensitive: false,
    resourceTypes: ['main_frame', 'sub_frame'],
    ...condition,
  },
  action: { type: 'allowAllRequests' },
});
const plainAllow = (condition, priority = 3) => ({
  priority,
  condition: { isUrlFilterCaseSensitive: false, ...condition },
  action: { type: 'allow' },
});

test('5.6: @@…$document becomes allowAllRequests on main_frame and sub_frame', () => {
  assert.deepEqual(
    convert('@@||optout.networkadvertising.org^$document'),
    frameAllow({ urlFilter: '||optout.networkadvertising.org^' }),
  );
  // The `doc` alias, the way ubo-unbreak writes it.
  assert.deepEqual(
    convert('@@||ad.admitad.com/g/*&ulp=http$doc'),
    frameAllow({ urlFilter: '||ad.admitad.com/g/*&ulp=http' }),
  );
  // The existing allow bands: nothing new can outrank an $important block
  // unless the exception is $important itself.
  assert.deepEqual(
    convert('@@||optout.networkadvertising.org^$document,important'),
    frameAllow({ urlFilter: '||optout.networkadvertising.org^' }, 6),
  );
  assert.equal(parseLine('@@||optout.networkadvertising.org^$document').options.documentException, true);
});

test('5.6: $to= on a $document exception carries over — the request domain IS the page', () => {
  // `requestDomains` is matched against the frame's own URL, which is what
  // uBO matches `$to=` against for a document.
  assert.deepEqual(
    convert('@@||example.com^$document,to=example.com'),
    frameAllow({ urlFilter: '||example.com^', requestDomains: ['example.com'] }),
  );
  assert.deepEqual(
    convert('@@*$document,to=example.com'),
    frameAllow({ requestDomains: ['example.com'] }),
  );
});

test('5.6 (didn\'t re-break): a $document exception DNR would scope by the navigation\'s initiator keeps the plain allow', () => {
  // uBO tests `$domain=` and the party of a document against the page itself.
  // DNR tests both against whoever STARTED the navigation: `initiatorDomains`
  // would un-filter every page the named site links to, and `thirdParty` —
  // never true of a page in uBO — is true of every typed URL. Neither is the
  // rule that was written, so these keep the answer they always had.
  assert.deepEqual(
    convert('@@||example.com^$document,domain=example.com'),
    plainAllow({ urlFilter: '||example.com^', resourceTypes: ['main_frame'], initiatorDomains: ['example.com'] }),
  );
  assert.deepEqual(
    convert('@@||example.com^$document,from=~other.example'),
    plainAllow({ urlFilter: '||example.com^', resourceTypes: ['main_frame'], excludedInitiatorDomains: ['other.example'] }),
  );
  assert.deepEqual(
    convert('@@||example.com^$document,3p'),
    plainAllow({ urlFilter: '||example.com^', resourceTypes: ['main_frame'], domainType: 'thirdParty' }),
  );
  // The one corpus line of this shape (anti-adblock).
  assert.deepEqual(
    convert('@@||toss.onelink.me/*service.toss.im$doc,1p'),
    plainAllow({ urlFilter: '||toss.onelink.me/*service.toss.im', resourceTypes: ['main_frame'], domainType: 'firstParty' }),
  );
});

test('5.6 (didn\'t re-break): a $document exception that names no page never becomes an unscoped allowAllRequests', () => {
  // With no pattern and no `$to=` the condition would match every frame, and
  // `allowAllRequests` there switches the blocker off everywhere.
  assert.deepEqual(convert('@@*$document'), plainAllow({ resourceTypes: ['main_frame'] }));
  assert.deepEqual(
    convert('@@*$document,denyallow=example.com'),
    plainAllow({ resourceTypes: ['main_frame'], excludedRequestDomains: ['example.com'] }),
  );
});

test('5.6 (didn\'t re-break): @@…$popup stays a plain allow', () => {
  // `$popup` pushes main_frame too (EasyList has dozens of `@@||ads.x.com^$popup`)
  // and only ever meant "do not block this navigation".
  assert.deepEqual(
    convert('@@||ads.google.com^$popup'),
    plainAllow({ urlFilter: '||ads.google.com^', resourceTypes: ['main_frame'] }),
  );
  // ubo-unbreak's `$doc,popup` pair: the types did not come from `doc` alone.
  assert.equal(
    convert('@@||awstrack.me/*auth.coindesk.com$doc,popup').action.type,
    'allow',
  );
  assert.equal(
    convert('@@||awstrack.me/*auth.coindesk.com$popup,doc').action.type,
    'allow',
  );
});

test('5.6 (didn\'t re-break): $document alongside another type stays a typed allow', () => {
  assert.deepEqual(
    convert('@@||jokerly.com/Okidak/vastChecker.htm$document,subdocument'),
    plainAllow({ urlFilter: '||jokerly.com/Okidak/vastChecker.htm', resourceTypes: ['main_frame', 'sub_frame'] }),
  );
  assert.deepEqual(
    convert('@@||example.com^$script,doc'),
    plainAllow({ urlFilter: '||example.com^', resourceTypes: ['script', 'main_frame'] }),
  );
  assert.deepEqual(
    convert('@@||example.com^$document,~script'),
    plainAllow({ urlFilter: '||example.com^', resourceTypes: ['main_frame'] }),
  );
  const all = convert('@@||safe.example^$document,all');
  assert.equal(all.action.type, 'allow');
  assert.deepEqual([...all.condition.resourceTypes].sort(), [...ALL_RESOURCE_TYPES].sort());
});

test('5.6 (didn\'t re-break): an exception that names no type at all is untouched', () => {
  // "Every type on the line is main_frame" is vacuously true of an empty list.
  assert.deepEqual(
    convert('@@||safe.example^$important'),
    plainAllow({ urlFilter: '||safe.example^' }, 6),
  );
  assert.deepEqual(
    convert('@@||safe.example^$match-case'),
    { ...plainAllow({ urlFilter: '||safe.example^' }), condition: { urlFilter: '||safe.example^', isUrlFilterCaseSensitive: true } },
  );
});

test('5.6 (didn\'t re-break): a blocking $document rule is still a main_frame block', () => {
  assert.deepEqual(
    convert('||bad.example^$document'),
    block({ urlFilter: '||bad.example^', resourceTypes: ['main_frame'] }),
  );
  assert.deepEqual(
    convert('||bad.example^$doc,important'),
    block({ urlFilter: '||bad.example^', resourceTypes: ['main_frame'] }, 4),
  );
});

// ---------------------------------------------------------------------------
// redirect= / redirect-rule= (§5.42)
// ---------------------------------------------------------------------------

test('redirect-rule= never converts by itself — uBO applies it only when another filter blocks', () => {
  // The host-anchored form is a candidate: the build emits it where a shipped
  // block rule covers the same URL (scripts/redirect-rule-join.mjs). Parsed
  // alone, with no corpus to look in, it is not a network rule and ships
  // nothing.
  const anchored = parseLine('||ads.example.com^$image,redirect-rule=1x1.gif');
  assert.equal(anchored.type, 'redirect-rule');
  assert.equal(anchored.options.redirectRule, '1x1.gif');
  assert.equal(anchored.options.redirect, null);
  assert.equal(networkFilterToDNR(anchored), null);
  assert.deepEqual(networkFilterToDNRRules(anchored), []);
  assert.deepEqual(buildDNRRules([anchored]).dnrRules, [], 'not even when handed straight to the converter');

  // The site-wide form is handed to the build too, for its own join: the
  // hosts each ruleset file blocks outright (scripts/redirect-rule-sites.mjs).
  // By itself it converts to nothing either.
  for (const line of [
    '*$script,redirect-rule=noopjs,domain=site.example',
    '$script,redirect-rule=noopjs,domain=site.example',
  ]) {
    const parsed = parseLine(line);
    assert.equal(parsed.type, 'redirect-rule-site', line);
    assert.equal(networkFilterToDNR(parsed), null, line);
    assert.deepEqual(buildDNRRules([parsed]).dnrRules, [], line);
  }

  // Every other form is still refused where it is parsed.
  for (const line of [
    '/ads/banner.$image,redirect-rule=1x1.gif',
    '*.svg#$image,redirect-rule=1x1.gif',
  ]) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, line);
    assert.match(parsed.reason || '', /^redirect-rule-unsupported:/, line);
  }
});

test('$redirect= outranks a co-matching plain block but not an allow', () => {
  const redirect = convert('||ads.example.com^$image,redirect=1x1.gif');
  const plainBlock = convert('||ads.example.com^');
  const allow = convert('@@||ads.example.com^');

  assert.equal(redirect.action.type, 'redirect');
  // At EQUAL priority DNR resolves allow > block > redirect, so a co-matching
  // EasyList block would defeat the stub and hard-block where uBO serves a
  // working placeholder.
  assert.ok(redirect.priority > plainBlock.priority, 'redirect must beat a plain block');
  assert.ok(allow.priority > redirect.priority, 'an exception must still beat the redirect');
});

// ---------------------------------------------------------------------------
// $redirect= serves a real resource
// ---------------------------------------------------------------------------
//
// Every `$redirect=` used to compile to an empty `data:` body chosen by request
// type, whatever resource the filter named: `redirect=google-ima.js` served an
// empty script, `redirect=noopmp4-1s` a zero-byte "video". A page that calls
// the API it expected, or plays the clip, finds out at once.

/** Every DNR rule one filter line compiles to, ids stripped. */
function convertAll(line) {
  const parsed = parseLine(line);
  assert.equal(parsed?.type, 'network', `${line} must parse as a network filter`);
  return networkFilterToDNRRules(parsed).map(({ id, ...rest }) => {
    assert.ok(Number.isInteger(id) && id > 0, `${line}: rule id must be a positive integer`);
    return rest;
  });
}
const toFile = (file) => ({ type: 'redirect', redirect: { extensionPath: `/web_accessible_resources/${file}` } });
const inlineOf = (file, mime) => {
  const bytes = fs.readFileSync(path.join(RESOURCE_DIR, file));
  return `data:${mime}${bytes.length === 0 ? ',' : `;base64,${bytes.toString('base64')}`}`;
};

test('$redirect= points at the file the filter names, by name or by alias', () => {
  assert.deepEqual(convertAll('||ads.example.com^$script,redirect=noopjs'), [{
    priority: DNR_PRIORITY.REDIRECT,
    condition: { urlFilter: '||ads.example.com^', isUrlFilterCaseSensitive: false, resourceTypes: ['script'] },
    action: toFile('noop.js'),
  }]);
  for (const [line, file] of [
    ['||ads.example.com^$script,redirect=noop.js', 'noop.js'],
    ['||imasdk.googleapis.com/js/sdkloader/ima3.js$script,redirect=google-ima.js', 'google-ima.js'],
    ['||imasdk.googleapis.com/js/sdkloader/ima3.js$script,redirect=google-ima3', 'google-ima.js'],
    ['||pagead2.googlesyndication.com/pagead/js/adsbygoogle.js$script,redirect=googlesyndication_adsbygoogle.js', 'googlesyndication_adsbygoogle.js'],
    ['||googletagmanager.com/gtm.js$script,redirect=googletagmanager_gtm.js', 'google-analytics_analytics.js'],
    ['||example.com/fab.js$script,redirect=fuckadblock.js-3.2.0', 'nofab.js'],
    ['||ads.example.com^$image,redirect=1x1.gif', '1x1.gif'],
    ['||ads.example.com^$image,redirect=32x32.png', '32x32.png'],
    ['||ads.example.com^$media,redirect=noopmp4-1s', 'noop-1s.mp4'],
    ['||ads.example.com^$media,redirect=noopmp3-0.1s', 'noop-0.1s.mp3'],
    ['||ads.example.com^$frame,redirect=noopframe', 'noop.html'],
    ['||ads.example.com^$css,redirect=noop.css', 'noop.css'],
  ]) {
    const rules = convertAll(line);
    assert.equal(rules.length, 1, line);
    assert.deepEqual(rules[0].action, toFile(file), line);
    assert.ok(fs.existsSync(path.join(RESOURCE_DIR, file)), `${file} must exist`);
  }
  // The single-rule entry point returns the same first rule.
  assert.deepEqual(
    convert('||ads.example.com^$script,redirect=noopjs').action,
    toFile('noop.js'),
  );
});

test('the filter\'s own request types are kept as written — a script stand-in may answer an image', () => {
  // uBO serves whatever the author asked for; `$xhr,redirect=noopjs` is how a
  // list answers a fetch() of an ad script.
  const [rule] = convertAll('||ads.example.com^$image,redirect=nooptext');
  assert.deepEqual(rule.condition.resourceTypes, ['image']);
  assert.deepEqual(rule.action, toFile('noop.txt'));
  const [object] = convertAll('||ads.example.com^$object,redirect=noopjs');
  assert.deepEqual(object.condition.resourceTypes, ['object']);
});

test('an XHR is answered inline, never from an extension URL', () => {
  // `XMLHttpRequest.responseURL` and `Response.url` show where a redirect
  // ended. An extension path there reads `chrome-extension://…`; uBO makes
  // the same exception for the same reason.
  const text = convertAll('||ads.example.com/track$xhr,redirect=nooptext');
  assert.equal(text.length, 1);
  assert.deepEqual(text[0].condition.resourceTypes, ['xmlhttprequest']);
  assert.deepEqual(text[0].action, { type: 'redirect', redirect: { url: 'data:text/plain;base64,Cg==' } });
  assert.equal(text[0].action.redirect.url, inlineOf('noop.txt', 'text/plain'), 'the body is the file\'s');

  for (const [token, file, mime] of [
    ['noopvast-3.0', 'noop-vast3.xml', 'text/xml'],
    ['noopvmap-1.0', 'noop-vmap1.xml', 'text/xml'],
    ['noopjson', 'noop.json', 'application/json'],
    ['noopjs', 'noop.js', 'text/javascript'],
    ['1x1.gif', '1x1.gif', 'image/gif'],
  ]) {
    const [rule] = convertAll(`||ads.example.com^$xhr,redirect=${token}`);
    assert.equal(rule.action.redirect.url, inlineOf(file, mime), token);
    assert.equal(rule.action.redirect.extensionPath, undefined, token);
  }
});

test('a filter naming XHR among other types splits: the file for the rest, the inline body for XHR', () => {
  const rules = convertAll('||pagead2.googlesyndication.com/pagead/js/adsbygoogle.js$script,xhr,redirect=googlesyndication_adsbygoogle.js');
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0].condition.resourceTypes, ['script']);
  assert.deepEqual(rules[0].action, toFile('googlesyndication_adsbygoogle.js'));
  assert.deepEqual(rules[1].condition.resourceTypes, ['xmlhttprequest']);
  assert.equal(rules[1].action.redirect.url, inlineOf('googlesyndication_adsbygoogle.js', 'text/javascript'));
  assert.equal(rules[0].condition.urlFilter, rules[1].condition.urlFilter);
  assert.equal(rules[0].priority, rules[1].priority);
});

test('a large stand-in is not inlined: an XHR for it gets an empty body of the same type', () => {
  const ima = fs.statSync(path.join(RESOURCE_DIR, 'google-ima.js')).size;
  assert.ok(ima > MAX_INLINE_REDIRECT_BYTES, 'the IMA stand-in is the large one');
  const [rule] = convertAll('||imasdk.googleapis.com/js/sdkloader/ima3.js$xhr,redirect=google-ima.js');
  assert.equal(rule.action.redirect.url, 'data:text/javascript,');
  // Everything else the lists name fits.
  for (const file of fs.readdirSync(RESOURCE_DIR)) {
    if (file === 'google-ima.js' || file === 'README.md') continue;
    assert.ok(fs.statSync(path.join(RESOURCE_DIR, file)).size <= MAX_INLINE_REDIRECT_BYTES, `${file} would not be inlined`);
  }
});

test('a typeless $redirect= answers every request type except the navigation', () => {
  // As uBO does. A DNR condition that lists exclusions no longer leaves
  // main_frame out by default, so it has to be named.
  const rules = convertAll('||ads.example.com^$redirect=noopjs,domain=site.example');
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0], {
    priority: DNR_PRIORITY.REDIRECT,
    condition: {
      urlFilter: '||ads.example.com^',
      isUrlFilterCaseSensitive: false,
      excludedResourceTypes: ['main_frame', 'xmlhttprequest'],
      initiatorDomains: ['site.example'],
    },
    action: toFile('noop.js'),
  });
  assert.deepEqual(rules[1].condition.resourceTypes, ['xmlhttprequest']);
  assert.deepEqual(rules[1].condition.initiatorDomains, ['site.example']);
  assert.equal(rules[1].action.redirect.url, inlineOf('noop.js', 'text/javascript'));

  // The filter's own exclusions are kept alongside.
  const negated = convertAll('||ads.example.com^$~image,~xhr,redirect=noopjs');
  assert.equal(negated.length, 1, 'XHR was excluded by the filter, so no inline twin');
  assert.deepEqual(negated[0].condition.excludedResourceTypes, ['image', 'xmlhttprequest', 'main_frame']);
});

test('a $redirect= rule never answers a navigation — and the navigation stays blocked', () => {
  // An extension path as the target of a main_frame redirect would navigate
  // the tab to a page of ours. But in uBO `$redirect=` is a block AND a
  // stand-in for it: where no stand-in can answer, the block is still the
  // filter. Emitting nothing would let the navigation through.
  const shape = (rules) => rules.map((r) => [r.action.type, r.priority, r.condition.resourceTypes ?? null]);
  for (const line of [
    '||ads.example.com^$doc,redirect=noop.html',
    '||ads.example.com^$document,redirect=noopjs',
    '||ads.example.com^$popup,redirect=noop.html',
  ]) {
    const { droppedRecords, dnrRules } = buildDNRRules([parseLine(line)]);
    assert.deepEqual(shape(dnrRules), [['block', DNR_PRIORITY.BLOCK, ['main_frame']]], line);
    assert.equal(dnrRules[0].condition.urlFilter, '||ads.example.com^', line);
    assert.deepEqual(droppedRecords, [], `${line}: nothing was lost`);
  }
  assert.deepEqual(shape(convertAll('||ads.example.com^$doc,important,redirect=noop.html')),
    [['block', DNR_PRIORITY.IMPORTANT_BLOCK, ['main_frame']]]);

  // Named together with other types: a stand-in for those, a block for the
  // navigation. An exception beats both, as it beats the filter in uBO.
  assert.deepEqual(shape(convertAll('||ads.example.com^$doc,frame,redirect=noop.html')), [
    ['redirect', DNR_PRIORITY.REDIRECT, ['sub_frame']],
    ['block', DNR_PRIORITY.BLOCK, ['main_frame']],
  ]);
  const all = convertAll('||ads.example.com^$all,redirect=noop.txt');
  assert.deepEqual(all.map((r) => [r.action.type, r.condition.resourceTypes.length]),
    [['redirect', 10], ['redirect', 1], ['block', 1]]);
  for (const rule of all.filter((r) => r.action.type === 'redirect')) {
    assert.ok(!rule.condition.resourceTypes.includes('main_frame'), '$all minus the document');
  }
  assert.deepEqual(all[2].condition.resourceTypes, ['main_frame']);

  // A typeless filter names no navigation, so there is none to block —
  // except on a security list, whose blocks exist to stop one.
  assert.deepEqual(convertAll('||ads.example.com^$redirect=noopjs').map((r) => r.action.type), ['redirect', 'redirect']);
  const onSecurityList = buildDNRRules([parseLine('||bad.example.com^$redirect=noopjs')], { coverDocuments: true }).dnrRules;
  assert.deepEqual(shape(onSecurityList).at(-1), ['block', DNR_PRIORITY.BLOCK, ['main_frame']]);
  assert.equal(onSecurityList.filter((r) => r.action.type === 'redirect').length, 2);
});

test('`empty` is an empty body of the type that was asked for', () => {
  const xhr = convertAll('*$xhr,domain=site.example,redirect=empty,to=ads.example.net');
  assert.equal(xhr.length, 1);
  assert.equal(xhr[0].action.redirect.url, 'data:text/plain,');

  const typeless = convertAll('||ads.example.com^$redirect=empty,domain=site.example');
  const byTarget = Object.fromEntries(typeless.map((r) => [
    r.action.redirect.extensionPath ?? r.action.redirect.url,
    r.condition.resourceTypes ?? `not:${r.condition.excludedResourceTypes.join(',')}`,
  ]));
  assert.deepEqual(byTarget, {
    '/web_accessible_resources/empty': 'not:main_frame,xmlhttprequest,script,stylesheet,sub_frame',
    'data:text/plain,': ['xmlhttprequest'],
    '/web_accessible_resources/noop.js': ['script'],
    '/web_accessible_resources/noop.css': ['stylesheet'],
    '/web_accessible_resources/noop.html': ['sub_frame'],
  });
  assert.equal(typeless[0].action.redirect.extensionPath, '/web_accessible_resources/empty', 'the general rule comes first');

  const script = convertAll('||ads.example.com^$script,image,redirect=empty');
  assert.deepEqual(script.map((r) => [r.condition.resourceTypes, r.action.redirect.extensionPath]), [
    [['script'], '/web_accessible_resources/noop.js'],
    [['image'], '/web_accessible_resources/empty'],
  ]);
});

test('`none` blocks with no stand-in, at the priority where it outranks one', () => {
  // uBO: `redirect=none` is a block whose "redirect" is nothing, and it wins
  // over ordinary redirects. At equal priority DNR prefers block to redirect.
  assert.deepEqual(convertAll('||adsco.re^$script,redirect=none,domain=poophq.com|veev.to'), [{
    priority: DNR_PRIORITY.REDIRECT,
    condition: {
      urlFilter: '||adsco.re^',
      isUrlFilterCaseSensitive: false,
      resourceTypes: ['script'],
      initiatorDomains: ['poophq.com', 'veev.to'],
    },
    action: { type: 'block' },
  }]);
  const redirect = convert('||adsco.re^$script,redirect=noopjs');
  const none = convert('||adsco.re^$script,redirect=none');
  assert.equal(none.priority, redirect.priority);
  assert.equal(convert('||adsco.re^$script,important,redirect=none').priority, DNR_PRIORITY.IMPORTANT_REDIRECT);
});

test('an unknown resource name loses the stand-in and keeps the block, under a reason of its own', () => {
  // The lists can name a resource before this build has it — the next list
  // refresh may. In uBO the filter still blocks; emitting nothing would turn
  // every such line into "let it through" until someone read the skip log.
  const { dnrRules, droppedRecords } = buildDNRRules([
    parseLine('||ads.example.com^$script,redirect=no-such-resource.js'),
    parseLine('||ads.example.net^$script,redirect='),
    parseLine('||ads.example.org^$xhr,important,redirect=no-such-resource.js:5'),
    parseLine('||ads.example.edu^$redirect=no-such-resource.js'),
  ]);
  assert.deepEqual(dnrRules.map((r) => [r.action.type, r.priority, r.condition.urlFilter, r.condition.resourceTypes ?? null]), [
    // The plain block band, not the redirect one: a stand-in another filter
    // offers for the same request may still answer it.
    ['block', DNR_PRIORITY.BLOCK, '||ads.example.com^', ['script']],
    ['block', DNR_PRIORITY.BLOCK, '||ads.example.net^', ['script']],
    ['block', DNR_PRIORITY.IMPORTANT_BLOCK, '||ads.example.org^', ['xmlhttprequest']],
    ['block', DNR_PRIORITY.BLOCK, '||ads.example.edu^', null],
  ]);
  assert.equal(droppedRecords.length, 4, 'still reported: the skip log is where a missing resource is noticed');
  assert.match(droppedRecords[0].reason, /^redirect-unknown-resource: "no-such-resource\.js"/);
  assert.match(droppedRecords[1].reason, /^redirect-unknown-resource: ""/);
  assert.match(droppedRecords[2].reason, /^redirect-unknown-resource: "no-such-resource\.js"/);
  assert.equal(droppedRecords[0].pattern, '||ads.example.com^');
});

test('uBO\'s `:N` rank is read off the name, and a ranked redirect outranks an unranked one', () => {
  // The lists rank a specific stand-in so it wins over a site-wide noop:
  //   */fuckadblock.$script,redirect=fuckadblock.js-3.2.0:5
  //   *$script,3p,redirect=noop.js,domain=shorttrick.in
  // At one priority, which of the two Chrome applies is unspecified.
  const unranked = convert('*$script,3p,redirect=noop.js,domain=shorttrick.in');
  const ranked = convert('*/fuckadblock.$script,redirect=fuckadblock.js-3.2.0:5');
  assert.deepEqual(ranked.action, toFile('nofab.js'), 'the rank is not part of the name');
  assert.equal(unranked.priority, DNR_PRIORITY.REDIRECT);
  assert.equal(ranked.priority, DNR_PRIORITY.REDIRECT + RANKED_REDIRECT_STEP);
  assert.ok(ranked.priority > unranked.priority);

  // One step, and the number it lands on is the allow band's: DNR settles
  // that tie for the allow (allow > block > redirect), so an exception still
  // wins — and so does the important block above it.
  assert.equal(ranked.priority, DNR_PRIORITY.ALLOW);
  assert.equal(convert('@@*/fuckadblock.$script').priority, ranked.priority);
  assert.ok(convert('*/fuckadblock.$script,important').priority > ranked.priority);
  assert.ok(ranked.priority > convert('*/fuckadblock.$script').priority, 'and a plain block still loses to it');

  // Two tiers: any positive rank is "ranked"; zero and negative are not.
  for (const [rank, step] of [['', 0], [':0', 0], [':-1', 0], [':5', 1], [':6', 1], [':10', 1]]) {
    const [rule] = convertAll(`||ads.example.com^$script,redirect=noopjs${rank}`);
    assert.deepEqual(rule.action, toFile('noop.js'), rank);
    assert.equal(rule.priority, DNR_PRIORITY.REDIRECT + step * RANKED_REDIRECT_STEP, rank);
  }
  const important = convert('||ads.example.com^$script,important,redirect=nobab2.js:10');
  assert.equal(important.priority, DNR_PRIORITY.IMPORTANT_REDIRECT + RANKED_REDIRECT_STEP);
  assert.equal(important.priority, DNR_PRIORITY.IMPORTANT_ALLOW, 'again the allow band of its importance');
  assert.equal(convert('@@||ads.example.com^$script,important').priority, important.priority);

  // Every rule a ranked filter emits carries the rank, the inline twin included.
  const split = convertAll('||ads.example.com^$script,xhr,redirect=noopjs:5');
  assert.deepEqual(split.map((r) => r.priority), [3, 3]);
  // `none:5` is a block at that priority: it withholds ranked stand-ins too.
  const none = convert('||adsco.re^$script,redirect=none:5,domain=poophq.com');
  assert.deepEqual(none.action, { type: 'block' });
  assert.equal(none.priority, DNR_PRIORITY.REDIRECT + RANKED_REDIRECT_STEP);
});

test('the `$empty` and `$mp4` shorthands are the redirects they abbreviate', () => {
  // They were ignored ("no resource library"), which shipped a plain block.
  assert.deepEqual(convertAll('||ads.example.com^$script,empty'), convertAll('||ads.example.com^$script,redirect=empty'));
  const mp4 = convertAll('||ads.example.com/clip$mp4');
  assert.equal(mp4.length, 1);
  assert.deepEqual(mp4[0].condition.resourceTypes, ['media'], '$mp4 implies the media type');
  assert.deepEqual(mp4[0].action, toFile('noop-1s.mp4'));
});

test('an exception written with $redirect= or $redirect-rule is never a network allow', () => {
  // uBO reads both as "do not redirect here"; the request stays blocked.
  // Compiled as an allow it would switch blocking off for the URL instead.
  for (const line of [
    '@@||googletagmanager.com/gtm.js$script,redirect-rule,domain=site.example',
    '@@||googletagmanager.com/gtm.js$script,redirect-rule=googletagmanager_gtm.js:5,domain=site.example',
    '@@||ads.example.com^$script,redirect=noopjs',
    '@@||ads.example.com^$script,empty',
  ]) {
    const parsed = parseLine(line);
    assert.equal(parsed.type, 'redirect-exception', line);
    assert.equal(networkFilterToDNR(parsed), null, `${line} must not convert on its own`);
    assert.deepEqual(networkFilterToDNRRules(parsed), [], line);
  }
});

test('a redirect in a navigation-blocking list still leaves the document alone', () => {
  // `coverDocuments` pins every type, main_frame included, on a security
  // list's typeless blocks. A redirect there must not inherit that.
  const rules = networkFilterToDNRRules(parseLine('||bad.example^$redirect=noopjs'), { coverDocuments: true });
  assert.deepEqual(rules[0].condition.excludedResourceTypes, ['main_frame', 'xmlhttprequest']);
  assert.equal(rules[0].condition.resourceTypes, undefined);
});

test('(didn\'t re-break) an exception still beats a redirect, and a plain block still loses to it', () => {
  const redirect = convert('||ads.example.com^$script,redirect=noopjs');
  assert.ok(convert('@@||ads.example.com^$script').priority > redirect.priority);
  assert.ok(redirect.priority > convert('||ads.example.com^$script').priority);
  // $removeparam is still a transform, untouched by any of this.
  assert.deepEqual(convert('||example.com^$removeparam=utm_source').action, {
    type: 'redirect',
    redirect: { transform: { queryTransform: { removeParams: ['utm_source'] } } },
  });
});

test('$removeparam stays in the block band so a co-matching block wins the tie', () => {
  const removeparam = convert('||example.com^$removeparam=utm_source');
  const plainBlock = convert('||example.com^');
  assert.equal(removeparam.priority, plainBlock.priority);
});

// ---------------------------------------------------------------------------
// Case sensitivity (§5.46)
// ---------------------------------------------------------------------------

test('rules are case-insensitive by default, case-sensitive only with $match-case', () => {
  assert.equal(
    convert('||example.com/adframe.$script').condition.isUrlFilterCaseSensitive,
    false,
    'ABP filters are case-insensitive absent $match-case',
  );
  assert.equal(
    convert('||example.com/AdFrame.$script,match-case').condition.isUrlFilterCaseSensitive,
    true,
    '$match-case must be honoured',
  );
  assert.equal(
    convert('/banner[0-9]+\\.gif/').condition.isUrlFilterCaseSensitive,
    false,
    'regex rules get the explicit flag too',
  );
});

// ---------------------------------------------------------------------------
// Regex filters ending in `$/` (§5.45)
// ---------------------------------------------------------------------------

test('a regex filter ending in an anchor keeps its $ — not split as options', () => {
  assert.deepEqual(
    convert('/banner[0-9]+\\.gif$/'),
    block({ regexFilter: 'banner[0-9]+\\.gif$' }),
  );
});

test('options after a regex literal are still recognised', () => {
  assert.deepEqual(
    convert('/banner[0-9]+/$script'),
    block({ regexFilter: 'banner[0-9]+', resourceTypes: ['script'] }),
  );
});

test('a path-anchored (non-regex) pattern still splits options at $', () => {
  assert.deepEqual(
    convert('/banner-$image'),
    block({ urlFilter: '/banner-', resourceTypes: ['image'] }),
  );
});

// ---------------------------------------------------------------------------
// RE2 cost estimator (§5.44)
// ---------------------------------------------------------------------------

test('patterns containing .* survive the RE2 cost estimate', () => {
  // RE2 compiles `.` to one byte-range instruction and never backtracks; the
  // old estimator costed it at 256 alternatives ×10 for the star, so any
  // pattern containing `.*` blew the budget and ~100 valid rules were dropped.
  assert.notEqual(convert('/^https?:.*\\/adframe\\/banner/'), null);
  assert.notEqual(convert('/ads[0-9a-z]+\\.example\\.com/'), null);
});

test('regex source length is bounded by the compiled budget, not by 256 chars', () => {
  // Prior review 4.4 asked for the source-length cap to be raised to 256 on
  // the theory that 256 characters fit Chrome's 2KB RE2 budget. Chrome
  // disagrees: it refused an 79-character pattern at ruleset load, because the
  // budget is spent on compiled instructions across BOTH the forward and
  // reverse programs, and a literal character costs one instruction each.
  // The source-length cap is now a backstop; the instruction budget is the
  // limit that actually decides, and it binds first.
  assert.notEqual(convert(`/${'a'.repeat(60)}/`), null, 'a short literal regex still fits');
  assert.equal(convert(`/${'a'.repeat(200)}/`), null, 'a 200-char literal exceeds the compiled budget');
  assert.equal(convert(`/${'a'.repeat(300)}/`), null, 'and so does anything past the source cap');
});

test('bounded quantifier unrolling is still costed', () => {
  // RE2 really does unroll bounded repetition, so this guard must survive
  // the recalibration.
  assert.equal(convert(`/[0-9a-z]{100}[0-9a-z]{100}[0-9a-z]{100}/`), null);
});

// ---------------------------------------------------------------------------
// Wildcard $domain= entries (§5.43)
// ---------------------------------------------------------------------------

test('wildcard-only $domain= drops the rule — gmx.* is invalid DNR', () => {
  assert.equal(convert('||ads.example^$domain=gmx.*'), null);
});

test('wildcard $domain= entries are pruned when concrete domains remain', () => {
  assert.deepEqual(
    convert('||ads.example^$domain=gmx.*|real.example'),
    block({ urlFilter: '||ads.example^', initiatorDomains: ['real.example'] }),
  );
});

test('a wildcard $domain= EXCLUSION drops the rule rather than over-applying it', () => {
  assert.equal(convert('||ads.example^$domain=~gmx.*'), null);
});

// ---------------------------------------------------------------------------
// Dedup key (§5.41)
// ---------------------------------------------------------------------------

test('dedup keeps rules that differ only in action payload or priority', () => {
  const rules = [
    parseLine('||y.example^$removeparam=utm_source'),
    parseLine('||y.example^$removeparam=utm_medium'),
    parseLine('||z.example^'),
    parseLine('||z.example^$important'),
    parseLine('||z.example^'), // true duplicate — must still dedup
  ];
  const { dnrRules, droppedRecords } = buildDNRRules(rules);

  assert.equal(dnrRules.length, 4, 'both removeparams and both priorities must survive');
  assert.equal(
    droppedRecords.filter((r) => r.reason.startsWith('dedup')).length,
    1,
    'the true duplicate is still removed',
  );
});

// ---------------------------------------------------------------------------
// TLD guard operates on the whole host, not the first label (§4.3)
// ---------------------------------------------------------------------------

test('the bare-TLD guard rejects a TLD-only host, not a subdomain that shares a TLD name', () => {
  // The guard captured only up to the first dot, so every pattern whose first
  // SUBDOMAIN label collided with a TLD name was dropped as "anchors on TLD":
  // 1,907 valid filters on a live corpus, 35 of them `@@` exceptions (16 in
  // unbreak.txt, so EasyPrivacy's block shipped while its escape was deleted).
  for (const line of [
    '||app.adjust.com^',
    '||app.link/_r?',
    '||app.clickfunnels.com/cf.js',
    '||cc.naver.com/cc',
    '||tv.example.org^',
    '||dev.example.co.uk^',
    '||in.com/common/script_catch.js',
  ]) {
    assert.ok(convert(line), `${line} must survive the TLD guard`);
  }

  const exception = convert('@@||dev.visualwebsiteoptimizer.com^');
  assert.deepEqual(exception, {
    priority: 3,
    condition: { urlFilter: '||dev.visualwebsiteoptimizer.com^', isUrlFilterCaseSensitive: false },
    action: { type: 'allow' },
  });
});

test('a genuinely bare TLD anchor is still rejected', () => {
  // The guard exists because ||com^ matches every .com host.
  for (const line of ['||com^', '||xyz^', '||co.', '||tv^', '||com/path/ads.js']) {
    assert.equal(convert(line), null, `${line} must still be dropped`);
  }
});

test('an unscoped multi-label public suffix is rejected, a $domain=-scoped one is kept', () => {
  // ||co.uk^ is as broad as ||com^ — but the corpus ships several deliberate
  // narrow rules on public suffixes (||cloudfront.net^$domain=…,
  // ||pages.dev^$script,domain=…), and dropping those costs real coverage.
  assert.equal(convert('||co.uk^'), null);
  assert.equal(convert('||com.br^'), null);
  assert.deepEqual(
    convert('||cloudfront.net^$domain=a.example|b.example'),
    block({ urlFilter: '||cloudfront.net^', initiatorDomains: ['a.example', 'b.example'] }),
  );
  assert.ok(convert('||cloudfront.net/ads/banner.js'), 'a path-scoped rule is not a suffix anchor');
});

// ---------------------------------------------------------------------------
// $badfilter is resolved corpus-wide, not per list (§4.4)
// ---------------------------------------------------------------------------

test('parseFilterList reports the list\'s own $badfilter keys for a corpus-wide pass', () => {
  const unbreak = parseFilterList('||sumo.com^$third-party,badfilter\n||keep.example^\n');
  assert.equal(unbreak.badfilterKeys.size, 1);
  assert.equal(unbreak.networkRules.length, 1, 'the badfilter directive itself never ships');
});

test('a $badfilter in one list cancels a matching rule in another list', () => {
  // unbreak.txt ships 204 badfilters, NONE of which match a rule in
  // unbreak.txt itself while 34 exactly match live EasyList/EasyPrivacy rules.
  // Per-list scope therefore delivered ~0% of the feature to its only real
  // consumer, and `||sumo.com^` kept breaking sites.
  const unbreak = parseFilterList('||sumo.com^$third-party,badfilter\n');
  const privacy = parseFilterList('||sumo.com^$third-party\n||other.example^\n');

  // Phase 1 leaves the victim alive — its own list carries no badfilter.
  assert.equal(privacy.networkRules.length, 2);

  const corpusKeys = new Set([...unbreak.badfilterKeys]);
  const { rules, suppressed } = applyBadfilterSuppression(privacy.networkRules, corpusKeys);
  assert.equal(suppressed.length, 1);
  assert.equal(suppressed[0].pattern, '||sumo.com^');
  assert.deepEqual(rules.map((r) => r.pattern), ['||other.example^']);
});

test('per-list $badfilter suppression still applies with no corpus keys supplied', () => {
  const parsed = parseFilterList('||ads.example^\n||ads.example^$badfilter\n||keep.example^\n');
  assert.deepEqual(parsed.networkRules.map((r) => r.pattern), ['||keep.example^']);
  assert.equal(
    parsed.skippedRecords.filter((r) => r.reason.startsWith('badfilter-suppressed')).length,
    1,
  );
});

test('a corpus-wide badfilter still requires an exact canonical match', () => {
  // uBO's subset-$domain= narrowing cannot be expressed by exact matching, and
  // guessing would cancel rules the author never targeted.
  const bad = parseFilterList('||ads.example^$third-party,badfilter\n');
  const victim = parseFilterList('||ads.example^\n');
  const { suppressed } = applyBadfilterSuppression(
    victim.networkRules,
    new Set([...bad.badfilterKeys]),
  );
  assert.equal(suppressed.length, 0);
});

// ---------------------------------------------------------------------------
// $domain= values are validated against the DNR schema (§5.29)
// ---------------------------------------------------------------------------

test('$domain= entries are lowercased, punycoded, and empty entries dropped', () => {
  // Chrome rejects the whole rule at ruleset indexing if any entry is
  // uppercase, non-ASCII or empty — `$domain=foo.com|` used to emit
  // ["foo.com", ""] and cost the entire filter.
  assert.deepEqual(
    convert('||ads.example^$domain=foo.com|'),
    block({ urlFilter: '||ads.example^', initiatorDomains: ['foo.com'] }),
  );
  assert.deepEqual(
    convert('||ads.example^$domain=Example.COM'),
    block({ urlFilter: '||ads.example^', initiatorDomains: ['example.com'] }),
  );
  assert.deepEqual(
    convert('||ads.example^$domain=bücher.de'),
    block({ urlFilter: '||ads.example^', initiatorDomains: ['xn--bcher-kva.de'] }),
  );
  assert.deepEqual(
    convert('||ads.example^$domain=~Example.COM'),
    block({ urlFilter: '||ads.example^', excludedInitiatorDomains: ['example.com'] }),
  );
});

test('a $domain= list that normalises to nothing drops the rule instead of shipping it unscoped', () => {
  // Mirrors the wildcard-domain handling: losing every positive entry would
  // widen the rule from "on these sites" to "everywhere".
  assert.equal(isDropped('||ads.example^$domain=|'), true);
  assert.equal(convert('||ads.example^$domain=ex ample.com'), null);
});

test('an unencodable ~exclusion drops the rule rather than over-applying it', () => {
  assert.equal(convert('||ads.example^$domain=~ex ample.com'), null);
});

// ---------------------------------------------------------------------------
// $removeparam forms we cannot express (§5.30)
// ---------------------------------------------------------------------------

test('$removeparam=~keep is skipped, not shipped stripping a param called "~keep"', () => {
  const parsed = parseLine('||ads.example^$removeparam=~keep');
  assert.equal(parsed.skip, true);
  assert.match(parsed.reason || '', /removeparam-negation/);
});

test('$removeparam=/regex/ is skipped, not shipped stripping a param called "/regex/"', () => {
  const parsed = parseLine('||content.example/api*&ad=$xhr,removeparam=/^ad/,domain=a.example');
  assert.equal(parsed.skip, true);
  assert.match(parsed.reason || '', /removeparam-regex/);
});

test('$removeparam with no value is skipped rather than falling through to a hard block', () => {
  const parsed = parseLine('||ads.example^$removeparam=');
  assert.equal(parsed.skip, true);
  assert.match(parsed.reason || '', /removeparam-all/);
});

test('a literal $removeparam=name still becomes a queryTransform', () => {
  assert.deepEqual(convert('||ads.example^$removeparam=utm_source'), {
    priority: 1,
    condition: { urlFilter: '||ads.example^', isUrlFilterCaseSensitive: false },
    action: {
      type: 'redirect',
      redirect: { transform: { queryTransform: { removeParams: ['utm_source'] } } },
    },
  });
});


// ---------------------------------------------------------------------------
// Chrome refuses a regexFilter whose compiled RE2 program exceeds 2KB, and
// says so only in chrome://extensions. Both defects below shipped rules that
// were silently dropped at ruleset load.
// ---------------------------------------------------------------------------

test('the options separator is found before the regex delimiter, not after', () => {
  // A plain path pattern that both starts and ends with `/`, because its
  // `replace=` value is slash-delimited. Treating it as a regex literal put
  // the whole option string into regexFilter.
  assert.deepEqual(
    splitPatternAndOptions(String.raw`/theme/002/js/application.js?2.0|$script,1p,replace=/video\.maxPop/0/`),
    ['/theme/002/js/application.js?2.0|', String.raw`script,1p,replace=/video\.maxPop/0/`],
  );

  // `$` inside the pattern is an anchor; the separator is the later one whose
  // tail actually parses as an option list.
  assert.deepEqual(
    splitPatternAndOptions(String.raw`/\/_static\/[a-z0-9]{12}\.js\?nonce=\d+$/$script,1p,match-case`),
    [String.raw`/\/_static\/[a-z0-9]{12}\.js\?nonce=\d+$/`, 'script,1p,match-case'],
  );

  // A bare regex literal ending in an anchor has no options at all: the only
  // `$` present is followed by `/`, which is not an option name.
  assert.deepEqual(
    splitPatternAndOptions(String.raw`/banner[0-9]+\.gif$/`),
    [String.raw`/banner[0-9]+\.gif$/`, ''],
  );

  assert.deepEqual(splitPatternAndOptions('||example.com^$third-party'), ['||example.com^', 'third-party']);
  assert.deepEqual(splitPatternAndOptions('||example.com^'), ['||example.com^', '']);
});

test('a rule whose options are slash-delimited never lands in regexFilter', () => {
  for (const line of [
    String.raw`/theme/002/js/application.js?2.0|$script,1p,replace=/video\.maxPop/0/`,
    String.raw`/_static/delivery.js?nonce=$script,1p,header=server:/^openresty\//`,
  ]) {
    const parsed = parseLine(line);
    if (parsed?.skip || parsed === null) continue; // dropped for an unsupported modifier is fine
    const rule = networkFilterToDNR(parsed);
    if (!rule) continue;
    const rf = rule.condition.regexFilter ?? '';
    for (const marker of ['$script,', ',replace=', ',header=']) {
      assert.ok(!rf.includes(marker), `option text leaked into regexFilter: ${rf}`);
    }
  }
});

test('the RE2 budget straddles the boundary Chrome demonstrated', () => {
  // Bisected over three load cycles against real chrome://extensions output.
  // These two were refused; the third loaded. The budget must sit between
  // them, and the gap is only three instructions wide -- so a recalibration
  // that moves it up has to justify itself against this evidence.
  const refused = [
    String.raw`nyaa\.land\/static\/[a-z0-9]{32}\.jpg$`,          // scored 86
    String.raw`\bgamatotv\.info\/[a-z0-9]{32}\.js\b`,            // scored 85
  ];
  for (const pattern of refused) {
    assert.ok(
      estimateRegexNfaCost(pattern) > MAX_REGEX_NFA_COST,
      `Chrome refused this, we must too: ${pattern} scored ${estimateRegexNfaCost(pattern)}`,
    );
  }
  // 38 characters is not a lot; `{32}` of a two-range class is what costs.
  assert.ok(refused.every((p) => p.length < 40), 'these are short patterns, not obvious monsters');
});

test('the RE2 budget rejects the patterns Chrome rejected', () => {
  // Every one of these was refused at ruleset load with "exceeded the 2KB
  // memory limit". The cheapest scored 104, which is why the budget sits below
  // that. Cost is dominated by bounded repeats of a class, and by `.` — which
  // under UTF-8 is a multi-byte alternation, not one byte range.
  const refusedByChrome = [
    String.raw`(https?:\/\/)104\.154\..{100,}`,
    String.raw`^https?:\/\/[0-9a-f]{50,}\.s3\.amazonaws\.com\/[0-9a-f]{10}$`,
    String.raw`^https:\/\/st\.pussyspace\.(?:com|net)\/upload\/cat\.image\/[_3a-z]{2,16}\.jpg$`,
    String.raw`^https:\/\/cdn\.jsdelivr\.net\/npm\/[-a-z_]{4,22}@latest\/dist\/script\.min\.js$`,
    String.raw`(https?:\/\/)\w{30,}\.me\/\w{30,}\.`,
  ];
  for (const pattern of refusedByChrome) {
    assert.ok(
      estimateRegexNfaCost(pattern) > MAX_REGEX_NFA_COST,
      `should be over budget: ${pattern} scored ${estimateRegexNfaCost(pattern)}`,
    );
  }
});

test('ordinary regex filters stay within the RE2 budget', () => {
  for (const pattern of [
    String.raw`^https?:\/\/ads\.example\.com\/banner\.gif$`,
    String.raw`\/pagead\/[0-9]{3}\.js`,
    String.raw`^https:\/\/cdn\.example\.net\/[a-f0-9]{8}\.js$`,
  ]) {
    assert.ok(
      estimateRegexNfaCost(pattern) <= MAX_REGEX_NFA_COST,
      `should fit: ${pattern} scored ${estimateRegexNfaCost(pattern)}`,
    );
  }
});

test('a bounded repeat of a class is costed by its upper bound', () => {
  // `{n,}` unrolls n times in RE2; costing it as 1 is what admitted `.{100,}`.
  const one = estimateRegexNfaCost(String.raw`[0-9a-f]`);
  const fifty = estimateRegexNfaCost(String.raw`[0-9a-f]{50,}`);
  assert.ok(fifty >= one * 40, `expected ~50x growth, got ${one} -> ${fifty}`);
  assert.ok(estimateRegexNfaCost('.') > 1, 'dot spans multi-byte sequences under UTF-8');
});
