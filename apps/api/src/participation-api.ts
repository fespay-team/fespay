import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { attempt, keyed, parse } from './auth-db.js';
import { passwordHasher } from './password.js';
import {
  CommittedApiError,
  EventCommandError,
  dbTime,
  eventCommandHash,
  findEventCommand,
  keyHeader,
  queryParams,
  textLength,
  transactionResultPath,
  uuid,
  version,
  type EventSession,
} from './event-commands.js';
import { ApiError, readJson } from './http-input.js';
import { tokenCodec } from './auth-tokens.js';
import { assertParticipantWalletState, isActiveParticipant, notFound } from './shop-access.js';

const participationPath = '/v1/events/:event_id/participations';
const memberPath = participationPath + '/me';
const listPath = '/v1/accounts/me/participations';
const joinSchema = z.strictObject({
  terms_version: version,
  accepted: z.literal(true),
  participation_password: textLength(8, 64).optional(),
  expected_version: version.optional(),
});
const leaveSchema = z.strictObject({
  expected_version: version,
  confirmed: z.literal(true),
  reason: textLength(1, 1000).refine(value => /\S/u.test(value)),
});
const invalidState = () => new ApiError('INVALID_STATE', 409);
const unavailable = () => new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
const cursorLifetime = 30 * 60 * 1000;

type ParticipationRow = {
  participation_id: string;
  event_id: string;
  account_id: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'LEFT';
  accepted_terms_version: string;
  wallet_id: string | null;
  participant_joined_at: string | null;
  version: string;
  participant_joined_at_cursor: string | null;
};
type ParticipationCursor = {
  actor_id: string;
  participant_joined_at: string;
  participation_id: string;
  expires_at: number;
};

function readCursor(codec: ReturnType<typeof tokenCodec>, token: string | undefined, actorId: string, now: number) {
  if (token === undefined) return undefined;
  const value = codec.read('my-participations-v2', token, actorId) as Partial<ParticipationCursor> | undefined;
  if (!value || value.actor_id !== actorId || typeof value.participant_joined_at !== 'string' ||
      typeof value.participation_id !== 'string' || !uuid.safeParse(value.participation_id).success ||
      typeof value.expires_at !== 'number' || !Number.isSafeInteger(value.expires_at) || value.expires_at <= now ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value.participant_joined_at))
    throw new ApiError('VALIDATION_ERROR', 422);
  return value as ParticipationCursor;
}

function pageLimit(raw: string | null) {
  if (raw === null) return 50;
  if (!/^(?:[1-9][0-9]*)$/.test(raw)) throw new ApiError('VALIDATION_ERROR', 422);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > 100) throw new ApiError('VALIDATION_ERROR', 422);
  return value;
}

function participationDto(row: ParticipationRow, checkedAt: string) {
  return {
    participation_id: row.participation_id,
    event_id: row.event_id,
    account_id: row.account_id,
    status: row.status,
    accepted_terms_version: row.accepted_terms_version,
    wallet_id: row.wallet_id,
    version: row.version,
    checked_at: checkedAt,
  };
}

async function readParticipation(db: PoolClient, actorId: string, eventId: string) {
  const { rows: [row] } = await db.query<ParticipationRow>(
    `SELECT m.id AS participation_id,m.event_id,m.account_id,m.status,
            m.accepted_policy_version::text AS accepted_terms_version,
            w.id AS wallet_id,m.participant_joined_at,
            m.version::text AS version,
            to_char(m.participant_joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS participant_joined_at_cursor
       FROM public.memberships m
       LEFT JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
      WHERE m.event_id=$1 AND m.account_id=$2`,
    [eventId, actorId],
  );
  if (!row) throw notFound();
  assertParticipantWalletState(row.participant_joined_at, row.wallet_id);
  if (!row.participant_joined_at) {
    throw notFound();
  }
  const checkedAt = (await db.query<{ checked_at: Date }>('SELECT clock_timestamp() AS checked_at')).rows[0].checked_at.toISOString();
  return participationDto(row, checkedAt);
}

async function persistSuccess(
  db: PoolClient,
  input: { id: string; actorId: string; eventId: string; operation: 'joinEvent' | 'leaveEvent'; key: string; hash: Buffer; participationId: string },
) {
  await db.query(
    `INSERT INTO public.idempotency_keys
       (id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
     VALUES($1,'EVENT',$2,$3,$4,$5,$6,'SUCCEEDED','participation',$7)`,
    [input.id, input.eventId, input.actorId, input.operation, input.key, input.hash, input.participationId],
  );
}

async function beginCommand(
  db: PoolClient,
  input: { actorId: string; eventId: string; operation: 'joinEvent' | 'leaveEvent'; key: string; hash: Buffer },
) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
     VALUES($1,'EVENT',$2,$3,$4,$5,$6,'PENDING')`,
    [id, input.eventId, input.actorId, input.operation, input.key, input.hash],
  );
  await db.query('SAVEPOINT participation_effect');
  return id;
}

async function existingCommand(
  db: PoolClient,
  actorId: string,
  eventId: string,
  operation: 'joinEvent' | 'leaveEvent',
  key: string,
  hash: Buffer,
) {
  const { rows: [row] } = await db.query<{
    status: string; request_hash: Buffer; result_kind: string | null; result_resource_id: string | null; rejection_code: string | null;
  }>(
    `SELECT status,request_hash,result_kind,result_resource_id,rejection_code FROM public.idempotency_keys
      WHERE scope='EVENT' AND event_id=$1 AND actor_account_id=$2 AND operation=$3 AND key=$4 FOR UPDATE`,
    [eventId, actorId, operation, key],
  );
  if (!row) return undefined;
  if (!row.request_hash.equals(hash)) throw new ApiError('IDEMPOTENCY_CONFLICT', 409);
  if (row.status === 'PENDING') throw new ApiError('REQUEST_IN_PROGRESS', 202, true);
  if (row.status === 'REJECTED') {
    throw new EventCommandError(row.rejection_code ?? 'INVALID_STATE', {
      resource_id: row.result_resource_id ?? eventId,
      query_path: `/v1/events/${eventId}/participations/me`,
    });
  }
  if (row.result_kind !== 'participation' || !row.result_resource_id) throw unavailable();
  const current = await readParticipation(db, actorId, eventId);
  if (current.participation_id !== row.result_resource_id) throw notFound();
  return current;
}

async function recordRejected(
  db: PoolClient,
  commandId: string,
  code: string,
  eventId: string,
  resourceId: string,
  resultKind: 'event' | 'participation' = 'participation',
) {
  await db.query('ROLLBACK TO SAVEPOINT participation_effect');
  await db.query(
    `UPDATE public.idempotency_keys
        SET status='REJECTED',rejection_code=$2,result_kind=$4,result_resource_id=$3,
            version=version+1,updated_at=clock_timestamp()
      WHERE id=$1`,
    [commandId, code, resourceId, resultKind],
  );
  return new EventCommandError(code, {
    resource_id: resourceId,
    query_path: `/v1/events/${eventId}/participations/me`,
  });
}

export function registerParticipationRoutes(router: Hono, withSession: EventSession, secret: string) {
  const codec = tokenCodec(secret);

  router.get(listPath, c => {
    const params = queryParams(c, ['cursor', 'limit']);
    const limit = pageLimit(params.get('limit'));
    const cursorToken = params.get('cursor') ?? undefined;
    return withSession(c, false, async (db, actorId) => {
      const cursor = readCursor(codec, cursorToken, actorId, Date.now());
      const inconsistent = await db.query(
        `SELECT 1 FROM public.memberships m
           LEFT JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
          WHERE m.account_id=$1 AND
            ((m.participant_joined_at IS NULL AND w.id IS NOT NULL) OR
             (m.participant_joined_at IS NOT NULL AND w.id IS NULL))
          LIMIT 1`, [actorId]);
      if (inconsistent.rowCount) throw unavailable();
      const rows = (await db.query<ParticipationRow>(
        `SELECT m.id AS participation_id,m.event_id,m.account_id,m.status,
                m.accepted_policy_version::text AS accepted_terms_version,
                w.id AS wallet_id,m.participant_joined_at,m.version::text AS version,
                to_char(m.participant_joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS participant_joined_at_cursor
           FROM public.memberships m
           JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
          WHERE m.account_id=$1 AND m.participant_joined_at IS NOT NULL
            AND ($2::timestamptz IS NULL OR m.participant_joined_at<$2::timestamptz
                 OR (m.participant_joined_at=$2::timestamptz AND m.id<$3::uuid))
          ORDER BY m.participant_joined_at DESC,m.id DESC LIMIT $4`,
        [actorId, cursor?.participant_joined_at ?? null, cursor?.participation_id ?? null, limit + 1],
      )).rows;
      const hasNext = rows.length > limit;
      const items = rows.slice(0, limit);
      const checkedAt = (await db.query<{ checked_at: Date }>('SELECT clock_timestamp() AS checked_at')).rows[0].checked_at.toISOString();
      const last = items.at(-1);
      const nextCursor = hasNext && last ? codec.sign('my-participations-v2', {
        actor_id: actorId,
        participant_joined_at: last.participant_joined_at_cursor!,
        participation_id: last.participation_id,
        expires_at: Date.now() + cursorLifetime,
      } satisfies ParticipationCursor, actorId) : null;
      return { items: items.map(row => participationDto(row, checkedAt)), next_cursor: nextCursor, checked_at: checkedAt };
    });
  });

  router.get(memberPath, c => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    return withSession(c, false, (db, actorId) => readParticipation(db, actorId, eventId));
  });

  router.post(participationPath, async c => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const key = keyHeader(c);
    const body = parse(joinSchema, await readJson(c.req.raw));
    const operation = 'joinEvent' as const;
    const hash = eventCommandHash(eventId, operation, c.req.method, [], body);
    return withSession(c, true, async (db, actorId, revision, requestId) => {
      const { rows: [event] } = await db.query<{
        lifecycle: string; guide_public: boolean; participation_mode: string; ends_at: Date;
        policy_version: string; participation_password_ref: string | null; terms: Record<string, unknown>;
      }>(
        `SELECT e.lifecycle,e.guide_public,e.participation_mode,e.ends_at,
                es.policy_version::text,es.participation_password_ref,p.terms
           FROM public.events e JOIN public.event_settings es ON es.event_id=e.id
           JOIN public.event_policies p ON p.event_id=es.event_id AND p.policy_version=es.policy_version
          WHERE e.id=$1 FOR UPDATE OF e,es`, [eventId],
      );
      if (!event) throw notFound();
      const { rows: [member] } = await db.query<{
        id: string; status: string; version: string; accepted_policy_version: string;
        participant_joined_at: string | null; wallet_id: string | null;
      }>(
        `SELECT m.id,m.status,m.version::text,m.accepted_policy_version::text AS accepted_policy_version,
                to_char(m.participant_joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS participant_joined_at,
                w.id AS wallet_id
           FROM public.memberships m
           LEFT JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
          WHERE m.event_id=$1 AND m.account_id=$2 FOR UPDATE OF m`,
        [eventId, actorId],
      );
      if (member) assertParticipantWalletState(member.participant_joined_at, member.wallet_id);
      const scope = { actorId, eventId, operation, key };
      const replay = await existingCommand(db, actorId, eventId, operation, key, hash);
      if (replay) return replay;
      if (revision < 1) throw new ApiError('CLIENT_UPDATE_REQUIRED', 409);

      if (member?.status === 'SUSPENDED') throw invalidState();
      if (member?.status === 'LEFT' && !member.participant_joined_at) throw invalidState();
      if (member?.status === 'LEFT' && body.expected_version === undefined)
        throw new ApiError('VALIDATION_ERROR', 422);
      if (!member && body.expected_version !== undefined)
        throw new ApiError('VALIDATION_ERROR', 422);
      if (member && body.expected_version !== undefined && member.version !== body.expected_version) {
        const commandId = await beginCommand(db, { ...scope, hash });
        return recordRejected(db, commandId, 'VERSION_CONFLICT', eventId, member.id);
      }

      if (member?.status === 'ACTIVE' && member.participant_joined_at) {
        if (!member.wallet_id) throw unavailable();
        if (body.terms_version !== member.accepted_policy_version)
          throw new ApiError('TERMS_VERSION_MISMATCH', 409);
        const id = randomUUID();
        await persistSuccess(db, { id, ...scope, hash, participationId: member.id });
        return readParticipation(db, actorId, eventId);
      }
      if (member?.status === 'ACTIVE' && member.wallet_id) throw unavailable();
      if (member && member.status !== 'ACTIVE' && member.status !== 'LEFT') throw invalidState();
      if (!event.guide_public) throw notFound();
      if (!['PUBLISHED', 'RUNNING'].includes(event.lifecycle) ||
          event.ends_at.getTime() <= Date.now()) throw invalidState();
      const suspension = await db.query(
        `SELECT 1 FROM public.suspensions WHERE event_id=$1 AND shop_id IS NULL AND active FOR SHARE`, [eventId]);
      if (suspension.rowCount) throw invalidState();
      if (body.terms_version !== event.policy_version) throw new ApiError('TERMS_VERSION_MISMATCH', 409);
      const terms = event.terms?.participation_terms;
      if (typeof terms !== 'string' || [...terms].length < 1 || [...terms].length > 4000) throw unavailable();
      if (event.participation_mode !== 'PUBLIC' && event.participation_mode !== 'PASSWORD') throw unavailable();
      if (event.participation_mode === 'PASSWORD') {
        if (!event.participation_password_ref) throw unavailable();
        const rateKey = 'participation-password:' + keyed(secret, actorId, eventId);
        const limited = await attempt(db, rateKey, 10, 600000, 900000);
        if (limited) return new CommittedApiError(limited);
        if (!body.participation_password ||
            !(await passwordHasher.verify({ hash: event.participation_password_ref, password: body.participation_password })))
          return new CommittedApiError(new ApiError('PASSWORD_INVALID', 403));
        await db.query('DELETE FROM auth.attempt_limits WHERE key=$1', [rateKey]);
      }

      const commandId = await beginCommand(db, { ...scope, hash });
      try {
        const activeAtConfirmation = (await db.query<{ active: boolean }>(
          'SELECT ends_at > clock_timestamp() AS active FROM public.events WHERE id=$1', [eventId],
        )).rows[0]?.active;
        if (!activeAtConfirmation) throw invalidState();
        if (member?.status === 'LEFT') {
          const activeGrant = await db.query(
            'SELECT 1 FROM public.grants WHERE event_id=$1 AND account_id=$2 AND active FOR SHARE',
            [eventId, actorId],
          );
          if (activeGrant.rowCount) throw invalidState();
        }
        const membershipId = member?.id ?? randomUUID();
        const walletId = randomUUID();
        let membershipVersion = '1';
        let participantJoinedAt: string;
        const rejoined = member?.status === 'LEFT';
        const walletCreated = !member?.wallet_id;
        if (member) {
          const updated = await db.query<{ version: string; participant_joined_at: string }>(
            `UPDATE public.memberships
                SET status='ACTIVE',accepted_policy_version=$3,participant_joined_at=clock_timestamp(),
                    version=version+1,updated_at=clock_timestamp()
              WHERE event_id=$1 AND account_id=$2 AND id=$4 AND status=$5
                AND version=$6
              RETURNING version::text,
                        to_char(participant_joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS participant_joined_at`,
            [eventId, actorId, event.policy_version, membershipId, member.status,
              body.expected_version ?? member.version],
          );
          if (!updated.rowCount) return recordRejected(db, commandId, 'VERSION_CONFLICT', eventId, membershipId);
          membershipVersion = updated.rows[0].version;
          participantJoinedAt = updated.rows[0].participant_joined_at;
        } else {
          const created = await db.query<{ participant_joined_at: string }>(
            `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at,participant_joined_at)
             VALUES($1,$2,$3,'ACTIVE',$4,clock_timestamp(),clock_timestamp())
             RETURNING to_char(participant_joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS participant_joined_at`,
            [membershipId, eventId, actorId, event.policy_version],
          );
          if (!created.rowCount) throw unavailable();
          participantJoinedAt = created.rows[0].participant_joined_at;
        }
        if (walletCreated) {
          await db.query(
            `INSERT INTO public.wallets(id,event_id,account_id,available_amount,held_amount,refund_only_amount)
             VALUES($1,$2,$3,0,0,0)`, [walletId, eventId, actorId],
          );
        }
        await db.query(
          `INSERT INTO public.audit(id,event_id,actor_account_id,action,target_type,target_id,safe_changes,request_id)
           VALUES(gen_random_uuid(),$1,$2,'joinEvent','PARTICIPATION',$3,
                  jsonb_build_object('accepted_terms_version',$4::text,'prior_membership_policy_version',$6::text,
                                     'membership_reused',$7::boolean,'participant_joined_at',$12::text,'wallet_created',$8::boolean,
                                     'rejoined',$9::boolean,'from_status',$10::text,'to_status','ACTIVE',
                                     'prior_participant_joined_at',$11::text),$5)`,
          [eventId, actorId, membershipId, event.policy_version, requestId, member?.accepted_policy_version ?? null,
            !!member, walletCreated, rejoined, member?.status ?? null, member?.participant_joined_at ?? null,
            participantJoinedAt],
        );
        await db.query(
          `INSERT INTO public.outbox(id,event_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
           VALUES(gen_random_uuid(),$1,'MEMBERSHIP',$2::uuid,$3::bigint,'resource.changed',
                  jsonb_build_object('resource_type','participation','resource_id',$2::text,'version',$3::text))`,
          [eventId, membershipId, membershipVersion],
        );
        await db.query(
          `UPDATE public.idempotency_keys SET status='SUCCEEDED',result_kind='participation',result_resource_id=$2,
                 version=version+1,updated_at=clock_timestamp() WHERE id=$1`, [commandId, membershipId]);
        return readParticipation(db, actorId, eventId);
      } catch (error) {
        if (!(error instanceof ApiError) || !['INVALID_STATE', 'TERMS_VERSION_MISMATCH', 'VERSION_CONFLICT'].includes(error.code)) throw error;
        return recordRejected(db, commandId, error.code, eventId, eventId, 'event');
      }
    }, 201);
  });

  router.delete(memberPath, async c => {
    queryParams(c);
    const eventId = parse(uuid, c.req.param('event_id'));
    const key = keyHeader(c);
    const body = parse(leaveSchema, await readJson(c.req.raw));
    const operation = 'leaveEvent' as const;
    const hash = eventCommandHash(eventId, operation, c.req.method, [], body);
    return withSession(c, true, async (db, actorId, revision, requestId) => {
      const { rows: [member] } = await db.query<{
        id: string; status: 'ACTIVE' | 'SUSPENDED' | 'LEFT'; version: string;
        participant_joined_at: string | null; wallet_id: string | null;
      }>(
        `SELECT m.id,m.status,m.version::text,m.participant_joined_at,w.id AS wallet_id
           FROM public.memberships m
           LEFT JOIN public.wallets w ON w.event_id=m.event_id AND w.account_id=m.account_id
          WHERE m.event_id=$1 AND m.account_id=$2 FOR UPDATE OF m`,
        [eventId, actorId],
      );
      if (!member) throw notFound();
      assertParticipantWalletState(member.participant_joined_at, member.wallet_id);
      if (!member.participant_joined_at) {
        throw notFound();
      }
      const scope = { actorId, eventId, operation, key };
      const replay = await existingCommand(db, actorId, eventId, operation, key, hash);
      if (replay) return replay;
      if (revision < 1) throw new ApiError('CLIENT_UPDATE_REQUIRED', 409);
      const commandId = randomUUID();
      await db.query(
        `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
         VALUES($1,'EVENT',$2,$3,$4,$5,$6,'PENDING')`,
        [commandId, eventId, actorId, operation, key, hash],
      );
      await db.query('SAVEPOINT participation_effect');
      if (member.version !== body.expected_version)
        return recordRejected(db, commandId, 'VERSION_CONFLICT', eventId, member.id);
      if (member.status === 'SUSPENDED') return recordRejected(db, commandId, 'INVALID_STATE', eventId, member.id);
      if (member.status === 'LEFT') {
        await db.query(
          `UPDATE public.idempotency_keys SET status='SUCCEEDED',result_kind='participation',result_resource_id=$2,
                 version=version+1,updated_at=clock_timestamp() WHERE id=$1`, [commandId, member.id]);
        return readParticipation(db, actorId, eventId);
      }
      const { rows: [event] } = await db.query<{ owner_account_id: string }>(
        'SELECT owner_account_id FROM public.events WHERE id=$1', [eventId]);
      if (!event) throw notFound();
      const walletResult = await db.query<{
        wallet_id: string; available_amount: string; held_amount: string; refund_only_amount: string;
      }>(
        `SELECT id AS wallet_id,available_amount::text,held_amount::text,refund_only_amount::text
           FROM public.wallets WHERE event_id=$1 AND account_id=$2 FOR UPDATE`, [eventId, actorId]);
      const wallet = walletResult.rows[0];
      if (!wallet) throw unavailable();
      const activeGrant = await db.query(
        'SELECT 1 FROM public.grants WHERE event_id=$1 AND account_id=$2 AND active FOR SHARE', [eventId, actorId]);
      const blockers = await db.query(
        `SELECT
           EXISTS(SELECT 1 FROM public.holds h WHERE h.event_id=$1 AND h.wallet_id=$2 AND h.status='HELD') AS held,
           EXISTS(SELECT 1 FROM public.dispute_preservations d WHERE d.event_id=$1 AND d.wallet_id=$2 AND d.active) AS preserved,
           EXISTS(SELECT 1 FROM public.orders o WHERE o.event_id=$1 AND o.account_id=$3
                   AND (o.fulfillment_status NOT IN ('PICKED_UP','CANCELLED') OR o.refund_status='INVESTIGATING')) AS open_order,
           EXISTS(SELECT 1 FROM public.payment_requests p WHERE p.event_id=$1 AND p.payer_account_id=$3
                   AND p.status IN ('CREATED','AWAITING_APPROVAL')) AS open_request,
           EXISTS(SELECT 1 FROM public.cash_operations co WHERE co.event_id=$1 AND co.account_id=$3
                   AND co.status IN ('PREPARED','HELD','CASH_HANDING','INVESTIGATING')) AS open_cash_operation,
           EXISTS(SELECT 1 FROM public.cash_cases cc JOIN public.cash_operations co
                    ON co.event_id=cc.event_id AND co.id=cc.cash_operation_id
                   WHERE cc.event_id=$1 AND co.account_id=$3 AND cc.status IN ('OPEN','INVESTIGATING')) AS open_case,
           EXISTS(SELECT 1 FROM public.cash_corrections correction
                    JOIN public.cash_operations co
                      ON co.event_id=correction.event_id AND co.id=correction.cash_operation_id
                   WHERE correction.event_id=$1 AND co.account_id=$3
                     AND correction.cash_return_status IN ('PENDING_RETURN','INVESTIGATING')) AS open_cash_correction,
           EXISTS(SELECT 1 FROM public.cash_cases cc
                    JOIN public.cash_corrections correction
                      ON correction.event_id=cc.event_id AND correction.id=cc.correction_id
                    JOIN public.cash_operations co
                      ON co.event_id=correction.event_id AND co.id=correction.cash_operation_id
                   WHERE cc.event_id=$1 AND co.account_id=$3 AND cc.status IN ('OPEN','INVESTIGATING')) AS open_correction_case,
           EXISTS(SELECT 1 FROM public.refunds r WHERE r.event_id=$1 AND r.requested_by=$3
                   AND r.status IN ('REQUESTED','INVESTIGATING')) OR
             EXISTS(SELECT 1 FROM public.refunds r
                    JOIN public.ledger_entries l ON l.event_id=r.event_id AND l.transaction_id=r.original_transaction_id
                    JOIN public.wallets source_wallet ON source_wallet.event_id=l.event_id AND source_wallet.id=l.wallet_id
                   WHERE r.event_id=$1 AND source_wallet.account_id=$3
                     AND r.status IN ('REQUESTED','INVESTIGATING')) AS open_refund`,
        [eventId, wallet.wallet_id, actorId]);
      const row = blockers.rows[0];
      const unsettled = event.owner_account_id === actorId || !!activeGrant.rowCount ||
        BigInt(wallet.available_amount) !== 0n || BigInt(wallet.held_amount) !== 0n ||
        BigInt(wallet.refund_only_amount) !== 0n || row.held || row.preserved || row.open_order ||
        row.open_request || row.open_cash_operation || row.open_case || row.open_cash_correction ||
        row.open_correction_case || row.open_refund;
      if (unsettled) return recordRejected(db, commandId, 'PARTICIPATION_NOT_SETTLED', eventId, member.id);

      const updated = await db.query(
        `UPDATE public.memberships SET status='LEFT',version=version+1,updated_at=clock_timestamp()
          WHERE id=$1 AND event_id=$2 AND account_id=$3 AND status='ACTIVE' AND version=$4
          RETURNING version::text`, [member.id, eventId, actorId, body.expected_version]);
      if (!updated.rowCount) return recordRejected(db, commandId, 'VERSION_CONFLICT', eventId, member.id);
      await db.query(
        `INSERT INTO public.audit(id,event_id,actor_account_id,action,target_type,target_id,reason,safe_changes,request_id)
         VALUES(gen_random_uuid(),$1,$2,'leaveEvent','PARTICIPATION',$3,$4,
                jsonb_build_object('from','ACTIVE','to','LEFT'),$5)`,
        [eventId, actorId, member.id, body.reason, requestId]);
      await db.query(
        `INSERT INTO public.outbox(id,event_id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
         VALUES(gen_random_uuid(),$1,'MEMBERSHIP',$2::uuid,$3::bigint,'resource.changed',
                jsonb_build_object('resource_type','participation','resource_id',$2::text,'version',$3::text))`,
        [eventId, member.id, updated.rows[0].version]);
      await db.query(
        `UPDATE public.idempotency_keys SET status='SUCCEEDED',result_kind='participation',result_resource_id=$2,
               version=version+1,updated_at=clock_timestamp() WHERE id=$1`, [commandId, member.id]);
      return readParticipation(db, actorId, eventId);
    });
  });

  const resultOperation = z.enum(['joinEvent', 'leaveEvent']);
  router.get(transactionResultPath, (c, next) => {
    const requested = resultOperation.safeParse(c.req.query('operation'));
    if (!requested.success) return next();
    queryParams(c, ['operation']);
    const eventId = parse(uuid, c.req.param('event_id'));
    const key = keyHeader(c);
    return withSession(c, false, async (db, actorId) => {
      const saved = await findEventCommand(db, {
        actorId, eventId, operation: requested.data, key,
      });
      const checked_at = await dbTime(db);
      if (!saved) return { status: 'UNKNOWN', checked_at };
      if (saved.status === 'PENDING') return { status: 'PENDING', checked_at };
      if (!saved.result_resource_id) throw unavailable();

      let participation: ReturnType<typeof participationDto> | undefined;
      if (saved.result_kind === 'participation') {
        participation = await readParticipation(db, actorId, eventId);
        if (participation.participation_id !== saved.result_resource_id) throw notFound();
      } else if (requested.data === 'joinEvent' && saved.result_kind === 'event' &&
          saved.result_resource_id === eventId) {
        const visible = await db.query(
          `SELECT 1 FROM public.events WHERE id=$1 AND guide_public`, [eventId],
        );
        if (!visible.rowCount) throw notFound();
      } else {
        throw unavailable();
      }

      if (saved.status === 'REJECTED') return {
        status: 'REJECTED', checked_at,
        rejection: {
          code: saved.rejection_code ?? 'INVALID_STATE',
          message: '要求は拒否されました。現在の状態を確認してください。',
        },
      };
      if (saved.status !== 'SUCCEEDED' || !participation) throw unavailable();
      return {
        status: 'SUCCEEDED', checked_at,
        resource: {
          resource_type: 'participation',
          resource_id: participation.participation_id,
          query_path: `/v1/events/${eventId}/participations/me`,
          version: participation.version,
          status: participation.status,
        },
      };
    });
  });
}
