import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthRequestError } from '../authIssues';
import { createAuthController } from '../controller';
import { createFixtureAdapter } from '../demo/fixtures';

test('the demo recovers to an anonymous form after a context 401 or an expired challenge', async () => {
  for (const [scenario, kind] of [
    ['unauthorized', 'context_unauthorized'],
    ['expired', 'challenge_expired'],
  ] as const) {
    const controller = createAuthController(createFixtureAdapter(scenario));
    await controller.refresh();
    const failed = controller.getSnapshot();
    assert.ok(failed.status === 'error');
    assert.equal(failed.issue.kind, kind);
    await controller.refresh();
    const recovered = controller.getSnapshot();
    assert.ok(recovered.status === 'ready');
    assert.equal(recovered.context.authentication_stage, 'ANONYMOUS');
    assert.equal(recovered.session, undefined);
    assert.equal(Boolean(recovered.loginRequired), kind === 'challenge_expired');
  }
});

test('rereading a pending demo challenge cannot extend it beyond its original deadline', async t => {
  let now = Date.parse('2026-12-08T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const adapter = createFixtureAdapter('challenge');
  const signal = new AbortController().signal;
  const first = await adapter.getContext(signal);
  assert.ok(first.authentication_stage === 'LOGIN_CHALLENGE');
  const deadline = Date.parse(first.login_challenge.expires_at);
  now = deadline - 1;
  const next = await adapter.getContext(signal);
  assert.ok(next.authentication_stage === 'LOGIN_CHALLENGE');
  assert.equal(next.login_challenge.expires_at, first.login_challenge.expires_at);
  now = deadline;
  assert.equal((await adapter.getContext(signal)).authentication_stage, 'ANONYMOUS');
  await assert.rejects(adapter.getMySession(signal), error =>
    error instanceof AuthRequestError && error.issue.kind === 'unauthorized');
});
