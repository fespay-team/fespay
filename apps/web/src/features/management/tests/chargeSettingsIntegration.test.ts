import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createChargeFixture } from '../chargeFixture';
import { createSettingsWorkspace } from '../settingsState';
import { checkedAt, eventIds, profiles, grants } from '../fixtures';
import { ManagementReadError } from '../adapter';
import type { ChargeAccess } from '../chargeModel';

async function setup(t: TestContext) {
  const owner = profiles[0], access: ChargeAccess = { authority: { accountId: owner.accountId, ownedEventIds: owner.ownedEventIds, grants }, authenticated: true, online: true, businessMfa: true, currentRevision: true };
  const source = createSettingsWorkspace('owner'), editor = source.editor(eventIds[0], () => true);
  await Promise.all([editor.guide.load(), editor.settings.load()]);
  let time = Date.parse(checkedAt);
  const fixture = createChargeFixture(() => access, { event: id => source.fixture.getChargeEvent(id), now: () => time, autoSettle: false }); t.after(fixture.dispose);
  const draftEnd = (end: string) => editor.settings.edit({ ...editor.settings.getSnapshot().draft!, charge_window: { ...editor.settings.getSnapshot().draft!.charge_window, ends_at: end }, reason: '受付条件確認' });
  const extend = async () => {
    editor.guide.edit({ ...editor.guide.getSnapshot().draft!, hosting_window: { ...editor.guide.getSnapshot().draft!.hosting_window, ends_at: '2026-10-17T18:00' }, reason: '開催期間延長' }); await editor.guide.save();
    draftEnd('2026-10-17T18:00'); await editor.settings.save();
  };
  const prepare = async (key: string = crypto.randomUUID()) => fixture.adapter.prepareCharge(eventIds[0], { identity_token: await fixture.issueFixtureToken(eventIds[0]), amount: '1000' }, key);
  return { source, editor, fixture, access, draftEnd, extend, prepare, now: (value: string | number) => { time = typeof value === 'number' ? value : Date.parse(value); } };
}

test('M02 saved hosting and charge extensions directly permit M04 at Oct 16 20:00 JST', async t => {
  const f = await setup(t); await f.extend(); f.now('2026-10-16T11:00:00Z'); const charge = await f.prepare();
  await f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: charge.version, amount: charge.amount, cash_received_confirmed: true }, 'complete');
  assert.equal(f.fixture.inspect().transactions.length, 1); assert.equal(f.editor.settings.getSnapshot().status, 'saved');
  assert.equal(Date.parse(f.source.fixture.getChargeEvent(eventIds[0]).public_policy.charge_window.ends_at), Date.parse('2026-10-17T09:00:00Z'));
});

for (const save of ['draft', 'rejected', 'pending'] as const) test(`M02 ${save} form values are not used as a committed M04 period`, async t => {
  const f = await setup(t); f.draftEnd('2026-10-17T18:00');
  if (save !== 'draft') { f.source.fixture.setScenario(save === 'rejected' ? 'settings-error' : 'pending'); await f.editor.settings.save(); }
  f.now('2026-10-16T11:00:00Z'); await assert.rejects(f.prepare(), e => e instanceof ManagementReadError && e.body.code === 'INVALID_STATE');
  assert.equal(f.source.fixture.getChargeEvent(eventIds[0]).public_policy.charge_window.ends_at, '2026-10-16T09:00:00Z'); assert.deepEqual(f.fixture.inspect().balances, {});
});

test('M02 refuses a protected shortening and M04 still uses the unchanged committed period', async t => {
  const f = await setup(t); f.draftEnd('2026-10-15T18:00'); await f.editor.settings.save();
  assert.equal(f.editor.settings.getSnapshot().status, 'error'); f.now('2026-10-16T03:00:00Z'); assert.equal((await f.prepare()).status, 'PREPARED');
});

for (const [label, time, allowed] of [['before start', '2026-10-15T00:59:59.999Z', false], ['start', '2026-10-15T01:00:00Z', true], ['before end', '2026-10-16T08:59:59.999Z', true], ['end', '2026-10-16T09:00:00Z', false]] as const)
test(`M04 uses M02 server-time ${label} boundary`, async t => {
  const f = await setup(t); f.now(time); if (allowed) assert.equal((await f.prepare()).status, 'PREPARED'); else await assert.rejects(f.prepare(), ManagementReadError);
  assert.equal(f.fixture.inspect().transactions.length, 0);
});

for (const mode of ['complete', 'pending-prepare', 'pending-complete'] as const) test(`M02 saved extension is reread at ${mode} rather than using an old snapshot`, async t => {
  const f = await setup(t); f.now('2026-10-16T08:59:59Z');
  let charge;
  if (mode !== 'pending-prepare') charge = await f.prepare();
  if (mode.startsWith('pending')) {
    f.fixture.setScenario('pending');
    await assert.rejects(mode === 'pending-prepare' ? f.prepare('pending') : f.fixture.adapter.completeCharge(eventIds[0], charge!.charge_id, { expected_version: '1', amount: '1000', cash_received_confirmed: true }, 'pending'), e => e instanceof ManagementReadError && e.status === 202);
  }
  await f.extend(); f.now(mode === 'pending-prepare' ? '2026-10-16T09:00:01Z' : '2026-10-16T11:00:00Z');
  if (mode === 'complete') await f.fixture.adapter.completeCharge(eventIds[0], charge!.charge_id, { expected_version: '1', amount: '1000', cash_received_confirmed: true }, 'complete'); else await f.fixture.settlePending();
  assert.equal(f.fixture.inspect().charges[0].status, mode === 'pending-prepare' ? 'PREPARED' : 'SUCCEEDED');
});

test('M04 late commit without a saved extension refuses value movement after the end', async t => {
  const f = await setup(t); f.now('2026-10-16T08:59:59Z'); const charge = await f.prepare(); f.fixture.setScenario('pending');
  await assert.rejects(f.fixture.adapter.completeCharge(eventIds[0], charge.charge_id, { expected_version: '1', amount: '1000', cash_received_confirmed: true }, 'pending'), ManagementReadError);
  f.now('2026-10-16T09:00:00Z'); await f.fixture.settlePending();
  assert.equal((await f.fixture.adapter.getMyTransactionResultByKey(eventIds[0], 'completeCharge', 'pending')).status, 'REJECTED'); assert.equal(f.fixture.inspect().transactions.length, 0);
});

test('M02 source failure has no fallback, preserves a pending callback, and an unrelated event cannot authorize a charge', async t => {
  const f = await setup(t); f.source.fixture.setScenario('load-error'); await assert.rejects(f.prepare('source-error'), e => e instanceof ManagementReadError && e.status === 503);
  f.source.fixture.setScenario('success'); assert.equal((await f.fixture.adapter.getMyTransactionResultByKey(eventIds[0], 'prepareCharge', 'source-error')).status, 'PENDING');
  assert.equal(f.fixture.inspect().charges.length, 0); await f.fixture.settlePending(); assert.equal(f.fixture.inspect().charges.length, 1);
  const wrong = createChargeFixture(() => f.access, { event: () => f.source.fixture.getChargeEvent(eventIds[1]) }); t.after(wrong.dispose);
  await assert.rejects(wrong.adapter.prepareCharge(eventIds[0], { identity_token: await wrong.issueFixtureToken(eventIds[0]), amount: '1000' }, 'wrong-event'), e => e instanceof ManagementReadError && e.status === 503);
  assert.equal(wrong.inspect().charges.length, 0);
});

test('an internal M02 source grants no organizer API permission to the charge operator', async t => {
  const f = await setup(t), operatorSettings = createSettingsWorkspace('operator');
  await assert.rejects(operatorSettings.fixture.adapter.getEventSettings(eventIds[0], new AbortController().signal), e => e instanceof ManagementReadError && e.status === 403);
  f.access.authority = { accountId: profiles[1].accountId, ownedEventIds: [], grants: [{ grant_id: 'charge-only', event_id: eventIds[0], account_id: profiles[1].accountId, active: true, version: '1', checked_at: checkedAt, scope: { role: 'EVENT_OPERATOR', permissions: ['CHARGE'] } }] };
  assert.equal((await f.prepare()).assigned_operator_account_id, profiles[1].accountId);
});
