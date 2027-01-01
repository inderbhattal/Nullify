import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

import * as build from './build-rules.mjs';
import * as reference from '../tests/helpers/dnr-reference.mjs';

/**
 * `$csp=`, `$inline-script` and `$inline-font`: filters that block nothing
 * and add a response header to a document instead. (`$permissions=` is the
 * fourth such option, and is refused: see the test.)
 *
 * They used to be skipped, and worse: `inline-script` was dropped from its
 * line and the rest shipped, so `||au.ign.com^$inline-script` compiled to a
 * block of every request to that host. The tests here go through the build's
 * own functions (`parseLine`, `parseFilterList`, `resolveHeaderFilters`), and
 * the last section runs them over the vendored lists.
 *
 * `build` is imported whole so that a function this suite needs and the
 * build does not have yet fails the test that needs it, not the file.
 */

const { parseLine, parseFilterList, DNR_PRIORITY } = build;

const CSP = 'content-security-policy';
const BOTH = ['main_frame', 'sub_frame'];

const append = (header, value) => ({ type: 'modifyHeaders', responseHeaders: [{ header, operation: 'append', value }] });

/** Compile lists of filter text the way the build does; one entry per list. */
function compile(...texts) {
  const parsedLists = texts.map((text) => parseFilterList(text));
  const resolved = build.resolveHeaderFilters(parsedLists);
  const rules = parsedLists.map((parsed) => resolved.rules.get(parsed) ?? []);
  return { parsedLists, resolved, rules, all: rules.flat() };
}

/** The rules of one list, without their ids. */
function rulesOf(text) {
  return compile(text).rules[0].map(({ id, ...rest }) => {
    assert.ok(Number.isInteger(id) && id >= build.HEADER_RULE_ID_START, `id ${id} must be in the header range`);
    return rest;
  });
}

const reasonsOf = (parsed) => parsed.skippedRecords.map((record) => record.reason);

// ---------------------------------------------------------------------------
// Reading the line
// ---------------------------------------------------------------------------

test('a $csp= line is a header filter, not a skipped line', () => {
  const parsed = parseLine("||example.com^$csp=script-src 'self'");
  assert.equal(parsed.skip, undefined);
  assert.equal(parsed.type, 'header-modifier');
  assert.equal(parsed.pattern, '||example.com^');
  assert.deepEqual(parsed.header, { kind: 'csp', value: "script-src 'self'" });
});

test('the policy is read up to the next option, not up to the next comma', () => {
  const parsed = parseLine("$csp=child-src 'none'; frame-src 'self' *; worker-src 'none',domain=a.example|b.example");
  assert.equal(parsed.type, 'header-modifier');
  assert.equal(parsed.header.value, "child-src 'none'; frame-src 'self' *; worker-src 'none'");
  assert.deepEqual(parsed.options.initiatorDomains, ['a.example', 'b.example']);

  // Options on both sides of it, and a comma inside it that starts no option.
  const both = parseLine("||x.example^$doc,csp=script-src 'self', object-src 'none',important");
  assert.equal(both.header.value, "script-src 'self', object-src 'none'");
  assert.deepEqual(both.options.resourceTypes, ['main_frame']);
  assert.equal(both.options.important, true);

  // A value written last runs to the end of the line, trailing `;` and all.
  assert.equal(parseLine("||x.example^$csp=worker-src 'none';").header.value, "worker-src 'none';");
});

test('an option the compiler does not know still refuses the line when it follows a policy', () => {
  const parsed = parseLine("||x.example^$csp=script-src 'self',someFutureOption=1");
  assert.equal(parsed.skip, true);
  assert.match(parsed.reason, /unsupported-option: someFutureOption=1/);
});

test('a policy that names a reporting endpoint is refused', () => {
  // An injected `report-uri` would send the address of every page the filter
  // matches to a host of the list's choosing.
  for (const value of ['script-src *; report-uri https://collect.example/r', 'report-to group', "default-src 'self',report-uri /x"]) {
    const parsed = parseLine(`||x.example^$csp=${value}`);
    assert.equal(parsed.skip, true, value);
    assert.match(parsed.reason, /^header-modifier-value: /, value);
  }
  // The words inside a source expression are not the directive.
  assert.equal(parseLine('||x.example^$csp=script-src https://report-uri.example').type, 'header-modifier');
});

test('a $csp with no policy is only meaningful on an exception', () => {
  const block = parseLine('||x.example^$csp');
  assert.equal(block.skip, true);
  assert.match(block.reason, /^header-modifier-value: /);

  const all = parseLine('@@||x.example^$csp');
  assert.equal(all.type, 'header-exception');
  assert.deepEqual(all.header, { kind: 'csp', value: null });

  const one = parseLine("@@||x.example^$csp=worker-src 'none',frame");
  assert.equal(one.type, 'header-exception');
  assert.deepEqual(one.header, { kind: 'csp', value: "worker-src 'none'" });
  assert.deepEqual(one.options.resourceTypes, ['sub_frame']);
});

test('$permissions= is refused, filter and exception, under a reason of its own', () => {
  // A browser reads every Permissions-Policy line of a response as one
  // dictionary, in which the last member of a name wins. An appended
  // `camera=*` would relax a site's own `camera=()`; an appended value it
  // cannot parse (`camera=(a,b)`) drops the whole header, the site's lines
  // included. So nothing is appended to that header.
  for (const line of [
    '||x.example^$permissions=browsing-topics=()|camera=(self)',
    '||x.example^$permissions=camera=*',
    '||x.example^$permissions=camera=(a,b)',
    '||x.example^$doc,permissions=geolocation=(),domain=a.example',
    '@@||cjisonline.com^$permissions=browsing-topics=()',
    '@@||x.example^$permissions',
  ]) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, line);
    assert.match(parsed.reason, /^permissions-modifier: /, line);
    const list = parseFilterList(line);
    assert.deepEqual([list.networkRules, list.headerFilters, list.headerExceptions], [[], [], []], line);
    assert.equal(compile(line).all.length, 0, line);
  }
  // The exception above is the one line in the vendored lists; it must not
  // go back to being a network allow for its host.
});

test('a policy is refused when it names a reporting endpoint in any case, or is not printable ASCII', () => {
  for (const value of ['script-src *; Report-URI https://collect.example/r', 'REPORT-TO group', "default-src 'self';report-To x"]) {
    const parsed = parseLine(`||x.example^$csp=${value}`);
    assert.equal(parsed.skip, true, value);
    assert.match(parsed.reason, /^header-modifier-value: .*reporting endpoint/, value);
  }
  // Chrome refuses a header value it cannot send, and with it the rule.
  for (const value of ["script-src 'self'\t*", 'script-src https://b\u00fccher.example', "script-src 'self' \u2028*"]) {
    const parsed = parseLine(`||x.example^$csp=${value}`);
    assert.equal(parsed.skip, true, JSON.stringify(value));
    assert.match(parsed.reason, /^header-modifier-value: .*printable ASCII/, JSON.stringify(value));
  }
});

test('$inline-script alone is a header filter and no network filter', () => {
  const parsed = parseLine('||au.ign.com^$inline-script');
  assert.equal(parsed.type, 'header-modifier');
  assert.equal(parsed.header.kind, 'inline-script');
  assert.equal(parsed.companions, undefined);

  const font = parseLine('||x.example^$inline-font');
  assert.equal(font.type, 'header-modifier');
  assert.equal(font.header.kind, 'inline-font');
});

test('$inline-script beside a request type is two filters from one line', () => {
  const parsed = parseLine('*$1p,inline-script,script,domain=x.example');
  assert.equal(parsed.type, 'network');
  assert.deepEqual(parsed.options.resourceTypes, ['script']);
  assert.equal(parsed.companions.length, 1);
  assert.equal(parsed.companions[0].type, 'header-modifier');
  assert.equal(parsed.companions[0].header.kind, 'inline-script');

  const list = parseFilterList('*$1p,inline-script,script,domain=x.example');
  assert.equal(list.networkRules.length, 1);
  assert.equal(list.headerFilters.length, 1);
  assert.equal(list.headerFilters[0].line, '*$1p,inline-script,script,domain=x.example');
});

test('an exception that names inline-script never becomes a network allow for its host', () => {
  // The option used to be dropped and the rest shipped: `@@||x.example^` as
  // an allow of every request to the host.
  const alone = parseLine('@@||x.example^$inline-script');
  assert.equal(alone.type, 'header-exception');
  assert.equal(alone.header.kind, 'inline-script');

  const list = parseFilterList('@@||x.example^$inline-script\n@@||x.example^$csp\n@@||x.example^$csp=script-src');
  assert.equal(list.networkRules.length, 0);
  assert.equal(list.headerExceptions.length, 3);
});

test('a header option the line combines with something that is not a filter on documents is refused', () => {
  for (const line of [
    "||x.example^$csp=script-src 'self',redirect=noopjs",
    "||x.example^$csp=script-src 'self',removeparam=a",
    "||x.example^$csp=script-src 'self',popup",
    "||x.example^$csp=script-src 'self',inline-script",
    "||x.example^$csp=script-src 'self',permissions=camera=()",
  ]) {
    const parsed = parseLine(line);
    assert.equal(parsed.skip, true, line);
    assert.match(parsed.reason, /^header-modifier-unsupported: /, line);
  }
});

// ---------------------------------------------------------------------------
// What a filter compiles to
// ---------------------------------------------------------------------------

test('||host^$csp= is one rule that appends the policy to pages and frames', () => {
  assert.deepEqual(rulesOf("||example.com^$csp=script-src 'self'"), [{
    priority: DNR_PRIORITY.BLOCK,
    condition: { urlFilter: '||example.com^', isUrlFilterCaseSensitive: false, resourceTypes: BOTH },
    action: append(CSP, "script-src 'self'"),
  }]);
});

test('$doc and $frame choose the one kind of document', () => {
  const [page] = rulesOf("||example.com^$doc,csp=script-src 'self'");
  assert.deepEqual(page.condition.resourceTypes, ['main_frame']);
  const [page2] = rulesOf("||example.com^$document,csp=script-src 'self'");
  assert.deepEqual(page2.condition.resourceTypes, ['main_frame']);
  const [frame] = rulesOf("||example.com^$frame,csp=script-src 'self'");
  assert.deepEqual(frame.condition.resourceTypes, ['sub_frame']);
  const [frame2] = rulesOf("||example.com^$subdocument,csp=script-src 'self'");
  assert.deepEqual(frame2.condition.resourceTypes, ['sub_frame']);
  const [notFrame] = rulesOf("||example.com^$~frame,csp=script-src 'self'");
  assert.deepEqual(notFrame.condition.resourceTypes, ['main_frame']);

  // A type that is not a document: the policy has nothing to be added to.
  const { parsedLists, all } = compile("||example.com^$script,csp=script-src 'self'");
  assert.equal(all.length, 0);
  assert.match(reasonsOf(parsedLists[0])[0], /^header-modifier-no-document: /);
});

test('a filter scoped by domain= with no URL is the page and the frames inside it', () => {
  // "The page" is a different DNR field in each case: a page is the request
  // itself, a frame is a request the page started.
  const rules = rulesOf("$csp=script-src 'self',domain=a.example|b.example");
  assert.deepEqual(rules, [
    {
      priority: DNR_PRIORITY.BLOCK,
      condition: { resourceTypes: ['main_frame'], requestDomains: ['a.example', 'b.example'] },
      action: append(CSP, "script-src 'self'"),
    },
    {
      priority: DNR_PRIORITY.BLOCK,
      condition: { resourceTypes: ['sub_frame'], initiatorDomains: ['a.example', 'b.example'] },
      action: append(CSP, "script-src 'self'"),
    },
  ]);
  for (const rule of rules) {
    if (rule.condition.resourceTypes.includes('main_frame')) {
      assert.equal(rule.condition.initiatorDomains, undefined, 'who started a navigation says nothing about the page');
    }
  }

  // The two halves are one filter: they stay in one ruleset file.
  const { resolved, rules: [compiled] } = compile("$csp=script-src 'self',domain=a.example");
  assert.equal(resolved.tied.has(compiled[0]), false);
  assert.equal(resolved.tied.has(compiled[1]), true);
});

test('domain=~site keeps the filter off that page and off its frames', () => {
  const rules = rulesOf("||cdn.example^$csp=script-src 'self',domain=~a.example");
  assert.deepEqual(rules.map((rule) => rule.condition), [
    { urlFilter: '||cdn.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['main_frame'], excludedRequestDomains: ['a.example'] },
    { urlFilter: '||cdn.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['sub_frame'], excludedInitiatorDomains: ['a.example'] },
  ]);
});

test('to= is the document itself in both cases', () => {
  assert.deepEqual(rulesOf("*$doc,csp=script-src-attr 'none',to=a.example|b.example"), [{
    priority: DNR_PRIORITY.BLOCK,
    condition: { resourceTypes: ['main_frame'], requestDomains: ['a.example', 'b.example'] },
    action: append(CSP, "script-src-attr 'none'"),
  }]);
  const [both] = rulesOf("*$csp=script-src-attr 'none',to=a.example");
  assert.deepEqual(both.condition, { resourceTypes: BOTH, requestDomains: ['a.example'] });
});

test('a party option is about frames: a page is never third-party to itself', () => {
  const third = rulesOf("||cdn.example^$3p,csp=script-src 'self'");
  assert.deepEqual(third.map((rule) => rule.condition), [
    { urlFilter: '||cdn.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['sub_frame'], domainType: 'thirdParty' },
  ]);
  const first = rulesOf("||cdn.example^$1p,csp=script-src 'self'");
  assert.deepEqual(first.map((rule) => rule.condition), [
    { urlFilter: '||cdn.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['main_frame'] },
    { urlFilter: '||cdn.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['sub_frame'], domainType: 'firstParty' },
  ]);
});

test('||host^$inline-script is one header rule and no block rule', () => {
  const list = parseFilterList('||au.ign.com^$inline-script');
  assert.equal(list.networkRules.length, 0);
  assert.equal(build.buildDNRRules(list.networkRules).dnrRules.length, 0);

  const [rule, ...rest] = rulesOf('||au.ign.com^$inline-script');
  assert.equal(rest.length, 0);
  assert.deepEqual(rule.condition, { urlFilter: '||au.ign.com^', isUrlFilterCaseSensitive: false, resourceTypes: BOTH });
  assert.equal(rule.action.type, 'modifyHeaders');
  const [{ header, operation, value }] = rule.action.responseHeaders;
  assert.equal(header, CSP);
  assert.equal(operation, 'append');
  // Scripts from anywhere, and `eval`: only the inline ones are refused.
  const sources = value.split(/\s+/);
  assert.equal(sources[0], 'script-src');
  assert.deepEqual(new Set(sources.slice(1)), new Set(['*', "'unsafe-eval'", 'blob:', 'data:']));
  assert.ok(!value.includes("'unsafe-inline'"));
});

test('$inline-script beside $script keeps the block it had and gains the header rule', () => {
  const line = '*$1p,inline-script,script,domain=x.example';
  const list = parseFilterList(line);
  const { dnrRules } = build.buildDNRRules(list.networkRules);
  assert.equal(dnrRules.length, 1);
  assert.equal(dnrRules[0].action.type, 'block');
  assert.deepEqual(dnrRules[0].condition.resourceTypes, ['script']);
  assert.deepEqual(dnrRules[0].condition.initiatorDomains, ['x.example']);
  assert.equal(dnrRules[0].condition.domainType, 'firstParty');

  // An inline script belongs to the document it is in, page or frame, so the
  // site is the document's own host and the party option says nothing.
  const rules = rulesOf(line);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].condition, { resourceTypes: BOTH, requestDomains: ['x.example'] });
});

test('$inline-script beside a redirect: the stand-in is the network filter\'s, the header rule is unchanged', () => {
  const line = '||x.example^$script,inline-script,redirect=noopjs';
  const list = parseFilterList(line);
  const { dnrRules } = build.buildDNRRules(list.networkRules);
  assert.equal(dnrRules.length, 1);
  assert.equal(dnrRules[0].action.type, 'redirect');
  const rules = rulesOf(line);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].condition, { urlFilter: '||x.example^', isUrlFilterCaseSensitive: false, resourceTypes: BOTH });
  assert.equal(rules[0].action.type, 'modifyHeaders');
});

test('$inline-font forbids fonts that are not fetched', () => {
  const [rule] = rulesOf('||x.example^$inline-font');
  assert.deepEqual(rule.action, append(CSP, 'font-src *'));
});

test('$important puts the rule in the band of an important block', () => {
  const [rule] = rulesOf("||x.example^$csp=script-src 'self',important");
  assert.equal(rule.priority, DNR_PRIORITY.IMPORTANT_BLOCK);
});

test('a pattern the compiler refuses for a block is refused here for the same reason', () => {
  const { parsedLists, all } = compile("||co.uk^$csp=script-src 'self'\n||com^$csp=script-src 'self'");
  assert.equal(all.length, 0);
  const reasons = reasonsOf(parsedLists[0]);
  assert.equal(reasons.length, 2);
  for (const reason of reasons) assert.match(reason, /^header-modifier-not-converted: urlFilter: /);
});

test('a filter with no pattern and no site is refused: it would be a policy for every document', () => {
  const lines = [
    "*$csp=script-src 'self'",
    "$csp=script-src 'self'",
    "*$doc,csp=script-src 'self'",
    '*$inline-script',
    // Keeping it off one site is not naming a site.
    "*$csp=script-src 'self',domain=~a.example",
    "*$csp=script-src 'self',to=~a.example",
  ];
  const { all, parsedLists } = compile(lines.join('\n'));
  assert.deepEqual(all, []);
  const reasons = reasonsOf(parsedLists[0]);
  assert.equal(reasons.length, lines.length);
  for (const reason of reasons) assert.match(reason, /^header-modifier-unscoped: /);
  // Either kind of scope is enough.
  assert.equal(compile("*$csp=script-src 'self',to=a.example").all.length, 1);
  assert.equal(compile("*$csp=script-src 'self',domain=a.example").all.length, 2);
});

test('entity scopes follow the rule the compiler has for every other filter', () => {
  const { parsedLists, rules: [rules] } = compile([
    "*$csp=script-src *,domain=isohunt.*|myisohunt.*",
    "$frame,csp=sandbox allow-scripts,to=~dood.*|~ok.ru,from=a.example",
    "*$doc,csp=worker-src 'none',domain=a.example|xhamster.*|b.example",
  ].join('\n'));
  const reasons = reasonsOf(parsedLists[0]);
  assert.equal(reasons.length, 3);
  assert.match(reasons[0], /^header-modifier-not-converted: wildcard-domain-only: /);
  assert.match(reasons[1], /^header-modifier-not-converted: wildcard-request-domain-exclusion: /);
  // The third keeps the sites it can name, and says how many it could not.
  assert.match(reasons[2], /^header-modifier-partial: 1 of the 3 sites it names are entities/);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].condition, { resourceTypes: ['main_frame'], requestDomains: ['a.example', 'b.example'] });
});

test('a line converted for less than it names says so, with the count', () => {
  // Entities among the sites: the rule is written for the sites spelled out.
  const entities = compile("*$doc,csp=worker-src 'none',domain=a.example|xh.*|b.example|xh2.*|xh3.*");
  assert.deepEqual(entities.all.map((rule) => rule.condition.requestDomains), [['a.example', 'b.example']]);
  assert.deepEqual(reasonsOf(entities.parsedLists[0]).map((reason) => reason.replace(/;.*/, '')), [
    'header-modifier-partial: 3 of the 5 sites it names are entities (name.*), which DNR cannot name',
  ]);
  assert.deepEqual([entities.resolved.filters.emitted, entities.resolved.filters.partial], [1, 1]);

  // `domain=` and `to=` together: both name the document itself where the
  // document is a page, and DNR has one list for that. Only frames are written.
  const both = compile("*$csp=script-src 'self',domain=a.example,to=b.example");
  assert.deepEqual(both.all.map((rule) => rule.condition), [
    { resourceTypes: ['sub_frame'], initiatorDomains: ['a.example'], requestDomains: ['b.example'] },
  ], 'no policy on a page the filter does not name');
  assert.match(reasonsOf(both.parsedLists[0])[0], /^header-modifier-partial: it is written for frames only: /);

  // An exception with an entity among its sites is applied for the others.
  const exception = compile("*$doc,csp=p,domain=a.example|b.example\n@@*$csp,domain=a.example|xh.*");
  assert.deepEqual(exception.all.map((rule) => rule.condition.requestDomains), [['b.example']]);
  assert.match(reasonsOf(exception.parsedLists[0])[0], /^header-exception-partial: 1 of the 2 sites it names are entities/);
  assert.equal(exception.resolved.exceptions.partial, 1);

  // A line that is converted whole has no such record.
  assert.deepEqual(reasonsOf(compile("*$doc,csp=p,domain=a.example").parsedLists[0]), []);
});

test('a third-party exception is about frames: a page is never third-party to itself', () => {
  const { all, parsedLists } = compile("||x.example^$csp=p\n@@||x.example^$csp,3p");
  // The page keeps its policy. The frame rule cannot be kept for first-party
  // frames only, so it goes, and the log says the exception was widened.
  assert.deepEqual(all.map((rule) => rule.condition), [
    { urlFilter: '||x.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['main_frame'] },
  ]);
  assert.match(reasonsOf(parsedLists[0])[0], /^header-exception-widened: /);
});

test('||host with nothing after it is not a host: it also matches the hosts that begin with the name', () => {
  // As a filter: `||ads.example` matches `ads.example.evil.test`, so an
  // exception for that host can meet it and has to be applied.
  const open = compile("||ads.example$csp=p\n@@||ads.example.evil.test^$csp");
  assert.deepEqual(open.all.map((rule) => rule.condition.excludedRequestDomains), [['ads.example.evil.test']]);
  const closed = compile("||ads.example^$csp=p\n@@||ads.example.evil.test^$csp");
  assert.deepEqual(closed.all.map((rule) => rule.condition.excludedRequestDomains), [undefined]);
  // As an exception: leaving out the host `ads.example` would not leave out
  // everything the line names, so it is not applied as if it did.
  const exception = compile("||ads.example^$csp=p\n@@||ads.example$csp");
  assert.equal(exception.all.length, 1);
  assert.match(reasonsOf(exception.parsedLists[0])[0], /^header-exception-pattern: /);
});

test('two lines that say the same thing are one rule', () => {
  const { parsedLists, all } = compile("||x.example^$csp=script-src 'self'\n||x.example^$csp=script-src 'self'");
  assert.equal(all.length, 1);
  assert.match(reasonsOf(parsedLists[0])[0], /^header-modifier-duplicate: /);
});

// ---------------------------------------------------------------------------
// $badfilter
// ---------------------------------------------------------------------------

test('$badfilter cancels the $csp= line it spells out, in whichever list that is', () => {
  const policy = "default-src 'self' *.cdn.example data: blob:";
  const { parsedLists, all } = compile(
    `||one.example^$csp=${policy}\n||two.example^$csp=${policy}`,
    `||one.example^$csp=${policy},badfilter`,
  );
  assert.equal(all.length, 1);
  assert.equal(all[0].condition.urlFilter, '||two.example^');
  assert.match(reasonsOf(parsedLists[0])[0], /^badfilter-suppressed-cross-list: /);

  // Another policy on the same host is another filter.
  const other = compile("||one.example^$csp=script-src *\n||one.example^$csp=script-src 'self',badfilter");
  assert.equal(other.all.length, 1);
  // And a directive is never itself a filter.
  assert.equal(compile("||one.example^$csp=script-src *,badfilter").all.length, 0);
});

test('$badfilter on an $inline-script line cancels the header filter and not some other filter', () => {
  const { all, parsedLists } = compile('||x.example^$inline-script\n||x.example^$inline-script,badfilter');
  assert.equal(all.length, 0);
  assert.match(reasonsOf(parsedLists[0])[0], /^badfilter-suppressed: /);

  // `||x.example^$script,badfilter` is not the filter `||x.example^$script,inline-script`.
  const list = parseFilterList('||x.example^$script,inline-script\n||x.example^$script,badfilter');
  assert.equal(list.networkRules.length, 1);
});

// ---------------------------------------------------------------------------
// Exceptions: they narrow the rule they are aimed at
// ---------------------------------------------------------------------------

const FRAME_POLICY = "child-src 'none'; frame-src 'self' *; worker-src 'none'";

test('an exception never compiles to an allow rule', () => {
  const lines = [
    '@@||google.com/recaptcha/$csp,subdocument',
    "@@*$document,csp=worker-src 'none',domain=new.lewd.ninja",
    "@@||recaptcha.net^$frame,csp=worker-src 'none',domain=lewd.ninja",
    '@@*$csp,domain=activistpost.com',
    '@@||hqq.to/e/*$csp,domain=gomo.to',
    '@@||x.example^$inline-script',
  ];
  const list = parseFilterList(lines.join('\n'));
  assert.equal(list.networkRules.length, 0);
  assert.equal(list.headerExceptions.length, lines.length);
  const { all, parsedLists } = compile(lines.join('\n'));
  assert.equal(all.length, 0);
  // With nothing to act on, each says so in its list's log.
  const reasons = reasonsOf(parsedLists[0]);
  assert.equal(reasons.length, lines.length);
  for (const reason of reasons) assert.match(reason, /^header-exception-unmatched: /);
});

test('@@||host/path$csp,subdocument takes the host out of the frame rule, and says it was widened', () => {
  const { rules: [rules], parsedLists, resolved } = compile(
    `$csp=${FRAME_POLICY},domain=a.example\n@@||google.com/recaptcha/$csp,subdocument`,
  );
  assert.deepEqual(rules.map((rule) => rule.condition), [
    { resourceTypes: ['main_frame'], requestDomains: ['a.example'] },
    { resourceTypes: ['sub_frame'], initiatorDomains: ['a.example'], excludedRequestDomains: ['google.com'] },
  ]);
  // DNR cannot leave out a path: the whole host is left out, and the log says so.
  const reasons = reasonsOf(parsedLists[0]);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /^header-exception-widened: /);
  assert.equal(resolved.exceptions.applied, 1);
  assert.equal(resolved.exceptions.widened, 1);
  assert.equal(resolved.exceptions.unmatched, 0);

  // A filter on some other host's documents is not one the exception can meet.
  const apart = compile("||rule34.example^$csp=sandbox allow-scripts\n@@||google.com/recaptcha/$csp,subdocument");
  assert.deepEqual(apart.all.map((rule) => rule.condition), [
    { urlFilter: '||rule34.example^', isUrlFilterCaseSensitive: false, resourceTypes: BOTH },
  ]);
  assert.match(reasonsOf(apart.parsedLists[0])[0], /^header-exception-unmatched: /);
});

test('@@*$csp,domain=site takes the site out: its pages, and the frames it embeds', () => {
  const { rules: [rules], parsedLists } = compile([
    "$csp=script-src 'self',domain=a.example|b.example",
    "||frames.example^$csp=sandbox allow-scripts",
    '@@*$csp,domain=b.example',
  ].join('\n'));
  assert.deepEqual(rules.map((rule) => rule.condition), [
    // Named as a site and excepted as a site: nothing is left of it there.
    { resourceTypes: ['main_frame'], requestDomains: ['a.example'] },
    { resourceTypes: ['sub_frame'], initiatorDomains: ['a.example'] },
    // A page on frames.example is not a page on b.example; a frame from it
    // inside b.example is what the exception is about.
    { urlFilter: '||frames.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['main_frame'] },
    { urlFilter: '||frames.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['sub_frame'], excludedInitiatorDomains: ['b.example'] },
  ]);
  // Exact: no path was lost, so nothing to report.
  assert.deepEqual(reasonsOf(parsedLists[0]), []);
});

test('an exception for a site under a named site leaves the rest of the site in', () => {
  const [page, frame] = rulesOf("$csp=script-src 'self',domain=a.example\n@@*$csp,domain=sub.a.example");
  assert.deepEqual(page.condition, { resourceTypes: ['main_frame'], requestDomains: ['a.example'], excludedRequestDomains: ['sub.a.example'] });
  assert.deepEqual(frame.condition, { resourceTypes: ['sub_frame'], initiatorDomains: ['a.example'], excludedInitiatorDomains: ['sub.a.example'] });
});

test('an exception for a site above a named site removes the named site', () => {
  // Chrome lets the longer of two matching entries decide, so an exclusion of
  // `a.example` would not keep a rule that names `sub.a.example` off it.
  const { all, parsedLists } = compile("$doc,csp=script-src 'self',domain=sub.a.example|b.example\n@@*$csp,domain=a.example");
  assert.deepEqual(all.map((rule) => rule.condition), [{ resourceTypes: ['main_frame'], requestDomains: ['b.example'] }]);

  const gone = compile("$doc,csp=script-src 'self',domain=sub.a.example\n@@*$csp,domain=a.example");
  assert.equal(gone.all.length, 0);
  assert.match(reasonsOf(gone.parsedLists[0])[0], /^header-modifier-excepted: /);
  assert.deepEqual(reasonsOf(parsedLists[0]), []);
});

test('@@||host^$frame,csp=value,domain=site: frames from that host, on that site, with that policy', () => {
  const lines = (exception) => [
    "*$csp=worker-src 'none',domain=lewd.example",
    "*$csp=script-src 'self',domain=lewd.example",
    exception,
  ].join('\n');
  const { rules: [rules], parsedLists } = compile(lines("@@||recaptcha.example^$frame,csp=worker-src 'none',domain=lewd.example"));
  assert.deepEqual(rules.map((rule) => [rule.action.responseHeaders[0].value, rule.condition]), [
    ["worker-src 'none'", { resourceTypes: ['main_frame'], requestDomains: ['lewd.example'] }],
    ["worker-src 'none'", { resourceTypes: ['sub_frame'], initiatorDomains: ['lewd.example'], excludedRequestDomains: ['recaptcha.example'] }],
    // Another policy is another filter: the exception names its own.
    ["script-src 'self'", { resourceTypes: ['main_frame'], requestDomains: ['lewd.example'] }],
    ["script-src 'self'", { resourceTypes: ['sub_frame'], initiatorDomains: ['lewd.example'] }],
  ]);
  // Every site the rule names is one the exception names: nothing was widened.
  assert.deepEqual(reasonsOf(parsedLists[0]), []);

  // The same exception against a filter for more sites than it names: the
  // host is left out for all of them, and that is reported.
  const wider = compile("*$frame,csp=worker-src 'none',domain=lewd.example|other.example\n@@||recaptcha.example^$frame,csp=worker-src 'none',domain=lewd.example");
  assert.deepEqual(wider.all.map((rule) => rule.condition), [
    { resourceTypes: ['sub_frame'], initiatorDomains: ['lewd.example', 'other.example'], excludedRequestDomains: ['recaptcha.example'] },
  ]);
  assert.match(reasonsOf(wider.parsedLists[0])[0], /^header-exception-widened: /);
});

test('@@||host/path$csp,domain=site against a filter on that host: the site is left out, not the host', () => {
  // Leaving out the host would leave nothing of the rule for frames.
  const { rules: [rules] } = compile("||hqq.example^$csp=sandbox allow-scripts\n@@||hqq.example/e/*$csp,domain=gomo.example");
  assert.deepEqual(rules.map((rule) => rule.condition), [
    { urlFilter: '||hqq.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['main_frame'] },
    { urlFilter: '||hqq.example^', isUrlFilterCaseSensitive: false, resourceTypes: ['sub_frame'], excludedInitiatorDomains: ['gomo.example'] },
  ]);
});

test('@@*$document,csp=value,domain=site is about pages only', () => {
  const rules = rulesOf("*$csp=worker-src 'none',domain=lewd.example\n@@*$document,csp=worker-src 'none',domain=new.lewd.example");
  assert.deepEqual(rules.map((rule) => rule.condition), [
    { resourceTypes: ['main_frame'], requestDomains: ['lewd.example'], excludedRequestDomains: ['new.lewd.example'] },
    { resourceTypes: ['sub_frame'], initiatorDomains: ['lewd.example'] },
  ]);
});

test('an exception with a policy leaves a filter with another policy alone', () => {
  const { all, parsedLists } = compile("||x.example^$csp=script-src 'self'\n@@||x.example^$csp=worker-src 'none'");
  assert.equal(all.length, 1);
  assert.deepEqual(all[0].condition.resourceTypes, BOTH);
  assert.match(reasonsOf(parsedLists[0])[0], /^header-exception-unmatched: /);

  // With the same policy, or with none, the host's rule is gone.
  for (const exception of ["@@||x.example^$csp=script-src 'self'", '@@||x.example^$csp']) {
    const gone = compile(`||x.example^$csp=script-src 'self'\n${exception}`);
    assert.equal(gone.all.length, 0, exception);
    assert.match(reasonsOf(gone.parsedLists[0])[0], /^header-modifier-excepted: /, exception);
  }
});

test('exceptions are matched kind to kind', () => {
  // `@@…$csp` is about `$csp=` filters, `@@…$inline-script` about that type.
  const { all } = compile([
    '||x.example^$inline-script',
    '||x.example^$inline-font',
    "||x.example^$csp=script-src 'self'",
    '@@||x.example^$inline-script',
  ].join('\n'));
  assert.deepEqual(all.map((rule) => rule.action.responseHeaders[0].value), ['font-src *', "script-src 'self'"]);

  const policies = compile("||x.example^$inline-script\n||x.example^$csp=script-src 'self'\n@@||x.example^$csp");
  assert.deepEqual(policies.all.map((rule) => rule.action.responseHeaders[0].value.split(' ')[0]), ['script-src'],
    'a $csp exception leaves the $inline-script filter alone');
  assert.ok(policies.all[0].action.responseHeaders[0].value.includes('blob:'));
});

test('an exception applies to a filter in another list', () => {
  const { rules } = compile(
    `$csp=${FRAME_POLICY},domain=a.example`,
    '@@*$csp,domain=a.example',
  );
  assert.deepEqual(rules, [[], []]);
});

test('an $important filter is not excepted', () => {
  const { all } = compile("||x.example^$csp=script-src 'self',important\n@@||x.example^$csp");
  assert.equal(all.length, 1);
});

test('an exception the compiler cannot write as a host or a site is not applied, and says why', () => {
  const { all, parsedLists } = compile([
    "$csp=script-src 'self',domain=a.example",
    '@@/recaptcha/$csp',
    '@@||google.*/recaptcha/$csp',
    '@@*$csp,domain=~a.example',
    '@@*$csp,domain=entity.*',
  ].join('\n'));
  assert.equal(all.length, 2);
  const reasons = reasonsOf(parsedLists[0]);
  assert.equal(reasons.length, 4);
  assert.match(reasons[0], /^header-exception-pattern: /);
  assert.match(reasons[1], /^header-exception-pattern: /);
  assert.match(reasons[2], /^header-exception-scope: /);
  assert.match(reasons[3], /^header-exception-scope: /);
});

test('$badfilter cancels an exception', () => {
  const { all } = compile("||x.example^$csp=script-src 'self'\n@@||x.example^$csp\n@@||x.example^$csp,badfilter");
  assert.equal(all.length, 1);
});

// ---------------------------------------------------------------------------
// What Chrome does with them (tests/helpers/dnr-reference.mjs)
// ---------------------------------------------------------------------------

test('a header rule decides nothing: a block still blocks, and the header goes to what is let through', () => {
  const header = compile("||x.example^$csp=script-src 'self'").all;
  const block = { id: 1, priority: 1, condition: { urlFilter: '||x.example/ads/' }, action: { type: 'block' } };
  const allow = { id: 1_000_000, priority: 3, condition: { urlFilter: '||x.example/ok/', resourceTypes: ['sub_frame'] }, action: { type: 'allow' } };
  const rules = [...header, block, allow];

  const page = { url: 'https://x.example/', type: 'main_frame' };
  assert.equal(reference.decidingRule(rules, page), null);
  assert.equal(reference.outcome(rules, page), 'pass');
  assert.deepEqual(reference.headerActions(rules, page), [{ header: CSP, operation: 'append', value: "script-src 'self'" }]);

  // A frame that is blocked receives nothing.
  const blocked = { url: 'https://x.example/ads/frame.html', type: 'sub_frame', initiator: 'https://site.example/' };
  assert.equal(reference.outcome(rules, blocked), 'block');
  assert.deepEqual(reference.headerActions(rules, blocked), []);

  // An allow rule at a higher priority switches the header rule off for what
  // it matches. That is how `@@…$document` and the allowlist keep a site clear.
  const allowed = { url: 'https://x.example/ok/frame.html', type: 'sub_frame', initiator: 'https://site.example/' };
  assert.deepEqual(reference.headerActions(rules, allowed), []);
  // A script is no document.
  assert.deepEqual(reference.headerActions(rules, { url: 'https://x.example/a.js', type: 'script', initiator: 'https://x.example/' }), []);
});

// ---------------------------------------------------------------------------
// The vendored lists
// ---------------------------------------------------------------------------

function vendored() {
  const parsedLists = build.FILTER_LISTS.map((list) => parseFilterList(fs.readFileSync(build.vendoredListPath(list.id), 'utf8')));
  const resolved = build.resolveHeaderFilters(parsedLists);
  const byList = new Map(build.FILTER_LISTS.map((list, index) => [list.id, { parsed: parsedLists[index], rules: resolved.rules.get(parsedLists[index]) ?? [] }]));
  return { parsedLists, resolved, byList, all: [...resolved.rules.values()].flat() };
}

test('vendored lists: the header filters convert, and the ones that cannot say why', () => {
  const { parsedLists, resolved, byList, all } = vendored();
  const filters = parsedLists.reduce((sum, parsed) => sum + parsed.headerFilters.filter(({ parsed: p }) => !p.options.badfilter).length, 0);
  const exceptions = parsedLists.reduce((sum, parsed) => sum + parsed.headerExceptions.length, 0);

  // 78 `$csp=` lines, one of them a `$badfilter`, and two `$inline-script`.
  // A floor, not a count: the lists move.
  assert.ok(filters >= 60, `header filters in the lists: ${filters}`);
  assert.ok(exceptions >= 4, `header exceptions in the lists: ${exceptions}`);
  assert.ok(resolved.filters.emitted >= filters - 6, `${resolved.filters.emitted} of ${filters} filters became rules`);
  assert.ok(all.length >= resolved.filters.emitted);

  // Every rule is what the compiled-rulesets test will accept from disk.
  const ids = new Set();
  for (const rule of all) {
    assert.ok(rule.id >= build.HEADER_RULE_ID_START);
    assert.ok(!ids.has(rule.id), `id ${rule.id} is used twice`);
    ids.add(rule.id);
    assert.equal(rule.priority, DNR_PRIORITY.BLOCK);
    assert.equal(rule.action.type, 'modifyHeaders');
    assert.deepEqual(Object.keys(rule.action), ['type', 'responseHeaders']);
    assert.equal(rule.action.responseHeaders.length, 1);
    assert.equal(rule.action.responseHeaders[0].operation, 'append');
    assert.equal(rule.action.responseHeaders[0].header, CSP);
    assert.ok(rule.condition.resourceTypes.every((type) => type === 'main_frame' || type === 'sub_frame'));
    if (rule.condition.resourceTypes.includes('main_frame')) assert.equal(rule.condition.initiatorDomains, undefined);
  }

  // The pair that cancels out across two lists.
  assert.equal(all.some((rule) => rule.condition.urlFilter === '||thegay.com^'), false);
  assert.ok(reasonsOf(byList.get('easylist').parsed).some((reason) => reason.startsWith('badfilter-suppressed-cross-list')));

  // No line is lost without a word: every filter is a rule or a record.
  const lost = [];
  for (const parsed of parsedLists) {
    const logged = new Set(parsed.skippedRecords.map((record) => record.line));
    const emittedLines = new Set((resolved.rules.get(parsed) ?? []).map((rule) => resolved.lineOf.get(rule)));
    for (const { parsed: filter, line } of parsed.headerFilters) {
      if (filter.options.badfilter) continue;
      if (!logged.has(line) && !emittedLines.has(line)) lost.push(line);
    }
  }
  assert.deepEqual(lost, []);
});

test('vendored lists: nothing blocks au.ign.com outright, and its documents get the policy', () => {
  const { byList } = vendored();
  const list = byList.get('ubo-filters');
  assert.equal(list.parsed.networkRules.some((rule) => /au\.ign\.com/.test(rule.pattern)), false,
    '`||au.ign.com^$inline-script` must not leave a network filter behind');

  const header = list.rules.filter((rule) => rule.condition.urlFilter === '||au.ign.com^');
  assert.equal(header.length, 1);
  for (const type of BOTH) {
    const sent = reference.headerActions(list.rules, { url: 'https://au.ign.com/articles/x', type, initiator: 'https://au.ign.com/' });
    assert.equal(sent.length, 1, type);
    assert.match(sent[0].value, /^script-src /);
  }
});

test('vendored lists: the recaptcha exception reaches the frame rules and nothing else', () => {
  const { byList, resolved } = vendored();
  // `@@||google.com/recaptcha/$csp,subdocument` (easylist): the filters that
  // reach a frame on some other host are the ones scoped by `domain=`.
  const narrowed = [...resolved.rules.values()].flat().filter((rule) => rule.condition.excludedRequestDomains?.includes('google.com'));
  assert.ok(narrowed.length >= 1, 'no rule was narrowed by the recaptcha exception');
  for (const rule of narrowed) {
    assert.deepEqual(rule.condition.resourceTypes, ['sub_frame']);
    // A rule anchored on some other whole host cannot meet it. One whose
    // pattern leaves the host open (`||name.*`) can, as far as anyone can
    // tell from its text, and is narrowed too.
    assert.doesNotMatch(rule.condition.urlFilter ?? '', /^\|\|[a-z0-9.-]*[a-z0-9][\^/:]/);
    if (rule.condition.urlFilter === undefined) assert.ok(rule.condition.initiatorDomains?.length > 0);
  }
  const thumbs = byList.get('easylist').rules.filter((rule) => JSON.stringify(rule.condition).includes('thumbs.pro'));
  assert.deepEqual(thumbs.map((rule) => rule.condition), [
    { resourceTypes: ['main_frame'], requestDomains: ['thumbs.pro'] },
    { resourceTypes: ['sub_frame'], initiatorDomains: ['thumbs.pro'], excludedRequestDomains: ['google.com'] },
  ]);
  assert.ok(resolved.exceptions.applied >= 1);
  assert.ok(resolved.exceptions.unmatched + resolved.exceptions.applied + resolved.exceptions.unusable >= 5);
});
