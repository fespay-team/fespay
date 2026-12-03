import test from 'node:test';
import assert from 'node:assert/strict';
import type { CreateShop, Shop, UpdateShop } from '../contracts';
import { ManagementReadError } from '../adapter';
import { eventIds, shopIds, shops } from '../fixtures';
import { createSettingsFixture } from '../settingsAdapter';
import { settingsDraft, updateSettingsBody } from '../settingsModel';
import { createShopFixture, type ShopOperation } from '../shopAdapter';
import { shopDraft, updateShopBody } from '../shopModel';

const signal = () => new AbortController().signal;
const eventId = eventIds[0], shopId = shopIds[0];
const body = (shop: Shop, changes: Partial<UpdateShop> = {}) =>
  updateShopBody({ ...shopDraft(shop), ...changes, reason: '元の更新要求' }, shop.version);
function setup() {
  const data = structuredClone(shops), settings = createSettingsFixture('owner', data);
  let policyReads = 0;
  const fixture = createShopFixture('owner', 'normal', data, id => { policyReads++; return settings.getShopPolicy(id); });
  return { ...fixture, data, settings, policyReads: () => policyReads };
}
async function setFixedQrPolicy(f: ReturnType<typeof setup>, id: string, rule: 'OPTIONAL' | 'PROHIBITED' | 'REQUIRED') {
  const current = await f.settings.adapter.getEventSettings(id, signal()), draft = settingsDraft(current);
  draft.features.fixed_qr = rule; draft.reason = '機能ポリシーを更新';
  await f.settings.adapter.updateEventSettings(id, updateSettingsBody(draft, current), crypto.randomUUID(), signal());
}
async function finalRejection(f: ReturnType<typeof setup>, id: string, operation: ShopOperation, key: string) {
  assert.equal((await f.adapter.recoverShop(id, operation, key)).status, 'PENDING');
  const result = await f.adapter.recoverShop(id, operation, key);
  assert.equal(result.status, 'REJECTED'); if (result.status !== 'REJECTED') assert.fail('expected final rejection');
  return structuredClone(result.rejection);
}
async function failure(action: () => Promise<unknown>) {
  try { await action(); } catch (error) {
    if (!(error instanceof ManagementReadError)) throw error;
    return error;
  }
  assert.fail('expected a rejected replay');
}
async function rejectedUpdate() {
  const f = setup(), key = crypto.randomUUID(), original = body(f.data[0], { features: { ...f.data[0].features, fixed_qr: true } });
  f.setScenario('pending'); await f.adapter.updateShop(eventId, shopId, original, key, signal());
  await setFixedQrPolicy(f, eventId, 'PROHIBITED');
  const rejection = await finalRejection(f, eventId, 'updateShop', key);
  assert.equal(rejection.code, 'FEATURE_DEPENDENCY');
  return { ...f, key, original, rejection };
}

test('a final FEATURE_DEPENDENCY update replay preserves 422 and all error metadata without rerunning a now-valid mutation', async () => {
  const f = await rejectedUpdate();
  // Make a new execution valid; the original final refusal must still be replayed.
  await setFixedQrPolicy(f, eventId, 'OPTIONAL'); f.setScenario('success');
  const before = structuredClone(f.data), reads = f.policyReads();
  for (let i = 0; i < 2; i++) {
    const error = await failure(() => f.adapter.updateShop(eventId, shopId, f.original, f.key, signal()));
    assert.equal(error.status, 422); assert.deepEqual(error.body, f.rejection);
  }
  assert.equal(f.policyReads(), reads); // business/commit was not run again.
  assert.deepEqual(f.data, before); assert.equal(f.data[0].version, '1');
  const again = await f.adapter.recoverShop(eventId, 'updateShop', f.key);
  assert.equal(again.status, 'REJECTED');
});

test('a final FEATURE_DEPENDENCY create replay preserves 422 and metadata without inserting a shop', async () => {
  const f = setup(), id = eventIds[2], key = crypto.randomUUID(), original: CreateShop = { name: '未成立の店舗', description: '' };
  f.setScenario('pending'); assert.equal((await f.adapter.createShop(id, original, key, signal())).status, 202);
  await setFixedQrPolicy(f, id, 'REQUIRED'); // No existing shops in this event; the pending target still has fixed_qr=false.
  const rejection = await finalRejection(f, id, 'createShop', key);
  assert.equal(rejection.code, 'FEATURE_DEPENDENCY');
  await setFixedQrPolicy(f, id, 'OPTIONAL'); f.setScenario('success');
  const before = structuredClone(f.data), reads = f.policyReads();
  const error = await failure(() => f.adapter.createShop(id, original, key, signal()));
  assert.equal(error.status, 422); assert.deepEqual(error.body, rejection);
  assert.equal(f.policyReads(), reads); assert.deepEqual(f.data, before); assert.equal(f.data.length, shops.length);
  const mismatch = await failure(() => f.adapter.createShop(id, { ...original, name: '異なる要求' }, key, signal()));
  assert.equal(mismatch.status, 409); assert.equal(mismatch.body.code, 'IDEMPOTENCY_CONFLICT');
});

test('a final VERSION_CONFLICT replay preserves its original 409 message and metadata without changing the intervening resource', async () => {
  const f = setup(), key = crypto.randomUUID(), original = body(f.data[0], { name: '拒否される元要求' });
  f.setScenario('pending'); await f.adapter.updateShop(eventId, shopId, original, key, signal());
  f.setScenario('success'); await f.adapter.updateShop(eventId, shopId, body(f.data[0], { name: '先に成立した別要求' }), crypto.randomUUID(), signal());
  const rejection = await finalRejection(f, eventId, 'updateShop', key);
  assert.equal(rejection.code, 'VERSION_CONFLICT');
  const before = structuredClone(f.data), reads = f.policyReads();
  const error = await failure(() => f.adapter.updateShop(eventId, shopId, original, key, signal()));
  assert.equal(error.status, 409); assert.deepEqual(error.body, rejection);
  assert.equal(f.policyReads(), reads); assert.deepEqual(f.data, before); assert.equal(f.data[0].version, '2');
});

test('a saved rejection remains bound to the original actor, event, operation, shop, body and key', async () => {
  const f = await rejectedUpdate(), before = structuredClone(f.data);
  const mismatch = await failure(() => f.adapter.updateShop(eventId, shopId, { ...f.original, reason: '別の本文' }, f.key, signal()));
  assert.equal(mismatch.status, 409); assert.equal(mismatch.body.code, 'IDEMPOTENCY_CONFLICT');
  const otherShop = await failure(() => f.adapter.updateShop(eventId, shopIds[1], f.original, f.key, signal()));
  assert.equal(otherShop.status, 409); assert.equal(otherShop.body.code, 'IDEMPOTENCY_CONFLICT');
  const otherEvent = await failure(() => f.adapter.updateShop(eventIds[1], shopId, f.original, f.key, signal()));
  assert.equal(otherEvent.status, 404);
  assert.equal((await f.adapter.recoverShop(eventIds[1], 'updateShop', f.key)).status, 'UNKNOWN');
  assert.equal((await f.adapter.recoverShop(eventId, 'createShop', f.key)).status, 'UNKNOWN');
  assert.equal((await f.adapter.recoverShop(eventId, 'updateShop', crypto.randomUUID())).status, 'UNKNOWN');
  const otherActor = createShopFixture('owner-staff', 'normal', f.data, f.settings.getShopPolicy);
  assert.equal((await otherActor.adapter.getShop(eventId, shopId, signal())).shop_id, shopId);
  assert.equal((await otherActor.adapter.recoverShop(eventId, 'updateShop', f.key)).status, 'UNKNOWN');
  assert.deepEqual(f.data, before);
});

for (const mode of ['pending', 'unknown'] as const) test(`${mode} is not a final refusal and still confirms once, then replays its successful result`, async () => {
  const f = setup(), key = crypto.randomUUID(), original = body(f.data[0], { name: '未確定から成立する更新' });
  f.setScenario(mode);
  if (mode === 'unknown') await assert.rejects(f.adapter.updateShop(eventId, shopId, original, key, signal()), /fixture connection lost/);
  else assert.equal((await f.adapter.updateShop(eventId, shopId, original, key, signal())).status, 202);
  const before = structuredClone(f.data);
  assert.equal((await f.adapter.updateShop(eventId, shopId, original, key, signal())).status, 202);
  assert.deepEqual(f.data, before);
  assert.equal((await f.adapter.recoverShop(eventId, 'updateShop', key)).status, mode === 'unknown' ? 'UNKNOWN' : 'PENDING');
  assert.equal((await f.adapter.recoverShop(eventId, 'updateShop', key)).status, 'SUCCEEDED');
  const saved = structuredClone(f.data), reads = f.policyReads();
  const replay = await f.adapter.updateShop(eventId, shopId, original, key, signal());
  assert.equal(replay.status, 200); assert.equal(f.data[0].version, '2');
  assert.equal(f.policyReads(), reads); assert.deepEqual(f.data, saved);
});
