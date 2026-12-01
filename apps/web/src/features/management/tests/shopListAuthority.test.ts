import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { allPages, ManagementReadError } from '../adapter';
import { eventIds, grants, profiles, shopIds, shops, type ProfileId } from '../fixtures';
import { mergeShopResources, validShopId, type DisplayAuthority } from '../model';
import { ShopManagementPage } from '../pages/ShopManagement';
import { createSettingsFixture } from '../settingsAdapter';
import { createShopFixture } from '../shopAdapter';
import { createShopWorkspace } from '../shopState';

const signal = () => new AbortController().signal;
const eventId = eventIds[0], shopA = shopIds[0], shopB = shopIds[1];
const initialGrants = structuredClone(grants), initialOwnership = profiles.map(p => p.ownedEventIds);
afterEach(() => {
  grants.splice(0, grants.length, ...structuredClone(initialGrants));
  profiles.forEach((p, i) => { p.ownedEventIds = initialOwnership[i]; });
});
function setup(id: ProfileId) {
  const data = structuredClone(shops); for (const shop of data) shop.visible = false;
  const fixture = createShopFixture(id, 'normal', data, createSettingsFixture('owner', data).getShopPolicy);
  const profile = profiles.find(p => p.id === id)!;
  const authority = (): DisplayAuthority => ({ accountId: profile.accountId, ownedEventIds: profile.ownedEventIds, grants });
  return { ...fixture, data, profile, authority };
}
const forbidden = (e: unknown) => e instanceof ManagementReadError && e.status === 403 && e.body.code === 'FORBIDDEN';
// Every denied getShop target below is private and outside the current read scope.
const notFound = (e: unknown) => e instanceof ManagementReadError && e.status === 404 && e.body.code === 'RESOURCE_NOT_FOUND';
function assignManager(shopId: string) {
  const accountId = profiles.find(p => p.id === 'manager')!.accountId;
  const index = grants.findIndex(g => g.account_id === accountId && g.event_id === eventId);
  // Replace the grant entry, rather than mutating an old grant snapshot in place.
  grants[index] = { ...grants[index], scope: { role: 'SHOP_MANAGER', shop_id: shopId, permissions: [] } };
}

test('a former owner list and get agree after current OWNED metadata is replaced', async () => {
  const f = setup('owner');
  assert.ok((await allPages(cursor => f.adapter.listEventShops(eventId, { cursor }, signal()), signal())).some(s => s.shop_id === shopB));
  f.profile.ownedEventIds = [];
  assert.equal((await f.adapter.listMyEvents({ scope: 'OWNED' }, signal())).items.length, 0);
  await assert.rejects(f.adapter.getShop(eventId, shopB, signal()), notFound);
  const listed = await allPages(cursor => f.adapter.listEventShops(eventId, { cursor }, signal()), signal());
  assert.deepEqual(listed.map(s => s.shop_id), [shopA]); // Remaining CASHIER scope, never inferred ownership.
  for (const shop of listed) assert.deepEqual(await f.adapter.getShop(eventId, shop.shop_id, signal()), shop);
});

test('a list awaiting its response uses the new manager grant and returns only private B, never private A', async () => {
  const f = setup('manager');
  const pending = f.adapter.listEventShops(eventId, {}, signal());
  assignManager(shopB);
  const response = await pending;
  assert.deepEqual(response.items.map(s => s.shop_id), [shopB]);
  await assert.rejects(f.adapter.getShop(eventId, shopA, signal()), notFound);
  assert.deepEqual(await f.adapter.getShop(eventId, shopB, signal()), response.items[0]);
});

test('ownership lost while a list awaits its response cannot expose a formerly owned private shop', async () => {
  const f = setup('owner'), pending = f.adapter.listEventShops(eventId, {}, signal());
  f.profile.ownedEventIds = [];
  assert.deepEqual((await pending).items.map(s => s.shop_id), [shopA]);
  await assert.rejects(f.adapter.getShop(eventId, shopB, signal()), notFound);
});

test('every page rechecks current ownership before filtering and paginating its response', async () => {
  const f = setup('owner'), first = await f.adapter.listEventShops(eventId, { limit: 1 }, signal());
  assert.deepEqual(first.items.map(s => s.shop_id), [shopA]); assert.ok(first.next_cursor);
  const next = f.adapter.listEventShops(eventId, { cursor: first.next_cursor!, limit: 1 }, signal());
  f.profile.ownedEventIds = [];
  const response = await next;
  assert.deepEqual(response.items, []); assert.equal(response.next_cursor, null);
  await assert.rejects(f.adapter.getShop(eventId, shopB, signal()), notFound);
});

test('revoking all current event access while a list is waiting refuses the response', async () => {
  const f = setup('manager'), pending = f.adapter.listEventShops(eventId, {}, signal());
  const grant = grants.find(g => g.account_id === f.profile.accountId && g.event_id === eventId)!; grant.active = false;
  await assert.rejects(pending, forbidden);
  await assert.rejects(f.adapter.getShop(eventId, shopA, signal()), notFound);
});

test('the existing visible-shop read scope is preserved and never includes another event or private shop', async () => {
  const f = setup('operator'); f.data[0].visible = true; f.data[3].visible = true;
  const listed = await allPages(cursor => f.adapter.listEventShops(eventId, { cursor, limit: 1 }, signal()), signal());
  assert.deepEqual(listed.map(s => s.shop_id), [shopA]);
  assert.ok(listed.every(s => s.visible && s.event_id === eventId));
  assert.deepEqual(await f.adapter.getShop(eventId, shopA, signal()), listed[0]);
  await assert.rejects(f.adapter.getShop(eventId, shopB, signal()), notFound);
  await assert.rejects(f.adapter.getShop(eventId, shopIds[3], signal()), (e: unknown) => e instanceof ManagementReadError && e.status === 404);
});

test('a real scope refresh clears the lost shop selection, hides its saved details and leaves each draft with its own shop', async () => {
  const f = setup('manager'), workspace = createShopWorkspace(f.adapter);
  const editorA = workspace.editor(eventId, shopA, f.authority()); await editorA.load();
  editorA.edit({ ...editorA.getSnapshot().draft!, name: 'PRIVATE_LOST_A', description: 'PRIVATE_DESCRIPTION_A', reason: '店舗Aを更新' });
  await editorA.save(); const saved = editorA.getSnapshot().resource!;
  assert.equal(editorA.getSnapshot().status, 'saved');
  editorA.edit({ ...editorA.getSnapshot().draft!, name: 'UNSAVED_DRAFT_A', reason: '店舗Aだけの下書き' });
  const draftA = editorA.getSnapshot().draft;
  const pending = f.adapter.listEventShops(eventId, {}, signal()); assignManager(shopB);
  const response = await pending, displayed = mergeShopResources(eventId, response.items, [saved]);
  let selected = validShopId(eventId, shopA, displayed);
  assert.equal(selected, null); assert.deepEqual(displayed.map(s => s.shop_id), [shopB]);
  const html = renderToStaticMarkup(createElement(ShopManagementPage, {
    eventId, shops: displayed, shopId: selected, authority: f.authority(), workspace, onSelect: () => {}, onSaved: () => {},
  }));
  assert.doesNotMatch(html, /PRIVATE_LOST_A|PRIVATE_DESCRIPTION_A|UNSAVED_DRAFT_A|shop-edit-name/);
  const editorB = workspace.editor(eventId, shopB, f.authority()); await editorB.load();
  assert.equal(editorB.getSnapshot().draft?.name, shops[1].name); assert.equal(editorA.getSnapshot().draft, draftA);
  assignManager(shopA);
  selected = validShopId(eventId, selected, (await f.adapter.listEventShops(eventId, {}, signal())).items);
  assert.equal(selected, null); // A later scope expansion must not restore a cleared selection.
});
