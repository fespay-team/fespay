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
  const writes: { body: Body; key: string }[] = [], queries: string[] = [];
  const editor = createManagementSection<Resource, Omit<Body, 'expected_version'>, Body>({
    eventId: resource.event_id, resourceType: 'shop', canEdit: () => canEdit, resourceId: r => r.id,
    initialDraft: { reason: '元の理由', features: { products: true } }, draft: () => ({ reason: '', features: { products: true } }),
    body: d => ({ ...d, expected_version: resource.version }),
    write: async (body, key) => { writes.push({ body: structuredClone(body), key }); return write(body); },
    recover: async key => { queries.push(key); return recover(); }, read: () => read(),
  });
  let updates = 0;
  if (subscribe) t.after(editor.subscribe(() => { updates++; }));
  return { editor, resource, writes, queries, updates: () => updates,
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
