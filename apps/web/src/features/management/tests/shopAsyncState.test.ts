import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ApiError, Shop, UpdateShop } from '../contracts';
import { ManagementReadError } from '../adapter';
import { eventIds, grants, profiles, shopIds, shops } from '../fixtures';
import { validShopId, type DisplayAuthority } from '../model';
import { ShopManagementPage } from '../pages/ShopManagement';
import { createSettingsFixture } from '../settingsAdapter';
import { createShopFixture, type ShopAdapter } from '../shopAdapter';
import { createShopWorkspace, type ShopWorkspace } from '../shopState';

const eventId = eventIds[0], shopId = shopIds[0];
type Write = { eventId: string; shopId: string; body: UpdateShop; key: string };
type Query = { eventId: string; operation: 'createShop' | 'updateShop'; key: string };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function setup() {
  const data = structuredClone(shops), settings = createSettingsFixture('owner', data);
  let policyReads = 0;
  const fixture = createShopFixture('owner', 'normal', data, id => { policyReads++; return settings.getShopPolicy(id); });
  const profile = profiles.find(p => p.id === 'owner')!;
  const authority: DisplayAuthority = { accountId: profile.accountId, ownedEventIds: profile.ownedEventIds, grants };
  return { ...fixture, data, authority, policyReads: () => policyReads };
}
// Independent expected DTO: every field is checked, including false values and the original version.
function expectedBody(): UpdateShop {
  return { expected_version: '1', name: '店舗Aの編集', description: '店舗Aの未保存の説明', status: 'CLOSED',
    visible: false, accepting_new_payments: false,
    features: { amount_input: false, payment_a: true, payment_b: false, fixed_qr: true, products: true, inventory: false, orders: true, mobile_orders: false },
    reason: '店舗Aの更新理由' };
}
function editOriginal(editor: ReturnType<ShopWorkspace['editor']>) {
  const expected = expectedBody(), { expected_version: _, ...draft } = expected;
  editor.edit(structuredClone(draft)); return expected;
}
function render(f: ReturnType<typeof setup>, workspace: ShopWorkspace, selected: string | null = shopId) {
  return renderToStaticMarkup(createElement(ShopManagementPage, {
    eventId, shops: f.data, shopId: selected, authority: f.authority, workspace, onSelect: () => {}, onSaved: () => {},
  }));
}

test('parallel saves send exactly one complete update with one original key and increment the shop version only once', async () => {
  const f = setup(), gate = deferred(), writes: Write[] = [], executed: Write[] = [];
  const adapter: ShopAdapter = { ...f.adapter, updateShop: async (e, s, body, key, signal) => {
    writes.push({ eventId: e, shopId: s, body: structuredClone(body), key });
    await gate.promise;
    executed.push({ eventId: e, shopId: s, body: structuredClone(body), key });
    return f.adapter.updateShop(e, s, body, key, signal);
  } };
  const workspace = createShopWorkspace(adapter), editor = workspace.editor(eventId, shopId, f.authority);
  await editor.load(); const expected = editOriginal(editor), before = structuredClone(f.data);
  const saves = [editor.save(), editor.save(), editor.save()];
  try {
    assert.equal(editor.getSnapshot().status, 'saving'); assert.equal(writes.length, 1); assert.equal(executed.length, 0);
    assert.ok(writes[0].key); assert.deepEqual(writes[0], { eventId, shopId, key: writes[0].key, body: expected });
    editor.edit({ ...editor.getSnapshot().draft!, name: '保存中に差し替えない' });
    assert.equal(editor.getSnapshot().draft?.name, expected.name); assert.deepEqual(f.data, before);
  } finally { gate.resolve(); await Promise.all(saves); }
  assert.deepEqual(executed, writes); assert.equal(writes.length, 1);
  assert.equal(editor.getSnapshot().status, 'saved'); assert.equal(f.data[0].version, '2');
  const { expected_version: _, reason: __, ...values } = expected;
  assert.deepEqual(f.data[0], { ...before[0], ...values, version: '2', checked_at: f.data[0].checked_at });
  assert.deepEqual(f.data.slice(1), before.slice(1));
});

for (const mode of ['pending', 'unknown'] as const) test(`${mode} confirm bursts query once per burst with the original key and commit only once`, async () => {
  const f = setup(), writes: Write[] = [], queries: Query[] = [];
  f.setScenario(mode); let gate = deferred();
  const adapter: ShopAdapter = { ...f.adapter,
    updateShop: async (e, s, body, key, signal) => {
      writes.push({ eventId: e, shopId: s, body: structuredClone(body), key });
      return f.adapter.updateShop(e, s, body, key, signal);
    },
    recoverShop: async (e, operation, key) => {
      queries.push({ eventId: e, operation, key }); const held = gate;
      await held.promise; return f.adapter.recoverShop(e, operation, key);
    },
  };
  const workspace = createShopWorkspace(adapter), editor = workspace.editor(eventId, shopId, f.authority);
  await editor.load(); const expected = editOriginal(editor); await editor.save();
  assert.equal(editor.getSnapshot().status, 'pending'); assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { eventId, shopId, key: writes[0].key, body: expected });
  const before = structuredClone(f.data), draft = editor.getSnapshot().draft, acceptedReads = f.policyReads();
  const statuses: string[] = []; let previous = editor.getSnapshot().status;
  const unsubscribe = editor.subscribe(() => { const status = editor.getSnapshot().status; if (status !== previous) statuses.push(status); previous = status; });
  for (const phase of [0, 1]) {
    gate = deferred();
    const confirmations = [editor.confirm(), editor.confirm(), editor.confirm()];
    try {
      assert.equal(queries.length, phase + 1); assert.equal(editor.getSnapshot().checking, true);
      assert.deepEqual(queries[phase], { eventId, operation: 'updateShop', key: writes[0].key });
      await editor.save(); assert.equal(writes.length, 1);
      assert.deepEqual(f.data, before); assert.equal(editor.getSnapshot().draft, draft);
      assert.equal(f.policyReads(), acceptedReads);
    } finally { gate.resolve(); await Promise.all(confirmations); }
    if (phase === 0) {
      assert.equal(editor.getSnapshot().status, 'pending');
      assert.match(editor.getSnapshot().message, mode === 'unknown' ? /UNKNOWN/ : /PENDING/);
      assert.deepEqual(f.data, before); assert.equal(f.policyReads(), acceptedReads);
    }
  }
  const saved = structuredClone(f.data);
  await Promise.all([editor.confirm(), editor.confirm()]); unsubscribe();
  assert.equal(queries.length, 2); assert.equal(writes.length, 1);
  assert.deepEqual(queries, [0, 1].map(() => ({ eventId, operation: 'updateShop', key: writes[0].key })));
  assert.equal(f.policyReads(), acceptedReads + 1); assert.deepEqual(statuses, ['saved']);
  assert.equal(editor.getSnapshot().status, 'saved'); assert.equal(f.data[0].version, '2');
  assert.equal(f.data[0].name, expected.name); assert.deepEqual(f.data, saved);
});

test('late shop A load cannot replace selected shop B resource, unsaved draft, status or edit form', async () => {
  const f = setup(), gate = deferred(), entered = deferred(), reads: { eventId: string; shopId: string }[] = [];
  Object.assign(f.data[0], { name: 'LATE_NAME_A', description: 'LATE_DESCRIPTION_A', status: 'ARCHIVED' });
  f.data[1].description = '店舗Bの正本説明';
  const adapter: ShopAdapter = { ...f.adapter, getShop: async (e, s, signal) => {
    reads.push({ eventId: e, shopId: s }); const response = await f.adapter.getShop(e, s, signal);
    if (s === shopId) { entered.resolve(); await gate.promise; }
    return response;
  } };
  const workspace = createShopWorkspace(adapter); let selected: string | null = shopId;
  const editorA = workspace.editor(eventId, selected, f.authority), loadA = editorA.load();
  await entered.promise;
  let editorB: ReturnType<ShopWorkspace['editor']>;
  let before: ReturnType<ReturnType<ShopWorkspace['editor']>['getSnapshot']>;
  let htmlBefore: string;
  try {
    selected = validShopId(eventId, shopIds[1], f.data);
    assert.equal(selected, shopIds[1]); editorB = workspace.editor(eventId, selected!, f.authority); await editorB.load();
    editorB.edit({ ...editorB.getSnapshot().draft!, description: '店舗Bだけの未保存draft', reason: '店舗Bだけの理由' });
    before = editorB.getSnapshot(); htmlBefore = render(f, workspace, selected);
    assert.equal(editorA.getSnapshot().loading, true); assert.equal(editorA.getSnapshot().resource, undefined);
  } finally { gate.resolve(); await loadA; }
  assert.deepEqual(reads, [{ eventId, shopId }, { eventId, shopId: shopIds[1] }]);
  assert.equal(selected, shopIds[1]); assert.equal(editorB!.getSnapshot(), before!);
  assert.equal(editorB!.getSnapshot().resource?.shop_id, shopIds[1]);
  assert.equal(editorB!.getSnapshot().resource?.status, 'CLOSED');
  assert.equal(editorB!.getSnapshot().draft?.description, '店舗Bだけの未保存draft');
  assert.equal(editorA.getSnapshot().draft?.name, 'LATE_NAME_A');
  assert.equal(render(f, workspace, selected), htmlBefore!);
  // The list legitimately contains A; inspect B's edit section specifically.
  const editForm = htmlBefore!.match(/<section[^>]*aria-labelledby="shop-edit-title"[\s\S]*?<\/section>/)![0];
  assert.doesNotMatch(editForm, /LATE_NAME_A|LATE_DESCRIPTION_A/);
  assert.match(editForm, /value="CLOSED" selected=""/);
  assert.doesNotMatch(editForm, /value="ARCHIVED" selected=""/);
});

test('a direct adapter 202 RESULT_UNKNOWN retains the original full request and confirms it without another write', async () => {
  const f = setup(), writes: Write[] = [], queries: Query[] = [], returnedCodes: string[] = [];
  f.setScenario('pending');
  const adapter: ShopAdapter = { ...f.adapter,
    updateShop: async (e, s, body, key, signal) => {
      writes.push({ eventId: e, shopId: s, body: structuredClone(body), key });
      const accepted = await f.adapter.updateShop(e, s, body, key, signal);
      if (accepted.status !== 202) assert.fail('expected unresolved fixture request');
      returnedCodes.push('RESULT_UNKNOWN');
      return { status: 202, error: { ...accepted.error, code: 'RESULT_UNKNOWN' } };
    },
    recoverShop: async (e, operation, key) => {
      queries.push({ eventId: e, operation, key }); return f.adapter.recoverShop(e, operation, key);
    },
  };
  const workspace = createShopWorkspace(adapter), editor = workspace.editor(eventId, shopId, f.authority);
  await editor.load(); const expected = editOriginal(editor), draft = editor.getSnapshot().draft, before = structuredClone(f.data);
  await editor.save(); assert.deepEqual(returnedCodes, ['RESULT_UNKNOWN']);
  assert.equal(editor.getSnapshot().status, 'pending'); assert.match(editor.getSnapshot().message, /確認中/);
  assert.equal(editor.getSnapshot().draft, draft); assert.deepEqual(f.data, before);
  await editor.save(); assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { eventId, shopId, key: writes[0].key, body: expected });
  await editor.confirm(); assert.equal(editor.getSnapshot().status, 'pending');
  await editor.confirm(); assert.equal(editor.getSnapshot().status, 'saved');
  assert.deepEqual(queries, [0, 1].map(() => ({ eventId, operation: 'updateShop', key: writes[0].key })));
  assert.equal(writes.length, 1); assert.equal(f.data[0].version, '2');
});

test('multiple BODY field_errors each mark their own update input, preserve the draft and allow correction', async () => {
  const f = setup(), writes: Write[] = [];
  const fields: NonNullable<ApiError['field_errors']> = [
    { location: 'BODY', field: '/name', reason: 'OUT_OF_RANGE' },
    { location: 'BODY', field: '/description', reason: 'OUT_OF_RANGE' },
    { location: 'BODY', field: '/reason', reason: 'INVALID_COMBINATION' },
    { location: 'BODY', field: '/features/inventory', reason: 'INVALID_COMBINATION' },
  ];
  const adapter: ShopAdapter = { ...f.adapter, updateShop: async (e, s, body, key, signal) => {
    writes.push({ eventId: e, shopId: s, body: structuredClone(body), key });
    if (writes.length === 1) throw new ManagementReadError(422, {
      code: 'VALIDATION_ERROR', message: '複数の入力項目を確認してください。', request_id: 'multiple-field-errors', retryable: false, field_errors: fields,
    });
    return f.adapter.updateShop(e, s, body, key, signal);
  } };
  const workspace = createShopWorkspace(adapter), editor = workspace.editor(eventId, shopId, f.authority);
  await editor.load(); const expected = editOriginal(editor), draft = editor.getSnapshot().draft, before = structuredClone(f.data);
  await editor.save(); const state = editor.getSnapshot(), html = render(f, workspace);
  assert.equal(state.status, 'error'); assert.equal(state.draft, draft); assert.deepEqual(f.data, before);
  assert.deepEqual(Object.keys(state.fields).sort(), ['name', 'description', 'reason', 'features.inventory'].sort());
  for (const id of ['shop-edit-name', 'shop-edit-description', 'shop-edit-reason', 'shop-edit-features.inventory']) {
    const tag = [...html.matchAll(/<(?:input|textarea|select)\b[^>]*>/g)].map(m => m[0]).find(tag => tag.includes(`id="${id}"`));
    assert.ok(tag, id); assert.match(tag, /aria-invalid="true"/);
    assert.ok(tag.match(/aria-describedby="([^"]+)"/)![1].split(' ').includes(`${id}-error`), id);
    assert.ok(html.includes(`<p id="${id}-error" class="mg-field-error">入力エラー：`), id);
  }
  assert.doesNotMatch(html.match(/<fieldset class="mg-settings-fields"[^>]*>/)![0], /disabled/);
  assert.doesNotMatch(html.match(/<button type="submit"[^>]*>/)![0], /disabled/);
  assert.deepEqual(writes[0], { eventId, shopId, key: writes[0].key, body: expected });
  editor.edit({ ...draft!, name: '修正した店舗名', description: '修正した説明', reason: '修正した理由' });
  assert.equal(editor.getSnapshot().status, 'idle'); assert.deepEqual(editor.getSnapshot().fields, {});
  await editor.save(); assert.equal(editor.getSnapshot().status, 'saved'); assert.equal(f.data[0].version, '2');
  assert.equal(writes.length, 2); assert.notEqual(writes[1].key, writes[0].key);
  assert.deepEqual(writes[1].body, { ...expected, name: '修正した店舗名', description: '修正した説明', reason: '修正した理由' });
});

test('a parent features error retains its group path and whole-form guidance without assigning it to an individual checkbox', async () => {
  const f = setup();
  const adapter: ShopAdapter = { ...f.adapter, updateShop: async () => { throw new ManagementReadError(422, {
    code: 'FEATURE_DEPENDENCY', message: '店舗の機能設定の組合せを確認してください。', request_id: 'parent-features-error', retryable: false,
    field_errors: [{ location: 'BODY', field: '/features', reason: 'INVALID_COMBINATION' }],
  }); } };
  const workspace = createShopWorkspace(adapter), editor = workspace.editor(eventId, shopId, f.authority);
  await editor.load(); editOriginal(editor); const draft = editor.getSnapshot().draft;
  await editor.save(); const html = render(f, workspace);
  assert.equal(editor.getSnapshot().status, 'error'); assert.equal(editor.getSnapshot().draft, draft);
  assert.deepEqual(Object.keys(editor.getSnapshot().fields), ['features']);
  assert.match(html, /店舗の機能設定の組合せを確認してください。/);
  assert.match(html, /入力エラーのある項目を修正してください。/);
  const checkboxes = [...html.matchAll(/<input\b[^>]*>/g)].map(m => m[0]).filter(tag => tag.includes('id="shop-edit-features.'));
  assert.equal(checkboxes.length, 8); assert.ok(checkboxes.every(tag => !tag.includes('aria-invalid="true"')));
});
