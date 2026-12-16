import type { Shop } from '../contracts';
import type { Product, Stock } from './contracts';

export const maxStock = 2147483647;
type Fields = Pick<Product, 'name' | 'description' | 'price' | 'inventory_managed' | 'display_order'>;
type Reasoned = { expected_version: string; reason: string };
type MoveInput = { kind: 'ADD' | 'WASTE'; quantity: number } | { kind: 'CORRECTION'; target_on_hand: number };
export type Command =
  | { operation: 'createProduct'; body: Fields & { shop_id: string } }
  | { operation: 'updateProduct'; id: string; body: Fields & Reasoned & { status: Product['status'] } }
  | { operation: 'archiveProduct'; id: string; body: Reasoned }
  | { operation: 'createInventoryMove'; body: MoveInput & Reasoned & { product_id: string } };
export type Move = Pick<Stock, 'event_id' | 'shop_id' | 'product_id'> & {
  inventory_move_id: string; kind: MoveInput['kind']; quantity: number; reason: string; occurred_at: string;
};
export type Reservation = { payment_request_id: string; event_id: string; shop_id: string; status: 'ACTIVE' | 'CANCELLED';
  lines: { product_id: string; quantity: number }[] };
export type CatalogData = { products: Product[]; stocks: Record<string, Stock>; moves: Record<string, Move>; reservationHistory: string[]; reservations: Reservation[] };
export class CommandError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function refuse(code: string, message: string): never { throw new CommandError(code, message); }
export function targetId(command: Command) {
  if (command.operation === 'createInventoryMove') return command.body.product_id;
  return command.operation === 'createProduct' ? undefined : command.id;
}
export function count(value: number, min = 0) {
  if (!Number.isInteger(value) || value < min || value > maxStock)
    refuse('VALIDATION_ERROR', '数量と表示順は指定範囲の整数で入力してください。');
  return value;
}
export function validate(command: Command) {
  const body = command.body;
  if ('reason' in body && (!body.reason.trim() || [...body.reason].length > 1000 || body.reason.includes('\0')))
    refuse('VALIDATION_ERROR', '理由を空白以外の文字を含む1～1000文字で入力してください。');
  if ('expected_version' in body && !/^[1-9][0-9]*$/.test(body.expected_version))
    refuse('VALIDATION_ERROR', '対象の版を確認してください。');
  if ('price' in body) {
    if (!body.name.length || [...body.name].length > 100 || [...body.description].length > 1000 ||
      body.name.includes('\0') || body.description.includes('\0')) refuse('VALIDATION_ERROR', '名称は1～100文字、説明は1000文字以内です。');
    if (!/^[1-9][0-9]{0,29}$/.test(body.price)) refuse('VALIDATION_ERROR', '価格は正の整数を半角30桁以内で入力してください。');
    count(body.display_order);
  }
  if ('status' in body && !['ON_SALE', 'STOPPED', 'ARCHIVED'].includes(body.status))
    refuse('VALIDATION_ERROR', '販売状態を確認してください。');
  if ('kind' in body) {
    if (!['ADD', 'WASTE', 'CORRECTION'].includes(body.kind))
      refuse('VALIDATION_ERROR', '在庫操作を確認してください。');
    if (body.kind === 'CORRECTION') count(body.target_on_hand);
    else count(body.quantity, 1);
  }
}
export function nextOnHand(stock: Stock, move: MoveInput) {
  if (!['ADD', 'WASTE', 'CORRECTION'].includes(move.kind))
    refuse('VALIDATION_ERROR', '在庫操作を確認してください。');
  if (move.kind === 'CORRECTION') count(move.target_on_hand);
  else count(move.quantity, 1);
  const next = move.kind === 'CORRECTION' ? move.target_on_hand : stock.on_hand + (move.kind === 'ADD' ? move.quantity : -move.quantity);
  if (next < stock.reserved) refuse('INSUFFICIENT_STOCK', '手元在庫を予約済み数量より少なくできません。');
  return count(next);
}
const advance = (version: string) => String(BigInt(version) + 1n);
function checkVersion(actual: string, expected: string) {
  if (actual !== expected) refuse('VERSION_CONFLICT', '別の操作で版が変わりました。最新値を確認してください。');
}
function newStock(p: Product): Stock {
  return { product_id: p.product_id, event_id: p.event_id, shop_id: p.shop_id, on_hand: 0, reserved: 0, available: 0,
    version: '1', checked_at: p.checked_at };
}
function releaseProductReservations(data: CatalogData, product: Product, now: string) {
  const ending = data.reservations.filter(row => row.status === 'ACTIVE' && row.event_id === product.event_id &&
    row.shop_id === product.shop_id && row.lines.some(line => line.product_id === product.product_id));
  const release = new Map<string, number>();
  for (const reservation of ending) for (const line of reservation.lines) {
    const stock = data.stocks[line.product_id];
    if (!stock || stock.event_id !== reservation.event_id || stock.shop_id !== reservation.shop_id ||
        !Number.isInteger(line.quantity) || line.quantity < 1 || stock.reserved < line.quantity)
      refuse('INVALID_STATE', '予約記録と在庫の正本が一致しません。');
    release.set(line.product_id, (release.get(line.product_id) ?? 0) + line.quantity);
  }
  for (const [id, quantity] of release) {
    const stock = data.stocks[id];
    if (!Number.isSafeInteger(quantity) || quantity > stock.reserved)
      refuse('INVALID_STATE', '予約解放の合計が予約済み数量と一致しません。');
  }
  const targetStock = data.stocks[product.product_id];
  if (targetStock && (release.get(product.product_id) ?? 0) !== targetStock.reserved)
    refuse('INVALID_STATE', '対象商品の予約記録が不足しています。');
  for (const reservation of ending) reservation.status = 'CANCELLED';
  for (const [id, quantity] of release) {
    const stock = data.stocks[id];
    Object.assign(stock, { reserved: stock.reserved - quantity, available: stock.on_hand - stock.reserved + quantity,
      checked_at: now, version: advance(stock.version) });
    const sibling = data.products.find(row => row.product_id === id && row.event_id === product.event_id && row.shop_id === product.shop_id);
    if (sibling) sibling.available_quantity = stock.available;
  }

}
// Mutations occur on a transaction-local copy. A rejection discards that copy.
export function applyCommand(data: CatalogData, shop: Shop, command: Command, now: string): string {
  validate(command);
  if (command.operation === 'createProduct') {
    const { body } = command;
    if (body.shop_id !== shop.shop_id) refuse('RESOURCE_NOT_FOUND', '店舗が一致しません。');
    if (shop.status === 'ARCHIVED') refuse('INVALID_STATE', 'アーカイブ済み店舗です。');
    if (!shop.features.products || (body.inventory_managed && !shop.features.inventory)) refuse('FEATURE_DEPENDENCY', '店舗の商品・在庫設定を確認してください。');
    const product: Product = { ...body, event_id: shop.event_id, product_id: crypto.randomUUID(), status: 'ON_SALE',
      available_quantity: body.inventory_managed ? 0 : null, image_path: null, version: '1', checked_at: now };
    data.products.push(product);
    if (body.inventory_managed) data.stocks[product.product_id] = newStock(product);
    return product.product_id;
  }
  const p = data.products.find(row => row.product_id === targetId(command) && row.event_id === shop.event_id && row.shop_id === shop.shop_id);
  if (!p) return refuse('RESOURCE_NOT_FOUND', '対象商品を確認できません。');
  const stock = data.stocks[p.product_id];
  if (command.operation === 'createInventoryMove') {
    if (!p.inventory_managed || !stock || p.status === 'ARCHIVED' || shop.status === 'ARCHIVED') refuse('INVALID_STATE', 'この商品の在庫は変更できません。');
    if (!shop.features.inventory || !shop.features.products) refuse('FEATURE_DEPENDENCY', '店舗の在庫機能を確認してください。');
    checkVersion(stock.version, command.body.expected_version);
    const next = nextOnHand(stock, command.body);
    const moveId = crypto.randomUUID();
    data.moves[moveId] = { inventory_move_id: moveId, event_id: p.event_id, shop_id: p.shop_id, product_id: p.product_id,
      reason: command.body.reason, kind: command.body.kind, quantity: Math.abs(next - stock.on_hand), occurred_at: now };
    Object.assign(stock, { on_hand: next, available: next - stock.reserved, checked_at: now, version: advance(stock.version) });
    p.available_quantity = stock.available;
    return moveId;
  }
  checkVersion(p.version, command.body.expected_version);
  if (p.status === 'ARCHIVED') refuse('INVALID_STATE', 'アーカイブ済み商品は変更できません。');
  const status = command.operation === 'archiveProduct' ? 'ARCHIVED' : command.body.status;
  if (command.operation === 'updateProduct') {
    const { name, description, price, display_order, inventory_managed } = command.body;
    if (status === 'ON_SALE' && shop.status === 'ARCHIVED') refuse('INVALID_STATE', 'アーカイブ済み店舗です。');
    if ((status === 'ON_SALE' && !shop.features.products) || (inventory_managed && !p.inventory_managed && (!shop.features.products || !shop.features.inventory)))
      refuse('FEATURE_DEPENDENCY', '店舗の商品・在庫設定を確認してください。');
    // Seeded managed products all have reservation history. New products acquire history through moves.
    if (!inventory_managed && p.inventory_managed && (stock?.on_hand || data.reservationHistory.includes(p.product_id) ||
      Object.values(data.moves).some(move => move.product_id === p.product_id))) refuse('INVALID_STATE', '在庫または予約・移動・注文明細の履歴があるため解除できません。');
    Object.assign(p, { name, description, price, display_order, inventory_managed });
    if (inventory_managed && !stock) data.stocks[p.product_id] = newStock(p);
    if (!inventory_managed) delete data.stocks[p.product_id];
  }
  if (status !== 'ON_SALE') releaseProductReservations(data, p, now);
  Object.assign(p, { status, checked_at: now, version: advance(p.version), available_quantity: data.stocks[p.product_id]?.available ?? null });
  return p.product_id;
}
