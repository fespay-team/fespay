import type { RegisterOperation, RegisterScope } from './contracts';
import { uuid } from './model';
export interface RegisterRecord extends RegisterScope { id: string; operation: RegisterOperation; key?: string; requestId?: string; pendingObserved?: true }
export interface RegisterStorage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void; keys(): string[] }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function createRegisterRecovery(actorId: string, storage: RegisterStorage) {
  const prefix = `fespay:m05:v1:${actorId}:`, recordPrefix = `${prefix}record:`, waitPrefix = `${prefix}wait:`;
  const valid = (r: RegisterRecord) => r && Object.keys(r).every(k => ['id','actorId','eventId','shopId','registerId','operation','key','requestId','pendingObserved'].includes(k)) && r.actorId === actorId && (r.pendingObserved === undefined || r.pendingObserved === true) &&
    [r.id,r.actorId,r.eventId,r.shopId,r.registerId].every(uuid) && ['createPaymentRequest','cancelPaymentRequest'].includes(r.operation) &&
    (r.key === undefined || /^[!-~]{1,128}$/.test(r.key)) && (r.requestId === undefined || uuid(r.requestId)) && (r.key !== undefined || r.requestId !== undefined);
  const recordKey = (id: string) => recordPrefix + id;
  const records = (): RegisterRecord[] => storage.keys().filter(k => k.startsWith(recordPrefix)).flatMap(k => {
    const raw = storage.getItem(k); if (raw === null) return [];
    const r = JSON.parse(raw); if (!valid(r) || recordKey(r.id) !== k) throw new Error('復帰記録を読み取れません。'); return [r];
  });
  return {
    records,
    matches: (r: RegisterRecord) => same(records().find(x => x.id === r.id), r),
    put(r: RegisterRecord, expected?: RegisterRecord) {
      if (!valid(r) || !same(records().find(x => x.id === r.id), expected)) throw new Error('復帰記録が変更されています。');
      if (expected?.pendingObserved && r.operation === expected.operation && r.key === expected.key && !r.pendingObserved) throw new Error('受理済みの観測は取り消せません。');
      storage.setItem(recordKey(r.id), JSON.stringify(r));
      if (!same(JSON.parse(storage.getItem(recordKey(r.id)) ?? 'null'), r)) throw new Error('復帰記録を保存できません。');
    },
    remove(r: RegisterRecord) { if (!same(records().find(x => x.id === r.id), r)) throw new Error('別の復帰記録は削除できません。'); storage.removeItem(recordKey(r.id)); },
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
