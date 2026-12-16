import { canDisplayPermission, type DisplayAuthority } from '../model';
import type { Product, Stock } from './contracts';

export function productAccess(authority: DisplayAuthority, eventId: string, shopId: string) {
  const products = canDisplayPermission(authority, eventId, shopId, 'MANAGE_PRODUCTS');
  return {
    catalog: products || canDisplayPermission(authority, eventId, shopId, 'CREATE_PAYMENT_REQUEST'),
    stock: products || canDisplayPermission(authority, eventId, shopId, 'MANAGE_INVENTORY'),
  };
}
export function checkScope<T extends Product | Stock>(row: T, eventId: string, shopId: string, productId?: string): T {
  if (row.event_id !== eventId || row.shop_id !== shopId || (productId !== undefined && row.product_id !== productId)) {
    throw new Error('選択中の商品情報と応答の対象が一致しません。');
  }
  return row;
}
export const saleLabels = { ON_SALE: '販売中', STOPPED: '販売停止', ARCHIVED: 'アーカイブ済み' };
