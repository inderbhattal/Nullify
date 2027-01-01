/**
 * `privacyApplyOnChange` — the three browser privacy controls
 * (`chrome.privacy`: WebRTC IP handling, hyperlink auditing, third-party
 * cookies) are written when what they should be differs from what this
 * browser session's workers last got Chrome to accept, not on every worker
 * start.
 *
 * Off, every start and every settings change writes all three, as before.
 * On, a start on an unchanged profile makes no `privacy.*` call at all, and
 * everything the repeated write used to make good is still made good: a new
 * browser session, a reloaded extension, a write that failed, settings that
 * changed without an apply, a record that cannot be read or written.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { makeChromeStub } from './chrome-stub.mjs';
import { loadServiceWorker } from './sw-loader.mjs';

const KEY = 'nullify:privacyApplied';
const ON = { privacyApplyOnChange: true };
const DEFAULTS = { enabled: true, showBadge: true };

/** One worker life on `stub`, started and settled. The loader writes `settings` first: pass what is stored. */
async function life(stub, { flags = ON, settings = undefined, idb = null } = {}) {
  const stored = settings ?? stub.storage.local._data().settings ?? DEFAULTS;
  const from = stub.calls.entries.length;
  const w = await loadServiceWorker({ stub, idb, awaitReady: true, seed: { featureFlags: flags ?? undefined, settings: stored } });
  await w.hooks.whenBackgroundSetupDone();
  w.privacy = () => stub.calls.entries.slice(from).filter((c) => c.api.startsWith('privacy.')).map((c) => `${c.api} ${JSON.stringify(c.opts)}`);
  w.end = () => { w.hooks.cancelPendingStatsPersistForTest(); w.teardown(); };
  return w;
}
const ALL_THREE = [
  'privacy.webRTC.set {"value":"disable_non_proxied_udp"}',
  'privacy.hyperlinkAuditing.set {"value":false}',
  'privacy.thirdPartyCookies.clear {}',
];
const record = (stub) => stub.storage.session._data()[KEY];

test('flag off: every worker start writes the three controls, and nothing is put on record', async () => {
  const stub = makeChromeStub();
  for (let i = 0; i < 3; i++) {
    const w = await life(stub, { flags: null, idb: i ? undefined : null });
    assert.deepEqual(w.privacy(), ALL_THREE, `start ${i + 1}`);
    w.end();
  }
  assert.equal(record(stub), undefined);
  assert.equal(stub.calls.entries.filter((c) => c.area === 'session' && [].concat(c.keys ?? []).includes(KEY)).length, 0,
    'and the record is never asked for');
});

test('flag on: the first start of a browser session writes all three, and the starts after it write none', async () => {
  const stub = makeChromeStub();
  const first = await life(stub);
  assert.deepEqual(first.privacy(), ALL_THREE, 'the same calls, in the same order, as with the flag off');
  assert.deepEqual(record(stub), { webRTC: 'set', hyperlinkAuditing: 'set', thirdPartyCookies: 'clear' });
  first.end();

  for (let i = 0; i < 3; i++) {
    const w = await life(stub, { idb: first.idb });
    assert.deepEqual(w.privacy(), [], `start ${i + 2}`);
    w.end();
  }
});

test('flag on: for every combination of the three settings, the calls are the ones the flag-off path makes', async () => {
  for (let bits = 0; bits < 8; bits++) {
    const settings = {
      ...DEFAULTS,
      blockWebRTC: Boolean(bits & 1),
      blockHyperlinkAuditing: Boolean(bits & 2),
      blockThirdPartyCookies: Boolean(bits & 4),
    };
    const off = await life(makeChromeStub(), { flags: null, settings });
    const on = await life(makeChromeStub(), { settings });
    assert.deepEqual(on.privacy(), off.privacy(), JSON.stringify(settings));
    assert.equal(on.privacy().length, 3);
    off.end();
    on.end();
  }
  // Settings that are not stored at all are "on" for the first two, as they always were.
  const bare = await life(makeChromeStub(), { settings: {} });
  assert.deepEqual(bare.privacy(), ALL_THREE);
  bare.end();
});

test('flag on: a settings change writes the control that changed and no other', async () => {
  const stub = makeChromeStub();
  const w = await life(stub);
  const from = stub.calls.entries.length;
  const since = () => stub.calls.entries.slice(from).filter((c) => c.api.startsWith('privacy.')).map((c) => `${c.api} ${JSON.stringify(c.opts)}`);

  await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: false } });
  assert.deepEqual(since(), ['privacy.webRTC.clear {}']);
  await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { showBadge: false } });
  assert.deepEqual(since(), ['privacy.webRTC.clear {}'], 'a setting that is none of the three writes nothing');
  await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: true, blockThirdPartyCookies: true } });
  assert.deepEqual(since(), [
    'privacy.webRTC.clear {}',
    'privacy.webRTC.set {"value":"disable_non_proxied_udp"}',
    'privacy.thirdPartyCookies.set {"value":false}',
  ]);
  assert.deepEqual(record(stub), { webRTC: 'set', hyperlinkAuditing: 'set', thirdPartyCookies: 'set' });
  w.end();

  // And the next worker finds the record as the last change left it.
  const next = await life(stub, { idb: w.idb });
  assert.deepEqual(next.privacy(), []);
  next.end();
});

test('flag on: a new browser session, or the extension reloaded, writes all three again', async () => {
  const stub = makeChromeStub();
  const first = await life(stub);
  first.end();
  // Both empty storage.session; neither leaves anything else to go by.
  await stub.storage.session.clear();
  const next = await life(stub, { idb: first.idb });
  assert.deepEqual(next.privacy(), ALL_THREE);
  next.end();
});

test('flag on: a write Chrome refused is made again by the next start, and only that one once the rest is on record', async () => {
  const stub = makeChromeStub();
  const auditing = stub.privacy.websites.hyperlinkAuditingEnabled;
  const set = auditing.set;
  auditing.set = async (opts) => { await set(opts); throw new Error('refused'); };
  const first = await life(stub);
  assert.deepEqual(first.privacy(), ALL_THREE.slice(0, 2), 'the apply stops at the refused write, as it always did');
  assert.deepEqual(record(stub), { webRTC: 'set' }, 'what was accepted before it is on record; the refused control is not');
  first.end();

  auditing.set = set;
  const second = await life(stub, { idb: first.idb });
  assert.deepEqual(second.privacy(), ALL_THREE.slice(1), 'the refused one and the one behind it, which was never reached');
  second.end();
  const third = await life(stub, { idb: first.idb });
  assert.deepEqual(third.privacy(), []);
  third.end();
});

test('flag on: a third-party-cookie write that fails does not stop the apply, and is made again', async () => {
  const stub = makeChromeStub();
  const cookies = stub.privacy.websites.thirdPartyCookiesAllowed;
  const clear = cookies.clear;
  cookies.clear = (opts, cb) => {
    stub.calls.push({ api: 'privacy.thirdPartyCookies.clear', opts });
    stub.runtime.lastError = { message: 'not controllable' };
    try { cb?.(); } finally { stub.runtime.lastError = null; }
  };
  const first = await life(stub);
  assert.deepEqual(first.privacy(), ALL_THREE);
  assert.deepEqual(record(stub), { webRTC: 'set', hyperlinkAuditing: 'set' });
  const headerRules = (await stub.declarativeNetRequest.getDynamicRules()).filter((rule) => rule.id >= 800000 && rule.id < 900000);
  assert.ok(headerRules.length > 0, 'the privacy rules behind the controls were still applied');
  first.end();

  cookies.clear = clear;
  const second = await life(stub, { idb: first.idb });
  assert.deepEqual(second.privacy(), ALL_THREE.slice(2));
  second.end();
});

test('flag on: settings that changed without an apply differ from the record and are written', async () => {
  const stub = makeChromeStub();
  const first = await life(stub);
  first.end();
  // A worker stopped between storing the change and applying it leaves this behind.
  const next = await life(stub, { idb: first.idb, settings: { ...DEFAULTS, blockWebRTC: false } });
  assert.deepEqual(next.privacy(), ['privacy.webRTC.clear {}']);
  next.end();
});

test('flag on: a record that cannot be read, or cannot be written, costs a repeat and nothing else', async () => {
  const stub = makeChromeStub();
  const first = await life(stub);
  first.end();

  const unread = stub.storage.session._failNextRead((keys) => keys.includes(KEY));
  const second = await life(stub, { idb: first.idb });
  assert.equal(unread(), true);
  assert.deepEqual(second.privacy(), ALL_THREE, 'unreadable: all three are written');
  second.end();

  await stub.storage.session.clear();
  const unwritten = stub.storage.session._failNextWrite((keys) => keys.includes(KEY));
  const third = await life(stub, { idb: first.idb });
  assert.equal(unwritten(), true);
  assert.deepEqual(third.privacy(), ALL_THREE);
  third.end();
  const fourth = await life(stub, { idb: first.idb });
  assert.deepEqual(fourth.privacy(), ALL_THREE, 'unwritten: the next start writes them again, and records');
  fourth.end();
  const fifth = await life(stub, { idb: first.idb });
  assert.deepEqual(fifth.privacy(), []);
  fifth.end();
});

test('flag on, then off, then on again: the record does not sit through the time the flag was off', async () => {
  const stub = makeChromeStub();
  // What Chrome holds for WebRTC, as the calls leave it.
  const held = () => stub.calls.entries.filter((c) => c.api.startsWith('privacy.webRTC.')).at(-1).api.split('.').pop();

  const a = await life(stub);
  assert.equal(held(), 'set');
  assert.deepEqual(stub.storage.local._data().flagsSeen, { privacyApplyOnChange: true });
  a.end();

  // Off: the first start that finds it so removes the record before it applies anything.
  const from = stub.calls.entries.length;
  const b = await life(stub, { flags: { privacyApplyOnChange: false }, idb: a.idb });
  assert.equal(record(stub), undefined);
  assert.deepEqual(stub.storage.local._data().flagsSeen, {});
  const order = stub.calls.entries.slice(from)
    .filter((c) => c.api.startsWith('privacy.') || (c.api === 'storage.remove' && c.area === 'session') || (c.api === 'storage.set' && 'flagsSeen' in c.entries))
    .map((c) => c.api);
  assert.deepEqual(order.slice(0, 3), ['storage.set', 'storage.remove', 'privacy.webRTC.set'],
    'the note, then the record, then the first unconditional write');
  await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: false } });
  assert.equal(held(), 'clear');
  b.end();

  // On again, woken by the very change that used to be skipped: the setting
  // goes back to what the old record said.
  const c = await loadServiceWorker({
    stub, idb: a.idb,
    seed: { featureFlags: ON, settings: stub.storage.local._data().settings },
  });
  await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: true } });
  await c.hooks.whenBackgroundSetupDone();
  assert.equal(held(), 'set', 'the last thing Chrome was told is what the setting says');
  assert.equal(record(stub).webRTC, 'set');
  assert.deepEqual(stub.storage.local._data().flagsSeen, { privacyApplyOnChange: true });
  c.hooks.cancelPendingStatsPersistForTest();
  c.teardown();
});

test('a settings change that starts the worker is applied by the flag\'s path, without waiting for the start', async () => {
  // The options page is open, the worker asleep, the record says WebRTC is
  // set. The user unticks the box and ticks it again. The first message
  // starts the worker and used to be applied before its flags were read, the
  // unconditional way: Chrome was told "clear" and the record kept saying
  // "set". The second was then compared with that record and skipped, and so
  // was every start after it: the switch said on, the protection was off.
  //
  // The change reads the two keys that decide its path itself
  // (`recordFlagsReady`), so it is applied at once and by the right path.
  // (For one release it waited for the whole start instead; this test pinned
  // that wait, and tests/sw-harness/sw-early-settings-change.test.mjs is why
  // it no longer does.)
  const stub = makeChromeStub();
  const first = await life(stub);
  assert.equal(record(stub).webRTC, 'set');
  first.end();
  stub.calls.clear();
  const webrtc = () => stub.calls.entries.filter((c) => c.api.startsWith('privacy.webRTC.')).map((c) => c.api.split('.').pop());
  const privacyCalls = () => stub.calls.entries.filter((c) => c.api.startsWith('privacy.')).length;

  const w = await loadServiceWorker({
    stub, idb: first.idb, cold: true,
    seed: { featureFlags: ON, settings: stub.storage.local._data().settings },
  });
  assert.equal(w.hooks.isFeatureEnabled('privacyApplyOnChange'), false, 'precondition: the start has not read its flags');
  const off = await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: false } });
  assert.equal(off.settings.blockWebRTC, false, 'answered while the start is held');
  assert.deepEqual(webrtc(), ['clear']);
  assert.equal(privacyCalls(), 1, 'by the flag\'s path: the one control that differs from the record');
  assert.equal(record(stub).webRTC, 'clear', 'and the record says what Chrome was told');

  const on = await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: true } });
  assert.equal(on.settings.blockWebRTC, true);
  w.releaseCold();
  await w.hooks.whenCriticalReady();
  await w.hooks.whenBackgroundSetupDone();

  assert.deepEqual(webrtc(), ['clear', 'set'], 'both changes reached Chrome, in order, and the start added nothing');
  assert.equal(privacyCalls(), 2);
  assert.equal(record(stub).webRTC, 'set');
  assert.equal(stub.storage.local._data().settings.blockWebRTC, true);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();

  // And the next start has nothing to do.
  const next = await life(stub, { idb: first.idb });
  assert.deepEqual(next.privacy(), []);
  next.end();
});

test('a flag that reads as off and then as on within one worker life: what was written in between is not skipped over', async () => {
  const stub = makeChromeStub();
  const w = await life(stub);
  assert.equal(record(stub).webRTC, 'set');
  const webrtc = () => stub.calls.entries.filter((c) => c.api.startsWith('privacy.webRTC.')).map((c) => c.api.split('.').pop());

  await stub.storage.local.set({ featureFlags: { privacyApplyOnChange: false } });
  await w.hooks.refreshMemoryCache();
  assert.equal(record(stub), undefined, 'the record goes with the flag');
  await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: false } });
  assert.equal(webrtc().at(-1), 'clear');

  await stub.storage.local.set({ featureFlags: ON });
  await w.hooks.refreshMemoryCache();
  await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: true } });
  assert.equal(webrtc().at(-1), 'set');
  assert.equal(record(stub).webRTC, 'set');
  w.end();
});

test('the unconditional path drops a record this worker life knows of before it writes', async () => {
  // The flag's own change is dealt with when it is read. This is the path's
  // own guard, for a record that is there all the same: one whose removal
  // was refused.
  const stub = makeChromeStub();
  const first = await life(stub);
  first.end();
  const remove = stub.storage.session.remove;
  let refuse = true;
  stub.storage.session.remove = (keys, cb) => {
    if (!refuse) return remove(keys, cb);
    stub.calls.push({ api: 'storage.remove', area: 'session', keys, failed: true });
    return Promise.reject(new Error('An unexpected error occurred'));
  };
  const w = await life(stub, { flags: { privacyApplyOnChange: false }, idb: first.idb });
  assert.equal(record(stub).webRTC, 'set', 'precondition: the record survived the start');
  refuse = false;
  const from = stub.calls.entries.length;
  await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: false } });
  const order = stub.calls.entries.slice(from)
    .filter((c) => c.api.startsWith('privacy.webRTC.') || (c.api === 'storage.remove' && c.area === 'session'))
    .map((c) => c.api);
  assert.deepEqual(order, ['storage.remove', 'privacy.webRTC.clear'], 'removed first, written second');
  assert.equal(record(stub), undefined);
  w.end();
});

test('flags never stored: the privacy path reads, writes and removes nothing in storage.session', async () => {
  const stub = makeChromeStub();
  for (let i = 0; i < 2; i++) {
    const w = await life(stub, { flags: null });
    await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: i === 0 } });
    w.end();
  }
  const touching = stub.calls.entries.filter((c) => c.area === 'session'
    && JSON.stringify(c.keys ?? Object.keys(c.entries ?? {})).includes('privacy'));
  assert.deepEqual(touching, []);
  assert.deepEqual(stub.calls.entries.filter((c) => c.api === 'storage.remove'), []);
  assert.equal(stub.storage.local._data().flagsSeen, undefined);
});

test('a start whose read of the memory cache failed believes no record: all three are written', async () => {
  const stub = makeChromeStub();
  const first = await life(stub);
  first.end();
  stub.storage.local._failNextRead((keys) => keys.includes('flagsSeen'));
  const w = await life(stub, { idb: first.idb });
  assert.deepEqual(w.privacy(), ALL_THREE);
  assert.deepEqual(record(stub), { webRTC: 'set', hyperlinkAuditing: 'set', thirdPartyCookies: 'clear' }, 'and put on record anew');
  w.end();
});

test('flags unset: a settings change that starts the worker is applied at once, with the calls it always made', async () => {
  // The flag cannot be known to be off before it is read, so the change
  // reads it (and what it was last seen as) before it is applied: one read.
  // It does not wait for the start. (This test pinned that wait for one
  // release: "not applied before the flags are read" meant "not before the
  // start's critical stages", which is what was wrong.)
  const stub = makeChromeStub();
  const first = await life(stub, { flags: null });
  first.end();
  stub.calls.clear();
  const privacy = () => stub.calls.entries.filter((c) => c.api.startsWith('privacy.')).map((c) => `${c.api} ${JSON.stringify(c.opts)}`);
  const unconditional = ['privacy.webRTC.clear {}', 'privacy.hyperlinkAuditing.set {"value":false}', 'privacy.thirdPartyCookies.clear {}'];

  const w = await loadServiceWorker({
    stub, idb: first.idb, cold: true,
    seed: { featureFlags: undefined, settings: stub.storage.local._data().settings },
  });
  const answer = await stub.runtime.sendMessage({ type: 'UPDATE_SETTINGS', payload: { blockWebRTC: false } });
  assert.equal(answer.settings.blockWebRTC, false, 'answered while the start is held');
  assert.deepEqual(privacy(), unconditional, 'and applied: all three controls, as ever');
  assert.equal(stub.storage.local._data().settings.blockWebRTC, false);

  w.releaseCold();
  await w.hooks.whenCriticalReady();
  await w.hooks.whenBackgroundSetupDone();
  assert.deepEqual(privacy(), [...unconditional, ...unconditional], 'then the start\'s own apply, as on every start');
  assert.deepEqual(stub.calls.entries.filter((c) => c.api === 'storage.remove'
    || (c.area === 'session' && JSON.stringify(c.keys ?? Object.keys(c.entries ?? {})).includes('privacy'))), []);
  assert.equal(stub.storage.local._data().flagsSeen, undefined);
  w.hooks.cancelPendingStatsPersistForTest();
  w.teardown();
});
