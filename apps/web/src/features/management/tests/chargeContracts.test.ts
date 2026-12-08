import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagementReadError } from '../adapter';
import { formatYen } from '../model';
import { validChargeAmount } from '../chargeModel';
import { createChargeRecovery } from '../chargeRecovery';
import { eventIds } from '../fixtures';
import { chargeSetup, memoryStorage } from './chargeSupport';

test('money input is canonical, exact up to 30 digits and has no business cap', () => {
  for (const input of [1000, 0, null, undefined, true, {}, []]) assert.equal(validChargeAmount(input), false);
  for (const input of ['0', '-1', '+1', '01', '1.0', '1e3', '1,000', ' 1', '1 ', 'NaN', 'Infinity', '１', '1'.repeat(31)]) assert.equal(validChargeAmount(input), false, input);
  for (const input of ['1', '1000', '9007199254740993', '9'.repeat(30)]) assert.equal(validChargeAmount(input), true);
  assert.equal(formatYen('9007199254740993'), '9,007,199,254,740,993円');
});

test('pending worker rechecks the current CHARGE permission, including a change to correction-only', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); f.fixture.setScenario('pending'); await f.controller.complete();
  f.access.authority = { accountId: f.access.authority.accountId, ownedEventIds: [], grants: [{ grant_id: 'grant', event_id: eventIds[0], account_id: f.access.authority.accountId,
    active: true, version: '2', checked_at: new Date().toISOString(), scope: { role: 'EVENT_OPERATOR', permissions: ['CORRECT_CASH'] } }] };
  await f.fixture.settlePending(); await f.controller.confirm();
  assert.equal(f.fixture.inspect().transactions.length, 0); assert.equal(f.controller.getSnapshot().rejected, true);
  assert.equal(f.controller.getSnapshot().cash, 'received');
});

test('correction-only authority permits unreceived cancellation but never new receipt or charge completion', async t => {
  const f = chargeSetup(t); await f.prepare();
  f.access.authority = { accountId: f.access.authority.accountId, ownedEventIds: [], grants: [{ grant_id: 'grant', event_id: eventIds[0], account_id: f.access.authority.accountId,
    active: true, version: '2', checked_at: new Date().toISOString(), scope: { role: 'EVENT_OPERATOR', permissions: ['CORRECT_CASH'] } }] };
  f.controller.review(true); await f.controller.observeCash('received'); assert.equal(f.controller.getSnapshot().cash, 'unreceived');
  await f.controller.cancel('現在の訂正管理権限で未受領取消'); assert.equal(f.controller.getSnapshot().status, 'cancelled');
});

test('fixture rejects JSON numbers and missing confirmation rather than coercing them to valid money', async t => {
  const f = chargeSetup(t), token = await f.fixture.issueFixtureToken(eventIds[0]);
  await assert.rejects(f.fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: 1000 as unknown as string }, 'bad-number'), e => e instanceof ManagementReadError && e.status === 422);
  const charge = await f.fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'good-string');
  await assert.rejects(f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: '1', amount: '1000', cash_received_confirmed: false as true }, 'false-confirmation'), e => e instanceof ManagementReadError && e.status === 422);
  assert.equal(f.fixture.inspect().transactions.length, 0);
});

test('CURRENT is blocked by revision while received-cash completion and successful-key replay remain RECOVERY', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); f.access.currentRevision = false;
  await f.controller.complete(); assert.equal(f.controller.getSnapshot().status, 'succeeded');
  const token = await f.fixture.issueFixtureToken(eventIds[0]);
  await assert.rejects(f.fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'new-current'), e => e instanceof ManagementReadError && e.body.code === 'CLIENT_UPDATE_REQUIRED' && 'update_hint' in e.body);
  assert.equal(f.fixture.inspect().transactions.length, 1);
});

test('recovery is isolated by actor and rejects corrupt/foreign/secret-bearing records without deleting them', () => {
  const storage = memoryStorage(), a = createChargeRecovery('actor-a', storage, () => true), b = createChargeRecovery('actor-b', storage);
  a.put({ id: 'record', actorId: 'actor-a', eventId: eventIds[0], operation: 'completeCharge', key: 'original-key', chargeId: 'charge', phase: 'pending' });
  assert.equal(a.records().length, 1); assert.deepEqual(b.records(), []);
  const original = storage.getItem('fespay:m04:v1:actor-a')!;
  for (const value of ['broken', '{"records":[],"waits":{},"token":"secret"}', original.replace('actor-a', 'actor-b'), original.replace('"key":"original-key",', '')]) {
    storage.setItem('fespay:m04:v1:actor-a', value); assert.throws(() => a.records()); assert.equal(storage.getItem('fespay:m04:v1:actor-a'), value);
  }
});

test('storage failures prevent POST before any physical cash workflow is begun', async t => {
  const f = chargeSetup(t); const broken = f.build(eventIds[0], { ...memoryStorage(), getItem() { return null; }, setItem() { throw new Error('quota'); } });
  const token = await f.fixture.issueFixtureToken(eventIds[0]); broken.edit(token, '1000'); await broken.resolve(); await broken.prepare();
  assert.equal(f.fixture.inspect().writes, 0); assert.ok(broken.getSnapshot().storageError); assert.equal(broken.getSnapshot().locked, true);
});

test('duplicated tabs and other event controllers cannot start a second cash workflow for the same actor', async t => {
  const f = chargeSetup(t, false); await f.prepare(); const clone = memoryStorage(); for (const [k, v] of f.storage.data) clone.setItem(k, v);
  const duplicate = f.build(eventIds[0], clone); await duplicate.load(); duplicate.review(true); await duplicate.observeCash('received');
  assert.equal(duplicate.getSnapshot().cash, 'unknown'); assert.equal(f.fixture.inspect().writes, 1);
  const other = f.build(eventIds[1]); const token = await f.fixture.issueFixtureToken(eventIds[1]); other.edit(token, '1000'); await other.resolve(); await other.prepare();
  assert.equal(f.fixture.inspect().writes, 1);
});

test('fixture validates QR purpose, event, consumed state and the exact 60s boundary without putting secrets in resources', async t => {
  const f = chargeSetup(t); const a = f.fixture.adapter;
  const wrongPurpose = await f.fixture.issueFixtureToken(eventIds[0], 'PAYMENT_B');
  await assert.rejects(a.resolveQrToken({ event_id: eventIds[0], purpose: 'RECEPTION_IDENTITY', token: wrongPurpose }), ManagementReadError);
  const token = await f.fixture.issueFixtureToken(eventIds[0]);
  await assert.rejects(a.resolveQrToken({ event_id: eventIds[1], purpose: 'RECEPTION_IDENTITY', token }), ManagementReadError);
  const qr = await a.resolveQrToken({ event_id: eventIds[0], purpose: 'RECEPTION_IDENTITY', token });
  const prepared = await a.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'prepare-key');
  assert.equal(prepared.status, 'PREPARED'); assert.ok(!JSON.stringify(prepared).includes(token));
  await assert.rejects(a.resolveQrToken({ event_id: eventIds[0], purpose: 'RECEPTION_IDENTITY', token }), e => e instanceof ManagementReadError && e.body.code === 'TOKEN_CONSUMED');
  const expiring = await f.fixture.issueFixtureToken(eventIds[0]); f.server(Date.parse(qr.expires_at));
  await assert.rejects(a.resolveQrToken({ event_id: eventIds[0], purpose: 'RECEPTION_IDENTITY', token: expiring }), e => e instanceof ManagementReadError && e.body.code === 'TOKEN_EXPIRED');
});

test('fixture hashes actor/event/operation/path/body; replays ignore stale version but never change the original amount', async t => {
  const f = chargeSetup(t), a = f.fixture.adapter; const token = await f.fixture.issueFixtureToken(eventIds[0]);
  const prepared = await a.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'prepare-key');
  const body = { expected_version: prepared.version, amount: '1000', cash_received_confirmed: true as const };
  const results = await Promise.allSettled([a.completeCharge(eventIds[0], prepared.charge_id, body, 'complete-key'), a.completeCharge(eventIds[0], prepared.charge_id, body, 'complete-key')]);
  assert.ok(results.some(r => r.status === 'fulfilled')); const success = await a.completeCharge(eventIds[0], prepared.charge_id, body, 'complete-key');
  assert.equal(success.status, 'SUCCEEDED'); assert.equal(f.fixture.inspect().transactions.length, 1);
  await assert.rejects(a.completeCharge(eventIds[0], prepared.charge_id, { ...body, amount: '700' }, 'complete-key'), e => e instanceof ManagementReadError && e.body.code === 'IDEMPOTENCY_CONFLICT');
  await assert.rejects(a.completeCharge(eventIds[0], prepared.charge_id, body, 'other-key'), ManagementReadError);
  assert.equal(f.fixture.inspect().transactions.length, 1);
  const replay = await a.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'prepare-key'); assert.equal(replay.status, 'SUCCEEDED');
});
