import { randomBytes, randomUUID } from 'node:crypto';
import { makeSignature } from 'better-auth/crypto';
import type { PoolClient, Pool } from 'pg';
import { z } from 'zod';
import { attempt, inTransaction, keyed, parse } from './auth-db.js';
import { ApiError } from './http-input.js';
import { passwordHasher } from './password.js';
import { PREAUTH_COOKIE, SESSION_COOKIE, setCookie } from './auth-tokens.js';

const DAY = 86400000;
export const passwordInput = z
  .string()
  .refine((value) => [...value].length >= 15 && [...value].length <= 128);
export const challengeMethods = ['TOTP', 'RECOVERY_CODE'];
export function challengeDto(id: string, expires: Date) {
  return { challenge_id: id, methods: challengeMethods, expires_at: expires.toISOString() };
}

// The account row serializes password changes, deletion, challenges and session issuance.
export async function issueSession(
  db: PoolClient,
  secret: string,
  accountId: string,
  binding: string,
) {
  const used = await db.query(
    `INSERT INTO auth.preauth_retirements(binding,expires_at)
    VALUES($1,clock_timestamp()+interval '30 minutes') ON CONFLICT DO NOTHING RETURNING binding`,
    [binding],
  );
  if (!used.rowCount) throw new ApiError('CSRF_INVALID', 403);
  const row = (
    await db.query(
      `SELECT a.auth_user_ref,a.status,a.version::text,p.display_name,p.email::text,clock_timestamp() AS now
    FROM public.accounts a JOIN public.account_profiles p ON p.account_id=a.id
    JOIN auth."user" u ON u.id=a.auth_user_ref AND u."emailVerified" AND p.email=u.email
    WHERE a.id=$1 AND a.status='ACTIVE' AND p.email_verified_at IS NOT NULL FOR UPDATE OF a`,
      [accountId],
    )
  ).rows[0];
  if (!row) throw new ApiError('FORBIDDEN', 403);
  const id = randomUUID(),
    sessionId = randomUUID(),
    token = randomBytes(32).toString('base64url');
  const now = row.now.getTime(),
    expires = now + 7 * DAY;
  await db.query(
    'INSERT INTO auth.session(id,token,"userId","createdAt","updatedAt","expiresAt") VALUES($1,$2,$3,$4,$4,$5)',
    [id, token, row.auth_user_ref, row.now, new Date(expires)],
  );
  await db.query(
    'INSERT INTO public.auth_contexts(id,account_id,auth_session_ref) VALUES($1,$2,$3)',
    [sessionId, accountId, id],
  );
  const value = encodeURIComponent(token + '.' + (await makeSignature(token, secret)));
  return {
    body: {
      session_id: sessionId,
      account: {
        account_id: accountId,
        display_name: row.display_name,
        email: row.email,
        email_verified: true,
        status: row.status,
        version: row.version,
      },
      idle_expires_at: new Date(expires).toISOString(),
      absolute_expires_at: new Date(now + 30 * DAY).toISOString(),
      business_mfa_expires_at: null,
      privileged_mfa_verified_at: null,
      checked_at: row.now.toISOString(),
    },
    cookies: [
      setCookie(SESSION_COOKIE, value, expires, now),
      setCookie(PREAUTH_COOKIE, '', 0, now),
    ],
  };
}

export async function emailLogin(pool: Pool, secret: string, binding: string, body: unknown) {
  const input = parse(z.strictObject({ email: z.email().max(254), password: passwordInput }), body);
  const email = input.email.toLowerCase();
  const result = await inTransaction(pool, async (db) => {
    // SEC-08: lock the shared counter first, then the counter for this sign-in context.
    const limitKeys = [keyed(secret, 'login-identifier', email), keyed(secret, 'login', email, binding)];
    for (const key of limitKeys) {
      const limited = await attempt(db, key, 10, 10 * 60_000, 15 * 60_000);
      // A blocked request must not consume an attempt in the other counter.
      if (limited) throw limited;
    }
    const row = (
      await db.query(
        `SELECT a.id,a.status,u."emailVerified",u."twoFactorEnabled",c.password,p.email_verified_at
       FROM auth."user" u JOIN public.accounts a ON a.auth_user_ref=u.id JOIN auth.account c ON c."userId"=u.id
       AND c."providerId"='credential' AND c."accountId"=u.id JOIN public.account_profiles p ON p.account_id=a.id AND p.email=u.email
       WHERE u.email=$1 FOR UPDATE OF a,c,u`,
        [email],
      )
    ).rows[0];
    if (!row?.password) {
      await passwordHasher.hash(input.password);
      return new ApiError('AUTH_INVALID', 401);
    }
    if (!(await passwordHasher.verify({ hash: row.password, password: input.password })))
      return new ApiError('AUTH_INVALID', 401);
    if (!row.emailVerified || !row.email_verified_at || row.status !== 'ACTIVE')
      return new ApiError('FORBIDDEN', 403);
    await db.query('DELETE FROM auth.attempt_limits WHERE key = ANY($1::text[])', [limitKeys]);
    await db.query('DELETE FROM auth.login_challenges WHERE binding=$1', [binding]);
    if (row.twoFactorEnabled) {
      const challenge = (
        await db.query(
          `INSERT INTO auth.login_challenges(id,binding,account_id,expires_at)
        VALUES(gen_random_uuid(),$1,$2,clock_timestamp()+interval '10 minutes') RETURNING id,expires_at`,
          [binding, row.id],
        )
      ).rows[0];
      return { challenge: challengeDto(challenge.id, challenge.expires_at) };
    }
    return { session: await issueSession(db, secret, row.id, binding) };
  });
  if (result instanceof ApiError) throw result;
  return result;
}
