import { createHash, randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { parse } from './auth-db.js';
import { clientRevisions } from './client-policy.js';
import { ApiError } from './http-input.js';

export type EventSession = <T>(
  c: Context,
  write: boolean,
  action: (db: PoolClient, actorId: string, revision: number, requestId: string) => Promise<T>,
  status?: number,
) => Promise<Response>;

export class EventCommandError extends ApiError {
  constructor(code: string, readonly resource: { resource_id: string; query_path: string }) {
    super(code, 409);
  }
}

export class CommittedApiError {
  constructor(readonly error: ApiError) {}
}

export const transactionResultPath = '/v1/events/:event_id/transaction-results';
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const uuid = z.string().regex(uuidPattern).transform(value => value.toLowerCase());
export const version = z.string().regex(/^[1-9][0-9]*$/);
export const textLength = (min: number, max: number) => z.string().refine(value =>
  !value.includes('\0') && [...value].length >= min && [...value].length <= max);

export function queryParams(c: Context, allowed: readonly string[] = []) {
  const params = new URL(c.req.url).searchParams;
  for (const key of params.keys())
    if (!allowed.includes(key) || params.getAll(key).length !== 1) throw new ApiError('VALIDATION_ERROR', 422);
  return params;
}

export function keyHeader(c: Context) {
  return parse(z.string().regex(/^[!-~]{1,128}$/), c.req.header('Idempotency-Key'));
}

type CommandScope = { actorId: string; eventId: string; operation: string; key: string };
export type EventCommand = {
  id: string;
  status: 'PENDING' | 'SUCCEEDED' | 'REJECTED';
  request_hash: Buffer;
  result_kind: string | null;
  result_resource_id: string | null;
  rejection_code: string | null;
};

export async function findEventCommand(db: PoolClient, scope: CommandScope) {
  const { rows: [command] } = await db.query<EventCommand>(
    `SELECT id,status,request_hash,result_kind,result_resource_id,rejection_code FROM public.idempotency_keys
      WHERE scope='EVENT' AND actor_account_id=$1 AND event_id=$2 AND operation=$3 AND key=$4`,
    [scope.actorId, scope.eventId, scope.operation, scope.key],
  );
  return command;
}

export async function dbTime(db: PoolClient): Promise<string> {
  const { rows: [row] } = await db.query<{ checked: Date }>('SELECT clock_timestamp() AS checked');
  return row.checked.toISOString();
}

type CommandRequest = CommandScope & {
  shopId: string;
  hash: Buffer;
  revision: number;
  requestId: string;
  resourceType: 'product' | 'inventory_move' | 'cart';
  reason?: string;
  rejection: {
    resourceType: 'shop' | 'product' | 'cart';
    resourceId: string;
    queryPath: string;
  };
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function eventCommandHash(eventId: string, operation: string, method: string, pathIds: string[], body: object) {
  return createHash('sha256').update(canonicalJson({
    event_id_or_global_scope: eventId, method, operationId: operation,
    path_resource_ids: pathIds, validated_body: body,
  })).digest();
}

// Call after authorizing the requested scope and looking up an existing key.
// The session boundary serializes commands for the same actor.
export async function applyEventCommand(
  db: PoolClient,
  request: CommandRequest,
  apply: (commandId: string) => Promise<string>,
) {
  const { actorId, eventId, operation, key, shopId, hash, revision, requestId, resourceType, reason, rejection } = request;
  if (revision < clientRevisions.minimum_write_revision) throw new ApiError('CLIENT_UPDATE_REQUIRED', 409);
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
     VALUES($1,'EVENT',$2,$3,$4,$5,$6,'PENDING')`,
    [id, eventId, actorId, operation, key, hash],
  );
  await db.query('SAVEPOINT event_command_effect');
  let resourceId;
  try {
    resourceId = await apply(id);
  } catch (error) {
    if (!(error instanceof ApiError) ||
        !['VERSION_CONFLICT', 'INSUFFICIENT_STOCK', 'INVALID_STATE'].includes(error.code)) throw error;
    await db.query('ROLLBACK TO SAVEPOINT event_command_effect');
    await db.query(
      `UPDATE public.idempotency_keys SET status='REJECTED',rejection_code=$2,result_kind=$3,
         result_resource_id=$4,version=version+1,updated_at=clock_timestamp() WHERE id=$1`,
      [id, error.code, rejection.resourceType, rejection.resourceId],
    );
    return new EventCommandError(error.code, {
      resource_id: rejection.resourceId, query_path: rejection.queryPath,
    });
  }
  await db.query(
    `INSERT INTO public.audit(id,event_id,shop_id,actor_account_id,action,target_type,target_id,reason,request_id)
     VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8)`,
    [eventId, shopId, actorId, operation, resourceType.toUpperCase(), resourceId, reason ?? null, requestId],
  );
  await db.query(
    `UPDATE public.idempotency_keys SET status='SUCCEEDED',result_kind=$2,result_resource_id=$3,
       version=version+1,updated_at=clock_timestamp() WHERE id=$1`,
    [id, resourceType, resourceId],
  );
  return resourceId;
}
