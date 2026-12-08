import type { Charge, ChargeResult } from './chargeContracts';
import type { DisplayAuthority } from './model';
import { currentGrants, ownsEvent } from './model';

/** Fixture/session input, NOT extra fields on any OpenAPI resource. */
export interface ChargeAccess {
  authority: DisplayAuthority; authenticated: boolean; businessMfa: boolean; online: boolean; currentRevision: boolean;
}
export const validChargeAmount = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value);
export const validChargeVersion = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
export function hasCashPermission(authority: DisplayAuthority, eventId: string, permission: 'CHARGE' | 'CORRECT_CASH') {
  return ownsEvent(authority, eventId) || currentGrants(authority, eventId).some(g => g.scope.role === 'EVENT_OPERATOR' && g.scope.permissions.includes(permission));
}
export function chargeAccessMessage(access: ChargeAccess, actorId: string, eventId: string, mutation = false, current = false): string | undefined {
  if (!access.authenticated || access.authority.accountId !== actorId) return '本人の認証を確認できません。同じ担当者でログイン後、元の要求を照会してください。';
  if (!hasCashPermission(access.authority, eventId, 'CHARGE') && !hasCashPermission(access.authority, eventId, 'CORRECT_CASH')) return '現在の受付照会権限がありません。要求を別の担当者へ流用しないでください。';
  if (!access.online) return '通信できません。現金の再受領・返却や新しい要求は行わず、復旧後に照会してください。';
  if (mutation && !access.businessMfa) return '業務追加認証が必要です。認証後も元の要求を確認してください。';
  if (current && !access.currentRevision) return '画面の更新が必要です。既存の結果照会を続け、現金処理中の強制再読込はしないでください。';
}
export function verifyCharge(charge: Charge, eventId: string, chargeId?: string): Charge {
  if (charge.event_id !== eventId || (chargeId !== undefined && charge.charge_id !== chargeId) || !text(charge.charge_id) ||
      !validChargeVersion(charge.version) || !validChargeAmount(charge.amount) || charge.currency !== 'JPY' ||
      !text(charge.assigned_operator_account_id) || !text(charge.target?.account_id) || !text(charge.target.display_name) || !text(charge.target.verification_code) || charge.target.verification_code.length > 40 ||
      !Number.isFinite(Date.parse(charge.created_at)) || !Number.isFinite(Date.parse(charge.checked_at))) throw new Error('チャージの対象・金額・版を確認できません。');
  if (charge.status === 'SUCCEEDED' && (!text(charge.transaction_id) || charge.cash_received_confirmed !== true)) throw new Error('成立結果を確認できません。');
  if (charge.status === 'INVESTIGATING' && !text(charge.case_id)) throw new Error('調査案件を確認できません。');
  if (('cash_received_confirmed' in charge && charge.cash_received_confirmed !== true) || ('cash_returned_confirmed' in charge && (charge.cash_returned_confirmed !== true || charge.status !== 'CANCELLED'))) throw new Error('現金事実の応答が不正です。');
  if (charge.status === 'PREPARED' && ('transaction_id' in charge || 'cash_received_confirmed' in charge)) throw new Error('準備状態の応答が不正です。');
  if (charge.status === 'CANCELLED' && ('transaction_id' in charge || (charge.cash_received_confirmed === true) !== (charge.cash_returned_confirmed === true))) throw new Error('取消と現金返却の応答が不正です。');
  if (!['PREPARED', 'SUCCEEDED', 'CANCELLED', 'INVESTIGATING'].includes(charge.status)) throw new Error('未対応のチャージ状態です。');
  return structuredClone(charge);
}
/** Canonical cancellation does not erase a conflicting physical receipt observed on this device. */
export const chargeCashConflict = (charge: Charge, cash: 'unreceived' | 'received' | 'unknown') =>
  cash === 'received' && charge.status === 'CANCELLED' && charge.cash_returned_confirmed !== true;
export function verifyChargeResult(result: ChargeResult): ChargeResult {
  if (!result || !Number.isFinite(Date.parse(result.checked_at))) throw new Error('結果照会の応答が不正です。');
  if (result.status === 'REJECTED') {
    if (!result.rejection || !text(result.rejection.code) || !text(result.rejection.message) || 'resource' in result || 'transaction' in result) throw new Error('最終拒否を確認できません。');
  } else if (result.status === 'SUCCEEDED') {
    if (('resource' in result) === ('transaction' in result)) throw new Error('成功結果の参照が不正です。');
    if (result.resource) {
      if (result.resource.resource_type !== 'charge' || !text(result.resource.resource_id) || !text(result.resource.query_path) || (result.resource.version !== undefined && !validChargeVersion(result.resource.version))) throw new Error('成功対象を確認できません。');
    } else if (!result.transaction || !text(result.transaction.transaction_id) || result.transaction.type !== 'CHARGE' || result.transaction.status !== 'SUCCEEDED' || result.transaction.currency !== 'JPY' || !validChargeAmount(result.transaction.amount) || !Number.isFinite(Date.parse(result.transaction.occurred_at))) throw new Error('成立取引を確認できません。');
  } else if (!['PENDING', 'UNKNOWN'].includes(result.status) || 'resource' in result || 'transaction' in result || 'rejection' in result) throw new Error('結果照会の状態が不正です。');
  return structuredClone(result);
}
export function retrySeconds(raw?: string | null): string {
  return typeof raw === 'string' && raw.length > 0 && !/[^0-9]/.test(raw) ? raw : '5';
}
export function chargeDeadline(seconds: string, now: number): number {
  const value = Number(seconds);
  return value <= Math.floor((Number.MAX_SAFE_INTEGER - now) / 1000) ? now + value * 1000 : Infinity;
}
