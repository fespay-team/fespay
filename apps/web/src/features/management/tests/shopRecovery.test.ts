import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { CreateShop, Shop, UpdateShop } from '../contracts';
import { ManagementReadError } from '../adapter';
import { eventIds, grants, profiles, shopIds, shops, type ProfileId } from '../fixtures';
import { createSettingsFixture } from '../settingsAdapter';
import { createShopFixture, type ShopScenario } from '../shopAdapter';
import { shopDraft, updateShopBody } from '../shopModel';
import { settingsDraft, updateSettingsBody } from '../settingsModel';

const signal = () => new AbortController().signal;
const eventId = eventIds[0], shopId = shopIds[0];
const initialGrants = structuredClone(grants), initialOwnership = profiles.map(p => p.ownedEventIds);
afterEach(() => {
  grants.splice(0, grants.length, ...structuredClone(initialGrants));
  profiles.forEach((p, i) => { p.ownedEventIds = initialOwnership[i]; });
});
function setup(profile: ProfileId = 'manager', mode: ShopScenario = 'success') {
  const data = structuredClone(shops), settings = createSettingsFixture('owner', data);
  let policyReads = 0;
  const fixture = createShopFixture(profile, 'normal', data, id => { policyReads++; return settings.getShopPolicy(id); }); fixture.setScenario(mode);
  return { ...fixture, data, settings, policyReads: () => policyReads };
}
const body = (shop: Shop, changes: Partial<UpdateShop> = {}) =>
  updateShopBody({ ...shopDraft(shop), ...changes, reason: '元の店舗更新要求' }, shop.version);
const error = (status: number, code: string) => (e: unknown) => e instanceof ManagementReadError && e.status === status && e.body.code === code;
function cashier(profile: ProfileId, targetShop = shopId) {
  const accountId = profiles.find(p => p.id === profile)!.accountId;
  const grant = grants.find(g => g.account_id === accountId && g.event_id === eventId)!;
  const scope = initialGrants.find(g => g.scope.role === 'CASHIER')!.scope;
  if (scope.role !== 'CASHIER') assert.fail('expected cashier fixture');
  grant.scope = { ...structuredClone(scope), shop_id: targetShop };
}

async function rejectedUpdate(code: 'FEATURE_DEPENDENCY' | 'VERSION_CONFLICT') {
  const f = setup('manager', 'pending'), key = crypto.randomUUID();
  const original = body(f.data[0], { features: { ...f.data[0].features, fixed_qr: true } });
  assert.equal((await f.adapter.updateShop(eventId, shopId, original, key, signal())).status, 202);
  if (code === 'FEATURE_DEPENDENCY') {
    const current = await f.settings.adapter.getEventSettings(eventId, signal());
    await f.settings.adapter.updateEventSettings(eventId, updateSettingsBody({ ...settingsDraft(current),
      features: { ...current.features, fixed_qr: 'PROHIBITED' }, reason: '保留中に固定QRを禁止' }, current), crypto.randomUUID(), signal());
  } else {
    const owner = createShopFixture('owner', 'normal', f.data, f.settings.getShopPolicy);
    await owner.adapter.updateShop(eventId, shopId, body(f.data[0], { description: '先に成立した店舗更新' }), crypto.randomUUID(), signal());
  }
  assert.equal((await f.adapter.recoverShop(eventId, 'updateShop', key)).status, 'PENDING');
  const result = await f.adapter.recoverShop(eventId, 'updateShop', key);
  assert.equal(result.status, 'REJECTED'); if (result.status !== 'REJECTED') assert.fail('expected final rejection');
  assert.equal(result.rejection.code, code);
  return { ...f, key, original, rejection: structuredClone(result.rejection) };
}

for (const code of ['FEATURE_DEPENDENCY', 'VERSION_CONFLICT'] as const) test(`a final ${code} update uses current read authority for recovery and exact replay, preserving the original error and resource`, async () => {
  const f = await rejectedUpdate(code);
  // A later compatible policy must not cause the rejected command to execute again.
  if (code === 'FEATURE_DEPENDENCY') {
    const current = await f.settings.adapter.getEventSettings(eventId, signal());
    await f.settings.adapter.updateEventSettings(eventId, updateSettingsBody({ ...settingsDraft(current),
      features: { ...current.features, fixed_qr: 'OPTIONAL' }, reason: '固定QRを再び許可' }, current), crypto.randomUUID(), signal());
  }
  f.setScenario('success'); cashier('manager');
  const before = structuredClone(f.data), reads = f.policyReads();
  assert.equal((await f.adapter.getShop(eventId, shopId, signal())).shop_id, shopId);
  for (let i = 0; i < 2; i++) {
    const result = await f.adapter.recoverShop(eventId, 'updateShop', f.key);
    assert.equal(result.status, 'REJECTED'); if (result.status !== 'REJECTED') assert.fail('expected original rejection');
    assert.deepEqual(result.rejection, f.rejection);
    await assert.rejects(f.adapter.updateShop(eventId, shopId, f.original, f.key, signal()), (e: unknown) => {
      assert.ok(e instanceof ManagementReadError); assert.equal(e.status, code === 'FEATURE_DEPENDENCY' ? 422 : 409);
      assert.deepEqual(e.body, f.rejection); return true;
    });
  }
  assert.equal(f.policyReads(), reads); assert.deepEqual(f.data, before);
  await assert.rejects(f.adapter.updateShop(eventId, shopId, body(f.data[0]), crypto.randomUUID(), signal()), error(403, 'FORBIDDEN'));
  const grant = grants.find(g => g.account_id === profiles.find(p => p.id === 'manager')!.accountId && g.event_id === eventId)!;
  grant.active = false;
  await assert.rejects(f.adapter.getShop(eventId, shopId, signal()), error(403, 'FORBIDDEN'));
  await assert.rejects(f.adapter.recoverShop(eventId, 'updateShop', f.key), error(403, 'FORBIDDEN'));
  await assert.rejects(f.adapter.updateShop(eventId, shopId, f.original, f.key, signal()), error(403, 'FORBIDDEN'));
  assert.equal(f.policyReads(), reads); assert.deepEqual(f.data, before);
});

test('read-authorized rejected update recovery remains bound to actor, event, operation, original shop, body and key', async () => {
  const f = await rejectedUpdate('FEATURE_DEPENDENCY'); cashier('manager');
  const before = structuredClone(f.data), reads = f.policyReads();
  for (const changes of [{ reason: '異なる本文' }, { features: { ...f.original.features, fixed_qr: false } }]) {
    await assert.rejects(f.adapter.updateShop(eventId, shopId, { ...f.original, ...changes }, f.key, signal()), error(409, 'IDEMPOTENCY_CONFLICT'));
  }
  await assert.rejects(f.adapter.updateShop(eventId, shopIds[1], f.original, f.key, signal()), error(409, 'IDEMPOTENCY_CONFLICT'));
  await assert.rejects(f.adapter.updateShop(eventIds[1], shopId, f.original, f.key, signal()), error(404, 'RESOURCE_NOT_FOUND'));
  await assert.rejects(f.adapter.updateShop(eventId, shopId, f.original, crypto.randomUUID(), signal()), error(403, 'FORBIDDEN'));
  for (const [id, op, key] of [
    [eventIds[1], 'updateShop', f.key], [eventId, 'createShop', f.key], [eventId, 'updateShop', crypto.randomUUID()],
  ] as const) assert.equal((await f.adapter.recoverShop(id, op, key)).status, 'UNKNOWN');
  for (const actor of ['cashier', 'owner'] as const) {
    const other = createShopFixture(actor, 'normal', f.data, f.settings.getShopPolicy);
    assert.equal((await other.adapter.getShop(eventId, shopId, signal())).shop_id, shopId);
    assert.equal((await other.adapter.recoverShop(eventId, 'updateShop', f.key)).status, 'UNKNOWN');
    if (actor === 'cashier') await assert.rejects(other.adapter.updateShop(eventId, shopId, f.original, f.key, signal()), error(403, 'FORBIDDEN'));
  }
  assert.equal(f.policyReads(), reads); assert.deepEqual(f.data, before);
});

test('a rejected create retains owner authorization without reading its nonexistent target', async () => {
  const f = setup('owner', 'pending'), id = eventIds[2], key = crypto.randomUUID(), original = { name: '拒否された作成', description: '' };
  assert.equal((await f.adapter.createShop(id, original, key, signal())).status, 202);
  const current = await f.settings.adapter.getEventSettings(id, signal());
  await f.settings.adapter.updateEventSettings(id, updateSettingsBody({ ...settingsDraft(current),
    features: { ...current.features, fixed_qr: 'REQUIRED' }, reason: '保留中に固定QRを必須化' }, current), crypto.randomUUID(), signal());
  await f.adapter.recoverShop(id, 'createShop', key);
  const result = await f.adapter.recoverShop(id, 'createShop', key);
  assert.equal(result.status, 'REJECTED'); if (result.status !== 'REJECTED') assert.fail('expected final rejection');
  const rejection = structuredClone(result.rejection), before = structuredClone(f.data), reads = f.policyReads();
  const owner = profiles.find(p => p.id === 'owner')!; owner.ownedEventIds = [];
  await assert.rejects(f.adapter.recoverShop(id, 'createShop', key), error(403, 'FORBIDDEN'));
  await assert.rejects(f.adapter.createShop(id, original, key, signal()), error(403, 'FORBIDDEN'));
  owner.ownedEventIds = initialOwnership[profiles.indexOf(owner)];
  const recovered = await f.adapter.recoverShop(id, 'createShop', key);
  assert.equal(recovered.status, 'REJECTED'); if (recovered.status !== 'REJECTED') assert.fail('expected original rejection');
  assert.deepEqual(recovered.rejection, rejection);
  await assert.rejects(f.adapter.createShop(id, original, key, signal()), (e: unknown) => {
    assert.ok(e instanceof ManagementReadError); assert.equal(e.status, 422); assert.deepEqual(e.body, rejection); return true;
  });
  assert.equal(f.policyReads(), reads); assert.deepEqual(f.data, before);
});

test('a former shop manager can replay and recover its committed update as a current cashier but cannot submit a new update', async () => {
  const f = setup(), key = crypto.randomUUID(), original = body(f.data[0], { name: '成立済みの更新' });
  await f.adapter.updateShop(eventId, shopId, original, key, signal());
  const owner = createShopFixture('owner', 'normal', f.data, f.settings.getShopPolicy);
  await owner.adapter.updateShop(eventId, shopId, body(f.data[0], { name: '別の操作で更新された現在の店舗' }), crypto.randomUUID(), signal());
  cashier('manager');
  const saved = structuredClone(f.data);
  assert.equal((await f.adapter.getShop(eventId, shopId, signal())).name, saved[0].name);
  const replay = await f.adapter.updateShop(eventId, shopId, original, key, signal());
  assert.equal(replay.status, 200); if (replay.status !== 200) assert.fail('expected committed response');
  assert.equal(replay.data.shop_id, shopId); assert.equal(replay.data.name, saved[0].name); assert.equal(replay.data.version, '3');
  const recovered = await f.adapter.recoverShop(eventId, 'updateShop', key);
  assert.equal(recovered.status, 'SUCCEEDED'); if (recovered.status !== 'SUCCEEDED') assert.fail('expected original result');
  assert.equal(recovered.data?.shop_id, shopId); assert.deepEqual(f.data, saved);
  await assert.rejects(f.adapter.updateShop(eventId, shopId, body(f.data[0], { name: '新しい更新' }), crypto.randomUUID(), signal()), error(403, 'FORBIDDEN'));
  assert.deepEqual(f.data, saved);
});

test('committed update replay rejects another shop, event, key or body and never changes stored shops', async () => {
  const f = setup(), key = crypto.randomUUID(), original = body(f.data[0]);
  await f.adapter.updateShop(eventId, shopId, original, key, signal()); cashier('manager');
  const saved = structuredClone(f.data);
  await assert.rejects(f.adapter.updateShop(eventId, shopIds[1], original, key, signal()), error(409, 'IDEMPOTENCY_CONFLICT'));
  await assert.rejects(f.adapter.updateShop(eventIds[1], shopId, original, key, signal()), error(404, 'RESOURCE_NOT_FOUND'));
  assert.equal((await f.adapter.recoverShop(eventIds[1], 'updateShop', key)).status, 'UNKNOWN');
  assert.equal((await f.adapter.recoverShop(eventId, 'updateShop', crypto.randomUUID())).status, 'UNKNOWN');
  for (const changes of [
    { name: '異なる店舗名' }, { description: '異なる説明' }, { reason: '異なる理由' }, { expected_version: '2' },
    { status: 'CLOSED' as const }, { visible: false }, { accepting_new_payments: false },
    { features: { ...original.features, fixed_qr: true } },
  ]) await assert.rejects(f.adapter.updateShop(eventId, shopId, { ...original, ...changes }, key, signal()), error(409, 'IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(f.data, saved);
});

test('another actor with current update authority cannot recover the original actor command or replay its stale body', async () => {
  const f = setup(), key = crypto.randomUUID(), original = body(f.data[0]);
  await f.adapter.updateShop(eventId, shopId, original, key, signal());
  const other = createShopFixture('owner', 'normal', f.data, f.settings.getShopPolicy), saved = structuredClone(f.data);
  assert.equal((await other.adapter.getShop(eventId, shopId, signal())).shop_id, shopId);
  assert.equal((await other.adapter.recoverShop(eventId, 'updateShop', key)).status, 'UNKNOWN');
  await assert.rejects(other.adapter.updateShop(eventId, shopId, original, key, signal()), error(409, 'VERSION_CONFLICT'));
  assert.deepEqual(f.data, saved);
});

test('a committed update is inaccessible after current getShop authority is revoked, even while the shop is visible', async () => {
  const f = setup(), key = crypto.randomUUID(), original = body(f.data[0]);
  await f.adapter.updateShop(eventId, shopId, original, key, signal());
  grants.find(g => g.account_id === profiles.find(p => p.id === 'manager')!.accountId && g.event_id === eventId)!.active = false;
  const saved = structuredClone(f.data);
  await assert.rejects(f.adapter.getShop(eventId, shopId, signal()), error(403, 'FORBIDDEN'));
  await assert.rejects(f.adapter.updateShop(eventId, shopId, original, key, signal()), error(403, 'FORBIDDEN'));
  await assert.rejects(f.adapter.recoverShop(eventId, 'updateShop', key), error(403, 'FORBIDDEN'));
  assert.deepEqual(f.data, saved);
});

test('a former owner can recover its committed create only through current shop read authority and cannot create another shop', async () => {
  const f = setup('owner'), key = crypto.randomUUID(), original: CreateShop = { name: '成立済みの新店舗', description: '元の作成要求' };
  const created = await f.adapter.createShop(eventId, original, key, signal());
  assert.equal(created.status, 201); if (created.status !== 201) assert.fail('expected created shop');
  profiles.find(p => p.id === 'owner')!.ownedEventIds = []; cashier('owner', created.data.shop_id);
  const saved = structuredClone(f.data);
  assert.equal((await f.adapter.getShop(eventId, created.data.shop_id, signal())).shop_id, created.data.shop_id);
  const replay = await f.adapter.createShop(eventId, original, key, signal());
  assert.equal(replay.status, 201); if (replay.status !== 201) assert.fail('expected original create');
  assert.equal(replay.data.shop_id, created.data.shop_id);
  const recovered = await f.adapter.recoverShop(eventId, 'createShop', key);
  assert.equal(recovered.status, 'SUCCEEDED'); if (recovered.status !== 'SUCCEEDED') assert.fail('expected original create result');
  assert.equal(recovered.data?.shop_id, created.data.shop_id);
  await assert.rejects(f.adapter.createShop(eventId, original, crypto.randomUUID(), signal()), error(403, 'FORBIDDEN'));
  await assert.rejects(f.adapter.createShop(eventId, { ...original, description: '別の要求' }, key, signal()), error(409, 'IDEMPOTENCY_CONFLICT'));
  await assert.rejects(f.adapter.createShop(eventIds[1], original, key, signal()), error(403, 'FORBIDDEN'));
  assert.equal((await f.adapter.recoverShop(eventIds[1], 'createShop', key)).status, 'UNKNOWN');
  assert.deepEqual(f.data, saved);
});

test('past ownership alone cannot authorize replay or recovery of a committed create', async () => {
  const f = setup('owner'), key = crypto.randomUUID(), original = { name: '現在は照会不可', description: '' };
  const created = await f.adapter.createShop(eventId, original, key, signal());
  if (created.status !== 201) assert.fail('expected created shop');
  assert.equal(created.data.visible, false); // Losing ownership conceals this private shop.
  profiles.find(p => p.id === 'owner')!.ownedEventIds = [];
  const saved = structuredClone(f.data);
  await assert.rejects(f.adapter.getShop(eventId, created.data.shop_id, signal()), error(404, 'RESOURCE_NOT_FOUND'));
  await assert.rejects(f.adapter.createShop(eventId, original, key, signal()), error(404, 'RESOURCE_NOT_FOUND'));
  await assert.rejects(f.adapter.recoverShop(eventId, 'createShop', key), error(404, 'RESOURCE_NOT_FOUND'));
  assert.deepEqual(f.data, saved);
});

test('committed create recovery remains actor-bound and create/update operation-bound', async () => {
  const f = setup('owner'), key = crypto.randomUUID(), original = { name: '元の作成', description: '' };
  const created = await f.adapter.createShop(eventId, original, key, signal());
  if (created.status !== 201) assert.fail('expected created shop');
  const other = createShopFixture('manager', 'normal', f.data, f.settings.getShopPolicy), saved = structuredClone(f.data);
  assert.equal((await other.adapter.recoverShop(eventId, 'createShop', key)).status, 'UNKNOWN');
  await assert.rejects(other.adapter.createShop(eventId, original, key, signal()), error(403, 'FORBIDDEN'));
  assert.equal((await f.adapter.recoverShop(eventId, 'updateShop', key)).status, 'UNKNOWN');
  const updateKey = crypto.randomUUID(); await f.adapter.updateShop(eventId, shopId, body(f.data[0]), updateKey, signal());
  assert.equal((await f.adapter.recoverShop(eventId, 'createShop', updateKey)).status, 'UNKNOWN');
  assert.deepEqual(f.data.slice(1), saved.slice(1)); assert.equal(f.data.length, saved.length);
});

for (const mode of ['pending', 'unknown'] as const) for (const operation of ['createShop', 'updateShop'] as const) {
  test(`${operation} ${mode} cannot commit with read-only authority and never uses committed replay authorization`, async () => {
    const profile = operation === 'createShop' ? 'owner' : 'manager';
    const f = setup(profile, mode), key = crypto.randomUUID();
    const original = operation === 'createShop' ? { name: '未成立の作成', description: '' } : body(f.data[0], { name: '未成立の更新' });
    const write = () => operation === 'createShop'
      ? f.adapter.createShop(eventId, original as CreateShop, key, signal())
      : f.adapter.updateShop(eventId, shopId, original as UpdateShop, key, signal());
    if (mode === 'unknown') await assert.rejects(write(), /fixture connection lost/);
    else assert.equal((await write()).status, 202);
    const saved = structuredClone(f.data);
    assert.equal((await f.adapter.recoverShop(eventId, operation, key)).status, mode === 'unknown' ? 'UNKNOWN' : 'PENDING');
    if (operation === 'createShop') profiles.find(p => p.id === 'owner')!.ownedEventIds = [];
    cashier(profile);
    assert.equal((await f.adapter.getShop(eventId, shopId, signal())).shop_id, shopId);
    await assert.rejects(write(), error(403, 'FORBIDDEN'));
    for (let i = 0; i < 3; i++) await assert.rejects(f.adapter.recoverShop(eventId, operation, key), error(403, 'FORBIDDEN'));
    assert.deepEqual(f.data, saved);
  });
}

test('pending shop confirmation still checks the latest event policy before committing', async () => {
  const f = setup('manager', 'pending'), key = crypto.randomUUID();
  await f.adapter.updateShop(eventId, shopId, body(f.data[0], { features: { ...f.data[0].features, fixed_qr: true } }), key, signal());
  const settings = await f.settings.adapter.getEventSettings(eventId, signal());
  // The pending shop effect has not enabled fixed QR yet, so the M02 restriction is valid now.
  const draft = settingsDraft(settings); draft.features.fixed_qr = 'PROHIBITED'; draft.reason = '固定QRを禁止';
  await f.settings.adapter.updateEventSettings(eventId, updateSettingsBody(draft, settings), crypto.randomUUID(), signal());
  assert.equal((await f.adapter.recoverShop(eventId, 'updateShop', key)).status, 'PENDING');
  const result = await f.adapter.recoverShop(eventId, 'updateShop', key);
  assert.equal(result.status, 'REJECTED'); if (result.status !== 'REJECTED') assert.fail('expected final rejection');
  assert.equal(result.rejection.code, 'FEATURE_DEPENDENCY'); assert.deepEqual(f.data, shops);
});
