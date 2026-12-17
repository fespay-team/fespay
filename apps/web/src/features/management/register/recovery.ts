import type { RegisterOperation, RegisterScope } from './contracts';
import { uuid } from './model';
export interface RegisterRecord extends RegisterScope {
  id: string; operation: RegisterOperation; key?: string; requestId?: string;
  createKey?: string; createRequestId?: string; cancelKeyHistory?: string[]; pendingObserved?: true;
}
export interface RegisterStorage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void; keys(): string[] }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const confirmationLifetime = 24 * 60 * 60 * 1000;
const commandFields = ['id','actorId','eventId','shopId','registerId','operation','key'] as const;
const storagePrefix = 'fespay:m05:v1:';

export function continuesCommand(original: RegisterRecord, next: RegisterRecord) {
  if (!commandFields.every(field => original[field] === next[field])) return false;
  if (original.createKey !== next.createKey || original.createRequestId !== next.createRequestId) return false;
  if (!same(original.cancelKeyHistory, next.cancelKeyHistory)) return false;
  return original.requestId === next.requestId ||
    (original.requestId === undefined && original.operation === 'createPaymentRequest' && !!original.key && uuid(next.requestId));
}

function validRecord(r: RegisterRecord) {
  const commandKey = (key: unknown): key is string => typeof key === 'string' && /^[!-~]{1,128}$/.test(key);
  const hasCreateLink = r.createKey !== undefined || r.createRequestId !== undefined;
  const hasCancelHistory = r.cancelKeyHistory !== undefined;
  return r && [r.id,r.actorId,r.eventId,r.shopId,r.registerId].every(uuid) &&
    Object.keys(r).every(k => ['pendingObserved','requestId','createKey','createRequestId','cancelKeyHistory'].includes(k) || commandFields.some(field => field === k)) &&
    ['createPaymentRequest','cancelPaymentRequest'].includes(r.operation) &&
    (r.key === undefined || commandKey(r.key)) &&
    (r.requestId === undefined || uuid(r.requestId)) && (r.key !== undefined || r.requestId !== undefined) &&
    (!hasCreateLink || r.operation === 'cancelPaymentRequest' && commandKey(r.createKey) &&
      uuid(r.createRequestId) && r.requestId === r.createRequestId) &&
    (!hasCancelHistory || r.operation === 'cancelPaymentRequest' && commandKey(r.key) && Array.isArray(r.cancelKeyHistory) &&
      r.cancelKeyHistory.every(commandKey) && new Set(r.cancelKeyHistory).size === r.cancelKeyHistory.length &&
      !r.cancelKeyHistory.includes(r.key)) &&
    (r.pendingObserved === undefined || r.pendingObserved === true);
}
function canRetainUnknownCancel(record: RegisterRecord) {
  return record.operation === 'cancelPaymentRequest' && !!record.key && !!record.requestId && !record.pendingObserved;
}
function readSlot(storage: RegisterStorage, key: string) {
  const raw = storage.getItem(key);
  if (raw === null) return;
  const { finishedAt, keyResolvedRequest, cancelResult, terminalConfirmed, ...record } = JSON.parse(raw);
  if (!validRecord(record) || key !== `${storagePrefix}${record.actorId}:record:${record.id}` ||
      (finishedAt !== undefined && (!Number.isSafeInteger(finishedAt) || finishedAt <= 0 || finishedAt > Date.now())) ||
      (cancelResult !== undefined && (cancelResult !== 'UNKNOWN' || !finishedAt || !canRetainUnknownCancel(record))) ||
      (keyResolvedRequest !== undefined && (keyResolvedRequest !== true || !finishedAt || record.operation !== 'createPaymentRequest' || !record.key || !record.requestId)) ||
      (terminalConfirmed !== undefined && (terminalConfirmed !== true || !finishedAt))) throw new Error('復帰記録を読み取れません。');
  return {record: record as RegisterRecord, cancelResult, finishedAt: finishedAt as number | undefined,
    keyResolvedRequest: keyResolvedRequest === true, terminalConfirmed: terminalConfirmed === true};
}
function samePayment(a: RegisterRecord, b: RegisterRecord) {
  const fields = ['id','actorId','eventId','shopId','registerId'] as const;
  return fields.every(field => a[field] === b[field]);
}
function matchesLinkedTerminal(original: RegisterRecord, finished: RegisterRecord) {
  if (!samePayment(original, finished) || finished.operation !== 'cancelPaymentRequest' ||
      !original.requestId || original.requestId !== finished.requestId ||
      finished.createRequestId !== finished.requestId || !finished.createKey) return false;
  if (original.operation === 'createPaymentRequest') return !!original.key && finished.createKey === original.key;
  return !!original.key && !!original.createKey && !!original.createRequestId &&
    original.createKey === finished.createKey && original.createRequestId === finished.createRequestId &&
    (original.key === finished.key || !!finished.cancelKeyHistory?.includes(original.key));
}
export function activeRegisterRecords(storage: RegisterStorage, prefix = storagePrefix): RegisterRecord[] {
  return storage.keys().filter(k => k.startsWith(prefix) && k.includes(':record:')).flatMap(key => {
    const slot = readSlot(storage,key);
    return slot && slot.finishedAt === undefined ? [slot.record] : [];
  });
}
export function createRegisterRecovery(actorId: string, storage: RegisterStorage) {
  const prefix = `${storagePrefix}${actorId}:`, recordPrefix = `${prefix}record:`, waitPrefix = `${prefix}wait:`;
  const recordKey = (id: string) => recordPrefix + id;
  const records = () => activeRegisterRecords(storage, recordPrefix);
  return {
    records,
    matches: (r: RegisterRecord) => same(records().find(x => x.id === r.id), r),
    put(r: RegisterRecord, expected?: RegisterRecord) {
      const current = readSlot(storage,recordKey(r.id));
      if (!validRecord(r) || r.actorId !== actorId || current?.finishedAt !== undefined || !same(current?.record, expected)) throw new Error('復帰記録が変更されています。');
      // Journal writes hold the actor/event Web Lock. Reclaim expired receipts for that lock only.
      if (!expected) for (const key of storage.keys().filter(k => k.startsWith(recordPrefix))) {
        const slot = readSlot(storage,key);
        if (slot?.finishedAt && slot.record.eventId === r.eventId && Date.now()-slot.finishedAt >= confirmationLifetime) storage.removeItem(key);
      }
      if (expected?.pendingObserved && r.operation === expected.operation && r.key === expected.key && !r.pendingObserved) throw new Error('受理済みの観測は取り消せません。');
      storage.setItem(recordKey(r.id), JSON.stringify(r));
      if (!same(JSON.parse(storage.getItem(recordKey(r.id)) ?? 'null'), r)) throw new Error('復帰記録を保存できません。');
    },
    remove(r: RegisterRecord) { if (!same(records().find(x => x.id === r.id), r)) throw new Error('別の復帰記録は削除できません。'); storage.removeItem(recordKey(r.id)); },
    finish(r: RegisterRecord, resolvedCreateId?: string, cancelResult?: 'UNKNOWN') {
      if (cancelResult && !canRetainUnknownCancel(r)) throw new Error('取消操作を確認できません。');
      if (!same(records().find(x => x.id === r.id), r)) throw new Error('別の復帰記録は終了できません。');
      // finishedAt closes this payment. It does not settle an UNKNOWN cancellation.
      const keyResolvedRequest = r.operation === 'createPaymentRequest' && !!r.key && !!resolvedCreateId && resolvedCreateId === r.requestId;
      storage.setItem(recordKey(r.id), JSON.stringify({...r,finishedAt:Date.now(),terminalConfirmed:true,cancelResult,...(keyResolvedRequest && {keyResolvedRequest:true})}));
    },
    finished(r: RegisterRecord) {
      const slot = readSlot(storage,recordKey(r.id));
      return !!slot?.finishedAt && Date.now()-slot.finishedAt < confirmationLifetime &&
        !(slot.cancelResult && r.operation === 'cancelPaymentRequest' && r.pendingObserved) &&
        ((continuesCommand(r,slot.record) && (r.requestId === slot.record.requestId || slot.keyResolvedRequest)) ||
          slot.terminalConfirmed && matchesLinkedTerminal(r,slot.record));
    },
    addWait(eventId: string, seconds: string) {
      if (!uuid(eventId) || !/^\d+$/.test(seconds)) throw new Error('Invalid wait');
      const r = { id: crypto.randomUUID(), eventId, seconds }; storage.setItem(waitPrefix + r.id, JSON.stringify(r)); return r;
    },
    waits(eventId: string): { id: string; eventId: string; seconds: string }[] {
      return storage.keys().filter(k => k.startsWith(waitPrefix)).flatMap(k => {
        const raw = storage.getItem(k); if (raw === null) return [];
        const r = JSON.parse(raw); if (!r || Object.keys(r).some(k => !['id','eventId','seconds'].includes(k)) || !uuid(r.id) || !uuid(r.eventId) || k !== waitPrefix + r.id || typeof r.seconds !== 'string' || !/^\d+$/.test(r.seconds)) throw new Error('待機記録を確認できません。');
        return r.eventId === eventId ? [r] : [];
      });
    },
    clearWait(id: string) { if (!uuid(id)) throw new Error('Invalid wait ID'); storage.removeItem(waitPrefix + id); },
  };
}
export type RegisterRecovery = ReturnType<typeof createRegisterRecovery>;
/** Local-origin duplicate editing guard. Server uniqueness remains authoritative. */
export interface RegisterLease { run<T>(task: () => Promise<T>): Promise<T>; available?(): boolean }
export function browserRegisterLease(scope: RegisterScope): RegisterLease {
  return { available: () => typeof navigator !== 'undefined' && !!navigator.locks, async run(task) {
    if (typeof navigator === 'undefined' || !navigator.locks) throw new Error('このfixtureの複数タブ送信にはWeb Locksが必要です。照会は継続できます。');
    return navigator.locks.request(`fespay:m05:${scope.actorId}:${scope.eventId}`, task);
  } };
}
