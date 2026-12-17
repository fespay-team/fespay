import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createRegisterController, type RegisterController } from '../register/controller';
import type { RegisterLease } from '../register/recovery';
import { registerFailure } from '../register/fixture';
import { registerHarness } from './registerSupport';

type Harness = ReturnType<typeof registerHarness>;

async function review(h: Harness, c: RegisterController) {
  await c.load();
  c.edit(h.payer.issueQrToken(h.scope.eventId).token, '1000');
  await c.resolve();
  assert.equal(c.getSnapshot().preview?.subject.account_id, h.payerId);
  c.review(true);
}

for (const field of ['payer_account_id', 'amount', 'event_id', 'shop_id', 'register_id'] as const) {
  test(`R1 refuses a different ${field} after response loss and reconnect`, async () => {
    const h = registerHarness();
    h.scenario('lost-response');
    let mismatch = true;
    const c = h.controller({ ...h.adapter, getPaymentRequest: async (...args) => {
      const request = await h.adapter.getPaymentRequest(...args);
      return mismatch ? { ...request, [field]: field === 'amount' ? '999' : '00000008-0000-4000-8000-000000000002' } : request;
    } });
    await review(h, c);
    await c.create();
    const key = c.getSnapshot().record!.key;
    h.access.online = false;
    c.invalidate();
    assert.equal(c.getSnapshot().preview, undefined);
    h.access.online = true;
    await c.refresh();
    assert.equal(c.getSnapshot().request, undefined);
    assert.equal(c.getSnapshot().validated, false);
    assert.equal(c.canCancel(), false);
    assert.equal(c.getSnapshot().record?.key, key);

    mismatch = false;
    await c.refresh();
    assert.equal(c.getSnapshot().phase, 'awaiting');
    assert.equal(c.getSnapshot().request?.payer_account_id, h.payerId);
    assert.equal(h.sends(), 1);
    assert.ok(![...h.data.values()].join().includes(h.payerId));
  });
}

test('R1 keeps the reviewed payer when a peer resolves the same create key to a request ID', async () => {
  const h = registerHarness();
  h.scenario('lost-response');
  const c = h.controller({ ...h.adapter, getPaymentRequest: async (...args) => ({
    ...await h.adapter.getPaymentRequest(...args), payer_account_id: '00000008-0000-4000-8000-000000000002'
  }) });
  await review(h, c);
  await c.create();
  const peer = h.controller();
  await peer.load();
  assert.equal(peer.getSnapshot().phase, 'awaiting');
  assert.ok(peer.getSnapshot().record?.requestId);
  c.invalidate();
  await c.refresh();
  assert.equal(c.getSnapshot().request, undefined);
  assert.equal(c.getSnapshot().validated, false);
  assert.equal(h.sends(), 1);
});

// The first 429 makes a manual retry eligible. Its delayed response belongs to that same key.
async function timeoutRetry(t: TestContext, lease: RegisterLease = { run: task => task() }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = registerHarness();
  let started!: () => void, reject!: (error: unknown) => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const response = new Promise<never>((_, fail) => { reject = fail; });
  let posts = 0;
  const adapter = { ...h.adapter, createPaymentRequest: async () => {
    if (++posts !== 2) throw registerFailure(429, 'RATE_LIMITED', 'wait', '30');
    started();
    return response;
  } };
  const c = createRegisterController({ scope: h.scope, adapter, lease, recovery: h.recovery,
    access: () => h.access, now: h.mono, poll: false });
  await review(h, c);
  await c.create();
  h.advance(30000);
  await c.refresh();
  assert.equal(c.getSnapshot().retryAllowed, true);
  const sending = c.retryOriginal();
  await entered;
  t.mock.timers.tick(10000);
  await sending;
  assert.equal(c.getSnapshot().phase, 'checking');
  return { h, c, posts: () => posts, async accepted() {
    reject(registerFailure(202, 'REQUEST_IN_PROGRESS', 'accepted'));
    await new Promise<void>(resolve => setImmediate(resolve));
  } };
}

test('R2 a delayed 202 on a timed-out retry survives UNKNOWN and prevents another POST', async t => {
  const { h, c, posts, accepted } = await timeoutRetry(t);
  const original = h.recovery.records()[0];
  await accepted();
  await c.refresh();
  assert.equal(c.getSnapshot().commandStatus, 'UNKNOWN');
  const retryAllowed = c.getSnapshot().retryAllowed;
  await c.retryOriginal();
  assert.deepEqual({ retryAllowed, posts: posts(), pending: h.recovery.records()[0].pendingObserved },
    { retryAllowed: false, posts: 2, pending: true });
  assert.deepEqual(h.recovery.records(), [{ ...original, pendingObserved: true }]);
  const peer = h.controller();
  await peer.load();
  assert.equal(peer.getSnapshot().record?.pendingObserved, true);
});

for (const change of ['removed', 'key', 'operation', 'shop'] as const) {
  test(`R2 a delayed 202 leaves the journal intact after a change to ${change}`, async t => {
    const { h, posts, accepted } = await timeoutRetry(t);
    const original = h.recovery.records()[0];
    if (change === 'removed') h.recovery.remove(original);
    if (change === 'key') h.recovery.put({ ...original, key: 'replacement' }, original);
    if (change === 'operation') h.recovery.put({ ...original, operation: 'cancelPaymentRequest' }, original);
    if (change === 'shop') h.recovery.put({ ...original, shopId: crypto.randomUUID() }, original);
    const expected = h.recovery.records();
    await accepted();
    assert.deepEqual(h.recovery.records(), expected);
    assert.equal(posts(), 2);
  });
}

test('R2 an offline generation keeps acceptance in memory until fresh same-key recovery', async t => {
  const { h, c, posts, accepted } = await timeoutRetry(t);
  h.access.online = false;
  c.invalidate();
  const original = h.recovery.records()[0];
  await accepted();
  assert.deepEqual(h.recovery.records(), [original]);
  assert.equal(c.getSnapshot().validated, false);
  h.access.online = true;
  await c.refresh();
  assert.equal(c.getSnapshot().commandStatus, 'UNKNOWN');
  assert.equal(c.getSnapshot().retryAllowed, false);
  assert.equal(h.recovery.records()[0].pendingObserved, true);
  await c.retryOriginal();
  assert.equal(posts(), 2);
});

for (const change of ['generation', 'replacement'] as const) {
  test(`R2 rechecks ${change} after acquiring the late-response lock`, async t => {
    let block = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    const lease: RegisterLease = { async run(task) {
      if (block) { waiting = true; await gate; }
      return task();
    } };
    const { h, c, posts, accepted } = await timeoutRetry(t, lease);
    // UNKNOWN would ordinarily re-enable the earlier 429 retry.
    await c.refresh(false);
    assert.equal(c.getSnapshot().retryAllowed, true);
    block = true;
    await accepted();
    assert.equal(waiting, true);
    assert.equal(c.getSnapshot().retryAllowed, false);
    assert.equal(h.recovery.records()[0].pendingObserved, undefined);
    const original = h.recovery.records()[0];
    if (change === 'generation') c.invalidate();
    else h.recovery.put({ ...original, key: 'another-command' }, original);
    const expected = h.recovery.records();
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(h.recovery.records(), expected);
    await c.refresh();
    assert.equal(h.recovery.records()[0].pendingObserved, change === 'generation' ? true : undefined);
    await c.retryOriginal();
    assert.equal(posts(), 2);
  });
}
