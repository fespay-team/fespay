import type { CreateShop, Shop } from './contracts';
import type { ShopAdapter } from './shopAdapter';
import { createManagementSection } from './commandState';
import { canDisplayShopManagement, ownsEvent, type DisplayAuthority } from './model';
import { createShopBody, shopDraft, shopErrorMessage, updateShopBody } from './shopModel';

export function createShopEditor(adapter: ShopAdapter, eventId: string, shopId: string, authority: () => DisplayAuthority) {
  return createManagementSection<Shop, ReturnType<typeof shopDraft>, ReturnType<typeof updateShopBody>>({
    eventId, resourceType: 'shop', resourceId: shop => shop.shop_id, verifyResource: shop => shop.shop_id === shopId,
    errorMessage: shopErrorMessage, canEdit: () => canDisplayShopManagement(authority(), eventId, shopId),
    read: () => adapter.getShop(eventId, shopId, new AbortController().signal), draft: shopDraft,
    body: (draft, resource) => updateShopBody(draft, resource!.version),
    write: (body, key) => adapter.updateShop(eventId, shopId, body, key, new AbortController().signal),
    recover: key => adapter.recoverShop(eventId, 'updateShop', key),
  });
}
export function createShopCreator(adapter: ShopAdapter, eventId: string, authority: () => DisplayAuthority) {
  return createManagementSection<Shop, CreateShop, CreateShop>({ eventId, resourceType: 'shop', resourceId: shop => shop.shop_id, successStatus: 201,
    errorMessage: shopErrorMessage, canEdit: () => ownsEvent(authority(), eventId), initialDraft: { name: '', description: '' },
    draft: shop => ({ name: shop.name, description: shop.description }), body: createShopBody,
    write: (body, key) => adapter.createShop(eventId, body, key, new AbortController().signal),
    recover: key => adapter.recoverShop(eventId, 'createShop', key),
  });
}
export function createShopWorkspace(adapter: ShopAdapter) {
  function cache<C>(build: (eventId: string, shopId: string, authority: () => DisplayAuthority) => C) {
    const entries = new Map<string, { controller: C; authority: DisplayAuthority }>();
    return (eventId: string, shopId: string, authority: DisplayAuthority) => {
      const key = `${authority.accountId}:${eventId}:${shopId}`;
      let entry = entries.get(key);
      if (!entry) {
        const holder = { authority };
        entry = Object.assign(holder, { controller: build(eventId, shopId, () => holder.authority) });
        entries.set(key, entry);
      }
      entry.authority = authority;
      return entry.controller;
    };
  }
  return { editor: cache((e, s, a) => createShopEditor(adapter, e, s, a)),
    creator: cache((e, _s, a) => createShopCreator(adapter, e, a)) };
}
export type ShopWorkspace = ReturnType<typeof createShopWorkspace>;
