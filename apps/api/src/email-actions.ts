import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { inTransaction, keyed, parse, attempt } from './auth-db.js';
import { ApiError } from './http-input.js';
import { newPassword } from './email-registration.js';
import { passwordHasher } from './password.js';

export type MailPurpose = 'VERIFY' | 'RESET';
export const mailEvent = (purpose: MailPurpose) =>
  purpose === 'VERIFY' ? 'EMAIL_VERIFICATION_REQUESTED' : 'PASSWORD_RESET_REQUESTED';
export function mailToken(
  secret: string,
  job: {
    job_id: string;
    purpose: MailPurpose | 'CHANGE';
    email: string;
    new_email?: string;
    expires_at: Date;
  },
) {
  return (
    job.job_id +
    '.' +
    keyed(
      secret,
      'mail-v1',
      job.purpose,
      job.job_id,
      job.email,
      job.expires_at.toISOString(),
      ...(job.purpose === 'CHANGE' ? [job.new_email!] : []),
    )
  );
}

export async function requestMail(pool: Pool, secret: string, purpose: MailPurpose, body: unknown) {
  const email = parse(z.strictObject({ email: z.email().max(254) }), body).email.toLowerCase();
  await inTransaction(pool, async (db) => {
    // Suppress excessive requests for both known and unknown addresses with the same acknowledgement.
    if (await attempt(db, keyed(secret, 'mail-limit', purpose, email), 5, 3600000, 0, 60000))
      return;
    const account = (
      await db.query(
        `SELECT a.id,u."emailVerified" AS verified FROM auth."user" u
      JOIN public.accounts a ON a.auth_user_ref=u.id JOIN public.account_profiles p ON p.account_id=a.id
      WHERE u.email=$1 AND p.email=$1 AND a.status='ACTIVE' AND EXISTS(
        SELECT 1 FROM auth.account c WHERE c."userId"=u.id AND c."providerId"='credential')
      FOR UPDATE OF a`,
        [email],
      )
    ).rows[0];
    if (!account || (purpose === 'VERIFY' && account.verified)) return;
    const event = mailEvent(purpose);
    const recent = (
      await db.query(
        `SELECT count(*)::int AS n, coalesce(max(created_at)>clock_timestamp()-interval '1 minute',false) AS soon
        FROM public.outbox WHERE aggregate_id=$1 AND event_type=$2 AND created_at>clock_timestamp()-interval '1 hour'`,
        [account.id, event],
      )
    ).rows[0];
    if (recent.soon || recent.n >= 5) return;
    const id = randomUUID();
    await db.query(
      "INSERT INTO public.outbox(id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,'ACCOUNT',$2,$3,'{}')",
      [id, account.id, event],
    );
    await db.query(
      `INSERT INTO auth.mail_actions(job_id,account_id,purpose,email,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()+$5::interval)`,
      [id, account.id, purpose, email, purpose === 'VERIFY' ? '24 hours' : '30 minutes'],
    );
  });
}

export async function consumeMail(pool: Pool, secret: string, purpose: MailPurpose, body: unknown) {
  const tokenSchema = z.string().min(1).max(1024);
  const input =
    purpose === 'VERIFY'
      ? parse(z.strictObject({ token: tokenSchema }), body)
      : parse(z.strictObject({ token: tokenSchema, new_password: newPassword }), body);
  const invalid = () => new ApiError('AUTH_INVALID', 401);
  if (
    !/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(input.token) ||
    !z.uuid().safeParse(input.token.slice(0, 36)).success
  )
    throw invalid();
  await inTransaction(pool, async (db) => {
    const id = input.token.slice(0, 36);
    const a = (
      await db.query(
        `SELECT a.id,a.auth_user_ref FROM public.accounts a JOIN auth.mail_actions m ON m.account_id=a.id
      WHERE m.job_id=$1 AND a.status='ACTIVE' FOR UPDATE OF a`,
        [id],
      )
    ).rows[0];
    if (!a) throw invalid();
    const job = (
      await db.query(
        `SELECT m.*,m.expires_at<=clock_timestamp() AS expired FROM auth.mail_actions m
      JOIN auth."user" u ON u.id=$2 AND u.email=m.email JOIN public.account_profiles p ON p.account_id=m.account_id AND p.email=m.email
      WHERE m.job_id=$1 AND m.purpose=$3 FOR UPDATE OF m`,
        [id, a.auth_user_ref, purpose],
      )
    ).rows[0];
    if (!job || !timingSafeEqual(Buffer.from(input.token), Buffer.from(mailToken(secret, job))))
      throw invalid();
    if (job.consumed_at) throw new ApiError('TOKEN_CONSUMED', 409);
    if (job.expired) throw new ApiError('TOKEN_EXPIRED', 409);
    if ('new_password' in input && typeof input.new_password === 'string') {
      const changed = await db.query(
        `UPDATE auth.account SET password=$2,"updatedAt"=clock_timestamp()
        WHERE "userId"=$1 AND "providerId"='credential' AND "accountId"=$1`,
        [a.auth_user_ref, await passwordHasher.hash(input.new_password)],
      );
      if (changed.rowCount !== 1) throw invalid();
      await db.query(
        'UPDATE public.auth_contexts SET revoked_at=clock_timestamp(),version=version+1 WHERE account_id=$1 AND revoked_at IS NULL',
        [a.id],
      );
      await db.query('DELETE FROM auth.login_challenges WHERE account_id=$1', [a.id]);
      await db.query('DELETE FROM auth.session WHERE "userId"=$1', [a.auth_user_ref]);
    } else {
      await db.query(
        'UPDATE auth."user" SET "emailVerified"=true,"updatedAt"=clock_timestamp() WHERE id=$1',
        [a.auth_user_ref],
      );
      await db.query(
        'UPDATE public.account_profiles SET email_verified_at=clock_timestamp(),version=version+1,updated_at=clock_timestamp() WHERE account_id=$1',
        [a.id],
      );
      await db.query(
        'UPDATE public.accounts SET version=version+1,updated_at=clock_timestamp() WHERE id=$1',
        [a.id],
      );
    }
    await db.query(
      'UPDATE auth.mail_actions SET consumed_at=clock_timestamp() WHERE account_id=$1 AND purpose=$2 AND consumed_at IS NULL',
      [a.id, purpose],
    );
    await db.query(
      "INSERT INTO public.audit(id,action,target_type,target_id) VALUES(gen_random_uuid(),$1,'ACCOUNT',$2)",
      [purpose === 'VERIFY' ? 'EMAIL_VERIFIED' : 'PASSWORD_RESET', a.id],
    );
  });
}
