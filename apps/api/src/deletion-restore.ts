import { z } from 'zod';
import type { Pool } from 'pg';
import { inTransaction } from './auth-db.js';
import { purgeNextProfile, revokeAccountAccess } from './account-deletion.js';

const entry = z
  .strictObject({
    account_id: z.uuid(),
    requested_at: z.iso.datetime(),
    profile_due_at: z.iso.datetime(),
  })
  .refine((e) => Date.parse(e.requested_at) <= Date.parse(e.profile_due_at));
export async function exportDeletionJournal(pool: Pool) {
  const { rows } = await pool.query(
    'SELECT account_id,requested_at,profile_due_at FROM public.account_deletions ORDER BY account_id',
  );
  return rows.map((r) => ({
    account_id: r.account_id,
    requested_at: r.requested_at.toISOString(),
    profile_due_at: r.profile_due_at.toISOString(),
  }));
}
// Called offline after restoring the database and current legal holds. No provider secret is exported.
export async function replayDeletionJournal(pool: Pool, input: unknown) {
  const entries = z.array(entry).parse(input);
  await inTransaction(pool, async (db) => {
    for (const record of entries) {
      const { account_id, requested_at, profile_due_at } = record;
      const row = (
        await db.query('SELECT auth_user_ref,status FROM public.accounts WHERE id=$1 FOR UPDATE', [
          account_id,
        ])
      ).rows[0];
      if (!row || row.status === 'DELETED') continue;
      await db.query(
        `INSERT INTO public.account_deletions(account_id,requested_at,profile_due_at) VALUES($1,$2,$3)
        ON CONFLICT (account_id) DO UPDATE SET requested_at=least(account_deletions.requested_at,excluded.requested_at),profile_due_at=least(account_deletions.profile_due_at,excluded.profile_due_at)`,
        [account_id, requested_at, profile_due_at],
      );
      await db.query(
        `UPDATE public.accounts SET status='DELETION_PENDING',delete_after=(SELECT profile_due_at FROM public.account_deletions WHERE account_id=$1),version=version+1,updated_at=clock_timestamp() WHERE id=$1 AND status<>'DELETION_PENDING'`,
        [account_id],
      );
      await revokeAccountAccess(db, account_id, row.auth_user_ref);
    }
  });
  while (await purgeNextProfile(pool)) {
    /* Consume due records before reopening the restored service. */
  }
}
