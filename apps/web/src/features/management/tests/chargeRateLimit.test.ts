import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagementReadError } from '../adapter';
import { chargeSetup } from './chargeSupport';
import { chargeDeadline, retrySeconds } from '../chargeModel';
const limited = (header?: string | null) => new ManagementReadError(429, { code: 'RATE_LIMITED', message: 'wait', request_id: 'charge-rate', retryable: true }, header);

for (const operation of ['prepareCharge', 'completeCharge', 'cancelUnreceivedCharge'] as const) test(`${operation}: original DTO/key, 29999/30000ms boundary, no automatic POST and one concurrent retry`, async t => {
  const f = chargeSetup(t), c = f.controller;
  if (operation !== 'prepareCharge') await f.prepare();
  if (operation === 'completeCharge') await f.receive();
  const adapter = f.fixture.adapter, original = adapter[operation], calls: { body: unknown; key: string }[] = [];
  let reject = true;
  if (operation === 'prepareCharge') {
    adapter.prepareCharge = async (e, b, k) => { calls.push({ body: structuredClone(b), key: k }); if (reject) throw limited('30'); return (original as typeof adapter.prepareCharge)(e, b, k); };
    await f.prepare();
  } else if (operation === 'completeCharge') {
    adapter.completeCharge = async (e, id, b, k) => { calls.push({ body: structuredClone(b), key: k }); if (reject) throw limited('30'); return (original as typeof adapter.completeCharge)(e, id, b, k); }; await c.complete();
  } else {
    adapter.cancelUnreceivedCharge = async (e, id, b, k) => { calls.push({ body: structuredClone(b), key: k }); if (reject) throw limited('30'); return (original as typeof adapter.cancelUnreceivedCharge)(e, id, b, k); }; await c.cancel('未受領');
  }
  const snapshot = c.getSnapshot(), record = f.recovery.records()[0];
  assert.equal(snapshot.retryAt, f.now() + 30000);
  await Promise.all([c.retryOriginal(), c.complete(), c.cancel('changed'), c.prepare(), c.confirm(), c.refresh(), c.list()]); assert.equal(calls.length, 1);
  f.advance(29999); await c.retryOriginal(); assert.equal(calls.length, 1);
  assert.equal(c.getSnapshot().cash, snapshot.cash); assert.equal(c.getSnapshot().charge, snapshot.charge);
  f.advance(1); assert.equal(calls.length, 1); assert.equal(c.getSnapshot().retryAt, undefined);
  reject = false; await Promise.all([c.retryOriginal(), c.retryOriginal(), c.retryOriginal()]);
  assert.equal(calls.length, 2); assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[1].key, record.key);
});

for (const operation of ['resolveQrToken', 'getCharge', 'getMyTransactionResultByKey', 'listCharges', 'getTransaction'] as const) test(`${operation}: read paths retain the wait and never issue a write`, async t => {
  const f = chargeSetup(t), c = f.controller;
  if (operation !== 'resolveQrToken' && operation !== 'listCharges') await f.prepare();
  if (operation === 'getTransaction') { await f.receive(); await c.complete(); }
  if (operation === 'getMyTransactionResultByKey') { await f.receive(); f.fixture.setScenario('lost-response'); await c.complete(); }
  if (operation === 'resolveQrToken') c.edit(await f.fixture.issueFixtureToken('00000001-0000-4000-8000-000000000001'), '1000');
  let calls = 0;
  const adapter = f.fixture.adapter;
  const original = adapter[operation];
  // Each route is made to fail before its fixture implementation executes.
  (adapter as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[operation] = async () => { calls++; throw limited('30'); };
  const read = () => operation === 'resolveQrToken' ? c.resolve() : operation === 'getCharge' ? c.refresh() : operation === 'getMyTransactionResultByKey' ? c.confirm() : operation === 'listCharges' ? c.list() : c.transaction();
  const writes = f.fixture.inspect().writes;
  await read(); const deadline = c.getSnapshot().retryAt;
  assert.equal(deadline, f.now() + 30000); await Promise.all([read(), read(), c.retryOriginal()]); assert.equal(calls, 1);
  f.advance(29999); await read(); assert.equal(calls, 1); assert.equal(f.fixture.inspect().writes, writes);
  // Deliberately delay timer delivery; controller must use its monotonic deadline itself.
  f.elapse(1); assert.equal(calls, 1);
  await read(); assert.equal(calls, 2); assert.equal(c.getSnapshot().retryAt, f.now() + 30000);
  (adapter as unknown as Record<string, unknown>)[operation] = original;
});

test('wall-clock jumps, early timers, unsubscribe/remount and repeated 429 never shorten a read wait', async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare();
  let calls = 0; f.fixture.adapter.getCharge = async () => { calls++; throw limited('30'); };
  const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
  const off = c.subscribe(() => {}); await c.refresh(); const deadline = c.getSnapshot().retryAt;
  f.wall(Date.now() + 864000000); f.tick(30000); await c.refresh(); assert.equal(calls, 1); assert.equal(c.getSnapshot().retryAt, deadline);
  off(); assert.ok(clearTimer.mock.callCount() > 0); assert.ok(setTimer.mock.callCount() >= 2);
  f.wall(-86400000000); f.elapse(29999); const offAgain = c.subscribe(() => {}); t.after(offAgain);
  await c.refresh(); assert.equal(calls, 1); f.elapse(1); await c.refresh(); assert.equal(calls, 2);
  assert.equal(c.getSnapshot().retryAt, f.now() + 30000);
});

test('reload restarts the full Retry-After on a new monotonic timeline, not a saved performance timestamp', async t => {
  const f = chargeSetup(t, false); await f.prepare(); f.fixture.adapter.getCharge = async () => { throw limited('30'); };
  await f.controller.refresh(); f.elapse(10000); f.leases[0].release();
  const restored = f.build(); assert.equal(restored.getSnapshot().retryAt, f.now() + 30000);
  await restored.load(); assert.equal(f.fixture.inspect().writes, 1);
});

test('invalid/missing, zero, long and overflowing Retry-After preserve the existing safe parsing rules', () => {
  for (const value of [undefined, null, '', '-1', '+1', '1.5', '1e3', 'NaN', 'Infinity', ' 1', '1 ', '1\n', 'Wed, 21 Oct 2026 07:28:00 GMT']) assert.equal(retrySeconds(value), '5');
  assert.equal(chargeDeadline(retrySeconds(), 10000), 15000);
  assert.equal(chargeDeadline(retrySeconds('0'), 10000), 10000);
  assert.equal(chargeDeadline(retrySeconds('0002'), 10000), 12000);
  assert.equal(chargeDeadline('2147484', 10000), 2147494000);
  assert.equal(chargeDeadline('9007199254740993', 10000), Infinity);
  assert.equal(chargeDeadline('9'.repeat(400), 10000), Infinity);
});

test('actual read controller retains the 5s fallback, zero and long/infinite waits without timer overflow or automatic GET', async t => {
  const f = chargeSetup(t), c = f.controller; let header: string | undefined = undefined, calls = 0;
  f.fixture.adapter.listCharges = async () => { calls++; throw limited(header); };
  await c.list(); assert.equal(c.getSnapshot().retryAt, f.now() + 5000);
  f.advance(4999); await c.list(); assert.equal(calls, 1); f.advance(1); assert.equal(calls, 1);
  header = '0'; await c.list(); assert.equal(calls, 2); assert.equal(c.getSnapshot().retryAt, undefined);
  header = '2147484'; await c.list(); const count = calls;
  f.advance(2147483647); await c.list(); assert.equal(calls, count);
  f.advance(352); await c.list(); assert.equal(calls, count); f.advance(1); assert.equal(calls, count);
  header = '9'.repeat(400); await c.list(); assert.equal(c.getSnapshot().retryAt, Infinity);
  f.advance(30000); await c.list(); assert.equal(calls, count + 1);
});

test('a second POST 429 renews its delay without changing the original confirmation/key', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); const c = f.controller, original = f.fixture.adapter.completeCharge;
  const sent: { key: string; body: unknown }[] = []; let header: string | undefined = '30';
  f.fixture.adapter.completeCharge = async (e, id, b, key) => { sent.push({ key, body: structuredClone(b) }); if (header) throw limited(header); return original(e, id, b, key); };
  await c.complete(); f.advance(30000); header = '7'; await c.retryOriginal();
  assert.equal(c.getSnapshot().retryAt, f.now() + 7000); assert.deepEqual(sent[0], sent[1]);
  f.advance(6999); await c.retryOriginal(); assert.equal(sent.length, 2); f.advance(1); assert.equal(sent.length, 2);
  header = undefined; await c.retryOriginal(); assert.equal(sent.length, 3); assert.deepEqual(sent[1], sent[2]); assert.equal(c.getSnapshot().status, 'succeeded');
});

test('another tab renewing the same Retry-After value cannot be erased by the old timer or bypassed by an already open controller', async t => {
  const f = chargeSetup(t), stale = f.build(); let calls = 0;
  f.fixture.adapter.listCharges = async () => { calls++; throw limited('30'); };
  await f.controller.list(); f.advance(10000); f.recovery.setWait('00000001-0000-4000-8000-000000000001', '30');
  await stale.list(); assert.equal(calls, 1);
  f.advance(20000); assert.equal(f.controller.getSnapshot().retryAt, f.now() + 30000);
  f.advance(29999); await f.controller.list(); assert.equal(calls, 1);
  f.advance(1); assert.equal(calls, 1); await f.controller.list(); assert.equal(calls, 2);
});
