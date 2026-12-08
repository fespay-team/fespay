import type { Pool, PoolClient } from 'pg';

export function financialSettings(window: { starts_at: string; ends_at: string }) {
  const contact = { https_url: 'https://example.test/refunds' };
  return {
    charge_window: window, payment_window: window, transfer_window: window,
    transfer_enabled: false, cash_refund_enabled: true,
    cash_refund_window: window, cash_refund_location: '受付', cash_refund_contact: contact,
    settlement_cash_refund_window: window, settlement_cash_refund_location: '本部',
    settlement_cash_refund_contact: contact, expiration_at: null, expiration_terms: '',
  };
}

export async function insertFinancialPolicy(
  db: Pool | PoolClient, eventId: string, actorId: string, version: number, settings: object,
) {
  await db.query(
    `INSERT INTO public.event_financial_policy_versions (event_id, version, conditions, recorded_by, reason)
     VALUES ($1, $2, public.financial_policy_snapshot($3::jsonb), $4, 'テストの条件版')`,
    [eventId, version, JSON.stringify(settings), actorId],
  );
}
