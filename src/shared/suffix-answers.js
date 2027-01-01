/**
 * suffix-answers.js — the public-suffix table's answers, for code that does
 * not carry the table.
 *
 * The table (psl.js) is 84 KB of source. The worker needs all of it. The
 * content script, the popup and the options page need a yes or a no about a
 * host now and then: is what follows `www.` a suffix, is this site one, is the
 * host this image came from one. Importing the table for that puts it in every
 * frame of every site, and makes it nine tenths of the popup.
 *
 * So they can ask the worker: one message, a list of hosts, a boolean for each
 * (`isPublicSuffix(host)`, by the worker's table). Both ends are here:
 *
 *   answerSuffixQuestion   the worker's side.
 *   askSuffixes            send the question, get a Map of the answers.
 *   withSuffixAnswers      run a function of the table where there is none.
 *   createSuffixAnswers    keep answers, for code that cannot wait for each.
 *
 * The answers say nothing about the user (the list is public), so the message
 * is open to content scripts. Nothing is guessed here: a worker that does not
 * answer is a rejection or an unknown, never a default. What to do without an
 * answer is the caller's decision, and it is a different one in each of them.
 */

/** The message's `type`. The worker's handler and sender policy spell it out. */
export const SUFFIX_QUESTION = 'ARE_PUBLIC_SUFFIXES';

/**
 * Hosts in one message. A page asks about a handful; an allowlist import may
 * ask about every `www.` line of a 1 MB file, and sends several messages.
 */
export const SUFFIX_QUESTION_MAX_HOSTS = 1000;

/**
 * The longest a hostname can be. A longer name is not asked about and is not
 * a public suffix: the asking side answers "no" itself and does not send it,
 * and the worker answers "no" for it without looking (for that host alone: one
 * over-long line must not fail a whole import).
 *
 * The table would say "yes" to an over-long string in two cases: one that is
 * a listed suffix, or nothing at all, once the blanks and dots at its ends
 * are taken off (`co.uk` followed by 300 dots), and one over-long label under
 * a wildcard rule (`<300 characters>.ck`). Neither is a name a site can have,
 * and no caller can be misled by the "no". The allowlist refuses any name
 * over 253 characters whatever its `www.` label, so nothing is stored. The
 * picker refuses such a name as a scope and as a host to block before it
 * looks at an answer, and the worker's gate, which reads the table itself,
 * refuses it again.
 */
export const MAX_HOSTNAME_LENGTH = 253;

/**
 * The worker's reply to a suffix question.
 *
 * @param {unknown} payload `{ hosts: string[] }`, from any sender
 * @param {(host: string) => boolean} isPublicSuffix the table
 * @returns {{answers: boolean[]}|{error: string}} one answer a host, in order
 */
export function answerSuffixQuestion(payload, isPublicSuffix) {
  const hosts = payload?.hosts;
  if (!Array.isArray(hosts) || hosts.length > SUFFIX_QUESTION_MAX_HOSTS ||
      hosts.some((host) => typeof host !== 'string')) {
    return { error: `${SUFFIX_QUESTION}: hosts must be a list of at most ${SUFFIX_QUESTION_MAX_HOSTS} strings` };
  }
  return { answers: hosts.map((host) => host.length <= MAX_HOSTNAME_LENGTH && isPublicSuffix(host)) };
}

const sendToWorker = (message) => chrome.runtime.sendMessage(message);

/**
 * Ask the worker which of `hosts` are public suffixes.
 *
 * Rejects when the worker cannot be reached or its reply is anything but one
 * boolean for each host: a missing answer must not be read as a no.
 *
 * @param {Iterable<string>} hosts
 * @param {(message: object) => Promise<unknown>} [send]
 * @returns {Promise<Map<string, boolean>>} every distinct host, with its answer
 */
export async function askSuffixes(hosts, send = sendToWorker) {
  const answers = new Map();
  const distinct = [];
  for (const host of new Set(hosts)) {
    if (host.length > MAX_HOSTNAME_LENGTH) answers.set(host, false);
    else distinct.push(host);
  }
  for (let at = 0; at < distinct.length; at += SUFFIX_QUESTION_MAX_HOSTS) {
    const batch = distinct.slice(at, at + SUFFIX_QUESTION_MAX_HOSTS);
    const reply = await send({ type: SUFFIX_QUESTION, payload: { hosts: batch } });
    const given = reply?.answers;
    if (!Array.isArray(given) || given.length !== batch.length || given.some((answer) => typeof answer !== 'boolean')) {
      // Worded as the pages' own `call` wrappers word a worker that is gone.
      throw new Error(typeof reply?.error === 'string'
        ? reply.error
        : `${SUFFIX_QUESTION}: ${reply === undefined ? 'no response' : 'no public-suffix answer'} from service worker`);
    }
    batch.forEach((host, i) => answers.set(host, given[i]));
  }
  return answers;
}

/**
 * `fn(isPublicSuffix)`, for a caller that has no table.
 *
 * `fn` is run once to hear which hosts it asks about, those go to the worker
 * in one question, and `fn` is run again with the answers. So `fn` must do
 * nothing but compute, and must ask the same questions whatever it is told:
 * true of everything built on `withoutWww`, which asks about one host for
 * each name it is given. A function that asks nothing is run once, and no
 * message is sent.
 *
 * Because the second run is the same function on the table's own answers, the
 * result is what `fn` returns where the table is at hand: nothing is
 * re-implemented on this side.
 *
 * @template T
 * @param {(isPublicSuffix: (host: string) => boolean) => T} fn
 * @param {(hosts: string[]) => Promise<Map<string, boolean>>} [ask]
 * @returns {Promise<T>} rejects when the worker does not answer
 */
export async function withSuffixAnswers(fn, ask = askSuffixes) {
  const asked = new Set();
  const unasked = fn((host) => { asked.add(host); return true; });
  if (asked.size === 0) return unasked;
  const answers = await ask([...asked]);
  return fn((host) => {
    const answer = answers.get(host);
    if (typeof answer !== 'boolean') throw new Error(`no public-suffix answer for "${host}"`);
    return answer;
  });
}

/**
 * Answers kept as they arrive, for code that runs synchronously and cannot
 * stop at each question (the element picker builds a dialog).
 *
 * `get(host)` is the worker's answer, or undefined when it has given none.
 * Undefined is not a no. `learn(hosts)` asks for the ones not yet known or
 * on their way, and resolves when all of them have been answered or have
 * failed to be; it never rejects.
 *
 * @param {(hosts: string[]) => Promise<Map<string, boolean>>} [ask]
 */
export function createSuffixAnswers(ask = askSuffixes) {
  const known = new Map();
  // host -> the promise of the question that carries it.
  const asking = new Map();
  let table = null;

  const get = (host) => (table ? table(host) : known.get(host));
  const has = (hosts) => hosts.every((host) => get(host) !== undefined);

  return {
    /** @returns {boolean|undefined} */
    get,
    /** Is every one of `hosts` answered? */
    has,
    /** @returns {Promise<boolean>} whether every one of `hosts` is answered now */
    async learn(hosts) {
      const fresh = [...new Set(hosts)].filter((host) => get(host) === undefined && !asking.has(host));
      if (fresh.length > 0) {
        let sent;
        try {
          sent = Promise.resolve(ask(fresh));
        } catch (err) {
          sent = Promise.reject(err);
        }
        const settled = sent.then((answers) => {
          for (const host of fresh) {
            const answer = answers.get(host);
            if (typeof answer === 'boolean') known.set(host, answer);
          }
        }, () => { /* no answer: these stay unknown, and may be asked again */ })
          .then(() => { for (const host of fresh) asking.delete(host); });
        for (const host of fresh) asking.set(host, settled);
      }
      await Promise.all(hosts.map((host) => asking.get(host)));
      return has(hosts);
    },
    /**
     * Answer from `isPublicSuffix` itself and ask nobody; null undoes it. For
     * tests of code that is not about the asking.
     */
    answerFrom(isPublicSuffix) {
      table = isPublicSuffix;
    },
  };
}
