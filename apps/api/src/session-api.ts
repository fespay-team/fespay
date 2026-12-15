import {
  renameAccount,
  requestEmailChange,
  confirmEmailChange,
  changePassword,
} from './account-settings.js';
import { AccountNotSettled, requestDeletion } from './account-deletion.js';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono, type Context } from 'hono';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.js';
import type { createAuth } from './auth.js';
import { ApiError, readJson } from './http-input.js';
import { createEmailRegistration } from './email-registration.js';
import { requestMail, consumeMail } from './email-actions.js';
import {
  googleExchange,
  startInput,
  startGoogle,
  callbackParams,
  claimGoogle,
  finishGoogle,
  verifiedGoogle,
  reauthGoogle,
  linkIdentity,
  unlinkIdentity,
} from './google.js';
import { RateLimit, keyed, inTransaction, parse } from './auth-db.js';
import { z } from 'zod';
import { issueSession, emailLogin, challengeDto } from './login.js';
import {
  reauthPassword,
  startEnrollment,
  confirmEnrollment,
  verifyBusiness,
  manageFactor,
  verifyFactor,
  proofSchema,
} from './mfa.js';
import { listIdentities } from './identity-list.js';
import { ChargeSubjectChanged, createChargeApi, type ChargeSubject, type FindChargeSubject, type WithChargeActor } from './charge-api.js';
import { createWalletApi } from './wallet-api.js';
import { registerCartRoutes } from './cart-api.js';
import { registerProductRoutes } from './product-api.js';
import { EventCommandError, transactionResultPath, type EventSession } from './event-commands.js';
import {
  cookie,
  csrf,
  validCsrf,
  readPreauth,
  tokenCodec,
  setCookie,
  SESSION_COOKIE,
  PREAUTH_COOKIE,
  CONTEXT_LIFETIME,
} from './auth-tokens.js';

const DAY = 86400000;
export type Actor = {
  reauthenticated: Date | null;
  reauthMethod: string | null;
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
const unauthorized = () => new ApiError('AUTH_REQUIRED', 401);
const unavailable = (cause?: unknown) => new ApiError('DB_UNAVAILABLE', 503, true, { cause });

export type SessionApi = Hono & {
  authorizeOwnerEvent(headers: Headers, eventId: string, afterAuthorization: () => void): Promise<string | null>;
  withVerifiedAccountMutation<T>(
    headers: Headers,
    origin: string | undefined,
    csrfToken: string | undefined,
    action: (client: PoolClient, accountId: string, now: number) => Promise<T>,
  ): Promise<{ value: T; cookie: string } | null>;
  withOwnerSettingsMutation<T>(
    headers: Headers,
    eventId: string,
    origin: string | undefined,
    csrfToken: string | undefined,
    action: (client: PoolClient, accountId: string, now: number, requirePrivilegedMfa: () => void) => Promise<T>,
  ): Promise<{ value: T; cookie: string } | null>;
  withEventSettingsAccess<T>(
    headers: Headers,
    eventId: string,
    action: (client: PoolClient, accountId: string) => Promise<T>,
  ): Promise<{ value: T; cookie: string } | null>;
};

export function createSessionApi(
  config: Config,
  auth: ReturnType<typeof createAuth>,
  pool: Pool,
  exchange = googleExchange(config),
): SessionApi {
  const router = new Hono();
  const registerEmail = createEmailRegistration(auth, pool);
  const codec = tokenCodec(config.secret);
  const requestIds = new WeakMap<Request, string>();
  // All operations acquire the business account before any session row. Two
  // devices of one actor cannot deadlock by holding each other's session first.
  function isRetryableTransactionError(error: unknown) {
    return !!error && typeof error === 'object' && 'code' in error &&
      (error.code === '40P01' || error.code === '40001');
  }

  async function withActor<T>(
    headers: Headers,
    action: (client: PoolClient, actor: Actor, subject?: ChargeSubject) => Promise<T>,
    findChargeSubject?: FindChargeSubject,
  ): Promise<T | null> {
    cookie(headers, SESSION_COOKIE);
    cookie(headers, PREAUTH_COOKIE);
    let verified;
    try {
      verified = await auth.api.getSession({
        headers,
        query: { disableCookieCache: true, disableRefresh: true },
      });
    } catch {
      throw unavailable();
    }
    if (!verified) return null;
    let client: PoolClient | undefined;
    let transaction = false;
    const commit: { state: 'before commit' | 'commit sent' | 'committed' } = { state: 'before commit' };
    const cleanupErrors: unknown[] = [];
    let processingError: unknown;
    let discardChargeConnection = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      transaction = true;
      const tx = client;
      const userId = verified.user.id;
      let subject: ChargeSubject | undefined;
      const lockActor = async (actorId?: string) => (await tx.query<{ id: string; status: string; version: string }>(
        actorId === undefined
          ? 'SELECT id,status,version::text FROM public.accounts WHERE auth_user_ref=$1 FOR UPDATE'
          : 'SELECT id,status,version::text FROM public.accounts WHERE auth_user_ref=$1 AND id=$2 FOR UPDATE',
        actorId === undefined ? [userId] : [userId, actorId],
      )).rows[0];
      let account: Awaited<ReturnType<typeof lockActor>> | undefined;
      if (findChargeSubject) {
        const actorId = (await client.query<{ id: string }>(
          'SELECT id FROM public.accounts WHERE auth_user_ref=$1', [verified.user.id],
        )).rows[0]?.id;
        if (actorId) {
          const subjectId = await findChargeSubject(client);
          // Separate row acquisitions guarantee the order even when modes differ.
          const ids = [...new Set(subjectId ? [actorId, subjectId] : [actorId])].sort();
          for (const id of ids) {
            if (id === actorId) {
              account = await lockActor(actorId);
              if (!account) throw new ChargeSubjectChanged();
              if (subjectId === actorId) subject = { id, active: account.status === 'ACTIVE' };
            } else {
              const target = (await client.query<{ status: string }>(
                'SELECT status FROM public.accounts WHERE id=$1 FOR SHARE', [id],
              )).rows[0];
              subject = { id, active: target?.status === 'ACTIVE' };
            }
          }
        }
      } else {
        account = await lockActor();
      }
      if (!account) throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true); // Never provision a business account from GET.
      if (account.status === 'DELETED' || account.status === 'DELETION_PENDING')
        throw unauthorized();
      const session = (
        await client.query(
          'SELECT s.*,u."emailVerified",u.email AS auth_email FROM auth.session s JOIN auth."user" u ON u.id=s."userId" WHERE s.id=$1 AND s."userId"=$2 FOR UPDATE OF s',
          [verified.session.id, verified.user.id],
        )
      ).rows[0];
      if (!session) throw unauthorized();
      const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
      const absolute = session.createdAt.getTime() + 30 * DAY;
      const oldExpiry = Math.min(
        session.expiresAt.getTime(),
        session.updatedAt.getTime() + 7 * DAY,
        absolute,
      );
      if (now >= oldExpiry) {
        await client.query(
          'UPDATE public.auth_contexts SET revoked_at=coalesce(revoked_at,$2),updated_at=$2,version=version+1 WHERE auth_session_ref=$1',
          [session.id, new Date(now)],
        );
        await client.query('DELETE FROM auth.session WHERE id=$1', [session.id]);
        commit.state = 'commit sent';
        await client.query('COMMIT');
        commit.state = 'committed';
        transaction = false;
        return null;
      }
      if (!session.emailVerified) throw new ApiError('FORBIDDEN', 403);
      const profile = (
        await client.query(
          'SELECT display_name,email::text,email_verified_at FROM public.account_profiles WHERE account_id=$1',
          [account.id],
        )
      ).rows[0];
      if (
        !profile ||
        profile.email.toLowerCase() !== session.auth_email.toLowerCase() ||
        !profile.display_name ||
        [...profile.display_name].length > 40 ||
        /[\x00-\x1f\x7f]/.test(profile.display_name)
      )
        throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
      await client.query(
        'INSERT INTO public.auth_contexts(id,account_id,auth_session_ref) VALUES($1,$2,$3) ON CONFLICT(auth_session_ref) DO NOTHING',
        [randomUUID(), account.id, session.id],
      );
      const context = (
        await client.query(
          'SELECT * FROM public.auth_contexts WHERE auth_session_ref=$1 FOR UPDATE',
          [session.id],
        )
      ).rows[0];
      if (context.account_id !== account.id) throw unavailable();
      if (context.revoked_at) {
        await client.query('DELETE FROM auth.session WHERE id=$1', [session.id]);
        commit.state = 'commit sent';
        await client.query('COMMIT');
        commit.state = 'committed';
        transaction = false;
        return null;
      }
      const expires = Math.min(now + 7 * DAY, absolute);
      await client.query('UPDATE auth.session SET "updatedAt"=$2,"expiresAt"=$3 WHERE id=$1', [
        session.id,
        new Date(now),
        new Date(expires),
      ]);
      const mfaExpires =
        context.business_mfa_verified_at && context.last_business_activity_at
          ? Math.min(
              context.business_mfa_verified_at.getTime() + 8 * 3600000,
              context.last_business_activity_at.getTime() + 30 * 60000,
            )
          : null;
      const result = await action(client, {
        reauthenticated: context.reauthenticated_at,
        reauthMethod: context.reauthentication_method,
        privateId: session.id,
        userId: verified.user.id,
        accountId: account.id,
        publicId: context.id,
        now,
        created: session.createdAt,
        expires,
        absolute,
        account: {
          account_id: account.id,
          display_name: profile.display_name,
          email: profile.email,
          email_verified: !!profile.email_verified_at,
          status: account.status === 'SUSPENDED' ? 'LOCKED' : account.status,
          version: account.version,
        },
        mfaExpires,
        privilegedMfa: context.privileged_mfa_verified_at,
      }, subject);
      commit.state = 'commit sent';
      await client.query('COMMIT');
      commit.state = 'committed';
      transaction = false;
      return result;
    } catch (error) {
      if (findChargeSubject) {
        processingError = error;
        // A failed BEGIN or an unconfirmed COMMIT leaves the connection in doubt.
        discardChargeConnection = !transaction ||
          (commit.state === 'commit sent' && !isRetryableTransactionError(error));
        if (transaction && client) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackError) {
            cleanupErrors.push(rollbackError);
            discardChargeConnection = true;
          }
        }
      } else if (transaction && client) {
        await client.query('ROLLBACK').catch(() => {});
      }
      if (error instanceof ApiError) throw error;
      throw unavailable(error);
    } finally {
      if (!findChargeSubject) {
        client?.release();
      } else if (client) {
        try {
          if (discardChargeConnection) client.release(true);
          else client.release();
        } catch (releaseError) {
          cleanupErrors.push(releaseError);
        }
        if (cleanupErrors.length) {
          // Keep the original SQLSTATE in cause and the cleanup failures in errors.
          // The outer retry loop must not unwrap this cleanup error to retry.
          throw unavailable(new AggregateError(cleanupErrors, 'Charge connection cleanup failed: ' + commit.state, {
            cause: processingError,
          }));
        }
      }
    }
  }
  const withChargeActor: WithChargeActor = async (headers, findSubject, action) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await withActor(headers, (client, actor, subject) => action(client, actor, subject), findSubject);
      } catch (error) {
        const cause = error instanceof ApiError && error.code === 'DB_UNAVAILABLE' ? error.cause : undefined;
        if (attempt >= 3 || !(error instanceof ChargeSubjectChanged || isRetryableTransactionError(cause))) throw error;
        // withActor has rolled back and released its connection before this delay.
        await delay(randomInt(5, 25));
      }
    }
  };

  function response(data: unknown, cookies: string[] = [], status = 200) {
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-FesPay-Contract-Revision': '1',
      'X-FesPay-Min-Write-Revision': '1',
    });
    for (const value of cookies) headers.append('Set-Cookie', value);
    return new Response(JSON.stringify(data), { status, headers });
  }
  function sessionCookie(headers: Headers, actor: Pick<Actor, 'expires' | 'now'>) {
    return setCookie(SESSION_COOKIE, cookie(headers, SESSION_COOKIE)!, actor.expires, actor.now);
  }
  function query(request: Request, allowed: string[]) {
    const params = new URL(request.url).searchParams;
    for (const key of params.keys())
      if (!allowed.includes(key) || params.getAll(key).length !== 1)
        throw new ApiError('VALIDATION_ERROR', 422);
    return params;
  }
  router.onError((error, c) => {
    const failure = error instanceof ApiError ? error : new ApiError('INTERNAL_ERROR', 500, true);
    return new Response(
      JSON.stringify({
        code: failure.code,
        message: '要求を完了できません。認証状態または入力を確認してください。',
        request_id: requestIds.get(c.req.raw) ?? randomUUID(),
        retryable: failure.retryable,
        ...(failure instanceof AccountNotSettled && { blockers: failure.blockers }),
        ...(failure instanceof EventCommandError && { current_state_or_query: failure.resource }),
        ...(failure.code === 'CLIENT_UPDATE_REQUIRED' && {
          update_hint: {
            minimum_write_revision: 1,
            current_revision: 1,
            policy_path: '/v1/client-policy',
          },
        }),
      }),
      {
        status: failure.status,
        headers: {
          ...(failure instanceof RateLimit && { 'Retry-After': String(failure.seconds) }),
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-FesPay-Contract-Revision': '1',
          'X-FesPay-Min-Write-Revision': '1',
        },
      },
    );
  });
  router.use('/v1/*', async (c, next) => {
    requestIds.set(c.req.raw, randomUUID());
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('X-FesPay-Contract-Revision', '1');
    c.header('X-FesPay-Min-Write-Revision', '1');
  });
  const withEventSession: EventSession = async (c, write, action, status) => {
    const headers = c.req.raw.headers;
    const revision = write ? checkWriteHeaders(headers) : 0;
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await withActor(headers, async (db, actor) => {
          if (write) checkActorCsrf(headers, actor);
          if (actor.account.status !== 'ACTIVE') throw new ApiError('FORBIDDEN', 403);
          const data = await action(db, actor.accountId, revision, requestIds.get(c.req.raw)!);
          // Commit a saved rejection before exposing its error to the client.
          if (data instanceof EventCommandError) return data;
          return response(data, [sessionCookie(headers, actor)], status);
        });
        if (!result) throw unauthorized();
        if (result instanceof EventCommandError) throw result;
        return result;
      } catch (error) {
        // PostgreSQL has aborted these transactions. Retry from a fresh session
        // and authorization check, with the same parsed request and key.
        const failure = error instanceof ApiError ? error.cause : undefined;
        if (attempt >= 3 || !failure || typeof failure !== 'object' ||
            !('code' in failure) || (failure.code !== '40001' && failure.code !== '40P01')) throw error;
        await delay(randomInt(5, 25));
      }
    }
  };
  registerProductRoutes(router, withEventSession, config.secret);
  registerCartRoutes(router, withEventSession);
  const retiredPreauth = (value: string) =>
    inTransaction(
      pool,
      async (db) =>
        !!(
          await db.query('SELECT 1 FROM auth.preauth_retirements WHERE binding=$1', [
            keyed(config.secret, 'preauth', value),
          ])
        ).rowCount,
    );
  router.get('/v1/auth/context', async (c) => {
    query(c.req.raw, []);
    const authenticated = await withActor(c.req.raw.headers, async (_client, actor) =>
      response(
        {
          csrf_token: csrf(
            codec,
            'session:' + actor.privateId,
            Math.min(actor.now + CONTEXT_LIFETIME, actor.expires),
          ),
          expires_at: new Date(Math.min(actor.now + CONTEXT_LIFETIME, actor.expires)).toISOString(),
          authenticated: true,
          authentication_stage: 'AUTHENTICATED',
          checked_at: new Date(actor.now).toISOString(),
        },
        [sessionCookie(c.req.raw.headers, actor), setCookie(PREAUTH_COOKIE, '', 0, actor.now)],
      ),
    );
    if (authenticated) return authenticated;
    const now = Date.now();
    const old = cookie(c.req.raw.headers, PREAUTH_COOKIE);
    let data = readPreauth(codec, old, now);
    const cookies: string[] = [];
    let value = old;
    if (!data || (old && (await retiredPreauth(old)))) {
      data = { expires: now + CONTEXT_LIFETIME, nonce: randomBytes(32).toString('base64url') };
      value = codec.sign('preauth-v1', data);
      cookies.push(setCookie(PREAUTH_COOKIE, value, data.expires, now));
    }
    if (cookie(c.req.raw.headers, SESSION_COOKIE) !== undefined)
      cookies.push(setCookie(SESSION_COOKIE, '', 0, now));
    const challenge =
      value === old
        ? await inTransaction(
            pool,
            async (db) =>
              (
                await db.query(
                  'SELECT id,expires_at FROM auth.login_challenges WHERE binding=$1 AND expires_at>clock_timestamp()',
                  [keyed(config.secret, 'preauth', value!)],
                )
              ).rows[0],
          )
        : null;
    return response(
      {
        csrf_token: csrf(codec, 'preauth:' + value, data.expires),
        expires_at: new Date(data.expires).toISOString(),
        authenticated: false,
        authentication_stage: challenge ? 'LOGIN_CHALLENGE' : 'ANONYMOUS',
        ...(challenge && { login_challenge: challengeDto(challenge.id, challenge.expires_at) }),
        checked_at: new Date(now).toISOString(),
      },
      cookies,
    );
  });
  router.get('/v1/auth/session', async (c) => {
    const result = await withActor(c.req.raw.headers, async (_client, actor) => {
      query(c.req.raw, []);
      return response(
        {
          session_id: actor.publicId,
          account: actor.account,
          idle_expires_at: new Date(actor.expires).toISOString(),
          absolute_expires_at: new Date(actor.absolute).toISOString(),
          business_mfa_expires_at:
            actor.mfaExpires === null ? null : new Date(actor.mfaExpires).toISOString(),
          privileged_mfa_verified_at: actor.privilegedMfa?.toISOString() ?? null,
          checked_at: new Date(actor.now).toISOString(),
        },
        [sessionCookie(c.req.raw.headers, actor)],
      );
    });
    if (!result) throw unauthorized();
    return result;
  });
  router.get('/v1/auth/sessions', async (c) => {
    const result = await withActor(c.req.raw.headers, async (client, actor) => {
      const params = query(c.req.raw, ['limit', 'cursor']);
      const limitText = params.get('limit') ?? '50';
      if (!/^[1-9][0-9]*$/.test(limitText) || Number(limitText) > 100)
        throw new ApiError('VALIDATION_ERROR', 422);
      const limit = Number(limitText);
      let before: { owner: string; created: string; id: string; expires: number } | undefined;
      if (params.has('cursor')) {
        before = codec.read(
          'sessions-cursor-v1',
          params.get('cursor') ?? undefined,
          actor.accountId,
        ) as typeof before;
        if (
          !before ||
          before.owner !== actor.accountId ||
          !Number.isSafeInteger(before.expires) ||
          before.expires <= actor.now ||
          !/^\d{4}-\d\d-\d\dT.*Z$/.test(before.created) ||
          !Number.isFinite(Date.parse(before.created)) ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(before.id)
        )
          throw new ApiError('CURSOR_INVALID', 422);
      }
      await client.query(
        'INSERT INTO public.auth_contexts(id,account_id,auth_session_ref) SELECT gen_random_uuid(),$1,s.id FROM auth.session s WHERE s."userId"=$2 AND s."expiresAt">$3 AND s."updatedAt">$3::timestamptz-interval \'7 days\' AND s."createdAt">$3::timestamptz-interval \'30 days\' ON CONFLICT(auth_session_ref) DO NOTHING',
        [actor.accountId, actor.userId, new Date(actor.now)],
      );
      const mismatch = await client.query(
        'SELECT 1 FROM public.auth_contexts ac JOIN auth.session s ON s.id=ac.auth_session_ref WHERE s."userId"=$1 AND ac.account_id<>$2 LIMIT 1',
        [actor.userId, actor.accountId],
      );
      if (mismatch.rowCount) throw unavailable();
      const rows = (
        await client.query(
          'SELECT ac.id,s.id AS private_id,s."createdAt",s."updatedAt",to_char(s."createdAt" AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS cursor_created FROM auth.session s JOIN public.auth_contexts ac ON ac.auth_session_ref=s.id WHERE s."userId"=$1 AND ac.account_id=$2 AND ac.revoked_at IS NULL AND s."expiresAt">$3 AND s."updatedAt">$3::timestamptz-interval \'7 days\' AND s."createdAt">$3::timestamptz-interval \'30 days\' AND ($4::timestamptz IS NULL OR (s."createdAt",ac.id)<($4::timestamptz,$5::uuid)) ORDER BY s."createdAt" DESC,ac.id DESC LIMIT $6',
          [
            actor.userId,
            actor.accountId,
            new Date(actor.now),
            before?.created ?? null,
            before?.id ?? null,
            limit + 1,
          ],
        )
      ).rows;
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return response(
        {
          items: page.map((row) => ({
            session_id: row.id,
            is_current: row.private_id === actor.privateId,
            created_at: row.createdAt.toISOString(),
            last_seen_at: row.updatedAt.toISOString(),
            absolute_expires_at: new Date(row.createdAt.getTime() + 30 * DAY).toISOString(),
          })),
          next_cursor:
            rows.length > limit && last
              ? codec.sign(
                  'sessions-cursor-v1',
                  {
                    owner: actor.accountId,
                    created: last.cursor_created,
                    id: last.id,
                    expires: actor.now + CONTEXT_LIFETIME,
                  },
                  actor.accountId,
                )
              : null,
          checked_at: new Date(actor.now).toISOString(),
        },
        [sessionCookie(c.req.raw.headers, actor)],
      );
    });
    if (!result) throw unauthorized();
    return result;
  });
  router.get('/v1/auth/identities', async (c) => {
    const result = await withActor(c.req.raw.headers, async (client, actor) => {
      query(c.req.raw, []);
      return response(await listIdentities(client, actor.userId, actor.now), [
        sessionCookie(c.req.raw.headers, actor),
      ]);
    });
    if (!result) throw unauthorized();
    return result;
  });
  function checkWriteHeaders(headers: Headers) {
    if (headers.get('Origin') !== config.origin) throw new ApiError('CSRF_INVALID', 403);
    const revision = headers.get('X-FesPay-Client-Revision') ?? '0';
    if (!/^(0|[1-9][0-9]*)$/.test(revision) || Number(revision) > 2147483647)
      throw new ApiError('VALIDATION_ERROR', 422);
    return Number(revision);
  }
  function checkActorCsrf(headers: Headers, actor: Actor) {
    if (!validCsrf(codec, headers.get('X-CSRF-Token'), 'session:' + actor.privateId, actor.now))
      throw new ApiError('CSRF_INVALID', 403);
  }
  async function preauthWrite(request: Request, current = false) {
    query(request, []);
    const revision = checkWriteHeaders(request.headers);
    const preauth = cookie(request.headers, PREAUTH_COOKIE);
    const now = Date.now();
    if (
      !readPreauth(codec, preauth, now) ||
      cookie(request.headers, SESSION_COOKIE) !== undefined ||
      !validCsrf(codec, request.headers.get('X-CSRF-Token'), 'preauth:' + preauth, now)
    )
      throw new ApiError('CSRF_INVALID', 403);
    if (current && revision < 1) throw new ApiError('CLIENT_UPDATE_REQUIRED', 409);
    if (await retiredPreauth(preauth!)) throw new ApiError('CSRF_INVALID', 403);
    return preauth!;
  }
  for (const [path, purpose, consume] of [
    ['verification-requests', 'VERIFY', false],
    ['verify', 'VERIFY', true],
    ['password-reset-requests', 'RESET', false],
    ['password-reset', 'RESET', true],
  ] as const) {
    router.post('/v1/auth/email/' + path, async (c) => {
      const body = await readJson(c.req.raw);
      await preauthWrite(c.req.raw);
      if (consume) await consumeMail(pool, config.secret, purpose, body);
      else await requestMail(pool, config.secret, purpose, body);
      return c.json({ accepted: true, checked_at: new Date().toISOString() }, consume ? 200 : 202);
    });
  }
  async function actorWrite(
    c: Context,
    current: boolean,
    auditAction: string,
    action: (db: PoolClient, actor: Actor, body: Record<string, unknown>) => Promise<unknown>,
    options: { status?: number; input?: Record<string, unknown>; clearSession?: boolean } = {},
  ) {
    const body = options.input ?? (await readJson(c.req.raw));
    query(c.req.raw, []);
    const revision = checkWriteHeaders(c.req.raw.headers);
    const result = await withActor(c.req.raw.headers, async (db, actor) => {
      checkActorCsrf(c.req.raw.headers, actor);
      if (current && revision < 1) throw new ApiError('CLIENT_UPDATE_REQUIRED', 409);
      if (actor.account.status !== 'ACTIVE') throw new ApiError('FORBIDDEN', 403);
      const data = await action(db, actor, body);
      if (data instanceof ApiError) return data; // Commit failed-proof counters before sending the rejection.
      await db.query(
        "INSERT INTO public.audit(id,actor_account_id,action,target_type,target_id,request_id) VALUES(gen_random_uuid(),$1,$2,'ACCOUNT',$1,$3)",
        [actor.accountId, auditAction, requestIds.get(c.req.raw)],
      );
      const cookies = options.clearSession
        ? [setCookie(SESSION_COOKIE, '', 0, actor.now), setCookie(PREAUTH_COOKIE, '', 0, actor.now)]
        : [sessionCookie(c.req.raw.headers, actor)];
      return response(data, cookies, options.status);
    });
    if (!result) throw unauthorized();
    if (result instanceof ApiError) throw result;
    return result;
  }
  router.patch('/v1/accounts/me', (c) => actorWrite(c, true, 'ACCOUNT_RENAMED', renameAccount));
  router.post('/v1/accounts/me/email-change-requests', (c) =>
    actorWrite(c, true, 'EMAIL_CHANGE_REQUESTED', requestEmailChange, { status: 202 }),
  );
  router.post('/v1/accounts/me/email-change-confirmations', (c) =>
    actorWrite(
      c,
      true,
      'EMAIL_CHANGED',
      (db, a, b) => confirmEmailChange(db, a, config.secret, b),
      { clearSession: true },
    ),
  );
  router.post('/v1/accounts/me/password', (c) =>
    actorWrite(c, true, 'PASSWORD_CHANGED', changePassword, { clearSession: true }),
  );
  router.post('/v1/accounts/me/deletion', (c) =>
    actorWrite(c, true, 'ACCOUNT_DELETION_REQUESTED', requestDeletion, {
      status: 202,
      clearSession: true,
    }),
  );
  router.post('/v1/auth/google/start', async (c) => {
    const input = parse(startInput, await readJson(c.req.raw));
    if (input.intent === 'LOGIN') {
      const binding = keyed(config.secret, 'preauth', await preauthWrite(c.req.raw));
      const result = await inTransaction(pool, (db) => startGoogle(db, config, input, binding));
      if (result instanceof ApiError) throw result;
      return response(result);
    }
    return actorWrite(
      c,
      false,
      'GOOGLE_FLOW_STARTED',
      (db, a) => startGoogle(db, config, input, keyed(config.secret, 'session', a.privateId), a),
      { input },
    );
  });
  router.get('/v1/auth/google/callback', async (c) => {
    const { state, code } = callbackParams(c.req.raw);
    const headers = c.req.raw.headers;
    // Repeat actor validation after the provider request. Never hold a row lock across the network.
    async function bound<T>(work: (db: PoolClient, binding: string, actor?: Actor) => Promise<T>) {
      if (cookie(headers, SESSION_COOKIE) !== undefined) {
        const result = await withActor(headers, (db, a) =>
          work(db, keyed(config.secret, 'session', a.privateId), a),
        );
        if (!result) throw unauthorized();
        return result;
      }
      const pre = cookie(headers, PREAUTH_COOKIE);
      if (!readPreauth(codec, pre, Date.now())) throw new ApiError('AUTH_FLOW_UNAVAILABLE', 404);
      return inTransaction(pool, (db) => work(db, keyed(config.secret, 'preauth', pre!)));
    }
    const flow = await bound((db, binding) => claimGoogle(db, config.secret, state, binding));
    if (!code) throw new ApiError('AUTH_INVALID', 401);
    const profile = await exchange(code, state);
    const result = await bound((db, binding, actor) =>
      finishGoogle(db, config, flow.id, binding, profile, actor),
    );
    const out = new Headers({ Location: result.location, 'Referrer-Policy': 'no-referrer' });
    for (const cookieValue of result.cookies) out.append('Set-Cookie', cookieValue);
    return new Response(null, { status: 302, headers: out });
  });
  router.get('/v1/auth/google/flows/:id', async (c) => {
    query(c.req.raw, []);
    const id = parse(z.uuid(), c.req.param('id'));
    const result = await withActor(c.req.raw.headers, async (db, a) => {
      const flow = await verifiedGoogle(db, a, id);
      return response(
        {
          verified_flow_id: flow.id,
          intent: flow.intent,
          expires_at: flow.expires_at.toISOString(),
        },
        [sessionCookie(c.req.raw.headers, a)],
      );
    });
    if (!result) throw unauthorized();
    return result;
  });
  router.post('/v1/auth/reauthentications/google', (c) =>
    actorWrite(c, false, 'GOOGLE_REAUTHENTICATED', reauthGoogle),
  );
  router.post('/v1/auth/identities', (c) => actorWrite(c, true, 'IDENTITY_LINKED', linkIdentity));
  router.delete('/v1/auth/identities/:id', (c) =>
    actorWrite(c, true, 'IDENTITY_UNLINKED', (db, a, b) =>
      unlinkIdentity(db, a, parse(z.uuid(), c.req.param('id')), b),
    ),
  );
  router.post('/v1/auth/email/login', async (c) => {
    const body = await readJson(c.req.raw);
    const binding = keyed(config.secret, 'preauth', await preauthWrite(c.req.raw));
    const result = await emailLogin(pool, config.secret, binding, body);
    if (result.session) return response(result.session.body, result.session.cookies);
    return response(result.challenge, [], 202);
  });
  router.post('/v1/auth/login-challenges/:id/complete', async (c) => {
    const proof = parse(proofSchema, await readJson(c.req.raw));
    const binding = keyed(config.secret, 'preauth', await preauthWrite(c.req.raw)),
      id = parse(z.uuid(), c.req.param('id'));
    const result = await inTransaction(pool, async (db) => {
      const actor = (
        await db.query(
          `SELECT a.id,a.auth_user_ref FROM public.accounts a JOIN auth.login_challenges ch ON ch.account_id=a.id
        WHERE ch.id=$1 AND ch.binding=$2 AND a.status='ACTIVE' FOR UPDATE OF a`,
          [id, binding],
        )
      ).rows[0];
      if (!actor) throw new ApiError('AUTH_FLOW_UNAVAILABLE', 404);
      const live = await db.query(
        'SELECT id FROM auth.login_challenges WHERE id=$1 AND binding=$2 AND expires_at>clock_timestamp() FOR UPDATE',
        [id, binding],
      );
      if (!live.rowCount) throw new ApiError('AUTH_FLOW_UNAVAILABLE', 404);
      const denied = await verifyFactor(db, config.secret, actor.id, actor.auth_user_ref, proof);
      if (denied) return denied;
      await db.query('DELETE FROM auth.login_challenges WHERE id=$1', [id]);
      return issueSession(db, config.secret, actor.id, binding);
    });
    if (result instanceof ApiError) throw result;
    return response(result.body, result.cookies);
  });
  router.post('/v1/auth/reauthentications/password', (c) =>
    actorWrite(c, false, 'PASSWORD_REAUTHENTICATED', reauthPassword),
  );
  router.post('/v1/auth/mfa/enrollments', (c) =>
    actorWrite(c, true, 'TOTP_ENROLLMENT_STARTED', (db, a, b) =>
      startEnrollment(db, a, config.secret, b),
    ),
  );
  router.post('/v1/auth/mfa/enrollments/confirm', (c) =>
    actorWrite(c, true, 'TOTP_ENROLLED', (db, a, b) => confirmEnrollment(db, a, config.secret, b)),
  );
  router.post('/v1/auth/mfa/verifications/totp', (c) =>
    actorWrite(c, false, 'BUSINESS_MFA_VERIFIED', (db, a, b) =>
      verifyBusiness(db, a, config.secret, b, 'TOTP'),
    ),
  );
  router.post('/v1/auth/mfa/verifications/recovery-code', (c) =>
    actorWrite(c, false, 'BUSINESS_RECOVERY_VERIFIED', (db, a, b) =>
      verifyBusiness(db, a, config.secret, b, 'RECOVERY_CODE'),
    ),
  );
  router.post('/v1/auth/mfa/recovery-codes', (c) =>
    actorWrite(c, true, 'RECOVERY_CODES_REISSUED', (db, a, b) =>
      manageFactor(db, a, config.secret, b, false),
    ),
  );
  router.delete('/v1/auth/mfa', (c) =>
    actorWrite(c, true, 'TOTP_DISABLED', (db, a, b) => manageFactor(db, a, config.secret, b, true)),
  );
  router.post('/v1/auth/email/register', async (c) => {
    const request = c.req.raw;
    const body = await readJson(request);
    await preauthWrite(request, true);
    await registerEmail(body, requestIds.get(request)!);
    return c.json({ accepted: true, checked_at: new Date().toISOString() }, 202);
  });
  router.post('/v1/auth/sessions/revoke', async (c) => {
    const body = await readJson(c.req.raw);
    if (
      Object.keys(body).length !== 1 ||
      !['CURRENT', 'OTHERS', 'ALL'].includes(body.scope as string)
    )
      throw new ApiError('VALIDATION_ERROR', 422);
    query(c.req.raw, []);
    checkWriteHeaders(c.req.raw.headers);
    const result = await withActor(c.req.raw.headers, async (client, actor) => {
      if (
        !validCsrf(
          codec,
          c.req.header('X-CSRF-Token') ?? null,
          'session:' + actor.privateId,
          actor.now,
        )
      )
        throw new ApiError('CSRF_INVALID', 403);
      const scope = body.scope as string;
      const targets = (
        await client.query(
          "SELECT id FROM auth.session WHERE \"userId\"=$1 AND ($2='ALL' OR ($2='CURRENT' AND id=$3) OR ($2='OTHERS' AND id<>$3)) ORDER BY id FOR UPDATE",
          [actor.userId, scope, actor.privateId],
        )
      ).rows.map((row) => row.id);
      await client.query(
        'UPDATE public.auth_contexts SET revoked_at=coalesce(revoked_at,$3),updated_at=$3,version=version+1 WHERE account_id=$1 AND auth_session_ref=ANY($2::text[])',
        [actor.accountId, targets, new Date(actor.now)],
      );
      await client.query('DELETE FROM auth.session WHERE "userId"=$1 AND id=ANY($2::text[])', [
        actor.userId,
        targets,
      ]);
      const current = targets.includes(actor.privateId);
      await client.query(
        "INSERT INTO public.audit(id,actor_account_id,action,target_type,target_id,safe_changes,request_id) VALUES($1,$2,'AUTH_SESSIONS_REVOKED','ACCOUNT',$2,$3,$4)",
        [
          randomUUID(),
          actor.accountId,
          JSON.stringify({
            scope,
            revoked_count: targets.length,
            current_session_revoked: current,
          }),
          requestIds.get(c.req.raw),
        ],
      );
      return response(
        {
          revoked_count: targets.length,
          current_session_revoked: current,
          checked_at: new Date(actor.now).toISOString(),
        },
        current
          ? [
              setCookie(SESSION_COOKIE, '', 0, actor.now),
              setCookie(PREAUTH_COOKIE, '', 0, actor.now),
            ]
          : [sessionCookie(c.req.raw.headers, actor)],
      );
    });
    if (!result) throw unauthorized();
    return result;
  });
  router.route('/', createChargeApi({
    withActor,
    withChargeActor,
    config,
    codec,
    sessionCookie,
    requestId: (request) => requestIds.get(request) ?? randomUUID(),
  }));
  router.route('/', createWalletApi({
    withActor,
    config,
    codec,
    sessionCookie,
    requestId: (request) => requestIds.get(request) ?? randomUUID(),
  }));
  const authorizeOwnerEvent = (headers: Headers, eventId: string, afterAuthorization: () => void) =>
    withActor(headers, async (client, actor) => {
      const owner = await client.query(
        `SELECT 1
           FROM public.events e
           JOIN public.accounts a ON a.id=e.owner_account_id
          WHERE e.id=$1::uuid AND e.owner_account_id=$2 AND a.status='ACTIVE'`,
        [eventId, actor.accountId],
      );
      if (owner.rowCount !== 1) throw new ApiError('RESOURCE_NOT_FOUND', 404);
      afterAuthorization();
      return sessionCookie(headers, actor);
    });
  const withEventSettingsAccess = <T>(
    headers: Headers,
    eventId: string,
    action: (client: PoolClient, accountId: string) => Promise<T>,
  ) => withActor(headers, async (client, actor) => {
    if (actor.account.status !== 'ACTIVE') throw new ApiError('FORBIDDEN', 403);
    const access = await client.query(
      `SELECT 1 FROM public.events e
        WHERE e.id=$1::uuid AND (
          e.owner_account_id=$2 OR
          EXISTS (SELECT 1 FROM public.memberships m
                   WHERE m.event_id=e.id AND m.account_id=$2 AND m.status='ACTIVE')
        )`,
      [eventId, actor.accountId],
    );
    if (access.rowCount !== 1) throw new ApiError('RESOURCE_NOT_FOUND', 404);
    const value = await action(client, actor.accountId);
    return { value, cookie: sessionCookie(headers, actor) };
  });
  const withVerifiedAccountMutation = <T>(
    headers: Headers,
    origin: string | undefined,
    csrfToken: string | undefined,
    action: (client: PoolClient, accountId: string, now: number) => Promise<T>,
  ) => {
    if (origin !== config.origin) throw new ApiError('CSRF_INVALID', 403);
    return withActor(headers, async (client, actor) => {
      if (!validCsrf(codec, csrfToken ?? null, 'session:' + actor.privateId, actor.now))
        throw new ApiError('CSRF_INVALID', 403);
      if (actor.account.status !== 'ACTIVE' || !actor.account.email_verified)
        throw new ApiError('FORBIDDEN', 403);
      const value = await action(client, actor.accountId, actor.now);
      return { value, cookie: sessionCookie(headers, actor) };
    });
  };
  const withOwnerSettingsMutation = <T>(
    headers: Headers,
    eventId: string,
    origin: string | undefined,
    csrfToken: string | undefined,
    action: (client: PoolClient, accountId: string, now: number, requirePrivilegedMfa: () => void) => Promise<T>,
  ) => {
    if (origin !== config.origin) throw new ApiError('CSRF_INVALID', 403);
    return withActor(headers, async (client, actor) => {
      if (!validCsrf(codec, csrfToken ?? null, 'session:' + actor.privateId, actor.now))
        throw new ApiError('CSRF_INVALID', 403);
      if (actor.account.status !== 'ACTIVE' || !actor.account.email_verified)
        throw new ApiError('FORBIDDEN', 403);
      const owner = await client.query(
        'SELECT 1 FROM public.events WHERE id=$1::uuid AND owner_account_id=$2 FOR UPDATE',
        [eventId, actor.accountId],
      );
      if (owner.rowCount !== 1) throw new ApiError('RESOURCE_NOT_FOUND', 404);
      const requirePrivilegedMfa = () => {
        if (!actor.privilegedMfa || actor.privilegedMfa.getTime() + 5 * 60_000 <= actor.now)
          throw new ApiError('MFA_REQUIRED', 403);
      };
      const value = await action(client, actor.accountId, actor.now, requirePrivilegedMfa);
      return { value, cookie: sessionCookie(headers, actor) };
    });
  };
  // Domain handlers for this shared path claim only their own operations.
  router.get(transactionResultPath, () => { throw new ApiError('VALIDATION_ERROR', 422); });
  return Object.assign(router, {
    authorizeOwnerEvent,
    withEventSettingsAccess,
    withVerifiedAccountMutation,
    withOwnerSettingsMutation,
  });
}
