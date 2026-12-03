import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { eventIds, grants, profiles, shops } from '../fixtures';
import { createSettingsWorkspace } from '../settingsState';
import { createShopFixture } from '../shopAdapter';
import { createShopWorkspace } from '../shopState';
import { SaveStatus } from '../pages/EventSettings';
import { ShopManagementPage } from '../pages/ShopManagement';
import { SettingsTabsView } from '../components/SettingsTabs';
import { ManagementReadError } from '../adapter';

const profile = profiles.find(p => p.id === 'owner')!;
const authority = { accountId: profile.accountId, ownedEventIds: profile.ownedEventIds, grants };
const eventId = eventIds[0], shopId = shops[0].shop_id;
for (const operation of ['guide', 'settings', 'create', 'update'] as const) test(`${operation}: actual fixture 429 retains its DTO/key, target cache and UI lock until manual retry`, async t => {
  const data = structuredClone(shops), settingsWorkspace = createSettingsWorkspace('owner', data);
  const settings = settingsWorkspace.editor(eventId, () => true);
  const shopFixture = createShopFixture('owner', 'normal', data, settingsWorkspace.fixture.getShopPolicy);
  const shopWorkspace = createShopWorkspace(shopFixture.adapter);
  const creator = shopWorkspace.creator(eventId, 'create', authority), update = shopWorkspace.editor(eventId, shopId, authority);
  const writes: { eventId: string; operation: string; body: unknown; key: string }[] = [];
  const a = settingsWorkspace.fixture.adapter, s = shopFixture.adapter;
  const guideWrite = a.updateEventGuide, settingsWrite = a.updateEventSettings, createWrite = s.createShop, updateWrite = s.updateShop;
  a.updateEventGuide = async (id, body, key, sig) => { writes.push({ eventId: id, operation: 'guide', body: structuredClone(body), key }); return guideWrite(id, body, key, sig); };
  a.updateEventSettings = async (id, body, key, sig) => { writes.push({ eventId: id, operation: 'settings', body: structuredClone(body), key }); return settingsWrite(id, body, key, sig); };
  s.createShop = async (id, body, key, sig) => { writes.push({ eventId: id, operation: 'create', body: structuredClone(body), key }); return createWrite(id, body, key, sig); };
  s.updateShop = async (id, target, body, key, sig) => { writes.push({ eventId: id, operation: `update:${target}`, body: structuredClone(body), key }); return updateWrite(id, target, body, key, sig); };
  // Build controllers before modifying transport methods; closures must use the current adapter.
  const controller = operation === 'guide' ? settings.guide : operation === 'settings' ? settings.settings : operation === 'create' ? creator : update;
  await controller.load();
  if (operation === 'guide') settings.guide.edit({ ...settings.guide.getSnapshot().draft!, name: '保持する案内', reason: '案内の変更理由' });
  else if (operation === 'settings') settings.settings.edit({ ...settings.settings.getSnapshot().draft!, participation_terms: '保持する条件', reason: '設定の変更理由' });
  else if (operation === 'create') creator.edit({ name: '保持する新店舗', description: '元の説明' });
  else update.edit({ ...update.getSnapshot().draft!, description: '保持する店舗の説明', reason: '店舗の変更理由' });
  settingsWorkspace.fixture.setScenario('rate-limited'); shopFixture.setScenario('rate-limited');
  let elapsed = 10000;
  t.mock.method(performance, 'now', () => elapsed);
  const before = structuredClone(data); await controller.save();
  const original = structuredClone(writes[0]), state = controller.getSnapshot();
  assert.equal(state.status, 'rate-limited'); assert.equal(state.retryAt, performance.now() + 3000); assert.deepEqual(data, before);
  await Promise.all([controller.save(), controller.save()]); assert.equal(writes.length, 1);
  // Navigation/tab changes use cached sections; other targets and actors receive distinct controllers.
  assert.equal(settingsWorkspace.editor(eventId, () => true), settings);
  assert.equal(shopWorkspace.creator(eventId, 'create', authority), creator);
  assert.equal(shopWorkspace.editor(eventId, shopId, authority), update);
  assert.notEqual(settingsWorkspace.editor(eventIds[1], () => true), settings);
  assert.notEqual(shopWorkspace.editor(eventId, shops[1].shop_id, authority), update);
  const other = profiles.find(p => p.id === 'owner-staff')!;
  assert.notEqual(shopWorkspace.editor(eventId, shopId, { ...authority, accountId: other.accountId }), update);
  assert.notEqual(createSettingsWorkspace('owner-staff', data).editor(eventId, () => true), settings);
  for (const tab of ['guide', 'settings', 'guide'] as const) {
    renderToStaticMarkup(createElement(SettingsTabsView, { guide: '案内', settings: '設定', selectedTab: tab, onSelect: () => {} }));
  }
  assert.equal(controller.getSnapshot(), state);
  if (operation === 'create' || operation === 'update') {
    const html = renderToStaticMarkup(createElement(ShopManagementPage, { eventId, shops: data, shopId, authority,
      workspace: shopWorkspace, onSelect: () => {}, onSaved: () => {} }));
    const section = html.split(`id="shop-${operation === 'create' ? 'create' : 'edit'}-title"`)[1].split('</section>')[0];
    assert.match(section, /<fieldset[^>]*disabled=""/); assert.match(section, /<button[^>]*disabled="">元の要求を再試行/);
    assert.match(section, /保持した元の本文とキー/);
  } else {
    const html = operation === 'guide'
      ? renderToStaticMarkup(createElement(SaveStatus, { state: settings.guide.getSnapshot(), controller: settings.guide }))
      : renderToStaticMarkup(createElement(SaveStatus, { state: settings.settings.getSnapshot(), controller: settings.settings }));
    assert.match(html, /再試行待機/); assert.match(html, /保持した元の本文とキー/);
  }
  elapsed += 2999; await controller.save(); assert.equal(writes.length, 1);
  elapsed += 1; assert.equal(writes.length, 1);
  await Promise.all([controller.save(), controller.save()]);
  assert.deepEqual(writes, [original, original]); assert.equal(controller.getSnapshot().status, 'saved');
  assert.equal(data.length, before.length + (operation === 'create' ? 1 : 0));
});

for (const operation of ['guide', 'settings', 'shop'] as const) for (const phase of ['load', 'refreshConflict'] as const) {
  test(`${operation} ${phase}: read wait survives target navigation, stays isolated and enables only manual GET`, async t => {
    let elapsed = 10000; t.mock.method(performance, 'now', () => elapsed);
    const data = structuredClone(shops), settingsWorkspace = createSettingsWorkspace('owner', data);
    const settings = settingsWorkspace.editor(eventId, () => true);
    const shopFixture = createShopFixture('owner', 'normal', data, settingsWorkspace.fixture.getShopPolicy);
    const shopWorkspace = createShopWorkspace(shopFixture.adapter);
    const shop = shopWorkspace.editor(eventId, shopId, authority);
    const controller = operation === 'guide' ? settings.guide : operation === 'settings' ? settings.settings : shop;
    const adapter = settingsWorkspace.fixture.adapter, shopAdapter = shopFixture.adapter;
    let gets = 0, reject = phase === 'load';
    const limitedRead = async <R,>(read: () => Promise<R>) => {
      gets++;
      if (reject) throw new ManagementReadError(429, { code: 'RATE_LIMITED', message: '要求が集中しています。', request_id: 'read-limit', retryable: true }, '30');
      return read();
    };
    if (operation === 'guide') { const read = adapter.getEventGuide; adapter.getEventGuide = (...args) => limitedRead(() => read(...args)); }
    else if (operation === 'settings') { const read = adapter.getEventSettings; adapter.getEventSettings = (...args) => limitedRead(() => read(...args)); }
    else { const read = shopAdapter.getShop; shopAdapter.getShop = (...args) => limitedRead(() => read(...args)); }
    if (phase === 'refreshConflict') {
      await controller.load();
      if (operation === 'guide') settings.guide.edit({ ...settings.guide.getSnapshot().draft!, description: '保持する案内', reason: '変更理由' });
      else if (operation === 'settings') settings.settings.edit({ ...settings.settings.getSnapshot().draft!, participation_terms: '保持する設定', reason: '変更理由' });
      else shop.edit({ ...shop.getSnapshot().draft!, description: '保持する店舗', reason: '変更理由' });
      settingsWorkspace.fixture.setScenario('conflict'); shopFixture.setScenario('conflict');
      await controller.save(); assert.equal(controller.getSnapshot().status, 'conflict'); reject = true;
    }
    const baseline = gets, original = controller.getSnapshot();
    const off = controller.subscribe(() => {}); await controller[phase]();
    const deadline = controller.getSnapshot().retryAt;
    const markup = () => operation === 'shop'
      ? renderToStaticMarkup(createElement(ShopManagementPage, { eventId, shops: data, shopId, authority, workspace: shopWorkspace, onSelect: () => {}, onSaved: () => {} }))
      : operation === 'guide'
        ? renderToStaticMarkup(createElement(SaveStatus, { state: settings.guide.getSnapshot(), controller: settings.guide }))
        : renderToStaticMarkup(createElement(SaveStatus, { state: settings.settings.getSnapshot(), controller: settings.settings }));
    if (operation === 'shop' || phase === 'refreshConflict') {
      assert.match(markup(), phase === 'load' ? /<button[^>]*disabled="">再読込/ : /<button[^>]*disabled="">最新情報を確認/);
      assert.doesNotMatch(markup(), /元の本文とキー|最新の版：/);
    }
    off(); elapsed += 10000;
    assert.equal(settingsWorkspace.editor(eventId, () => true), settings);
    assert.equal(shopWorkspace.editor(eventId, shopId, authority), shop);
    const otherEvent = settingsWorkspace.editor(eventIds[1], () => true);
    const otherShop = shopWorkspace.editor(eventId, shops[1].shop_id, authority);
    const otherActor = shopWorkspace.editor(eventId, shopId, { ...authority, accountId: 'another-account' });
    const otherSettingsActor = createSettingsWorkspace('owner-staff', data).editor(eventId, () => true);
    for (const other of [otherEvent.guide, otherEvent.settings, otherShop, otherActor, otherSettingsActor.guide,
      operation === 'guide' ? settings.settings : settings.guide]) {
      assert.notEqual(other, controller); assert.equal(other.getSnapshot().retryAt, undefined);
      assert.equal(other.getSnapshot().resource, undefined); assert.equal(other.getSnapshot().readRetry, undefined);
    }
    const offAgain = controller.subscribe(() => {}); t.after(offAgain);
    assert.equal(controller.getSnapshot().retryAt, deadline);
    await controller.load({ automatic: true }); await controller[phase](); assert.equal(gets - baseline, 1);
    elapsed += 19999; await controller[phase](); assert.equal(gets - baseline, 1);
    elapsed++; const offExpired = controller.subscribe(() => {}); offExpired(); assert.equal(gets - baseline, 1);
    await controller.load({ automatic: true }); assert.equal(gets - baseline, 1);
    if (operation === 'shop' || phase === 'refreshConflict') assert.match(markup(), phase === 'load' ? /<button[^>]*class="mg-button"[^>]*>再読込/ : /<button[^>]*class="mg-button"[^>]*>最新情報を確認/);
    reject = false; await Promise.all([controller[phase](), controller[phase]()]); assert.equal(gets - baseline, 2);
    if (phase === 'refreshConflict') {
      assert.equal(controller.getSnapshot().status, 'conflict'); assert.equal(controller.getSnapshot().resource, original.resource);
      assert.equal(controller.getSnapshot().draft, original.draft); assert.ok(controller.getSnapshot().latest);
    } else assert.ok(controller.getSnapshot().resource);
  });
}
