import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagementReadError } from '../adapter';
import { eventIds } from '../fixtures';
import { chargeSetup } from './chargeSupport';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

for (const outcome of ['SUCCEEDED', 'REJECTED'] as const) test(`confirm ${outcome}: a shared 429 arriving during original-key GET blocks canonical GET until manual retry at the deadline`, async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); await f.receive();
  f.fixture.setScenario(outcome === 'SUCCEEDED' ? 'lost-response' : 'conflict'); await c.complete();
  const original = f.recovery.records()[0], resource = c.getSnapshot().charge, writes = f.fixture.inspect().writes;
  const started = deferred<void>(), release = deferred<void>(), result = f.fixture.adapter.getMyTransactionResultByKey, get = f.fixture.adapter.getCharge;
  let resultCalls = 0, canonicalCalls = 0, delay = true;
  f.fixture.adapter.getMyTransactionResultByKey = async (...args) => {
    resultCalls++; const response = await result(...args);
    if (delay) { started.resolve(undefined); await release.promise; } return response;
  };
  f.fixture.adapter.getCharge = async (...args) => { canonicalCalls++; return get(...args); };
  const confirmation = c.confirm(); await started.promise;
  // No storage event/revalidate: the next wire request must read the shared record itself.
  f.recovery.addWait(eventIds[0], '30'); release.resolve(undefined); await confirmation;
  assert.equal(resultCalls, 1); assert.equal(canonicalCalls, 0);
  assert.equal(c.getSnapshot().charge, resource); assert.equal(c.getSnapshot().cash, 'received');
  assert.equal(c.getSnapshot().status, 'checking'); assert.deepEqual(f.recovery.records()[0], original);
  assert.equal(c.getSnapshot().retryAt, f.now() + 30000);
  f.advance(29999); await Promise.all([c.confirm(), c.refresh()]); assert.equal(resultCalls, 1); assert.equal(canonicalCalls, 0);
  f.advance(1); assert.equal(canonicalCalls, 0); delay = false; await c.confirm();
  assert.equal(resultCalls, 2); assert.equal(canonicalCalls, 1); assert.equal(f.fixture.inspect().writes, writes);
  if (outcome === 'SUCCEEDED') { assert.equal(c.getSnapshot().status, 'succeeded'); assert.equal(f.recovery.records().length, 0); }
  else { assert.equal(c.getSnapshot().rejected, true); assert.equal(c.getSnapshot().cash, 'received'); assert.equal(f.recovery.records()[0].key, original.key); }
});

test('confirm: a late POST 429 while original-key GET is in flight blocks the follow-up GET without changing cash or key', async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); await f.receive();
  const complete = f.fixture.adapter.completeCharge, result = f.fixture.adapter.getMyTransactionResultByKey, get = f.fixture.adapter.getCharge;
  const postReady = deferred<void>(), postResponse = deferred<Awaited<ReturnType<typeof complete>>>(), readReady = deferred<void>(), readResponse = deferred<void>();
  let canonicalCalls = 0;
  f.fixture.adapter.completeCharge = async (...args) => { await complete(...args); postReady.resolve(undefined); return postResponse.promise; };
  f.fixture.adapter.getMyTransactionResultByKey = async (...args) => { const response = await result(...args); readReady.resolve(undefined); await readResponse.promise; return response; };
  f.fixture.adapter.getCharge = async (...args) => { canonicalCalls++; return get(...args); };
  const post = c.complete(); await postReady.promise; f.advance(10000);
  const original = f.recovery.records()[0], confirmation = c.confirm(); await readReady.promise;
  postResponse.reject(new ManagementReadError(429, { code: 'RATE_LIMITED', message: 'wait', request_id: 'sequence-fixture', retryable: true }, '30')); await post;
  readResponse.resolve(undefined); await confirmation;
  assert.equal(canonicalCalls, 0); assert.equal(c.getSnapshot().cash, 'received'); assert.equal(c.getSnapshot().status, 'checking');
  assert.deepEqual(f.recovery.records()[0], original); assert.equal(c.getSnapshot().retryAt, f.now() + 30000);
  f.advance(29999); await c.refresh(); assert.equal(canonicalCalls, 0); f.advance(1); assert.equal(canonicalCalls, 0);
  await c.confirm(); assert.equal(canonicalCalls, 1); assert.equal(c.getSnapshot().status, 'succeeded'); assert.equal(f.fixture.inspect().writes, 2);
});

for (const pausedPage of [1, 2]) test(`list: a shared 429 during page ${pausedPage} stops the next page, retains the old list and restarts manually after 30s`, async t => {
  const f = chargeSetup(t, false), c = f.controller;
  const seed = async () => f.fixture.adapter.prepareCharge(eventIds[0], { identity_token: await f.fixture.issueFixtureToken(eventIds[0]), amount: '1000' }, crypto.randomUUID());
  const first = await seed(); await c.list(); const previous = c.getSnapshot().charges;
  const pages = [await seed(), await seed(), first], writes = f.fixture.inspect().writes;
  const started = deferred<void>(), release = deferred<void>(), calls: (string | undefined)[] = []; let delay = true;
  f.fixture.adapter.listCharges = async (_event, query) => {
    calls.push(query.cursor); const index = query.cursor === undefined ? 0 : query.cursor === 'cursor-1' ? 1 : 2;
    if (delay && index === pausedPage - 1) { started.resolve(undefined); await release.promise; }
    return { items: [pages[index]], next_cursor: index < 2 ? `cursor-${index + 1}` : null, checked_at: pages[index].checked_at };
  };
  const listing = c.list(); await started.promise; f.recovery.addWait(eventIds[0], '30'); release.resolve(undefined); await listing;
  assert.equal(calls.length, pausedPage); assert.equal(c.getSnapshot().charges, previous); assert.equal(f.recovery.records().length, 0);
  assert.equal(c.getSnapshot().retryAt, f.now() + 30000);
  f.advance(29999); await c.list(); assert.equal(calls.length, pausedPage); f.advance(1); assert.equal(calls.length, pausedPage);
  delay = false; await c.list(); assert.deepEqual(calls.slice(pausedPage), [undefined, 'cursor-1', 'cursor-2']);
  assert.deepEqual(c.getSnapshot().charges, pages); assert.equal(f.fixture.inspect().writes, writes);
});

test('confirm stops its follow-up GET on shared-storage read failure and can recover without a new write', async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); await f.receive(); f.fixture.setScenario('lost-response'); await c.complete();
  const original = f.recovery.records()[0], started = deferred<void>(), release = deferred<void>();
  const result = f.fixture.adapter.getMyTransactionResultByKey, get = f.fixture.adapter.getCharge, keys = f.storage.keys; let canonicalCalls = 0;
  f.fixture.adapter.getMyTransactionResultByKey = async (...args) => { const response = await result(...args); started.resolve(undefined); await release.promise; return response; };
  f.fixture.adapter.getCharge = async (...args) => { canonicalCalls++; return get(...args); };
  const confirmation = c.confirm(); await started.promise; f.storage.keys = () => { throw new Error('storage unavailable'); }; release.resolve(undefined); await confirmation;
  assert.equal(canonicalCalls, 0); assert.ok(c.getSnapshot().storageError); assert.equal(c.getSnapshot().cash, 'received');
  assert.equal(f.recovery.records()[0].key, original.key); f.storage.keys = keys; await c.confirm();
  assert.equal(canonicalCalls, 1); assert.equal(c.getSnapshot().status, 'succeeded'); assert.equal(f.fixture.inspect().writes, 2);
});
