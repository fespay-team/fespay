import nodemailer from 'nodemailer';
import type { Pool } from 'pg';
import { inTransaction } from './auth-db.js';
import { mailToken } from './email-actions.js';
import type { Config } from './config.js';

export type DeliverMail = (message: { to: string; subject: string; text: string }) => Promise<void>;

export function smtpDelivery(url: string, from: string): DeliverMail {
  const transport = nodemailer.createTransport(url);
  return async (message) => {
    await transport.sendMail({ from, ...message, disableFileAccess: true, disableUrlAccess: true });
  };
}

// A lost SMTP acknowledgement may redeliver the same single-use link.
export async function deliverNextMail(pool: Pool, config: Config, deliver: DeliverMail) {
  const job = await inTransaction(pool, async (db) => {
    const selected = (
      await db.query(`SELECT o.id FROM public.outbox o WHERE o.event_type IN
        ('EMAIL_VERIFICATION_REQUESTED','PASSWORD_RESET_REQUESTED','EMAIL_CHANGE_REQUESTED','EMAIL_CHANGED_NOTIFICATION') AND
        ((o.status='PENDING' AND o.next_retry_at<=clock_timestamp()) OR (o.status='LEASED' AND o.lease_until<=clock_timestamp()))
        ORDER BY o.next_retry_at,o.id LIMIT 1 FOR UPDATE SKIP LOCKED`)
    ).rows[0];
    if (!selected) return null;
    const claimed = (
      await db.query(
        `UPDATE public.outbox SET status='LEASED',lease_version=lease_version+1,
      lease_until=clock_timestamp()+interval '2 minutes' WHERE id=$1 RETURNING lease_version`,
        [selected.id],
      )
    ).rows[0];
    const action = (
      await db.query(
        `SELECT m.* FROM auth.mail_actions m JOIN public.accounts a ON a.id=m.account_id
      JOIN auth."user" u ON u.id=a.auth_user_ref JOIN public.account_profiles p ON p.account_id=a.id AND p.email=u.email
      WHERE m.job_id=$1 AND m.consumed_at IS NULL AND m.expires_at>clock_timestamp() AND a.status='ACTIVE'
      AND (m.purpose='NOTICE' OR m.email=u.email)
      AND (m.purpose<>'VERIFY' OR NOT u."emailVerified")`,
        [selected.id],
      )
    ).rows[0];
    return { id: selected.id, lease: claimed.lease_version, action };
  });
  if (!job) return false;
  try {
    if (job.action?.purpose === 'NOTICE') {
      await deliver({
        to: job.action.email,
        subject: 'FesPay ログインメール変更のお知らせ',
        text: 'FesPay のログインメールアドレスが変更されました。',
      });
    } else if (job.action) {
      const verify = job.action.purpose === 'VERIFY';
      const change = job.action.purpose === 'CHANGE';
      const path = change
        ? '/account/confirm-email'
        : verify
          ? '/auth/verify-email'
          : '/auth/reset-password';
      const link = new URL(path, config.origin);
      link.hash = new URLSearchParams({ token: mailToken(config.secret, job.action) }).toString();
      await deliver({
        to: change ? job.action.new_email : job.action.email,
        subject: change
          ? 'FesPay 新しいメールアドレスの確認'
          : verify
            ? 'FesPay メールアドレスの確認'
            : 'FesPay パスワード再設定',
        text:
          (change
            ? '新しいメールアドレスを確認してください。'
            : verify
              ? 'メールアドレスを確認してください。'
              : 'パスワードを再設定してください。') +
          '\n' +
          link.href,
      });
    }
    await pool.query(
      `UPDATE public.outbox SET status='DELIVERED',processed_at=clock_timestamp(),lease_until=NULL
        WHERE id=$1 AND lease_version=$2`,
      [job.id, job.lease],
    );
  } catch {
    await pool.query(
      `UPDATE public.outbox SET status='PENDING',retry_count=retry_count+1,lease_until=NULL,
        next_retry_at=clock_timestamp()+least(3600,30*(retry_count+1))*interval '1 second'
        WHERE id=$1 AND lease_version=$2`,
      [job.id, job.lease],
    );
  }
  return true;
}

export function startMailWorker(pool: Pool, config: Config, deliver: DeliverMail) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function tick() {
    let more = false;
    try {
      more = await deliverNextMail(pool, config, deliver);
    } catch {
      console.error('Authentication mail worker unavailable');
    }
    if (!stopped) timer = setTimeout(tick, more ? 0 : 2000);
  }
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
