import test from 'node:test';
import assert from 'node:assert/strict';
import { eventIds, shops, type ProfileId, type ScenarioId } from '../fixtures';
import { createSettingsWorkspace, type SettingsWorkspace } from '../settingsState';
import type { SettingsOperation } from '../settingsAdapter';
import { updateSettingsBody } from '../settingsModel';

const signal = () => new AbortController().signal;
type Attempt = { eventId: string; operation: SettingsOperation; key: string };
function setup(profile: ProfileId = 'owner') {
  const workspace = createSettingsWorkspace(profile, structuredClone(shops));
  const adapter = workspace.fixture.adapter;
  const writes: Attempt[] = [], queries: Attempt[] = [], responses: string[] = [];
  const guide = adapter.updateEventGuide, settings = adapter.updateEventSettings, recover = adapter.getMyTransactionResultByKey;
  adapter.updateEventGuide = async (eventId, body, key, abort) => {
    writes.push({ eventId, operation: 'updateEventGuide', key });
    const result = await guide(eventId, body, key, abort);
    responses.push(result.status === 202 ? result.error.code : String(result.status)); return result;
  };
  adapter.updateEventSettings = async (eventId, body, key, abort) => {
    writes.push({ eventId, operation: 'updateEventSettings', key });
    const result = await settings(eventId, body, key, abort);
    responses.push(result.status === 202 ? result.error.code : String(result.status)); return result;
  };
  adapter.getMyTransactionResultByKey = async (eventId, operation, key, abort) => {
    queries.push({ eventId, operation, key }); return recover(eventId, operation, key, abort);
  };
  return { workspace, writes, queries, responses, editor: workspace.editor(eventIds[0], () => profile === 'owner') };
}
/** Same fixture-input replacement used by ManagementDemo's display scenario effect.
 * The React lifetime and scenario controls are also exercised in a real browser.
 */
function displayScenario(workspace: SettingsWorkspace, scenario: ScenarioId) {
  workspace.fixture.setShopRecords(scenario === 'empty-shops' ? [] : structuredClone(shops));
}

test('display scenario changes retain guide draft, original precise UTC values and its loaded resource', async () => {
  const f = setup(), read = f.workspace.fixture.adapter.getEventGuide;
  let serverName = '取得した案内';
  const hosting_window = { starts_at: '2026-10-15T01:00:00.123456Z', ends_at: '2026-10-16T09:00:00.654321Z' };
  f.workspace.fixture.adapter.getEventGuide = async (...args) => ({ ...await read(...args), name: serverName, hosting_window });
  await f.editor.guide.load();
  f.editor.guide.edit({ ...f.editor.guide.getSnapshot().draft!, name: '保持する編集中の案内', description: '未保存の説明', reason: '編集理由' });
  const before = f.editor.guide.getSnapshot();
  serverName = '新しい取得データの案内';
  for (const scenario of ['empty-shops', 'long-values', 'normal'] as const) {
    displayScenario(f.workspace, scenario); await f.editor.guide.load();
    assert.equal(f.workspace.editor(eventIds[0], () => true), f.editor);
    assert.equal(f.editor.guide.getSnapshot(), before);
    assert.deepEqual(f.editor.guide.getSnapshot().resource?.hosting_window, hosting_window);
    assert.equal(f.editor.guide.getSnapshot().draft?.dateOrigins['hosting_window.ends_at'].utc, hosting_window.ends_at);
  }
  assert.equal((await f.workspace.fixture.adapter.getEventGuide(eventIds[0], signal())).name, serverName);
  assert.equal(f.editor.guide.getSnapshot().draft?.name, '保持する編集中の案内');
});

test('guide 202 survives display scenario changes and confirms the original event/operation/key without another write', async () => {
  const f = setup(); await Promise.all([f.editor.guide.load(), f.editor.settings.load()]);
  const other = f.editor.settings.getSnapshot();
  f.workspace.fixture.setScenario('pending');
  f.editor.guide.edit({ ...f.editor.guide.getSnapshot().draft!, name: '保留中の案内', reason: '案内を更新' });
  await f.editor.guide.save(); const pending = f.editor.guide.getSnapshot();
  assert.equal(pending.status, 'pending'); assert.deepEqual(f.responses, ['REQUEST_IN_PROGRESS']);
  displayScenario(f.workspace, 'zero'); displayScenario(f.workspace, 'empty-shops');
  assert.equal(f.editor.guide.getSnapshot(), pending); assert.equal(f.editor.settings.getSnapshot(), other);
  await f.editor.guide.save(); assert.equal(f.writes.length, 1);
  await f.editor.guide.confirm(); assert.equal(f.editor.guide.getSnapshot().status, 'pending');
  await f.editor.guide.confirm(); assert.equal(f.editor.guide.getSnapshot().status, 'saved');
  assert.equal(f.editor.guide.getSnapshot().resource?.name, '保留中の案内');
  assert.deepEqual(f.queries, [f.writes[0], f.writes[0]]); assert.equal(f.writes.length, 1);
  assert.equal(f.editor.settings.getSnapshot(), other);
});

test('settings RESULT_UNKNOWN survives display scenario changes and keeps its original recovery key', async () => {
  const f = setup(); await Promise.all([f.editor.guide.load(), f.editor.settings.load()]);
  const other = f.editor.guide.getSnapshot();
  f.workspace.fixture.setScenario('unknown');
  f.editor.settings.edit({ ...f.editor.settings.getSnapshot().draft!, participation_terms: '結果不明でも保持する条件', reason: '業務設定を更新' });
  await f.editor.settings.save(); const pending = f.editor.settings.getSnapshot();
  assert.equal(pending.status, 'pending'); assert.deepEqual(f.responses, ['RESULT_UNKNOWN']);
  displayScenario(f.workspace, 'empty-shops'); displayScenario(f.workspace, 'normal');
  assert.equal(f.editor.settings.getSnapshot(), pending); assert.equal(f.editor.guide.getSnapshot(), other);
  await f.editor.settings.confirm(); assert.equal(f.editor.settings.getSnapshot().status, 'pending');
  assert.match(f.editor.settings.getSnapshot().message, /UNKNOWN/);
  await f.editor.settings.confirm(); assert.equal(f.editor.settings.getSnapshot().status, 'saved');
  assert.equal(f.editor.settings.getSnapshot().resource?.participation_terms, '結果不明でも保持する条件');
  assert.deepEqual(f.queries, [f.writes[0], f.writes[0]]); assert.equal(f.writes.length, 1);
  assert.equal(f.editor.guide.getSnapshot(), other);
});

test('display scenario changes preserve independent guide field errors and settings conflict/latest information', async () => {
  const f = setup(); await Promise.all([f.editor.guide.load(), f.editor.settings.load()]);
  f.editor.guide.edit({ ...f.editor.guide.getSnapshot().draft!, name: '案内だけの編集', reason: '案内を更新' });
  f.editor.settings.edit({ ...f.editor.settings.getSnapshot().draft!, participation_terms: '業務設定だけの編集', reason: '条件を更新' });
  f.workspace.fixture.setScenario('validation'); await f.editor.guide.save();
  f.workspace.fixture.setScenario('conflict'); await f.editor.settings.save(); await f.editor.settings.refreshConflict();
  const guide = f.editor.guide.getSnapshot(), settings = f.editor.settings.getSnapshot();
  assert.ok(guide.fields.name); assert.equal(settings.status, 'conflict'); assert.ok(settings.latest);
  displayScenario(f.workspace, 'empty-shops'); displayScenario(f.workspace, 'negative');
  assert.equal(f.editor.guide.getSnapshot(), guide); assert.equal(f.editor.settings.getSnapshot(), settings);
  assert.equal(guide.draft?.name, '案内だけの編集'); assert.equal(settings.draft?.participation_terms, '業務設定だけの編集');
});

test('event A to B to A retains each event draft across display scenario changes', async () => {
  const f = setup(), a = f.editor, b = f.workspace.editor(eventIds[1], () => true);
  await Promise.all([a.guide.load(), b.guide.load(), a.settings.load(), b.settings.load()]);
  a.guide.edit({ ...a.guide.getSnapshot().draft!, name: 'イベントAの案内', reason: 'Aの編集' });
  a.settings.edit({ ...a.settings.getSnapshot().draft!, participation_terms: 'イベントAの条件', reason: 'Aの条件' });
  displayScenario(f.workspace, 'zero');
  b.guide.edit({ ...b.guide.getSnapshot().draft!, name: 'イベントBの案内', reason: 'Bの編集' });
  b.settings.edit({ ...b.settings.getSnapshot().draft!, participation_terms: 'イベントBの条件', reason: 'Bの条件' });
  displayScenario(f.workspace, 'empty-shops');
  const returned = f.workspace.editor(eventIds[0], () => true);
  assert.equal(returned, a); assert.notEqual(a, b);
  assert.equal(returned.guide.getSnapshot().draft?.name, 'イベントAの案内');
  assert.equal(returned.settings.getSnapshot().draft?.participation_terms, 'イベントAの条件');
  assert.equal(b.guide.getSnapshot().draft?.name, 'イベントBの案内');
  assert.equal(b.settings.getSnapshot().draft?.participation_terms, 'イベントBの条件');
});

test('a new actor workspace cannot inherit another actor draft or pending command', async () => {
  const owner = setup(); await owner.editor.guide.load();
  owner.workspace.fixture.setScenario('pending');
  owner.editor.guide.edit({ ...owner.editor.guide.getSnapshot().draft!, name: '元主体の非公開draft', reason: '保留' });
  await owner.editor.guide.save(); const original = owner.writes[0];
  const operator = setup('operator'); displayScenario(operator.workspace, 'normal'); await operator.editor.guide.load();
  assert.ok(operator.editor.guide.getSnapshot().loadError);
  assert.equal(operator.editor.guide.getSnapshot().resource, undefined); assert.equal(operator.editor.guide.getSnapshot().draft, undefined);
  assert.notEqual(operator.editor.guide.getSnapshot().status, 'pending');
  await assert.rejects(operator.workspace.fixture.adapter.getMyTransactionResultByKey(original.eventId, original.operation, original.key, signal()));
  const freshOwner = setup(); await freshOwner.editor.guide.load();
  assert.notEqual(freshOwner.editor.guide.getSnapshot().draft?.name, '元主体の非公開draft');
  assert.notEqual(freshOwner.editor.guide.getSnapshot().status, 'pending');
});

for (const action of ['KEEP', 'SET', 'CLEAR'] as const) test(`password ${action} draft survives display scenario changes unchanged`, async () => {
  const f = setup(); await f.editor.settings.load();
  f.editor.settings.edit({ ...f.editor.settings.getSnapshot().draft!, participation_mode: action === 'SET' ? 'PASSWORD' : 'PUBLIC',
    passwordAction: action, newPassword: action === 'SET' ? 'fixture-only-password' : '', reason: '参加方式の編集' });
  const before = f.editor.settings.getSnapshot();
  displayScenario(f.workspace, 'empty-shops'); displayScenario(f.workspace, 'long-values'); await f.editor.settings.load();
  assert.equal(f.editor.settings.getSnapshot(), before);
  const change = updateSettingsBody(before.draft!, before.resource!).participation_password_change;
  assert.deepEqual(change, action === 'SET' ? { action, password: 'fixture-only-password' } : { action });
});

test('display scenario replacement updates shop fixture input while preserving M02 editing state', async () => {
  const f = setup(); await f.editor.settings.load();
  displayScenario(f.workspace, 'empty-shops');
  f.editor.settings.edit({ ...f.editor.settings.getSnapshot().draft!, features: { ...f.editor.settings.getSnapshot().draft!.features, products: 'PROHIBITED' }, reason: '現在店舗との整合性を確認' });
  const draft = f.editor.settings.getSnapshot().draft;
  displayScenario(f.workspace, 'normal'); await f.editor.settings.save();
  assert.equal(f.editor.settings.getSnapshot().status, 'error'); assert.ok(f.editor.settings.getSnapshot().fields['features.products']);
  assert.equal(f.editor.settings.getSnapshot().draft, draft);
});
