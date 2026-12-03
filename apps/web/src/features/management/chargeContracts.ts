import type { Page, Version } from './contracts';

/** M04 wire DTOs from the adopted OpenAPI. UI/cash observations live in chargeState. */
export interface ParticipantPreview { account_id: string; display_name: string; verification_code: string }
export interface ResolvedIdentityQr {
  purpose: 'RECEPTION_IDENTITY'; event_id: string; subject: ParticipantPreview; expires_at: string;
}
export interface PrepareCharge { identity_token: string; amount: string }
export interface CompleteCharge { expected_version: Version; amount: string; cash_received_confirmed: true; resolution_case_id?: string }
export interface CancelCharge { expected_version: Version; cash_not_received_confirmed: true; reason: string }
interface ChargeBase {
  charge_id: string; event_id: string; target: ParticipantPreview; assigned_operator_account_id: string;
  amount: string; currency: 'JPY'; version: Version; created_at: string; checked_at: string;
}
export type Charge = ChargeBase & (
  | { status: 'PREPARED'; transaction_id?: never; cash_received_confirmed?: never; cash_returned_confirmed?: never }
  | { status: 'SUCCEEDED'; transaction_id: string; cash_received_confirmed: true; cash_returned_confirmed?: never }
  | { status: 'CANCELLED'; transaction_id?: never; cash_received_confirmed?: true; cash_returned_confirmed?: true }
  | { status: 'INVESTIGATING'; case_id: string; cash_received_confirmed?: true; transaction_id?: string }
);
export interface ChargeTransaction {
  transaction_id: string; event_id: string; type: 'CHARGE'; status: 'SUCCEEDED'; amount: string; currency: 'JPY'; occurred_at: string;
}
export type ChargeOperation = 'prepareCharge' | 'completeCharge' | 'cancelUnreceivedCharge';
export type ChargeBody = PrepareCharge | CompleteCharge | CancelCharge;
export type ChargeResult =
  | { status: 'SUCCEEDED'; resource: { resource_type: 'charge'; resource_id: string; query_path: string; version?: Version; status?: string }; transaction?: never; checked_at: string }
  | { status: 'SUCCEEDED'; transaction: ChargeTransaction; resource?: never; checked_at: string }
  | { status: 'REJECTED'; rejection: { code: string; message: string }; checked_at: string }
  | { status: 'PENDING' | 'UNKNOWN'; checked_at: string };
export interface ChargeAdapter {
  resolveQrToken(body: { event_id: string; purpose: 'RECEPTION_IDENTITY'; token: string }): Promise<ResolvedIdentityQr>;
  prepareCharge(eventId: string, body: PrepareCharge, key: string): Promise<Charge>;
  completeCharge(eventId: string, chargeId: string, body: CompleteCharge, key: string): Promise<Charge>;
  cancelUnreceivedCharge(eventId: string, chargeId: string, body: CancelCharge, key: string): Promise<Charge>;
  getCharge(eventId: string, chargeId: string): Promise<Charge>;
  getMyTransactionResultByKey(eventId: string, operation: ChargeOperation, key: string): Promise<ChargeResult>;
  listCharges(eventId: string, query: { scope: 'ASSIGNED'; cursor?: string; limit?: number }): Promise<Page<Charge>>;
  getTransaction(eventId: string, transactionId: string): Promise<ChargeTransaction>;
}
