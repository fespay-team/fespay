import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ManagementReadError } from '../adapter';
import { events, eventIds, grants, profiles, shopIds, shops, type ProfileId } from '../fixtures';
import { managementNavigation, type DisplayAuthority } from '../model';
import { ProductInventory } from '../pages/ProductInventory';
import { createProductFixture, createProductReadLimits, type ProductScenario } from '../products/fixture';
import { productAccess, checkScope } from '../products/model';

const [event, otherEvent] = eventIds;
const [shop, otherShop] = shopIds;
const signal = new AbortController().signal;
const query = { shop_id: shop, view: 'BUSINESS' } as const;
const status = (n: number) => (err: unknown) => err instanceof ManagementReadError && err.status === n;
function auth(id: ProfileId): DisplayAuthority {
  const profile = profiles.find(p => p.id === id)!;
  return { accountId: profile.accountId, ownedEventIds: profile.ownedEventIds, grants };
}
function fixture(id: ProfileId, scenario: ProductScenario = 'normal') {
  return createProductFixture(() => auth(id), shops, scenario, createProductReadLimits());
}
for (const [actor, eventId, shopId, nav, catalog, stock] of [
  ['owner', event, shop, true, true, true], ['manager', otherEvent, shopIds[3], true, true, true],
  ['manager', event, shop, true, true, true], ['stock-manager', event, shop, true, false, true],
  ['cashier', event, shop, false, true, false], ['revoked', event, shop, false, false, false],
  ['manager', event, otherShop, false, false, false], ['catalog-operator', event, otherShop, true, true, true],
  ['catalog-operator', otherEvent, shopIds[3], false, false, false], ['operator', event, shop, false, false, false],
] as const) {
  test(`M06 navigation, business catalog, stock independently scoped: ${actor} ${eventId} ${shopId}`, async () => {
    const input = { ...query, shop_id: shopId };
    const original = (await fixture('owner').listProducts(eventId, input, signal)).items[0];
    const adapter = fixture(actor);
    assert.equal(managementNavigation(auth(actor), eventId, shopId).some(i => i.id === 'M06' && i.available), nav);
    assert.deepEqual(productAccess(auth(actor), eventId, shopId), { catalog, stock });
    const list = () => adapter.listProducts(eventId, input, signal);
    const detail = () => adapter.getProduct(eventId, original.product_id, signal);
    const inventory = () => adapter.getProductInventory(eventId, original.product_id, signal);
    if (catalog) { assert.deepEqual((await list()).items[0], original); assert.deepEqual(await detail(), original); }
    else { await assert.rejects(list, status(404)); await assert.rejects(detail, status(404)); }
    if (stock) assert.equal((await inventory()).product_id, original.product_id);
    else await assert.rejects(inventory, status(404));
  });
}

test('product pages bind cursor to filters and shop; exact wire money, versions, null and zero', async () => {
  const adapter = fixture('owner');
  const get = (name?: string, cursor?: string) => adapter.listProducts(event, { ...query, limit: 3, name, cursor }, signal);
  const first = await get();
  const second = await get(undefined, first.next_cursor!);
  const all = [...first.items, ...second.items];
  assert.equal(second.next_cursor, null);
  assert.equal(new Set(all.map(p => p.product_id)).size, 6);
  assert.deepEqual(all, [...all].sort((a,b) => a.display_order - b.display_order || a.product_id.localeCompare(b.product_id)));
  assert.deepEqual(all.slice(0, 3).map(p => p.available_quantity), [8, 0, null]);
  assert.equal(all[1].status, 'ON_SALE');
  assert.deepEqual(all.slice(3, 5).map(p => p.status), ['STOPPED', 'ARCHIVED']);
  assert.equal(all[5].price, '987654321098765432109876543210');
  assert.ok(all[5].name.length > 50);
  assert.equal((await get('ソーダ')).items[0].product_id, all[1].product_id);
  assert.deepEqual((await get('%')).items, []);
  await assert.rejects(get('x', first.next_cursor!), status(422));
  await assert.rejects(get('a'.repeat(101)), status(422));
  await assert.rejects(adapter.listProducts(event, { ...query, shop_id: otherShop, cursor: first.next_cursor! }, signal), status(422));
  const stock = await adapter.getProductInventory(event, all[0].product_id, signal);
  assert.deepEqual([stock.on_hand, stock.reserved, stock.available], [10, 3, 7]);
  assert.notEqual(stock.checked_at, all[0].checked_at);
  assert.deepEqual([all[0].version, stock.version], ['9007199254740993', '14']);
  await assert.rejects(adapter.getProductInventory(event, all[2].product_id, signal), status(404));
  await assert.rejects(adapter.getProduct(otherEvent, all[0].product_id, signal), status(404));
  await assert.rejects(adapter.getProduct(event, crypto.randomUUID(), signal), status(404));
  assert.throws(() => checkScope(stock, event, otherShop, all[0].product_id));
  assert.throws(() => checkScope(all[0], event, shop, all[1].product_id));
});

test('adapter rechecks authority after a delayed read and honors AbortSignal', async () => {
  let authority = auth('manager');
  const adapter = createProductFixture(() => authority, shops, 'slow', createProductReadLimits());
  const controller = new AbortController();
  const revoked = adapter.listProducts(event, query, signal);
  const cancelled = adapter.listProducts(event, query, controller.signal);
  authority = { ...authority, grants: [] };
  controller.abort();
  await Promise.all([assert.rejects(revoked, status(404)), assert.rejects(cancelled, { name: 'AbortError' })]);
});

test('429 persists across shops, operations and fixture changes until monotonic deadline', async () => {
  let now = 10;
  const limits = createProductReadLimits(() => now);
  const reader = (scenario: ProductScenario) => createProductFixture(() => auth('owner'), shops, scenario, limits);
  const throttled = reader('429');
  await assert.rejects(throttled.listProducts(event, query, signal), (e: unknown) => status(429)(e) && (e as ManagementReadError).retryAfter === '5');
  now += 2000;
  limits.observe(auth('owner').accountId, 1);
  const regular = reader('normal');
  await assert.rejects(regular.listProducts(event, { ...query, shop_id: otherShop }, signal), status(429));
  now += 2999;
  await assert.rejects(throttled.listProducts(event, query, signal), status(429));
  now += 1;
  assert.ok((await throttled.listProducts(event, query, signal)).items.length);
});
for (const n of ['401', '403', '404', '422', '500', '503'] as const) {
  test('M06 read error ' + n, async () => {
    const adapter = fixture('owner', n);
    await assert.rejects(adapter.listProducts(event, query, signal), status(Number(n)));
  });
}
test('empty, offline and stock-only screen have distinct outcomes', async () => {
  assert.equal((await fixture('owner', 'empty').listProducts(event, query, signal)).items.length, 0);
  await assert.rejects(fixture('owner', 'offline').listProducts(event, query, signal), TypeError);
  const markup = (id: ProfileId) => renderToStaticMarkup(createElement(ProductInventory, {
    event: events[0], shop: shops[0], authority: auth(id), reader: fixture(id), remaining: () => 0,
  }));
  assert.match(markup('stock-manager'), /業務商品一覧を取得できません/);
  assert.doesNotMatch(markup('stock-manager'), /m06-search/);
  assert.match(markup('manager'), /m06-search/);
  assert.equal(markup('cashier'), '');
  assert.equal(markup('revoked'), '');
});
