import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { RegisterAdapter } from '../register/contracts';
import { createRegisterController } from '../register/controller';
import { registerFailure } from '../register/fixture';
import { createBody, registerHarness } from './registerSupport';

type Harness = ReturnType<typeof registerHarness>;

async function approve(h: Harness) {
  const request = h.c.getSnapshot().request!;
  await h.payer.approvePaymentRequest(h.scope, request.payment_request_id, {
    approved: true, expected_version: request.version, content_version: request.content_version,
  });
}

async function limitedCancel() {
  const h = registerHarness();
  const request = await h.create();
  const createKey = h.c.getSnapshot().record!.key;
  h.scenario('rate-limited');
  await h.c.cancel('cancel before approval');
  const cancel = h.recovery.records()[0];
  assert.equal(cancel.operation, 'cancelPaymentRequest');
  assert.ok(cancel.key && cancel.key !== createKey);
  assert.equal(cancel.requestId, request.payment_request_id);
  assert.equal(h.c.getSnapshot().retryAt, 30000);
  assert.equal(h.sends(), 2);
  return { h, cancel };
}

test('R4 paid request after cancellation 429 can finish with its original cancellation receipt and no retry', async () => {
  const { h, cancel } = await limitedCancel();
  await approve(h);
  h.advance(29999);
  await h.c.refresh();
  await h.c.retryOriginal();
  await h.c.next();
  assert.equal(h.c.getSnapshot().retryAt, 30000);
  assert.equal(h.c.getSnapshot().transaction, undefined);
  assert.equal(h.sends(), 2);
  h.advance(1);
  await h.c.refresh();
  const peer = h.controller();
  await peer.load();
  assert.deepEqual(peer.getSnapshot().record, cancel);
  await h.c.refresh();
  const paid = h.c.getSnapshot();
  assert.equal(paid.phase, 'succeeded');
  assert.equal(paid.request?.status, 'SUCCEEDED');
  assert.equal(paid.commandStatus, 'UNKNOWN');
  assert.equal(paid.transaction?.transaction_id, paid.request?.transaction_id);
  assert.equal(h.server.inspect().transactions.length, 1);
  assert.deepEqual(paid.record, cancel);
  const canNext = h.c.canNext();
  await h.c.retryOriginal();
  await h.c.next();
  await peer.refresh();
  assert.equal(h.sends(), 2);
  assert.deepEqual({
    canNext, retryAllowed: paid.retryAllowed, receipt: h.recovery.finished(cancel),
    phase: h.c.getSnapshot().phase, locked: h.c.getSnapshot().locked, peerLocked: peer.getSnapshot().locked,
  }, { canNext: true, retryAllowed: false, receipt: true, phase: 'input', locked: false, peerLocked: false });
});

for (const fault of ['unpaid', 'unavailable', 'mismatch', 'foreign shop', 'foreign event', 'revoked'] as const) {
  test(`R4 cancellation UNKNOWN cannot finish with ${fault} evidence`, async () => {
    const { h, cancel } = await limitedCancel();
    if (fault !== 'unpaid') await approve(h);
    const transaction = h.adapter.getTransaction;
    const detail = h.adapter.getPaymentRequest;
    if (fault === 'unavailable') h.adapter.getTransaction = async () => {
      throw registerFailure(503, 'DEPENDENCY_UNAVAILABLE', 'temporary');
    };
    if (fault === 'mismatch') h.adapter.getTransaction = async (...args) => ({
      ...await transaction(...args), amount: '1',
    });
    if (fault === 'foreign shop' || fault === 'foreign event') {
      const field = fault === 'foreign shop' ? 'shop_id' : 'event_id';
      h.adapter.getPaymentRequest = async (...args) => ({ ...await detail(...args), [field]: crypto.randomUUID() });
    }
    if (fault === 'revoked') h.context.grants[5].active = false;
    h.advance(30000);
    await h.c.refresh();
    if (fault !== 'revoked') assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
    if (fault === 'unavailable' || fault === 'mismatch') assert.equal(h.c.getSnapshot().request?.status, 'SUCCEEDED');
    assert.equal(h.c.getSnapshot().transaction, undefined);
    assert.equal(h.c.canNext(), false);
    await h.c.next();
    assert.equal(h.c.getSnapshot().locked, true);
    assert.deepEqual(h.recovery.records(), [cancel]);
    assert.equal(h.recovery.finished(cancel), false);
    assert.equal(h.sends(), 2);
  });
}

test('R4 real cancellation PENDING keeps its key even after payer approval', async () => {
  const h = registerHarness();
  await h.create();
  h.scenario('pending');
  await h.c.cancel('pending cancellation');
  const original = h.recovery.records()[0];
  assert.equal(original.pendingObserved, true);
  await approve(h);
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().phase, 'succeeded');
  assert.equal(h.c.getSnapshot().commandStatus, 'PENDING');
  assert.equal(h.c.getSnapshot().retryAllowed, false);
  await h.c.next();
  assert.deepEqual(h.recovery.records(), [original]);
  assert.equal(h.recovery.finished(original), false);
  assert.equal(h.sends(), 2);
});

async function timedOutCreate(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = registerHarness();
  const token = await h.prepare();
  const posts: Parameters<RegisterAdapter['createPaymentRequest']>[] = [];
  const lookups: Parameters<RegisterAdapter['getMyTransactionResultByKey']>[] = [];
  const create = h.adapter.createPaymentRequest;
  const lookup = h.adapter.getMyTransactionResultByKey;
  let entered!: () => void, reject!: (error: Error) => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const delayed = new Promise<never>((_, fail) => { reject = fail; });
  h.adapter.createPaymentRequest = async (...args) => {
    posts.push(structuredClone(args));
    entered();
    return posts.length === 1 ? delayed : create(...args);
  };
  h.adapter.getMyTransactionResultByKey = async (...args) => {
    lookups.push(args);
    return lookup(...args);
  };
  const sending = h.c.create();
  await started;
  const record = h.recovery.records()[0];
  assert.deepEqual(posts[0], [h.scope.eventId, createBody(h, token), record.key]);
  h.advance(9999);
  t.mock.timers.tick(9999);
  assert.equal(h.c.getSnapshot().busy, true);
  h.advance(1);
  t.mock.timers.tick(1);
  await sending;
  assert.equal(h.c.getSnapshot().phase, 'checking');
  assert.equal(h.c.getSnapshot().busy, false);
  assert.equal(h.c.getSnapshot().retryAt, undefined);
  return { h, posts, lookups, record, async deliver(seconds = '30') {
    reject(registerFailure(429, 'RATE_LIMITED', 'late response', seconds));
    await new Promise<void>(resolve => setImmediate(resolve));
  } };
}

test('R5 late initial POST 429 permits one explicit same-body same-key retry only after fresh UNKNOWN', async t => {
  const { h, posts, lookups, record, deliver } = await timedOutCreate(t);
  await deliver();
  assert.equal(h.c.getSnapshot().retryAt, 40000);
  h.advance(29999);
  await h.c.refresh();
  await h.c.retryOriginal();
  assert.equal(lookups.length, 0);
  assert.equal(posts.length, 1);
  h.advance(1);
  await h.c.retryOriginal();
  assert.equal(posts.length, 1);
  await h.c.refresh();
  const state = h.c.getSnapshot();
  assert.deepEqual(lookups, [[h.scope.eventId, record.operation, record.key]]);
  assert.equal(state.validated, true);
  assert.equal(state.retryAt, undefined);
  assert.equal(state.commandStatus, 'UNKNOWN');
  assert.equal(state.locked, true);
  assert.equal(posts.length, 1);
  await h.c.retryOriginal();
  assert.deepEqual({ retryAllowed: state.retryAllowed, posts: posts.length }, { retryAllowed: true, posts: 2 });
  assert.deepEqual(posts[1], posts[0]);
  assert.deepEqual(lookups[1], lookups[0]);
  assert.equal(h.c.getSnapshot().phase, 'awaiting');
});

test('R5 a short late POST wait cannot shorten a GET wait or restore a lost body in another controller', async t => {
  const { h, posts, deliver } = await timedOutCreate(t);
  h.scenario('read-rate-limited');
  await h.c.refresh(false);
  assert.equal(h.c.getSnapshot().retryAt, 40000);
  await deliver('5');
  assert.equal(h.recovery.waits(h.scope.eventId).length, 2);
  h.advance(5000);
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().retryAt, 40000);
  await h.c.retryOriginal();
  h.advance(25000);
  const peer = h.controller();
  await h.c.refresh();
  await peer.load();
  assert.equal(peer.getSnapshot().commandStatus, 'UNKNOWN');
  assert.equal(peer.getSnapshot().retryAllowed, false);
  await peer.retryOriginal();
  assert.equal(posts.length, 1);
});

test('R5 PENDING before a late 429 blocks retries after UNKNOWN', async t => {
  const { h, posts, deliver } = await timedOutCreate(t);
  const lookup = h.adapter.getMyTransactionResultByKey;
  h.adapter.getMyTransactionResultByKey = async () => ({ status: 'PENDING', checked_at: new Date().toISOString() });
  await h.c.refresh(false);
  assert.equal(h.recovery.records()[0].pendingObserved, true);
  await deliver();
  h.adapter.getMyTransactionResultByKey = lookup;
  h.advance(30000);
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
  assert.equal(h.c.getSnapshot().retryAllowed, false);
  await h.c.retryOriginal();
  assert.equal(posts.length, 1);
});

test('R5 a late 429 cannot qualify a replacement key for retry', async t => {
  const { h, posts, record, deliver } = await timedOutCreate(t);
  const replacement = { ...record, key: crypto.randomUUID() };
  h.recovery.put(replacement, record);
  await h.c.refresh();
  await deliver();
  h.advance(30000);
  await h.c.refresh();
  assert.deepEqual(h.recovery.records(), [replacement]);
  assert.equal(h.c.getSnapshot().retryAllowed, false);
  await h.c.retryOriginal();
  assert.equal(posts.length, 1);
});

test('R5 on-time 429 requires restored access and rechecks the grant before the exact original POST', async () => {
  const h = registerHarness();
  const create = h.adapter.createPaymentRequest;
  const posts: Parameters<RegisterAdapter['createPaymentRequest']>[] = [];
  h.adapter.createPaymentRequest = async (...args) => {
    posts.push(structuredClone(args));
    return create(...args);
  };
  h.scenario('rate-limited');
  await h.prepare();
  await h.c.create();
  h.advance(30000);
  h.access.authenticated = false;
  h.c.invalidate();
  await h.c.refresh();
  await h.c.retryOriginal();
  assert.equal(posts.length, 1);
  h.access.authenticated = true;
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().retryAllowed, true);
  h.context.grants[5].active = false;
  await h.c.retryOriginal();
  assert.equal(posts.length, 1);
  h.context.grants[5].active = true;
  await h.c.refresh();
  assert.equal(posts.length, 1);
  await h.c.retryOriginal();
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1], posts[0]);
  assert.equal(h.c.getSnapshot().phase, 'awaiting');
});

test('R5 a PENDING lookup crossing a late POST 429 still blocks the next UNKNOWN', async t => {
  const { h, posts, deliver } = await timedOutCreate(t);
  const lookup = h.adapter.getMyTransactionResultByKey;
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  h.adapter.getMyTransactionResultByKey = async () => {
    entered();
    await new Promise<void>(resolve => { release = resolve; });
    return { status: 'PENDING', checked_at: new Date().toISOString() };
  };
  const reading = h.c.refresh(false);
  await started;
  await deliver();
  release();
  await reading;
  h.adapter.getMyTransactionResultByKey = lookup;
  h.advance(30000);
  await h.c.refresh();
  await h.c.retryOriginal();
  assert.equal(h.recovery.records()[0].pendingObserved, true);
  assert.equal(posts.length, 1);
});

test('R5 a peer observing PENDING during a shared 429 blocks the sender before the peer refreshes again', async t => {
  const { h, posts, deliver } = await timedOutCreate(t);
  const peer = h.controller({
    ...h.adapter,
    async getMyTransactionResultByKey() {
      await deliver();
      return { status: 'PENDING', checked_at: new Date().toISOString() };
    },
  });
  await peer.load();
  h.advance(30000);
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
  await h.c.retryOriginal();
  assert.equal(posts.length, 1);
  assert.equal(h.recovery.records()[0].pendingObserved, true);
});

for (const change of ['grant', 'wait', 'journal', 'generation', 'transaction'] as const) {
  test(`R4 final transaction read cannot close the payment after a change to ${change}`, async () => {
    const { h, cancel } = await limitedCancel();
    await approve(h);
    h.advance(30000);
    await h.c.refresh();
    assert.equal(h.c.canNext(), true);
    const get = h.adapter.getTransaction;
    let reads = 0;
    h.adapter.getTransaction = async (...args) => {
      const tx = await get(...args);
      if (++reads === 2) {
        if (change === 'grant') h.context.grants[5].active = false;
        if (change === 'wait') h.recovery.addWait(h.scope.eventId, '30');
        if (change === 'journal') h.recovery.put({ ...cancel, key: 'replaced' }, cancel);
        if (change === 'generation') h.c.invalidate();
        if (change === 'transaction') return { ...tx, transaction_id: crypto.randomUUID() };
      }
      return tx;
    };
    await h.c.next();
    assert.equal(reads, 2);
    assert.equal(h.recovery.finished(cancel), false);
    assert.equal(h.c.getSnapshot().locked, true);
    assert.equal(h.sends(), 2);
  });
}

test('R5 a grant revoked during the final UNKNOWN lookup prevents the retry POST', async t => {
  const { h, posts, deliver } = await timedOutCreate(t);
  await deliver();
  h.advance(30000);
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().retryAllowed, true);
  const lookup = h.adapter.getMyTransactionResultByKey;
  h.adapter.getMyTransactionResultByKey = async (...args) => {
    const result = await lookup(...args);
    h.context.grants[5].active = false;
    return result;
  };
  await h.c.retryOriginal();
  assert.equal(posts.length, 1);
});

test('R4 a cancel receipt records UNKNOWN, excludes pending peers and cannot release a newer payment', async () => {
  const { h, cancel } = await limitedCancel();
  const peer = h.controller();
  await peer.load();
  await approve(h);
  h.advance(30000);
  await h.c.next();
  const slot = JSON.parse(h.storage.getItem(`fespay:m05:v1:${cancel.actorId}:record:${cancel.id}`)!);
  const { finishedAt, cancelResult, terminalConfirmed, ...retained } = slot;
  assert.ok(finishedAt > 0);
  assert.equal(terminalConfirmed, true);
  assert.equal(cancelResult, 'UNKNOWN');
  assert.deepEqual(retained, cancel);
  assert.equal(h.recovery.finished({ ...cancel, pendingObserved: true }), false);
  for (const field of ['actorId', 'eventId', 'shopId', 'registerId', 'requestId', 'key', 'id']) {
    assert.equal(h.recovery.finished({ ...cancel, [field]: crypto.randomUUID() }), false);
  }
  h.scenario('normal');
  await h.create('700');
  const current = h.c.getSnapshot().record;
  await peer.refresh();
  assert.deepEqual(peer.getSnapshot().record, current);
  assert.equal(peer.getSnapshot().locked, true);
  assert.equal(h.server.inspect().transactions.length, 1);
  assert.equal(h.sends(), 3);
});

test('R4 a paid request and an UNKNOWN cancellation without a POST 429 remain locked', async () => {
  const h = registerHarness();
  await h.create();
  h.scenario('unknown');
  await h.c.cancel('disconnected');
  await approve(h);
  await h.c.refresh();
  const cancel = h.recovery.records()[0];
  assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
  assert.equal(h.c.getSnapshot().phase, 'succeeded');
  assert.equal(h.c.canNext(), false);
  await h.c.next();
  assert.deepEqual(h.recovery.records(), [cancel]);
});

test('R4 a changed approval version disables both the retry button and the cancel retry', async () => {
  const { h } = await limitedCancel();
  const detail = h.adapter.getPaymentRequest;
  h.adapter.getPaymentRequest = async (...args) => ({ ...await detail(...args), version: '2' });
  h.advance(30000);
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().request?.version, '2');
  assert.equal(h.c.getSnapshot().retryAllowed, false);
  await h.c.retryOriginal();
  assert.equal(h.sends(), 2);
});

for (const accepted of ['202', 'PENDING'] as const) {
  test(`R4 cancel 429 followed by ${accepted} and UNKNOWN cannot use the paid exception`, async () => {
    const { h, cancel } = await limitedCancel();
    h.advance(30000);
    if (accepted === '202') {
      await h.c.refresh();
      assert.equal(h.c.getSnapshot().retryAllowed, true);
      h.scenario('pending');
      await h.c.retryOriginal();
      assert.equal(h.sends(), 3);
    } else {
      h.adapter.getMyTransactionResultByKey = async () => ({ status: 'PENDING', checked_at: new Date().toISOString() });
      await h.c.refresh();
    }
    await approve(h);
    h.adapter.getMyTransactionResultByKey = async () => ({ status: 'UNKNOWN', checked_at: new Date().toISOString() });
    await h.c.refresh();
    assert.equal(h.c.getSnapshot().phase, 'succeeded');
    assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
    assert.equal(h.c.canNext(), false);
    await h.c.next();
    assert.deepEqual(h.recovery.records(), [{ ...cancel, pendingObserved: true }]);
  });
}

test('R5 a previous create 429 only shares its wait with a new cancellation on the same journal', async t => {
  const { h, posts, deliver } = await timedOutCreate(t);
  // Another endpoint has confirmed the create while its transport response is still outstanding.
  const server = h.server.merchant(h.scope, () => h.access);
  await server.createPaymentRequest(...posts[0]);
  await h.c.refresh();
  h.scenario('unknown');
  await h.c.cancel('new command');
  const cancel = h.recovery.records()[0];
  assert.equal(cancel.operation, 'cancelPaymentRequest');
  await deliver();
  assert.equal(h.c.getSnapshot().retryAt, 40000);
  h.advance(30000);
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
  assert.equal(h.c.getSnapshot().retryAllowed, false);
  await h.c.retryOriginal();
  assert.equal(h.sends(), 1);
  assert.deepEqual(h.recovery.records(), [cancel]);
});

for (const change of ['generation', 'replacement', 'wait', 'sign-out'] as const) {
  test(`R5 original retry rechecks ${change} after queued Web Lock acquisition`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = registerHarness();
    let queued!: () => void, release!: () => void, post!: () => void;
    const waiting = new Promise<void>(resolve => { queued = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { post = resolve; });
    let posts = 0;
    const c = createRegisterController({
      scope: h.scope, recovery: h.recovery, access: () => h.access, now: h.mono, poll: false,
      lease: { async run(work) {
        if (posts) { queued(); await gate; }
        return work();
      } },
      adapter: { ...h.adapter, async createPaymentRequest() {
        posts++;
        post();
        await new Promise<void>(resolve => setTimeout(resolve, 11000));
        throw registerFailure(429, 'RATE_LIMITED', 'late wait', '30');
      } },
    });
    await c.load();
    c.edit(h.payer.issueQrToken(h.scope.eventId).token, '1000');
    await c.resolve();
    c.review(true);
    const sending = c.create();
    await started;
    t.mock.timers.tick(10000);
    await sending;
    t.mock.timers.tick(1000);
    await new Promise<void>(resolve => setImmediate(resolve));
    h.advance(30000);
    await c.refresh();
    assert.equal(c.getSnapshot().retryAllowed, true);
    const retry = c.retryOriginal();
    await waiting;
    const original = h.recovery.records()[0];
    if (change === 'generation') c.invalidate();
    if (change === 'replacement') h.recovery.put({ ...original, key: 'other-tab' }, original);
    if (change === 'wait') h.recovery.addWait(h.scope.eventId, '30');
    if (change === 'sign-out') h.access.authenticated = false;
    const expected = h.recovery.records();
    release();
    await retry;
    assert.equal(posts, 1);
    assert.deepEqual(h.recovery.records(), expected);
  });
}

test('R5 late 429 during sign-out only permits a fresh same-actor recovery, without automatic POST', async t => {
  const { h, posts, deliver, record } = await timedOutCreate(t);
  h.access.authenticated = false;
  h.c.invalidate();
  await deliver();
  assert.equal(h.c.getSnapshot().token, '');
  assert.equal(h.c.getSnapshot().retryAllowed, false);
  h.advance(30000);
  await h.c.refresh();
  await h.c.retryOriginal();
  assert.equal(posts.length, 1);
  h.access.authenticated = true;
  await h.c.refresh();
  assert.equal(h.c.getSnapshot().record?.key, record.key);
  assert.equal(h.c.getSnapshot().retryAllowed, true);
  assert.equal(posts.length, 1);
  await h.c.retryOriginal();
  assert.deepEqual(posts[1], posts[0]);
});
