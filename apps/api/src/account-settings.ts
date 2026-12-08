import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { attempt, parse } from './auth-db.js';
import { ApiError } from './http-input.js';
import { newPassword } from './email-registration.js';
import { mailToken } from './email-actions.js';
import { passwordInput } from './login.js';
import { reauthPassword, requireRecent } from './mfa.js';
import { passwordHasher } from './password.js';
import type { Actor } from './session-api.js';

export async function renameAccount(db: PoolClient, actor: Actor, body: unknown) {
  const input = parse(
    z.strictObject({
      expected_version: z.string().regex(/^[1-9][0-9]*$/),
      display_name: z
        .string()
        .regex(/^[^\x00-\x1f\x7f]+$/u)
        .refine((n) => [...n].length <= 40),
    }),
    body,
  );
  if (actor.account.version !== input.expected_version) throw new ApiError('VERSION_CONFLICT', 409);
  await db.query('UPDATE auth."user" SET name=$2,"updatedAt"=clock_timestamp() WHERE id=$1', [
    actor.userId,
    input.display_name,
  ]);
  await db.query(
    'UPDATE public.account_profiles SET display_name=$2,version=version+1,updated_at=clock_timestamp() WHERE account_id=$1',
    [actor.accountId, input.display_name],
  );
  const {
    rows: [row],
  } = await db.query(
    'UPDATE public.accounts SET version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING version::text',
    [actor.accountId],
  );
  return { ...actor.account, display_name: input.display_name, version: row.version };
}
async function queueChangeMail(
  db: PoolClient,
  actor: Actor,
  address: string,
  purpose: 'CHANGE' | 'NOTICE',
) {
  const job = randomUUID();
  const event = purpose === 'CHANGE' ? 'EMAIL_CHANGE_REQUESTED' : 'EMAIL_CHANGED_NOTIFICATION';
  await db.query(
    "INSERT INTO public.outbox(id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,'ACCOUNT',$2,$3,'{}')",
    [job, actor.accountId, event],
  );
  await db.query(
    `INSERT INTO auth.mail_actions(job_id,account_id,purpose,email,new_email,expires_at)
    VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '24 hours')`,
    [job, actor.accountId, purpose, actor.account.email, address],
  );
}
export async function requestEmailChange(db: PoolClient, actor: Actor, body: unknown) {
  requireRecent(actor);
  const address = parse(
    z.strictObject({ new_email: z.email().max(254) }),
    body,
  ).new_email.toLowerCase();
  const limited = await attempt(db, 'email-change:' + actor.accountId, 5, 3600000, 0, 60000);
  if (limited) return limited;
  await db.query(
    "UPDATE auth.mail_actions SET consumed_at=clock_timestamp() WHERE account_id=$1 AND purpose='CHANGE' AND consumed_at IS NULL",
    [actor.accountId],
  );
  if (
    address !== actor.account.email.toLowerCase() &&
    !(
      await db.query(
        'SELECT 1 FROM public.account_profiles WHERE email=$1 UNION ALL SELECT 1 FROM auth."user" WHERE lower(email)=$1',
        [address],
      )
    ).rowCount
  ) {
    await queueChangeMail(db, actor, address, 'CHANGE');
  }
  return { accepted: true, checked_at: new Date(actor.now).toISOString() };
}
async function invalidateLogins(db: PoolClient, actor: Actor) {
  await db.query(
    'UPDATE public.auth_contexts SET revoked_at=clock_timestamp(),version=version+1 WHERE account_id=$1 AND revoked_at IS NULL',
    [actor.accountId],
  );
  await db.query('DELETE FROM auth.login_challenges WHERE account_id=$1', [actor.accountId]);
  await db.query('DELETE FROM auth.session WHERE "userId"=$1', [actor.userId]);
  await db.query(
    "UPDATE auth.mail_actions SET consumed_at=clock_timestamp() WHERE account_id=$1 AND purpose<>'NOTICE' AND consumed_at IS NULL",
    [actor.accountId],
  );
}
export async function confirmEmailChange(
  db: PoolClient,
  actor: Actor,
  secret: string,
  body: unknown,
) {
  requireRecent(actor);
  const { token } = parse(z.strictObject({ token: z.string().min(1).max(1024) }), body);
  const invalid = () => new ApiError('AUTH_INVALID', 401);
  const id = token.split('.')[0];
  if (!z.uuid().safeParse(id).success || !/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(token))
    throw invalid();
  const {
    rows: [job],
  } = await db.query(
    "SELECT *,expires_at<=clock_timestamp() AS expired FROM auth.mail_actions WHERE account_id=$1 AND job_id=$2 AND purpose='CHANGE' FOR UPDATE",
    [actor.accountId, id],
  );
  if (!job || !timingSafeEqual(Buffer.from(token), Buffer.from(mailToken(secret, job))))
    throw invalid();
  if (job.consumed_at) throw new ApiError('TOKEN_CONSUMED', 409);
  if (job.expired) throw new ApiError('TOKEN_EXPIRED', 409);
  if (job.email !== actor.account.email) throw invalid();
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,13))', [job.new_email]);
  if (
    (
      await db.query(
        'SELECT 1 FROM public.account_profiles WHERE email=$1 UNION ALL SELECT 1 FROM auth."user" WHERE lower(email)=$1',
        [job.new_email],
      )
    ).rowCount
  )
    throw new ApiError('IDENTITY_ALREADY_LINKED', 409);
  await db.query(
    'UPDATE auth."user" SET email=$2,"emailVerified"=true,"updatedAt"=clock_timestamp() WHERE id=$1',
    [actor.userId, job.new_email],
  );
  await db.query(
    'UPDATE public.account_profiles SET email=$2,email_verified_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1 WHERE account_id=$1',
    [actor.accountId, job.new_email],
  );
  const {
    rows: [row],
  } = await db.query(
    'UPDATE public.accounts SET version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING version::text',
    [actor.accountId],
  );
  await invalidateLogins(db, actor);
  await queueChangeMail(db, actor, job.new_email, 'NOTICE');
  return { ...actor.account, email: job.new_email, email_verified: true, version: row.version };
}
export async function changePassword(db: PoolClient, actor: Actor, body: unknown) {
  requireRecent(actor);
  const input = parse(
    z.strictObject({ current_password: passwordInput, new_password: newPassword }),
    body,
  );
  const proof = await reauthPassword(db, actor, { password: input.current_password });
  if (proof instanceof ApiError) return proof;
  await db.query(
    `UPDATE auth.account SET password=$2,"updatedAt"=clock_timestamp() WHERE "userId"=$1 AND "providerId"='credential' AND "accountId"=$1`,
    [actor.userId, await passwordHasher.hash(input.new_password)],
  );
  await invalidateLogins(db, actor);
  return { accepted: true, checked_at: new Date(actor.now).toISOString() };
}
