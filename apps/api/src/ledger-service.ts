import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

export type LedgerAccountCode =
  | 'WALLET_AVAILABLE'
  | 'WALLET_HELD'
  | 'WALLET_REFUND_ONLY'
  | 'EVENT_CASH'
  | 'SHOP_SALES'
  | 'EXPIRED_VALUE';

export type LedgerEntryInput = {
  accountCode: LedgerAccountCode;
  walletId: string | null;
  shopId: string | null;
  amount: string;
};

export async function appendEntries(
  client: PoolClient,
  eventId: string,
  transactionId: string,
  entries: readonly [LedgerEntryInput, ...LedgerEntryInput[]],
): Promise<void> {
  const values: unknown[] = [];
  const rows = entries.map((entry) => {
    const offset = values.length;
    values.push(
      randomUUID(),
      eventId,
      transactionId,
      entry.accountCode,
      entry.walletId,
      entry.shopId,
      entry.amount,
    );
    return `($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4},$${offset + 5},$${offset + 6},$${offset + 7})`;
  });

  await client.query(
    `INSERT INTO public.ledger_entries
       (id,event_id,transaction_id,account_code,wallet_id,shop_id,amount)
     VALUES ${rows.join(',')}`,
    values,
  );
}
