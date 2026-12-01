import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CreateShop, Shop, UpdateShop } from '../contracts';
import { allPages, ManagementReadError } from '../adapter';
import { eventIds, events, grants, page, profiles, shopIds, shops, type ProfileId } from '../fixtures';
import { canDisplayShopManagement, changeEvent, managementNavigation, mergeShopResources, validShopId, type DisplayAuthority } from '../model';
import { createSettingsFixture } from '../settingsAdapter';
import { SettingsValidationError, settingsDraft, updateSettingsBody } from '../settingsModel';
import { createShopFixture, type ShopAdapter, type ShopScenario } from '../shopAdapter';
import { createShopBody, shopDraft, shopFeatures, updateShopBody } from '../shopModel';
import { createShopCreator, createShopEditor, createShopWorkspace } from '../shopState';
import { ShopManagementPage } from '../pages/ShopManagement';
import { loadEventContext } from '../useManagement';

const signal = () => new AbortController().signal;
const eventId = eventIds[0], shopId = shopIds[0];
const key = () => crypto.randomUUID();
function authority(id: ProfileId): DisplayAuthority {
  const p = profiles.find(p => p.id === id)!;
  return { accountId: p.accountId, ownedEventIds: p.ownedEventIds, grants };
}
function setup(id: ProfileId = 'owner', mode: ShopScenario = 'success') {
  const data = structuredClone(shops), settings = createSettingsFixture('owner', data);
  const fixture = createShopFixture(id, 'normal', data, settings.getShopPolicy); fixture.setScenario(mode);
  const workspace = createShopWorkspace(fixture.adapter), a = authority(id);
  return { ...fixture, workspace, authority: a, data, settings, editor: workspace.editor(eventId, shopId, a), creator: workspace.creator(eventId, 'create', a) };
}
const body = (shop: Shop, changes: Partial<UpdateShop> = {}) => updateShopBody({ ...shopDraft(shop), reason: '店舗設定を更新', ...changes }, shop.version);
const apiError = (status: number, code?: string) => (e: unknown) => e instanceof ManagementReadError && e.status === status && (!code || e.body.code === code);
const schema = readFileSync(new URL('../../../../../../docs/design/api/openapi.yaml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
function exactFields(value: object, name: string) {
  const block = schema.split(`    ${name}:\n`)[1].split(/\n    [A-Z][A-Za-z]+:/)[0];
  const required = block.match(/      required:\n([\s\S]*?)      properties:/)![1].match(/(?<=      - )\w+/g)!.sort();
  assert.deepEqual(Object.keys(value).sort(), required);
}

test('M03 bodies and Shop responses match the adopted OpenAPI required fields', async () => {
  exactFields(createShopBody({ name: '新店舗', description: '' }), 'CreateShop');
  const b = body(shops[0]); exactFields(b, 'UpdateShop'); exactFields(b.features, 'ShopFeatures');
  const f = setup(); const response = await f.adapter.createShop(eventId, { name: '新店舗', description: '' }, key(), signal());
  assert.equal(response.status, 201);
  exactFields(response.data, 'Shop');
});

test('owner creates a shop and the existing paginated list immediately sees it', async () => {
  const f = setup(); f.creator.edit({ name: '新しい店舗', description: '説明' }); await f.creator.save();
  const state = f.creator.getSnapshot(); assert.equal(state.status, 'saved'); assert.equal(state.resource?.event_id, eventId);
  assert.equal(state.resource?.status, 'CLOSED'); assert.equal(state.resource?.visible, false);
  const list = await allPages(cursor => f.adapter.listEventShops(eventId, { cursor, limit: 1 }, signal()), signal());
  assert.ok(list.some(s => s.shop_id === state.resource?.shop_id));
  await f.creator.save(); assert.equal(f.data.length, shops.length + 1);
  f.creator.startAnother(); f.creator.edit({ name: '二つ目', description: '' }); await f.creator.save();
  assert.equal(f.data.length, shops.length + 2);
});

for (const id of ['owner', 'manager'] as const) test(`${id} edits its target shop with expected_version and keeps every returned field`, async () => {
  const f = setup(id); await f.editor.load(); f.editor.edit({ ...f.editor.getSnapshot().draft!, name: '更新した店舗', reason: '名称を変更' }); await f.editor.save();
  assert.equal(f.editor.getSnapshot().status, 'saved'); assert.equal(f.editor.getSnapshot().resource?.version, '2');
  assert.equal((await f.adapter.getShop(eventId, shopId, signal())).name, '更新した店舗');
});

test('owner without any grant retains ownership; grants never imply ownership', () => {
  assert.equal(canDisplayShopManagement({ ...authority('owner'), grants: [] }, eventId, shopId), true);
  assert.equal(canDisplayShopManagement(authority('operator'), eventId, shopId), false);
  assert.equal(canDisplayShopManagement({ ...authority('manager'), ownedEventIds: [] }, eventId, shopId), true);
});

test('manager has M03 before shop selection but cannot create or edit another shop', async () => {
  const f = setup('manager');
  assert.ok(managementNavigation(f.authority, eventId, null).some(n => n.id === 'M03' && n.available));
  await assert.rejects(f.adapter.createShop(eventId, { name: '禁止', description: '' }, key(), signal()), apiError(403));
  await assert.rejects(f.adapter.updateShop(eventId, shopIds[1], body(shops[1]), key(), signal()), apiError(403));
  await assert.rejects(f.adapter.getShop(eventId, shopIds[2], signal()), apiError(404, 'RESOURCE_NOT_FOUND')); // Private, unassigned shop.
  assert.deepEqual((await f.adapter.listEventShops(eventId, {}, signal())).items.map(s => s.shop_id), [shopId]);
  f.creator.edit({ name: '禁止', description: '' }); await f.creator.save(); assert.equal(f.creator.getSnapshot().status, 'error');
});

test('all profiles reject a shop_id from another event on GET and update', async () => {
  for (const id of ['owner', 'manager', 'operator', 'cashier', 'revoked'] as const) {
    const f = setup(id);
    await assert.rejects(f.adapter.getShop(eventIds[1], shopId, signal()), apiError(404));
    await assert.rejects(f.adapter.updateShop(eventIds[1], shopId, body(shops[0]), key(), signal()), apiError(404));
    assert.deepEqual(f.data, shops);
  }
});

test('conflict and explicit refresh preserve the draft until user accepts the new version', async () => {
  const f = setup('owner', 'conflict'); await f.editor.load();
  f.editor.edit({ ...f.editor.getSnapshot().draft!, name: '編集中の名前', reason: '更新理由' });
  const draft = structuredClone(f.editor.getSnapshot().draft); await f.editor.save();
  assert.equal(f.editor.getSnapshot().status, 'conflict'); assert.deepEqual(f.editor.getSnapshot().draft, draft);
  await f.editor.refreshConflict(); assert.deepEqual(f.editor.getSnapshot().draft, draft); assert.equal(f.editor.getSnapshot().resource?.version, '1');
  assert.equal(f.editor.getSnapshot().latest?.version, '2'); f.editor.acceptLatestVersion();
  assert.deepEqual(f.editor.getSnapshot().draft, draft); await f.editor.save(); assert.equal(f.editor.getSnapshot().resource?.version, '3');
});

test('reload and external updates do not overwrite edits; version conflicts keep the full body', async () => {
  const f = setup(); await f.editor.load(); f.editor.edit({ ...f.editor.getSnapshot().draft!, description: '未保存の説明', reason: '修正' });
  const draft = structuredClone(f.editor.getSnapshot().draft);
  await f.adapter.updateShop(eventId, shopId, body(shops[0], { description: '外部更新' }), key(), signal());
  await f.editor.load(); assert.deepEqual(f.editor.getSnapshot().draft, draft);
  await f.editor.save(); assert.equal(f.editor.getSnapshot().status, 'conflict'); assert.deepEqual(f.editor.getSnapshot().draft, draft);
});

for (const mode of ['validation', 'feature-dependency'] as const) test(`${mode} shows API errors on their individual fields and retains input`, async () => {
  const f = setup('owner', mode); await f.editor.load();
  f.editor.edit({ ...f.editor.getSnapshot().draft!, reason: '更新' }); const draft = f.editor.getSnapshot().draft;
  await f.editor.save(); assert.equal(f.editor.getSnapshot().status, 'error');
  assert.ok(f.editor.getSnapshot().fields[mode === 'validation' ? 'name' : 'features.mobile_orders']); assert.deepEqual(f.editor.getSnapshot().draft, draft);
});

test('text boundaries count Unicode characters and whitespace-only reason is refused', () => {
  createShopBody({ name: '😀'.repeat(100), description: 'あ'.repeat(1000) });
  updateShopBody({ ...shopDraft(shops[0]), reason: '😀'.repeat(1000) }, '9007199254740993123456789');
  for (const [field, value] of [['name', ''], ['name', '😀'.repeat(101)], ['description', 'あ'.repeat(1001)], ['reason', ''], ['reason', ' \n　'], ['reason', 'あ'.repeat(1001)]]) {
    assert.throws(() => body(shops[0], { [field]: value }), (e: unknown) => e instanceof SettingsValidationError && Boolean(e.fields[field]));
  }
  assert.equal(createShopBody({ name: ' ', description: '' }).name, ' '); // name has no nonblank rule in the contract.
});

test('fixture rejects missing/extra fields and non-boolean features according to the contract', async () => {
  const f = setup();
  await assert.rejects(f.adapter.createShop(eventId, { name: '新店舗', description: '', status: 'OPEN' } as CreateShop, key(), signal()), apiError(422));
  const b = body(shops[0]); delete (b as Partial<UpdateShop>).visible;
  await assert.rejects(f.adapter.updateShop(eventId, shopId, b, key(), signal()), apiError(422));
  await assert.rejects(f.adapter.updateShop(eventId, shopId, { ...body(shops[0]), features: { ...shops[0].features, inventory: 'false' } } as unknown as UpdateShop, key(), signal()), apiError(422));
});

test('OPEN/CLOSED/ARCHIVED and independent visible/accepting flags round-trip without coercion', async () => {
  const f = setup();
  for (const status of ['OPEN', 'CLOSED', 'ARCHIVED'] as const) for (const visible of [false, true]) for (const accepting_new_payments of [false, true]) {
    const current = await f.adapter.getShop(eventId, shopId, signal()), b = body(current, { status, visible, accepting_new_payments });
    await f.adapter.updateShop(eventId, shopId, b, key(), signal());
    const actual = await f.adapter.getShop(eventId, shopId, signal());
    assert.equal(actual.status, status); assert.equal(actual.visible, visible); assert.equal(actual.accepting_new_payments, accepting_new_payments); assert.deepEqual(actual.features, b.features);
  }
});

test('all eight feature values including explicit false round-trip with arbitrary precision versions', async () => {
  const f = setup(); f.data[0].version = '9007199254740993123456789';
  const policy = f.settings.getShopPolicy(eventId);
  const fixture = createShopFixture('owner', 'normal', f.data, () => ({ ...policy, mobile_orders_enabled: true }));
  for (const enabled of [false, true]) {
    const current = await fixture.adapter.getShop(eventId, shopId, signal()), features = shopFeatures(() => enabled);
    const b = body(current, { status: 'CLOSED', features });
    await fixture.adapter.updateShop(eventId, shopId, b, key(), signal());
    assert.deepEqual((await fixture.adapter.getShop(eventId, shopId, signal())).features, features);
  }
  assert.equal(f.data[0].version, '9007199254740993123456791');
});

test('fixture enforces organizer policy and feature dependencies, while FE submits them for API judgment', async () => {
  const f = setup();
  for (const features of [{ ...shops[0].features, products: false }, { ...shops[0].features, mobile_orders: true }, { ...shops[0].features, payment_a: false, payment_b: false, fixed_qr: false }]) {
    const b = body(shops[0], { features }); // local validation does not claim final business acceptance.
    await assert.rejects(f.adapter.updateShop(eventId, shopId, b, key(), signal()), apiError(422, 'FEATURE_DEPENDENCY'));
  }
  const settings = await f.settings.adapter.getEventSettings(eventIds[2], signal());
  const d = settingsDraft(settings); d.reason = 'ポリシー変更'; d.features.fixed_qr = 'REQUIRED'; d.features.products = 'PROHIBITED';
  await f.settings.adapter.updateEventSettings(eventIds[2], updateSettingsBody(d, settings), key(), signal());
  const response = await f.adapter.createShop(eventIds[2], { name: '条件を継承', description: '' }, key(), signal());
  assert.equal(response.status, 201);
  assert.equal(response.data.features.fixed_qr, true); assert.equal(response.data.features.products, false);
});

for (const mode of ['pending', 'unknown', 'unavailable'] as const) for (const operation of ['create', 'update'] as const) test(`${operation} ${mode} holds original work and confirms without duplicate commands`, async () => {
  const f = setup('owner', mode), controller = operation === 'create' ? f.creator : f.editor;
  await controller.load();
  if (operation === 'create') f.creator.edit({ name: '確認中の作成', description: '' });
  else f.editor.edit({ ...f.editor.getSnapshot().draft!, name: '確認中の編集', reason: '更新' });
  const before = structuredClone(controller.getSnapshot().draft); await controller.save();
  assert.equal(controller.getSnapshot().status, 'pending'); await controller.save(); assert.deepEqual(controller.getSnapshot().draft, before);
  await controller.confirm(); assert.equal(controller.getSnapshot().status, 'pending');
  await controller.confirm(); assert.equal(controller.getSnapshot().status, 'saved'); assert.equal(f.data.length, shops.length + (operation === 'create' ? 1 : 0));
});

test('a version change while pending is rejected and preserves the draft', async () => {
  const f = setup('owner', 'pending'); await f.editor.load();
  f.editor.edit({ ...f.editor.getSnapshot().draft!, name: '保留中の入力', reason: '更新' }); await f.editor.save();
  f.setScenario('success'); await f.adapter.updateShop(eventId, shopId, body(shops[0], { name: '先に成立' }), key(), signal());
  await f.editor.confirm(); await f.editor.confirm(); assert.equal(f.editor.getSnapshot().status, 'conflict');
  assert.equal(f.editor.getSnapshot().draft?.name, '保留中の入力'); assert.equal(f.data[0].name, '先に成立');
});

test('successful replay ignores old expected_version and rejects changed body/target with the same key', async () => {
  const f = setup(), original = body(shops[0]), originalKey = key();
  await f.adapter.updateShop(eventId, shopId, original, originalKey, signal());
  await f.adapter.updateShop(eventId, shopId, body(f.data[0], { name: '後の更新' }), key(), signal());
  const replay = await f.adapter.updateShop(eventId, shopId, original, originalKey, signal());
  assert.equal(replay.status, 200); assert.equal(f.data[0].version, '3');
  await assert.rejects(f.adapter.updateShop(eventId, shopId, { ...original, name: '違う送信内容' }, originalKey, signal()), apiError(409, 'IDEMPOTENCY_CONFLICT'));
  await assert.rejects(f.adapter.updateShop(eventId, shopIds[1], original, originalKey, signal()), apiError(409, 'IDEMPOTENCY_CONFLICT'));
});

test('event and shop switches isolate selected IDs, drafts, pending requests and creation state', async () => {
  const f = setup('owner', 'pending'); await f.editor.load(); f.editor.edit({ ...f.editor.getSnapshot().draft!, name: '旧イベントの入力', reason: '更新' }); await f.editor.save();
  const next = changeEvent(eventIds[1]); assert.equal(next.shopId, null); assert.equal(validShopId(next.eventId!, shopId, f.data), null);
  const other = f.workspace.editor(eventIds[1], shopIds[3], f.authority); await other.load(); assert.equal(other.getSnapshot().resource?.shop_id, shopIds[3]);
  assert.notEqual(other.getSnapshot().draft?.name, '旧イベントの入力'); assert.equal(f.workspace.creator(eventIds[1], 'create', f.authority).getSnapshot().draft?.name, '');
  assert.equal(f.workspace.editor(eventId, shopId, f.authority), f.editor); await f.editor.confirm(); await f.editor.confirm();
  assert.equal(other.getSnapshot().resource?.version, '1'); assert.equal(f.data[3].name, shops[3].name);
});

test('wrong-event or wrong-shop responses are never installed as an editor resource', async () => {
  const f = setup();
  for (const wrong of [shops[1], shops[3]]) {
    const adapter: ShopAdapter = { ...f.adapter, getShop: async () => wrong };
    const editor = createShopEditor(adapter, eventId, shopId, () => f.authority); await editor.load();
    assert.ok(editor.getSnapshot().loadError); assert.equal(editor.getSnapshot().resource, undefined);
  }
});

test('a late saved response cannot roll back a newer list or import another event', () => {
  const newer = { ...shops[0], name: '新しい一覧', version: '9007199254740993123456791' };
  const older = { ...shops[0], name: '遅れた保存応答', version: '9007199254740993123456790' };
  assert.deepEqual(mergeShopResources(eventId, [newer], [older, shops[3]]), [newer]);
  assert.deepEqual(mergeShopResources(eventId, [older], [newer]), [newer]);
});

test('a manager save cannot revive a private shop omitted from the refreshed viewable list', async () => {
  const f = setup('manager'); await f.editor.load();
  const before = await allPages(cursor => f.adapter.listEventShops(eventId, { cursor }, signal()), signal());
  assert.deepEqual(before.map(s => s.shop_id), [shopId]);
  f.editor.edit({ ...f.editor.getSnapshot().draft!, name: '閲覧終了した店舗A', description: '店舗Aの非公開情報', visible: false, reason: '非公開に変更' });
  await f.editor.save(); const saved = f.editor.getSnapshot().resource!;
  assert.equal(f.editor.getSnapshot().status, 'saved');
  assert.equal(mergeShopResources(eventId, before, [saved])[0].name, saved.name);
  const refreshed = await loadEventContext({ ...f.adapter,
    listEventShops: async () => page([]), listEventSuspensions: async () => page([]),
  }, f.authority.accountId, [], eventId, signal());
  const displayed = mergeShopResources(eventId, refreshed.shops, [saved]);
  assert.deepEqual(displayed, []);
  assert.equal(validShopId(eventId, shopId, displayed), null);
});

test('scope refresh from manager A to B hides all saved A data and keeps drafts attached to their shops', async () => {
  const f = setup('manager');
  const originalGrant = grants.find(g => g.account_id === f.authority.accountId && g.event_id === eventId)!;
  let scopedShops = [f.data[0]], scopedGrants = [originalGrant];
  // Simulate new server read results, without adding a grant-changing operation.
  const adapter: ShopAdapter = { ...f.adapter,
    listGrants: async () => page(scopedGrants), listEventShops: async () => page(scopedShops), listEventSuspensions: async () => page([]),
    getShop: async (e, s) => {
      const shop = scopedShops.find(shop => shop.event_id === e && shop.shop_id === s);
      assert.ok(shop); return structuredClone(shop);
    },
  };
  const workspace = createShopWorkspace(adapter);
  const initial = await loadEventContext(adapter, f.authority.accountId, [], eventId, signal());
  const editorA = workspace.editor(eventId, shopId, initial.authority); await editorA.load();
  editorA.edit({ ...editorA.getSnapshot().draft!, name: 'PRIVATE_SHOP_A', description: 'PRIVATE_DESCRIPTION_A', visible: false, reason: '非公開に変更' });
  await editorA.save(); const saved = editorA.getSnapshot().resource!;
  assert.equal(editorA.getSnapshot().status, 'saved');
  editorA.edit({ ...editorA.getSnapshot().draft!, name: 'UNSAVED_DRAFT_A', reason: '店舗Aだけの下書き' });
  const draftA = structuredClone(editorA.getSnapshot().draft);
  scopedShops = [f.data[1]];
  scopedGrants = [{ ...originalGrant, scope: { role: 'SHOP_MANAGER', shop_id: shopIds[1], permissions: [] } }];
  const refreshed = await loadEventContext(adapter, f.authority.accountId, [], eventId, signal());
  const displayed = mergeShopResources(eventId, refreshed.shops, [saved]);
  let selected = validShopId(eventId, shopId, displayed);
  assert.equal(selected, null); assert.deepEqual(displayed, [f.data[1]]);
  const html = renderToStaticMarkup(createElement(ShopManagementPage, { eventId, shops: displayed, shopId: selected, authority: refreshed.authority, workspace, onSelect: () => {}, onSaved: () => {} }));
  assert.doesNotMatch(html, /PRIVATE_SHOP_A|PRIVATE_DESCRIPTION_A|UNSAVED_DRAFT_A|shop-edit-name/);
  const editorB = workspace.editor(eventId, shopIds[1], refreshed.authority); await editorB.load();
  assert.equal(editorB.getSnapshot().draft?.name, shops[1].name);
  assert.deepEqual(editorA.getSnapshot().draft, draftA);
  // A later scope expansion does not restore the selection that was cleared.
  scopedShops = [f.data[0], f.data[1]];
  selected = validShopId(eventId, selected, mergeShopResources(eventId, scopedShops, [saved]));
  assert.equal(selected, null);
});

test('an owner without grants displays current listed shops but cannot revive an omitted saved shop', () => {
  const f = setup(), owner = { ...f.authority, grants: [] };
  const displayed = mergeShopResources(eventId, [shops[1], shops[2]], [{ ...shops[0], version: '99' }]);
  assert.deepEqual(displayed, [shops[1], shops[2]]);
  const html = renderToStaticMarkup(createElement(ShopManagementPage, { eventId, shops: displayed, shopId: null, authority: owner, workspace: f.workspace, onSelect: () => {}, onSaved: () => {} }));
  assert.match(html, /ドリンクスタンド|旧グッズ販売所|shop-create-name/);
  assert.doesNotMatch(html, /あおぞら食堂/);
});

test('saved shops from another event cannot join or overwrite the current viewable set', () => {
  const foreignWithSameId = { ...shops[0], event_id: eventIds[1], name: '別イベントの情報', version: '99' };
  assert.deepEqual(mergeShopResources(eventId, shops, [shops[3], foreignWithSameId]), shops.filter(s => s.event_id === eventId));
  assert.deepEqual(mergeShopResources(eventIds[1], [shops[3]], shops.slice(0, 3)), [shops[3]]);
});

test('a save immediately refreshes all fields of a currently listed shop without expanding membership', async () => {
  const f = setup('manager'), listed = structuredClone([f.data[0]]); await f.editor.load();
  f.editor.edit({ ...f.editor.getSnapshot().draft!, name: '保存直後の店舗', description: '保存直後の説明', status: 'CLOSED', visible: false,
    accepting_new_payments: false, features: { ...shops[0].features, amount_input: false, fixed_qr: true }, reason: '店舗設定を更新' });
  await f.editor.save(); const saved = f.editor.getSnapshot().resource!;
  assert.equal(f.editor.getSnapshot().status, 'saved');
  const displayed = mergeShopResources(eventId, listed, [saved, shops[1]]);
  assert.deepEqual(displayed, [saved]); assert.equal(validShopId(eventId, shopId, displayed), shopId);
});

test('a newly created shop joins the owner view only after the current list confirms membership', async () => {
  const f = setup();
  const before = await allPages(cursor => f.adapter.listEventShops(eventId, { cursor }, signal()), signal());
  f.creator.edit({ name: '新規店舗の閲覧確認', description: '' }); await f.creator.save();
  const created = f.creator.getSnapshot().resource!;
  assert.equal(f.creator.getSnapshot().status, 'saved');
  assert.ok(!mergeShopResources(eventId, before, [created]).some(s => s.shop_id === created.shop_id));
  const refreshed = await loadEventContext(f.adapter, f.authority.accountId, events, eventId, signal());
  const displayed = mergeShopResources(eventId, refreshed.shops, [created]);
  assert.equal(displayed.filter(s => s.shop_id === created.shop_id).length, 1);
  assert.deepEqual(displayed.find(s => s.shop_id === created.shop_id), created);
});

test('a matching GET cannot prove command success and failed recovery keeps pending input', async () => {
  const f = setup();
  const adapter: ShopAdapter = { ...f.adapter, updateShop: async () => { throw new Error('response lost'); }, recoverShop: async () => { throw new Error('recovery unavailable'); } };
  const editor = createShopEditor(adapter, eventId, shopId, () => f.authority); await editor.load();
  editor.edit({ ...editor.getSnapshot().draft!, reason: '理由だけ変更' }); await editor.save(); await editor.confirm();
  assert.equal(editor.getSnapshot().status, 'pending'); assert.equal(editor.getSnapshot().draft?.reason, '理由だけ変更');
});

test('revoked display authority prevents edits and writes even with a cached resource', async () => {
  const f = setup('manager'); await f.editor.load();
  f.workspace.editor(eventId, shopId, { ...f.authority, grants: [] });
  f.editor.edit({ ...f.editor.getSnapshot().draft!, name: '拒否', reason: '更新' }); await f.editor.save();
  assert.equal(f.editor.getSnapshot().status, 'error'); assert.equal(f.data[0].name, shops[0].name);
});

test('M03 markup hides creation from managers, omits other-shop actions and exposes labeled keyboard-native fields', async () => {
  const owner = setup(), manager = setup('manager'); await manager.editor.load();
  manager.setScenario('validation'); manager.editor.edit({ ...manager.editor.getSnapshot().draft!, reason: '確認' }); await manager.editor.save();
  const html = (f: ReturnType<typeof setup>, id: string | null = shopId) => renderToStaticMarkup(createElement(ShopManagementPage, { eventId, shops: f.data, shopId: id, authority: f.authority, workspace: f.workspace, onSelect: () => {}, onSaved: () => {} }));
  assert.match(html(owner), /id="shop-create-name"/); const m = html(manager);
  assert.doesNotMatch(m, /shop-create|ドリンクスタンドを編集/); assert.match(m, /<button[^>]*type="button"[^>]*>あおぞら食堂を編集/);
  assert.match(m, /<label for="shop-edit-name">店舗名<\/label>/);
  assert.match(m, /id="shop-edit-name"[^>]*aria-invalid="true"[^>]*aria-describedby="shop-edit-name-help shop-edit-name-error"/);
  assert.match(m, /id="shop-edit-name-error"/); assert.match(m, /<fieldset[^>]*><legend>店舗の機能<\/legend>/);
  assert.equal((m.match(/type="checkbox"/g) ?? []).length, 10); assert.match(m, /<button type="submit"/);
  assert.doesNotMatch(html(manager, shopIds[1]), /shop-edit-name/);
});
