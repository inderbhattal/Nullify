/**
 * suffix-answers.js: the public-suffix table's answers for code that does not
 * carry the table.
 *
 * Every test here hands the asking side an `isPublicSuffix` of the real table
 * through the answering side, so what is compared is always "what the page
 * ends up with" against "what the table says". The worker's end of the same
 * exchange is tests/sw-harness/sw-suffix-answers.test.mjs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_HOSTNAME_LENGTH, SUFFIX_QUESTION, SUFFIX_QUESTION_MAX_HOSTS,
  answerSuffixQuestion, askSuffixes, createSuffixAnswers, withSuffixAnswers,
} from './suffix-answers.js';
import { isPublicSuffix } from './psl.js';
import { hostnameOf, withoutWww } from './hostname-core.js';

const HOSTS = ['co.uk', 'example.co.uk', 'com', 'example.com', 'github.io', 'user.github.io', 'ck', 'www.ck', 'foo.ck',
  'deep.foo.ck', 'kobe.jp', 'city.kobe.jp', 'x.kobe.jp', 'localhost', 'intranet', '', 'CO.UK', 'co.uk.', ' co.uk ',
  '192.168.1.1', '[::1]', 'xn--bcher-kva.example', 'blogspot.com', 'a.blogspot.com'];

/** A `send` that answers the way the worker does, and keeps what it was sent. */
function workerLike(sent = []) {
  const send = async (message) => {
    sent.push(message);
    assert.equal(message.type, SUFFIX_QUESTION);
    // What crosses a message port is JSON.
    return JSON.parse(JSON.stringify(answerSuffixQuestion(JSON.parse(JSON.stringify(message.payload)), isPublicSuffix)));
  };
  return { send, sent };
}

// ---------------------------------------------------------------------------
// The answering side
// ---------------------------------------------------------------------------

test('answerSuffixQuestion: one boolean a host, in order, and each is the table\'s own', () => {
  const reply = answerSuffixQuestion({ hosts: HOSTS }, isPublicSuffix);
  assert.deepEqual(reply, { answers: HOSTS.map((host) => isPublicSuffix(host)) });
  assert.ok(reply.answers.includes(true) && reply.answers.includes(false), 'the hosts above have both answers');
  assert.deepEqual(answerSuffixQuestion({ hosts: [] }, isPublicSuffix), { answers: [] });
});

test('answerSuffixQuestion: a host is asked about as it was spelled, repeats and all', () => {
  const asked = [];
  const reply = answerSuffixQuestion({ hosts: ['a.example', 'a.example', 'B.Example'] }, (host) => { asked.push(host); return host === 'a.example'; });
  assert.deepEqual(asked, ['a.example', 'a.example', 'B.Example']);
  assert.deepEqual(reply, { answers: [true, true, false] });
});

test('answerSuffixQuestion: anything but a list of strings within the limit is refused, and the table is not asked', () => {
  const never = () => { throw new Error('the table was asked'); };
  const tooMany = Array.from({ length: SUFFIX_QUESTION_MAX_HOSTS + 1 }, (_, i) => `h${i}.example`);
  for (const payload of [undefined, null, 'co.uk', {}, { hosts: 'co.uk' }, { hosts: null }, { hosts: { length: 1, 0: 'co.uk' } },
    { hosts: ['co.uk', 7] }, { hosts: [null] }, { hosts: [['co.uk']] }, { hosts: [{ toString: () => 'co.uk' }] }, { hosts: tooMany }]) {
    const reply = answerSuffixQuestion(payload, never);
    assert.equal(typeof reply.error, 'string', JSON.stringify(payload)?.slice(0, 60));
    assert.equal(reply.answers, undefined);
  }
  const full = Array.from({ length: SUFFIX_QUESTION_MAX_HOSTS }, (_, i) => `h${i}.example`);
  assert.equal(answerSuffixQuestion({ hosts: full }, isPublicSuffix).answers.length, SUFFIX_QUESTION_MAX_HOSTS,
    'the limit itself is allowed');
});

// ---------------------------------------------------------------------------
// The asking side
// ---------------------------------------------------------------------------

test('askSuffixes: a map of the table\'s answers, from one message', async () => {
  const { send, sent } = workerLike();
  const answers = await askSuffixes(HOSTS, send);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { type: SUFFIX_QUESTION, payload: { hosts: [...new Set(HOSTS)] } });
  assert.equal(answers.size, new Set(HOSTS).size);
  for (const host of HOSTS) assert.equal(answers.get(host), isPublicSuffix(host), JSON.stringify(host));
});

test('askSuffixes: a host is sent once however often it is asked about, and nothing is sent for no hosts', async () => {
  const { send, sent } = workerLike();
  const answers = await askSuffixes(['co.uk', 'example.com', 'co.uk', 'co.uk'], send);
  assert.deepEqual(sent.map((m) => m.payload.hosts), [['co.uk', 'example.com']]);
  assert.deepEqual([...answers], [['co.uk', true], ['example.com', false]]);

  assert.equal((await askSuffixes([], send)).size, 0);
  assert.equal(sent.length, 1, 'no message for an empty question');
});

test('askSuffixes: more hosts than a message may carry go in several, and every answer comes back', async () => {
  const { send, sent } = workerLike();
  const hosts = Array.from({ length: 2 * SUFFIX_QUESTION_MAX_HOSTS + 5 }, (_, i) => (i % 3 === 0 ? `n${i}.co.uk` : `s${i}.example`));
  hosts.push('co.uk', 'github.io');
  const answers = await askSuffixes(hosts, send);
  assert.deepEqual(sent.map((m) => m.payload.hosts.length), [SUFFIX_QUESTION_MAX_HOSTS, SUFFIX_QUESTION_MAX_HOSTS, 7]);
  assert.equal(answers.size, hosts.length);
  for (const host of hosts) assert.equal(answers.get(host), isPublicSuffix(host), host);
});

test('askSuffixes: a worker that does not answer, or answers with anything but one boolean a host, is a failure', async () => {
  const replies = [
    undefined, null, 'yes', [], {}, { error: 'ARE_PUBLIC_SUFFIXES: hosts must be a list of strings' }, { ok: false },
    { answers: 'true' }, { answers: [] }, { answers: [true] }, { answers: [true, false, true] }, { answers: [true, 'false'] },
    { answers: [1, 0] }, { answers: [true, null] },
  ];
  for (const reply of replies) {
    await assert.rejects(askSuffixes(['co.uk', 'example.com'], async () => reply), /public-suffix|ARE_PUBLIC_SUFFIXES/i,
      `a reply of ${JSON.stringify(reply)} must not be read as answers`);
  }
  await assert.rejects(askSuffixes(['co.uk'], async () => { throw new Error('Extension context invalidated.'); }),
    /context invalidated/);
  await assert.rejects(askSuffixes(['co.uk'], () => { throw new Error('thrown at the call'); }), /thrown at the call/);
});

// ---------------------------------------------------------------------------
// withSuffixAnswers: a function of the table, run without one
// ---------------------------------------------------------------------------

/** `fn` run with the table itself: what a bundle that carried it would get. */
const withTheTable = (fn) => fn(isPublicSuffix);

test('withSuffixAnswers: what the function returns with the worker\'s answers is what it returns with the table', async () => {
  const inputs = ['www.example.com', 'www.co.uk', 'WWW.BBC.co.uk', 'www.ck', 'www.foo.ck', 'example.com', 'www.com', '',
    'https://www.github.io/x', 'www.user.github.io', 'www.www.example.com', null, 'www.city.kobe.jp', 'www.x.kobe.jp'];
  for (const input of inputs) {
    const { send, sent } = workerLike();
    const normalize = (isSuffix) => withoutWww(hostnameOf(input), isSuffix);
    assert.equal(await withSuffixAnswers(normalize, (hosts) => askSuffixes(hosts, send)), withTheTable(normalize), JSON.stringify(input));
    assert.ok(sent.length <= 1);
  }
  // Many questions in one go: one message.
  const { send, sent } = workerLike();
  const all = (isSuffix) => inputs.map((input) => withoutWww(hostnameOf(input), isSuffix));
  assert.deepEqual(await withSuffixAnswers(all, (hosts) => askSuffixes(hosts, send)), withTheTable(all));
  assert.equal(sent.length, 1);
});

test('withSuffixAnswers: a function that asks nothing costs no message and runs once', async () => {
  let runs = 0;
  const result = await withSuffixAnswers(() => { runs += 1; return 'example.com'; },
    () => { throw new Error('asked the worker'); });
  assert.equal(result, 'example.com');
  assert.equal(runs, 1);
});

test('withSuffixAnswers: no answer, no result', async () => {
  const fn = (isSuffix) => withoutWww('www.example.com', isSuffix);
  await assert.rejects(withSuffixAnswers(fn, async () => { throw new Error('no response from service worker'); }),
    /no response from service worker/);
  // An answer for another host is not an answer: nothing is guessed.
  await assert.rejects(withSuffixAnswers(fn, async () => new Map([['example.org', false]])), /example\.com/);
  await assert.rejects(withSuffixAnswers(fn, async () => new Map([['example.com', 'false']])), /example\.com/);
});

test('withSuffixAnswers: a question first asked on the second run is an error, not a guess', async () => {
  let run = 0;
  const fickle = (isSuffix) => { run += 1; return isSuffix(run === 1 ? 'a.example' : 'b.example'); };
  await assert.rejects(withSuffixAnswers(fickle, async (hosts) => new Map(hosts.map((host) => [host, false]))), /b\.example/);
});

// ---------------------------------------------------------------------------
// createSuffixAnswers: answers kept for code that cannot wait for each one
// ---------------------------------------------------------------------------

test('createSuffixAnswers: nothing is known until the worker has said it', async () => {
  const { send, sent } = workerLike();
  const answers = createSuffixAnswers((hosts) => askSuffixes(hosts, send));
  assert.equal(answers.get('co.uk'), undefined);
  assert.equal(answers.has(['co.uk']), false);
  assert.equal(answers.has([]), true, 'nothing to know');

  assert.equal(await answers.learn(['co.uk', 'example.com']), true);
  assert.equal(answers.get('co.uk'), true);
  assert.equal(answers.get('example.com'), false);
  assert.equal(answers.get('example.org'), undefined, 'a host that was not asked about stays unknown');
  assert.equal(answers.has(['co.uk', 'example.com']), true);
  assert.equal(answers.has(['co.uk', 'example.org']), false);
  assert.equal(sent.length, 1);
});

test('createSuffixAnswers: what is known, or already being asked, is not asked again', async () => {
  const { send, sent } = workerLike();
  const answers = createSuffixAnswers((hosts) => askSuffixes(hosts, send));
  const first = answers.learn(['co.uk', 'example.com']);
  const second = answers.learn(['example.com', 'github.io']);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(sent.map((m) => m.payload.hosts), [['co.uk', 'example.com'], ['github.io']]);
  assert.equal(await answers.learn(['co.uk', 'github.io', 'example.com']), true);
  assert.equal(sent.length, 2, 'all three were known');
  for (const host of ['co.uk', 'example.com', 'github.io']) assert.equal(answers.get(host), isPublicSuffix(host));
});

test('createSuffixAnswers: a worker that does not answer leaves the hosts unknown, and learn does not reject', async () => {
  let fail = true;
  const { send } = workerLike();
  const answers = createSuffixAnswers((hosts) => (fail ? Promise.reject(new Error('Extension context invalidated.')) : askSuffixes(hosts, send)));
  assert.equal(await answers.learn(['co.uk']), false);
  assert.equal(answers.get('co.uk'), undefined);
  // A refusal thrown at the call is the same.
  const thrower = createSuffixAnswers(() => { throw new Error('thrown at the call'); });
  assert.equal(await thrower.learn(['co.uk']), false);
  // And it can be asked again later.
  fail = false;
  assert.equal(await answers.learn(['co.uk']), true);
  assert.equal(answers.get('co.uk'), true);
});

test('createSuffixAnswers: answerFrom puts a table in its place, for code that has one (tests)', async () => {
  const answers = createSuffixAnswers(() => { throw new Error('asked the worker'); });
  answers.answerFrom(isPublicSuffix);
  for (const host of HOSTS) assert.equal(answers.get(host), isPublicSuffix(host), JSON.stringify(host));
  assert.equal(answers.has(HOSTS), true);
  assert.equal(await answers.learn(HOSTS), true);
  answers.answerFrom(null);
  assert.equal(answers.get('co.uk'), undefined, 'and taking it away again leaves what the worker said: nothing');
});

// ---------------------------------------------------------------------------
// The two limits
// ---------------------------------------------------------------------------

test('the limits are 1,000 hosts a message and 253 characters a host', () => {
  // Spelled out: every other test uses the constants on both sides, and would
  // pass with any number in them.
  assert.equal(SUFFIX_QUESTION_MAX_HOSTS, 1000);
  assert.equal(MAX_HOSTNAME_LENGTH, 253);
  const hosts = (n) => Array.from({ length: n }, (_, i) => `h${i}.example`);
  assert.equal(answerSuffixQuestion({ hosts: hosts(1000) }, isPublicSuffix).answers.length, 1000);
  assert.match(answerSuffixQuestion({ hosts: hosts(1001) }, isPublicSuffix).error, /at most 1000/);
});

test('askSuffixes passes the worker\'s own refusal on, word for word', async () => {
  await assert.rejects(askSuffixes(['co.uk'], async () => ({ error: 'ARE_PUBLIC_SUFFIXES: extension-page sender required' })),
    { message: 'ARE_PUBLIC_SUFFIXES: extension-page sender required' });
  await assert.rejects(askSuffixes(['co.uk'], async () => undefined), { message: 'ARE_PUBLIC_SUFFIXES: no response from service worker' });
  await assert.rejects(askSuffixes(['co.uk'], async () => ({ answers: [] })),
    { message: 'ARE_PUBLIC_SUFFIXES: no public-suffix answer from service worker' });
});

test('askSuffixes: a later message that fails fails the whole question', async () => {
  // Half the answers would be a map in which a missing host reads as unknown
  // to one caller and as an error to the next.
  const hosts = Array.from({ length: 2 * SUFFIX_QUESTION_MAX_HOSTS + 10 }, (_, i) => `s${i}.example`);
  for (const failing of [1, 2]) {
    let calls = 0;
    const { send } = workerLike();
    const flaky = (message) => (calls++ === failing ? Promise.resolve({ error: 'the worker was stopped' }) : send(message));
    await assert.rejects(askSuffixes(hosts, flaky), { message: 'the worker was stopped' }, `message ${failing + 1} of 3`);
    assert.equal(calls, failing + 1, 'and nothing more is sent after it');
  }
});

const OVER_LONG = [
  `${'a'.repeat(250)}.com`,                       // 254 characters
  `a${'.'.repeat(20_000)}a`,
  `${'a.'.repeat(200)}example`,
  `co.uk${'.'.repeat(300)}`,                      // the table trims it to `co.uk` and says yes
  `${'a'.repeat(300)}.ck`,                        // one label under the wildcard `*.ck`: the table says yes
  ' '.repeat(300),                                // nothing at all once trimmed: the table says yes
];

test('a name longer than a hostname can be is not sent: the asking side answers "no" itself', async () => {
  const { send, sent } = workerLike();
  const atTheLimit = `${'a'.repeat(249)}.com`;
  assert.equal(atTheLimit.length, 253);
  const answers = await askSuffixes([...OVER_LONG, 'co.uk', 'example.com', atTheLimit], send);
  assert.deepEqual(sent.map((m) => m.payload.hosts), [['co.uk', 'example.com', atTheLimit]]);
  for (const host of OVER_LONG) assert.equal(answers.get(host), false, `${host.slice(0, 20)}… (${host.length})`);
  assert.equal(answers.get('co.uk'), true);
  assert.equal(answers.get(atTheLimit), false);
  assert.equal(answers.size, OVER_LONG.length + 3);

  // Nothing but over-long names: no message at all.
  assert.equal((await askSuffixes(OVER_LONG, () => { throw new Error('sent'); })).size, OVER_LONG.length);
});

test('the worker answers "no" for an over-long name without looking it up, and still answers the rest', () => {
  const looked = [];
  const table = (host) => { looked.push(host); return isPublicSuffix(host); };
  const reply = answerSuffixQuestion({ hosts: [OVER_LONG[0], 'co.uk', ...OVER_LONG.slice(1), 'example.com'] }, table);
  assert.deepEqual(reply, { answers: [false, true, ...OVER_LONG.slice(1).map(() => false), false] });
  assert.deepEqual(looked, ['co.uk', 'example.com'], 'one over-long line does not fail the message, and costs nothing');
});

test('where the limit and the table disagree: three shapes, none of them a name a site can have', () => {
  // Said out loud so that nobody finds it later. The table trims blanks and
  // end dots before it looks, and reads any one label under a wildcard rule
  // as a suffix; so it says "yes" to these, and the limit says "no".
  const disagree = OVER_LONG.filter((host) => isPublicSuffix(host));
  assert.deepEqual(disagree, [OVER_LONG[3], OVER_LONG[4], OVER_LONG[5]]);
  // Up to the limit there is no disagreement to have: the table is asked.
  const asked = [];
  answerSuffixQuestion({ hosts: [`${'a'.repeat(250)}.ck`, `co.uk${'.'.repeat(248)}`] }, (host) => { asked.push(host); return true; });
  assert.equal(asked.length, 2);
});

test('withSuffixAnswers and the kept answers treat an over-long name the same way', async () => {
  const long = `${'a.'.repeat(200)}example`;
  const never = () => { throw new Error('sent'); };
  assert.equal(await withSuffixAnswers((isSuffix) => withoutWww(`www.${long}`, isSuffix), (hosts) => askSuffixes(hosts, never)), long);
  const kept = createSuffixAnswers((hosts) => askSuffixes(hosts, never));
  assert.equal(await kept.learn([long]), true);
  assert.equal(kept.get(long), false);
});
