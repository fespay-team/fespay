import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagementReadError } from '../adapter';
import { eventIds, suspensions, checkedAt } from '../fixtures';
import { chargeSetup } from './chargeSupport';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReceptionChargePage } from '../pages/ReceptionCharge';
import { events } from '../fixtures';
import type { ChargeActor } from '../chargeWorkspace';
import type { ChargeController } from '../chargeState';

function render(f: ReturnType<typeof chargeSetup>, c: ChargeController) {
  const actor: ChargeActor = { fixture: f.fixture, access: () => f.access, controller: () => c, getSnapshot: () => ({ locked: c.getSnapshot().locked }),
    subscribe: c.subscribe, revalidate: c.revalidate, setScenario: f.fixture.setScenario, dispose: c.suspend };
  return renderToStaticMarkup(createElement(ReceptionChargePage, { event: events[0], actor }));
}
async function restoredCancellation(f: ReturnType<typeof chargeSetup>) {
  await f.prepare(); f.fixture.setScenario('conflict'); await f.controller.cancel('未受領'); f.leases[0].release();
  const c = f.build(); await c.load(); return c;
}

test('an imported stale result lookup releases its query lease after UNKNOWN and cannot block the source next visitor', async t => {
  const f = chargeSetup(t, false), a = f.controller; await f.prepare(); await f.receive();
  f.fixture.setScenario('lost-response'); await a.complete(); const b = f.build(), original = f.recovery.records()[0];
  await a.confirm(); assert.equal(f.recovery.records().length, 0); assert.equal(a.getSnapshot().status, 'succeeded');
  f.fixture.adapter.getMyTransactionResultByKey = async () => ({ status: 'UNKNOWN', checked_at: f.fixture.serverTime() });
  await b.confirm(); assert.equal(b.getSnapshot().pendingOperation, original.operation); assert.equal(b.getSnapshot().cash, 'unknown');
  assert.equal(f.leases[1].held(), false); assert.equal(f.recovery.records().length, 0);
  a.another(); f.fixture.setScenario('normal'); await f.prepare('700'); await f.receive(); await a.complete();
  assert.equal(a.getSnapshot().status, 'succeeded'); assert.equal(f.fixture.inspect().transactions.length, 2);
});

for (const failure of ['UNKNOWN', '404', '429', 'network', 'storage'] as const) test(`imported query ${failure} releases transient ownership, retains the old record and never adopts the next visitor`, async t => {
  const f = chargeSetup(t, false), a = f.controller; await f.prepare(); await f.receive(); f.fixture.setScenario('lost-response'); await a.complete();
  const b = f.build(), old = f.recovery.records()[0]; await a.confirm();
  let reads = 0; const keys = f.storage.keys;
  f.fixture.adapter.getMyTransactionResultByKey = async () => {
    reads++; if (failure === 'UNKNOWN' || (failure === '429' && reads > 1)) return { status: 'UNKNOWN', checked_at: checkedAt };
    if (failure === 'network') throw new TypeError('offline');
    throw new ManagementReadError(failure === '429' ? 429 : 404, { code: failure === '429' ? 'RATE_LIMITED' : 'RESOURCE_NOT_FOUND', message: 'fixture', request_id: 'review', retryable: false }, '30');
  };
  if (failure === 'storage') f.storage.keys = () => { throw new Error('storage'); };
  await b.confirm(); f.storage.keys = keys; if (failure === 'storage') b.revalidate();
  assert.equal(f.leases[1].held(), false); assert.equal(b.getSnapshot().recoveryRecord?.key, old.key);
  const before = reads, off = b.subscribe(() => {}); t.after(off); f.advance(29999); await Promise.resolve(); assert.equal(reads, before);
  f.advance(1); if (failure === 'storage') b.revalidate();
  a.another(); f.fixture.setScenario('normal'); await f.prepare('700'); const current = f.recovery.records()[0];
  await b.confirm(); assert.equal(b.getSnapshot().recoveryRecord?.key, old.key); assert.equal(f.recovery.records()[0].key, current.key);
  assert.equal(f.leases[0].held(), true); assert.equal(f.leases[1].held(), false);
  await f.receive(); await a.complete(); assert.equal(a.getSnapshot().status, 'succeeded');
});

test('a restored attached query releases its temporary lease, while physical receipt and a write keep exclusive ownership', async t => {
  const f = chargeSetup(t, false); await f.prepare(); f.leases[0].release(); const c = f.build();
  await c.load(); assert.equal(c.getSnapshot().cash, 'unknown'); assert.equal(f.leases[1].held(), false);
  c.review(true); await c.observeCash('received'); assert.equal(f.leases[1].held(), true);
  const other = f.build(); await other.confirm(); assert.equal(f.leases[1].held(), true); assert.equal(f.leases[2].held(), false);
  f.fixture.setScenario('unknown'); await c.complete(); await c.confirm(); assert.equal(c.getSnapshot().cash, 'received'); assert.equal(f.leases[1].held(), true);
});

test('a detached successful lookup resolves only its local reference and cannot erase a new visitor journal', async t => {
  const f = chargeSetup(t, false), a = f.controller; await f.prepare(); await f.receive();
  f.fixture.setScenario('lost-response'); await a.complete(); const b = f.build(); await a.confirm();
  b.revalidate(); assert.equal(b.getSnapshot().queryOnly, true);
  a.another(); f.fixture.setScenario('normal'); await f.prepare('700'); const current = f.recovery.records()[0];
  await b.confirm(); assert.equal(b.getSnapshot().status, 'succeeded'); assert.equal(b.getSnapshot().recoveryRecord, undefined);
  assert.deepEqual(f.recovery.records(), [current]); assert.equal(f.leases[1].held(), false); assert.equal(f.leases[0].held(), true);
  await f.receive(); await a.complete(); assert.equal(f.fixture.inspect().transactions.length, 2);
});

const stop = () => ({ ...suspensions.find(s => s.scope === 'EVENT')!, event_id: eventIds[0] });
const money = (f: ReturnType<typeof chargeSetup>) => { const data = f.fixture.inspect(); return { charges: data.charges, transactions: data.transactions, balances: data.balances }; };

test('stop after preparation rejects completion, preserves received cash and permits only lookup, not immediate cancellation', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); const before = money(f);
  f.fixture.setSuspensions([stop()]); await f.controller.complete(); await f.controller.confirm();
  assert.deepEqual(money(f), before); assert.equal(f.controller.getSnapshot().rejected, true); assert.equal(f.controller.getSnapshot().cash, 'received');
  const writes = f.fixture.inspect().writes; await f.controller.cancel('not permitted after receipt'); assert.equal(f.fixture.inspect().writes, writes);
  assert.match(f.controller.getSnapshot().message, /管理者/);
});

for (const operation of ['prepare', 'complete'] as const) test(`stop during pending ${operation} is rechecked at fixture commit without financial effects`, async t => {
  const f = chargeSetup(t, false);
  if (operation === 'complete') { await f.prepare(); await f.receive(); }
  const before = money(f); f.fixture.setScenario('pending');
  if (operation === 'prepare') await f.prepare(); else await f.controller.complete();
  f.fixture.setSuspensions([stop()]); await f.fixture.settlePending(); await f.controller.confirm();
  assert.deepEqual(money(f), before); assert.equal(f.controller.getSnapshot().rejected, true);
  if (operation === 'complete') assert.equal(f.controller.getSnapshot().cash, 'received');
});

test('stop never hides established results or credits a replay twice; SHOP and other-event suspensions do not block a new charge', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); const record = f.recovery.records()[0], charge = f.controller.getSnapshot().charge!;
  const complete = f.fixture.adapter.completeCharge; let completionKey = '';
  f.fixture.adapter.completeCharge = (...args) => { completionKey = args[3]; return complete(...args); };
  await f.controller.complete(); const before = money(f);
  f.fixture.setSuspensions([stop()]);
  const result = await f.fixture.adapter.getCharge(eventIds[0], charge.charge_id); assert.equal(result.status, 'SUCCEEDED');
  // The known prepare key must remain readable even after EVENT suspension.
  assert.equal((await f.fixture.adapter.getMyTransactionResultByKey(eventIds[0], 'prepareCharge', record.key!)).status, 'SUCCEEDED');
  await f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: charge.version, amount: charge.amount, cash_received_confirmed: true }, completionKey);
  assert.deepEqual(money(f), before);
  f.fixture.setSuspensions(suspensions); f.controller.another(); await f.prepare(); await f.receive(); await f.controller.complete();
  assert.equal(f.fixture.inspect().transactions.length, before.transactions.length + 1);
});

test('unreceived cancellation remains possible during EVENT suspension, and a lifted stop permits a freshly approved preparation', async t => {
  const f = chargeSetup(t, false); await f.prepare(); f.fixture.setSuspensions([stop()]); await f.controller.cancel('未受領の安全な取消');
  assert.equal(f.controller.getSnapshot().status, 'cancelled'); assert.equal(f.fixture.inspect().transactions.length, 0);
  const token = await f.fixture.issueFixtureToken(eventIds[0]);
  await assert.rejects(f.fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'stopped-key'), e => e instanceof ManagementReadError && e.body.code === 'INVALID_STATE');
  f.fixture.setSuspensions([]);
  await assert.rejects(f.fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'stopped-key'), ManagementReadError);
  const charge = await f.fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'new-approved-key');
  assert.equal(charge.status, 'PREPARED');
});

test('the seeded EVENT emergency suspension rejects Minato preparation without adding a charge or wallet credit', async t => {
  const f = chargeSetup(t, false), token = await f.fixture.issueFixtureToken(eventIds[1]);
  await assert.rejects(f.fixture.adapter.prepareCharge(eventIds[1], { identity_token: token, amount: '1000' }, 'stopped'), e => e instanceof ManagementReadError && e.status === 409);
  assert.equal(f.fixture.inspect().charges.length, 0); assert.equal(f.fixture.inspect().transactions.length, 0); assert.deepEqual(f.fixture.inspect().balances, {});
});

test('restored final rejected unreceived cancellation can explicitly confirm nonreceipt and return to the latest same preparation', async t => {
  const f = chargeSetup(t, false); await f.prepare(); const charge = f.controller.getSnapshot().charge!;
  f.fixture.setScenario('conflict'); await f.controller.cancel('未受領'); f.leases[0].release();
  const c = f.build(); await c.load(); assert.equal(c.getSnapshot().rejected, true); assert.equal(c.getSnapshot().cash, 'unknown');
  assert.equal(c.getSnapshot().charge?.status, 'PREPARED'); assert.equal(c.getSnapshot().charge?.version, '2');
  await c.confirmRejectedUnreceived(); assert.equal(c.getSnapshot().cash, 'unreceived'); await c.acknowledgeRejection();
  assert.equal(c.getSnapshot().status, 'prepared'); assert.equal(c.getSnapshot().pendingOperation, undefined);
  assert.equal(c.getSnapshot().charge?.charge_id, charge.charge_id); assert.equal(c.getSnapshot().charge?.amount, charge.amount);
  assert.deepEqual(c.getSnapshot().charge?.target, charge.target); assert.equal(f.fixture.inspect().writes, 2);
  f.fixture.setScenario('normal'); await c.cancel('最終拒否と未受領を確認後の明示取消'); assert.equal(c.getSnapshot().status, 'cancelled');
});

test('restored cancellation UI exposes only the explicit final-rejection confirmation, then latest-version preparation', async t => {
  const f = chargeSetup(t, false), c = await restoredCancellation(f);
  assert.match(render(f, c), /現金未受領を明示確認（最終拒否済み）/); assert.equal(c.getSnapshot().canConfirmRejectedUnreceived, true);
  assert.equal(f.leases[1].held(), false); await c.confirmRejectedUnreceived(); assert.equal(f.leases[1].held(), true);
  assert.match(render(f, c), /最終拒否と未受領を確認して続ける/); await c.acknowledgeRejection();
  assert.equal(c.getSnapshot().charge?.version, '2'); assert.equal(c.getSnapshot().status, 'prepared');
  assert.doesNotMatch(render(f, c), /現金未受領を明示確認（最終拒否済み）/); assert.equal(f.fixture.inspect().writes, 2);
});

for (const invalid of ['UNKNOWN', 'PENDING', 'canonical-failed', 'received', 'complete-rejected', 'revoked', 'actor', 'event', 'stale', 'waiting', 'mfa'] as const)
test(`rejected cancellation confirmation rejects ${invalid} in both controller and UI without a POST or cash downgrade`, async t => {
  const f = chargeSetup(t, false); let c: ChargeController;
  if (invalid === 'complete-rejected') {
    await f.prepare(); await f.receive(); f.fixture.setScenario('conflict'); await f.controller.complete(); f.leases[0].release(); c = f.build(); await c.load();
  } else {
    c = await restoredCancellation(f);
    if (invalid === 'UNKNOWN' || invalid === 'PENDING') {
      // Recreate without the previous final-result proof.
      f.fixture.adapter.getMyTransactionResultByKey = async () => ({ status: invalid, checked_at: checkedAt }); c = f.build(); await c.load();
    } else if (invalid === 'canonical-failed') {
      f.fixture.adapter.getCharge = async () => { throw new ManagementReadError(503, { code: 'DEPENDENCY_UNAVAILABLE', message: 'fixture', request_id: 'review', retryable: true }); };
      c = f.build(); await c.load();
    } else if (invalid === 'received') {
      f.fixture.setScenario('normal'); await c.confirmRejectedUnreceived(); await c.acknowledgeRejection(); c.review(true); await c.observeCash('received');
      f.fixture.setScenario('conflict'); await c.complete(); await c.confirm();
    } else if (invalid === 'revoked') f.access.authority = { ...f.access.authority, ownedEventIds: [], grants: [] };
    else if (invalid === 'actor') f.access.authority = { ...f.access.authority, accountId: 'other' };
    else if (invalid === 'event') f.access.authority = { ...f.access.authority, ownedEventIds: [eventIds[1]], grants: [] };
    else if (invalid === 'mfa') f.access.businessMfa = false;
    else if (invalid === 'stale') {
      const record = f.recovery.records()[0]; f.storage.setItem(`fespay:m04:v1:${record.actorId}`, JSON.stringify({ records: [{ ...record, id: 'new-record', key: 'new-key' }], waits: {} }));
    } else if (invalid === 'waiting') f.recovery.addWait(eventIds[0], '30');
  }
  c.revalidate(); const before = c.getSnapshot().cash, records = f.recovery.records(), writes = f.fixture.inspect().writes;
  await c.confirmRejectedUnreceived(); await c.acknowledgeRejection();
  assert.equal(c.getSnapshot().cash, before); assert.equal(f.fixture.inspect().writes, writes); assert.deepEqual(f.recovery.records(), records);
  assert.equal(c.getSnapshot().canConfirmRejectedUnreceived, false); assert.doesNotMatch(render(f, c), /現金未受領を明示確認（最終拒否済み）/);
});

for (const failure of ['UNKNOWN', 'PENDING', 'canonical-failed'] as const) test(`a later ${failure} lookup invalidates earlier cancellation recovery proof`, async t => {
  const f = chargeSetup(t, false), c = await restoredCancellation(f);
  assert.equal(c.getSnapshot().canConfirmRejectedUnreceived, true);
  if (failure === 'canonical-failed') f.fixture.adapter.getCharge = async () => { throw new TypeError('network'); };
  else f.fixture.adapter.getMyTransactionResultByKey = async () => ({ status: failure, checked_at: checkedAt });
  await c.confirm(); assert.equal(c.getSnapshot().canConfirmRejectedUnreceived, false);
  await c.confirmRejectedUnreceived(); await c.acknowledgeRejection();
  assert.equal(c.getSnapshot().cash, 'unknown'); assert.equal(c.getSnapshot().canConfirmRejectedUnreceived, false);
  assert.doesNotMatch(render(f, c), /現金未受領を明示確認（最終拒否済み）/);
  assert.equal(f.fixture.inspect().writes, 2);
});

for (const failure of ['lock', 'storage', 'canonical', 'event', 'charge-id', 'revoked', 'waiting'] as const) test(`explicit cancellation recovery rechecks ${failure} at the confirmation boundary`, async t => {
  const f = chargeSetup(t, false), c = await restoredCancellation(f), before = f.recovery.records();
  const get = f.fixture.adapter.getCharge;
  if (failure === 'lock') { const lease = f.pool(f.access.authority.accountId); await lease.claim(); t.after(() => lease.release()); }
  else if (failure === 'storage') f.storage.keys = () => { throw new Error('storage'); };
  else f.fixture.adapter.getCharge = async (...args) => {
    if (failure === 'canonical') throw new TypeError('network');
    const charge = await get(...args);
    if (failure === 'revoked') f.access.authority = { ...f.access.authority, ownedEventIds: [], grants: [] };
    if (failure === 'waiting') f.recovery.addWait(eventIds[0], '30');
    return { ...charge, ...(failure === 'event' ? { event_id: eventIds[1] } : {}), ...(failure === 'charge-id' ? { charge_id: 'other-charge' } : {}) };
  };
  await c.confirmRejectedUnreceived(); await c.acknowledgeRejection();
  assert.equal(c.getSnapshot().cash, 'unknown'); assert.equal(f.leases[1].held(), false);
  assert.deepEqual(f.recovery.records(), before); assert.equal(f.fixture.inspect().writes, 2);
});

test('cancel recovery checks a fresh canonical state and permission again before recording physical nonreceipt', async t => {
  const f = chargeSetup(t, false), c = await restoredCancellation(f), charge = c.getSnapshot().charge!;
  await f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: charge.version, amount: charge.amount, cash_received_confirmed: true }, 'other-device');
  await c.confirmRejectedUnreceived(); assert.equal(c.getSnapshot().cash, 'unknown'); assert.equal(c.getSnapshot().charge?.status, 'SUCCEEDED');
  assert.equal(c.getSnapshot().canConfirmRejectedUnreceived, false); assert.equal(f.fixture.inspect().transactions.length, 1);
});
