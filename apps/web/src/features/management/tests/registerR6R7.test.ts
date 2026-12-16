import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHarness } from './registerSupport';
import { createRegisterController } from '../register/controller';
import { registerFailure } from '../register/fixture';

type Harness = ReturnType<typeof registerHarness>;

async function prepareUnknownCancel(h: Harness) {
  const request = await h.create();
  h.scenario('rate-limited');
  await h.c.cancel('取消429確認');
  const cancel = h.c.getSnapshot().record!;
  assert.equal(cancel.operation, 'cancelPaymentRequest');
  assert.notEqual(cancel.key, undefined);
  h.advance(30000);
  await h.c.refresh(false);
  assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
  assert.equal(h.c.getSnapshot().retryAt, undefined);
  return { request, cancel };
}

for (const status of ['DECLINED', 'EXPIRED', 'CANCELLED'] as const) {
  test(`R6 permits UNKNOWN cancellation to finish on canonical ${status}`, async () => {
    const h = registerHarness();
    const { request, cancel } = await prepareUnknownCancel(h);
    if (status === 'DECLINED') {
      await h.payer.declinePaymentRequest(h.scope.eventId, request.payment_request_id, request.version);
    } else if (status === 'EXPIRED') {
      h.advance(180001);
      await assert.rejects(h.payer.approvePaymentRequest(h.scope, request.payment_request_id, {
        expected_version: request.version, content_version: request.content_version, approved: true,
      }));
    } else {
      await h.server.setStop(h.scope.shopId, true);
    }

    await h.c.refresh(false);
    assert.equal(h.c.getSnapshot().request?.status, status);
    assert.equal(h.c.canNext(), true);
    await h.c.next();

    const receipt = JSON.parse(h.data.get(`fespay:m05:v1:${h.scope.actorId}:record:${cancel.id}`)!);
    assert.equal(receipt.cancelResult, 'UNKNOWN');
    assert.equal(h.c.getSnapshot().record, undefined);
    assert.equal(h.server.inspect().transactions.length, 0);
    assert.equal(h.sends(), 2);

    h.scenario('normal');
    await h.server.setStop(h.scope.shopId, false);
    await h.c.refresh(false);
    await h.create('700');
    assert.equal(h.c.getSnapshot().phase, 'awaiting');
    assert.equal(h.sends(), 3);
  });
}

test('R6 preserves the existing SUCCEEDED cancellation-429 settlement path', async () => {
  const h = registerHarness();
  const { request, cancel } = await prepareUnknownCancel(h);
  await h.payer.approvePaymentRequest(h.scope, request.payment_request_id, {
    expected_version: request.version, content_version: request.content_version, approved: true,
  });
  await h.c.refresh(false);
  assert.equal(h.c.getSnapshot().request?.status, 'SUCCEEDED');
  assert.equal(h.c.getSnapshot().transaction?.transaction_id, h.server.inspect().transactions[0].transaction_id);
  await h.c.next();
  const receipt = JSON.parse(h.data.get(`fespay:m05:v1:${h.scope.actorId}:record:${cancel.id}`)!);
  assert.equal(receipt.cancelResult, 'UNKNOWN');
  assert.equal(h.server.inspect().transactions.length, 1);
});

test('R6 refuses an awaiting request and a terminal request while the cancellation wait remains active', async () => {
  const h = registerHarness();
  const request = await h.create();
  h.scenario('rate-limited');
  await h.c.cancel('待機中取消');
  const cancel = h.c.getSnapshot().record!;
  await h.server.setStop(h.scope.shopId, true);
  assert.equal(h.server.inspect().requests[0].status, 'CANCELLED');
  await h.c.refresh(false);
  assert.equal(h.c.getSnapshot().request?.status, 'AWAITING_APPROVAL');
  assert.equal(h.c.getSnapshot().retryAt !== undefined, true);
  assert.equal(h.c.canNext(), false);
  await h.c.next();
  assert.deepEqual(h.recovery.records(), [cancel]);

  h.advance(30000);
  await h.c.refresh(false);
  assert.equal(h.c.getSnapshot().request?.status, 'CANCELLED');
  assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
  assert.equal(h.c.getSnapshot().retryAt, undefined);
  assert.equal(h.c.canNext(), true);
  await h.c.next();
  assert.deepEqual(h.recovery.records(), []);
  const receipt = JSON.parse(h.data.get(`fespay:m05:v1:${h.scope.actorId}:record:${cancel.id}`)!);
  assert.equal(receipt.cancelResult, 'UNKNOWN');
  assert.equal(h.server.inspect().transactions.length, 0);
  assert.equal(request.payment_request_id, cancel.requestId);
});

for (const otherOperation429 of [false, true]) {
  test(`R6 rejects a terminal request without this cancellation's 429 (other 429=${otherOperation429})`, async () => {
    const h = registerHarness();
    if (otherOperation429) {
      h.scenario('rate-limited');
      await h.create();
      h.advance(30000);
      await h.c.refresh(false);
      assert.equal(h.c.getSnapshot().retryAllowed, true);
      await h.c.retryOriginal();
    } else {
      await h.create();
    }

    h.adapter.cancelPaymentRequest = async () => {
      throw registerFailure(503, 'DEPENDENCY_UNAVAILABLE', 'cancel response unavailable');
    };
    const request = h.c.getSnapshot().request!;
    await h.c.cancel('取消応答喪失');
    await h.payer.declinePaymentRequest(h.scope.eventId, request.payment_request_id, request.version);
    await h.c.refresh(false);

    assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
    assert.equal(h.c.getSnapshot().request?.status, 'DECLINED');
    assert.equal(h.c.canNext(), false);
    const record = h.recovery.records()[0];
    await h.c.next();
    assert.deepEqual(h.recovery.records(), [record]);
    assert.equal(h.server.inspect().transactions.length, 0);
  });
}

test('R7 an observer missing create-to-cancel updates clears from the matching terminal receipt', async () => {
  const h = registerHarness();
  await h.create();
  const created = h.c.getSnapshot().record!;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  let observerPosts = 0;
  const observerAdapter = {
    ...h.adapter,
    async getMyTransactionResultByKey(...args: Parameters<typeof h.adapter.getMyTransactionResultByKey>) {
      if (args[1] === 'createPaymentRequest' && args[2] === created.key) {
        started();
        await gate;
      }
      return h.adapter.getMyTransactionResultByKey(...args);
    },
    async createPaymentRequest(...args: Parameters<typeof h.adapter.createPaymentRequest>) {
      observerPosts++;
      return h.adapter.createPaymentRequest(...args);
    },
    async cancelPaymentRequest(...args: Parameters<typeof h.adapter.cancelPaymentRequest>) {
      observerPosts++;
      return h.adapter.cancelPaymentRequest(...args);
    },
  };
  const observer = h.controller(observerAdapter);
  const loading = observer.load();
  await entered;

  await h.c.cancel('取消して終了');
  const cancelled = h.c.getSnapshot().record!;
  assert.equal(cancelled.createKey, created.key);
  assert.equal(cancelled.createRequestId, created.requestId);
  await h.c.next();
  await observer.refresh(false);
  release();
  await loading;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(observer.getSnapshot().record, undefined);
  assert.equal(observer.getSnapshot().locked, false);
  assert.equal(observerPosts, 0);

  const token = h.payer.issueQrToken(h.scope.eventId).token;
  observer.edit(token, '700');
  assert.equal(observer.getSnapshot().token, token);
  assert.equal(observer.getSnapshot().amount, '700');
  assert.equal(h.sends(), 2);
});

test('R7 a retry cancellation carries the verified original create linkage through to finish', async () => {
  const h = registerHarness();
  await h.create();
  const created = h.c.getSnapshot().record!;
  const cancel = h.adapter.cancelPaymentRequest;
  let rejectOnce = true;
  h.adapter.cancelPaymentRequest = (...args) => rejectOnce
    ? (rejectOnce = false, cancel(args[0], args[1], { ...args[2], expected_version: '999' }, args[3]))
    : cancel(...args);
  await h.c.cancel('最初の取消');
  const firstCancel = h.c.getSnapshot().record!;
  assert.equal(firstCancel.createKey, created.key);
  assert.equal(firstCancel.createRequestId, created.requestId);
  await h.c.refresh(false);
  assert.equal(h.c.getSnapshot().commandStatus, 'REJECTED');
  assert.equal(h.c.canCancel(), true);

  await h.c.cancel('再取消');
  const retriedCancel = h.c.getSnapshot().record!;
  assert.notEqual(retriedCancel.key, firstCancel.key);
  assert.deepEqual(retriedCancel.cancelKeyHistory, [firstCancel.key]);
  assert.equal(retriedCancel.createKey, created.key);
  assert.equal(retriedCancel.createRequestId, created.requestId);
  await h.c.next();
  const receipt = JSON.parse(h.data.get(`fespay:m05:v1:${h.scope.actorId}:record:${created.id}`)!);
  assert.deepEqual(receipt.cancelKeyHistory, [firstCancel.key]);
  assert.equal(receipt.createKey, created.key);
  assert.equal(receipt.createRequestId, created.requestId);
  assert.equal(receipt.terminalConfirmed, true);
  assert.equal(h.recovery.finished(firstCancel), true);
  assert.equal(h.sends(), 3);
});

test('R7 terminal receipt must link exact keys; UNKNOWN flag controls pending-cancel release', async t => {
  const h = registerHarness();
  const original = {
    ...h.scope, id: crypto.randomUUID(), operation: 'createPaymentRequest' as const,
    key: 'create-key', requestId: crypto.randomUUID(),
  };
  const cancel = {
    ...h.scope, id: original.id, operation: 'cancelPaymentRequest' as const,
    key: 'cancel-key', requestId: original.requestId,
    createKey: original.key, createRequestId: original.requestId,
  };
  h.recovery.put(original);
  h.recovery.put(cancel, original);
  h.recovery.finish(cancel);
  assert.equal(h.recovery.finished(original), true);

  for (const mismatch of [
    { ...original, key: 'different-create-key' },
    { ...original, requestId: crypto.randomUUID() },
    { ...original, id: crypto.randomUUID() },
    { ...original, actorId: crypto.randomUUID() },
    { ...original, eventId: crypto.randomUUID() },
    { ...original, shopId: crypto.randomUUID() },
    { ...original, registerId: crypto.randomUUID() },
    { ...original, requestId: undefined },
  ]) assert.equal(h.recovery.finished(mismatch), false);

  const slot = `fespay:m05:v1:${cancel.actorId}:record:${cancel.id}`;
  const receipt = JSON.parse(h.data.get(slot)!);
  assert.equal(receipt.cancelResult, undefined);
  assert.equal(h.recovery.finished({ ...cancel, pendingObserved: true }), true);
  for (const invalidHistory of [null, ['bad key'], [cancel.key], ['duplicate', 'duplicate']]) {
    h.data.set(slot, JSON.stringify({ ...receipt, cancelKeyHistory: invalidHistory }));
    assert.throws(() => h.recovery.finished(original), /復帰記録/);
  }
  h.data.set(slot, JSON.stringify(receipt));
  const mismatchedLink = { ...receipt, createKey: 'different-create-key' };
  h.data.set(slot, JSON.stringify(mismatchedLink));
  assert.equal(h.recovery.finished(original), false);
  const legacyReceipt = { ...receipt };
  delete legacyReceipt.terminalConfirmed;
  h.data.set(slot, JSON.stringify(legacyReceipt));
  assert.equal(h.recovery.finished(original), false);
  h.data.set(slot, JSON.stringify(receipt));
  t.mock.method(Date, 'now', () => receipt.finishedAt + 86400000);
  assert.equal(h.recovery.finished(original), false);

  const pending = registerHarness();
  const pendingCreate = { ...original, ...pending.scope, id: crypto.randomUUID() };
  const pendingCancel = {
    ...pending.scope, id: pendingCreate.id, operation: 'cancelPaymentRequest' as const,
    key: 'cancel-key', requestId: pendingCreate.requestId,
    createKey: pendingCreate.key, createRequestId: pendingCreate.requestId,
  };
  pending.recovery.put(pendingCreate);
  pending.recovery.put(pendingCancel, pendingCreate);
  pending.recovery.finish(pendingCancel, undefined, 'UNKNOWN');
  const unknownReceipt = JSON.parse(pending.data.get(
    `fespay:m05:v1:${pending.scope.actorId}:record:${pendingCancel.id}`,
  )!);
  assert.equal(unknownReceipt.cancelResult, 'UNKNOWN');
  assert.equal(pending.recovery.finished({ ...pendingCancel, pendingObserved: true }), false);
});

test('R7 a listed request without a verified create key does not gain a fabricated link', async () => {
  const h = registerHarness();
  const token = h.payer.issueQrToken(h.scope.eventId).token;
  const request = await h.adapter.createPaymentRequest(h.scope.eventId, {
    shop_id: h.scope.shopId, register_id: h.scope.registerId, mode: 'B', basis: 'AMOUNT',
    amount: '1000', payer_token: token,
  }, 'unlisted-create-key');
  const c = h.controller();
  await c.load();
  await c.list();
  await c.open(c.getSnapshot().requests[0]);
  assert.equal(c.getSnapshot().record?.key, undefined);
  await c.cancel('一覧から開いた会計');
  const cancel = c.getSnapshot().record!;
  assert.equal(cancel.requestId, request.payment_request_id);
  assert.equal(cancel.createKey, undefined);
  assert.equal(cancel.createRequestId, undefined);
});
