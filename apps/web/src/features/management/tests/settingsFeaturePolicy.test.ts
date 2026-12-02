import test from 'node:test';
import assert from 'node:assert/strict';
import type { Shop } from '../contracts';
import { ManagementReadError } from '../adapter';
import { eventIds, shops } from '../fixtures';
import { createSettingsFixture } from '../settingsAdapter';
import { createEventSettingsEditor } from '../settingsState';
import { createShopFixture } from '../shopAdapter';

const eventId = eventIds[0];
const signal = () => new AbortController().signal;
const cases = [
  { mode: 'success', population: 'empty' },
  { mode: 'success', population: 'existing' },
  { mode: 'success', population: 'archived' },
  { mode: 'pending', population: 'empty' },
  { mode: 'unknown', population: 'empty' },
] as const;

for (const { mode, population } of cases) test(`${mode}, ${population} shops: reject product prohibition with required inventory before acceptance; retain resources and allow correction`, async () => {
  const data: Shop[] = population === 'empty' ? [] : structuredClone(shops.filter(s => s.event_id === eventId && (population !== 'archived' || s.status === 'ARCHIVED')));
  const beforeShops = structuredClone(data), fixture = createSettingsFixture('owner', data);
  fixture.setScenario(mode);
  let rejection: ManagementReadError | undefined;
  const update = fixture.adapter.updateEventSettings;
  fixture.adapter.updateEventSettings = async (...args) => {
    try { return await update(...args); }
    catch (error) { if (error instanceof ManagementReadError) rejection = error; throw error; }
  };
  const editor = createEventSettingsEditor(fixture.adapter, eventId, () => true);
  await editor.settings.load();
  const before = editor.settings.getSnapshot().resource!;
  editor.settings.edit({ ...editor.settings.getSnapshot().draft!,
    features: { ...before.features, products: 'PROHIBITED', inventory: 'REQUIRED' }, reason: '商品禁止・在庫必須を検証' });
  const draft = editor.settings.getSnapshot().draft;
  await editor.settings.save();
  assert.ok(rejection); assert.equal(rejection.status, 422); assert.equal(rejection.body.code, 'FEATURE_DEPENDENCY');
  assert.match(rejection.body.message, /商品.*禁止.*在庫.*必須/);
  assert.deepEqual(rejection.body.field_errors, [{ location: 'BODY', field: '/features/inventory', reason: 'INVALID_COMBINATION' }]);
  assert.equal(editor.settings.getSnapshot().status, 'error');
  assert.equal(editor.settings.getSnapshot().draft, draft);
  assert.ok(editor.settings.getSnapshot().fields['features.inventory']);
  assert.deepEqual(await fixture.adapter.getEventSettings(eventId, signal()), before);
  assert.deepEqual(data, beforeShops);
  if (population !== 'empty') return;

  // The contradictory settings draft must not prevent the separate guide save.
  await editor.guide.load();
  editor.guide.edit({ ...editor.guide.getSnapshot().draft!, name: '案内のみ更新', reason: '機能ポリシーとは別の保存' });
  await editor.guide.save();
  if (mode !== 'success') { await editor.guide.confirm(); await editor.guide.confirm(); }
  assert.equal(editor.guide.getSnapshot().status, 'saved');
  assert.equal(editor.settings.getSnapshot().draft, draft);
  assert.deepEqual(await fixture.adapter.getEventSettings(eventId, signal()), before);

  // OPTIONAL products can satisfy REQUIRED inventory; do not require a stronger event rule.
  editor.settings.edit({ ...draft!, features: { ...draft!.features, products: 'OPTIONAL' } });
  await editor.settings.save();
  if (mode !== 'success') {
    assert.equal(editor.settings.getSnapshot().status, 'pending');
    await editor.settings.confirm(); assert.equal(editor.settings.getSnapshot().status, 'pending');
    await editor.settings.confirm();
  }
  assert.equal(editor.settings.getSnapshot().status, 'saved');
  const saved = await fixture.adapter.getEventSettings(eventId, signal());
  assert.equal(saved.features.products, 'OPTIONAL'); assert.equal(saved.features.inventory, 'REQUIRED');
  assert.equal(saved.version, (BigInt(before.version) + 1n).toString());
  assert.equal(saved.terms_version, (BigInt(before.terms_version) + 1n).toString());
  assert.deepEqual(data, beforeShops);
  const shop = createShopFixture('owner', 'normal', data, fixture.getShopPolicy);
  const created = await shop.adapter.createShop(eventId, { name: '最初の店舗', description: '' }, crypto.randomUUID(), signal());
  assert.equal(created.status, 201); if (created.status !== 201) assert.fail('expected created shop');
  assert.equal(data.length, 1); assert.equal(created.data.features.products, true); assert.equal(created.data.features.inventory, true);
});

for (const [products, inventory] of [['PROHIBITED', 'OPTIONAL'], ['REQUIRED', 'REQUIRED']] as const) test(`compatible policy products=${products}, inventory=${inventory} saves and permits the first shop`, async () => {
  const data: Shop[] = [], fixture = createSettingsFixture('owner', data);
  const editor = createEventSettingsEditor(fixture.adapter, eventId, () => true); await editor.settings.load();
  editor.settings.edit({ ...editor.settings.getSnapshot().draft!,
    features: { ...editor.settings.getSnapshot().draft!.features, products, inventory }, reason: '矛盾しない機能ポリシー' });
  await editor.settings.save(); assert.equal(editor.settings.getSnapshot().status, 'saved');
  assert.equal(editor.settings.getSnapshot().resource?.features.mobile_orders, 'OPTIONAL');
  assert.equal(editor.settings.getSnapshot().resource?.mobile_orders_enabled, false);
  const shop = createShopFixture('owner', 'normal', data, fixture.getShopPolicy);
  const created = await shop.adapter.createShop(eventId, { name: '最初の店舗', description: '' }, crypto.randomUUID(), signal());
  assert.equal(created.status, 201); if (created.status !== 201) assert.fail('expected created shop');
  assert.equal(created.data.features.products, products === 'REQUIRED');
  assert.equal(created.data.features.inventory, inventory === 'REQUIRED');
  assert.equal(created.data.features.mobile_orders, false);
});

for (const { mode, population } of cases) test(`${mode}, ${population} shops: reject required mobile orders without organizer permission before acceptance; retain data and allow correction`, async () => {
  const data: Shop[] = population === 'empty' ? [] : structuredClone(shops.filter(s => s.event_id === eventId && (population !== 'archived' || s.status === 'ARCHIVED')));
  const beforeShops = structuredClone(data), fixture = createSettingsFixture('owner', data);
  fixture.setScenario(mode);
  let rejection: ManagementReadError | undefined;
  const update = fixture.adapter.updateEventSettings;
  fixture.adapter.updateEventSettings = async (...args) => {
    try { return await update(...args); }
    catch (error) { if (error instanceof ManagementReadError) rejection = error; throw error; }
  };
  const editor = createEventSettingsEditor(fixture.adapter, eventId, () => true); await editor.settings.load();
  const before = editor.settings.getSnapshot().resource!;
  editor.settings.edit({ ...editor.settings.getSnapshot().draft!, mobile_orders_enabled: false,
    features: { ...before.features, mobile_orders: 'REQUIRED' }, reason: 'モバイル注文必須と主催者許可OFFを検証' });
  const draft = editor.settings.getSnapshot().draft;
  await editor.settings.save();
  assert.ok(rejection); assert.equal(rejection.status, 422); assert.equal(rejection.body.code, 'FEATURE_DEPENDENCY');
  assert.match(rejection.body.message, /モバイル注文.*必須.*主催者.*許可.*ON/);
  assert.deepEqual(rejection.body.field_errors, [{ location: 'BODY', field: '/features/mobile_orders', reason: 'INVALID_COMBINATION' }]);
  assert.equal(editor.settings.getSnapshot().status, 'error'); assert.equal(editor.settings.getSnapshot().draft, draft);
  assert.ok(editor.settings.getSnapshot().fields['features.mobile_orders']);
  assert.deepEqual(await fixture.adapter.getEventSettings(eventId, signal()), before);
  assert.deepEqual(data, beforeShops);
  if (population !== 'empty') return;

  await editor.guide.load();
  editor.guide.edit({ ...editor.guide.getSnapshot().draft!, name: '案内のみ更新', reason: '機能ポリシーとは別の保存' });
  await editor.guide.save();
  if (mode !== 'success') { await editor.guide.confirm(); await editor.guide.confirm(); }
  assert.equal(editor.guide.getSnapshot().status, 'saved'); assert.equal(editor.settings.getSnapshot().draft, draft);
  assert.deepEqual(await fixture.adapter.getEventSettings(eventId, signal()), before);

  editor.settings.edit({ ...draft!, mobile_orders_enabled: true });
  await editor.settings.save();
  if (mode !== 'success') {
    assert.equal(editor.settings.getSnapshot().status, 'pending');
    await editor.settings.confirm(); assert.equal(editor.settings.getSnapshot().status, 'pending');
    await editor.settings.confirm();
  }
  assert.equal(editor.settings.getSnapshot().status, 'saved');
  const saved = await fixture.adapter.getEventSettings(eventId, signal());
  assert.equal(saved.features.mobile_orders, 'REQUIRED'); assert.equal(saved.mobile_orders_enabled, true);
  assert.equal(saved.version, (BigInt(before.version) + 1n).toString());
  assert.equal(saved.terms_version, (BigInt(before.terms_version) + 1n).toString());
  assert.deepEqual(data, beforeShops);
  const shop = createShopFixture('owner', 'normal', data, fixture.getShopPolicy);
  const created = await shop.adapter.createShop(eventId, { name: '最初の店舗', description: '' }, crypto.randomUUID(), signal());
  assert.equal(created.status, 201); if (created.status !== 201) assert.fail('expected created shop');
  assert.equal(data.length, 1);
  assert.equal(created.data.features.mobile_orders, true); assert.equal(created.data.features.products, true); assert.equal(created.data.features.orders, true);
});

test('required mobile orders with organizer permission still reject prohibited products or orders without changing data', async () => {
  const data: Shop[] = [], fixture = createSettingsFixture('owner', data);
  const editor = createEventSettingsEditor(fixture.adapter, eventId, () => true); await editor.settings.load();
  const before = editor.settings.getSnapshot().resource!;
  for (const feature of ['products', 'orders'] as const) {
    editor.settings.edit({ ...editor.settings.getSnapshot().draft!, mobile_orders_enabled: true,
      features: { ...before.features, mobile_orders: 'REQUIRED', [feature]: 'PROHIBITED' }, reason: '既存のモバイル注文依存条件を検証' });
    const draft = editor.settings.getSnapshot().draft;
    await editor.settings.save();
    assert.equal(editor.settings.getSnapshot().status, 'error'); assert.equal(editor.settings.getSnapshot().draft, draft);
    assert.ok(editor.settings.getSnapshot().fields['features.mobile_orders']);
    assert.deepEqual(await fixture.adapter.getEventSettings(eventId, signal()), before); assert.deepEqual(data, []);
  }
});
