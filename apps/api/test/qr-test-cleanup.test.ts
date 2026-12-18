import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { finishQrTest, QrCleanupError, type QrCleanupStep } from './qr-test-cleanup.js';

function step(name: string, close: QrCleanupStep['close']): QrCleanupStep {
  return { name, close, timeoutMs: 1000 };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function cleanupError(run: Promise<unknown>) {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof QrCleanupError);
    return error;
  }
  assert.fail('Expected cleanup failure');
}

test('N02-01: sequential cleanup closes each resource once and clears timers', async t => {
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const calls: string[] = [];
  const names = ['pool', 'owner', 'db'];
  const results = await finishQrTest(names.map(name => [step(name, () => { calls.push(name); })]));
  assert.deepEqual(calls, names);
  assert.deepEqual(results, names.map(name => ({ name, status: 'fulfilled' })));
  assert.equal(clear.mock.callCount(), 3);
});

test('N02-01: both pools start before either finishes and DB stops last', async () => {
  const pool = deferred();
  const owner = deferred();
  const calls: string[] = [];
  const run = finishQrTest([
    [
      step('pool', () => { calls.push('pool'); return pool.promise; }),
      step('owner', () => { calls.push('owner'); return owner.promise; }),
    ],
    [step('db', () => { calls.push('db'); })],
  ]);
  try {
    assert.deepEqual(calls, ['pool', 'owner']);
    owner.resolve();
    await nextTurn();
    assert.deepEqual(calls, ['pool', 'owner']);
  } finally {
    pool.resolve();
    owner.resolve();
    await run;
  }
  assert.deepEqual(calls, ['pool', 'owner', 'db']);
});

test('N02-02: throws and rejections retain identity, clear timers and allow later stages', async t => {
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const sync = new Error('sync');
  const asyncError = new Error('async');
  let stops = 0;
  const error = await cleanupError(finishQrTest([
    [step('pool', () => { throw sync; })],
    [step('owner', () => Promise.reject(asyncError))],
    [step('db', () => { stops++; })],
  ]));
  assert.equal(stops, 1);
  assert.equal(error.errors.length, 2);
  assert.equal(error.errors[0], sync);
  assert.equal(error.errors[1], asyncError);
  assert.equal(clear.mock.callCount(), 3);
});

for (const late of ['resolve', 'reject'] as const) {
  test(`N02-03: timeout advances once and observes late ${late}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = deferred();
    const calls: string[] = [];
    const run = cleanupError(finishQrTest([
      [step('pool', () => { calls.push('pool'); return pending.promise; })],
      [step('owner', () => { calls.push('owner'); })],
      [step('db', () => { calls.push('db'); })],
    ]));
    try {
      t.mock.timers.tick(999);
      await nextTurn();
      assert.deepEqual(calls, ['pool']);
      t.mock.timers.tick(1);
      const error = await run;
      assert.equal(error.outcomes[0].status, 'timeout');
      assert.equal(error.errors.length, 1);
      assert.match(error.errors[0].message, /pool.*1000 ms/);
      assert.deepEqual(calls, ['pool', 'owner', 'db']);
    } finally {
      if (late === 'resolve') pending.resolve();
      else pending.reject(new Error('late close failure'));
      // Leave rejection detection to node:test, without adding a handler to pending.
      await nextTurn();
    }
    assert.deepEqual(calls, ['pool', 'owner', 'db']);
  });
}

test('N02-04: parallel failure waits for timeout and retains every failure in stage order', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred();
  const first = new Error('first');
  const second = new Error('second');
  let stops = 0;
  const run = cleanupError(finishQrTest([
    [
      step('pool', () => Promise.reject(first)),
      step('owner', () => pending.promise),
      step('admin', () => { throw second; }),
      step('requests', () => {}),
    ],
    [step('db', () => { stops++; })],
  ]));
  try {
    await nextTurn();
    assert.equal(stops, 0);
    t.mock.timers.tick(1000);
    const error = await run;
    assert.equal(stops, 1);
    assert.deepEqual(error.outcomes.map(r => r.status),
      ['rejected', 'timeout', 'rejected', 'fulfilled', 'fulfilled']);
    assert.equal(error.errors.length, 3);
    assert.equal(error.errors[0], first);
    assert.match(error.errors[1].message, /owner/);
    assert.equal(error.errors[2], second);
  } finally {
    pending.resolve();
    await nextTurn();
  }
});

test('N02-05: body failure survives successful cleanup even for thrown undefined', async () => {
  for (const cause of [new Error('body'), undefined, null, false]) {
    const result = await finishQrTest([[step('pool', () => {})]], { cause }).then(
      () => assert.fail('Expected body failure'),
      (reason: unknown) => reason,
    );
    assert.equal(result, cause);
  }
});

test('N02-05: cleanup-only failure has no cause and combined failures retain both', async () => {
  const closeError = new Error('close');
  const stages = [[step('db', () => { throw closeError; })]];
  const only = await cleanupError(finishQrTest(stages));
  assert.equal(Object.hasOwn(only, 'cause'), false);
  assert.equal(only.errors[0], closeError);
  for (const cause of [new Error('body'), undefined]) {
    const both = await cleanupError(finishQrTest(stages, { cause }));
    assert.equal(Object.hasOwn(both, 'cause'), true);
    assert.equal(both.cause, cause);
    assert.equal(both.errors[0], closeError);
  }
});

test('N02-05: timeout preserves body failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred();
  const cause = new Error('body');
  const run = cleanupError(finishQrTest([[step('pool', () => pending.promise)]], { cause }));
  try {
    t.mock.timers.tick(1000);
    const error = await run;
    assert.equal(error.cause, cause);
    assert.equal(error.outcomes[0].status, 'timeout');
  } finally {
    pending.resolve();
    await nextTurn();
  }
});

test('invalid deadlines fail without scheduling the invalid steps', async () => {
  let calls = 0;
  const invalid = [0, -1, 1.5, NaN, Infinity, 2_147_483_648];
  const error = await cleanupError(finishQrTest([
    invalid.map(timeoutMs => ({ name: 'pool', timeoutMs, close: () => { calls++; } })),
    [step('db', () => { calls++; })],
  ]));
  assert.equal(calls, 1);
  assert.equal(error.errors.length, invalid.length);
  for (const reason of error.errors) assert.ok(reason instanceof RangeError);
});

test('a repeated callback is reported and never invoked twice within a cleanup', async () => {
  let calls = 0;
  const pool = step('pool', () => { calls++; });
  const error = await cleanupError(finishQrTest([[pool, pool], [pool]]));
  assert.equal(calls, 1);
  assert.equal(error.errors.length, 2);
  for (const reason of error.errors) assert.match(reason.message, /Duplicate/);
});
