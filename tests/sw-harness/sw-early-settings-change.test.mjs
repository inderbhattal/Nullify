/**
 * A settings change that arrives while the worker is still starting.
 *
 * Which way the privacy settings are applied is decided by flags, and a
 * record kept under the other value of a flag must not be believed
 * (`recordFlagsReady` in the service worker). That needs two keys of
 * storage.local, `featureFlags` and `flagsSeen`. It does not need the start:
 * the start's critical stages include the rule-data pass and, after an
 * install or an update, the index build, which takes seconds and can hang.
 * For a while the apply waited for all of that, with every flag unset; the
 * options page's switch sat unanswered, and behind a rebuild that never
 * settled the setting was stored and never applied.
 *
 * These tests hold the start and change a setting. The change is answered
 * and applied while the start is held, by the path the flags say, and what it
 * costs a user who never stored a flag is one read.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { makeChromeStub } from './chrome-stub.mjs';
import { loadServiceWorker, samplePackagedSources } from './sw-loader.mjs';

const RECORD = 'nullify:privacyApplied';
const DEFAULTS = { enabled: true, showBadge: true };
const ON = { privacyApplyOnChange: true };
const UNCONDITIONAL_OFF = ['privacy.webRTC.clear {}', 'privacy.hyperlinkAuditing.set {"value":false}', 'privacy.thirdPartyCookies.clear {}'];
const UNCONDITIONAL_ON = ['privacy.webRTC.set {"value":"disable_non_proxied_udp"}', 'privacy.hyperlinkAuditing.set {"value":false}', 'privacy.thirdPartyCookies.clear {}'];

const turns = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };
/** `promise`, or a failure after `ms`: a worker that waits where it must not fails its test, it does not hang it. */
function within(promise, what, ms = 3000) {
  let timer;
  const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} never came`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
const privacy = (stub, from = 0) => stub.calls.entries.slice(from)
  .filter((call) => call.api.startsWith('privacy.')).map((call) => `${call.api} ${JSON.stringify(call.opts)}`);
/** One Chrome call as a line: the API, the storage area where it is not local, and what tells two calls apart. */
function line(call) {
  const parts = [call.area && call.area !== 'local' ? call.api.replace('storage.', `storage.${call.area}.`) : call.api];
  if (call.keys !== undefined) parts.push(JSON.stringify(call.keys));
  if (call.entries !== undefined) parts.push(Object.keys(call.entries).sort().join(','));
  if (call.message?.type) parts.push(call.message.type);
  return parts.join(' ');
}
const record = (stub) => stub.storage.session._data()[RECORD];
const change = (stub, payload) => within(stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload }), 'the answer to the settings change');

/** A profile with one finished worker life behind it. */
async function profile({ flags = undefined, settings = DEFAULTS } = {}) {
  const stub = makeChromeStub();
  const first = await loadServiceWorker({ stub, awaitReady: true, seed: { featureFlags: flags, settings } });
  await first.hooks.whenBackgroundSetupDone();
  first.hooks.cancelPendingStatsPersistForTest();
  first.teardown();
  return { stub, idb: first.idb };
}

/**
 * The next worker on that profile, with its start held. `at: 'rule-data'`
 * holds the rule-data pass at its read of the packaged lists' version, after
 * the start has read its flags and before it has read the memory cache;
 * `at: 'wasm'` holds the very first stage, before any of that. `open()` lets
 * the start go on; `started()` says whether its critical stages are through.
 */
async function heldStart({ stub, idb }, { flags = undefined, at = 'rule-data' } = {}) {
  const seed = { featureFlags: flags, settings: stub.storage.local._data().settings };
  let open;
  let w;
  if (at === 'wasm') {
    w = await loadServiceWorker({ stub, idb, seed, cold: true });
    open = async () => { w.releaseCold(); };
    await turns();
  } else {
    const isVersionRead = (keys) => keys.length === 1 && keys[0] === 'ruleDataVersion';
    open = stub.storage.local._holdNextRead(isVersionRead);
    const from = stub.calls.entries.length;
    w = await loadServiceWorker({ stub, idb, seed });
    for (let i = 0; i < 400; i++) {
      if (stub.calls.entries.slice(from).some((call) => call.api === 'storage.get' && isVersionRead([].concat(call.keys)))) break;
      await turns(1);
    }
    await turns(5);
  }
  let started = false;
  void w.hooks.whenCriticalReady().then(() => { started = true; }); // never rejects
  const finish = async () => {
    await open();
    await within(w.hooks.whenCriticalReady(), 'the start, once let go');
    await w.hooks.whenBackgroundSetupDone();
    await turns();
  };
  const end = () => { w.hooks.cancelPendingStatsPersistForTest(); w.teardown(); };
  return { ...w, started: () => started, finish, end };
}

// ---------------------------------------------------------------------------
// Every flag unset
// ---------------------------------------------------------------------------

for (const at of ['rule-data', 'wasm']) {
  test(`every flag unset, the start held (${at}): a settings change is answered and applied while it is held, for one read more`, async () => {
    const p = await profile();
    const w = await heldStart(p, { at });
    const from = p.stub.calls.entries.length;

    const reply = await change(p.stub, { blockWebRTC: false });

    assert.equal(w.started(), false, 'the start is still held');
    assert.equal(reply.settings.blockWebRTC, false);
    assert.deepEqual(privacy(p.stub, from), UNCONDITIONAL_OFF, 'all three controls, the way they always were written');
    // Every call the change made, in order. The one that was not made before
    // there were record flags is the read of the two keys.
    assert.deepEqual(p.stub.calls.entries.slice(from).map(line), [
      'runtime.sendMessage UPDATE_SETTINGS', // the options page's own
      'storage.get ["settings"]',
      'storage.set settings',
      'storage.get ["featureFlags","flagsSeen"]',
      'privacy.webRTC.clear',
      'privacy.hyperlinkAuditing.set',
      'privacy.thirdPartyCookies.clear',
      'dnr.getDynamicRules',
      'tabs.query',
    ]);

    // The start goes on. Its own read of the same two keys finds the
    // comparison made: nothing is removed, nothing noted, no record kept.
    const then = p.stub.calls.entries.length;
    await w.finish();
    const after = p.stub.calls.entries.slice(then);
    assert.deepEqual(after.filter((call) => call.api === 'storage.remove' || (call.api === 'storage.set' && 'flagsSeen' in call.entries)), []);
    assert.equal(after.filter((call) => call.api === 'storage.get' && [].concat(call.keys).length === 2 && [].concat(call.keys).includes('flagsSeen')).length, 0,
      'and the two keys are not read on their own a second time');
    assert.deepEqual(privacy(p.stub, then), UNCONDITIONAL_OFF, 'the start\'s own apply, as on every start');
    assert.equal(record(p.stub), undefined);
    assert.equal(p.stub.storage.local._data().flagsSeen, undefined);
    w.end();
  });
}

test('every flag unset, a rebuild that never settles: the setting is applied and the message answered', async () => {
  // The first start of a profile builds the index. Its write to the rule
  // store hangs, as a stuck IndexedDB transaction does.
  const stub = makeChromeStub();
  const w = await loadServiceWorker({
    stub, packagedSources: samplePackagedSources(), packagedSourcesVersion: 'auto', wasm: 'real',
  });
  // The queue's own time-box is two minutes; nothing here should wait for it.
  let stuck;
  const rebuilding = new Promise((resolve) => { stuck = resolve; });
  w.hooks.db.clearActiveRules = () => { stuck(); return new Promise(() => { }); };
  await within(rebuilding, 'the index build');
  let started = false;
  void w.hooks.whenCriticalReady().then(() => { started = true; }); // never rejects
  const from = stub.calls.entries.length;

  const reply = await change(stub, { blockWebRTC: false });
  assert.equal(reply.ok, true);
  assert.equal(reply.settings.blockWebRTC, false);
  assert.deepEqual(privacy(stub, from), UNCONDITIONAL_OFF);
  assert.equal(started, false, 'the start is where it was');

  // And the next change as well: nothing is queued behind the start.
  await change(stub, { blockWebRTC: true });
  assert.equal(privacy(stub, from).at(-3), UNCONDITIONAL_ON[0]);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
});

// ---------------------------------------------------------------------------
// `privacyApplyOnChange` on
// ---------------------------------------------------------------------------

test('the flag on, the start held: the change is applied by the flag\'s path, and the record is right afterwards', async () => {
  const p = await profile({ flags: ON });
  assert.equal(record(p.stub).webRTC, 'set');
  const w = await heldStart(p, { flags: ON });
  const from = p.stub.calls.entries.length;

  await change(p.stub, { blockWebRTC: false });
  assert.equal(w.started(), false, 'the start is still held');
  assert.deepEqual(privacy(p.stub, from), ['privacy.webRTC.clear {}'], 'the one control that differs from the record, not all three');
  assert.equal(record(p.stub).webRTC, 'clear');

  await change(p.stub, { blockWebRTC: true });
  assert.deepEqual(privacy(p.stub, from), ['privacy.webRTC.clear {}', UNCONDITIONAL_ON[0]]);
  assert.deepEqual(record(p.stub), { webRTC: 'set', hyperlinkAuditing: 'set', thirdPartyCookies: 'clear' });

  await w.finish();
  assert.equal(privacy(p.stub, from).length, 2, 'the start\'s own apply finds nothing to write');
  assert.deepEqual(p.stub.storage.local._data().flagsSeen, { privacyApplyOnChange: true });
  w.end();
});

test('the flag switched off since the last start, the start held: the record kept under "on" is gone before the change is applied', async () => {
  const p = await profile({ flags: ON });
  assert.equal(record(p.stub).webRTC, 'set', 'precondition: a record kept under "on"');
  const w = await heldStart(p, { flags: { privacyApplyOnChange: false } });
  const from = p.stub.calls.entries.length;

  await change(p.stub, { showBadge: false });
  assert.equal(w.started(), false);
  const order = p.stub.calls.entries.slice(from)
    .filter((call) => call.api.startsWith('privacy.') || call.api === 'storage.remove' || (call.api === 'storage.set' && 'flagsSeen' in call.entries))
    .map(line);
  assert.deepEqual(order, [
    'storage.set flagsSeen',
    `storage.session.remove ${JSON.stringify([RECORD])}`,
    'privacy.webRTC.set', 'privacy.hyperlinkAuditing.set', 'privacy.thirdPartyCookies.clear',
  ], 'the note, the record, then all three written the unconditional way');
  assert.equal(record(p.stub), undefined);
  assert.deepEqual(p.stub.storage.local._data().flagsSeen, {});
  await w.finish();
  w.end();
});

test('the flag switched on since the last start, the start held: a record it finds is not believed', async () => {
  const p = await profile();
  // Left from a time the flag was on, and saying what the settings say now.
  await p.stub.storage.session.set({ [RECORD]: { webRTC: 'set', hyperlinkAuditing: 'set', thirdPartyCookies: 'clear' } });
  const w = await heldStart(p, { flags: ON });
  const from = p.stub.calls.entries.length;

  await change(p.stub, { showBadge: false });
  assert.equal(w.started(), false);
  assert.deepEqual(privacy(p.stub, from), UNCONDITIONAL_ON, 'believed, it would have written none');
  const order = p.stub.calls.entries.slice(from)
    .filter((call) => call.api === 'storage.remove' || (call.api === 'storage.set' && 'flagsSeen' in call.entries))
    .map(line);
  assert.deepEqual(order, [`storage.session.remove ${JSON.stringify([RECORD])}`, 'storage.set flagsSeen'], 'the record first, the note last');
  assert.deepEqual(record(p.stub), { webRTC: 'set', hyperlinkAuditing: 'set', thirdPartyCookies: 'clear' }, 'and a record of its own is kept');
  await w.finish();
  assert.equal(privacy(p.stub, from).length, 3, 'which the start\'s own apply believes');
  w.end();
});

test('the two keys unreadable, the start held: no record is believed, as when the start cannot read them', async () => {
  const p = await profile({ flags: ON });
  assert.equal(record(p.stub).webRTC, 'set');
  const w = await heldStart(p, { flags: ON });
  const failed = p.stub.storage.local._failNextRead((keys) => keys.length === 2 && keys.includes('flagsSeen'));
  const from = p.stub.calls.entries.length;

  await change(p.stub, { showBadge: false });
  assert.equal(failed(), true, 'precondition: the read of the two keys failed');
  assert.equal(w.started(), false);
  assert.ok(w.hooks.errorReport.warnings.some((entry) => entry.context === 'recordFlags:storageRead'), 'the fault is reported');
  assert.equal(w.hooks.recordFlagsForTest().seen, null);
  // The flags stayed what the start had read (on), so the path is the flag's;
  // it starts from no record and writes all three.
  assert.deepEqual(privacy(p.stub, from), UNCONDITIONAL_ON);
  await w.finish();
  assert.equal(privacy(p.stub, from).length, 3);
  w.end();
});
