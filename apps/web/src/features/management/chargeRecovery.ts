import type { ChargeOperation } from './chargeContracts';

export interface ChargeRecoveryRecord {
  id: string; actorId: string; eventId: string; operation: ChargeOperation; key?: string; chargeId?: string;
  /** Local journal phase, never a Charge status. No body, token, name or cash claim is stored. */
  phase: 'pending' | 'prepared';
}
interface Journal { records: ChargeRecoveryRecord[]; waits: Record<string, { seconds: string; id: string }> }
export interface ChargeWait { id: string; seconds: string; legacy?: true }
export type RecoveryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { keys(): string[] };
const operations: string[] = ['prepareCharge', 'completeCharge', 'cancelUnreceivedCharge'];
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128;
export function createChargeRecovery(actorId: string, storage: RecoveryStorage, canWriteRecord: () => boolean = () => false) {
  const storageKey = `fespay:m04:v1:${actorId}`;
  const read = (): Journal => {
    const raw = storage.getItem(storageKey); if (raw === null) return { records: [], waits: {} };
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') throw new Error('Invalid recovery journal');
    const journal = value as Journal;
    if (Object.keys(journal).some(k => !['records', 'waits'].includes(k)) || !Array.isArray(journal.records) || !journal.waits || typeof journal.waits !== 'object' || Array.isArray(journal.waits)) throw new Error('Invalid recovery journal');
    for (const r of journal.records) {
      if (!r || Object.keys(r).some(k => !['id', 'actorId', 'eventId', 'operation', 'key', 'chargeId', 'phase'].includes(k)) ||
          r.actorId !== actorId || !id(r.id) || !id(r.eventId) || (r.key !== undefined && (!id(r.key) || !/^[!-~]{1,128}$/.test(r.key))) || (r.phase === 'pending' && r.key === undefined) ||
          !operations.includes(r.operation) || !['pending', 'prepared'].includes(r.phase) || (r.chargeId !== undefined && !id(r.chargeId)) ||
          (r.phase === 'prepared' && !r.chargeId)) throw new Error('Invalid recovery record');
    }
    if (new Set(journal.records.map(r => r.id)).size !== journal.records.length) throw new Error('Duplicate recovery record');
    for (const [eventId, wait] of Object.entries(journal.waits)) if (!id(eventId) || !wait || Object.keys(wait).some(k => !['seconds', 'id'].includes(k)) || !id(wait.id) || typeof wait.seconds !== 'string' || !/^[0-9]+$/.test(wait.seconds)) throw new Error('Invalid wait');
    return journal;
  };
  const same = (a: ChargeRecoveryRecord | undefined, b: ChargeRecoveryRecord | undefined) =>
    a === b || (!!a && !!b && (['id', 'actorId', 'eventId', 'operation', 'key', 'chargeId', 'phase'] as const).every(k => a[k] === b[k]));
  const write = (change: (journal: Journal) => void) => {
    if (!canWriteRecord()) throw new Error('Cash lease required for recovery record writes');
    const journal = read(); change(journal); storage.setItem(storageKey, JSON.stringify(journal));
  };
  const waitPrefix = (eventId: string) => `${storageKey}:wait:${encodeURIComponent(eventId)}:`;
  const retiredLegacy = (eventId: string, receiptId: string) => `${storageKey}:retired:${encodeURIComponent(eventId)}:${receiptId}`;
  const waits = (eventId: string): ChargeWait[] => {
    const journal = read(), result: ChargeWait[] = [], legacy = journal.waits[eventId];
    if (legacy && storage.getItem(retiredLegacy(eventId, legacy.id)) === null) result.push({ ...legacy, legacy: true });
    // One key-list snapshot avoids skipping a receipt as another tab removes an earlier Storage index.
    const prefix = waitPrefix(eventId), keys = storage.keys().filter(key => key.startsWith(prefix));
    for (const key of keys) {
      const raw = storage.getItem(key); if (raw === null) continue;
      const wait: ChargeWait = JSON.parse(raw);
      if (!wait || Object.keys(wait).some(k => !['id', 'seconds'].includes(k)) || !id(wait.id) || key !== prefix + wait.id || typeof wait.seconds !== 'string' || !/^[0-9]+$/.test(wait.seconds)) throw new Error('Invalid wait receipt');
      result.push(wait);
    }
    return result;
  };
  return {
    records: () => structuredClone(read().records), waits,
    matches: (record: ChargeRecoveryRecord) => same(read().records.find(r => r.id === record.id), record),
    put(record: ChargeRecoveryRecord, expected?: ChargeRecoveryRecord) {
      if (record.actorId !== actorId) throw new Error('Actor mismatch');
      write(j => {
        const current = j.records.find(r => r.id === record.id);
        if (!same(current, expected) || j.records.some(r => r.id !== record.id)) throw new Error('Recovery request changed');
        j.records = [structuredClone(record)];
      });
    },
    remove(expected: ChargeRecoveryRecord) { write(j => {
      const current = j.records.find(r => r.id === expected.id);
      if (current && !same(current, expected)) throw new Error('Recovery request changed');
      j.records = j.records.filter(r => r.id !== expected.id);
    }); },
    /** Each 429 gets its own immutable key: no journal read/modify/write and no lost concurrent receipt. */
    addWait(eventId: string, seconds: string): ChargeWait {
      if (!id(eventId) || !/^[0-9]+$/.test(seconds)) throw new Error('Invalid wait');
      const receipt = { id: crypto.randomUUID(), seconds };
      storage.setItem(waitPrefix(eventId) + receipt.id, JSON.stringify(receipt)); return receipt;
    },
    clearWait(eventId: string, receipt: ChargeWait) {
      // Never clear an entire event or rewrite the journal from an old timer snapshot.
      if (receipt.legacy) storage.setItem(retiredLegacy(eventId, receipt.id), '1');
      else storage.removeItem(waitPrefix(eventId) + receipt.id);
    },
  };
}
export type ChargeRecovery = ReturnType<typeof createChargeRecovery>;
export interface ChargeLease { claim(): Promise<boolean>; release(): void; held(): boolean }
/** Web Locks are origin-wide. Durable metadata survives tab closure; storage alone is not a mutex. */
export function browserChargeLease(actorId: string): ChargeLease {
  let release: (() => void) | undefined;
  let claiming: Promise<boolean> | undefined;
  return {
    claim() {
      if (release) return Promise.resolve(true);
      if (claiming) return claiming;
      if (typeof navigator === 'undefined' || !navigator.locks) return Promise.resolve(false);
      claiming = new Promise<boolean>(resolve => {
        void navigator.locks.request(`fespay:m04:${actorId}`, { ifAvailable: true }, async lock => {
          if (!lock) { resolve(false); return; }
          let ownRelease: (() => void) | undefined;
          await new Promise<void>(done => { ownRelease = done; release = done; resolve(true); });
          if (release === ownRelease) release = undefined;
        }).catch(() => resolve(false));
      }).finally(() => { claiming = undefined; });
      return claiming;
    },
    release() { release?.(); release = undefined; },
    held: () => !!release,
  };
}
