import type { PoolClient } from 'pg';
import { enqueueCartChanges, enqueueInventoryChanges } from './resource-outbox.js';
import { ApiError } from './http-input.js';

export type ProductScope = { eventId: string; shopId: string; productId: string };

// Called while holding the shop lock, before locking payment requests or
// reservations. A terminal request releases every line, including other products.
export async function endProductRequests(db: PoolClient, scope: ProductScope, cause: 'EXPIRED' | 'CANCELLED') {
  const { eventId, shopId, productId } = scope;
  const { rows: candidates } = await db.query<{ id: string }>(
    `SELECT r.id FROM public.payment_requests r
      WHERE r.event_id=$1 AND r.shop_id=$2 AND r.basis='ITEMS'
        AND r.status IN ('CREATED','AWAITING_APPROVAL')
        AND ((r.content_snapshot->'lines') @> jsonb_build_array(jsonb_build_object('product_id',$3::text))
          OR EXISTS (SELECT 1 FROM public.stock_reservations sr
                      WHERE sr.event_id=r.event_id AND sr.shop_id=r.shop_id
                        AND sr.payment_request_id=r.id AND sr.product_id=$3::uuid AND sr.status='RESERVED'))
        AND ($4='CANCELLED' OR r.approval_expires_at<=statement_timestamp()
          OR r.reservation_expires_at<=statement_timestamp()
          OR EXISTS (SELECT 1 FROM public.stock_reservations sr
                      WHERE sr.event_id=r.event_id AND sr.shop_id=r.shop_id AND sr.payment_request_id=r.id
                        AND sr.status='RESERVED' AND sr.expires_at<=statement_timestamp()))
      ORDER BY r.id`,
    [eventId, shopId, productId, cause],
  );
  if (!candidates.length) return;
  const ids = candidates.map(({ id }) => id);
  await db.query(
    `SELECT i.id FROM public.inventory i
      WHERE i.event_id=$1 AND i.shop_id=$2 AND EXISTS (
        SELECT 1 FROM public.stock_reservations sr
         WHERE sr.event_id=i.event_id AND sr.shop_id=i.shop_id AND sr.product_id=i.product_id
           AND sr.payment_request_id=ANY($3::uuid[]) AND sr.status='RESERVED')
      ORDER BY i.product_id FOR UPDATE`,
    [eventId, shopId, ids],
  );
  await db.query(
    `SELECT id FROM public.payment_requests WHERE event_id=$1 AND shop_id=$2 AND id=ANY($3::uuid[])
      ORDER BY id FOR UPDATE`,
    [eventId, shopId, ids],
  );
  const { rows: ended } = await db.query<{ id: string }>(
    `UPDATE public.payment_requests r SET status=$4, version=version+1, updated_at=clock_timestamp()
      WHERE r.event_id=$1 AND r.shop_id=$2 AND r.id=ANY($3::uuid[])
        AND r.status IN ('CREATED','AWAITING_APPROVAL')
        AND ($4='CANCELLED' OR r.approval_expires_at<=statement_timestamp()
          OR r.reservation_expires_at<=statement_timestamp()
          OR EXISTS (SELECT 1 FROM public.stock_reservations sr
                      WHERE sr.event_id=r.event_id AND sr.shop_id=r.shop_id AND sr.payment_request_id=r.id
                        AND sr.status='RESERVED' AND sr.expires_at<=statement_timestamp()))
      RETURNING id`,
    [eventId, shopId, ids, cause],
  );
  if (!ended.length) return;
  const endedIds = ended.map(({ id }) => id);
  const { rows: [projection] } = await db.query<{ complete: boolean }>(
    `WITH released AS (
       UPDATE public.stock_reservations SET status=$4, version=version+1, updated_at=clock_timestamp()
        WHERE event_id=$1 AND shop_id=$2 AND payment_request_id=ANY($3::uuid[]) AND status='RESERVED'
        RETURNING product_id, quantity
     ), totals AS (SELECT product_id, sum(quantity) AS quantity FROM released GROUP BY product_id),
     changed AS (
       UPDATE public.inventory i SET reserved=i.reserved-t.quantity, version=version+1, updated_at=clock_timestamp()
         FROM totals t WHERE i.event_id=$1 AND i.shop_id=$2 AND i.product_id=t.product_id
        RETURNING i.event_id, i.product_id AS resource_id, i.version
     ), notified AS (${enqueueInventoryChanges})
     SELECT (SELECT count(*) FROM totals)=(SELECT count(*) FROM notified) AS complete`,
    [eventId, shopId, endedIds, cause === 'EXPIRED' ? 'EXPIRED' : 'RELEASED'],
  );
  if (!projection.complete) throw new ApiError('DB_UNAVAILABLE', 503, true);
  await db.query(
    `WITH changed AS (
       UPDATE public.carts SET status='OPEN', payment_request_id=NULL, version=version+1, updated_at=clock_timestamp()
        WHERE event_id=$1 AND shop_id=$2 AND payment_request_id=ANY($3::uuid[]) AND status='CHECKOUT_PENDING'
        RETURNING event_id, id AS resource_id, version
     ) ${enqueueCartChanges}`,
    [eventId, shopId, endedIds],
  );
}
