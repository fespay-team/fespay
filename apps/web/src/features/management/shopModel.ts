import type { ApiError, CreateShop, Shop, UpdateShop } from './contracts';
import { SettingsValidationError, settingsErrorMessage } from './settingsModel';

export const shopFeatureLabels = { amount_input: '金額入力', payment_a: 'A方式', payment_b: 'B方式', fixed_qr: '固定QR', products: '商品', inventory: '在庫', orders: '注文', mobile_orders: 'モバイル注文' } as const;
export type ShopDraft = Omit<UpdateShop, 'expected_version'>;
export function shopFeatures(value: (key: keyof Shop['features']) => boolean): Shop['features'] {
  return { amount_input: value('amount_input'), payment_a: value('payment_a'), payment_b: value('payment_b'), fixed_qr: value('fixed_qr'),
    products: value('products'), inventory: value('inventory'), orders: value('orders'), mobile_orders: value('mobile_orders') };
}
export function shopDraft(shop: Shop): ShopDraft {
  return { name: shop.name, description: shop.description, status: shop.status, visible: shop.visible,
    accepting_new_payments: shop.accepting_new_payments, features: { ...shop.features }, reason: '' };
}
export function createShopBody(draft: CreateShop): CreateShop {
  const fields: Record<string, string> = {};
  if ([...draft.name].length < 1 || [...draft.name].length > 100) fields.name = '1〜100文字で入力してください。';
  if ([...draft.description].length > 1000) fields.description = '0〜1000文字で入力してください。';
  if (Object.keys(fields).length) throw new SettingsValidationError(fields);
  return { name: draft.name, description: draft.description };
}
export function updateShopBody(draft: ShopDraft, version: string): UpdateShop {
  let fields: Record<string, string> = {};
  try { createShopBody(draft); } catch (error) { if (error instanceof SettingsValidationError) fields = { ...error.fields }; else throw error; }
  if (!draft.reason.trim() || [...draft.reason].length > 1000) fields.reason = '1〜1000文字で空白以外を含めて入力してください。';
  if (!['OPEN', 'CLOSED', 'ARCHIVED'].includes(draft.status)) fields.status = '営業状態を選択してください。';
  if (Object.keys(fields).length) throw new SettingsValidationError(fields);
  // Business rules are decided by the API; preserve every explicit boolean.
  return { expected_version: version, name: draft.name, description: draft.description, status: draft.status,
    visible: draft.visible, accepting_new_payments: draft.accepting_new_payments,
    features: shopFeatures(key => draft.features[key]), reason: draft.reason };
}
export function shopErrorMessage(error: ApiError): string {
  if (['FORBIDDEN', 'AUTH_REQUIRED', 'AUTH_INVALID', 'MFA_REQUIRED', 'MFA_EXPIRED'].includes(error.code)) return `${error.message} 現在の主催者または対象店舗の管理者資格を確認してください。編集内容は保持しています。`;
  return settingsErrorMessage(error);
}
