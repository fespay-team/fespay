import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { parse } from './auth-db.js';
import {
  applyEventCommand, dbTime, EventCommandError, eventCommandHash, findEventCommand, keyHeader, queryParams,
  textLength, transactionResultPath, uuid, version, type EventCommand, type EventSession,
} from './event-commands.js';
import { ApiError, readJson } from './http-input.js';
import { itemRequestExpired } from './product-reservations.js';
import { enqueueCartChanges } from './resource-outbox.js';
import { getShop, isActiveParticipant, notFound } from './shop-access.js';

const quantities = z.array(z.strictObject({ product_id: uuid, quantity: z.number().int().min(1).max(999) }))
  .max(50).refine(lines => new Set(lines.map(line => line.product_id)).size === lines.length);
const createSchema = z.strictObject({
  shop_id: uuid, lines: quantities, fixed_shop_identifier: textLength(20, 128).optional(),
});
const updateSchema = z.strictObject({ expected_version: version, lines: quantities });
type CartInput = z.infer<typeof quantities>;
type CartRoute = 'MOBILE' | 'FIXED_QR';
type OwnedCart = {
  cart_id: string;
  event_id: string;
  shop_id: string;
  account_id: string;
  route: CartRoute;
  status: 'OPEN' | 'CHECKOUT_PENDING' | 'CHECKED_OUT' | 'CANCELLED';
  version: string;
  payment_request_id: string | null;
};
type ProductReference = { product_id: string; product_version: string; name: string; reference_unit_price: string };
type CartReference = ProductReference & { quantity: number };

const path = '/v1/events/:event_id/carts';
const operationSchema = z.enum(['createCart', 'updateCart']);
const cartPath = (eventId: string, cartId: string) => `/v1/events/${eventId}/carts/${cartId}`;
const shopPath = (eventId: string, shopId: string) => `/v1/events/${eventId}/shops/${shopId}`;
const maximumAmount = 10n ** 30n - 1n;

async function getOwnedCart(db: PoolClient, actorId: string, eventId: string, cartId: string,
  lock?: 'SHARE' | 'UPDATE') {
  const { rows: [cart] } = await db.query<OwnedCart>(
    `SELECT id AS cart_id,event_id,shop_id,account_id,route,status,version::text,payment_request_id
       FROM public.carts WHERE event_id=$1 AND id=$2 AND account_id=$3${lock ? ' FOR ' + lock : ''}`,
    [eventId, cartId, actorId],
  );
  if (!cart) throw notFound();
  return cart;
}

function referenceAmounts<T extends { reference_unit_price: string; quantity: number }>(items: T[]) {
  let total = 0n;
  const lines = items.map(item => {
    const lineTotal = BigInt(item.reference_unit_price) * BigInt(item.quantity);
    total += lineTotal;
    return { ...item, reference_line_total: lineTotal.toString() };
  });
  if (total > maximumAmount) throw new ApiError('VALIDATION_ERROR', 422);
  return { lines, reference_total: total.toString() };
}

async function readCart(db: PoolClient, actorId: string, eventId: string, cartId: string) {
  const { payment_request_id, ...cart } = await getOwnedCart(db, actorId, eventId, cartId, 'SHARE');
  const { rows } = await db.query<CartReference>(
    `SELECT p.id AS product_id,p.version::text AS product_version,p.name,
            p.price::text AS reference_unit_price,l.quantity
       FROM public.cart_lines l JOIN public.products p
         ON p.event_id=l.event_id AND p.shop_id=l.shop_id AND p.id=l.product_id
      WHERE l.event_id=$1 AND l.shop_id=$2 AND l.cart_id=$3 ORDER BY l.product_id`,
    [eventId, cart.shop_id, cartId],
  );
  return {
    ...cart, ...referenceAmounts(rows),
    ...(payment_request_id ? { payment_request_id } : {}),
    checked_at: await dbTime(db),
  };
}

async function priceSelection(db: PoolClient, eventId: string, shopId: string, chosen: CartInput, cartId?: string) {
  if (!chosen.length) return '0';
  const { rows } = await db.query<{ reference_unit_price: string; quantity: number; status: string; has_stock: boolean }>(
    `SELECT p.price::text AS reference_unit_price, selected.quantity, p.status,
            CASE WHEN NOT p.inventory_managed OR selected.quantity <= coalesce(saved.quantity, 0) THEN true
                 WHEN selected.quantity <= i.on_hand - i.reserved THEN true
                 WHEN i.on_hand IS NULL OR selected.quantity > i.on_hand THEN false
                 ELSE selected.quantity <= i.on_hand - i.reserved + (
                   SELECT coalesce(sum(hold.quantity), 0)
                     FROM public.stock_reservations hold
                     JOIN public.payment_requests r ON r.event_id=hold.event_id AND r.shop_id=hold.shop_id
                       AND r.id=hold.payment_request_id
                    WHERE hold.event_id=p.event_id AND hold.shop_id=p.shop_id AND hold.product_id=p.id
                      AND hold.status='RESERVED' AND r.basis='ITEMS' AND r.status IN ('CREATED','AWAITING_APPROVAL')
                      AND (${itemRequestExpired})
                 ) END AS has_stock
       FROM unnest($3::uuid[], $4::integer[]) AS selected(product_id,quantity)
       JOIN public.products p ON p.event_id=$1 AND p.shop_id=$2 AND p.id=selected.product_id
       LEFT JOIN public.inventory i ON i.event_id=p.event_id AND i.shop_id=p.shop_id AND i.product_id=p.id
       LEFT JOIN public.cart_lines saved ON saved.cart_id=$5::uuid AND saved.product_id=p.id`,
    [eventId, shopId, chosen.map(line => line.product_id), chosen.map(line => line.quantity), cartId ?? null],
  );
  if (rows.length !== chosen.length) throw notFound();
  if (rows.some(product => product.status !== 'ON_SALE')) throw new ApiError('INVALID_STATE', 409);
  if (rows.some(product => !product.has_stock)) throw new ApiError('INSUFFICIENT_STOCK', 409);
  return referenceAmounts(rows).reference_total;
}

async function insertLines(db: PoolClient, eventId: string, shopId: string, cartId: string, lines: CartInput) {
  if (!lines.length) return;
  await db.query(
    `INSERT INTO public.cart_lines(id,event_id,shop_id,cart_id,product_id,quantity)
     SELECT gen_random_uuid(),$1,$2,$3,product_id,quantity
       FROM unnest($4::uuid[],$5::integer[]) AS items(product_id,quantity)`,
    [eventId, shopId, cartId, lines.map(line => line.product_id), lines.map(line => line.quantity)],
  );
}

function requireVisibleCartShop(shop: Awaited<ReturnType<typeof getShop>>) {
  if (!shop.visible || shop.status === 'ARCHIVED' || shop.lifecycle === 'DRAFT') throw notFound();
}

function checkCartShop(shop: Awaited<ReturnType<typeof getShop>>, route: CartRoute) {
  requireVisibleCartShop(shop);
  if (shop.lifecycle !== 'PUBLISHED' && shop.lifecycle !== 'RUNNING') throw new ApiError('INVALID_STATE', 409);
  if (!shop.products_enabled || !shop.orders_enabled || !shop.mobile_orders_enabled ||
      (route === 'FIXED_QR' && !shop.fixed_qr_enabled)) throw new ApiError('FEATURE_DEPENDENCY', 422);
}

async function readCommandTarget(db: PoolClient, actorId: string, eventId: string, saved: EventCommand) {
  const id = saved.result_resource_id;
  if (!id) throw notFound();
  if (saved.result_kind === 'cart') return getOwnedCart(db, actorId, eventId, id, 'SHARE');
  if (saved.result_kind !== 'shop') throw notFound();
  requireVisibleCartShop(await getShop(db, eventId, id, 'share'));
  if (!await isActiveParticipant(db, actorId, eventId)) throw notFound();
  return undefined;
}

async function recoverCartCommand(db: PoolClient, scope: Parameters<typeof findEventCommand>[1], hash: Buffer) {
  const saved = await findEventCommand(db, scope);
  if (!saved) return undefined;
  const cart = await readCommandTarget(db, scope.actorId, scope.eventId, saved);
  if (!saved.request_hash.equals(hash)) throw new ApiError('IDEMPOTENCY_CONFLICT', 409);
  if (saved.status === 'PENDING') throw new ApiError('REQUEST_IN_PROGRESS', 202, true);
  if (saved.status === 'REJECTED') {
    const id = saved.result_resource_id!;
    throw new EventCommandError(saved.rejection_code ?? 'INVALID_STATE', {
      resource_id: id, query_path: cart ? cartPath(scope.eventId, id) : shopPath(scope.eventId, id),
    });
  }
  if (!cart) throw notFound();
  return cart.cart_id;
}

export function registerCartRoutes(router: Hono, withSession: EventSession) {
  router.post(path, async c => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const key = keyHeader(c);
    const body = parse(createSchema, await readJson(c.req.raw));
    const shopId = body.shop_id;
    const operation = 'createCart';
    const hash = eventCommandHash(eventId, operation, c.req.method, [], body);
    return withSession(c, true, async (db, actorId, revision, requestId) => {
      const scope = { actorId, eventId, operation, key };
      const saved = await recoverCartCommand(db, scope, hash);
      if (saved) return readCart(db, actorId, eventId, saved);
      const shop = await getShop(db, eventId, shopId, 'share');
      if (!await isActiveParticipant(db, actorId, eventId)) throw notFound();
      const cartId = await applyEventCommand(db, {
        ...scope, shopId, hash, revision, requestId, resourceType: 'cart',
        rejection: { resourceType: 'shop', resourceId: shopId, queryPath: shopPath(eventId, shopId) },
      }, async () => {
        const route = body.fixed_shop_identifier === undefined ? 'MOBILE' : 'FIXED_QR';
        checkCartShop(shop, route);
        if (route === 'FIXED_QR' && shop.public_identifier !== body.fixed_shop_identifier) throw notFound();
        const referenceTotal = await priceSelection(db, eventId, shopId, body.lines);
        const id = randomUUID();
        await db.query(
          `WITH changed AS (
             INSERT INTO public.carts(id,event_id,shop_id,account_id,route,status,reference_total)
             VALUES($1,$2,$3,$4,$5,'OPEN',$6) RETURNING event_id, id AS resource_id, version
           ) ${enqueueCartChanges}`,
          [id, eventId, shopId, actorId, route, referenceTotal],
        );
        await insertLines(db, eventId, shopId, id, body.lines);
        return id;
      });
      if (cartId instanceof EventCommandError) return cartId;
      return readCart(db, actorId, eventId, cartId);
    }, 201);
  });

  router.get(path + '/:cart_id', c => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const cartId = parse(uuid, c.req.param('cart_id'));
    return withSession(c, false, (db, actorId) => readCart(db, actorId, eventId, cartId));
  });

  router.patch(path + '/:cart_id', async c => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const cartId = parse(uuid, c.req.param('cart_id'));
    const key = keyHeader(c);
    const body = parse(updateSchema, await readJson(c.req.raw));
    const operation = 'updateCart';
    const hash = eventCommandHash(eventId, operation, c.req.method, [cartId], body);
    return withSession(c, true, async (db, actorId, revision, requestId) => {
      const { shop_id: shopId } = await getOwnedCart(db, actorId, eventId, cartId);
      const scope = { actorId, eventId, operation, key };
      const saved = await recoverCartCommand(db, scope, hash);
      if (saved) return readCart(db, actorId, eventId, saved);
      const shop = await getShop(db, eventId, shopId, 'share');
      if (!await isActiveParticipant(db, actorId, eventId)) throw notFound();
      const applied = await applyEventCommand(db, {
        ...scope, shopId, hash, revision, requestId, resourceType: 'cart',
        rejection: { resourceType: 'cart', resourceId: cartId, queryPath: cartPath(eventId, cartId) },
      }, async () => {
        const cart = await getOwnedCart(db, actorId, eventId, cartId, 'UPDATE');
        if (cart.status !== 'OPEN') throw new ApiError('INVALID_STATE', 409);
        if (cart.version !== body.expected_version) throw new ApiError('VERSION_CONFLICT', 409);
        checkCartShop(shop, cart.route);
        const referenceTotal = await priceSelection(db, eventId, shopId, body.lines, cartId);
        await db.query('DELETE FROM public.cart_lines WHERE event_id=$1 AND shop_id=$2 AND cart_id=$3',
          [eventId, shopId, cartId]);
        await insertLines(db, eventId, shopId, cartId, body.lines);
        await db.query(
          `WITH changed AS (
             UPDATE public.carts SET reference_total=$4,version=version+1,updated_at=clock_timestamp()
              WHERE event_id=$1 AND shop_id=$2 AND id=$3 RETURNING event_id, id AS resource_id, version
           ) ${enqueueCartChanges}`,
          [eventId, shopId, cartId, referenceTotal],
        );
        return cartId;
      });
      if (applied instanceof EventCommandError) return applied;
      return readCart(db, actorId, eventId, applied);
    });
  });

  router.get(transactionResultPath, (c, next) => {
    const requested = operationSchema.safeParse(c.req.query('operation'));
    if (!requested.success) return next();
    queryParams(c, ['operation']);
    const eventId = parse(uuid, c.req.param('event_id'));
    const key = keyHeader(c);
    return withSession(c, false, async (db, actorId) => {
      const saved = await findEventCommand(db, { actorId, eventId, operation: requested.data, key });
      const checked_at = await dbTime(db);
      if (!saved?.result_resource_id) return { status: 'UNKNOWN', checked_at };
      const cart = await readCommandTarget(db, actorId, eventId, saved);
      if (saved.status === 'REJECTED') return {
        status: 'REJECTED', checked_at,
        rejection: { code: saved.rejection_code, message: '要求は拒否されました。現在の状態を確認してください。' },
      };
      if (saved.status === 'PENDING') return { status: 'PENDING', checked_at };
      if (!cart) throw notFound();
      return {
        status: 'SUCCEEDED', checked_at,
        resource: {
          resource_type: 'cart', resource_id: cart.cart_id, query_path: cartPath(eventId, cart.cart_id),
          version: cart.version, status: cart.status,
        },
      };
    });
  });
}
