import test from 'node:test';
import assert from 'node:assert/strict';
import type { EventSettingsRequestResult, Shop, UpdateEventSettings, UpdateShop } from '../contracts';
import { ManagementReadError } from '../adapter';
import { eventIds, shops } from '../fixtures';
import { createSettingsFixture, type SettingsOperation } from '../settingsAdapter';
import { settingsDraft, updateSettingsBody } from '../settingsModel';
import { createEventSettingsEditor } from '../settingsState';
import { createShopFixture } from '../shopAdapter';
import { shopDraft, updateShopBody } from '../shopModel';

const eventId = eventIds[0];
const signal = () => new AbortController().signal;
async function setup() {
  const data = structuredClone(shops), fixture = createSettingsFixture('owner', data), adapter = fixture.adapter;
  const initial = await adapter.getEventSettings(eventId, signal());
  assert.equal((await adapter.updateEventSettings(eventId, updateSettingsBody({ ...settingsDraft(initial),
    mobile_orders_enabled: true, reason: 'モバイル注文を許可' }, initial), crypto.randomUUID(), signal())).status, 200);
  const before = await adapter.getEventSettings(eventId, signal());
  const writes: { body: UpdateEventSettings; key: string }[] = [];
  const queries: { eventId: string; operation: SettingsOperation; key: string }[] = [], results: EventSettingsRequestResult[] = [];
  const write = adapter.updateEventSettings, recover = adapter.getMyTransactionResultByKey;
  adapter.updateEventSettings = async (id, body, key, abort) => {
    writes.push({ body: structuredClone(body), key }); return write(id, body, key, abort);
  };
  adapter.getMyTransactionResultByKey = async (id, operation, key, abort) => {
    queries.push({ eventId: id, operation, key });
    const result = await recover(id, operation, key, abort); results.push(result); return result;
  };
  const editor = createEventSettingsEditor(adapter, eventId, () => true);
  await editor.settings.load();
  editor.settings.edit({ ...editor.settings.getSnapshot().draft!, mobile_orders_enabled: false, reason: '主催者の許可をOFFに変更' });
  const shopFixture = createShopFixture('owner', 'normal', data, fixture.getShopPolicy);
  return { data, fixture, adapter, before, editor, shopFixture, writes, queries, results };
}
async function changeShop(fixture: ReturnType<typeof createShopFixture>, shop: Shop, changes: Partial<UpdateShop>) {
  const current = await fixture.adapter.getShop(shop.event_id, shop.shop_id, signal());
  const result = await fixture.adapter.updateShop(shop.event_id, shop.shop_id, updateShopBody({ ...shopDraft(current),
    ...changes, reason: '店舗の運用を更新' }, current.version), crypto.randomUUID(), signal());
  assert.equal(result.status, 200);
}
async function enableMobile(f: Awaited<ReturnType<typeof setup>>, index: number) {
  await changeShop(f.shopFixture, f.data[index], { features: { ...f.data[index].features, mobile_orders: true } });
}

for (const index of [0, 1]) test(`normal OFF save rejects a mobile-order ${index === 0 ? 'OPEN' : 'CLOSED'} shop with its name and the M02 field path`, async () => {
  const f = await setup(); await enableMobile(f, index);
  const beforeShops = structuredClone(f.data), draft = f.editor.settings.getSnapshot().draft!;
  await assert.rejects(f.adapter.updateEventSettings(eventId, updateSettingsBody(draft, f.before), crypto.randomUUID(), signal()), (error: unknown) => {
    assert.ok(error instanceof ManagementReadError); assert.equal(error.status, 422);
    assert.equal(error.body.code, 'FEATURE_DEPENDENCY'); assert.ok(error.body.message.includes(f.data[index].name));
    assert.deepEqual(error.body.field_errors, [{ location: 'BODY', field: '/mobile_orders_enabled', reason: 'INVALID_COMBINATION' }]);
    return true;
  });
  await f.editor.settings.save();
  const state = f.editor.settings.getSnapshot();
  assert.equal(state.status, 'error'); assert.equal(state.draft, draft);
  assert.ok(state.message.includes(f.data[index].name)); assert.ok(state.fields.mobile_orders_enabled);
  assert.deepEqual(await f.adapter.getEventSettings(eventId, signal()), f.before);
  assert.deepEqual(f.data, beforeShops);
  // With M02 rejected, even a description-only M03 update remains valid.
  await changeShop(f.shopFixture, f.data[index], { description: '説明だけを更新できる' });
  assert.equal(f.data[index].features.mobile_orders, true);
});

for (const excluded of ['none', 'other-event', 'ARCHIVED'] as const) test(`normal OFF save succeeds when mobile usage is ${excluded}`, async () => {
  const f = await setup();
  if (excluded === 'ARCHIVED') await enableMobile(f, 2);
  if (excluded === 'other-event') {
    const other = await f.adapter.getEventSettings(eventIds[1], signal());
    await f.adapter.updateEventSettings(eventIds[1], updateSettingsBody({ ...settingsDraft(other), mobile_orders_enabled: true,
      reason: '別イベントの許可' }, other), crypto.randomUUID(), signal());
    await enableMobile(f, 3);
  }
  const beforeShops = structuredClone(f.data); await f.editor.settings.save();
  assert.equal(f.editor.settings.getSnapshot().status, 'saved');
  const saved = await f.adapter.getEventSettings(eventId, signal());
  assert.equal(saved.mobile_orders_enabled, false);
  assert.equal(saved.version, (BigInt(f.before.version) + 1n).toString());
  assert.equal(saved.terms_version, (BigInt(f.before.terms_version) + 1n).toString());
  assert.deepEqual(f.data, beforeShops);
});

for (const mode of ['pending', 'unknown'] as const) for (const index of [0, 1]) test(`${mode} OFF confirmation rejects latest ${index === 0 ? 'OPEN' : 'CLOSED'} usage, preserving draft, key and both resources`, async () => {
  const f = await setup(); f.fixture.setScenario(mode);
  const draft = f.editor.settings.getSnapshot().draft;
  await f.editor.settings.save(); assert.equal(f.editor.settings.getSnapshot().status, 'pending');
  const original = structuredClone(f.writes[0]);
  // UNKNOWN also exercises replacement of the fixture input while the command is pending.
  const latest = mode === 'unknown' ? structuredClone(f.data) : f.data;
  f.fixture.setShopRecords(latest);
  const shopFixture = createShopFixture('owner', 'normal', latest, f.fixture.getShopPolicy);
  await changeShop(shopFixture, latest[index], { features: { ...latest[index].features, mobile_orders: true } });
  const changedShops = structuredClone(latest);
  await f.editor.settings.confirm();
  assert.equal(f.results.at(-1)?.status, mode === 'unknown' ? 'UNKNOWN' : 'PENDING');
  assert.equal(f.editor.settings.getSnapshot().status, 'pending');
  assert.equal(f.editor.settings.getSnapshot().draft, draft);
  await f.editor.settings.save(); assert.equal(f.writes.length, 1);
  await f.editor.settings.confirm();
  const result = f.results.at(-1)!;
  assert.equal(result.status, 'REJECTED'); if (result.status !== 'REJECTED') assert.fail('expected final rejection');
  assert.equal(result.rejection.code, 'FEATURE_DEPENDENCY'); assert.ok(result.rejection.message.includes(latest[index].name));
  assert.equal(f.editor.settings.getSnapshot().status, 'error');
  assert.equal(f.editor.settings.getSnapshot().draft, draft);
  assert.deepEqual(f.writes, [original]);
  assert.deepEqual(f.queries, Array(2).fill({ eventId, operation: 'updateEventSettings', key: original.key }));
  assert.deepEqual(await f.adapter.getEventSettings(eventId, signal()), f.before);
  assert.deepEqual(latest, changedShops);
  // A final rejection stays rejected even after the conflicting usage is resolved.
  await changeShop(shopFixture, latest[index], { features: { ...latest[index].features, mobile_orders: false } });
  const final = await f.adapter.getMyTransactionResultByKey(eventId, 'updateEventSettings', original.key, signal());
  assert.equal(final.status, 'REJECTED'); if (final.status !== 'REJECTED') assert.fail('expected final rejection');
  assert.deepEqual(final.rejection, result.rejection);
  assert.deepEqual(await f.adapter.getEventSettings(eventId, signal()), f.before);
});

for (const mode of ['pending', 'unknown'] as const) test(`${mode} OFF confirmation ignores excluded shops and does not reevaluate final success`, async () => {
  const f = await setup(); f.fixture.setScenario(mode); await f.editor.settings.save();
  await enableMobile(f, 2);
  const other = await f.adapter.getEventSettings(eventIds[1], signal());
  f.fixture.setScenario('success');
  await f.adapter.updateEventSettings(eventIds[1], updateSettingsBody({ ...settingsDraft(other), mobile_orders_enabled: true,
    reason: '別イベントの許可' }, other), crypto.randomUUID(), signal());
  await enableMobile(f, 3);
  await changeShop(f.shopFixture, f.data[0], { description: '保留中の説明更新' });
  const changedShops = structuredClone(f.data);
  await f.editor.settings.confirm(); await f.editor.settings.confirm();
  assert.equal(f.editor.settings.getSnapshot().status, 'saved'); assert.equal(f.results.at(-1)?.status, 'SUCCEEDED');
  const saved = await f.adapter.getEventSettings(eventId, signal()); assert.equal(saved.mobile_orders_enabled, false);
  assert.deepEqual(f.data, changedShops);
  const replacement = structuredClone(f.data); replacement[0].features.mobile_orders = true;
  f.fixture.setShopRecords(replacement);
  assert.equal((await f.adapter.getMyTransactionResultByKey(eventId, 'updateEventSettings', f.writes[0].key, signal())).status, 'SUCCEEDED');
  assert.deepEqual(await f.adapter.getEventSettings(eventId, signal()), saved);
  assert.deepEqual((await f.adapter.updateEventSettings(eventId, f.writes[0].body, f.writes[0].key, signal())), { status: 200, data: saved });
});

for (const mode of ['success', 'pending'] as const) test(`${mode} guide save does not validate mobile-order policy`, async () => {
  const f = await setup(), replacement = structuredClone(f.data);
  // An existing contradictory fixture must not prevent saving unrelated event guide fields.
  replacement[0].features.mobile_orders = true;
  const isolated = createSettingsFixture('owner', replacement); isolated.setScenario(mode);
  const editor = createEventSettingsEditor(isolated.adapter, eventId, () => true); await editor.guide.load();
  editor.guide.edit({ ...editor.guide.getSnapshot().draft!, name: '案内だけ変更', reason: '案内を更新' });
  const before = await isolated.adapter.getEventSettings(eventId, signal()); await editor.guide.save();
  if (mode === 'pending') { await editor.guide.confirm(); await editor.guide.confirm(); }
  assert.equal(editor.guide.getSnapshot().status, 'saved');
  assert.deepEqual(await isolated.adapter.getEventSettings(eventId, signal()), before);
  assert.equal(replacement[0].features.mobile_orders, true);
});

for (const rule of ['PROHIBITED', 'REQUIRED'] as const) test(`mobile permission OFF retains existing ${rule} validation for other features`, async () => {
  const f = await setup();
  const feature = rule === 'PROHIBITED' ? 'products' : 'fixed_qr';
  const body = updateSettingsBody({ ...f.editor.settings.getSnapshot().draft!, features: { ...f.before.features, [feature]: rule } }, f.before);
  await assert.rejects(f.adapter.updateEventSettings(eventId, body, crypto.randomUUID(), signal()), (error: unknown) => {
    assert.ok(error instanceof ManagementReadError); assert.equal(error.status, 422); assert.equal(error.body.code, 'FEATURE_DEPENDENCY');
    assert.equal(error.body.field_errors?.[0].field, `/features/${feature}`); return true;
  });
  assert.deepEqual(await f.adapter.getEventSettings(eventId, signal()), f.before);
});
