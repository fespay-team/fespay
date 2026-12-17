import type { AmountPaymentRequest, PaymentResult, PaymentTransaction, RegisterContext, RegisterScope, ResolvedPaymentB } from './contracts';
export const positiveMoney = (v: unknown): v is string => typeof v === 'string' && /^[1-9][0-9]{0,29}$/.test(v);
export const version = (v: unknown): v is string => typeof v === 'string' && /^[1-9][0-9]*$/.test(v);
export const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const date = (v: unknown) => typeof v === 'string' && /Z$/.test(v) && Number.isFinite(Date.parse(v));
export function hasRegisterGrant(c: RegisterContext, s: RegisterScope) {
  return c.grants.some(g => g.active && g.account_id === s.actorId && g.event_id === s.eventId &&
    g.scope.role !== 'EVENT_OPERATOR' && g.scope.shop_id === s.shopId &&
    g.scope.permissions.includes('CREATE_PAYMENT_REQUEST') && g.scope.register_ids?.includes(s.registerId));
}
export function contextProblem(c: RegisterContext, s: RegisterScope, mutation = false, serverNow?: number): string | undefined {
  if (c.event.event_id !== s.eventId || c.shop.event_id !== s.eventId || c.shop.shop_id !== s.shopId ||
    c.register.event_id !== s.eventId || c.register.shop_id !== s.shopId || c.register.register_id !== s.registerId || !c.register.active || !hasRegisterGrant(c, s)) return '現在の会計権限・店舗・有効なレジ割当を確認できません。';
  if (!mutation) return;
  if (!c.stopsKnown) return '停止情報を取得できません。新規操作を停止しています。';
  if (c.stopped) return 'サービス・イベント・店舗の停止中です。既存結果の照会を続けてください。';
  if (c.event.lifecycle !== 'RUNNING') return c.event.lifecycle === 'PUBLISHED' ? '販売開始を確認できないためfixtureで暫定停止しています。' : '現在のイベント状態では新規決済できません。';
  if (c.shop.status !== 'OPEN' || !c.shop.accepting_new_payments) return '店舗は新規決済を受け付けていません。';
  if (!c.shop.features.payment_b || !c.shop.features.amount_input || c.features.payment_b === 'PROHIBITED' || c.features.amount_input === 'PROHIBITED' || c.features.products === 'REQUIRED' || c.features.inventory === 'REQUIRED') return '現在の機能条件ではB方式の金額入力を利用できません。';
  const w = c.event.public_policy.payment_window;
  if (!date(w.starts_at) || !date(w.ends_at) || Date.parse(w.starts_at) >= Date.parse(w.ends_at)) return '支払期間を確認できません。';
  if (serverNow !== undefined && !(Date.parse(w.starts_at) <= serverNow && serverNow < Date.parse(w.ends_at))) return '支払期間外です。';
}
export function verifyPreview(value: ResolvedPaymentB, s: RegisterScope) {
  if (!value || Object.keys(value).some(k=>!['purpose','event_id','subject','expires_at'].includes(k)) || value.purpose !== 'PAYMENT_B' || value.event_id !== s.eventId || !date(value.expires_at) || !uuid(value.subject?.account_id) || typeof value.subject.display_name!=='string' || !value.subject.display_name || value.subject.display_name.length>40 || typeof value.subject.verification_code!=='string' || !value.subject.verification_code || value.subject.verification_code.length>40 || Object.keys(value.subject).some(k=>!['account_id','display_name','verification_code'].includes(k))) throw new Error('支払対象の照合応答が不正です。');
  return structuredClone(value);
}
export function verifyPayment(value: AmountPaymentRequest, s: RegisterScope, id?: string) {
  if (!value || Object.keys(value).some(k=>!['payment_request_id','event_id','shop_id','register_id','mode','basis','amount','currency','content_version','version','status','payer_account_id','approval_expires_at','transaction_id','created_at','checked_at'].includes(k)) || !uuid(value.payment_request_id) || (id && value.payment_request_id !== id) || value.event_id !== s.eventId || value.shop_id !== s.shopId ||
    value.register_id !== s.registerId || value.mode !== 'B' || value.basis !== 'AMOUNT' || value.currency !== 'JPY' || !positiveMoney(value.amount) ||
    !version(value.version) || !version(value.content_version) || !uuid(value.payer_account_id) || !date(value.created_at) || !date(value.checked_at) || !date(value.approval_expires_at) ||
    !['AWAITING_APPROVAL','SUCCEEDED','DECLINED','CANCELLED','EXPIRED'].includes(value.status) ||
    ['lines','order_id','reservation_expires_at'].some(k => k in value) || (value.status === 'SUCCEEDED' ? !uuid(value.transaction_id) : value.transaction_id !== undefined)) throw new Error('会計の対象・金額・版・状態を確認できません。');
  return structuredClone(value);
}
export function verifyTransaction(t: PaymentTransaction, p: AmountPaymentRequest) {
  if (p.status !== 'SUCCEEDED' || t.transaction_id !== p.transaction_id || t.event_id !== p.event_id || t.type !== 'PAYMENT' || t.status !== 'SUCCEEDED' || t.amount !== p.amount || t.currency !== 'JPY' || !date(t.occurred_at)) throw new Error('会計と成立取引が一致しません。');
  return structuredClone(t);
}
export const terminal = (p?: AmountPaymentRequest) => !!p && p.status !== 'AWAITING_APPROVAL';
export function verifyResult(r:PaymentResult,s:RegisterScope):PaymentResult {
  if(!r||!date(r.checked_at))throw new Error('要求結果の確認時刻が不正です。');
  if(r.status==='SUCCEEDED'){
    if(Object.keys(r).some(k=>!['status','resource','checked_at'].includes(k))||!r.resource||r.resource.resource_type!=='payment_request'||!uuid(r.resource.resource_id)||r.resource.query_path!==`/v1/events/${s.eventId}/payment-requests/${r.resource.resource_id}`||Object.keys(r.resource).some(k=>!['resource_type','resource_id','query_path','version','status'].includes(k))||r.resource.version!==undefined&&!version(r.resource.version))throw new Error('元要求の対象参照が不正です。');
  }else if(r.status==='REJECTED'){
    if(Object.keys(r).some(k=>!['status','rejection','checked_at'].includes(k))||!r.rejection||typeof r.rejection.code!=='string'||!r.rejection.code||typeof r.rejection.message!=='string'||!r.rejection.message)throw new Error('最終拒否を確認できません。');
  }else if(!['PENDING','UNKNOWN'].includes(r.status)||Object.keys(r).some(k=>!['status','checked_at'].includes(k)))throw new Error('未確認結果の応答が不正です。');
  return structuredClone(r);
}
export function canonical(value: unknown): string {
  const order = (v: unknown): unknown => Array.isArray(v) ? v.map(order) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,x]) => [k,order(x)])) : v;
  return JSON.stringify(order(value));
}
