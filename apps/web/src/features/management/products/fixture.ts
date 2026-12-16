import { ManagementReadError } from '../adapter';
import type { Shop } from '../contracts';
import { checkedAt, shops } from '../fixtures';
import type { DisplayAuthority } from '../model';
import type { Product, ProductReader, Stock } from './contracts';
import { productAccess } from './model';
import type { CatalogData } from './commands';

export const productScenarios = {
  normal: '通常', accepted: '更新202・結果確認中', 'old-client': '旧リビジョンでの更新', lost: '更新結果の応答断', late: '更新応答の遅延', 'late-limit': '遅延429', empty: '商品なし', slow: '遅延応答', offline: '通信断',
  '401': '401 再ログイン', '403': '403 権限失効', '404': '404 商品なし',
  '422': '422 入力エラー', '429': '429 待機後に復帰', '500': '500 内部エラー', '503': '503 サービス停止',
} as const;
export type ProductScenario = keyof typeof productScenarios;
const errors: Record<number, [string, string]> = {
  401: ['AUTH_REQUIRED', '再ログインして表示資格を確認してください。'],
  403: ['FORBIDDEN', '現在の表示資格がありません。主催者に確認してください。'],
  404: ['RESOURCE_NOT_FOUND', '対象を確認できません。店舗と商品を選び直してください。'],
  422: ['VALIDATION_ERROR', '検索条件を確認して入力し直してください。'],
  429: ['RATE_LIMITED', '要求が集中しています。待機後に再読み込みできます。'],
  500: ['INTERNAL_ERROR', '商品情報を取得できませんでした。再読み込みしてください。'],
  503: ['DEPENDENCY_UNAVAILABLE', 'サービスを利用できません。時間をおいて再読み込みしてください。'],
};
function failure(status: number, retryAfter?: string, code = errors[status][0]) {
  const message = code === 'CURSOR_INVALID' ? 'ページの続きが無効になりました。同じ検索条件で最初のページを取得できます。' : errors[status][1];
  return new ManagementReadError(status, { code, message, request_id: 'm06-fixture',
    retryable: [429, 500, 503].includes(status) }, retryAfter);
}

// Kept by the demo above page mounts. Changing shop, search or scenario cannot shorten a wait.
export function createProductReadLimits(now = () => performance.now(), shared?: {
  remaining(actor: string): number; observe(actor: string, seconds: number): Promise<void> | void;
}) {
  const deadlines = new Map<string, number>();
  return {
    remaining(actor: string) { return Math.max(0, (deadlines.get(actor) ?? 0) - now(), shared?.remaining(actor) ?? 0); },
    async observe(actor: string, seconds: number) {
      deadlines.set(actor, Math.max(deadlines.get(actor) ?? 0, now() + seconds * 1000));
      await shared?.observe(actor, seconds);
    },
  };
}

const dishes = ['季節の焼きそば', '抹茶ソーダ', '焼きたてパン', '日替わり弁当', '記念セット', '限定メニュー'];
const products: Product[] = shops.flatMap((shop, s) => dishes.map((dish, i) => ({
  event_id: shop.event_id, shop_id: shop.shop_id,
  product_id: '00000007-0000-4000-8000-' + String(s * 10 + i + 1).padStart(12, '0'),
  name: i === 5 ? (shop.name + '限定').repeat(8) + dish : shop.name + 'の' + dish,
  description: ['当日仕込みのソースで仕上げます。', '氷入りの冷たいドリンクです。', '数量管理の対象外です。',
    '提供を一時停止しています。', '販売を終了した商品です。', '特別仕様の事前展示商品です。'][i],
  price: i === 5 ? '987654321098765432109876543210' : String(350 + i * 50),
  status: (['ON_SALE', 'ON_SALE', 'ON_SALE', 'STOPPED', 'ARCHIVED', 'ON_SALE'] as const)[i],
  display_order: Math.floor(i / 2), inventory_managed: i !== 2,
  available_quantity: [8, 0, null, 4, 2, 1][i], image_path: null, version: '9007199254740993', checked_at: checkedAt,
})));
const stocks = new Map<string, Stock>();
for (const p of products) {
  if (!p.inventory_managed) continue;
  // The inventory read occurs after the list snapshot (one additional reservation on the first dish).
  const available = p.display_order === 0 && p.available_quantity === 8 ? 7 : p.available_quantity!;
  const reserved = p.status === 'ON_SALE' ? 3 : 0;
  stocks.set(p.product_id, { event_id: p.event_id, shop_id: p.shop_id, product_id: p.product_id,
    on_hand: available + reserved, reserved, available, version: '14', checked_at: '2026-10-15T03:01:00Z' });
}

export function seedCatalog(): CatalogData {
  const reservations = shops.flatMap(shop => {
    const active = products.filter(p => p.event_id === shop.event_id && p.shop_id === shop.shop_id && p.status === 'ON_SALE' && p.inventory_managed);
    const groups = active.length > 1 ? [active.slice(0, 2), ...active.slice(2).map(p => [p])] : active.map(p => [p]);
    return groups.map((group, index) => ({
      payment_request_id: `fixture-request-${shop.shop_id}-${index}`,
      event_id: shop.event_id, shop_id: shop.shop_id, status: 'ACTIVE' as const,
      lines: group.map(p => ({ product_id: p.product_id, quantity: stocks.get(p.product_id)!.reserved })),
    }));
  });
  return structuredClone({ products, stocks: Object.fromEntries(stocks), moves: {},
    reservationHistory: products.filter(p => p.inventory_managed).map(p => p.product_id), reservations });
}

export function createProductFixture(authority: () => DisplayAuthority, shopRecords: readonly Shop[],
  scenario: ProductScenario, limits: ReturnType<typeof createProductReadLimits>, currentData: () => CatalogData = seedCatalog,
  commandWait: (actor: string) => number = () => 0): ProductReader {
  let limited = false;
  const cursors = new Map<string, { binding: string; order: number; id: string; expires: number }>();
  async function read(eventId: string, shopId: string | undefined, operation: 'catalog' | 'stock', signal: AbortSignal) {
    const actor = authority().accountId;
    const check = () => {
      signal.throwIfAborted();
      const current = authority();
      if (scenario === '401' || current.accountId !== actor) throw failure(401);
      if (scenario === '403') throw failure(403);
      if (!shopId || !shopRecords.some(s => s.event_id === eventId && s.shop_id === shopId)
          || !productAccess(current, eventId, shopId)[operation]) throw failure(404);
      const remaining = Math.max(limits.remaining(actor), commandWait(actor));
      if (remaining > 0) throw failure(429, String(Math.ceil(remaining / 1000)));
      if (scenario === 'offline' || globalThis.navigator?.onLine === false) throw new TypeError('通信できません。接続を確認してください。');
    };
    check();
    if (scenario === 'slow') await new Promise<void>(resolve => setTimeout(resolve, 750));
    check();
    if (scenario === '429') {
      if (!limited) { limited = true; await limits.observe(actor, 5); throw failure(429, '5'); }
    } else if (Object.hasOwn(errors, scenario)) throw failure(Number(scenario));
  }
  function lookup(eventId: string, id: string) {
    return currentData().products.find(p => p.event_id === eventId && p.product_id === id && (scenario !== 'empty' || !products.some(seed => seed.product_id === id)));
  }
  return {
    async listProducts(eventId, query, signal) {
      await read(eventId, query.shop_id, 'catalog', signal);
      const limit = query.limit ?? 50;
      if (query.view !== 'BUSINESS' || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
          (query.name !== undefined && (!query.name || [...query.name].length > 100 || query.name.includes('\0')))) throw failure(422);
      const binding = JSON.stringify([authority().accountId, eventId, query.shop_id, query.view, query.name]);
      const cursor = query.cursor === undefined ? undefined : cursors.get(query.cursor);
      if (query.cursor !== undefined && (!cursor || cursor.binding !== binding || cursor.expires <= performance.now()))
        throw failure(422, undefined, 'CURSOR_INVALID');
      const rows = currentData().products.filter(p => p.event_id === eventId && p.shop_id === query.shop_id &&
        (scenario !== 'empty' || !products.some(seed => seed.product_id === p.product_id)) && p.name.toLowerCase().includes(query.name?.toLowerCase() ?? '')).sort((a, b) =>
          a.display_order - b.display_order || a.product_id.localeCompare(b.product_id));
      const after = cursor ? rows.filter(p => p.display_order > cursor.order || (p.display_order === cursor.order && p.product_id > cursor.id)) : rows;
      const items = after.slice(0, limit);
      const next = after.length > limit ? crypto.randomUUID() : null;
      const last = items.at(-1);
      if (next && last) cursors.set(next, { binding, order: last.display_order, id: last.product_id, expires: performance.now() + 30 * 60000 });
      return { items: structuredClone(items), next_cursor: next, checked_at: new Date().toISOString() };
    },
    async getProduct(eventId, id, signal) {
      const row = lookup(eventId, id);
      await read(eventId, row?.shop_id, 'catalog', signal);
      if (!row) throw failure(404);
      return structuredClone(lookup(eventId, id)!);
    },
    async getProductInventory(eventId, id, signal) {
      const row = lookup(eventId, id);
      await read(eventId, row?.shop_id, 'stock', signal);
      const stock = currentData().stocks[id];
      if (!row || !stock) throw failure(404);
      return structuredClone(stock);
    },
  };
}
