import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { parse } from './auth-db.js';
import { CONTEXT_LIFETIME, tokenCodec } from './auth-tokens.js';
import { ApiError, readJson } from './http-input.js';
import {
  applyEventCommand, dbTime, EventCommandError, eventCommandHash, findEventCommand, keyHeader,
  queryParams, textLength, transactionResultPath, uuid, version, type EventCommand, type EventSession,
} from './event-commands.js';
import { endProductRequests } from './product-reservations.js';
import {
  changeProduct, getMove, getProduct, getStock, insertProduct, listProducts, MAX_STOCK, moveDto,
  recordInventoryMove,
} from './product-store.js';
import { canBrowseCatalog, canUseShop, getShop, notFound, productReadPermissions, stockReadPermissions } from './shop-access.js';

const stockCount = z.number().int().min(0).max(MAX_STOCK);
const positiveCount = stockCount.min(1);
const reasonedVersion = z.strictObject({
  expected_version: version, reason: textLength(1, 1000).refine(value => /\S/u.test(value)),
});
const productFields = {
  name: textLength(1, 100),
  description: textLength(0, 1000),
  price: z.string().regex(/^[1-9][0-9]{0,29}$/),
  display_order: stockCount,
  inventory_managed: z.boolean(),
};
const createSchema = z.strictObject({ ...productFields, shop_id: uuid });
const updateSchema = reasonedVersion.extend({
  ...productFields, status: z.enum(['ON_SALE', 'STOPPED', 'ARCHIVED']),
});
const moveFields = { ...reasonedVersion.shape, product_id: uuid };
const moveSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...moveFields, kind: z.literal('ADD'), quantity: positiveCount }),
  z.strictObject({ ...moveFields, kind: z.literal('WASTE'), quantity: positiveCount }),
  z.strictObject({ ...moveFields, kind: z.literal('CORRECTION'), target_on_hand: stockCount }),
]);

const operations = ['createProduct', 'updateProduct', 'archiveProduct', 'createInventoryMove'] as const;
const operationSchema = z.enum(operations);
type Operation = typeof operations[number];
const productPath = '/v1/events/:event_id/products';
const itemPath = productPath + '/:product_id';
const movePath = '/v1/events/:event_id/inventory-moves';
function resultPermissions(operation: Operation) {
  return operation === 'createInventoryMove' ? ['MANAGE_INVENTORY'] as const : productReadPermissions;
}

async function readCommandTarget(db: PoolClient, actorId: string, eventId: string, operation: Operation, saved: EventCommand) {
  const id = saved.result_resource_id;
  if (!id) throw notFound();
  const product = saved.result_kind === 'product' ? await getProduct(db, eventId, id) : undefined;
  const move = saved.result_kind === 'inventory_move' ? await getMove(db, eventId, id) : undefined;
  const shopId = product?.shop_id ?? move?.shop_id ?? (saved.result_kind === 'shop' ? id : undefined);
  if (!shopId) throw notFound();
  const shop = await getShop(db, eventId, shopId);
  if (!await canUseShop(db, actorId, eventId, shopId, shop, resultPermissions(operation))) throw notFound();
  return product;
}

export function registerProductRoutes(router: Hono, withSession: EventSession, secret: string) {
  const codec = tokenCodec(secret);
  const cursorSchema = z.strictObject({
    expires: z.number().int(), displayOrder: stockCount, productId: uuid,
  });
  router.get(productPath, (c) => {
    const params = queryParams(c, ['shop_id', 'name', 'view', 'limit', 'cursor']);
    const eventId = parse(uuid, c.req.param('event_id'));
    const shopId = parse(uuid, params.get('shop_id'));
    const name = parse(textLength(1, 100).nullable(), params.get('name'));
    const view = parse(z.enum(['PUBLIC', 'BUSINESS']), params.get('view') ?? 'PUBLIC');
    const pageSize = Number(parse(z.string().regex(/^(?:[1-9][0-9]?|100)$/), params.get('limit') ?? '50'));
    return withSession(c, false, async (db, actorId) => {
      const shop = await getShop(db, eventId, shopId);
      const business = view === 'BUSINESS';
      if (!(business ? await canUseShop(db, actorId, eventId, shopId, shop, productReadPermissions)
        : await canBrowseCatalog(db, actorId, eventId, shop))) throw notFound();
      const checkedAt = await dbTime(db);
      const now = Date.parse(checkedAt);
      const binding = JSON.stringify([actorId, eventId, shopId, view, name]);
      let after;
      if (params.has('cursor')) {
        const parsed = cursorSchema.safeParse(codec.read('products-cursor-v1', params.get('cursor')!, binding));
        if (!parsed.success || parsed.data.expires <= now) throw new ApiError('CURSOR_INVALID', 422);
        after = parsed.data;
      }
      const rows = await listProducts(db, { eventId, shopId, name, business, limit: pageSize + 1, after });
      const items = rows.slice(0, pageSize).map(row => ({ ...row, checked_at: checkedAt }));
      const last = items.at(-1);
      return {
        items,
        next_cursor: last && rows.length > pageSize
          ? codec.sign('products-cursor-v1', {
              expires: now + CONTEXT_LIFETIME, displayOrder: last.display_order, productId: last.product_id,
            }, binding)
          : null,
        checked_at: checkedAt,
      };
    });
  });

  router.get(itemPath, (c) => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const productId = parse(uuid, c.req.param('product_id'));
    return withSession(c, false, async (db, actorId) => {
      const { shop_id: shopId } = await getProduct(db, eventId, productId);
      const shop = await getShop(db, eventId, shopId);
      const product = await getProduct(db, eventId, productId);
      const publicProduct = product.status === 'ON_SALE' && await canBrowseCatalog(db, actorId, eventId, shop);
      if (!publicProduct && !await canUseShop(db, actorId, eventId, shopId, shop, productReadPermissions))
        throw notFound();
      return { ...product, checked_at: await dbTime(db) };
    });
  });

  router.get(itemPath + '/inventory', (c) => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const productId = parse(uuid, c.req.param('product_id'));
    return withSession(c, false, async (db, actorId) => {
      const { shop_id: shopId } = await getProduct(db, eventId, productId);
      const shop = await getShop(db, eventId, shopId, 'update');
      if (!await canUseShop(db, actorId, eventId, shopId, shop, stockReadPermissions)) throw notFound();
      const scope = { eventId, shopId, productId };
      await getStock(db, scope);
      await endProductRequests(db, scope, 'EXPIRED');
      return { ...await getStock(db, scope), checked_at: await dbTime(db) };
    });
  });

  router.get(movePath + '/:inventory_move_id', (c) => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const moveId = parse(uuid, c.req.param('inventory_move_id'));
    return withSession(c, false, async (db, actorId) => {
      const move = await getMove(db, eventId, moveId);
      const shop = await getShop(db, eventId, move.shop_id);
      if (!await canUseShop(db, actorId, eventId, move.shop_id, shop, ['MANAGE_INVENTORY'])) throw notFound();
      return moveDto(db, move, await dbTime(db));
    });
  });

  function command(
    c: Context,
    operation: Operation,
    body: Record<string, string | number | boolean>,
    pathIds: string[],
    target: { shopId?: string; productId?: string; reason?: string },
    apply: (db: PoolClient, id: string, shop: Awaited<ReturnType<typeof getShop>>, actorId: string) => Promise<string>,
  ) {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const key = keyHeader(c);
    const inventory = operation === 'createInventoryMove';
    const kind = inventory ? 'inventory_move' : 'product';
    const permission = inventory ? 'MANAGE_INVENTORY' : 'MANAGE_PRODUCTS';
    const hash = eventCommandHash(eventId, operation, c.req.method, pathIds, body);
    return withSession(c, true, async (db, actorId, revision, requestId) => {
      const shopId = target.shopId ?? (await getProduct(db, eventId, target.productId!)).shop_id;
      const shop = await getShop(db, eventId, shopId, 'update');
      const saved = await findEventCommand(db, { actorId, eventId, operation, key });
      const permissions = saved ? resultPermissions(operation) : [permission] as const;
      if (!await canUseShop(db, actorId, eventId, shopId, shop, permissions)) throw notFound();
      const targetId = target.productId ?? shopId;
      const queryPath = target.productId
        ? `/v1/events/${eventId}/products/${targetId}${inventory ? '/inventory' : ''}`
        : `/v1/events/${eventId}/shops/${shopId}`;
      let resourceId;
      if (saved) {
        if (!saved.request_hash.equals(hash)) {
          // A different body may name another shop. Check access to the saved target too.
          await readCommandTarget(db, actorId, eventId, operation, saved);
          throw new ApiError('IDEMPOTENCY_CONFLICT', 409);
        }
        if (saved.status === 'PENDING') throw new ApiError('REQUEST_IN_PROGRESS', 202, true);
        if (saved.status === 'REJECTED') throw new EventCommandError(saved.rejection_code ?? 'INVALID_STATE', {
          resource_id: targetId, query_path: queryPath,
        });
        resourceId = saved.result_resource_id!;
      } else {
        const applied = await applyEventCommand(db, {
          actorId, eventId, operation, key, shopId, hash, revision, requestId, resourceType: kind,
          reason: target.reason,
          rejection: { resourceType: target.productId ? 'product' : 'shop', resourceId: targetId, queryPath },
        }, async id => {
          if (shop.lifecycle === 'COMPLETED') throw new ApiError('INVALID_STATE', 409);
          return apply(db, id, shop, actorId);
        });
        if (applied instanceof EventCommandError) return applied;
        resourceId = applied;
      }
      const checkedAt = await dbTime(db);
      if (inventory) return moveDto(db, await getMove(db, eventId, resourceId), checkedAt);
      return { ...await getProduct(db, eventId, resourceId), checked_at: checkedAt };
    }, operation === 'createProduct' || inventory ? 201 : 200);
  }

  router.post(productPath, async (c) => {
    const eventId = parse(uuid, c.req.param('event_id'));
    const body = parse(createSchema, await readJson(c.req.raw));
    return command(c, 'createProduct', body, [], { shopId: body.shop_id }, async (db, _id, shop) => {
      if (shop.status === 'ARCHIVED') throw new ApiError('INVALID_STATE', 409);
      if (!shop.products_enabled || (body.inventory_managed && !shop.inventory_enabled))
        throw new ApiError('FEATURE_DEPENDENCY', 422);
      const productId = randomUUID();
      await insertProduct(db, { eventId, shopId: body.shop_id, productId }, body);
      return productId;
    });
  });

  router.patch(itemPath, async (c) => {
    const eventId = parse(uuid, c.req.param('event_id'));
    const productId = parse(uuid, c.req.param('product_id'));
    const body = parse(updateSchema, await readJson(c.req.raw));
    return command(c, 'updateProduct', body, [productId], { productId, reason: body.reason }, async (db, _id, shop) => {
      const product = await getProduct(db, eventId, productId);
      if (body.status === 'ON_SALE' && shop.status === 'ARCHIVED') throw new ApiError('INVALID_STATE', 409);
      if ((body.status === 'ON_SALE' && !shop.products_enabled)
          || (body.inventory_managed && !product.inventory_managed && (!shop.products_enabled || !shop.inventory_enabled)))
        throw new ApiError('FEATURE_DEPENDENCY', 422);
      await changeProduct(db, { eventId, shopId: product.shop_id, productId }, body.expected_version, body);
      return productId;
    });
  });

  router.delete(itemPath, async (c) => {
    const eventId = parse(uuid, c.req.param('event_id'));
    const productId = parse(uuid, c.req.param('product_id'));
    const body = parse(reasonedVersion, await readJson(c.req.raw));
    return command(c, 'archiveProduct', body, [productId], { productId, reason: body.reason }, async (db) => {
      const { shop_id: shopId } = await getProduct(db, eventId, productId);
      await changeProduct(db, { eventId, shopId, productId }, body.expected_version, undefined);
      return productId;
    });
  });

  router.post(movePath, async (c) => {
    const eventId = parse(uuid, c.req.param('event_id'));
    const body = parse(moveSchema, await readJson(c.req.raw));
    const productId = body.product_id;
    return command(c, 'createInventoryMove', body, [], { productId, reason: body.reason }, async (db, id, shop, actorId) => {
      const product = await getProduct(db, eventId, productId);
      if (!product.inventory_managed || product.status === 'ARCHIVED' || shop.status === 'ARCHIVED')
        throw new ApiError('INVALID_STATE', 409);
      if (!shop.products_enabled || !shop.inventory_enabled) throw new ApiError('FEATURE_DEPENDENCY', 422);
      const moveId = randomUUID();
      await recordInventoryMove(db, { eventId, shopId: product.shop_id, productId }, body,
        actorId, id, moveId);
      return moveId;
    });
  });

  router.get(transactionResultPath, (c, next) => {
    const requested = operationSchema.safeParse(c.req.query('operation'));
    if (!requested.success) return next();
    const eventId = parse(uuid, c.req.param('event_id'));
    queryParams(c, ['operation']);
    const operation = requested.data;
    const key = keyHeader(c);
    return withSession(c, false, async (db, actorId) => {
      const saved = await findEventCommand(db, { actorId, eventId, operation, key });
      const checked_at = await dbTime(db);
      if (!saved?.result_resource_id) return { status: 'UNKNOWN', checked_at };
      const product = await readCommandTarget(db, actorId, eventId, operation, saved);
      if (saved.status === 'REJECTED') return {
        status: 'REJECTED', checked_at,
        rejection: { code: saved.rejection_code, message: '要求は拒否されました。現在の状態を確認してください。' },
      };
      if (saved.status === 'PENDING') return { status: 'PENDING', checked_at };

      const resource_id = saved.result_resource_id;
      const inventory = operation === 'createInventoryMove';
      return {
        status: 'SUCCEEDED',
        checked_at,
        resource: {
          resource_type: inventory ? 'inventory_move' : 'product',
          resource_id,
          query_path: `/v1/events/${eventId}/${inventory ? 'inventory-moves' : 'products'}/${resource_id}`,
          ...(product && { status: product.status, version: product.version }),
        },
      };
    });
  });
}
