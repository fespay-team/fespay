import type { PoolClient } from 'pg';
import { enqueueInventoryChanges } from './resource-outbox.js';
import { ApiError } from './http-input.js';
import { endProductRequests, type ProductScope } from './product-reservations.js';
import { notFound } from './shop-access.js';

export const MAX_STOCK = 2147483647;
export type ProductFields = {
  name: string;
  description: string;
  price: string;
  display_order: number;
  inventory_managed: boolean;
};
type ProductStatus = 'ON_SALE' | 'STOPPED' | 'ARCHIVED';
type ProductRow = ProductFields & {
  product_id: string;
  event_id: string;
  shop_id: string;
  status: ProductStatus;
  version: string;
  image_path: string | null;
  available_quantity: number | null;
};
type Stock = {
  product_id: string;
  event_id: string;
  shop_id: string;
  on_hand: number;
  reserved: number;
  available: number;
  version: string;
};
type MoveKind = 'ADD' | 'WASTE' | 'CORRECTION' | 'RETURN_TO_STOCK';
type Move = {
  inventory_move_id: string;
  event_id: string;
  shop_id: string;
  product_id: string;
  kind: MoveKind;
  quantity: number;
  reason: string;
  refund_line_id: string | null;
  occurred_at: Date;
};

const productColumns = `p.id AS product_id,p.event_id,p.shop_id,p.name,p.description,p.price::text,
    p.status,p.display_order::integer,p.inventory_managed,p.version::text,
    CASE WHEN p.image_key IS NOT NULL THEN '/v1/events/'||p.event_id||'/products/'||p.id||'/image' END AS image_path,
    CASE WHEN p.inventory_managed THEN coalesce(i.on_hand-i.reserved,0)::integer END AS available_quantity`;
const productTables = `public.products p LEFT JOIN public.inventory i
    ON i.event_id=p.event_id AND i.shop_id=p.shop_id AND i.product_id=p.id`;

export async function getProduct(db: PoolClient, eventId: string, productId: string) {
  const { rows: [product] } = await db.query<ProductRow>(
    `SELECT ${productColumns} FROM ${productTables} WHERE p.event_id=$1 AND p.id=$2`,
    [eventId, productId],
  );
  if (!product) throw notFound();
  return product;
}

export async function listProducts(db: PoolClient, input: {
  eventId: string; shopId: string; name: string | null; business: boolean; limit: number;
  after?: { displayOrder: number; productId: string };
}) {
  const { rows } = await db.query<ProductRow>(
    `SELECT ${productColumns} FROM ${productTables}
      WHERE p.event_id=$1 AND p.shop_id=$2 AND ($3 OR p.status='ON_SALE')
        AND ($4::text IS NULL OR strpos(lower(p.name),lower($4))>0)
        AND ($5::int IS NULL OR (p.display_order,p.id)>($5::int,$6::uuid))
      ORDER BY p.display_order,p.id LIMIT $7`,
    [input.eventId, input.shopId, input.business, input.name, input.after?.displayOrder ?? null,
      input.after?.productId ?? null, input.limit],
  );
  return rows;
}

async function ensureStock(db: PoolClient, scope: ProductScope) {
  await db.query(
    `WITH changed AS (
       INSERT INTO public.inventory(id,event_id,shop_id,product_id)
       VALUES(gen_random_uuid(),$1,$2,$3) ON CONFLICT(product_id) DO NOTHING
       RETURNING event_id, product_id AS resource_id, version
     ) ${enqueueInventoryChanges}`,
    [scope.eventId, scope.shopId, scope.productId],
  );
}

export async function insertProduct(db: PoolClient, scope: ProductScope, fields: ProductFields) {
  await db.query(
    `INSERT INTO public.products(id,event_id,shop_id,name,description,price,status,display_order,inventory_managed)
     VALUES($1,$2,$3,$4,$5,$6,'ON_SALE',$7,$8)`,
    [scope.productId, scope.eventId, scope.shopId, fields.name, fields.description, fields.price,
      fields.display_order, fields.inventory_managed],
  );
  if (fields.inventory_managed) await ensureStock(db, scope);
}

export async function changeProduct(db: PoolClient, scope: ProductScope, expectedVersion: string,
  change: (ProductFields & { status: ProductStatus }) | undefined) {
  await db.query('SELECT id FROM public.products WHERE event_id=$1 AND shop_id=$2 AND id=$3 FOR UPDATE',
    [scope.eventId, scope.shopId, scope.productId]);
  const old = await getProduct(db, scope.eventId, scope.productId);
  if (old.version !== expectedVersion) throw new ApiError('VERSION_CONFLICT', 409);
  const fields = change ?? { ...old, status: 'ARCHIVED' };
  if (old.status === 'ARCHIVED' && change) throw new ApiError('INVALID_STATE', 409);
  if (old.inventory_managed && !fields.inventory_managed) {
    const { rows: [row] } = await db.query<{ has_history: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM public.inventory WHERE event_id=$1 AND shop_id=$2 AND product_id=$3 AND on_hand>0)
           OR EXISTS(SELECT 1 FROM public.stock_reservations WHERE event_id=$1 AND shop_id=$2 AND product_id=$3)
           OR EXISTS(SELECT 1 FROM public.stock_moves WHERE event_id=$1 AND shop_id=$2 AND product_id=$3)
           OR EXISTS(SELECT 1 FROM public.order_lines WHERE event_id=$1 AND shop_id=$2 AND product_id=$3) AS has_history`,
      [scope.eventId, scope.shopId, scope.productId],
    );
    if (row.has_history) throw new ApiError('INVALID_STATE', 409);
  }
  if (fields.status !== 'ON_SALE') await endProductRequests(db, scope, 'CANCELLED');
  await db.query(
    `UPDATE public.products SET name=$4,description=$5,price=$6,display_order=$7,
        inventory_managed=$8,status=$9,version=version+1,updated_at=clock_timestamp()
      WHERE event_id=$1 AND shop_id=$2 AND id=$3`,
    [scope.eventId, scope.shopId, scope.productId, fields.name, fields.description, fields.price,
      fields.display_order, fields.inventory_managed, fields.status],
  );
  if (fields.inventory_managed) await ensureStock(db, scope);
}

export async function getStock(db: PoolClient, scope: ProductScope): Promise<Stock> {
  const { rows: [stock] } = await db.query<Stock>(
    `SELECT p.id AS product_id,p.event_id,p.shop_id,
            coalesce(i.on_hand,0)::integer AS on_hand,coalesce(i.reserved,0)::integer AS reserved,
            coalesce(i.on_hand-i.reserved,0)::integer AS available,coalesce(i.version::text,'1') AS version
       FROM ${productTables}
      WHERE p.event_id=$1 AND p.shop_id=$2 AND p.id=$3 AND p.inventory_managed`,
    [scope.eventId, scope.shopId, scope.productId],
  );
  if (!stock) throw notFound();
  return stock;
}

export async function getMove(db: PoolClient, eventId: string, moveId: string) {
  const { rows: [move] } = await db.query<Move>(
    `SELECT id AS inventory_move_id,event_id,shop_id,product_id,kind,
            abs(delta)::integer AS quantity,reason,refund_line_id,created_at AS occurred_at
       FROM public.stock_moves WHERE event_id=$1 AND id=$2`,
    [eventId, moveId],
  );
  if (!move) throw notFound();
  return move;
}

export async function moveDto(db: PoolClient, move: Move, checkedAt: string) {
  const { refund_line_id, occurred_at, ...fields } = move;
  const scope = { eventId: move.event_id, shopId: move.shop_id, productId: move.product_id };
  return {
    ...fields,
    stock: { ...await getStock(db, scope), checked_at: checkedAt },
    ...(refund_line_id ? { refund_line_id } : {}),
    occurred_at: occurred_at.toISOString(),
  };
}

type ManualMove = { reason: string; expected_version: string } & (
  { kind: 'ADD' | 'WASTE'; quantity: number } | { kind: 'CORRECTION'; target_on_hand: number }
);

export async function recordInventoryMove(db: PoolClient, scope: ProductScope, input: ManualMove,
  actorId: string, commandId: string, moveId: string) {
  await endProductRequests(db, scope, 'EXPIRED');
  await ensureStock(db, scope);
  await db.query('SELECT id FROM public.inventory WHERE event_id=$1 AND shop_id=$2 AND product_id=$3 FOR UPDATE',
    [scope.eventId, scope.shopId, scope.productId]);
  const stock = await getStock(db, scope);
  if (stock.version !== input.expected_version) throw new ApiError('VERSION_CONFLICT', 409);
  const target = input.kind === 'CORRECTION'
    ? input.target_on_hand
    : stock.on_hand + (input.kind === 'ADD' ? input.quantity : -input.quantity);
  if (target < stock.reserved) throw new ApiError('INSUFFICIENT_STOCK', 409);
  if (target > MAX_STOCK) throw new ApiError('VALIDATION_ERROR', 422);
  await db.query(
    `WITH changed AS (
       UPDATE public.inventory SET on_hand=$4,version=version+1,updated_at=clock_timestamp()
        WHERE event_id=$1 AND shop_id=$2 AND product_id=$3
        RETURNING event_id, product_id AS resource_id, version
     ) ${enqueueInventoryChanges}`,
    [scope.eventId, scope.shopId, scope.productId, target],
  );
  await db.query(
    `INSERT INTO public.stock_moves(id,event_id,shop_id,product_id,kind,idempotency_id,delta,reason,actor_account_id,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp())`,
    [moveId, scope.eventId, scope.shopId, scope.productId, input.kind, commandId,
      target-stock.on_hand, input.reason, actorId],
  );
}
