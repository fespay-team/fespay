import test from 'node:test';
import assert from 'node:assert/strict';
import type { EventSettingsRequestResult, Shop, UpdateShop } from '../contracts';
import { eventIds, shops } from '../fixtures';
import { createSettingsWorkspace } from '../settingsState';
import type { SettingsOperation } from '../settingsAdapter';
import { createShopFixture } from '../shopAdapter';
import { shopDraft, updateShopBody } from '../shopModel';

const signal = () => new AbortController().signal;
const eventId = eventIds[0];
type Attempt = { eventId: string; operation: SettingsOperation; key: string };
function setup() {
  const data = structuredClone(shops);
  for (const shop of data) { shop.features.products = false; shop.features.inventory = false; }
  const workspace = createSettingsWorkspace('owner', data), adapter = workspace.fixture.adapter;
  const writes: Attempt[] = [], queries: Attempt[] = [], results: EventSettingsRequestResult[] = [];
  const write = adapter.updateEventSettings, recover = adapter.getMyTransactionResultByKey;
  adapter.updateEventSettings = async (id, body, key, abort) => {
    writes.push({ eventId: id, operation: 'updateEventSettings', key }); return write(id, body, key, abort);
  };
  adapter.getMyTransactionResultByKey = async (id, operation, key, abort) => {
    queries.push({ eventId: id, operation, key });
    const result = await recover(id, operation, key, abort); results.push(result); return result;
  };
  const editor = workspace.editor(eventId, () => true);
  const shopFixture = createShopFixture('owner', 'normal', data, workspace.fixture.getShopPolicy);
  return { data, workspace, adapter, editor, shopFixture, writes, queries, results };
}
async function changeShop(fixture: ReturnType<typeof createShopFixture>, shop: Shop, changes: Partial<UpdateShop>) {
  const current = await fixture.adapter.getShop(shop.event_id, shop.shop_id, signal());
  return fixture.adapter.updateShop(shop.event_id, shop.shop_id,
    updateShopBody({ ...shopDraft(current), ...changes, reason: '並行する店舗更新' }, current.version), crypto.randomUUID(), signal());
}
async function pendingPolicy(f: ReturnType<typeof setup>) {
  await f.editor.settings.load(); f.workspace.fixture.setScenario('pending');
  f.editor.settings.edit({ ...f.editor.settings.getSnapshot().draft!,
    features: { ...f.editor.settings.getSnapshot().draft!.features, products: 'PROHIBITED' }, reason: '商品機能を禁止' });
  await f.editor.settings.save(); assert.equal(f.editor.settings.getSnapshot().status, 'pending');
}
async function confirm(f: ReturnType<typeof setup>) {
  await f.editor.settings.confirm(); assert.equal(f.editor.settings.getSnapshot().status, 'pending');
  assert.equal(f.results.at(-1)?.status, 'PENDING');
  await f.editor.settings.confirm();
  assert.deepEqual(f.queries, [f.writes[0], f.writes[0]]); assert.equal(f.writes.length, 1);
}

test('pending policy rejects a conflicting M03 update at confirmation using the original key and preserves both resources', async () => {
  const f = setup(); await pendingPolicy(f);
  const pending = f.editor.settings.getSnapshot(), before = await f.adapter.getEventSettings(eventId, signal());
  await changeShop(f.shopFixture, f.data[0], { features: { ...f.data[0].features, products: true } });
  const changedShops = structuredClone(f.data);
  assert.equal(f.editor.settings.getSnapshot(), pending);
  assert.equal((await f.adapter.getEventSettings(eventId, signal())).features.products, 'OPTIONAL');
  await confirm(f);
  assert.equal(f.editor.settings.getSnapshot().status, 'error');
  assert.equal(f.editor.settings.getSnapshot().draft, pending.draft);
  assert.match(f.editor.settings.getSnapshot().message, /対象店舗の機能設定を確認/);
  assert.equal(f.results.at(-1)?.status, 'REJECTED');
  const result = f.results.at(-1)!;
  if (result.status !== 'REJECTED') assert.fail('expected final rejection');
  assert.equal(result.rejection.code, 'FEATURE_DEPENDENCY');
  assert.deepEqual(await f.adapter.getEventSettings(eventId, signal()), before);
  assert.deepEqual(f.data, changedShops); assert.equal(f.data[0].features.products, true);
  await changeShop(f.shopFixture, f.data[0], { features: { ...f.data[0].features, products: false } });
  const again = await f.adapter.getMyTransactionResultByKey(eventId, 'updateEventSettings', f.writes[0].key, signal());
  assert.equal(again.status, 'REJECTED'); assert.equal(f.writes.length, 1);
  assert.deepEqual(await f.adapter.getEventSettings(eventId, signal()), before);
});

test('pending policy saves after a compatible feature change without reverting the M03 update', async () => {
  const f = setup(); await pendingPolicy(f);
  await changeShop(f.shopFixture, f.data[0], { features: { ...f.data[0].features, fixed_qr: true } });
  await confirm(f);
  assert.equal(f.editor.settings.getSnapshot().status, 'saved'); assert.equal(f.results.at(-1)?.status, 'SUCCEEDED');
  assert.equal((await f.adapter.getEventSettings(eventId, signal())).features.products, 'PROHIBITED');
  assert.equal(f.data[0].features.fixed_qr, true); assert.equal(f.data[0].features.products, false);
});

test('commit validates every active shop in the event, including a later CLOSED shop', async () => {
  const f = setup(); await pendingPolicy(f); assert.equal(f.data[1].status, 'CLOSED');
  await changeShop(f.shopFixture, f.data[1], { features: { ...f.data[1].features, products: true } });
  await confirm(f);
  assert.equal(f.editor.settings.getSnapshot().status, 'error');
  assert.match(f.editor.settings.getSnapshot().message, new RegExp(f.data[1].name));
  assert.equal((await f.adapter.getEventSettings(eventId, signal())).features.products, 'OPTIONAL');
});

test('a pending REQUIRED policy also rejects a latest shop that disabled the required feature', async () => {
  const f = setup();
  for (const shop of f.data.filter(s => s.event_id === eventId && s.status !== 'ARCHIVED')) {
    await changeShop(f.shopFixture, shop, { features: { ...shop.features, products: true } });
  }
  await f.editor.settings.load(); f.workspace.fixture.setScenario('pending');
  f.editor.settings.edit({ ...f.editor.settings.getSnapshot().draft!,
    features: { ...f.editor.settings.getSnapshot().draft!.features, products: 'REQUIRED' }, reason: '商品機能を必須に変更' });
  await f.editor.settings.save(); assert.equal(f.editor.settings.getSnapshot().status, 'pending');
  await changeShop(f.shopFixture, f.data[1], { features: { ...f.data[1].features, products: false } });
  await confirm(f); assert.equal(f.editor.settings.getSnapshot().status, 'error');
  assert.equal((await f.adapter.getEventSettings(eventId, signal())).features.products, 'OPTIONAL');
});

test('commit ignores shops from another event and retains the existing ARCHIVED exclusion', async () => {
  const f = setup(); await pendingPolicy(f);
  await changeShop(f.shopFixture, f.data[3], { features: { ...f.data[3].features, products: true } });
  await changeShop(f.shopFixture, f.data[2], { features: { ...f.data[2].features, products: true } });
  await confirm(f);
  assert.equal(f.editor.settings.getSnapshot().status, 'saved');
  assert.equal(f.data[3].event_id, eventIds[1]); assert.equal(f.data[3].features.products, true);
  assert.equal(f.data[2].status, 'ARCHIVED'); assert.equal(f.data[2].features.products, true);
});

test('a shop version change without incompatible features does not reject the pending policy', async () => {
  const f = setup(); await pendingPolicy(f); const version = f.data[0].version;
  await changeShop(f.shopFixture, f.data[0], { description: '店舗説明だけを更新' });
  assert.notEqual(f.data[0].version, version); await confirm(f);
  assert.equal(f.editor.settings.getSnapshot().status, 'saved'); assert.equal(f.data[0].description, '店舗説明だけを更新');
});

test('confirmation reads replacement scenario shop data while retaining unknown state, draft and original key', async () => {
  const f = setup(); await f.editor.settings.load(); f.workspace.fixture.setScenario('unknown');
  f.editor.settings.edit({ ...f.editor.settings.getSnapshot().draft!,
    features: { ...f.editor.settings.getSnapshot().draft!.features, products: 'PROHIBITED' }, reason: '商品機能を禁止' });
  await f.editor.settings.save(); const pending = f.editor.settings.getSnapshot();
  const replacement = structuredClone(f.data);
  f.workspace.fixture.setShopRecords(replacement); f.workspace.fixture.setScenario('success');
  const currentShops = createShopFixture('owner', 'normal', replacement, f.workspace.fixture.getShopPolicy);
  await changeShop(currentShops, replacement[0], { features: { ...replacement[0].features, products: true } });
  assert.equal(f.data[0].features.products, false); assert.equal(f.editor.settings.getSnapshot(), pending);
  await f.editor.settings.confirm(); assert.equal(f.results.at(-1)?.status, 'UNKNOWN');
  assert.equal(f.editor.settings.getSnapshot().status, 'pending');
  await f.editor.settings.confirm(); assert.equal(f.editor.settings.getSnapshot().status, 'error');
  assert.equal(f.editor.settings.getSnapshot().draft, pending.draft);
  assert.deepEqual(f.queries, [f.writes[0], f.writes[0]]); assert.equal(f.writes.length, 1);
  assert.equal((await f.adapter.getEventSettings(eventId, signal())).features.products, 'OPTIONAL');
});

test('guide confirmation does not apply shop feature policy validation', async () => {
  const f = setup(); await pendingPolicy(f); await confirm(f);
  await f.editor.guide.load(); f.editor.guide.edit({ ...f.editor.guide.getSnapshot().draft!, name: '保留した案内設定', reason: '案内だけを変更' });
  await f.editor.guide.save(); assert.equal(f.editor.guide.getSnapshot().status, 'pending');
  // A new server fixture example may already contradict the existing policy; guide edits do not change it.
  const replacement = structuredClone(f.data); replacement[0].features.products = true;
  f.workspace.fixture.setShopRecords(replacement);
  await f.editor.guide.confirm(); assert.equal(f.editor.guide.getSnapshot().status, 'pending');
  await f.editor.guide.confirm(); assert.equal(f.editor.guide.getSnapshot().status, 'saved');
  assert.equal(f.editor.guide.getSnapshot().resource?.name, '保留した案内設定');
  assert.equal(f.editor.settings.getSnapshot().status, 'saved');
});

test('a succeeded request is not revalidated or rolled back by later fixture changes', async () => {
  const f = setup(); await pendingPolicy(f); await confirm(f);
  const saved = await f.adapter.getEventSettings(eventId, signal());
  const replacement = structuredClone(f.data); replacement[0].features.products = true;
  f.workspace.fixture.setShopRecords(replacement);
  const result = await f.adapter.getMyTransactionResultByKey(eventId, 'updateEventSettings', f.writes[0].key, signal());
  assert.equal(result.status, 'SUCCEEDED'); assert.deepEqual(await f.adapter.getEventSettings(eventId, signal()), saved);
});
