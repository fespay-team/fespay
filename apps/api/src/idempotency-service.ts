import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ApiError } from './http-input.js';

export type IdempotencyScope = 'EVENT' | 'GLOBAL';

export type IdempotencyStatus =
    | 'PENDING'
    | 'SUCCEEDED'
    | 'REJECTED';

export type ClaimInput = {
    scope: IdempotencyScope;
    eventId: string | null;
    actorAccountId: string;
    operation: string;
    key: string;
    requestHash: Buffer;
};

export type IdempotencyRecord = {
    id: string;
    requestHash: Buffer;
    status: IdempotencyStatus;
    resultKind: string | null;
    resultResourceId: string | null;
    rejectionCode: string | null;
};

function validateClaimInput(input: ClaimInput): void {
    if (
        (input.scope === 'EVENT' && input.eventId === null) ||
        (input.scope === 'GLOBAL' && input.eventId !== null)
    ) {
        throw new ApiError('VALIDATION_ERROR', 422);
    }
    if (input.requestHash.length !== 32) {
        throw new ApiError('VALIDATION_ERROR', 422);
    }
}

export async function claim(
    client: PoolClient,
    input: ClaimInput,
): Promise<IdempotencyRecord> {
    validateClaimInput(input);

    const candidateId = randomUUID();

    if (input.scope === 'EVENT') {
        await client.query(
            `INSERT INTO public.idempotency_keys
                (id, scope, event_id, actor_account_id, operation, key, request_hash, status)
             VALUES ($1, 'EVENT', $2, $3, $4, $5, $6, 'PENDING')
             ON CONFLICT DO NOTHING`,
            [
                candidateId,
                input.eventId,
                input.actorAccountId,
                input.operation,
                input.key,
                input.requestHash,
            ],
        );
    } else {
        await client.query(
            `INSERT INTO public.idempotency_keys
                (id, scope, event_id, actor_account_id, operation, key, request_hash, status)
             VALUES ($1, 'GLOBAL', NULL, $2, $3, $4, $5, 'PENDING')
             ON CONFLICT DO NOTHING`,
            [
                candidateId,
                input.actorAccountId,
                input.operation,
                input.key,
                input.requestHash,
            ],
        );
    }

    const result =
        input.scope === 'EVENT'
            ? await client.query<{
                  id: string;
                  request_hash: Buffer;
                  status: IdempotencyStatus;
                  result_kind: string | null;
                  result_resource_id: string | null;
                  rejection_code: string | null;
              }>(
                  `SELECT id, request_hash, status, result_kind, result_resource_id, rejection_code
                   FROM public.idempotency_keys
                   WHERE scope = 'EVENT' AND event_id = $1 AND actor_account_id = $2 AND operation = $3 AND key = $4
                   FOR UPDATE`,
                  [
                      input.eventId,
                      input.actorAccountId,
                      input.operation,
                      input.key,
                  ],
              )
            : await client.query<{
                  id: string;
                  request_hash: Buffer;
                  status: IdempotencyStatus;
                  result_kind: string | null;
                  result_resource_id: string | null;
                  rejection_code: string | null;
              }>(
                  `SELECT id, request_hash, status, result_kind, result_resource_id, rejection_code
                   FROM public.idempotency_keys
                   WHERE scope = 'GLOBAL' AND actor_account_id = $1 AND operation = $2 AND key = $3
                   FOR UPDATE`,
                  [
                      input.actorAccountId,
                      input.operation,
                      input.key,
                  ],
              );

    const row = result.rows[0];

    if (!row) {
        throw new ApiError('DB_UNAVAILABLE', 503, true);
    }

    if (!row.request_hash.equals(input.requestHash)) {
        throw new ApiError('IDEMPOTENCY_CONFLICT', 409);
    }

    return {
        id: row.id,
        requestHash: row.request_hash,
        status: row.status,
        resultKind: row.result_kind,
        resultResourceId: row.result_resource_id,
        rejectionCode: row.rejection_code,
    };
}

export async function markSucceeded(
    client: PoolClient,
    input: {
        id: string;
        resultKind: string;
        resultResourceId: string;
        updatedAt: Date;
    },
): Promise<void> {
    const updated = await client.query(
        `UPDATE public.idempotency_keys
         SET status = 'SUCCEEDED', result_kind = $2, result_resource_id = $3, updated_at = $4
         WHERE id = $1 AND status = 'PENDING'
         RETURNING id`,
        [
            input.id,
            input.resultKind,
            input.resultResourceId,
            input.updatedAt,
        ],
    );
    if (updated.rowCount) return;

    const existing = (await client.query(
        `SELECT status, result_kind, result_resource_id
           FROM public.idempotency_keys
          WHERE id = $1`,
        [input.id],
    )).rows[0];
    if (existing?.status === 'SUCCEEDED' && existing.result_kind === input.resultKind && existing.result_resource_id === input.resultResourceId) return;
    throw new ApiError('INVALID_STATE', 409);
}

export async function markRejected(
    client: PoolClient,
    input: {
        id: string;
        rejectionCode: string;
        updatedAt: Date;
    },
): Promise<void> {
    const updated = await client.query(
        `UPDATE public.idempotency_keys
         SET status = 'REJECTED', rejection_code = $2, updated_at = $3
         WHERE id = $1 AND status = 'PENDING'
         RETURNING id`,
        [
            input.id,
            input.rejectionCode,
            input.updatedAt,
        ],
    );
    if (updated.rowCount) return;

    const existing = (await client.query(
        `SELECT status, rejection_code
           FROM public.idempotency_keys
          WHERE id = $1`,
        [input.id],
    )).rows[0];
    if (existing?.status === 'REJECTED' && existing.rejection_code === input.rejectionCode) return;
    throw new ApiError('INVALID_STATE', 409);
}
