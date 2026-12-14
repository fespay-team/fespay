import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chargeSetup } from './chargeSupport';
import { eventIds } from '../fixtures';
import type { ChargeOperation } from '../chargeContracts';
import { ManagementReadError } from '../adapter';
import { checkedAt, events } from '../fixtures';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReceptionChargePage } from '../pages/ReceptionCharge';
import type { ChargeActor } from '../chargeWorkspace';

function page(f: Awaited<ReturnType<typeof setup>>) {
  const { c } = f;
  const actor: ChargeActor = { fixture: f.fixture, access: () => f.access, controller: () => c, getSnapshot: () => ({ locked: c.getSnapshot().locked }),
    subscribe: c.subscribe, revalidate: c.revalidate, setScenario: f.fixture.setScenario, dispose: c.suspend };
  return renderToStaticMarkup(createElement(ReceptionChargePage, { event: events[0], actor }));
}
const retryButton = (html: string) => html.match(/<button[^>]*>保持した同じ本文・キーで再試行<\/button>/)?.[0];

async function setup(t: TestContext, operation: ChargeOperation, transition: 'network' | 'foreground') {
  const f = chargeSetup(t, false); let front = true;
  const c = transition === 'network' ? f.controller : f.build(eventIds[0], f.storage, () => front);
  const calls: unknown[][] = [], adapter = f.fixture.adapter;
  if (operation === 'prepareCharge') { const post = adapter.prepareCharge; adapter.prepareCharge = (...args) => { calls.push(structuredClone(args)); return post(...args); }; }
  if (operation === 'completeCharge') { const post = adapter.completeCharge; adapter.completeCharge = (...args) => { calls.push(structuredClone(args)); return post(...args); }; }
  if (operation === 'cancelUnreceivedCharge') { const post = adapter.cancelUnreceivedCharge; adapter.cancelUnreceivedCharge = (...args) => { calls.push(structuredClone(args)); return post(...args); }; }
  c.edit(await f.fixture.issueFixtureToken(eventIds[0]), '1000'); await c.resolve();
  if (operation === 'prepareCharge') f.fixture.setScenario('rate-limited');
  await c.prepare();
  if (operation !== 'prepareCharge') {
    if (operation === 'completeCharge') { c.review(true); await c.observeCash('received'); }
    f.fixture.setScenario('rate-limited');
    if (operation === 'completeCharge') await c.complete(); else await c.cancel('未受領');
  }
  const record = f.recovery.records()[0];
  if (transition === 'network') { f.access.online = false; await c.revalidate(); f.access.online = true; await c.revalidate(); }
  else { front = false; await c.revalidate('lifecycle'); front = true; await c.revalidate('lifecycle'); }
  return { ...f, c, calls, record };
}

for (const transition of ['network', 'foreground'] as const) test(`prepare 429 then ${transition}, expiry and UNKNOWN permits only the held manual original`, async t => {
  const f = await setup(t, 'prepareCharge', transition), { c, calls, record } = f;
  assert.equal(c.getSnapshot().canonicalRequired, true); assert.equal(c.getSnapshot().charge, undefined);
  f.advance(29999); await c.retryOriginal(); assert.equal(calls.length, 1);
  f.advance(1); await c.revalidate();
  assert.match(c.getSnapshot().message, /結果不明/); assert.equal(c.getSnapshot().canonicalRequired, true);
  assert.equal(calls.length, 1); assert.deepEqual(f.recovery.records(), [record]);
  await c.retryOriginal(); assert.equal(calls.length, 2); assert.deepEqual(calls[1], calls[0]);
  assert.equal(c.getSnapshot().status, 'prepared'); assert.equal(f.fixture.inspect().transactions.length, 0);
});

for (const operation of ['completeCharge', 'cancelUnreceivedCharge'] as const) for (const transition of ['network', 'foreground'] as const)
test(`${operation} 429 with ${transition} requires current canonical state and resends only the fixed original`, async t => {
  const f = await setup(t, operation, transition), before = f.c.getSnapshot().cash;
  f.advance(29999); await f.c.retryOriginal(); assert.equal(f.calls.length, 1);
  f.advance(1); await f.c.revalidate();
  assert.equal(f.c.getSnapshot().canonicalRequired, false); assert.equal(f.c.getSnapshot().cash, before);
  assert.equal(f.c.getSnapshot().charge?.status, 'PREPARED'); assert.equal(f.calls.length, 1);
  await f.c.retryOriginal(); assert.deepEqual(f.calls[0], f.calls[1]); assert.equal(f.calls.length, 2);
  assert.equal(f.c.getSnapshot().status, operation === 'completeCharge' ? 'succeeded' : 'cancelled');
});

for (const operation of ['prepareCharge', 'completeCharge', 'cancelUnreceivedCharge'] as const) test(`${operation}: PENDING is never changed into resend permission by a later UNKNOWN`, async t => {
  const f = await setup(t, operation, 'network'); f.advance(30000);
  f.fixture.adapter.getMyTransactionResultByKey = async () => ({ status: 'PENDING', checked_at: checkedAt }); await f.c.revalidate();
  f.fixture.adapter.getMyTransactionResultByKey = async () => ({ status: 'UNKNOWN', checked_at: checkedAt }); await f.c.confirm();
  await f.c.retryOriginal(); assert.equal(f.calls.length, 1); assert.equal(f.c.getSnapshot().retryOriginalAllowed, false);
});

for (const operation of ['prepareCharge', 'completeCharge', 'cancelUnreceivedCharge'] as const) test(`${operation}: reload loses the fixed body and cannot resend a 429 original`, async t => {
  const f = await setup(t, operation, 'network'); f.leases[0].release(); const restored = f.build();
  f.advance(30000); await restored.load(); await restored.retryOriginal();
  assert.equal(f.calls.length, 1); assert.equal(restored.getSnapshot().canRetry, false); assert.equal(restored.getSnapshot().retryOriginalAllowed, false);
  assert.equal(f.recovery.records()[0].key, f.record.key);
});

for (const failure of ['actor', 'permission', 'mfa', 'revision', 'auth', 'offline', 'record', 'event', 'storage', 'lock', 'wait'] as const)
test(`prepare retry rechecks ${failure} without dropping canonicalRequired or creating a new key`, async t => {
  const f = await setup(t, 'prepareCharge', 'network'); f.advance(30000); await f.c.revalidate();
  assert.equal(f.c.getSnapshot().retryOriginalAllowed, true);
  if (failure === 'actor') f.access.authority.accountId = 'other';
  if (failure === 'permission') f.access.authority = { ...f.access.authority, ownedEventIds: [], grants: [] };
  if (failure === 'mfa') f.access.businessMfa = false;
  if (failure === 'revision') f.access.currentRevision = false;
  if (failure === 'auth') f.access.authenticated = false;
  if (failure === 'offline') f.access.online = false;
  if (failure === 'record' || failure === 'event') f.storage.setItem(`fespay:m04:v1:${f.record.actorId}`, JSON.stringify({ records: [{ ...f.record, ...(failure === 'record' ? { key: 'new-key' } : { eventId: eventIds[1] }) }], waits: {} }));
  if (failure === 'storage') f.storage.keys = () => { throw new Error('storage'); };
  if (failure === 'lock') { f.leases[0].release(); const lease = f.pool(f.record.actorId); await lease.claim(); t.after(() => lease.release()); }
  if (failure === 'wait') f.recovery.addWait(eventIds[0], '30');
  const before = f.recovery.records(); await f.c.retryOriginal();
  assert.equal(f.calls.length, 1); assert.deepEqual(f.recovery.records(), before); assert.equal(f.c.getSnapshot().canonicalRequired, true);
});

for (const status of ['404', '503', 'network', 'malformed'] as const) test(`a failed post-recovery result GET (${status}) cannot reuse an old UNKNOWN check`, async t => {
  const f = await setup(t, 'prepareCharge', 'network'); f.advance(30000); await f.c.revalidate();
  f.fixture.adapter.getMyTransactionResultByKey = async () => {
    if (status === 'network') throw new TypeError('network');
    if (status === 'malformed') return { status: 'UNKNOWN', checked_at: 'not-a-date' };
    throw new ManagementReadError(Number(status), { code: 'FIXTURE_FAILURE', message: status, request_id: 'retry', retryable: false });
  };
  await f.c.confirm(); await f.c.retryOriginal(); assert.equal(f.calls.length, 1); assert.equal(f.c.getSnapshot().retryOriginalAllowed, false);
});

test('a plain transport UNKNOWN with an in-memory body but no POST 429 cannot authorize replay', async t => {
  const f = chargeSetup(t, false), c = f.controller; f.fixture.setScenario('unknown'); await f.prepare();
  f.access.online = false; await c.revalidate(); f.access.online = true; await c.revalidate();
  await c.confirm(); const writes = f.fixture.inspect().writes; await c.retryOriginal();
  assert.equal(f.fixture.inspect().writes, writes); assert.equal(c.getSnapshot().retryOriginalAllowed, false);
});

test('a retried POST that loses transport cannot reuse the earlier POST 429 as resend permission', async t => {
  const f = await setup(t, 'prepareCharge', 'network'); f.advance(30000); await f.c.revalidate();
  f.fixture.setScenario('unknown'); await f.c.retryOriginal(); await f.c.confirm(); await f.c.retryOriginal();
  assert.equal(f.calls.length, 2); assert.equal(f.c.getSnapshot().retryOriginalAllowed, false); assert.equal(f.recovery.records()[0].key, f.record.key);
});

test('a renewed prepare POST 429 requires its new full wait and a fresh result GET', async t => {
  const f = await setup(t, 'prepareCharge', 'network'); f.advance(30000); await f.c.revalidate(); f.fixture.setScenario('rate-limited');
  await f.c.retryOriginal(); assert.equal(f.calls.length, 2); assert.equal(f.c.getSnapshot().canonicalRequired, true);
  f.advance(29999); await f.c.retryOriginal(); assert.equal(f.calls.length, 2);
  f.advance(1); await f.c.retryOriginal(); assert.equal(f.calls.length, 2);
  await f.c.confirm(); await f.c.retryOriginal(); assert.equal(f.calls.length, 3); assert.deepEqual(f.calls[0], f.calls[2]);
});

test('PENDING observed before a late POST 429 still forbids replay of that request', async t => {
  const f = chargeSetup(t, false), c = f.controller; await f.prepare(); await f.receive(); let reject!: (error: Error) => void, posts = 0;
  f.fixture.adapter.completeCharge = async () => { posts++; return new Promise((_resolve, no) => { reject = no; }); };
  f.fixture.adapter.getMyTransactionResultByKey = async () => ({ status: 'PENDING', checked_at: checkedAt });
  const post = c.complete(); await new Promise<void>(resolve => setImmediate(resolve)); f.advance(10000); await c.confirm();
  reject(new ManagementReadError(429, { code: 'RATE_LIMITED', message: 'late', request_id: 'retry', retryable: true }, '30')); await post;
  f.advance(30000); await c.retryOriginal(); assert.equal(posts, 1); assert.equal(c.getSnapshot().retryOriginalAllowed, false);
});

for (const invalid of ['version', 'operator', 'cancelled'] as const) test(`complete retry cannot use a stale or inconsistent ${invalid} after revalidation`, async t => {
  const f = await setup(t, 'completeCharge', 'network'), get = f.fixture.adapter.getCharge;
  f.fixture.adapter.getCharge = async (...args) => {
    const charge = await get(...args); if (charge.status !== 'PREPARED') throw new Error('expected preparation');
    return invalid === 'cancelled' ? { ...charge, status: 'CANCELLED' } : { ...charge, ...(invalid === 'version' ? { version: '2' } : { assigned_operator_account_id: 'other' }) };
  };
  f.advance(30000); await f.c.revalidate(); await f.c.retryOriginal(); assert.equal(f.calls.length, 1);
  assert.equal(f.c.getSnapshot().cash, 'received'); assert.equal(f.c.getSnapshot().retryOriginalAllowed, false);
});

test('retry UI enables only the fixed prepare original while ordinary cash operations remain blocked', async t => {
  const f = await setup(t, 'prepareCharge', 'network'); assert.match(retryButton(page(f))!, /disabled/);
  f.advance(30000); await f.c.revalidate(); assert.doesNotMatch(retryButton(page(f))!, /disabled/);
  assert.match(page(f), /UNKNOWNは未成立の証明ではありません/); assert.equal(f.c.getSnapshot().canonicalRequired, true);
  await f.c.prepare(); await f.c.complete(); await f.c.cancel('not allowed'); assert.equal(f.calls.length, 1);
  assert.equal(f.recovery.records()[0].key, f.record.key);
});

test('the retry button also observes live MFA qualification before a controller notification', async t => {
  const f = await setup(t, 'prepareCharge', 'network'); f.advance(30000); await f.c.revalidate();
  assert.doesNotMatch(retryButton(page(f))!, /disabled/); f.access.businessMfa = false;
  assert.match(retryButton(page(f))!, /disabled/); await f.c.retryOriginal(); assert.equal(f.calls.length, 1);
});
