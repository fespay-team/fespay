import type { PoolClient } from 'pg';
import { ApiError } from './http-input.js';

type ShopPermission = 'CREATE_PAYMENT_REQUEST' | 'MANAGE_PRODUCTS' | 'MANAGE_INVENTORY';
export const productReadPermissions = ['CREATE_PAYMENT_REQUEST', 'MANAGE_PRODUCTS'] as const;
export const stockReadPermissions = ['MANAGE_PRODUCTS', 'MANAGE_INVENTORY'] as const;
export const notFound = () => new ApiError('RESOURCE_NOT_FOUND', 404);

type Shop = {
  owner_account_id: string;
  lifecycle: string;
  status: string;
  visible: boolean;
  products_enabled: boolean;
  inventory_enabled: boolean;
  orders_enabled: boolean;
  mobile_orders_enabled: boolean;
  fixed_qr_enabled: boolean;
  public_identifier: string | null;
};

// Catalog and cart writes take event and shop locks before product, stock,
// payment request and cart locks. Cart edits share the catalog's shop lock.
export async function getShop(db: PoolClient, eventId: string, shopId: string, lock?: 'share' | 'update') {
  if (lock) {
    await db.query('SELECT id FROM public.events WHERE id=$1 FOR SHARE', [eventId]);
    await db.query(
      `SELECT id FROM public.shops WHERE event_id=$1 AND id=$2 FOR ${lock === 'update' ? 'UPDATE' : 'SHARE'}`,
      [eventId, shopId],
    );
  }
  const { rows: [shop] } = await db.query<Shop>(
    `SELECT e.owner_account_id, e.lifecycle, s.status, s.visible,
            CASE es.settings #>> '{features,products}'
              WHEN 'REQUIRED' THEN true WHEN 'PROHIBITED' THEN false
              ELSE coalesce(s.features->'products' = 'true'::jsonb,false)
            END AS products_enabled,
            CASE es.settings #>> '{features,inventory}'
              WHEN 'REQUIRED' THEN true WHEN 'PROHIBITED' THEN false
              ELSE coalesce(s.features->'inventory' = 'true'::jsonb,false)
            END AS inventory_enabled,
            CASE es.settings #>> '{features,orders}'
              WHEN 'REQUIRED' THEN true WHEN 'PROHIBITED' THEN false
              ELSE coalesce(s.features->'orders' = 'true'::jsonb,false)
            END AS orders_enabled,
            coalesce(es.settings->'mobile_orders_enabled' = 'true'::jsonb,false) AND
              coalesce(es.settings #>> '{features,mobile_orders}', 'OPTIONAL') IN ('OPTIONAL','REQUIRED') AND
              coalesce(s.features->'mobile_orders' = 'true'::jsonb,false) AS mobile_orders_enabled,
            CASE es.settings #>> '{features,fixed_qr}'
              WHEN 'REQUIRED' THEN true WHEN 'PROHIBITED' THEN false
              ELSE coalesce(s.features->'fixed_qr' = 'true'::jsonb,false)
            END AS fixed_qr_enabled,
            s.public_identifier
       FROM public.shops s JOIN public.events e ON e.id=s.event_id
       LEFT JOIN public.event_settings es ON es.event_id=e.id
      WHERE s.event_id=$1 AND s.id=$2`,
    [eventId, shopId],
  );
  if (!shop) throw notFound();
  return shop;
}

export async function canUseShop(
  db: PoolClient,
  actorId: string,
  eventId: string,
  shopId: string,
  shop: Shop,
  permissions: readonly ShopPermission[],
) {
  if (shop.owner_account_id === actorId) return true;
  const { rowCount } = await db.query(
    `SELECT g.id FROM public.grants g
       JOIN public.grant_permissions p
         ON p.event_id=g.event_id AND p.grant_id=g.id AND p.account_id=g.account_id
      WHERE g.event_id=$1 AND g.account_id=$2 AND g.active
        AND ((g.shop_id=$3 AND p.shop_id=$3)
             OR (g.role='EVENT_OPERATOR' AND g.shop_id IS NULL AND p.shop_id IS NULL))
        AND p.permission=ANY($4::text[])
      ORDER BY g.id, p.id
      FOR SHARE OF g,p`,
    [eventId, actorId, shopId, permissions],
  );
  return !!rowCount;
}

export async function canBrowseCatalog(db: PoolClient, actorId: string, eventId: string, shop: Shop) {
  if (!shop.visible || !shop.products_enabled || shop.lifecycle === 'DRAFT' || shop.status === 'ARCHIVED')
    return false;
  return isActiveParticipant(db, actorId, eventId);
}

export function assertParticipantWalletState(participantJoinedAt: unknown, walletId: string | null) {
  if (Boolean(participantJoinedAt) !== Boolean(walletId))
    throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
}

export async function isActiveParticipant(db: PoolClient, actorId: string, eventId: string) {
  const { rows: [member] } = await db.query<{
    status: string; participant_joined_at: Date | null; wallet_id: string | null;
  }>(
    `SELECT m.status,m.participant_joined_at,w.id AS wallet_id
       FROM public.memberships m
       LEFT JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
      WHERE m.event_id=$1 AND m.account_id=$2 FOR SHARE OF m`,
    [eventId, actorId],
  );
  if (!member) return false;
  assertParticipantWalletState(member.participant_joined_at, member.wallet_id);
  return member.status === 'ACTIVE' && member.participant_joined_at !== null && member.wallet_id !== null;
}
