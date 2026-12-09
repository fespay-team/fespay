import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ManagementReadError } from '../adapter';
import { checkedAt, eventIds, events } from '../fixtures';
import { ReceptionChargePage } from '../pages/ReceptionCharge';
import { chargeSetup } from './chargeSupport';

const event = eventIds[0];
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const failure = (status: number, wait?: string) => new ManagementReadError(status,
  { code: 'FIXTURE_FAILURE', message: 'issue 70', request_id: 'fixture', retryable: true }, wait);

test('R1 opening another visitor’s cancelled preparation only uses cash facts for that ID', async t => {
  const f = chargeSetup(t), c = f.controller, a = f.fixture.adapter;
  const token = await f.fixture.issueFixtureToken(event, 'RECEPTION_IDENTITY', {
    account_id: 'fixture-B', display_name: 'B', verification_code: 'B-700',
  });
  const b = await a.prepareCharge(event, { identity_token: token, amount: '700' }, 'prepare-B');
  await c.list(); await f.prepare(); await f.receive(); await c.complete(); await c.transaction();
  const first = c.getSnapshot().charge!;
  await a.cancelUnreceivedCharge(event, b.charge_id, { expected_version: b.version, reason: '未受領', cash_not_received_confirmed: true }, 'cancel-B');
  await c.open(b);
  assert.equal(c.getSnapshot().charge?.charge_id, b.charge_id);
  assert.equal(c.getSnapshot().cashConflict, false);
  assert.equal(c.getSnapshot().cash, 'unknown');
  assert.equal(c.getSnapshot().transaction, undefined);
  c.another(); assert.equal(c.getSnapshot().status, 'input');
  await c.open(first); assert.equal(c.getSnapshot().cash, 'received');
  assert.equal(f.fixture.inspect().transactions.length, 1);
});

for (const transition of ['session', 'actor'] as const) test(`R2 delayed QR cannot cross ${transition} generations`, async t => {
  const f = chargeSetup(t), c = f.controller, a = f.fixture.adapter;
  const resolveQr = a.resolveQrToken, originalActor = f.access.authority.accountId;
  const entered = deferred<void>(), release = deferred<void>();
  a.resolveQrToken = async body => {
    const result = await resolveQr(body); entered.resolve(); await release.promise; return result;
  };
  c.edit(await f.fixture.issueFixtureToken(event), '1000'); const resolving = c.resolve(); await entered.promise;
  if (transition === 'session') f.access.authenticated = false; else f.access.authority.accountId = 'other';
  await c.revalidate(); f.access.authenticated = true; f.access.authority.accountId = originalActor; await c.revalidate();
  release.resolve(); await resolving; await c.prepare();
  assert.equal(f.fixture.inspect().writes, 0); assert.equal(c.getSnapshot().target, undefined);
  assert.equal(c.getSnapshot().reviewed, false); assert.equal(f.recovery.records().length, 0);
  const token = await f.fixture.issueFixtureToken(event, 'RECEPTION_IDENTITY', { account_id: 'B', display_name: 'B', verification_code: 'B-700' });
  c.edit(token, '700'); await c.prepare(); assert.equal(f.fixture.inspect().writes, 0);
  await c.resolve(); await c.prepare(); assert.equal(c.getSnapshot().charge?.target.account_id, 'B');
});

for (const reload of [false, true]) test(`R3 shared wait between journal and POST, reload=${reload}`, async t => {
  const f = chargeSetup(t, false), c = f.controller;
  const set = f.storage.setItem; let inject = true;
  f.storage.setItem = (key, value) => {
    set(key, value);
    if (inject && JSON.parse(value).records?.[0]?.key) { inject = false; f.recovery.addWait(event, '30'); }
  };
  const post = t.mock.method(f.fixture.adapter, 'prepareCharge');
  const token = await f.prepare('700'), original = f.recovery.records()[0];
  assert.equal(post.mock.callCount(), 0);
  f.access.online = false; await c.revalidate(); f.access.online = true; await c.revalidate();
  if (reload) f.leases[0].release();
  const current = reload ? f.build() : c;
  f.advance(29999); await current.retryOriginal(); f.advance(1); await current.confirm(); await current.revalidate();
  assert.equal(post.mock.callCount(), 0); assert.match(current.getSnapshot().message, /結果不明/);
  await current.retryOriginal(); assert.equal(post.mock.callCount(), reload ? 0 : 1);
  if (!reload) assert.deepEqual(post.mock.calls[0].arguments, [event, { identity_token: token, amount: '700' }, original.key]);
});

test('R4 late POST 429 after PENDING resumes automatic original-key GET after the longest wait', async t => {
  const f = chargeSetup(t), c = f.controller, a = f.fixture.adapter; await f.prepare(); await f.receive();
  const response = deferred<never>(), entered = deferred<void>();
  const post = t.mock.method(a, 'completeCharge', () => { entered.resolve(); return response.promise; });
  const get = t.mock.method(a, 'getMyTransactionResultByKey', async () => ({ status: 'PENDING', checked_at: checkedAt }));
  const writing = c.complete(); await entered.promise; f.advance(10000); await c.confirm();
  const original = f.recovery.records()[0]; assert.equal(get.mock.callCount(), 1);
  f.recovery.addWait(event, '30'); await c.revalidate('storage');
  response.reject(failure(429, '5')); await writing; f.advance(29999);
  assert.equal(get.mock.callCount(), 1); f.advance(1); f.advance(5000); await flush();
  assert.deepEqual(get.mock.calls.map(call => call.arguments), Array(2).fill([event, 'completeCharge', original.key]));
  await c.retryOriginal(); assert.equal(post.mock.callCount(), 1); assert.equal(c.getSnapshot().cash, 'received');
});

for (const status of [503, 404]) test(`R5 same screen can retry settled preparation after ${status}`, async t => {
  const f = chargeSetup(t), c = f.controller, a = f.fixture.adapter;
  await f.prepare(); await f.receive(); await c.complete(); const charge = c.getSnapshot().charge!;
  assert.equal(f.recovery.records().length, 0);
  const get = t.mock.method(a, 'getCharge'); get.mock.mockImplementationOnce(async () => { throw failure(status); });
  f.access.online = false; await c.revalidate(); f.access.online = true; await c.revalidate();
  c.another(); assert.equal(c.getSnapshot().canonicalRequired, true);
  const actor = { fixture: f.fixture, access: () => f.access, controller: () => c, subscribe: c.subscribe,
    revalidate: c.revalidate, setScenario: f.fixture.setScenario, dispose: c.suspend, getSnapshot: () => ({ locked: false }) };
  const html = renderToStaticMarkup(createElement(ReceptionChargePage, { event: events[0], actor }));
  const button = html.match(/<button[^>]*>準備IDで正本を取得<\/button>/)?.[0];
  assert.ok(button); assert.doesNotMatch(button, /disabled/);
  await c.refresh(); await c.transaction(); assert.equal(c.getSnapshot().transaction?.transaction_id, charge.transaction_id);
  c.another(); assert.equal(c.getSnapshot().status, 'input');
  assert.deepEqual(get.mock.calls.map(call => call.arguments), [[event, charge.charge_id], [event, charge.charge_id]]);
  assert.equal(f.fixture.inspect().writes, 2); assert.equal(f.fixture.inspect().transactions.length, 1);
});
