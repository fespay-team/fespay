import type { Decimal, Page, ResourceId, UtcDateTime, Version } from '../contracts';

interface ProductScope {
  product_id: ResourceId;
  event_id: ResourceId;
  shop_id: ResourceId;
}
export interface Product extends ProductScope {
  name: string;
  description: string;
  price: Decimal;
  status: 'ON_SALE' | 'STOPPED' | 'ARCHIVED';
  display_order: number;
  inventory_managed: boolean;
  available_quantity: number | null;
  image_path: string | null;
  version: Version;
  checked_at: UtcDateTime;
}
export type ProductPage = Page<Product>;
export interface Stock extends ProductScope {
  on_hand: number;
  reserved: number;
  available: number;
  version: Version;
  checked_at: UtcDateTime;
}
// M06 uses only the business view of listProducts.
export interface BusinessProductQuery {
  shop_id: ResourceId;
  view: 'BUSINESS';
  name?: string;
  cursor?: string;
  limit?: number;
}
export interface ProductReader {
  listProducts(eventId: string, query: BusinessProductQuery, signal: AbortSignal): Promise<ProductPage>;
  getProduct(eventId: string, productId: string, signal: AbortSignal): Promise<Product>;
  getProductInventory(eventId: string, productId: string, signal: AbortSignal): Promise<Stock>;
}
