import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Shop } from '../contracts';
import { ManagementReadError } from '../adapter';
import { eventIds, grants, profiles, shops } from '../fixtures';
import type { DisplayAuthority } from '../model';
import { ShopManagementPage } from '../pages/ShopManagement';
import { createSettingsFixture } from '../settingsAdapter';
import { createShopFixture, type ShopAdapter } from '../shopAdapter';
import { updateShopBody, type ShopDraft } from '../shopModel';
import { createShopWorkspace } from '../shopState';

const featureKeys = ['amount_input', 'payment_a', 'payment_b', 'fixed_qr', 'products', 'inventory', 'orders', 'mobile_orders'] as const;
const featureLabels = ['金額入力', 'A方式', 'B方式', '固定QR', '商品', '在庫', '注文', 'モバイル注文'];
const reverse = (features: Shop['features']) => Object.fromEntries(Object.entries(features).reverse()) as Shop['features'];

async function conflictView(draftChanges: Partial<ShopDraft> = {}) {
  const resource = structuredClone(shops[0]), eventId = eventIds[0], shopId = resource.shop_id;
  const fixture = createShopFixture('owner', 'normal', [resource], createSettingsFixture('owner').getShopPolicy);
  const adapter: ShopAdapter = { ...fixture.adapter,
    getShop: async () => structuredClone(resource),
    updateShop: async () => { throw new ManagementReadError(409, { code: 'VERSION_CONFLICT', message: '版が更新されました。', request_id: 'shop-conflict-test', retryable: false }); },
  };
  const profile = profiles.find(p => p.id === 'owner')!;
  const authority: DisplayAuthority = { accountId: profile.accountId, ownedEventIds: profile.ownedEventIds, grants };
  const workspace = createShopWorkspace(adapter), editor = workspace.editor(eventId, shopId, authority);
  await editor.load(); editor.edit({ ...editor.getSnapshot().draft!, ...draftChanges, reason: '店舗設定を更新' });
  const draft = editor.getSnapshot().draft!, originalBody = updateShopBody(draft, editor.getSnapshot().resource!.version);
  const details = () => {
    const html = renderToStaticMarkup(createElement(ShopManagementPage, {
      eventId, shops: [resource], shopId, authority, workspace, onSelect: () => {}, onSaved: () => {},
    }));
    return [...html.matchAll(/<dt>([^<]+)<\/dt><dd>最新の正本：([^<]*)<\/dd><dd>編集中：([^<]*)<\/dd>/g)]
      .map(([, label, latest, draft]) => ({ label, latest, draft }));
  };
  return { resource, editor, draft, originalBody, details, async conflict() {
    resource.version = '2'; await editor.save();
    assert.equal(editor.getSnapshot().status, 'conflict'); assert.equal(editor.getSnapshot().draft, draft);
    await editor.refreshConflict();
    assert.equal(editor.getSnapshot().draft, draft); assert.equal(editor.getSnapshot().resource?.version, '1');
    assert.equal(editor.getSnapshot().latest?.version, '2');
    return details();
  } };
}

test('M03 identical feature values with reversed response keys show no conflict details and preserve the wire body', async () => {
  const view = await conflictView(); view.resource.features = reverse(view.resource.features);
  assert.deepEqual(Object.keys(view.resource.features), [...featureKeys].reverse());
  assert.deepEqual(await view.conflict(), []);
  const state = view.editor.getSnapshot();
  assert.deepEqual(updateShopBody(state.draft!, state.resource!.version), view.originalBody);
});

for (const key of featureKeys) test(`M03 detects a single ${key} value change and displays all features in fixed order`, async () => {
  const view = await conflictView(); view.resource.features[key] = !view.resource.features[key];
  const changes = await view.conflict();
  assert.equal(changes.length, 1); assert.equal(changes[0].label, '機能設定');
  const label = featureLabels[featureKeys.indexOf(key)];
  assert.ok(changes[0].latest.includes(`${label}: ${view.resource.features[key] ? 'ON' : 'OFF'}`));
  assert.ok(changes[0].draft.includes(`${label}: ${view.draft.features[key] ? 'ON' : 'OFF'}`));
  for (const value of [changes[0].latest, changes[0].draft]) {
    const positions = featureLabels.map(label => value.indexOf(`${label}:`));
    assert.ok(positions.every(position => position >= 0));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  }
});

test('M03 detects an actual feature change even when response keys are reversed', async () => {
  const view = await conflictView(); view.resource.features = reverse(view.resource.features);
  view.resource.features.fixed_qr = !view.resource.features.fixed_qr;
  const changes = await view.conflict();
  assert.deepEqual(changes.map(change => change.label), ['機能設定']);
  assert.ok(changes[0].latest.includes('固定QR: ON')); assert.ok(changes[0].draft.includes('固定QR: OFF'));
});

const otherFields = [
  ['name', '外部更新した店舗名', '店舗名'], ['description', '外部更新した説明', '説明'], ['status', 'CLOSED', '店舗状態'],
  ['visible', false, '公開'], ['accepting_new_payments', false, '新規決済の受付設定'],
] as const;
for (const [key, value, label] of otherFields) test(`M03 retains ${key} conflict detection while ignoring feature key order`, async () => {
  const view = await conflictView(); Object.assign(view.resource, { [key]: value });
  view.resource.features = reverse(view.resource.features);
  const changes = await view.conflict();
  assert.deepEqual(changes.map(change => change.label), [label]);
  assert.equal(changes[0].latest, typeof value === 'boolean' ? value ? 'ON' : 'OFF' : value);
});

test('M03 409 and latest refresh preserve the full draft until explicit version acceptance', async () => {
  const features = reverse({ ...shops[0].features, fixed_qr: true });
  const view = await conflictView({ name: '編集中の店舗名', description: '未保存の説明', features });
  view.resource.name = '別の管理者が更新した店舗名';
  await view.conflict(); view.editor.acceptLatestVersion();
  const state = view.editor.getSnapshot();
  assert.equal(state.draft, view.draft); assert.equal(state.resource?.version, '2');
  assert.deepEqual(updateShopBody(state.draft!, state.resource!.version), { ...view.originalBody, expected_version: '2' });
});
