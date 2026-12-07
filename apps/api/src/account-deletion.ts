import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { inTransaction, parse } from './auth-db.js';
import { ApiError } from './http-input.js';
import { requireRecent } from './mfa.js';
import type { Actor } from './session-api.js';

const checks = [
  [
    'WALLET',
    '残高・拘束額の精算を完了してください。',
    `SELECT id FROM wallets WHERE account_id=$1 AND (available_amount>0 OR held_amount>0 OR refund_only_amount>0)`,
  ],
  [
    'DISPUTE',
    '保全中の紛争を解決してください。',
    `SELECT d.id FROM dispute_preservations d JOIN wallets w ON w.id=d.wallet_id WHERE w.account_id=$1 AND d.active`,
  ],
  [
    'EVENT',
    '所有イベントの精算または引き継ぎを完了してください。',
    `SELECT id FROM events WHERE owner_account_id=$1 AND lifecycle<>'COMPLETED'`,
  ],
  [
    'PAYMENT_REQUEST',
    '未決の支払いを解決してください。',
    `SELECT id FROM payment_requests WHERE payer_account_id=$1 AND status IN ('CREATED','AWAITING_APPROVAL')`,
  ],
  [
    'TRANSFER',
    '保留中の送金を解決してください。',
    `SELECT id FROM transfer_requests WHERE $1 IN (sender_account_id,recipient_account_id) AND status='PREPARED'`,
  ],
  [
    'CASH_OPERATION',
    '現金受付の対応を完了してください。',
    `SELECT id FROM cash_operations WHERE $1 IN (account_id,operator_account_id) AND status IN ('PREPARED','HELD','CASH_HANDING','INVESTIGATING')`,
  ],
  [
    'CASH_CORRECTION',
    '現金訂正の返却または調査を完了してください。',
    `SELECT c.id FROM cash_corrections c JOIN cash_operations o ON o.id=c.cash_operation_id WHERE $1 IN (o.account_id,o.operator_account_id) AND c.cash_return_status IN ('PENDING_RETURN','INVESTIGATING')`,
  ],
  [
    'CASH_CASE',
    '未決の現金調査を解決してください。',
    `SELECT c.id FROM cash_cases c LEFT JOIN cash_corrections x ON x.id=c.correction_id LEFT JOIN cash_operations o ON o.id=coalesce(c.cash_operation_id,x.cash_operation_id) LEFT JOIN cash_reconciliations r ON r.id=c.reconciliation_id WHERE $1 IN (o.account_id,o.operator_account_id,r.operator_account_id) AND c.status<>'RESOLVED'`,
  ],
  [
    'ORDER',
    '未受取の注文または返金調査を解決してください。',
    `SELECT id FROM orders WHERE account_id=$1 AND (fulfillment_status IN ('ACCEPTED','PREPARING','READY') OR refund_status='INVESTIGATING')`,
  ],
  [
    'REFUND',
    '未決の返金を解決してください。',
    `SELECT r.id FROM refunds r WHERE r.status IN ('REQUESTED','INVESTIGATING') AND (r.requested_by=$1 OR EXISTS (SELECT 1 FROM ledger_entries l JOIN wallets w ON w.id=l.wallet_id WHERE l.transaction_id=r.original_transaction_id AND w.account_id=$1))`,
  ],
] as const;
export class AccountNotSettled extends ApiError {
  constructor(
    readonly blockers: {
      code: string;
      resource_type: string;
      resource_id: string;
      required_action: string;
    }[],
  ) {
    super('ACCOUNT_NOT_SETTLED', 409);
  }
}
export async function deletionBlockers(db: PoolClient, account: string) {
  const items: AccountNotSettled['blockers'] = [];
  for (const [type, action, sql] of checks) {
    const result = await db.query('SELECT id FROM (' + sql + ') AS pending ORDER BY id LIMIT $2', [
      account,
      100 - items.length,
    ]);
    for (const row of result.rows)
      items.push({
        code: type + '_UNRESOLVED',
        resource_type: type,
        resource_id: row.id,
        required_action: action,
      });
    if (items.length === 100) break;
  }
  return items;
}
export async function revokeAccountAccess(db: PoolClient, account: string, user: string | null) {
  await db.query(
    'UPDATE public.auth_contexts SET revoked_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1 WHERE account_id=$1 AND revoked_at IS NULL',
    [account],
  );
  await db.query('DELETE FROM auth.session WHERE "userId"=$1', [user]);
  await db.query('DELETE FROM auth.login_challenges WHERE account_id=$1', [account]);
  await db.query('DELETE FROM auth.mail_actions WHERE account_id=$1', [account]);
  await db.query('DELETE FROM auth."twoFactor" WHERE "userId"=$1', [user]);
  await db.query('DELETE FROM auth.account WHERE "userId"=$1', [user]);
  await db.query(
    'UPDATE public.tokens SET revoked_at=clock_timestamp(),token_hash=NULL WHERE subject_account_id=$1 AND revoked_at IS NULL',
    [account],
  );
  await db.query(
    'UPDATE public.grants SET active=false,updated_at=clock_timestamp(),version=version+1 WHERE account_id=$1 AND active',
    [account],
  );
}
export async function requestDeletion(db: PoolClient, actor: Actor, body: unknown) {
  parse(
    z.strictObject({ confirmed: z.literal(true), reason: z.string().min(1).max(1000).regex(/\S/) }),
    body,
  );
  requireRecent(actor);
  const blockers = await deletionBlockers(db, actor.accountId);
  if (blockers.length) throw new AccountNotSettled(blockers);
  const record = (
    await db.query(
      `INSERT INTO public.account_deletions(account_id,requested_at,profile_due_at)
    VALUES($1,clock_timestamp(),clock_timestamp()+interval '30 days') RETURNING *`,
      [actor.accountId],
    )
  ).rows[0];
  await db.query(
    `UPDATE public.accounts SET status='DELETION_PENDING',delete_after=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1`,
    [actor.accountId, record.profile_due_at],
  );
  await revokeAccountAccess(db, actor.accountId, actor.userId);
  return {
    account_id: actor.accountId,
    status: 'DELETION_PENDING',
    requested_at: record.requested_at.toISOString(),
    profile_deletion_due_at: record.profile_due_at.toISOString(),
  };
}
export async function purgeProfile(db: PoolClient, account: string, user: string | null) {
  await revokeAccountAccess(db, account, user);
  await db.query('DELETE FROM public.contact_email_verifications WHERE account_id=$1', [account]);
  await db.query(
    "DELETE FROM public.tokens WHERE subject_account_id=$1 AND purpose='CONTACT_EMAIL'",
    [account],
  );
  // Preserve grant/transaction history, while removing the retired address from invitation delivery data.
  await db.query(
    `UPDATE public.invitations SET target_email=NULL, token_hash=NULL, status=CASE WHEN status='ISSUED' THEN 'REVOKED' ELSE status END
    WHERE target_email=(SELECT email FROM public.account_profiles WHERE account_id=$1)`,
    [account],
  );
  await db.query('DELETE FROM public.account_profiles WHERE account_id=$1', [account]);
  await db.query('DELETE FROM auth."user" WHERE id=$1', [user]);
  await db.query(
    `UPDATE public.accounts SET status='DELETED',auth_user_ref=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=$1`,
    [account],
  );
  await db.query(
    'UPDATE public.account_deletions SET purged_at=coalesce(purged_at,clock_timestamp()) WHERE account_id=$1',
    [account],
  );
}
export async function purgeNextProfile(pool: Pool) {
  return inTransaction(pool, async (db) => {
    const row = (
      await db.query(`SELECT a.id,a.auth_user_ref FROM public.accounts a JOIN public.account_deletions j ON j.account_id=a.id
      WHERE a.status='DELETION_PENDING' AND j.purged_at IS NULL AND j.profile_due_at<=clock_timestamp()
      AND (j.review_after IS NULL OR j.review_after<=clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM public.profile_preservations h WHERE h.account_id=a.id AND h.released_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM public.dispute_preservations d JOIN public.wallets w ON w.id=d.wallet_id WHERE w.account_id=a.id AND d.active)
      ORDER BY j.profile_due_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED`)
    ).rows[0];
    if (!row) return false;
    const blockers = await deletionBlockers(db, row.id);
    if (blockers.length) {
      await db.query(
        "UPDATE public.account_deletions SET review_after=clock_timestamp()+interval '1 hour' WHERE account_id=$1",
        [row.id],
      );
      return true;
    }
    await purgeProfile(db, row.id, row.auth_user_ref);
    return true;
  });
}

export function startDeletionWorker(pool: Pool) {
  let stopped = false;
  let timer: NodeJS.Timeout;
  async function tick() {
    let more = false;
    try {
      await pool.query('DELETE FROM auth.preauth_retirements WHERE expires_at<=clock_timestamp()');
      more = await purgeNextProfile(pool);
    } catch {
      console.error('Account deletion worker unavailable');
    }
    if (!stopped) timer = setTimeout(tick, more ? 0 : 60000);
  }
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
