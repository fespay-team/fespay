import type { EventGuide, FeaturePolicy, Grant, Page, Shop } from '../contracts';

export interface RegisterScope { actorId: string; eventId: string; shopId: string; registerId: string }
export interface Register { register_id: string; event_id: string; shop_id: string; name: string; active: boolean; version: string; checked_at: string }
/** Composite fixture context, never an additional wire DTO or authorization API. */
export interface RegisterContext { event: EventGuide; shop: Shop; register: Register; grants: Grant[]; features: FeaturePolicy; stopsKnown: boolean; stopped: boolean }
export interface RegisterAccess { authenticated: boolean; online: boolean; currentRevision: boolean }
export interface PayerPreview { account_id: string; display_name: string; verification_code: string }
export interface ResolvedPaymentB { purpose: 'PAYMENT_B'; event_id: string; subject: PayerPreview; expires_at: string }
export interface CreateAmountPayment { shop_id: string; register_id: string; mode: 'B'; basis: 'AMOUNT'; amount: string; payer_token: string }
export interface CancelPayment { expected_version: string; reason: string }
export type PaymentStatus = 'AWAITING_APPROVAL' | 'SUCCEEDED' | 'DECLINED' | 'CANCELLED' | 'EXPIRED';
export interface AmountPaymentRequest {
  payment_request_id: string; event_id: string; shop_id: string; register_id: string;
  mode: 'B'; basis: 'AMOUNT'; amount: string; currency: 'JPY'; content_version: string; version: string;
  status: PaymentStatus; payer_account_id: string; approval_expires_at: string;
  transaction_id?: string; created_at: string; checked_at: string;
}
export interface PaymentTransaction { transaction_id: string; event_id: string; type: 'PAYMENT'; status: 'SUCCEEDED'; amount: string; currency: 'JPY'; occurred_at: string }
export type RegisterOperation = 'createPaymentRequest' | 'cancelPaymentRequest';
export type PaymentResult =
  | { status: 'SUCCEEDED'; resource: { resource_type: 'payment_request'; resource_id: string; query_path: string; version?: string; status?: string }; checked_at: string }
  | { status: 'REJECTED'; rejection: { code: string; message: string }; checked_at: string }
  | { status: 'PENDING' | 'UNKNOWN'; checked_at: string };
export interface RegisterAdapter {
  /** Internal fixture composition from current committed sources. */
  context(): Promise<RegisterContext>;
  resolveQrToken(body: { event_id: string; purpose: 'PAYMENT_B'; token: string }): Promise<ResolvedPaymentB>;
  createPaymentRequest(eventId: string, body: CreateAmountPayment, key: string): Promise<AmountPaymentRequest>;
  getPaymentRequest(eventId: string, id: string): Promise<AmountPaymentRequest>;
  cancelPaymentRequest(eventId: string, id: string, body: CancelPayment, key: string): Promise<AmountPaymentRequest>;
  getMyTransactionResultByKey(eventId: string, operation: RegisterOperation, key: string): Promise<PaymentResult>;
  listPaymentRequests(eventId: string, query: { scope: 'SHOP'; shop_id: string; cursor?: string; limit?: number }): Promise<Page<AmountPaymentRequest>>;
  getTransaction(eventId: string, id: string): Promise<PaymentTransaction>;
  listTransactions(eventId: string, query: { scope: 'SHOP'; shop_id: string; cursor?: string; limit?: number }): Promise<Page<PaymentTransaction>>;
}
