import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { PoolClient } from 'pg';
import { ApiError, readJson } from './http-input.js';
import { readDatabaseInstant } from './db-clock.js';
import { isExpired, parseTimeWindow, withinTimeWindow } from './time-window.js';
import { validCsrf } from './auth-tokens.js';

type Actor = {
  privateId: string;
  userId: string;
  accountId: string;
  publicId: string;
  now: number;
  created: Date;
  expires: number;
  absolute: number;
  account: {
    account_id: string;
    display_name: string;
    email: string;
    email_verified: boolean;
    status: string;
    version: string;
  };
  mfaExpires: number | null;
  privilegedMfa: Date | null;
};

type WithActor = <T>(
  headers: Headers,
  action: (client: PoolClient, actor: Actor) => Promise<T>,
) => Promise<T | null>;

export type FindChargeSubject = (client: PoolClient) => Promise<string | undefined>;
export type ChargeSubject = { id: string; active: boolean };
export type WithChargeActor = <T>(
  headers: Headers,
  findSubject: FindChargeSubject,
  action: (client: PoolClient, actor: Actor, subject: ChargeSubject | undefined) => Promise<T>,
) => Promise<T | null>;

export class ChargeSubjectChanged extends ApiError {
  constructor() {
    super('DB_UNAVAILABLE', 503, true);
  }
}

type ChargeRow = {
  id: string;
  event_id: string;
  account_id: string;
  operator_account_id: string;
  shop_id: string | null;
  amount: string;
  status: string;
  version: string;
  transaction_id: string | null;
  cash_received_confirmed: boolean;
  cash_returned_confirmed: boolean;
  created_at: Date;
  display_name: string;
};

type SavedKey = {
  id: string;
  request_hash: Buffer;
  status: 'PENDING' | 'SUCCEEDED' | 'REJECTED';
  result_kind: string | null;
  result_resource_id: string | null;
  rejection_code: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY = /^[1-9][0-9]{0,29}$/;
const VERSION = /^[1-9][0-9]*$/;
const KEY = /^[!-~]{1,128}$/;
const badInput = () => new ApiError('VALIDATION_ERROR', 422);
const conflict = (code = 'INVALID_STATE') => new ApiError(code, 409);
const forbidden = () => new ApiError('FORBIDDEN', 403);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashRequest(method: string, eventId: string, operation: string, ids: string[], body: object) {
  return createHash('sha256')
    .update(canonical({ method, event_id_or_global_scope: eventId, operationId: operation, path_resource_ids: ids, validated_body: body }))
    .digest();
}

function dto(row: ChargeRow, eventId: string, checkedAt: Date) {
  return {
    charge_id: row.id,
    event_id: eventId,
    target: {
      account_id: row.account_id,
      display_name: row.display_name,
      // The contract defines this as a non-secret cross-check value. The public
      // account UUID is already present in the same DTO and is stable.
      verification_code: row.account_id,
    },
    assigned_operator_account_id: row.operator_account_id,
    amount: row.amount,
    currency: 'JPY',
    status: row.status,
    ...(row.status === 'SUCCEEDED' ? { transaction_id: row.transaction_id, cash_received_confirmed: true } : {}),
    ...(row.status === 'INVESTIGATING' ? { case_id: (row as ChargeRow & { case_id?: string }).case_id } : {}),
    ...(row.status === 'CANCELLED' && row.cash_received_confirmed
      ? { cash_received_confirmed: true, cash_returned_confirmed: row.cash_returned_confirmed }
      : {}),
    version: row.version,
    created_at: row.created_at.toISOString(),
    checked_at: checkedAt.toISOString(),
  };
}

export function createChargeApi(options: {
  withActor: WithActor;
  withChargeActor?: WithChargeActor;
  config: { origin: string };
  codec: Parameters<typeof validCsrf>[0];
  sessionCookie: (headers: Headers, actor: Actor) => string;
  requestId: (request: Request) => string;
}) {
  const router = new Hono();
  const send = (data: unknown, status = 200, cookie?: string) => {
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-FesPay-Contract-Revision': '1',
      'X-FesPay-Min-Write-Revision': '1',
    });
    if (cookie) headers.append('Set-Cookie', cookie);
    return new Response(JSON.stringify(data), { status, headers });
  };
  router.onError((error, c) => {
    const failure = error instanceof ApiError ? error : new ApiError('INTERNAL_ERROR', 500, true);
    return send({
      code: failure.code,
      message: '要求を完了できません。認証状態または入力を確認してください。',
      request_id: options.requestId(c.req.raw),
      retryable: failure.retryable,
      ...(failure.code === 'CLIENT_UPDATE_REQUIRED' ? {
        update_hint: { minimum_write_revision: 1, current_revision: 1, policy_path: '/v1/client-policy' },
      } : {}),
    }, failure.status);
  });
  router.use('/v1/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
  });

  function pathId(text: string) {
    if (!UUID.test(text)) throw badInput();
    return text.toLowerCase();
  }

  function revision(request: Request, policy: 'CURRENT' | 'RECOVERY' | 'READ') {
    const value = request.headers.get('X-FesPay-Client-Revision');
    if (value !== null && (!/^(0|[1-9][0-9]*)$/.test(value) || Number(value) > 2147483647))
      throw badInput();
    if (policy === 'CURRENT' && Number(value ?? 0) < 1) throw conflict('CLIENT_UPDATE_REQUIRED');
  }

  function requireActiveActor(actor: Actor) {
    if (actor.account.status !== 'ACTIVE') throw forbidden();
  }

  async function lockEvent(client: PoolClient, eventId: string) {
    const event = (await client.query('SELECT id FROM public.events WHERE id=$1 FOR UPDATE', [eventId])).rows[0];
    if (!event) throw new ApiError('RESOURCE_NOT_FOUND', 404);
  }

  function key(request: Request) {
    const value = request.headers.get('Idempotency-Key');
    if (!value || !KEY.test(value)) throw badInput();
    return value;
  }

  function noQuery(request: Request) {
    if (new URL(request.url).search) throw badInput();
  }

  function csrf(request: Request, actor: Actor) {
    if (request.headers.get('Origin') !== options.config.origin || !validCsrf(
      options.codec,
      request.headers.get('X-CSRF-Token'),
      'session:' + actor.privateId,
      actor.now,
    )) throw new ApiError('CSRF_INVALID', 403);
  }

  async function lockCashPermission(client: PoolClient, eventId: string, actor: Actor, shopId?: string | null, requireMfa = true, acceptedPermissions: string[] = ['CHARGE']) {
    const event = (await client.query(
      'SELECT id,owner_account_id,lifecycle,first_charge_at FROM public.events WHERE id=$1 FOR UPDATE',
      [eventId],
    )).rows[0];
    if (!event) throw new ApiError('RESOURCE_NOT_FOUND', 404);
    // Omitted shop collects all grants; a null shop specifically requires event-wide authority.
    const permissions = (await client.query(
      `SELECT g.id,g.shop_id,gp.permission
         FROM public.grants g
         JOIN public.grant_permissions gp ON gp.event_id=g.event_id AND gp.grant_id=g.id AND gp.account_id=g.account_id
        WHERE g.event_id=$1 AND g.account_id=$2 AND g.active AND gp.permission=ANY($4::text[])
          AND ($5::boolean OR g.shop_id IS NULL OR g.shop_id=$3::uuid)
        ORDER BY g.shop_id NULLS FIRST,g.id FOR UPDATE OF g`,
      [eventId, actor.accountId, shopId ?? null, acceptedPermissions, shopId === undefined],
    )).rows as { id: string; shop_id: string | null; permission: string }[];
    const isOwner = event.owner_account_id === actor.accountId;
    if (!isOwner && !permissions.length) throw forbidden();
    const checkedAt = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
    if (requireMfa && (actor.mfaExpires === null || checkedAt.getTime() >= actor.mfaExpires)) throw new ApiError('MFA_REQUIRED', 403);
    return { event, permissions, isOwner };
  }

  async function intakeEnabled(client: PoolClient, eventId: string, lifecycle: string, shopIds: string[]) {
    if (lifecycle === 'COMPLETED' || lifecycle === 'DRAFT' || lifecycle === 'SETTLING') return false;
    const service = (await client.query('SELECT status FROM public.service_control WHERE singleton=true FOR UPDATE')).rows[0];
    if (!service) throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
    if (service.status !== 'ENABLED') return false;
    const suspensions = await client.query(
      'SELECT id FROM public.suspensions WHERE event_id=$1 AND active AND (shop_id IS NULL OR shop_id=ANY($2::uuid[])) ORDER BY shop_id NULLS FIRST FOR UPDATE',
      [eventId, shopIds],
    );
    return suspensions.rowCount === 0;
  }

  function withChargeSubject<T>(
    headers: Headers,
    findSubject: FindChargeSubject,
    action: (client: PoolClient, actor: Actor, checkSubject: (id: string) => Promise<boolean>) => Promise<T>,
  ) {
    if (options.withChargeActor) return options.withChargeActor(headers, findSubject, (client, actor, subject) =>
      action(client, actor, async (id) => {
        if (subject?.id !== id) throw new ChargeSubjectChanged();
        return subject.active;
      }),
    );
    return options.withActor(headers, (client, actor) => action(client, actor, async (id) => {
      const account = (await client.query<{ status: string }>(
        'SELECT status FROM public.accounts WHERE id=$1 FOR SHARE', [id],
      )).rows[0];
      return account?.status === 'ACTIVE';
    }));
  }

  async function lockChargePolicy(client: PoolClient, eventId: string) {
    const settings = (await client.query<{ charge_window: unknown; version: string | null }>(
      `SELECT settings->'charge_window' AS charge_window, financial_policy_version::text AS version
         FROM public.event_settings WHERE event_id=$1 FOR UPDATE`,
      [eventId],
    )).rows[0];
    if (!settings?.version) return null;
    try {
      return { window: parseTimeWindow(settings.charge_window), version: settings.version };
    } catch (error) {
      // Only invalid stored window data follows the missing-policy path.
      if (error instanceof ApiError && error.code === 'DEPENDENCY_UNAVAILABLE') return null;
      throw error;
    }
  }

  async function checkChargeWindow(client: PoolClient, window: ReturnType<typeof parseTimeWindow> | null) {
    const { now, instant } = await readDatabaseInstant(client);
    return { now, instant, open: window !== null && withinTimeWindow(instant, window) };
  }

  async function recordBusinessActivity(client: PoolClient, actor: Actor, now: Date) {
    const updated = await client.query(
      `UPDATE public.auth_contexts SET last_business_activity_at=$3,updated_at=$3,version=version+1
        WHERE id=$1 AND account_id=$2 AND revoked_at IS NULL`,
      [actor.publicId, actor.accountId, now],
    );
    if (!updated.rowCount) throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
  }

  async function currentReadPermission(client: PoolClient, eventId: string, actor: Actor, row: ChargeRow) {
    if (row.account_id === actor.accountId) {
      const member = (await client.query('SELECT 1 FROM public.memberships WHERE event_id=$1 AND account_id=$2', [eventId, actor.accountId])).rowCount;
      if (member) return;
      throw new ApiError('RESOURCE_NOT_FOUND', 404);
    }
    await lockCashPermission(client, eventId, actor, row.shop_id, false, ['CHARGE', 'CORRECT_CASH']);
  }

  async function loadCharge(client: PoolClient, eventId: string, chargeId: string, lock = false) {
    const row = (await client.query(
      `SELECT co.id,co.event_id,co.account_id,co.operator_account_id,co.shop_id,co.amount::text,co.status,
              co.version::text,co.transaction_id,co.cash_received_confirmed,co.cash_returned_confirmed,
              co.created_at,ap.display_name,
              (SELECT cc.id FROM public.cash_cases cc WHERE cc.event_id=co.event_id AND cc.cash_operation_id=co.id ORDER BY cc.created_at DESC LIMIT 1) AS case_id
         FROM public.cash_operations co
         JOIN public.account_profiles ap ON ap.account_id=co.account_id
        WHERE co.event_id=$1 AND co.id=$2 AND co.type='CHARGE'${lock ? ' FOR UPDATE OF co' : ''}`,
      [eventId, chargeId],
    )).rows[0] as ChargeRow | undefined;
    if (!row) throw new ApiError('RESOURCE_NOT_FOUND', 404);
    return row;
  }

  async function accessKey(client: PoolClient, eventId: string, actor: Actor, operation: string, idempotencyKey: string, requestHash: Buffer) {
    const id = randomUUID();
    const inserted = await client.query(
      `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
       VALUES($1,'EVENT',$2,$3,$4,$5,$6,'PENDING') ON CONFLICT DO NOTHING RETURNING id`,
      [id, eventId, actor.accountId, operation, idempotencyKey, requestHash],
    );
    const saved = (await client.query<SavedKey>(
      `SELECT id,request_hash,status,result_kind,result_resource_id,rejection_code
         FROM public.idempotency_keys
        WHERE scope='EVENT' AND event_id=$1 AND actor_account_id=$2 AND operation=$3 AND key=$4 FOR UPDATE`,
      [eventId, actor.accountId, operation, idempotencyKey],
    )).rows[0];
    if (!saved) throw new ApiError('DB_UNAVAILABLE', 503, true);
    return { ...saved, inserted: inserted.rows.length === 1 };
  }

  async function authorizeExistingKey(client: PoolClient, eventId: string, actor: Actor,
    saved: SavedKey, urlChargeId?: string) {
    requireActiveActor(actor);
    let target: ChargeRow | null = null;
    if (saved.result_resource_id !== null) {
      if (saved.result_kind !== 'CHARGE') throw new ApiError('RESOURCE_NOT_FOUND', 404);
      target = await loadCharge(client, eventId, saved.result_resource_id);
      await currentReadPermission(client, eventId, actor, target);
    } else {
      await lockCashPermission(client, eventId, actor, null, false, ['CHARGE', 'CORRECT_CASH']);
    }
    if (urlChargeId !== undefined && target?.id !== urlChargeId) {
      const urlTarget = await loadCharge(client, eventId, urlChargeId);
      await currentReadPermission(client, eventId, actor, urlTarget);
    }
    return target;
  }

  function checkReplayHash(saved: SavedKey, requestHash: Buffer, target: ChargeRow | null, urlChargeId?: string) {
    if (!saved.request_hash.equals(requestHash) || (target && urlChargeId !== undefined && target.id !== urlChargeId))
      throw conflict('IDEMPOTENCY_CONFLICT');
  }

  function pendingReplay(request: Request, eventId: string, operation: string) {
    return send({
      code: 'REQUEST_IN_PROGRESS',
      message: `処理中です。元の冪等キーと operation=${operation} で結果を確認してください。`,
      request_id: options.requestId(request),
      retryable: true,
      current_state_or_query: { query_path: `/v1/events/${eventId}/transaction-results` },
    }, 202);
  }

  function assertBody(body: Record<string, unknown>, required: string[], allowed = required) {
    if (Object.keys(body).some((key) => !allowed.includes(key)) || required.some((key) => !(key in body))) throw badInput();
  }

  router.post('/v1/events/:event_id/charges', async (c) => {
    const eventId = pathId(c.req.param('event_id'));
    noQuery(c.req.raw);
    const body = await readJson(c.req.raw);
    assertBody(body, ['identity_token', 'amount']);
    if (typeof body.identity_token !== 'string' || body.identity_token.length < 1 || body.identity_token.length > 1024 ||
        typeof body.amount !== 'string' || !MONEY.test(body.amount)) throw badInput();
    const idempotencyKey = key(c.req.raw);
    revision(c.req.raw, 'READ');
    const hash = createHash('sha256').update(body.identity_token, 'utf8').digest();
    const findSubject: FindChargeSubject = async (client) => (await client.query<{ subject_account_id: string }>(
      "SELECT subject_account_id FROM public.tokens WHERE token_hash=$1 AND event_id=$2 AND purpose='RECEPTION' AND resource_id IS NULL",
      [hash, eventId],
    )).rows[0]?.subject_account_id;
    const result = await withChargeSubject(c.req.raw.headers, findSubject, async (client, actor, checkSubject) => {
      csrf(c.req.raw, actor);
      const amount = body.amount as string;
      const canonicalBody = { identity_token: body.identity_token, amount };
      await lockEvent(client, eventId);
      const requestHash = hashRequest('POST', eventId, 'prepareCharge', [], canonicalBody);
      const saved = await accessKey(client, eventId, actor, 'prepareCharge', idempotencyKey, requestHash);
      if (!saved.inserted) {
        const prior = await authorizeExistingKey(client, eventId, actor, saved);
        checkReplayHash(saved, requestHash, prior);
        if (saved.status === 'SUCCEEDED' && prior)
          return send(dto(prior, eventId, new Date(actor.now)), 201, options.sessionCookie(c.req.raw.headers, actor));
        if (saved.status !== 'SUCCEEDED') revision(c.req.raw, 'CURRENT');
        if (saved.status === 'REJECTED') throw conflict(saved.rejection_code ?? 'INVALID_STATE');
        if (saved.status === 'PENDING') return pendingReplay(c.req.raw, eventId, 'prepareCharge');
        throw new ApiError('RESOURCE_NOT_FOUND', 404);
      }
      revision(c.req.raw, 'CURRENT');
      requireActiveActor(actor);
      const candidate = (await client.query(
        `SELECT id,event_id,purpose,subject_account_id,resource_id,expires_at,consumed_at,revoked_at
           FROM public.tokens WHERE token_hash=$1`, [hash],
      )).rows[0];
      // Keep the lookup order, but disclose token state only after checking the current grant and MFA.
      const auth = await lockCashPermission(client, eventId, actor);
      if (!candidate || candidate.purpose !== 'RECEPTION' || candidate.event_id !== eventId || candidate.resource_id !== null)
        throw conflict('TOKEN_EXPIRED');
      if (candidate.consumed_at || candidate.revoked_at) throw conflict('TOKEN_CONSUMED');
      const assignedShops = [...new Set(auth.permissions.map((p) => p.shop_id).filter((id): id is string => id !== null))];
      if (!await intakeEnabled(client, eventId, auth.event.lifecycle, assignedShops)) throw conflict();
      const policy = await lockChargePolicy(client, eventId);
      if (!policy) throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
      if (!(await checkChargeWindow(client, policy.window)).open) throw conflict();
      const eventScope = auth.permissions.some((p) => p.shop_id === null);
      if (!auth.isOwner && !eventScope && assignedShops.length > 1)
        throw conflict('INVALID_STATE');
      const shopId = auth.isOwner || eventScope ? null : (assignedShops[0] ?? null);
      if (shopId) {
        const shop = (await client.query('SELECT status FROM public.shops WHERE event_id=$1 AND id=$2 FOR UPDATE', [eventId, shopId])).rows[0];
        if (!shop || shop.status !== 'OPEN') throw conflict();
      }
      if (!await checkSubject(candidate.subject_account_id)) throw conflict();
      const member = (await client.query(
        `SELECT m.account_id,w.id AS wallet_id,w.version::text AS wallet_version
           FROM public.memberships m JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
          WHERE m.event_id=$1 AND m.account_id=$2 AND m.status='ACTIVE' FOR UPDATE OF m,w`,
        [eventId, candidate.subject_account_id],
      )).rows[0];
      if (!member) {
        const suspended = await client.query(
          `SELECT 1 FROM public.memberships
            WHERE event_id=$1 AND account_id=$2 AND status='SUSPENDED' FOR UPDATE`,
          [eventId, candidate.subject_account_id],
        );
        if (suspended.rowCount) throw conflict();
        throw new ApiError('RESOURCE_NOT_FOUND', 404);
      }
      const chargeId = randomUUID();
      await client.query(
        `INSERT INTO public.cash_operations(id,event_id,shop_id,account_id,operator_account_id,type,status,amount)
         VALUES($1,$2,$3,$4,$5,'CHARGE','PREPARED',$6)`,
        [chargeId, eventId, shopId, candidate.subject_account_id, actor.accountId, amount],
      );
      const lockedToken = (await client.query(
        `SELECT id,purpose,event_id,subject_account_id,resource_id,consumed_at,revoked_at,
                to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc
           FROM public.tokens WHERE id=$1 FOR UPDATE`,
        [candidate.id],
      )).rows[0];
      const { now, instant, open } = await checkChargeWindow(client, policy.window);
      if (!lockedToken || lockedToken.purpose !== 'RECEPTION' || lockedToken.event_id !== eventId ||
          lockedToken.subject_account_id !== candidate.subject_account_id || lockedToken.resource_id !== null ||
          lockedToken.consumed_at || lockedToken.revoked_at || isExpired(lockedToken.expires_at_utc, instant))
        throw conflict(lockedToken?.consumed_at || lockedToken?.revoked_at ? 'TOKEN_CONSUMED' : 'TOKEN_EXPIRED');
      if (!open) throw conflict();
      if (actor.mfaExpires === null || now.getTime() >= actor.mfaExpires) throw new ApiError('MFA_REQUIRED', 403);
      const consumed = await client.query(
        'UPDATE public.tokens SET consumed_at=$2,version=version+1,updated_at=$2 WHERE id=$1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>$2',
        [candidate.id, instant],
      );
      if (!consumed.rowCount) throw conflict('TOKEN_CONSUMED');
      await client.query(
        `UPDATE public.idempotency_keys SET status='SUCCEEDED',result_kind='CHARGE',result_resource_id=$2,version=version+1,updated_at=$3 WHERE id=$1`,
        [saved.id, chargeId, now],
      );
      await client.query(
        `INSERT INTO public.audit(id,event_id,shop_id,actor_account_id,action,target_type,target_id,safe_changes,request_id)
         VALUES($1,$2,$3,$4,'CHARGE_PREPARED','CASH_OPERATION',$5,$6,$7)`,
        [randomUUID(), eventId, shopId, actor.accountId, chargeId, JSON.stringify({ amount, status: 'PREPARED' }), options.requestId(c.req.raw)],
      );
      await client.query(
        `INSERT INTO public.outbox(id,event_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
         VALUES($1,$2,'CASH_OPERATION',$3,'1','CHARGE_PREPARED',$4)`,
        [randomUUID(), eventId, chargeId, JSON.stringify({ charge_id: chargeId })],
      );
      await recordBusinessActivity(client, actor, now);
      const row = await loadCharge(client, eventId, chargeId);
      return send(dto(row, eventId, now), 201, options.sessionCookie(c.req.raw.headers, actor));
    });
    if (!result) throw new ApiError('AUTH_REQUIRED', 401);
    return result;
  });

  router.get('/v1/events/:event_id/charges', async (c) => {
    const eventId = pathId(c.req.param('event_id'));
    const params = new URL(c.req.url).searchParams;
    for (const name of params.keys()) if (!['scope', 'status', 'limit', 'cursor'].includes(name) || params.getAll(name).length !== 1) throw badInput();
    const scope = params.get('scope') ?? 'MINE';
    const status = params.get('status');
    const limitText = params.get('limit') ?? '50';
    if (!['MINE', 'ASSIGNED', 'EVENT'].includes(scope) || (status !== null && !['PREPARED', 'SUCCEEDED', 'CANCELLED', 'INVESTIGATING'].includes(status)) || !/^[1-9][0-9]*$/.test(limitText) || Number(limitText) > 100) throw badInput();
    revision(c.req.raw, 'READ');
    const result = await options.withActor(c.req.raw.headers, async (client, actor) => {
      const event = (await client.query('SELECT id,owner_account_id FROM public.events WHERE id=$1', [eventId])).rows[0];
      if (!event) throw new ApiError('RESOURCE_NOT_FOUND', 404);
      let filter: string;
      const values: unknown[] = [eventId];
      if (scope === 'MINE') { filter = 'co.account_id=$2'; values.push(actor.accountId); }
      else if (scope === 'ASSIGNED') { filter = 'co.operator_account_id=$2'; values.push(actor.accountId); }
      else {
        const auth = await lockCashPermission(client, eventId, actor, undefined, false);
        if (!auth.isOwner && !auth.permissions.some((p) => p.shop_id === null)) throw forbidden();
        filter = 'TRUE';
      }
      if (scope === 'ASSIGNED') {
        const auth = await lockCashPermission(client, eventId, actor, undefined, false);
        if (!auth.isOwner && !auth.permissions.length) throw forbidden();
        const permittedShops = auth.permissions.filter((p) => p.shop_id !== null).map((p) => p.shop_id);
        if (!auth.isOwner && !auth.permissions.some((p) => p.shop_id === null)) {
          if (!permittedShops.length) throw forbidden();
          filter += ` AND co.shop_id=ANY($${values.length + 1}::uuid[])`;
          values.push(permittedShops);
        }
      }
      values.push(status);
      let before: { owner: string; event: string; scope: string; status: string | null; created_at: string; id: string; expires: number } | undefined;
      const cursor = params.get('cursor');
      if (params.has('cursor') && !cursor) throw new ApiError('CURSOR_INVALID', 422);
      if (cursor) {
        const decoded = options.codec.read('charges-cursor-v1', cursor, actor.accountId) as typeof before | undefined;
        if (!decoded || decoded.owner !== actor.accountId || decoded.event !== eventId || decoded.scope !== scope || decoded.status !== status || decoded.expires <= actor.now || !UUID.test(decoded.id) || !Number.isFinite(Date.parse(decoded.created_at))) throw new ApiError('CURSOR_INVALID', 422);
        before = decoded;
      }
      values.push(before?.created_at ?? null, before?.id ?? null, Number(limitText) + 1);
      const rows = (await client.query(
        `SELECT co.id,co.event_id,co.account_id,co.operator_account_id,co.shop_id,co.amount::text,co.status,co.version::text,
                co.transaction_id,co.cash_received_confirmed,co.cash_returned_confirmed,co.created_at,ap.display_name,
                (SELECT cc.id FROM public.cash_cases cc WHERE cc.event_id=co.event_id AND cc.cash_operation_id=co.id ORDER BY cc.created_at DESC LIMIT 1) AS case_id,
                to_char(co.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created
           FROM public.cash_operations co JOIN public.account_profiles ap ON ap.account_id=co.account_id
          WHERE co.event_id=$1 AND co.type='CHARGE' AND ${filter} AND ($${values.length - 3}::text IS NULL OR co.status=$${values.length - 3})
            AND ($${values.length - 2}::timestamptz IS NULL OR (co.created_at,co.id)<($${values.length - 2},$${values.length - 1}::uuid))
          ORDER BY co.created_at DESC,co.id DESC LIMIT $${values.length}`,
        values,
      )).rows as (ChargeRow & { case_id?: string; cursor_created: string })[];
      const page = rows.slice(0, Number(limitText));
      const last = page.at(-1);
      const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
      return send({
        items: page.map((row) => dto(row, eventId, now)),
        next_cursor: rows.length > Number(limitText) && last ? options.codec.sign('charges-cursor-v1', {
          owner: actor.accountId, event: eventId, scope, status, created_at: last.cursor_created, id: last.id, expires: now.getTime() + 30 * 60_000,
        }, actor.accountId) : null,
        checked_at: now.toISOString(),
      }, 200, options.sessionCookie(c.req.raw.headers, actor));
    });
    if (!result) throw new ApiError('AUTH_REQUIRED', 401);
    return result;
  });

  router.get('/v1/events/:event_id/charges/:charge_id', async (c) => {
    const eventId = pathId(c.req.param('event_id'));
    const chargeId = pathId(c.req.param('charge_id'));
    noQuery(c.req.raw);
    revision(c.req.raw, 'READ');
    const result = await options.withActor(c.req.raw.headers, async (client, actor) => {
      const row = await loadCharge(client, eventId, chargeId);
      await currentReadPermission(client, eventId, actor, row);
      const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
      return send(dto(row, eventId, now), 200, options.sessionCookie(c.req.raw.headers, actor));
    });
    if (!result) throw new ApiError('AUTH_REQUIRED', 401);
    return result;
  });

  router.get('/v1/events/:event_id/transaction-results', async (c) => {
    const eventId = pathId(c.req.param('event_id'));
    const params = new URL(c.req.url).searchParams;
    if ([...params.keys()].some((name) => name !== 'operation') || params.getAll('operation').length !== 1) throw badInput();
    const operation = params.get('operation')!;
    if (!['prepareCharge', 'completeCharge', 'cancelUnreceivedCharge'].includes(operation)) throw badInput();
    revision(c.req.raw, 'READ');
    const idempotencyKey = key(c.req.raw);
    const result = await options.withActor(c.req.raw.headers, async (client, actor) => {
      requireActiveActor(actor);
      const event = (await client.query('SELECT id FROM public.events WHERE id=$1', [eventId])).rows[0];
      if (!event) throw new ApiError('RESOURCE_NOT_FOUND', 404);
      const saved = (await client.query(
        `SELECT status,result_resource_id,rejection_code
           FROM public.idempotency_keys
          WHERE scope='EVENT' AND event_id=$1 AND actor_account_id=$2 AND operation=$3 AND key=$4`,
        [eventId, actor.accountId, operation, idempotencyKey],
      )).rows[0];
      const checkedAt = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
      if (!saved) return send({ status: 'UNKNOWN', checked_at: checkedAt.toISOString() });
      const charge = saved.result_resource_id ? await loadCharge(client, eventId, saved.result_resource_id) : null;
      if (charge) {
        await currentReadPermission(client, eventId, actor, charge);
      } else {
        // Older rejections and unbound pending keys cannot be attributed to a shop.
        await lockCashPermission(client, eventId, actor, null, false, ['CHARGE', 'CORRECT_CASH']);
      }
      if (saved.status === 'PENDING') return send({ status: 'PENDING', checked_at: checkedAt.toISOString() });
      if (saved.status === 'REJECTED') return send({
        status: 'REJECTED',
        rejection: { code: saved.rejection_code ?? 'INVALID_STATE', message: '要求は確定的に拒否されました。' },
        checked_at: checkedAt.toISOString(),
      });
      if (!charge) throw new ApiError('DB_UNAVAILABLE', 503, true);
      if (operation === 'completeCharge') {
        const transaction = (await client.query(
          `SELECT id AS transaction_id,event_id,type,status,amount::text,'JPY' AS currency,
                  to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at
             FROM public.transactions WHERE event_id=$1 AND id=$2`,
          [eventId, charge.transaction_id],
        )).rows[0];
        if (!transaction) throw new ApiError('DB_UNAVAILABLE', 503, true);
        return send({ status: 'SUCCEEDED', transaction, checked_at: checkedAt.toISOString() });
      }
      return send({
        status: 'SUCCEEDED',
        resource: {
          resource_type: 'charge',
          resource_id: charge.id,
          query_path: `/v1/events/${eventId}/charges/${charge.id}`,
          version: charge.version,
          status: charge.status,
        },
        checked_at: checkedAt.toISOString(),
      });
    });
    if (!result) throw new ApiError('AUTH_REQUIRED', 401);
    return result;
  });

  function investigationConflict(request: Request, eventId: string, chargeId: string, status: string) {
    return send({
      code: 'INVALID_STATE',
      message: status === 'SUCCEEDED'
        ? 'この要求は拒否されました。対象のチャージは別の承認で成立済みです。'
        : '現在チャージを受け付けていません。現金調査を確認してください。',
      request_id: options.requestId(request),
      retryable: false,
      current_state_or_query: {
        resource_id: chargeId,
        status,
        query_path: `/v1/events/${eventId}/charges/${chargeId}`,
      },
    }, 409);
  }

  router.post('/v1/events/:event_id/charges/:charge_id/complete', async (c) => {
    const eventId = pathId(c.req.param('event_id'));
    const chargeId = pathId(c.req.param('charge_id'));
    noQuery(c.req.raw);
    const body = await readJson(c.req.raw);
    assertBody(body, ['expected_version', 'amount', 'cash_received_confirmed'], ['expected_version', 'amount', 'cash_received_confirmed', 'resolution_case_id']);
    if (typeof body.expected_version !== 'string' || !VERSION.test(body.expected_version) || typeof body.amount !== 'string' || !MONEY.test(body.amount) || body.cash_received_confirmed !== true || (body.resolution_case_id !== undefined && (typeof body.resolution_case_id !== 'string' || !UUID.test(body.resolution_case_id)))) throw badInput();
    revision(c.req.raw, 'RECOVERY');
    const idempotencyKey = key(c.req.raw);
    const findSubject: FindChargeSubject = async (client) => (await client.query<{ account_id: string }>(
      "SELECT account_id FROM public.cash_operations WHERE event_id=$1 AND id=$2 AND type='CHARGE'",
      [eventId, chargeId],
    )).rows[0]?.account_id;
    const result = await withChargeSubject(c.req.raw.headers, findSubject, async (client, actor, checkSubject) => {
      csrf(c.req.raw, actor);
      await lockEvent(client, eventId);
      const requestHash = hashRequest('POST', eventId, 'completeCharge', [chargeId], body);
      const saved = await accessKey(client, eventId, actor, 'completeCharge', idempotencyKey, requestHash);
      if (!saved.inserted) {
        const prior = await authorizeExistingKey(client, eventId, actor, saved, chargeId);
        checkReplayHash(saved, requestHash, prior, chargeId);
        if (saved.status === 'SUCCEEDED' && prior)
          return send(dto(prior, eventId, new Date(actor.now)), 200, options.sessionCookie(c.req.raw.headers, actor));
        if (saved.status === 'REJECTED') {
          if (saved.rejection_code === 'INVALID_STATE' && prior)
            return investigationConflict(c.req.raw, eventId, prior.id, prior.status);
          throw conflict(saved.rejection_code ?? 'INVALID_STATE');
        }
        if (saved.status === 'PENDING') return pendingReplay(c.req.raw, eventId, 'completeCharge');
        throw new ApiError('RESOURCE_NOT_FOUND', 404);
      }
      let initial = await loadCharge(client, eventId, chargeId);
      await currentReadPermission(client, eventId, actor, initial);
      requireActiveActor(actor);
      const auth = await lockCashPermission(client, eventId, actor, initial.shop_id);
      if (initial.operator_account_id !== actor.accountId) throw forbidden();
      const enabled = await intakeEnabled(client, eventId, auth.event.lifecycle, initial.shop_id ? [initial.shop_id] : []);
      const subjectId = initial.account_id;
      const activeSubject = await checkSubject(subjectId);
      const member = (await client.query(
        `SELECT w.id,w.available_amount::text,w.version::text
           FROM public.memberships m JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
          WHERE m.event_id=$1 AND m.account_id=$2 AND m.status='ACTIVE' FOR UPDATE OF m,w`,
        [eventId, initial.account_id],
      )).rows[0];
      initial = await loadCharge(client, eventId, chargeId, true);
      if (initial.account_id !== subjectId) throw new ChargeSubjectChanged();
      if (!['PREPARED', 'INVESTIGATING'].includes(initial.status) || initial.version !== body.expected_version) throw conflict('VERSION_CONFLICT');
      if (initial.amount !== body.amount) throw conflict('INVALID_STATE');
      if (initial.status === 'PREPARED' && body.resolution_case_id !== undefined) throw conflict('INVALID_STATE');
      if (initial.status === 'INVESTIGATING') {
        if (typeof body.resolution_case_id !== 'string') throw conflict('CASH_FACT_UNRESOLVED');
        const resolution = (await client.query(
          `SELECT id FROM public.cash_cases
            WHERE id=$1 AND event_id=$2 AND cash_operation_id=$3 AND source_type='CHARGE'
              AND status='RESOLVED' AND db_outcome='NOT_COMMITTED' AND cash_fact='RECEIVED'
              AND resolved_at IS NOT NULL AND resolution_reason IS NOT NULL AND evidence_references IS NOT NULL
            FOR UPDATE`,
          [body.resolution_case_id, eventId, chargeId],
        )).rows[0];
        if (!resolution) throw conflict('CASH_FACT_UNRESOLVED');
      }
      const policy = enabled ? await lockChargePolicy(client, eventId) : null;
      const { now, open } = await checkChargeWindow(client, policy?.window ?? null);
      if (actor.mfaExpires === null || now.getTime() >= actor.mfaExpires) throw new ApiError('MFA_REQUIRED', 403);
      const eligibleSubject = activeSubject && !!member;
      if (!policy || !open || !eligibleSubject) {
        let state = initial.status;
        if (initial.status === 'PREPARED') {
          state = 'INVESTIGATING';
          const caseId = randomUUID();
          let reason = '受付停止中に現金受領済みのチャージ確定要求を受け付けました。';
          if (!eligibleSubject) reason = '対象者の参加・アカウント状態または口座を確認できないため、受領済み現金を調査します。';
          else if (enabled) reason = policy
            ? '受付期間外に現金受領済みのチャージ確定要求を受け付けました。'
            : '金銭条件版を確認できないため、現金受領済みのチャージを調査します。';
          await client.query(
            `UPDATE public.cash_operations
                SET status='INVESTIGATING',cash_received_confirmed=true,reason=$3,version=version+1,updated_at=$4
              WHERE event_id=$1 AND id=$2 AND status='PREPARED' AND version=$5`,
            [eventId, chargeId, reason, now, body.expected_version],
          );
          await client.query(
            `INSERT INTO public.cash_cases(id,event_id,source_type,cash_operation_id,status,cash_fact,db_outcome,reason)
             VALUES($1,$2,'CHARGE',$3,'INVESTIGATING','RECEIVED','NOT_COMMITTED',$4)`,
            [caseId, eventId, chargeId, reason],
          );
          await client.query(
            `INSERT INTO public.audit(id,event_id,shop_id,actor_account_id,action,target_type,target_id,safe_changes,request_id)
             VALUES($1,$2,$3,$4,'CHARGE_INVESTIGATING','CASH_OPERATION',$5,$6,$7)`,
            [randomUUID(), eventId, initial.shop_id, actor.accountId, chargeId, JSON.stringify({ status: state, case_id: caseId, cash_fact: 'RECEIVED', db_outcome: 'NOT_COMMITTED' }), options.requestId(c.req.raw)],
          );
          await client.query(
            `INSERT INTO public.outbox(id,event_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
             VALUES($1,$2,'CASH_OPERATION',$3,$4,'CHARGE_INVESTIGATING',$5)`,
            [randomUUID(), eventId, chargeId, String(BigInt(initial.version) + 1n), JSON.stringify({ charge_id: chargeId, case_id: caseId })],
          );
        }
        await client.query(
          `UPDATE public.idempotency_keys
              SET status='REJECTED',rejection_code='INVALID_STATE',result_kind='CHARGE',result_resource_id=$3,version=version+1,updated_at=$2
            WHERE id=$1 AND status='PENDING'`,
          [saved.id, now, chargeId],
        );
        return investigationConflict(c.req.raw, eventId, chargeId, state);
      }
      if (!activeSubject || !member || BigInt(member.available_amount) + BigInt(initial.amount) > 999999999999999999999999999999n) throw conflict();
      const transactionId = randomUUID();
      await client.query(
        `INSERT INTO public.transactions(id,event_id,type,amount,actor_account_id,idempotency_id,origin_kind,origin_id,occurred_at,financial_policy_version)
         VALUES($1,$2,'CHARGE',$3,$4,$5,'CHARGE',$6,$7,$8)`,
        [transactionId, eventId, initial.amount, actor.accountId, saved.id, chargeId, now, policy.version],
      );
      await client.query('UPDATE public.wallets SET available_amount=available_amount+$2,version=version+1,updated_at=$3 WHERE id=$1', [member.id, initial.amount, now]);
      await client.query(
        `INSERT INTO public.ledger_entries(id,event_id,transaction_id,account_code,wallet_id,amount) VALUES
         ($1,$2,$3,'WALLET_AVAILABLE',$4,$5),($6,$2,$3,'EVENT_CASH',NULL,$7)`,
        [randomUUID(), eventId, transactionId, member.id, initial.amount, randomUUID(), '-' + initial.amount],
      );
      const updated = (await client.query(
        `UPDATE public.cash_operations SET status='SUCCEEDED',transaction_id=$3,cash_received_confirmed=true,version=version+1,updated_at=$4
          WHERE event_id=$1 AND id=$2 AND status=$6 AND version=$5 RETURNING id`,
        [eventId, chargeId, transactionId, now, body.expected_version, initial.status],
      )).rowCount;
      if (!updated) throw conflict('VERSION_CONFLICT');
      await client.query('UPDATE public.events SET first_charge_at=coalesce(first_charge_at,$2),version=version+1,updated_at=$2 WHERE id=$1', [eventId, now]);
      await client.query("UPDATE public.idempotency_keys SET status='SUCCEEDED',result_kind='CHARGE',result_resource_id=$2,version=version+1,updated_at=$3 WHERE id=$1", [saved.id, chargeId, now]);
      await client.query(
        `INSERT INTO public.audit(id,event_id,shop_id,actor_account_id,action,target_type,target_id,safe_changes,request_id)
         VALUES($1,$2,$3,$4,'CHARGE_COMPLETED','CASH_OPERATION',$5,$6,$7)`,
        [randomUUID(), eventId, initial.shop_id, actor.accountId, chargeId, JSON.stringify({ amount: initial.amount, status: 'SUCCEEDED', transaction_id: transactionId }), options.requestId(c.req.raw)],
      );
      await client.query(
        `INSERT INTO public.outbox(id,event_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
         VALUES($1,$2,'CASH_OPERATION',$3,$4,'CHARGE_SUCCEEDED',$5)`,
        [randomUUID(), eventId, chargeId, String(BigInt(initial.version) + 1n), JSON.stringify({ charge_id: chargeId, transaction_id: transactionId })],
      );
      await recordBusinessActivity(client, actor, now);
      const row = await loadCharge(client, eventId, chargeId);
      return send(dto(row, eventId, now), 200, options.sessionCookie(c.req.raw.headers, actor));
    });
    if (!result) throw new ApiError('AUTH_REQUIRED', 401);
    return result;
  });

  router.post('/v1/events/:event_id/charges/:charge_id/cancel', async (c) => {
    const eventId = pathId(c.req.param('event_id'));
    const chargeId = pathId(c.req.param('charge_id'));
    noQuery(c.req.raw);
    const body = await readJson(c.req.raw);
    assertBody(body, ['expected_version', 'cash_not_received_confirmed', 'reason']);
    if (typeof body.expected_version !== 'string' || !VERSION.test(body.expected_version) || body.cash_not_received_confirmed !== true || typeof body.reason !== 'string' || !body.reason.trim() || [...body.reason].length > 1000) throw badInput();
    revision(c.req.raw, 'RECOVERY');
    const idempotencyKey = key(c.req.raw);
    const result = await options.withActor(c.req.raw.headers, async (client, actor) => {
      csrf(c.req.raw, actor);
      await lockEvent(client, eventId);
      const requestHash = hashRequest('POST', eventId, 'cancelUnreceivedCharge', [chargeId], body);
      const saved = await accessKey(client, eventId, actor, 'cancelUnreceivedCharge', idempotencyKey, requestHash);
      if (!saved.inserted) {
        const prior = await authorizeExistingKey(client, eventId, actor, saved, chargeId);
        checkReplayHash(saved, requestHash, prior, chargeId);
        if (saved.status === 'SUCCEEDED' && prior)
          return send(dto(prior, eventId, new Date(actor.now)), 200, options.sessionCookie(c.req.raw.headers, actor));
        if (saved.status === 'REJECTED') throw conflict(saved.rejection_code ?? 'INVALID_STATE');
        if (saved.status === 'PENDING') return pendingReplay(c.req.raw, eventId, 'cancelUnreceivedCharge');
        throw new ApiError('RESOURCE_NOT_FOUND', 404);
      }
      let row = await loadCharge(client, eventId, chargeId);
      await currentReadPermission(client, eventId, actor, row);
      requireActiveActor(actor);
      const auth = await lockCashPermission(client, eventId, actor, row.shop_id, true, ['CHARGE', 'CORRECT_CASH']);
      const assignedWithCharge = row.operator_account_id === actor.accountId && (auth.isOwner || auth.permissions.some((p) => p.permission === 'CHARGE'));
      const correctionManager = auth.permissions.some((p) => p.permission === 'CORRECT_CASH');
      if (!assignedWithCharge && !correctionManager) throw forbidden();
      row = await loadCharge(client, eventId, chargeId, true);
      if (row.status !== 'PREPARED' || row.version !== body.expected_version) throw conflict('VERSION_CONFLICT');
      const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
      if (actor.mfaExpires === null || now.getTime() >= actor.mfaExpires) throw new ApiError('MFA_REQUIRED', 403);
      await client.query(
        `UPDATE public.cash_operations SET status='CANCELLED',cash_not_delivered_confirmed=true,reason=$3,version=version+1,updated_at=$4
          WHERE event_id=$1 AND id=$2 AND status='PREPARED' AND version=$5`,
        [eventId, chargeId, body.reason, now, body.expected_version],
      );
      await client.query("UPDATE public.idempotency_keys SET status='SUCCEEDED',result_kind='CHARGE',result_resource_id=$2,version=version+1,updated_at=$3 WHERE id=$1", [saved.id, chargeId, now]);
      await client.query(
        `INSERT INTO public.audit(id,event_id,shop_id,actor_account_id,action,target_type,target_id,reason,safe_changes,request_id)
         VALUES($1,$2,$3,$4,'CHARGE_CANCELLED','CASH_OPERATION',$5,$6,$7,$8)`,
        [randomUUID(), eventId, row.shop_id, actor.accountId, chargeId, body.reason, JSON.stringify({ status: 'CANCELLED', cash_not_received_confirmed: true }), options.requestId(c.req.raw)],
      );
      await client.query(
        `INSERT INTO public.outbox(id,event_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
         VALUES($1,$2,'CASH_OPERATION',$3,$4,'CHARGE_CANCELLED',$5)`,
        [randomUUID(), eventId, chargeId, String(BigInt(row.version) + 1n), JSON.stringify({ charge_id: chargeId })],
      );
      await recordBusinessActivity(client, actor, now);
      const updated = await loadCharge(client, eventId, chargeId);
      return send(dto(updated, eventId, now), 200, options.sessionCookie(c.req.raw.headers, actor));
    });
    if (!result) throw new ApiError('AUTH_REQUIRED', 401);
    return result;
  });

  return router;
}
