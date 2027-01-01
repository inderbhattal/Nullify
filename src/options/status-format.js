/**
 * status-format.js — pure formatters for the options page's status line.
 *
 * The service worker already reports what it refused: `SET_USER_FILTERS`
 * returns `{skippedNetwork, skippedRules}` (APPEND only `skippedRules`), the allowlist
 * writers return `rejected`, and `CHECK_FILTER_UPDATES` reports which lists it
 * actually refreshed. §5.32 found none of it had a reader, so the UI reported
 * "✓ Applied N rules" over 30 dropped lines. These helpers turn those fields
 * into the status text and the expandable detail list `showStatus` renders.
 *
 * Everything here is DOM-free and chrome-free so it can be unit-tested
 * (`status-format.test.mjs`); the caller owns the rendering.
 */

/** Plural-safe "N thing"/"N things"; pass `plural` for irregular nouns. */
function count(n, noun, plural = `${noun}s`) {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** Coerce an untrusted numeric field to a non-negative integer. */
function toCount(value) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/**
 * ` — 3 network rules skipped`, or '' when nothing was skipped. Appended to
 * whichever sentence the caller is already showing so the skip is never
 * hidden behind a success message.
 */
export function skippedSuffix(skippedNetwork) {
  const n = toCount(skippedNetwork);
  return n === 0 ? '' : ` — ${count(n, 'network rule')} skipped`;
}

/**
 * Per-rule skip reasons as display lines. The SW caps `skippedRules` at 20
 * entries while `skippedNetwork` is the true total, so the overflow is stated
 * rather than silently dropped — the same honesty this whole finding is about.
 *
 * Two entry shapes arrive here:
 *   - `{id, reason}` — a compiled rule Chrome's DNR refused; named by its id.
 *   - `{id: null, reason, line}` — a user-filter line the compiler dropped
 *     before it ever had an id (§3.3); named by its text, `"<line>": <reason>`.
 * The line is user-authored and goes out verbatim — the caller renders detail
 * with `textContent`, exactly as it does the reason.
 */
export function describeSkippedRules(counts) {
  const total = toCount(counts?.skippedNetwork);
  const entries = Array.isArray(counts?.skippedRules) ? counts.skippedRules : [];
  const lines = entries.map((entry) => {
    const reason = entry?.reason ? String(entry.reason) : 'rejected by Chrome';
    if (entry?.id === null) {
      const line = typeof entry.line === 'string' && entry.line !== '' ? entry.line : null;
      return line === null ? reason : `"${line}": ${reason}`;
    }
    const id = entry?.id === undefined ? '?' : entry.id;
    return `Rule #${id}: ${reason}`;
  });
  if (total > lines.length) {
    lines.push(`…and ${count(total - lines.length, 'more skipped rule')} not listed`);
  }
  return lines;
}

/**
 * Turn a `SET_USER_FILTERS` response into `{message, type, detail, skipped}`.
 * `message` carries its own glyph so the caller can hand it straight to
 * `showStatus`; `skipped` lets a caller with its own sentence (the filter
 * importer) append `skippedSuffix()` instead.
 */
export function describeFilterApply(counts) {
  const skipped = toCount(counts?.skippedNetwork);
  const detail = describeSkippedRules(counts);
  const base = counts?.warning
    ? String(counts.warning)
    : Number.isFinite(counts?.network)
      ? `Applied ${counts.network} network and ${toCount(counts?.cosmetic)} cosmetic rules`
      : 'Filters applied successfully';

  const summary = base + skippedSuffix(skipped);
  const type = counts?.warning || skipped > 0 ? 'warning' : 'success';
  return { message: `${type === 'warning' ? '⚠' : '✓'} ${summary}`, summary, type, detail, skipped };
}

/**
 * Status for a filter-file import, which replaces the apply status the import
 * just triggered. Anything the apply had to report — a skip count, a DNR
 * budget warning — is carried into this message rather than being overwritten
 * by "✓ Imported N rules"; `applied` is a `describeFilterApply` descriptor.
 */
export function describeFilterImport(fileName, addedRules, applied) {
  const added = `${count(toCount(addedRules), 'rule')} added`;
  if (applied?.type === 'warning') {
    return {
      message: `⚠ Imported ${fileName} (${added}) — ${applied.summary}`,
      type: 'warning',
      detail: applied.detail || [],
    };
  }
  return { message: `✓ Imported ${fileName} (${added})`, type: 'success', detail: applied?.detail || [] };
}

/**
 * The `rejected` array from `ALLOW_SITE` / `SET_ALLOWLIST` /
 * `ADD_ALLOWLIST_DOMAINS` — entries the SW's validator refused (public
 * suffixes, bare TLDs, malformed hosts).
 */
export function describeRejectedDomains(rejected) {
  const list = (Array.isArray(rejected) ? rejected : [])
    .filter((domain) => typeof domain === 'string' && domain.trim() !== '');
  return {
    count: list.length,
    detail: list.map((domain) => `${domain} — not a valid allowlist domain (public suffix, bare TLD, or malformed)`),
  };
}

/** Status for an allowlist file import, including anything the SW refused. */
export function describeAllowlistImport(fileName, addedCount, rejected) {
  const added = toCount(addedCount);
  const { count: rejectedCount, detail } = describeRejectedDomains(rejected);

  if (added === 0 && rejectedCount === 0) {
    return { message: 'No new sites to import', type: 'warning', detail: [] };
  }
  if (rejectedCount === 0) {
    return { message: `✓ Imported ${fileName} (${count(added, 'site')} added)`, type: 'success', detail };
  }
  return {
    message: `⚠ Imported ${fileName} (${count(added, 'site')} added, ${count(rejectedCount, 'entry', 'entries')} rejected)`,
    type: 'warning',
    detail,
  };
}

/**
 * Status for an Import handed the other tab's export (`kind` is the tab that
 * wrote it, from import-export.js). Nothing was written, so it is an error,
 * and it says what the file would have done here and where it belongs.
 */
export function describeMisdirectedImport(fileName, kind) {
  const message = kind === 'allowlist'
    ? `✗ ${fileName} is an Allowlist export — nothing was imported. Here its sites would be blocked, not allowed; import it on the Allowlist tab.`
    : `✗ ${fileName} is a My Filters export — nothing was imported. Here its rules would turn off blocking on the sites they target; import it on the My Filters tab.`;
  return { message, type: 'error' };
}

/** Lines listed in full, and the length each is cut to, before summarizing. */
const MAX_LISTED_LINES = 20;
const MAX_LINE_LENGTH = 120;

/** `text` cut to MAX_LINE_LENGTH UTF-16 units, never inside a surrogate pair. */
function clip(text) {
  if (text.length <= MAX_LINE_LENGTH) return text;
  let cut = text.slice(0, MAX_LINE_LENGTH - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * Status for an allowlist file refused because some lines are not sites (see
 * import-export.js). Nothing was imported, so it is an error. A filter file
 * can hold thousands of such lines, and one line can be the whole 1 MB file,
 * so the detail lists the first 20, each cut to 120 characters, and counts the
 * rest, as describeSkippedRules does.
 */
export function describeNonSiteLines(fileName, lines) {
  const list = (Array.isArray(lines) ? lines : [])
    .filter((line) => typeof line === 'string' && line.trim() !== '');
  const n = list.length;
  const detail = list.slice(0, MAX_LISTED_LINES).map(clip);
  if (n > MAX_LISTED_LINES) {
    detail.push(`…and ${count(n - MAX_LISTED_LINES, 'more line')} not listed`);
  }
  return {
    message: `✗ Nothing was imported from ${fileName} — ${count(n, 'line')} ${n === 1 ? 'is not a site' : 'are not sites'}. An allowlist file holds one hostname per line; filter rules go in My Filters.`,
    type: 'error',
    detail,
  };
}

/**
 * Status for a `CHECK_FILTER_UPDATES` response (§5.3).
 *
 * Total failure never reaches here — `call()` rejects on `{ok:false}`/`{error}`
 * and the caller reports that. This handles the success shapes, and tolerates
 * both of them so the SW-side and UI-side halves can land independently:
 *   - new: `{ok:true, updatedLists:[…]}` — name the lists that refreshed, and
 *     say so plainly when the array is empty (nothing was actually fetched).
 *   - old: `{ok:true}` with no `updatedLists` — report completion without
 *     claiming to know which lists changed.
 *
 * `nameFor` maps a list id to its display name; entries may be plain ids or
 * `{id, name}` objects.
 */
export function describeUpdateResult(response, nameFor = (id) => id) {
  const raw = response?.updatedLists;
  if (!Array.isArray(raw)) {
    return { message: '✓ Update check complete', type: 'success', detail: [] };
  }

  const names = raw
    .map((entry) => (typeof entry === 'string' ? entry : entry?.id ?? entry?.name))
    .filter((id) => typeof id === 'string' && id.trim() !== '')
    .map((id) => nameFor(id) || id);

  if (names.length === 0) {
    return { message: '⚠ No filter lists were updated', type: 'warning', detail: [] };
  }
  return {
    message: `✓ Updated ${count(names.length, 'filter list')}: ${names.join(', ')}`,
    type: 'success',
    detail: [],
  };
}

// ---------------------------------------------------------------------------
// Storage faults (§4.14 / §7.4 of REMEDIATION-2026-09)
// ---------------------------------------------------------------------------

/**
 * The `code` src/shared/storage.js puts on `StorageReadError`. Since v4.8.0 a
 * read that fails no longer degrades to `{}`, so the writers that read before
 * they write — ALLOW_SITE, DISALLOW_SITE, ADD_ALLOWLIST_DOMAINS,
 * APPEND_USER_FILTER, SET_USER_FILTERS, UPDATE_SETTINGS — answer `{error}` and
 * write nothing. The worker forwards the code and `messaging.js` puts it back
 * on the Error, so the page can tell that one failure apart from every other.
 */
export const STORAGE_READ_FAULT_CODE = 'READ_FAILED';

export const STORAGE_READ_FAULT_MESSAGE =
  'Could not read saved settings — nothing was changed; try again';

export const FILTERS_NOT_LOADED_MESSAGE =
  'Could not load your filters — editing is disabled so nothing overwrites them';

/**
 * True only for a failure the worker identified as a failed storage read.
 * Chrome's wording ("An unexpected error occurred") is not the signal: the same
 * sentence comes out of every chrome.* API, and claiming "nothing was changed"
 * for, say, a DNR failure would be a lie — those writers persist first and
 * rebuild rules after.
 */
export function isStorageReadFault(err) {
  return err instanceof Error && err.code === STORAGE_READ_FAULT_CODE;
}

/**
 * Status for a failed write. A read fault gets the one sentence that is true
 * of every such failure; anything else keeps the caller's own sentence, which
 * names what it was doing and shows Chrome's text.
 */
export function describeWriteFailure(err, fallbackMessage) {
  return {
    message: isStorageReadFault(err) ? `✗ ${STORAGE_READ_FAULT_MESSAGE}` : fallbackMessage,
    type: 'error',
  };
}

/**
 * What the My Filters editor should show for a `GET_USER_FILTERS` reply.
 *
 * `{ok: false}` must not leave an empty, saveable textarea: Save writes what
 * the box holds, so saving after a failed load would replace the user's stored
 * filters with an empty string — the §3.1 data loss, re-entered through the
 * UI. The editor stays locked until a load succeeds, and the status offers a
 * retry. A load that succeeded and found nothing is not a fault: an empty
 * filter list is editable.
 */
export function filtersEditorState(reply) {
  if (reply?.ok) {
    return {
      loaded: true,
      filters: typeof reply.filters === 'string' ? reply.filters : '',
      status: null,
    };
  }
  const reason = reply?.error?.message ? String(reply.error.message) : 'unknown error';
  return {
    loaded: false,
    filters: '',
    status: {
      message: `✗ ${FILTERS_NOT_LOADED_MESSAGE}: ${reason}`,
      type: 'error',
      retry: true,
    },
  };
}

/**
 * The one line the About section shows about the early scriptlet path
 * (`docStartScriptlets`), from the worker's GET_SCRIPTLET_PATH_STATUS reply.
 *
 * Empty unless the flag is on: the path ships off, and a user who never
 * switched it on has nothing to be told. With it on there is exactly one
 * thing a user can act on — whether Chrome lets this extension register user
 * scripts — so the line says which it is and where the switch lives. Without
 * the permission nothing is lost: scriptlets arrive with the page's first
 * message, as they always have.
 *
 * One more thing is said when it is so: that the compile of the tables met
 * its bound and left entries out (`capped`). Those rules still run, with the
 * page's first message; a user whose own filters ask for that much may want to
 * know why they are not early.
 *
 * @param {{flag?: string, available?: boolean|null, tables?: number, capped?: number}|null|undefined} status
 * @returns {string}
 */
export function scriptletPathStatusText(status) {
  if (!status || status.flag !== 'on') return '';
  if (status.available === true) {
    const capped = toCount(status.capped);
    const bound = capped === 0 ? '' : ` The compile of the tables met its bound: ${count(capped, 'entry', 'entries')} `
      + `${capped === 1 ? 'was left out and arrives' : 'were left out and arrive'} with the page's first message.`;
    return `Early scriptlets: user scripts are allowed, ${count(toCount(status.tables), 'table')} registered.${bound}`;
  }
  return 'Early scriptlets: user scripts are not allowed, so scriptlets arrive with the page\'s first '
    + 'message instead of ahead of it. To allow them, open chrome://extensions, choose Details on Nullify and turn on '
    + '"Allow User Scripts" (Chrome 138 and later), or turn on Developer mode on that page (earlier versions). '
    + 'It takes effect the next time the extension starts.';
}
