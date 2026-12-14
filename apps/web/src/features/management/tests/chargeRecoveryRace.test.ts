import test from 'node:test';
import assert from 'node:assert/strict';
import { createChargeRecovery, type ChargeRecoveryRecord } from '../chargeRecovery';
import { memoryStorage, chargeSetup } from './chargeSupport';
const actor = 'actor-a', event = 'event-a';
function interleavedStorage() {
  const base = memoryStorage(); let between: (() => void) | undefined, operation = 'set';
  const run = (op: string) => { if (op !== operation) return; const next = between; between = undefined; next?.(); };
  return { ...base, interrupt(next: () => void, op = 'set') { between = next; operation = op; },
    getItem(key: string) { const before = base.getItem(key); run('get'); return before; },
    setItem(key: string, value: string) { run('set'); base.setItem(key, value); },
    removeItem(key: string) { run('remove'); base.removeItem(key); } };
}
test('two tabs saving different Retry-After values retain the longer wait', () => {
  const storage = interleavedStorage(), a = createChargeRecovery(actor, storage), b = createChargeRecovery(actor, storage);
  storage.interrupt(() => b.addWait(event, '30')); a.addWait(event, '5');
  assert.deepEqual(a.waits(event).map(w => w.seconds).sort(), ['30', '5']);
});
test('a 429 write cannot erase a new original-key record saved after its snapshot was read', () => {
  const storage = interleavedStorage(), a = createChargeRecovery(actor, storage), b = createChargeRecovery(actor, storage, () => true);
  storage.interrupt(() => b.put({ id: 'record', actorId: actor, eventId: event, operation: 'completeCharge', key: 'new-key', chargeId: 'charge', phase: 'pending' }));
  a.addWait(event, '5'); assert.equal(a.records()[0]?.key, 'new-key');
});
test('an old wait expiry cannot erase another tab renewing its waiting after the expiry snapshot was read', () => {
  const storage = interleavedStorage(), a = createChargeRecovery(actor, storage), b = createChargeRecovery(actor, storage);
  const old = a.addWait(event, '5'); storage.interrupt(() => b.addWait(event, '30'), 'remove'); a.clearWait(event, old);
  assert.deepEqual(a.waits(event).map(w => w.seconds), ['30']);
});

test('record add, update and removal interleaved with waits cannot rewrite their independent keys', () => {
  const storage = interleavedStorage(), records = createChargeRecovery(actor, storage, () => true), waits = createChargeRecovery(actor, storage);
  const first: ChargeRecoveryRecord = { id: 'record', actorId: actor, eventId: event, operation: 'prepareCharge', key: 'old-key', phase: 'pending' };
  storage.interrupt(() => waits.addWait(event, '30')); records.put(first);
  const next: ChargeRecoveryRecord = { ...first, operation: 'completeCharge', key: 'new-key', chargeId: 'charge' };
  storage.interrupt(() => waits.addWait(event, '5'), 'get'); records.put(next, first);
  assert.equal(records.records()[0].key, 'new-key'); assert.deepEqual(waits.waits(event).map(w => w.seconds).sort(), ['30', '5']);
  storage.interrupt(() => waits.addWait(event, '7')); records.remove(next);
  assert.equal(records.records().length, 0); assert.equal(waits.waits(event).length, 3);
});

test('missing cash lock and stale expected records cannot overwrite or erase the latest original key', () => {
  const storage = memoryStorage(), owner = createChargeRecovery(actor, storage, () => true), unlocked = createChargeRecovery(actor, storage);
  const first: ChargeRecoveryRecord = { id: 'record', actorId: actor, eventId: event, operation: 'prepareCharge', key: 'old-key', phase: 'pending' };
  owner.put(first); const next = { ...first, key: 'new-key' }; owner.put(next, first);
  assert.throws(() => unlocked.put({ ...next, key: 'unlocked' }, next), /lease/);
  assert.throws(() => unlocked.remove(next), /lease/);
  assert.throws(() => owner.put(first, first), /changed/); assert.throws(() => owner.remove(first), /changed/);
  assert.equal(owner.records()[0].key, 'new-key');
});

test('v1 combined journals remain readable and retiring a legacy wait never rewrites its record or a new receipt', () => {
  const storage = interleavedStorage(), r = createChargeRecovery(actor, storage);
  const record = { id: 'record', actorId: actor, eventId: event, operation: 'completeCharge', key: 'original-key', phase: 'pending' };
  const raw = JSON.stringify({ records: [record], waits: { [event]: { id: 'legacy', seconds: '5' } } });
  storage.setItem(`fespay:m04:v1:${actor}`, raw); const legacy = r.waits(event)[0];
  storage.interrupt(() => r.addWait(event, '30')); r.clearWait(event, legacy);
  assert.equal(storage.getItem(`fespay:m04:v1:${actor}`), raw); assert.deepEqual(r.waits(event).map(w => w.seconds), ['30']);
});

test('storage get, key snapshot, set and remove failures surface instead of pretending the shared wait was changed', () => {
  const base = memoryStorage(), receipt = createChargeRecovery(actor, base).addWait(event, '30');
  for (const method of ['getItem', 'keys', 'setItem', 'removeItem'] as const) {
    const storage = { ...base, [method]: () => { throw new Error(method); } }, r = createChargeRecovery(actor, storage);
    assert.throws(() => method === 'setItem' ? r.addWait(event, '5') : method === 'removeItem' ? r.clearWait(event, receipt) : r.waits(event), new RegExp(method));
    assert.deepEqual(createChargeRecovery(actor, base).waits(event).map(w => w.seconds), ['30']);
  }
});

test('receipt deletion by another tab is not permission to shorten an already observed monotonic deadline', async t => {
  const f = chargeSetup(t, false), receipt = f.recovery.addWait('00000001-0000-4000-8000-000000000001', '30');
  const c = f.build(); c.revalidate(); const deadline = c.getSnapshot().retryAt;
  f.recovery.clearWait('00000001-0000-4000-8000-000000000001', receipt); f.wall(9999999999999); c.revalidate();
  assert.equal(c.getSnapshot().retryAt, deadline); await c.list(); assert.equal(c.getSnapshot().retryAt, deadline);
});
