import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ManagementReadError } from '../adapter';
import { createManagementSection } from '../commandState';
import type { ManagementCommandResponse, ManagementRequestResult } from '../contracts';

type Resource = { id: string; event_id: string; version: string };
type Body = { expected_version: string; reason: string; features: { products: boolean } };
const limited = (header?: string | null) => new ManagementReadError(429,
  { code: 'RATE_LIMITED', message: '要求が集中しています。', request_id: 'rate-limit-test', retryable: true }, header);
const pending = { status: 202 as const, error: { code: 'REQUEST_IN_PROGRESS', message: '', request_id: 'pending', retryable: true } };
function setup(t: TestContext, subscribe = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let wall = 1000000, elapsed = 10000;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => elapsed);
  const resource: Resource = { id: 'shop', event_id: 'event', version: '1' };
  let canEdit = true;
  let write: (body: Body) => Promise<ManagementCommandResponse<Resource>> = async () => { throw limited('2'); };
  let recover: () => Promise<ManagementRequestResult<Resource>> = async () => ({ status: 'SUCCEEDED', resource: {
    resource_type: 'shop', resource_id: resource.id, query_path: '/shop', version: '1',
  }, checked_at: '2026-12-01T00:00:00Z' });
  let read = async () => structuredClone(resource);
  const writes: { body: Body; key: string }[] = [], queries: string[] = [], reads: number[] = [];
  const editor = createManagementSection<Resource, Omit<Body, 'expected_version'>, Body>({
    eventId: resource.event_id, resourceType: 'shop', canEdit: () => canEdit, resourceId: r => r.id,
    initialDraft: { reason: '元の理由', features: { products: true } }, draft: () => ({ reason: '', features: { products: true } }),
    body: (d, r) => ({ ...d, expected_version: r!.version }),
    write: async (body, key) => { writes.push({ body: structuredClone(body), key }); return write(body); },
    recover: async key => { queries.push(key); return recover(); }, read: () => { reads.push(performance.now()); return read(); },
  });
  let updates = 0;
  if (subscribe) t.after(editor.subscribe(() => { updates++; }));
  return { editor, resource, writes, queries, reads, updates: () => updates,
    advance: (ms: number) => { elapsed += ms; t.mock.timers.tick(ms); },
    elapse: (ms: number) => { elapsed += ms; },
    tick: (ms: number) => { t.mock.timers.tick(ms); },
    setWall: (value: number) => { wall = value; },
    allow: (value: boolean) => { canEdit = value; },
    setWrite: (value: typeof write) => { write = value; },
    setRecover: (value: typeof recover) => { recover = value; }, setRead: (value: typeof read) => { read = value; } };
}

test('write retry respects the exact deadline, locks edits, snapshots nested input and sends one original request per burst', async t => {
  const f = setup(t); await f.editor.load();
  f.editor.edit({ reason: '元の理由', features: { products: true } });
  f.setWrite(async b => { b.features.products = false; b.reason = 'adapterによる変更'; throw limited('2'); });
  await f.editor.save(); const original = structuredClone(f.writes[0]), draft = f.editor.getSnapshot().draft!;
  assert.equal(f.editor.getSnapshot().status, 'rate-limited'); assert.equal(f.editor.getSnapshot().retryAt, performance.now() + 2000);
  f.editor.edit({ reason: '待機中に変更', features: { products: false } });
  assert.equal(f.editor.getSnapshot().draft, draft);
  // Even references obtained before/after the request cannot change its retained body.
  draft.features.products = false; draft.reason = '参照経由で変更'; f.resource.version = '9';
  await Promise.all([f.editor.save(), f.editor.save(), f.editor.confirm()]); assert.equal(f.writes.length, 1);
  f.advance(1999); await f.editor.save(); assert.equal(f.writes.length, 1);
  f.advance(1); assert.equal(f.editor.getSnapshot().retryAt, undefined); assert.equal(f.writes.length, 1);
  let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; });
  f.setWrite(async () => { await gate; return { status: 200, data: f.resource }; });
  const burst = [f.editor.save(), f.editor.save(), f.editor.save()];
  assert.equal(f.writes.length, 2); assert.deepEqual(f.writes[1], original);
  finish(); await Promise.all(burst); assert.equal(f.editor.getSnapshot().status, 'saved');
  f.editor.edit({ reason: '次の要求', features: { products: false } }); await f.editor.save();
  assert.notEqual(f.writes[2].key, original.key);
});

test('repeated 429 renews the delay and retained key; retry checks current mutation authority without discarding the request', async t => {
  const f = setup(t); await f.editor.load(); await f.editor.save();
  const original = structuredClone(f.writes[0]); f.advance(2000);
  f.setWrite(async () => { throw limited('3'); }); await f.editor.save();
  assert.equal(f.editor.getSnapshot().retryAt, performance.now() + 3000); assert.deepEqual(f.writes[1], original);
  f.advance(2999); await f.editor.save(); assert.equal(f.writes.length, 2);
  f.advance(1); f.allow(false); await f.editor.save(); assert.equal(f.writes.length, 2);
  assert.equal(f.editor.getSnapshot().status, 'rate-limited');
  f.allow(true); f.setWrite(async () => ({ status: 200, data: f.resource })); await f.editor.save();
  assert.deepEqual(f.writes[2], original); assert.equal(f.editor.getSnapshot().status, 'saved');
});

test('missing and invalid Retry-After use five seconds; header metadata never enters the wire body', async t => {
  const f = setup(t, false); await f.editor.load();
  for (const header of [undefined, null, '', '-1', '+1', '1.5', 'NaN', 'Infinity', '1e3', ' 1', '1 ', '1\n', 'Wed, 21 Oct 2026 07:28:00 GMT']) {
    const e = limited(header); assert.equal('retryAfter' in e.body, false);
    f.setWrite(async () => { throw e; }); await f.editor.save();
    const count = f.writes.length; assert.equal(f.editor.getSnapshot().retryAt, performance.now() + 5000);
    f.advance(4999); await f.editor.save(); assert.equal(f.writes.length, count);
    f.advance(1); f.setWrite(async () => ({ status: 200, data: f.resource })); await f.editor.save();
    assert.equal(f.writes.length, count + 1); f.editor.edit({ reason: '次の要求', features: { products: true } });
  }
});

test('zero/leading-zero seconds are accepted; large and overflowing values cannot make a retry early', async t => {
  const f = setup(t); await f.editor.load();
  f.setWrite(async () => { throw limited('0002'); }); await f.editor.save();
  assert.equal(f.editor.getSnapshot().retryAt, performance.now() + 2000); f.advance(2000);
  f.setWrite(async () => { throw limited('0'); }); await f.editor.save();
  assert.equal(f.editor.getSnapshot().retryAt, undefined);
  f.setWrite(async () => { throw limited('2147484'); }); await f.editor.save();
  const count = f.writes.length;
  f.advance(2147483647); await f.editor.save(); assert.equal(f.writes.length, count);
  f.advance(352); await f.editor.save(); assert.equal(f.writes.length, count);
  f.advance(1); assert.equal(f.editor.getSnapshot().retryAt, undefined); assert.equal(f.writes.length, count);
});

for (const value of ['9007199254740993', '9'.repeat(400)]) test(`overflowing ${value.length}-digit Retry-After remains blocked without timer overflow`, async t => {
  const f = setup(t); await f.editor.load();
  const setTimer = t.mock.method(globalThis, 'setTimeout');
  f.setWrite(async () => { throw limited(value); }); await f.editor.save();
  assert.equal(f.editor.getSnapshot().retryAt, Infinity); assert.equal(setTimer.mock.callCount(), 0);
  f.advance(5000); await f.editor.save(); assert.equal(f.writes.length, 1);
});

test('unmount cancels the UI timer, remount retains the deadline, and expiry publishes once without sending', async t => {
  const f = setup(t, false); await f.editor.load();
  const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
  let updates = 0; const listener = () => { updates++; };
  const offA = f.editor.subscribe(listener), offB = f.editor.subscribe(() => {});
  await f.editor.save(); const deadline = f.editor.getSnapshot().retryAt;
  assert.equal(setTimer.mock.callCount(), 1);
  offA(); offB(); const updatesBefore = updates;
  f.advance(1000); assert.equal(updates, updatesBefore); assert.ok(clearTimer.mock.callCount() > 0);
  const offC = f.editor.subscribe(listener); assert.equal(f.editor.getSnapshot().retryAt, deadline);
  f.advance(1000); assert.equal(updates, updatesBefore + 1); assert.equal(f.writes.length, 1);
  offC(); const before = updates; f.advance(10000); assert.equal(updates, before);
  assert.equal(f.editor.getSnapshot().status, 'rate-limited');
  // Expiry while no form is mounted is reconciled on the next subscription.
  await f.editor.save(); const offD = f.editor.subscribe(listener); offD();
  f.advance(2000); assert.notEqual(f.editor.getSnapshot().retryAt, undefined);
  const offE = f.editor.subscribe(listener); assert.equal(f.editor.getSnapshot().retryAt, undefined); offE();
  assert.equal(f.writes.length, 2);
});

for (const outcome of ['202', 'network', '503'] as const) test(`retry followed by ${outcome} keeps the first key and enters result confirmation`, async t => {
  const f = setup(t); await f.editor.load(); await f.editor.save(); f.advance(2000);
  f.setWrite(async () => {
    if (outcome === 'network') throw new TypeError('connection lost');
    if (outcome === '503') throw new ManagementReadError(503, { code: 'DEPENDENCY_UNAVAILABLE', message: '', request_id: 'unavailable', retryable: true });
    return pending;
  });
  await f.editor.save(); assert.equal(f.editor.getSnapshot().status, 'pending'); assert.deepEqual(f.writes[1], f.writes[0]);
  await f.editor.save(); assert.equal(f.writes.length, 2); await f.editor.confirm();
  assert.deepEqual(f.queries, [f.writes[0].key]); assert.equal(f.editor.getSnapshot().status, 'saved');
});

for (const phase of ['recover', 'read'] as const) test(`429 during confirm ${phase} keeps pending and throttles queries with the original key`, async t => {
  const f = setup(t); await f.editor.load(); f.setWrite(async () => pending); await f.editor.save();
  if (phase === 'recover') f.setRecover(async () => { throw limited('2'); });
  else f.setRead(async () => { throw limited('2'); });
  await f.editor.confirm(); assert.equal(f.editor.getSnapshot().status, 'pending');
  assert.equal(f.editor.getSnapshot().retryAt, performance.now() + 2000);
  await Promise.all([f.editor.confirm(), f.editor.confirm(), f.editor.save()]); assert.equal(f.queries.length, 1); assert.equal(f.writes.length, 1);
  f.advance(1999); await f.editor.confirm(); assert.equal(f.queries.length, 1);
  f.advance(1); assert.equal(f.queries.length, 1);
  f.setRecover(async () => ({ status: 'SUCCEEDED', resource: { resource_type: 'shop', resource_id: f.resource.id, query_path: '/shop', version: '1' }, checked_at: '2026-12-01T00:00:00Z' }));
  f.setRead(async () => f.resource);
  await Promise.all([f.editor.confirm(), f.editor.confirm()]);
  assert.deepEqual(f.queries, [f.writes[0].key, f.writes[0].key]); assert.equal(f.editor.getSnapshot().status, 'saved');
});

test('a normal input refusal after retry still allows a corrected new request with a new key', async t => {
  const f = setup(t); await f.editor.load(); await f.editor.save(); f.advance(2000);
  f.setWrite(async () => { throw new ManagementReadError(422, { code: 'VALIDATION_ERROR', message: '理由を確認', request_id: 'validation', retryable: false }); });
  await f.editor.save(); assert.equal(f.editor.getSnapshot().status, 'error');
  f.editor.edit({ reason: '修正した理由', features: { products: false } });
  f.setWrite(async () => ({ status: 200, data: f.resource })); await f.editor.save();
  assert.notEqual(f.writes[2].key, f.writes[0].key); assert.equal(f.writes[2].body.reason, '修正した理由');
});

for (const operation of ['save', 'confirm'] as const) test(`${operation}: wall-clock jumps and early timers cannot shorten a 60-second monotonic wait`, async t => {
  const f = setup(t, false); await f.editor.load();
  f.setWrite(async () => { if (operation === 'save') throw limited('60'); return pending; });
  f.setRecover(async () => { throw limited('60'); });
  await f.editor.save(); if (operation === 'confirm') await f.editor.confirm();
  const original = structuredClone(f.writes[0]), deadline = f.editor.getSnapshot().retryAt;
  const retry = () => operation === 'save' ? f.editor.save() : f.editor.confirm();
  const calls = () => operation === 'save' ? f.writes.length : f.queries.length;
  f.setWall(Date.now() + 61000); await retry(); assert.equal(calls(), 1);
  // Remount and timer delivery do not prove elapsed time. This also models a clock paused during sleep.
  const off = f.editor.subscribe(() => {}); f.tick(60000);
  assert.equal(f.editor.getSnapshot().retryAt, deadline); await retry(); assert.equal(calls(), 1);
  off(); f.setWall(-86400000000); f.elapse(59999);
  await Promise.all([retry(), retry(), f.editor.save()]); assert.equal(calls(), 1);
  const offAgain = f.editor.subscribe(() => {}); t.after(offAgain);
  assert.equal(f.editor.getSnapshot().retryAt, deadline);
  f.elapse(1); // The callback is deliberately delayed: controller calls must still recognize expiry.
  assert.equal(calls(), 1); assert.notEqual(f.editor.getSnapshot().retryAt, undefined);
  f.setWrite(async () => ({ status: 200, data: f.resource }));
  f.setRecover(async () => ({ status: 'SUCCEEDED', resource: { resource_type: 'shop', resource_id: f.resource.id,
    query_path: '/shop', version: '1' }, checked_at: '2026-12-01T00:00:00Z' }));
  await Promise.all([retry(), retry(), retry()]);
  assert.equal(calls(), 2); assert.equal(f.editor.getSnapshot().status, 'saved');
  if (operation === 'save') assert.deepEqual(f.writes, [original, original]);
  else { assert.equal(f.writes.length, 1); assert.deepEqual(f.queries, [original.key, original.key]); }
});

async function reading(t: TestContext, phase: 'load' | 'refreshConflict', subscribe = true) {
  const f = setup(t, subscribe);
  if (phase === 'refreshConflict') {
    await f.editor.load();
    f.editor.edit({ reason: '保持する下書き', features: { products: false } });
    f.setWrite(async () => { throw new ManagementReadError(409, { code: 'VERSION_CONFLICT', message: '競合', request_id: 'conflict', retryable: false }); });
    await f.editor.save();
  }
  const baseline = f.reads.length, writes = f.writes.length;
  const original = f.editor.getSnapshot();
  const uuid = t.mock.method(crypto, 'randomUUID');
  return { ...f, retry: () => f.editor[phase](), calls: () => f.reads.length - baseline,
    preserved: () => {
      const state = f.editor.getSnapshot();
      assert.equal(state.status, phase === 'load' ? 'idle' : 'conflict');
      assert.equal(state.resource, original.resource); assert.equal(state.draft, original.draft);
      assert.deepEqual(state.fields, original.fields);
      assert.equal(f.writes.length, writes); assert.equal(f.queries.length, 0); assert.equal(uuid.mock.callCount(), 0);
      if (phase === 'load') { assert.equal(state.loading, false); assert.ok(state.loadError); }
    } };
}

for (const phase of ['load', 'refreshConflict'] as const) {
  test(`${phase}: 30s deadline blocks direct/burst GET, expiry never sends, manual retry coalesces and preserves the base`, async t => {
    const f = await reading(t, phase);
    f.setRead(async () => { throw limited('30'); });
    await f.retry(); f.preserved();
    assert.equal(f.editor.getSnapshot().retryAt, performance.now() + 30000);
    assert.match(f.editor.getSnapshot().message, /待機中/);
    assert.doesNotMatch(f.editor.getSnapshot().message, /元の本文|元のキー/);
    await Promise.all([f.retry(), f.retry(), f.editor.load(), f.editor.confirm(), f.editor.save()]);
    assert.equal(f.calls(), 1);
    f.advance(29999); await f.retry(); assert.equal(f.calls(), 1); f.preserved();
    f.advance(1); assert.equal(f.calls(), 1); assert.equal(f.editor.getSnapshot().retryAt, undefined);
    assert.match(f.editor.getSnapshot().message, /待機時間が終了/);
    await f.editor.load({ automatic: true }); assert.equal(f.calls(), 1);
    let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; });
    f.setRead(async () => { await gate; return { ...f.resource, version: '2' }; });
    const burst = [f.retry(), f.retry(), f.retry()]; assert.equal(f.calls(), 2);
    finish(); await Promise.all(burst);
    if (phase === 'refreshConflict') {
      f.preserved(); assert.equal(f.editor.getSnapshot().latest?.version, '2');
      const draft = f.editor.getSnapshot().draft;
      f.editor.acceptLatestVersion();
      assert.equal(f.editor.getSnapshot().resource?.version, '2'); assert.equal(f.editor.getSnapshot().draft, draft);
    } else { assert.equal(f.editor.getSnapshot().resource?.version, '2'); assert.equal(f.editor.getSnapshot().loadError, undefined); }
  });

  test(`${phase}: repeated 429 renews its deadline; invalid/missing headers wait 5s and zero is manual`, async t => {
    const f = await reading(t, phase);
    for (const header of ['30', '7', undefined, null, '', '-1', '+1', '1.5', 'NaN', 'Infinity', '1e3', ' 1', '1 ', '1\n', 'Wed, 21 Oct 2026 07:28:00 GMT', '0002', '0']) {
      f.setRead(async () => { throw limited(header); }); await f.retry();
      const count = f.calls(), ms = header === '30' ? 30000 : header === '7' ? 7000 : header === '0002' ? 2000 : header === '0' ? 0 : 5000;
      f.preserved();
      if (ms) {
        assert.equal(f.editor.getSnapshot().retryAt, performance.now() + ms);
        await f.retry(); assert.equal(f.calls(), count);
        f.advance(ms - 1); await f.retry(); assert.equal(f.calls(), count); f.advance(1);
      } else assert.equal(f.editor.getSnapshot().retryAt, undefined);
      assert.equal(f.calls(), count);
    }
  });

  test(`${phase}: huge headers cannot overflow the timer or release early`, async t => {
    const f = await reading(t, phase);
    f.setRead(async () => { throw limited('2147484'); }); await f.retry();
    f.advance(2147483647); await f.retry(); assert.equal(f.calls(), 1);
    f.advance(352); await f.retry(); assert.equal(f.calls(), 1);
    f.advance(1); assert.equal(f.calls(), 1);
    f.setRead(async () => { throw limited('9007199254740993'); }); await f.retry();
    assert.equal(f.editor.getSnapshot().retryAt, Infinity); f.advance(30000); await f.retry(); assert.equal(f.calls(), 2);
  });

  test(`${phase}: a 400-digit header stays blocked without scheduling an overflowing timer`, async t => {
    const f = await reading(t, phase);
    const setTimer = t.mock.method(globalThis, 'setTimeout');
    f.setRead(async () => { throw limited('9'.repeat(400)); }); await f.retry();
    assert.equal(f.editor.getSnapshot().retryAt, Infinity); assert.equal(setTimer.mock.callCount(), 0);
    f.advance(30000); await f.retry(); assert.equal(f.calls(), 1); f.preserved();
  });

  test(`${phase}: wall-clock changes, early/late timers and subscription restart cannot shorten the wait`, async t => {
    const f = await reading(t, phase, false);
    const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
    let updates = 0; const off = f.editor.subscribe(() => { updates++; });
    f.setRead(async () => { throw limited('30'); }); await f.retry();
    const deadline = f.editor.getSnapshot().retryAt;
    assert.equal(setTimer.mock.callCount(), 1);
    f.setWall(Date.now() + 864000000); f.tick(30000);
    assert.equal(f.editor.getSnapshot().retryAt, deadline); await f.retry(); assert.equal(f.calls(), 1);
    assert.equal(setTimer.mock.callCount(), 2, 'early callback reschedules remaining monotonic time');
    off(); const before = updates; assert.ok(clearTimer.mock.callCount() > 0);
    f.advance(10000); assert.equal(updates, before);
    const offAgain = f.editor.subscribe(() => { updates++; }); assert.equal(f.editor.getSnapshot().retryAt, deadline);
    offAgain(); f.setWall(-86400000000); f.elapse(19999);
    await f.editor.load({ automatic: true }); await f.retry(); assert.equal(f.calls(), 1); f.preserved();
    f.elapse(1); assert.equal(f.calls(), 1); assert.equal(f.editor.getSnapshot().retryAt, deadline);
    const offExpired = f.editor.subscribe(() => { updates++; }); offExpired();
    assert.equal(f.editor.getSnapshot().retryAt, undefined); assert.equal(f.calls(), 1);
    await f.editor.load({ automatic: true }); assert.equal(f.calls(), 1);
    // No subscribers: the next 429 expires without a timer, then a direct call must still proceed.
    await f.retry(); assert.equal(f.calls(), 2); f.elapse(30000);
    assert.notEqual(f.editor.getSnapshot().retryAt, undefined);
    f.setRead(async () => ({ ...f.resource, version: '2' })); await Promise.all([f.retry(), f.retry()]);
    assert.equal(f.calls(), 3);
  });

  test(`${phase}: 403/404/503 and network read errors retain their existing recovery behavior`, async t => {
    const f = await reading(t, phase);
    for (const [status, code] of [[403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [503, 'DEPENDENCY_UNAVAILABLE']] as const) {
      f.setRead(async () => { throw new ManagementReadError(status, { code, message: code, request_id: 'other-read', retryable: status === 503 }); });
      const count = f.calls(); await f.retry(); await f.retry(); assert.equal(f.calls(), count + 2);
      assert.equal(f.editor.getSnapshot().retryAt, undefined); assert.equal(f.editor.getSnapshot().readRetry, undefined); f.preserved();
    }
    f.setRead(async () => { throw new TypeError('offline'); }); await f.retry(); f.preserved();
    if (phase === 'load') {
      f.setRead(async () => f.resource); await f.editor.load({ automatic: true });
      assert.equal(f.editor.getSnapshot().resource?.version, '1');
    }
  });
}

test('a throttled conflict refresh invalidates a previously fetched latest without adopting it', async t => {
  const f = await reading(t, 'refreshConflict');
  f.setRead(async () => ({ ...f.resource, version: '2' })); await f.retry();
  assert.equal(f.editor.getSnapshot().latest?.version, '2'); f.preserved();
  f.setRead(async () => { throw limited('30'); }); await f.retry();
  assert.equal(f.editor.getSnapshot().latest, undefined); f.editor.acceptLatestVersion(); f.preserved();
  assert.doesNotMatch(f.editor.getSnapshot().message, /取得しました/);
  f.advance(30000); f.setRead(async () => ({ ...f.resource, version: '3' })); await f.retry();
  f.preserved(); assert.equal(f.editor.getSnapshot().latest?.version, '3');
  f.editor.acceptLatestVersion(); assert.equal(f.editor.getSnapshot().resource?.version, '3');
});
