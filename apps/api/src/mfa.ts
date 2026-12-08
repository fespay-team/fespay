import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { createOTP } from '@better-auth/utils/otp';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Actor } from './session-api.js';
import { attempt, keyed, parse } from './auth-db.js';
import { ApiError } from './http-input.js';
import { passwordInput } from './login.js';
import { passwordHasher } from './password.js';

const code = z.string().regex(/^[0-9]{6}$/);
const recovery = z.string().min(1).max(128);
export const proofSchema = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('TOTP'), code }),
  z.strictObject({ method: z.literal('RECOVERY_CODE'), recovery_code: recovery }),
]);
export const reauthRequired = () => new ApiError('AUTH_REAUTH_REQUIRED', 403);
export function requireRecent(actor: Actor, method?: 'GOOGLE' | 'PASSWORD') {
  if (
    !actor.reauthenticated ||
    actor.now >= actor.reauthenticated.getTime() + 300000 ||
    (method && actor.reauthMethod !== method)
  )
    throw reauthRequired();
}
export async function markReauthenticated(
  db: PoolClient,
  actor: Actor,
  method: 'GOOGLE' | 'PASSWORD',
) {
  await db.query(
    'UPDATE public.auth_contexts SET reauthenticated_at=$2,reauthentication_method=$3 WHERE id=$1',
    [actor.publicId, new Date(actor.now), method],
  );
  return {
    verified_at: new Date(actor.now).toISOString(),
    expires_at: new Date(actor.now + 300000).toISOString(),
    checked_at: new Date(actor.now).toISOString(),
  };
}
export async function credential(db: PoolClient, userId: string) {
  return (
    await db.query(
      `SELECT id,password FROM auth.account WHERE "userId"=$1 AND "accountId"=$1 AND "providerId"='credential' FOR UPDATE`,
      [userId],
    )
  ).rows[0];
}
async function verifyPassword(
  db: PoolClient,
  actor: Actor,
  hash: string | undefined,
  password: string,
) {
  const key = 'reauth:' + actor.accountId;
  const limited = await attempt(db, key, 10, 600000, 900000);
  if (limited) return limited;
  if (!hash || !(await passwordHasher.verify({ hash, password })))
    return new ApiError('PASSWORD_INVALID', 403);
  await db.query('DELETE FROM auth.attempt_limits WHERE key=$1', [key]);
  return null;
}
export async function reauthPassword(db: PoolClient, actor: Actor, body: unknown) {
  const input = parse(z.strictObject({ password: passwordInput }), body);
  const error = await verifyPassword(
    db,
    actor,
    (await credential(db, actor.userId))?.password,
    input.password,
  );
  return error ?? (await markReauthenticated(db, actor, 'PASSWORD'));
}
async function enrollmentAuthority(db: PoolClient, actor: Actor, password?: string) {
  requireRecent(actor);
  const local = await credential(db, actor.userId);
  if (local)
    return password
      ? await verifyPassword(db, actor, local.password, password)
      : new ApiError('PASSWORD_INVALID', 403);
  requireRecent(actor, 'GOOGLE');
  if (password !== undefined) throw new ApiError('VALIDATION_ERROR', 422);
  return null;
}
async function matchedStep(secret: string, supplied: string, now: number, last: number) {
  const otp = createOTP(secret, { digits: 6, period: 30 });
  const current = Math.floor(now / 30000);
  let matched = 0;
  for (const step of [current - 1, current, current + 1]) {
    const expected = await otp.hotp(step);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(supplied)) && step > last)
      matched = step;
  }
  return matched;
}
function newCodes(secret: string, account: string) {
  const codes = Array.from({ length: 10 }, () => randomBytes(16).toString('base64url'));
  return { codes, hashes: codes.map((c) => keyed(secret, 'recovery', account, c)) };
}
async function clearAttempts(db: PoolClient, account: string) {
  await db.query('DELETE FROM auth.attempt_limits WHERE key=$1', ['factor:' + account]);
}
export async function verifyFactor(
  db: PoolClient,
  secret: string,
  account: string,
  userId: string,
  proof: z.infer<typeof proofSchema>,
) {
  const row = (
    await db.query(
      `SELECT f.id,f.secret,s.last_step,s.recovery_hashes FROM auth."twoFactor" f
    JOIN auth.factor_state s ON s.factor_id=f.id JOIN auth."user" u ON u.id=f."userId" AND u."twoFactorEnabled"
    WHERE f."userId"=$1 AND f.verified FOR UPDATE OF f,s`,
      [userId],
    )
  ).rows[0];
  if (!row) return new ApiError('MFA_REQUIRED', 403);
  const limited = await attempt(db, 'factor:' + account, 5, 300000, 900000);
  if (limited) return limited;
  if (proof.method === 'TOTP') {
    const now = (await db.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
    const step = await matchedStep(
      await symmetricDecrypt({ key: secret, data: row.secret }),
      proof.code,
      now,
      Number(row.last_step),
    );
    if (!step) return new ApiError('AUTH_INVALID', 401);
    await db.query('UPDATE auth.factor_state SET last_step=$2 WHERE factor_id=$1', [row.id, step]);
  } else {
    const hash = keyed(secret, 'recovery', account, proof.recovery_code);
    const used = await db.query(
      'UPDATE auth.factor_state SET recovery_hashes=array_remove(recovery_hashes,$2) WHERE factor_id=$1 AND $2=ANY(recovery_hashes)',
      [row.id, hash],
    );
    if (!used.rowCount) return new ApiError('AUTH_INVALID', 401);
  }
  await clearAttempts(db, account);
  return null;
}
export async function startEnrollment(db: PoolClient, actor: Actor, secret: string, body: unknown) {
  const input = parse(z.strictObject({ current_password: passwordInput.optional() }), body);
  const denied = await enrollmentAuthority(db, actor, input.current_password);
  if (denied) return denied;
  if (
    (await db.query('SELECT 1 FROM auth."user" WHERE id=$1 AND "twoFactorEnabled"', [actor.userId]))
      .rowCount
  )
    throw new ApiError('INVALID_STATE', 409);
  const raw = randomBytes(24).toString('base64url'),
    id = randomUUID(),
    expires = new Date(actor.now + 600000);
  await db.query(
    `INSERT INTO auth.factor_enrollments(id,account_id,session_ref,secret,expires_at) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(account_id) DO UPDATE SET id=excluded.id,session_ref=excluded.session_ref,secret=excluded.secret,expires_at=excluded.expires_at`,
    [
      id,
      actor.accountId,
      actor.privateId,
      await symmetricEncrypt({ key: secret, data: raw }),
      expires,
    ],
  );
  return {
    enrollment_id: id,
    otpauth_uri: createOTP(raw).url('FesPay', actor.account.email),
    expires_at: expires.toISOString(),
  };
}
export async function confirmEnrollment(
  db: PoolClient,
  actor: Actor,
  secret: string,
  body: unknown,
) {
  const input = parse(z.strictObject({ enrollment_id: z.uuid(), code }), body);
  requireRecent(actor);
  const p = (
    await db.query(
      'SELECT secret FROM auth.factor_enrollments WHERE id=$1 AND account_id=$2 AND session_ref=$3 AND expires_at>clock_timestamp() FOR UPDATE',
      [input.enrollment_id, actor.accountId, actor.privateId],
    )
  ).rows[0];
  if (!p) throw new ApiError('AUTH_FLOW_UNAVAILABLE', 404);
  const limited = await attempt(db, 'factor:' + actor.accountId, 5, 300000, 900000);
  if (limited) return limited;
  const step = await matchedStep(
    await symmetricDecrypt({ key: secret, data: p.secret }),
    input.code,
    actor.now,
    0,
  );
  if (!step) return new ApiError('AUTH_INVALID', 401);
  const id = randomUUID(),
    issued = newCodes(secret, actor.accountId);
  await db.query(
    `INSERT INTO auth."twoFactor"(id,"userId",secret,"backupCodes",verified) VALUES($1,$2,$3,$4,true)`,
    [id, actor.userId, p.secret, await symmetricEncrypt({ key: secret, data: '[]' })],
  );
  await db.query(
    'INSERT INTO auth.factor_state(factor_id,last_step,recovery_hashes) VALUES($1,$2,$3)',
    [id, step, issued.hashes],
  );
  await db.query('UPDATE auth."user" SET "twoFactorEnabled"=true WHERE id=$1', [actor.userId]);
  await db.query('DELETE FROM auth.factor_enrollments WHERE account_id=$1', [actor.accountId]);
  await clearAttempts(db, actor.accountId);
  return { codes: issued.codes, issued_at: new Date(actor.now).toISOString() };
}
export async function verifyBusiness(
  db: PoolClient,
  actor: Actor,
  secret: string,
  body: unknown,
  method: 'TOTP' | 'RECOVERY_CODE',
) {
  const proof =
    method === 'TOTP'
      ? { method, ...parse(z.strictObject({ code }), body) }
      : { method, ...parse(z.strictObject({ recovery_code: recovery }), body) };
  const denied = await verifyFactor(db, secret, actor.accountId, actor.userId, proof);
  if (denied) return denied;
  const now = new Date(actor.now);
  await db.query(
    'UPDATE public.auth_contexts SET business_mfa_verified_at=$2,privileged_mfa_verified_at=$2,last_business_activity_at=$2 WHERE id=$1',
    [actor.publicId, now],
  );
  return {
    totp_enrolled: true,
    business_verified_until: new Date(actor.now + 28800000).toISOString(),
    idle_expires_at: new Date(actor.now + 1800000).toISOString(),
    verified_at: now.toISOString(),
  };
}
export async function manageFactor(
  db: PoolClient,
  actor: Actor,
  secret: string,
  body: unknown,
  disable: boolean,
) {
  const input = parse(
    z.strictObject({ proof: proofSchema, current_password: passwordInput.optional() }),
    body,
  );
  const denied =
    (await enrollmentAuthority(db, actor, input.current_password)) ??
    (await verifyFactor(db, secret, actor.accountId, actor.userId, input.proof));
  if (denied) return denied;
  if (disable) {
    await db.query('DELETE FROM auth."twoFactor" WHERE "userId"=$1', [actor.userId]);
    await db.query('UPDATE auth."user" SET "twoFactorEnabled"=false WHERE id=$1', [actor.userId]);
    await db.query(
      'UPDATE public.auth_contexts SET business_mfa_verified_at=NULL,privileged_mfa_verified_at=NULL,last_business_activity_at=NULL WHERE account_id=$1',
      [actor.accountId],
    );
    await db.query('DELETE FROM auth.login_challenges WHERE account_id=$1', [actor.accountId]);
    return { accepted: true, checked_at: new Date(actor.now).toISOString() };
  }
  const issued = newCodes(secret, actor.accountId);
  await db.query(
    'UPDATE auth.factor_state s SET recovery_hashes=$2 FROM auth."twoFactor" f WHERE f.id=s.factor_id AND f."userId"=$1',
    [actor.userId, issued.hashes],
  );
  return { codes: issued.codes, issued_at: new Date(actor.now).toISOString() };
}
