/**
 * logger-link.js — the options page's end of the logger.
 *
 * The worker broadcasts a LOGGER_EVENT for every request a rule matched and
 * every element a page hid. With the `quietStats` flag on it does that only
 * while a logger is reading, so a page that shows the logger has to say so:
 *
 *   - LOGGER_SUBSCRIBE when the page has loaded, with an id of its own. The
 *     worker answers `subscribed: true` when that made the page a subscriber,
 *     which is only with the flag on;
 *   - that id as the answer to every LOGGER_EVENT, which is how the worker
 *     finds out that a page went away without saying so (a page that is gone
 *     answers nothing, and the first unanswered event ends its subscription);
 *   - LOGGER_UNSUBSCRIBE when it stops, and only if it was a subscriber.
 *
 * What this page sends with the flag off, then, is the one hello, and when:
 * at the end of the options page's `main()`, after the page's own start-up
 * requests have been answered, so the worker is awake and makes no Chrome
 * call for it (tests/sw-harness/sw-quiet-stats.test.mjs pins both). Nothing
 * is sent when the page is hidden, closed, or shown again: a message then
 * would start a worker that is asleep, which costs every call of a start.
 */

function newPageId() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {object} deps
 * @param {typeof chrome.runtime} deps.runtime
 * @param {(type: string, payload?: unknown) => Promise<unknown>} deps.call the page's messaging wrapper
 * @param {(event: object) => void} deps.onEvent called with each row
 * @param {string} [deps.id]
 */
export function createLoggerLink({ runtime, call, onEvent, id = newPageId() }) {
  let listening = false;
  // Did the worker say that this page is a subscriber? Only then is there a
  // goodbye to say, and a hello to say again when the page comes back.
  let subscribed = false;
  let wasSubscribed = false;

  const listener = (message, sender, sendResponse) => {
    // Only the worker's own broadcasts: same extension, and no tab behind the
    // sender. A page or another extension must not be able to put rows into
    // the log view.
    if (!sender || sender.id !== runtime.id || sender.tab) return;
    if (message?.type !== 'LOGGER_EVENT') return;
    // Answered before the row is shown: a row that cannot be rendered must
    // not read, to the worker, as a logger that has gone.
    sendResponse({ logger: id });
    onEvent(message.payload);
  };
  const listen = () => {
    if (listening) return;
    runtime.onMessage.addListener(listener);
    listening = true;
  };
  const hello = async () => {
    try {
      const answer = await call('LOGGER_SUBSCRIBE', { id });
      subscribed = answer?.subscribed === true;
    } catch { /* the worker did not answer: it finds this page by the answer to its next event */ }
  };

  return {
    id,
    /**
     * The page has loaded: listen, then tell the worker. In that order: the
     * worker may send the moment it has been told. Resolves when the worker
     * has answered, and also when it has not.
     */
    async start() {
      listen();
      await hello();
    },
    /**
     * The page is hidden or closed: stop listening, and say so if this page
     * was a subscriber. Best effort: a page being closed may not get the
     * message out, and the worker notices by the unanswered event.
     */
    stop() {
      if (!listening) return;
      runtime.onMessage.removeListener(listener);
      listening = false;
      wasSubscribed = subscribed;
      if (!subscribed) return;
      subscribed = false;
      call('LOGGER_UNSUBSCRIBE', { id }).catch(() => { /* see above */ });
    },
    /**
     * The page is shown again (brought back from the back-forward cache):
     * listen again, and subscribe again if it was a subscriber when it went.
     */
    async resume() {
      listen();
      if (wasSubscribed) await hello();
    },
  };
}
