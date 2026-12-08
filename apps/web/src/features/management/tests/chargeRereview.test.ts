import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagementReadError } from '../adapter';
import { checkedAt, eventIds } from '../fixtures';
import { chargeSetup, memoryStorage } from './chargeSupport';
import { createChargeWorkspace } from '../chargeWorkspace';
import { createSettingsWorkspace } from '../settingsState';
import { guideDraft, settingsDraft, updateGuideBody, updateSettingsBody } from '../settingsModel';
import { createChargeFixture } from '../chargeFixture';
import { events } from '../fixtures';
import type { Charge } from '../chargeContracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReceptionChargePage } from '../pages/ReceptionCharge';
import type { ChargeActor } from '../chargeWorkspace';

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function screen(f: ReturnType<typeof chargeSetup>, c = f.controller) {
  const actor: ChargeActor = { fixture: f.fixture, access: () => f.access, controller: () => c, getSnapshot: () => ({ locked: c.getSnapshot().locked }),
    subscribe: c.subscribe, revalidate: c.revalidate, setScenario: f.fixture.setScenario, dispose: c.suspend };
  return renderToStaticMarkup(createElement(ReceptionChargePage, { event: events[0], actor }));
}
async function remoteCancel(f: ReturnType<typeof chargeSetup>) {
  const charge = f.fixture.inspect().charges[0];
  return f.fixture.adapter.cancelUnreceivedCharge(charge.event_id, charge.charge_id, { expected_version: charge.version, cash_not_received_confirmed: true, reason: '別端末の操作を模擬' }, crypto.randomUUID());
}

test('R1 received cash and a canonical unreceived cancellation cannot finish reception', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); const c = f.controller, charge = c.getSnapshot().charge!, record = f.recovery.records()[0];
  await f.fixture.adapter.cancelUnreceivedCharge(eventIds[0], charge.charge_id, { expected_version: charge.version, cash_not_received_confirmed: true, reason: '別端末の取消' }, 'remote-cancel');
  await c.refresh(); c.another();
  assert.deepEqual(f.recovery.records(), [record]); assert.equal(c.getSnapshot().cash, 'received');
  assert.equal(c.getSnapshot().charge?.status, 'CANCELLED'); assert.equal(c.getSnapshot().locked, true);
});

test('R2 reconnect rereads the canonical charge before allowing physical receipt', async t => {
  const f = chargeSetup(t, false); await f.prepare(); const c = f.controller, charge = c.getSnapshot().charge!;
  f.access.online = false; c.revalidate();
  f.access.online = true;
  await f.fixture.adapter.cancelUnreceivedCharge(eventIds[0], charge.charge_id, { expected_version: charge.version, cash_not_received_confirmed: true, reason: '別端末' }, 'remote-cancel');
  const reads = f.fixture.inspect().resourceReads;
  await c.revalidate(); c.review(true); await c.observeCash('received');
  assert.equal(f.fixture.inspect().resourceReads, reads + 1); assert.equal(c.getSnapshot().charge?.status, 'CANCELLED'); assert.notEqual(c.getSnapshot().cash, 'received');
});

test('R3 an accepted completion settles while its client is offline and GET only observes it', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); f.fixture.setScenario('pending'); await f.controller.complete();
  const record = f.recovery.records()[0]; f.access.online = false; await f.fixture.settlePending(); f.access.online = true;
  const result = await f.fixture.adapter.getMyTransactionResultByKey(eventIds[0], 'completeCharge', record.key!);
  assert.equal(result.status, 'SUCCEEDED'); assert.equal(f.fixture.inspect().transactions.length, 1);
  await f.controller.confirm(); assert.equal(f.controller.getSnapshot().status, 'succeeded');
});

test('R4 session loss after a rejected cancel cannot turn hidden display data into permission to forget', async t => {
  const f = chargeSetup(t, false); await f.prepare(); f.fixture.setScenario('conflict'); await f.controller.cancel('未受領'); await f.controller.confirm();
  const record = f.recovery.records()[0]; f.access.authenticated = false; f.controller.revalidate(); assert.equal(f.controller.getSnapshot().charge, undefined);
  f.access.authenticated = true; await f.controller.revalidate(); await f.controller.acknowledgeRejection();
  assert.equal(f.recovery.records()[0]?.chargeId, record.chargeId); assert.notEqual(f.controller.getSnapshot().status, 'input');
});

test('R5 the seeded DRAFT event refuses a new charge without money changes', async t => {
  const f = chargeSetup(t, false), token = await f.fixture.issueFixtureToken(eventIds[2]);
  await assert.rejects(f.fixture.adapter.prepareCharge(eventIds[2], { identity_token: token, amount: '1000' }, 'draft'), e => e instanceof ManagementReadError && e.body.code === 'INVALID_STATE');
  assert.equal(f.fixture.inspect().charges.length, 0); assert.equal(f.fixture.inspect().transactions.length, 0);
});

test('R6 M04 uses the period actually saved in the M02 fixture after its original end', async t => {
  const f = chargeSetup(t, false), source = createSettingsWorkspace('owner'), signal = new AbortController().signal;
  const timed = async <T,>(p: Promise<T>, ms = 150) => { f.tick(ms); return p; };
  const guide = await timed(source.fixture.adapter.getEventGuide(eventIds[0], signal));
  const gd = guideDraft(guide); gd.hosting_window.ends_at = '2026-10-17T18:00'; gd.reason = '受付延長';
  // Drafts use datetime-local input; save through the actual M02 adapter.
  await timed(source.fixture.adapter.updateEventGuide(eventIds[0], updateGuideBody(gd, guide.version), 'extend-guide', signal));
  const settings = await timed(source.fixture.adapter.getEventSettings(eventIds[0], signal));
  const sd = settingsDraft(settings); sd.charge_window.ends_at = '2026-10-17T18:00'; sd.reason = '受付延長';
  await timed(source.fixture.adapter.updateEventSettings(eventIds[0], updateSettingsBody(sd, settings), 'extend-charge', signal));
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { async request(_name: string, _options: unknown, callback: (lock: object) => Promise<void>) { await callback({}); } } });
  t.after(() => { if (descriptor) Object.defineProperty(navigator, 'locks', descriptor); else Reflect.deleteProperty(navigator, 'locks'); });
  const workspace = createChargeWorkspace(memoryStorage(), {
    event: (id: string) => source.fixture.getChargeEvent(id),
  });
  t.after(workspace.dispose); const actor = workspace.actor('owner'), c = actor.controller(eventIds[0]);
  f.elapse(32 * 3600000); const token = await actor.fixture.issueFixtureToken(eventIds[0]); c.edit(token, '1000'); await c.resolve(); await c.prepare();
  assert.equal(c.getSnapshot().charge?.status, 'PREPARED');
  assert.equal(Date.parse(actor.fixture.serverTime()) >= Date.parse(checkedAt) + 32 * 3600000, true);
});

for (const route of ['refresh', 'confirm', 'acknowledge'] as const) test(`cash conflict is retained through ${route}, UI and all new reception handlers`, async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); await f.receive();
  if (route === 'acknowledge') { f.fixture.setScenario('conflict'); await c.complete(); f.fixture.setScenario('normal'); }
  await remoteCancel(f); const records = f.recovery.records();
  if (route === 'refresh') await c.refresh(); else await c.confirm();
  await c.acknowledgeRejection(); c.another(); c.review(true); await c.observeCash('unreceived'); await c.observeCash('received'); await c.prepare(); await c.complete(); await c.cancel('禁止');
  assert.equal(c.getSnapshot().cash, 'received'); assert.equal(c.getSnapshot().cashConflict, true); assert.equal(c.getSnapshot().charge?.status, 'CANCELLED');
  assert.equal(c.getSnapshot().charges.find(item => item.charge_id === c.getSnapshot().charge?.charge_id)?.status, 'CANCELLED');
  assert.deepEqual(f.recovery.records(), records); assert.equal(c.getSnapshot().locked, true); assert.equal(f.leases[0].held(), true);
  assert.match(screen(f), /端末では受領確認済み/); assert.match(screen(f), /管理者の現金調査/); assert.doesNotMatch(screen(f), />次の受付へ</);
  assert.equal(c.getSnapshot().canAcknowledgeRejection, false); assert.equal(f.fixture.inspect().transactions.length, 0);
});

for (const cash of ['received', 'unknown', 'unreceived'] as const) test(`canonical cancellation with a legitimate cash return preserves ${cash} observations and can finish`, async t => {
  const f = chargeSetup(t, false); await f.prepare(); if (cash === 'received') await f.receive();
  let c = f.controller;
  if (cash === 'unknown') { f.leases[0].release(); c = f.build(); await c.load(); }
  const prepared = c.getSnapshot().charge!;
  if (prepared.status !== 'PREPARED') throw new Error('Expected a preparation');
  f.fixture.adapter.getCharge = async () => ({ ...prepared, status: 'CANCELLED', version: '2', cash_received_confirmed: true, cash_returned_confirmed: true });
  await c.refresh(); assert.equal(c.getSnapshot().status, 'cancelled'); assert.equal(c.getSnapshot().cashConflict, false);
  assert.equal(f.recovery.records().length, 0); c.another(); assert.equal(c.getSnapshot().status, 'input');
});

test('a restored canonical unreceived cancellation never invents a local nonreceipt fact', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await remoteCancel(f); f.leases[0].release(); const c = f.build(); await c.load();
  assert.equal(c.getSnapshot().charge?.status, 'CANCELLED'); assert.equal(c.getSnapshot().cash, 'unknown');
  c.another(); assert.equal(c.getSnapshot().locked, true); assert.notEqual(c.getSnapshot().status, 'input');
});

test('failure to delete a terminal journal cannot lose the attempt or unlock another reception', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); f.fixture.setScenario('lost-response'); await f.controller.complete();
  const record = f.recovery.records()[0], set = f.storage.setItem;
  f.storage.setItem = () => { throw new Error('quota'); }; await f.controller.confirm(); f.controller.another();
  assert.equal(f.controller.getSnapshot().locked, true); assert.equal(f.controller.getSnapshot().cash, 'received');
  assert.equal(f.controller.getSnapshot().pendingOperation, 'completeCharge'); assert.deepEqual(f.recovery.records(), [record]);
  f.storage.setItem = set; await f.controller.confirm(); assert.equal(f.controller.getSnapshot().status, 'succeeded');
});

test('foreground restoration coalesces GETs and blocks handlers and fields until the new canonical response', async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); c.review(true);
  const gate = deferred<Charge>(), get = f.fixture.adapter.getCharge; let reads = 0;
  f.fixture.adapter.getCharge = async (...args) => { reads++; const response = await get(...args); await gate.promise; return { ...response, version: '2' }; };
  const first = c.revalidate('lifecycle'); const second = c.revalidate('lifecycle');
  await Promise.resolve(); assert.equal(c.getSnapshot().canonicalRequired, true);
  c.review(true); await c.observeCash('received'); await c.cancel('not allowed'); await c.complete();
  assert.equal(c.getSnapshot().cash, 'unreceived'); assert.equal(f.fixture.inspect().writes, 1);
  assert.match(screen(f), /復帰後の正本確認が必要/); assert.match(screen(f), /<fieldset[^>]*disabled/);
  gate.resolve(c.getSnapshot().charge!); await Promise.all([first, second]);
  assert.equal(reads, 1); assert.equal(c.getSnapshot().canonicalRequired, false); assert.equal(c.getSnapshot().reviewed, false);
  c.review(true); await c.observeCash('received'); assert.equal(c.getSnapshot().cash, 'received');
});

for (const failure of ['404', '429', '503', 'network', 'storage', 'revoked'] as const) test(`resumed canonical ${failure} keeps cash mutations disabled and can recover only after a valid GET`, async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); const original = f.recovery.records()[0], get = f.fixture.adapter.getCharge, keys = f.storage.keys;
  if (failure === 'storage') f.storage.keys = () => { throw new Error('storage'); };
  else f.fixture.adapter.getCharge = async () => {
    if (failure === 'network') throw new TypeError('network');
    if (failure === 'revoked') f.access.authenticated = false;
    throw new ManagementReadError(failure === 'revoked' ? 401 : Number(failure), { code: 'FIXTURE_FAILURE', message: failure, request_id: 'rereview', retryable: false }, '30');
  };
  await c.revalidate('lifecycle'); c.review(true); await c.observeCash('received'); await c.complete(); await c.cancel('not allowed');
  assert.equal(c.getSnapshot().canonicalRequired, true); assert.equal(c.getSnapshot().cash, 'unreceived'); assert.equal(f.fixture.inspect().writes, 1); assert.deepEqual(f.recovery.records(), [original]);
  f.storage.keys = keys; f.fixture.adapter.getCharge = get; f.access.authenticated = true;
  f.advance(30000); await c.refresh(); c.review(true); await c.observeCash('received'); await c.complete();
  assert.equal(c.getSnapshot().status, 'succeeded');
});

test('an old GET cannot restore PREPARED after a background epoch and a new canonical cancellation', async t => {
  const f = chargeSetup(t, false); let front = true;
  const c = f.build(eventIds[0], f.storage, () => front);
  c.edit(await f.fixture.issueFixtureToken(eventIds[0]), '1000'); await c.resolve(); await c.prepare();
  const old = deferred<Charge>(), started = deferred<void>(), get = f.fixture.adapter.getCharge;
  let first = true; f.fixture.adapter.getCharge = async (...args) => { const current = await get(...args); if (first) { first = false; started.resolve(); return old.promise; } return current; };
  const read = c.refresh(); await started.promise; const stale = c.getSnapshot().charge!;
  front = false; await c.revalidate('lifecycle'); await remoteCancel(f); front = true; const resumed = c.revalidate('lifecycle');
  old.resolve(stale); await read; await resumed; await c.revalidate();
  assert.equal(c.getSnapshot().charge?.status, 'CANCELLED'); assert.equal(c.getSnapshot().canonicalRequired, false); assert.equal(c.getSnapshot().cash, 'unreceived');
});

test('storage notifications sync records without forcing current preparation GETs or resetting cash facts', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); const reads = f.fixture.inspect().resourceReads;
  await f.controller.revalidate('storage'); await f.controller.revalidate('storage');
  assert.equal(f.fixture.inspect().resourceReads, reads); assert.equal(f.controller.getSnapshot().cash, 'received'); assert.equal(f.leases[0].held(), true);
});

for (const operation of ['prepareCharge', 'completeCharge', 'cancelUnreceivedCharge'] as const) test(`the automatic ${operation} worker is independent of transport and remains exactly once`, async t => {
  const f = chargeSetup(t, false), atCommit = deferred<void>(); let watch = false;
  const fixture = createChargeFixture(() => f.access, { event: id => { if (watch) atCommit.resolve(); return structuredClone(events.find(e => e.event_id === id)!); } }); t.after(fixture.dispose);
  const token = await fixture.issueFixtureToken(eventIds[0]);
  const charge = operation === 'prepareCharge' ? undefined : await fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'prepare');
  fixture.setScenario('pending');
  const request = operation === 'prepareCharge' ? fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'accepted') : operation === 'completeCharge'
    ? fixture.adapter.completeCharge(eventIds[0], charge!.charge_id, { expected_version: charge!.version, amount: '1000', cash_received_confirmed: true }, 'accepted')
    : fixture.adapter.cancelUnreceivedCharge(eventIds[0], charge!.charge_id, { expected_version: charge!.version, cash_not_received_confirmed: true, reason: '未受領' }, 'accepted');
  await assert.rejects(request, e => e instanceof ManagementReadError && e.status === 202);
  f.access.online = false; watch = true; f.advance(2500);
  if (operation !== 'cancelUnreceivedCharge') await atCommit.promise;
  await fixture.settlePending(); const data = fixture.inspect();
  assert.equal(data.resultReads, 0); assert.equal(data.charges[0].status, operation === 'prepareCharge' ? 'PREPARED' : operation === 'completeCharge' ? 'SUCCEEDED' : 'CANCELLED');
  f.access.online = true; assert.equal((await fixture.adapter.getMyTransactionResultByKey(eventIds[0], operation, 'accepted')).status, 'SUCCEEDED');
  await fixture.settlePending(); assert.deepEqual(fixture.inspect().balances, data.balances); assert.equal(fixture.inspect().transactions.length, operation === 'completeCharge' ? 1 : 0);
});

for (const lifecycle of ['DRAFT', 'PUBLISHED', 'RUNNING', 'SALES_ENDED', 'SETTLING', 'COMPLETED'] as const) test(`current event ${lifecycle}${lifecycle === 'SALES_ENDED' ? ' (provisional safety stop; business specification unresolved)' : ''} is checked independently of the open charge period`, async t => {
  const f = chargeSetup(t, false), fixture = createChargeFixture(() => f.access, { event: id => ({ ...events[0], event_id: id, lifecycle }) }); t.after(fixture.dispose);
  const token = await fixture.issueFixtureToken(eventIds[0]); const request = fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'lifecycle');
  if (lifecycle === 'PUBLISHED' || lifecycle === 'RUNNING') assert.equal((await request).status, 'PREPARED');
  else await assert.rejects(request, e => e instanceof ManagementReadError && e.body.code === 'INVALID_STATE');
  assert.equal(fixture.inspect().transactions.length, 0);
});

test('a technical worker failure retains its accepted callback and GET cannot settle or restart it', async t => {
  const f = chargeSetup(t, false); let available = true;
  const fixture = createChargeFixture(() => f.access, { autoSettle: false, event: id => {
    if (!available) throw new ManagementReadError(503, { code: 'DEPENDENCY_UNAVAILABLE', message: 'source', request_id: 'worker', retryable: true });
    return { ...events[0], event_id: id };
  } }); t.after(fixture.dispose);
  const charge = await fixture.adapter.prepareCharge(eventIds[0], { identity_token: await fixture.issueFixtureToken(eventIds[0]), amount: '1000' }, 'prepared');
  fixture.setScenario('pending'); await assert.rejects(fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: '1', amount: '1000', cash_received_confirmed: true }, 'accepted'), e => e instanceof ManagementReadError && e.status === 202);
  available = false; await fixture.settlePending(); available = true;
  for (let i = 0; i < 3; i++) assert.equal((await fixture.adapter.getMyTransactionResultByKey(eventIds[0], 'completeCharge', 'accepted')).status, 'PENDING');
  assert.equal(fixture.inspect().transactions.length, 0);
  await Promise.all([fixture.settlePending(), fixture.settlePending()]);
  assert.equal((await fixture.adapter.getMyTransactionResultByKey(eventIds[0], 'completeCharge', 'accepted')).status, 'SUCCEEDED'); assert.equal(fixture.inspect().transactions.length, 1);
});

for (const changed of ['authority', 'actor', 'mfa', 'authenticated'] as const) test(`accepted worker still checks current ${changed} independently of offline transport`, async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); f.fixture.setScenario('pending'); await f.controller.complete(); const record = f.recovery.records()[0];
  const original = structuredClone(f.access); f.access.online = false;
  if (changed === 'authority') f.access.authority = { ...f.access.authority, ownedEventIds: [], grants: [] };
  if (changed === 'actor') f.access.authority.accountId = 'different-actor';
  if (changed === 'mfa') f.access.businessMfa = false;
  if (changed === 'authenticated') f.access.authenticated = false;
  await f.fixture.settlePending(); Object.assign(f.access, original);
  assert.equal((await f.fixture.adapter.getMyTransactionResultByKey(eventIds[0], 'completeCharge', record.key!)).status, 'REJECTED');
  assert.equal(f.fixture.inspect().transactions.length, 0); assert.deepEqual(f.fixture.inspect().balances, {});
});

for (const operation of ['complete', 'pending-prepare', 'pending-complete'] as const) test(`event changes before ${operation} are rechecked without new value movement`, async t => {
  const f = chargeSetup(t, false); let event = structuredClone(events[0]);
  const fixture = createChargeFixture(() => f.access, { autoSettle: false, event: () => event }); t.after(fixture.dispose);
  const token = await fixture.issueFixtureToken(eventIds[0]);
  if (operation === 'pending-prepare') {
    fixture.setScenario('pending'); await assert.rejects(fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'accepted'), e => e instanceof ManagementReadError && e.status === 202);
  } else {
    const charge = await fixture.adapter.prepareCharge(eventIds[0], { identity_token: token, amount: '1000' }, 'prepare');
    if (operation === 'complete') event = { ...event, lifecycle: 'DRAFT' }; else fixture.setScenario('pending');
    await assert.rejects(fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: '1', amount: '1000', cash_received_confirmed: true }, 'accepted'), ManagementReadError);
  }
  event = { ...event, lifecycle: 'COMPLETED' }; await fixture.settlePending();
  assert.equal((await fixture.adapter.getMyTransactionResultByKey(eventIds[0], operation === 'pending-prepare' ? 'prepareCharge' : 'completeCharge', 'accepted')).status, 'REJECTED');
  assert.equal(fixture.inspect().transactions.length, 0); assert.deepEqual(fixture.inspect().balances, {});
});

test('lifecycle changes preserve successful result lookup/replay and safe unreceived cancellation', async t => {
  const f = chargeSetup(t, false); let event = structuredClone(events[0]);
  const fixture = createChargeFixture(() => f.access, { event: () => event }); t.after(fixture.dispose);
  const charge = await fixture.adapter.prepareCharge(eventIds[0], { identity_token: await fixture.issueFixtureToken(eventIds[0]), amount: '1000' }, 'prepared');
  const body = { expected_version: '1', amount: '1000', cash_received_confirmed: true as const };
  await fixture.adapter.completeCharge(eventIds[0], charge.charge_id, body, 'completed'); event = { ...event, lifecycle: 'COMPLETED' };
  await fixture.adapter.completeCharge(eventIds[0], charge.charge_id, body, 'completed');
  assert.equal((await fixture.adapter.getCharge(eventIds[0], charge.charge_id)).status, 'SUCCEEDED'); assert.equal(fixture.inspect().transactions.length, 1);
  event = { ...event, lifecycle: 'RUNNING' };
  const next = await fixture.adapter.prepareCharge(eventIds[0], { identity_token: await fixture.issueFixtureToken(eventIds[0]), amount: '700' }, 'next'); event = { ...event, lifecycle: 'SETTLING' };
  assert.equal((await fixture.adapter.cancelUnreceivedCharge(eventIds[0], next.charge_id, { expected_version: '1', cash_not_received_confirmed: true, reason: '安全な未受領取消' }, 'cancel')).status, 'CANCELLED');
});

test('a query-only final rejection can acknowledge a consistent terminal resource without touching the new journal', async t => {
  const f = chargeSetup(t, false), a = f.controller; await f.prepare(); await f.receive(); f.fixture.setScenario('conflict'); await a.complete(); const b = f.build();
  f.fixture.setScenario('normal'); const charge = f.fixture.inspect().charges[0];
  await f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: charge.version, amount: charge.amount, cash_received_confirmed: true }, 'external-complete');
  await a.confirm(); await a.acknowledgeRejection(); a.another(); await f.prepare('700'); const current = f.recovery.records()[0];
  await b.confirm(); assert.equal(b.getSnapshot().queryOnly, true); assert.equal(b.getSnapshot().canAcknowledgeRejection, true);
  assert.match(screen(f, b), /既存の成立・取消結果を確認して終了/);
  await b.acknowledgeRejection(); assert.equal(b.getSnapshot().status, 'succeeded'); assert.deepEqual(f.recovery.records(), [current]); assert.equal(f.leases[1].held(), false);
});

test('a completed reception can revalidate after reconnect without a journal or losing the next-visitor action', async t => {
  const f = chargeSetup(t, false); await f.prepare(); await f.receive(); await f.controller.complete();
  f.access.online = false; await f.controller.revalidate(); f.access.online = true; await f.controller.revalidate();
  assert.equal(f.controller.getSnapshot().canonicalRequired, false); f.controller.another(); assert.equal(f.controller.getSnapshot().status, 'input');
});

test('a terminal rejection acknowledgement rechecks the environment after awaiting its lease', async t => {
  const f = chargeSetup(t, false); let front = true; const c = f.build(eventIds[0], f.storage, () => front);
  c.edit(await f.fixture.issueFixtureToken(eventIds[0]), '1000'); await c.resolve(); await c.prepare(); c.review(true); await c.observeCash('received');
  f.fixture.setScenario('conflict'); await c.complete(); f.fixture.setScenario('normal'); const charge = f.fixture.inspect().charges[0];
  await f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: charge.version, amount: charge.amount, cash_received_confirmed: true }, 'external'); await c.confirm();
  assert.equal(c.getSnapshot().canAcknowledgeRejection, true); const record = f.recovery.records()[0], gate = deferred<boolean>();
  f.leases[1].claim = () => gate.promise; const ack = c.acknowledgeRejection(); front = false; await c.revalidate('lifecycle'); gate.resolve(true); await ack;
  assert.deepEqual(f.recovery.records(), [record]); assert.equal(c.getSnapshot().canonicalRequired, true);
});

test('a failed terminal acknowledgement write preserves the rejected original for another safe read', async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); await f.receive(); f.fixture.setScenario('conflict'); await c.complete(); f.fixture.setScenario('normal');
  const charge = f.fixture.inspect().charges[0]; await f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: charge.version, amount: charge.amount, cash_received_confirmed: true }, 'external');
  await c.confirm(); const key = f.recovery.records()[0].key, set = f.storage.setItem; f.storage.setItem = () => { throw new Error('quota'); };
  await c.acknowledgeRejection(); assert.equal(c.getSnapshot().pendingOperation, 'completeCharge'); assert.equal(f.recovery.records()[0].key, key);
  f.storage.setItem = set; await c.confirm(); await c.acknowledgeRejection(); assert.equal(c.getSnapshot().status, 'succeeded');
});

test('a failed explicit canonical refresh also requires a successful GET before accepting cash', async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); c.review(true); const get = f.fixture.adapter.getCharge;
  f.fixture.adapter.getCharge = async () => { throw new TypeError('network'); }; await c.refresh();
  c.review(true); await c.observeCash('received'); assert.equal(c.getSnapshot().cash, 'unreceived'); assert.equal(c.getSnapshot().canonicalRequired, true);
  f.fixture.adapter.getCharge = get; await c.refresh(); c.review(true); await c.observeCash('received'); assert.equal(c.getSnapshot().cash, 'received');
});
