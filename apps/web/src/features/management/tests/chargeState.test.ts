import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagementReadError } from '../adapter';
import { eventIds } from '../fixtures';
import { chargeSetup } from './chargeSupport';
import type { ChargeResult } from '../chargeContracts';

test('prepare never credits; explicit receipt and matching fixed amount complete once; edits and cancellation cannot change received cash', async t => {
  const f = chargeSetup(t); await f.prepare('9007199254740993');
  const c = f.controller, base = c.getSnapshot().charge!;
  assert.equal(c.getSnapshot().status, 'prepared'); assert.equal(f.fixture.inspect().transactions.length, 0);
  assert.deepEqual(f.fixture.inspect().balances, {});
  await c.complete(); assert.equal(f.fixture.inspect().writes, 1);
  c.edit('other-token', '700'); assert.equal(c.getSnapshot().amount, '9007199254740993');
  await f.receive(); await c.observeCash('unreceived'); assert.equal(c.getSnapshot().cash, 'received');
  await c.cancel('wrong cancellation'); assert.equal(f.fixture.inspect().writes, 1);
  await Promise.all([c.complete(), c.complete(), c.cancel('parallel cancellation')]);
  assert.equal(f.fixture.inspect().writes, 2); assert.equal(f.fixture.inspect().transactions.length, 1);
  assert.equal(c.getSnapshot().status, 'succeeded');
  assert.equal(Object.values(f.fixture.inspect().balances)[0], '9007199254740993');
  assert.equal(c.getSnapshot().charge?.target.account_id, base.target.account_id);
  await c.transaction(); assert.equal(c.getSnapshot().transaction?.amount, '9007199254740993');
  assert.equal(f.recovery.records().length, 0); assert.equal(c.getSnapshot().locked, false);
});

test('unreceived cancellation changes no balance and requires a reason; receipt/cancel races are serialized', async t => {
  const f = chargeSetup(t); await f.prepare(); const c = f.controller;
  await c.cancel(' '); assert.equal(f.fixture.inspect().writes, 1);
  c.review(true);
  await Promise.all([c.observeCash('received'), c.cancel('racing cancel')]);
  assert.equal(c.getSnapshot().cash, 'received'); assert.equal(f.fixture.inspect().writes, 1);
});

test('an unreceived prepared charge can be cancelled manually, then a new visitor can be processed', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.controller.cancel('現金は受領していません');
  assert.equal(f.controller.getSnapshot().status, 'cancelled'); assert.equal(f.fixture.inspect().transactions.length, 0);
  assert.deepEqual(f.fixture.inspect().balances, {});
  f.controller.another(); assert.equal(f.controller.getSnapshot().status, 'input'); assert.equal(f.controller.getSnapshot().token, '');
});

for (const operation of ['prepare', 'complete', 'cancel'] as const) test(`${operation}: response lost after commit recovers by the original key without replaying POST`, async t => {
  const f = chargeSetup(t), c = f.controller;
  if (operation !== 'prepare') await f.prepare();
  if (operation === 'complete') await f.receive();
  f.fixture.setScenario('lost-response');
  if (operation === 'prepare') await f.prepare();
  else if (operation === 'complete') await c.complete(); else await c.cancel('未受領');
  const writes = f.fixture.inspect().writes;
  assert.equal(c.getSnapshot().status, 'checking'); assert.equal(c.getSnapshot().locked, true);
  await Promise.all([c.prepare(), c.complete(), c.cancel('no'), c.retryOriginal()]); assert.equal(f.fixture.inspect().writes, writes);
  await c.confirm();
  assert.equal(c.getSnapshot().status, operation === 'prepare' ? 'prepared' : operation === 'complete' ? 'succeeded' : 'cancelled');
  assert.equal(f.fixture.inspect().writes, writes); assert.equal(f.fixture.inspect().transactions.length, operation === 'complete' ? 1 : 0);
});

test('pending result GETs are read-only; the independent fixture worker settles and polling never sends a POST', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); f.fixture.setScenario('pending'); await f.controller.complete();
  const before = f.fixture.inspect();
  await f.controller.confirm(); await f.controller.confirm();
  assert.equal(f.fixture.inspect().transactions.length, 0); assert.equal(f.fixture.inspect().writes, before.writes);
  assert.equal(f.controller.getSnapshot().cash, 'received');
  await f.fixture.settlePending(); await f.controller.confirm();
  assert.equal(f.controller.getSnapshot().status, 'succeeded'); assert.equal(f.fixture.inspect().transactions.length, 1);
  assert.equal(f.fixture.inspect().writes, before.writes);
});

test('UNKNOWN and a matching PREPARED GET are never proof of rejection or nonreceipt', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); f.fixture.setScenario('unknown'); await f.controller.complete();
  await f.controller.confirm(); await f.controller.refresh();
  assert.equal(f.controller.getSnapshot().status, 'checking'); assert.equal(f.controller.getSnapshot().cash, 'received');
  assert.equal(f.controller.getSnapshot().charge?.status, 'PREPARED');
  assert.doesNotMatch(f.controller.getSnapshot().message, /残高はまだ増えていません/);
  f.controller.another(); await f.controller.cancel('must not cancel'); await f.controller.complete();
  assert.equal(f.fixture.inspect().writes, 2); assert.equal(f.recovery.records()[0].operation, 'completeCharge');
});

test('10s timeout permits original-key GET; a delayed old POST reply cannot overwrite the next visitor', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive();
  const original = f.fixture.adapter.completeCharge;
  let committed!: () => void, release!: () => void;
  const ready = new Promise<void>(r => { committed = r; }), gate = new Promise<void>(r => { release = r; });
  f.fixture.adapter.completeCharge = async (...args) => { const result = await original(...args); committed(); await gate; return result; };
  const pending = f.controller.complete(); await ready;
  f.advance(9999); assert.equal(f.controller.getSnapshot().busy, true);
  f.advance(1); assert.equal(f.controller.getSnapshot().busy, false); assert.equal(f.controller.getSnapshot().status, 'checking');
  await f.controller.confirm(); assert.equal(f.controller.getSnapshot().status, 'succeeded');
  f.controller.another(); await f.prepare('700'); const current = f.controller.getSnapshot().charge;
  release(); await pending;
  assert.equal(f.controller.getSnapshot().charge, current); assert.equal(current?.amount, '700');
  assert.equal(f.fixture.inspect().transactions.length, 1); assert.equal(Object.values(f.fixture.inspect().balances)[0], '1000');
});

test('unmount and background stop automatic GETs without losing the request; remount only resumes GET', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); f.fixture.setScenario('unknown'); await f.controller.complete();
  // Restore the metadata into a fresh page/controller; its POST body is deliberately absent.
  f.leases[0].release(); let foreground = true;
  const c = f.build(eventIds[0], f.storage, () => foreground);
  const off = c.subscribe(() => {}); off();
  const before = f.fixture.inspect(); f.advance(10000); await Promise.resolve(); assert.equal(f.fixture.inspect().resultReads, before.resultReads);
  const offAgain = c.subscribe(() => {}); t.after(offAgain); foreground = false;
  f.advance(2000); await Promise.resolve(); assert.equal(f.fixture.inspect().resultReads, before.resultReads);
  foreground = true; c.revalidate(); f.advance(2000);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(f.fixture.inspect().resultReads, before.resultReads + 1); assert.equal(f.fixture.inspect().writes, before.writes);
  assert.equal(c.getSnapshot().cash, 'unknown');
});

test('malformed final-result DTOs cannot authorize acknowledgement, clear cash or create a new request', async t => {
  const f = chargeSetup(t); f.fixture.setScenario('unknown'); await f.prepare();
  const record = f.recovery.records()[0];
  for (const malformed of [
    { status: 'REJECTED', checked_at: new Date().toISOString() },
    { status: 'REJECTED', rejection: { code: '', message: 'bad' }, checked_at: new Date().toISOString() },
    { status: 'SUCCEEDED', resource: null, transaction: null, checked_at: new Date().toISOString() },
    { status: 'UNKNOWN', transaction: {}, checked_at: new Date().toISOString() },
  ]) {
    f.fixture.adapter.getMyTransactionResultByKey = async () => malformed as ChargeResult;
    await f.controller.confirm(); await f.controller.acknowledgeRejection(); await f.controller.prepare();
    assert.equal(f.controller.getSnapshot().rejected, false); assert.equal(f.recovery.records()[0].key, record.key);
    assert.equal(f.fixture.inspect().writes, 1);
  }
});

test('a malformed committed Charge response remains unresolved until the canonical result is fetched', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); f.fixture.setScenario('lost-response'); await f.controller.complete();
  const original = f.fixture.adapter.getCharge;
  f.fixture.adapter.getCharge = async (...args) => ({ ...await original(...args), amount: '700' });
  await f.controller.confirm(); assert.equal(f.controller.getSnapshot().status, 'checking'); assert.equal(f.controller.getSnapshot().cash, 'received');
  assert.equal(f.recovery.records().length, 1); assert.equal(f.fixture.inspect().transactions.length, 1);
  f.fixture.adapter.getCharge = original; await f.controller.confirm(); assert.equal(f.controller.getSnapshot().status, 'succeeded');
});

test('an additional transaction GET failure never rewrites an already verified charge as failed', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); await f.controller.complete();
  const canonical = f.controller.getSnapshot().charge;
  f.fixture.setScenario('read-error'); await f.controller.transaction();
  assert.equal(f.controller.getSnapshot().status, 'succeeded'); assert.equal(f.controller.getSnapshot().charge, canonical);
  assert.match(f.controller.getSnapshot().message, /成立確認は維持/);
});

test('cancellation winning the race blocks receipt/complete and leaves the wallet untouched', async t => {
  const f = chargeSetup(t); await f.prepare(); f.controller.review(true);
  await Promise.all([f.controller.cancel('未受領'), f.controller.observeCash('received'), f.controller.complete()]);
  assert.equal(f.controller.getSnapshot().status, 'cancelled'); assert.equal(f.fixture.inspect().writes, 2);
  assert.equal(f.fixture.inspect().transactions.length, 0); assert.deepEqual(f.fixture.inspect().balances, {});
});

test('reload stores only recovery metadata, starts with unknown cash and never reconstructs a POST', async t => {
  const f = chargeSetup(t, false); const token = await f.prepare(); await f.receive();
  const raw = [...f.storage.data.values()].join();
  assert.ok(!raw.includes(token)); assert.ok(!raw.includes('1000')); assert.ok(!raw.includes('デモ来場者')); assert.ok(!raw.includes('cash_received'));
  f.leases[0].release(); const restored = f.build(); await restored.load();
  assert.equal(restored.getSnapshot().cash, 'unknown'); assert.equal(restored.getSnapshot().status, 'prepared');
  await restored.complete(); await restored.cancel('cannot infer unreceived'); assert.equal(f.fixture.inspect().writes, 1);
  restored.review(true); await restored.observeCash('unreceived'); await restored.cancel('再確認して未受領');
  assert.equal(restored.getSnapshot().status, 'cancelled');
});

test('reload of a committed unknown completion uses GET and preserves the original transaction', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); f.fixture.setScenario('lost-response'); await f.controller.complete();
  const transaction = f.fixture.inspect().transactions[0]; f.leases[0].release();
  const restored = f.build(); await restored.load();
  assert.equal(restored.getSnapshot().status, 'succeeded'); assert.equal(restored.getSnapshot().charge?.status, 'SUCCEEDED');
  assert.equal((restored.getSnapshot().charge as { transaction_id: string }).transaction_id, transaction.transaction_id);
  assert.equal(f.fixture.inspect().writes, 2);
});

test('closing the source tab releases its lease but a previously open tab cannot replace its unresolved original key', async t => {
  const f = chargeSetup(t, false), stale = f.build();
  const token = await f.fixture.issueFixtureToken(eventIds[0]); f.controller.edit(token, '1000'); await f.controller.resolve();
  f.fixture.setScenario('unknown'); await f.controller.prepare(); const original = f.recovery.records()[0]; f.leases[0].release();
  stale.edit(await f.fixture.issueFixtureToken(eventIds[0]), '700'); await stale.resolve(); await stale.prepare();
  assert.equal(f.fixture.inspect().writes, 1); assert.equal(f.recovery.records()[0].key, original.key);
  assert.equal(stale.getSnapshot().cash, 'unknown'); assert.equal(stale.getSnapshot().canRetry, false);
  await stale.confirm(); assert.match(stale.getSnapshot().message, /結果不明/);
  stale.another(); await stale.cancel('not proof'); assert.equal(f.fixture.inspect().writes, 1);
  const serialized = JSON.stringify([...f.storage.data.values()]);
  assert.ok(!serialized.includes(token)); assert.ok(!serialized.includes('identity_token')); assert.ok(!serialized.includes('cash_received'));
});

test('a stale prepared tab must adopt a later completion key after lease release before it can change cash or issue a new command', async t => {
  const f = chargeSetup(t, false); await f.prepare(); const stale = f.build();
  await f.receive(); f.fixture.setScenario('lost-response'); await f.controller.complete(); const original = f.recovery.records()[0];
  f.leases[0].release(); await stale.refresh();
  assert.equal(stale.getSnapshot().pendingOperation, 'completeCharge'); assert.equal(stale.getSnapshot().cash, 'unknown');
  await stale.complete(); await stale.cancel('stale'); assert.equal(f.fixture.inspect().writes, 2);
  assert.equal(f.recovery.records()[0].key, original.key);
  await stale.confirm(); assert.equal(stale.getSnapshot().status, 'succeeded'); assert.equal(f.fixture.inspect().transactions.length, 1);
});

test('a final rejection does not clear received cash or allow a new request; current version is read without automatic adoption', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); f.fixture.setScenario('conflict'); await f.controller.complete();
  const record = f.recovery.records()[0]; await f.controller.confirm();
  assert.equal(f.controller.getSnapshot().rejected, true); assert.equal(f.controller.getSnapshot().cash, 'received');
  assert.equal(f.controller.getSnapshot().charge?.version, '2'); await f.controller.acknowledgeRejection(); f.controller.another();
  await f.controller.complete(); assert.equal(f.fixture.inspect().writes, 2); assert.equal(f.recovery.records()[0].key, record.key);
});

test('unreceived final prepare rejection requires explicit acknowledgement before a new QR request', async t => {
  const f = chargeSetup(t); f.fixture.setScenario('closed'); await f.prepare(); await f.controller.confirm();
  assert.equal(f.controller.getSnapshot().rejected, true); assert.equal(f.controller.getSnapshot().locked, true);
  await f.controller.acknowledgeRejection(); assert.equal(f.controller.getSnapshot().locked, false);
  f.fixture.setScenario('normal'); await f.prepare(); assert.equal(f.controller.getSnapshot().status, 'prepared');
});

test('reload of a rejected preparation requires explicit nonreceipt before acknowledgement; UNKNOWN never allows that shortcut', async t => {
  const f = chargeSetup(t, false); f.fixture.setScenario('closed'); await f.prepare(); f.leases[0].release();
  const c = f.build(); await c.load(); assert.equal(c.getSnapshot().rejected, true); assert.equal(c.getSnapshot().cash, 'unknown');
  await c.acknowledgeRejection(); assert.equal(f.recovery.records().length, 1);
  await c.confirmRejectedUnreceived(); assert.equal(c.getSnapshot().cash, 'unreceived'); await c.acknowledgeRejection(); assert.equal(f.recovery.records().length, 0);
  f.fixture.setScenario('normal'); c.edit(await f.fixture.issueFixtureToken(eventIds[0]), '1000'); await c.resolve();
  f.fixture.setScenario('unknown'); await c.prepare(); f.leases[1].release();
  const unknown = f.build(); await unknown.load(); await unknown.confirmRejectedUnreceived(); await unknown.acknowledgeRejection();
  assert.equal(unknown.getSnapshot().cash, 'unknown'); assert.equal(f.recovery.records().length, 1);
});

test('a permanently rejected duplicate can finish only after explicitly acknowledging the same preparation already succeeded', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); const charge = f.controller.getSnapshot().charge!;
  const success = await f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { amount: charge.amount, expected_version: charge.version, cash_received_confirmed: true }, 'other-completion-key');
  await f.controller.complete(); await f.controller.confirm();
  assert.equal(f.controller.getSnapshot().rejected, true); assert.equal(f.controller.getSnapshot().locked, true);
  assert.equal(f.controller.getSnapshot().charge?.status, 'SUCCEEDED');
  await f.controller.acknowledgeRejection(); assert.equal(f.controller.getSnapshot().status, 'succeeded'); assert.equal(f.controller.getSnapshot().locked, false);
  assert.equal((f.controller.getSnapshot().charge as { transaction_id: string }).transaction_id, (success as { transaction_id: string }).transaction_id);
  assert.equal(f.fixture.inspect().transactions.length, 1);
});

test('403 removes personal data, stops polling and retains recovery; lost MFA stops mutation but permits result reads', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive();
  f.access.businessMfa = false; await f.controller.complete(); assert.equal(f.fixture.inspect().writes, 1);
  await f.controller.refresh(); assert.equal(f.controller.getSnapshot().charge?.status, 'PREPARED');
  f.access.businessMfa = true; f.controller.review(true); f.fixture.setScenario('lost-response'); await f.controller.complete();
  f.fixture.setScenario('forbidden'); await f.controller.confirm();
  assert.equal(f.controller.getSnapshot().charge, undefined); assert.equal(f.controller.getSnapshot().target, undefined);
  const queries = f.fixture.inspect().resultReads; f.advance(10000); await Promise.resolve(); assert.equal(f.fixture.inspect().resultReads, queries);
  assert.equal(f.recovery.records().length, 1);
  f.fixture.setScenario('normal'); await f.controller.confirm(); assert.equal(f.controller.getSnapshot().status, 'succeeded');
});

test('tampered result scope and late old replies cannot replace a verified charge or credit twice', async t => {
  const f = chargeSetup(t); await f.prepare(); await f.receive(); f.fixture.setScenario('lost-response'); await f.controller.complete();
  const original = f.fixture.adapter.getMyTransactionResultByKey;
  f.fixture.adapter.getMyTransactionResultByKey = async () => ({ status: 'SUCCEEDED', resource: { resource_type: 'charge', resource_id: 'other', query_path: '/v1/events/other/charges/other' }, checked_at: new Date().toISOString() });
  await f.controller.confirm(); assert.equal(f.controller.getSnapshot().status, 'checking'); assert.equal(f.fixture.inspect().transactions.length, 1);
  f.fixture.adapter.getMyTransactionResultByKey = original; await f.controller.confirm(); assert.equal(f.controller.getSnapshot().status, 'succeeded');
});

test('actor changes cannot send or render the previous actor data, and event journals cannot be reused', async t => {
  const f = chargeSetup(t); await f.prepare(); f.access.authority = { ...f.access.authority, accountId: 'different-actor' };
  f.controller.revalidate(); assert.equal(f.controller.getSnapshot().charge, undefined);
  await f.controller.cancel('no'); await f.controller.complete(); assert.equal(f.fixture.inspect().writes, 1);
  const other = f.build(eventIds[1]); await other.load(); assert.equal(other.getSnapshot().charge, undefined);
});
