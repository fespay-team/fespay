import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Shop, UpdateShop } from '../contracts';
import { ManagementReadError } from '../adapter';
import { eventIds, grants, profiles, shops, type ProfileId } from '../fixtures';
import { createSettingsFixture } from '../settingsAdapter';
import { settingsDraft, updateSettingsBody } from '../settingsModel';
import { createShopFixture } from '../shopAdapter';
import { shopDraft, updateShopBody } from '../shopModel';

const eventId = eventIds[0], missing = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const signal = () => new AbortController().signal;
const initialGrants = structuredClone(grants);
afterEach(() => { grants.splice(0, grants.length, ...structuredClone(initialGrants)); });
function setup(actor: ProfileId = 'cashier') {
  const data = structuredClone(shops); data[0].visible = false; data[1].visible = false;
  const settings = createSettingsFixture('owner', data);
  return { ...createShopFixture(actor, 'normal', data, settings.getShopPolicy), data, settings };
}
const body = (shop: Shop, changes: Partial<UpdateShop> = {}) =>
  updateShopBody({ ...shopDraft(shop), ...changes, reason: '店舗を更新' }, shop.version);
async function failure(action: () => Promise<unknown>, status: number) {
  try { await action(); } catch (e) {
    assert.ok(e instanceof ManagementReadError); assert.equal(e.status, status); return { status: e.status, body: e.body };
  }
  assert.fail('expected failure');
}

test('missing, cross-event and out-of-scope private shops have identical complete GET and update errors, including invalid input', async () => {
  const f = setup(), before = structuredClone(f.data);
  const expected = await failure(() => f.adapter.getShop(eventId, missing, signal()), 404);
  assert.deepEqual(expected.body, { code: 'RESOURCE_NOT_FOUND', message: '選択イベント内の店舗を確認できません。', request_id: 'management-shop-fixture', retryable: false });
  for (const id of [missing, f.data[1].shop_id, f.data[2].shop_id, f.data[3].shop_id]) {
    assert.deepEqual(await failure(() => f.adapter.getShop(eventId, id, signal()), 404), expected);
    for (const input of [body(f.data[1]), {} as UpdateShop]) {
      assert.deepEqual(await failure(() => f.adapter.updateShop(eventId, id, input, crypto.randomUUID(), signal()), 404), expected);
    }
  }
  assert.deepEqual(f.data, before);
});

for (const actor of ['owner', 'manager', 'cashier'] as const) test(`${actor} retains access to its private shop; read-only update still returns 403`, async () => {
  const f = setup(actor), before = structuredClone(f.data);
  assert.deepEqual(await f.adapter.getShop(eventId, f.data[0].shop_id, signal()), f.data[0]);
  if (actor === 'cashier') {
    assert.equal((await failure(() => f.adapter.updateShop(eventId, f.data[0].shop_id, body(f.data[0]), crypto.randomUUID(), signal()), 403)).body.code, 'FORBIDDEN');
    assert.deepEqual(f.data, before);
  }
});

test('EVENT_OPERATOR retains visible-shop reads and 403 updates while private shops are concealed', async () => {
  const f = setup('operator'); f.data[0].visible = true;
  const before = structuredClone(f.data);
  assert.deepEqual(await f.adapter.getShop(eventId, f.data[0].shop_id, signal()), f.data[0]);
  assert.equal((await failure(() => f.adapter.updateShop(eventId, f.data[0].shop_id, body(f.data[0]), crypto.randomUUID(), signal()), 403)).body.code, 'FORBIDDEN');
  const expected = await failure(() => f.adapter.getShop(eventId, missing, signal()), 404);
  assert.deepEqual(await failure(() => f.adapter.getShop(eventId, f.data[1].shop_id, signal()), 404), expected);
  assert.deepEqual(f.data, before);
});

for (const outcome of ['success', 'FEATURE_DEPENDENCY', 'VERSION_CONFLICT', 'pending', 'unknown'] as const) test(`${outcome} update replay and recovery conceal a private shop after read access is lost`, async () => {
  const f = setup('manager'), shopId = f.data[0].shop_id, key = crypto.randomUUID();
  const original = body(f.data[0], { features: { ...f.data[0].features, fixed_qr: true } });
  f.setScenario(outcome === 'success' ? 'success' : outcome === 'unknown' ? 'unknown' : 'pending');
  if (outcome === 'unknown') await assert.rejects(f.adapter.updateShop(eventId, shopId, original, key, signal()), /fixture connection lost/);
  else assert.equal((await f.adapter.updateShop(eventId, shopId, original, key, signal())).status, outcome === 'success' ? 200 : 202);
  if (outcome === 'FEATURE_DEPENDENCY') {
    const current = await f.settings.adapter.getEventSettings(eventId, signal());
    await f.settings.adapter.updateEventSettings(eventId, updateSettingsBody({ ...settingsDraft(current),
      features: { ...current.features, fixed_qr: 'PROHIBITED' }, reason: '固定QRを禁止' }, current), crypto.randomUUID(), signal());
  } else if (outcome === 'VERSION_CONFLICT') {
    const owner = createShopFixture('owner', 'normal', f.data, f.settings.getShopPolicy);
    await owner.adapter.updateShop(eventId, shopId, body(f.data[0], { description: '先に成立した更新' }), crypto.randomUUID(), signal());
  }
  if (outcome === 'FEATURE_DEPENDENCY' || outcome === 'VERSION_CONFLICT') {
    await f.adapter.recoverShop(eventId, 'updateShop', key);
    const rejected = await f.adapter.recoverShop(eventId, 'updateShop', key);
    assert.equal(rejected.status, 'REJECTED'); if (rejected.status !== 'REJECTED') assert.fail('expected final rejection');
    assert.equal(rejected.rejection.code, outcome);
  }
  const grant = grants.find(g => g.account_id === profiles.find(p => p.id === 'manager')!.accountId && g.event_id === eventId)!;
  grant.active = false;
  const before = structuredClone(f.data), expected = await failure(() => f.adapter.getShop(eventId, missing, signal()), 404);
  assert.deepEqual(await failure(() => f.adapter.getShop(eventId, shopId, signal()), 404), expected);
  for (const input of [original, { ...original, reason: '異なる本文' }, {} as UpdateShop]) {
    assert.deepEqual(await failure(() => f.adapter.updateShop(eventId, shopId, input, key, signal()), 404), expected);
  }
  for (let i = 0; i < 2; i++) assert.deepEqual(await failure(() => f.adapter.recoverShop(eventId, 'updateShop', key), 404), expected);
  assert.equal((await f.adapter.recoverShop(eventId, 'updateShop', crypto.randomUUID())).status, 'UNKNOWN');
  assert.deepEqual(f.data, before);
});

test('authentication and temporary read failures retain their existing codes and retryability', async () => {
  const f = setup('manager'), before = structuredClone(f.data), shopId = f.data[0].shop_id;
  f.setScenario('auth-required');
  const auth = await failure(() => f.adapter.updateShop(eventId, shopId, body(f.data[0]), crypto.randomUUID(), signal()), 401);
  assert.equal(auth.body.code, 'AUTH_REQUIRED'); assert.equal(auth.body.retryable, false);
  f.setScenario('load-error');
  const unavailable = await failure(() => f.adapter.getShop(eventId, shopId, signal()), 503);
  assert.equal(unavailable.body.code, 'DEPENDENCY_UNAVAILABLE'); assert.equal(unavailable.body.retryable, true);
  const expected = await failure(() => f.adapter.getShop(eventId, missing, signal()), 404);
  assert.deepEqual(await failure(() => f.adapter.getShop(eventId, f.data[1].shop_id, signal()), 404), expected);
  assert.deepEqual(f.data, before);
});
