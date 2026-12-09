import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForReload } from './charge-browser-reload.mjs';

const navigationError = () => Object.assign(new Error('Inspected target navigated or closed'), { code: -32000 });

test('R7 reload polls the new document after a transient CDP navigation error', async () => {
  let checks = 0;
  await waitForReload(() => { if (++checks === 1) throw navigationError(); return checks === 3; }, () => true);
  assert.equal(checks, 3);
});

test('R7 an assertion or an application exception propagates immediately', async () => {
  for (const error of [new assert.AssertionError({ message: 'marker assertion' }), new Error('Inspected target navigated or closed')]) {
    await assert.rejects(waitForReload(() => { throw error; }, () => true), e => e === error);
  }
});

test('R7 a disconnected target fails even with a navigation error', async () => {
  await assert.rejects(waitForReload(() => { throw navigationError(); }, () => false), /closed|disconnected/);
});

test('R7 persistent navigation errors reach a bounded timeout', async () => {
  await assert.rejects(waitForReload(() => { throw navigationError(); }, () => true, 20), /Timeout/);
});
