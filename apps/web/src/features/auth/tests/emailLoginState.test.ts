import assert from 'node:assert/strict';
import test from 'node:test';
import { authIssue, AuthRequestError } from '../authIssues';
import { createAuthAdapter } from '../api';
import type { AuthContext, AuthState, EmailLogin } from '../contracts';
import { createAuthController } from '../controller';
import { formViewFor } from '../formRecovery';
import { testSession, wireSession } from './sessionFixtures';

const credentials = { email: 'person@example.test', password: 'test-only-password' };
const times = { checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString() };
const anonymous: AuthContext = { ...times, authenticated: false, authentication_stage: 'ANONYMOUS', csrf_token: 'anonymous-token' };
const account: AuthContext = { ...times, authenticated: true, authentication_stage: 'AUTHENTICATED', csrf_token: 'session-token' };
const challenge: AuthContext = {
  ...times, authenticated: false, authentication_stage: 'LOGIN_CHALLENGE', csrf_token: 'challenge-token',
  login_challenge: { challenge_id: '11111111-1111-4111-8111-111111111111', methods: ['TOTP'], expires_at: times.expires_at },
};

const signedIn = {
  stage: 'AUTHENTICATED', identity: { sessionId: wireSession.session_id, accountId: wireSession.account.account_id },
} as const;
const challenged = { stage: 'LOGIN_CHALLENGE', challengeId: challenge.login_challenge.challenge_id } as const;

function fixture(loginEmail: EmailLogin | undefined, now = () => 0) {
  let context = anonymous;
  const calls: string[] = [];
  const controller = createAuthController({
    async getContext() { calls.push('context'); return context; },
    async getMySession() { calls.push('session'); return testSession(0); },
    loginEmail: loginEmail && ((input, token, signal) => {
      calls.push('login');
      assert.deepEqual(input, credentials);
      assert.equal(token, 'anonymous-token');
      return loginEmail(input, token, signal);
    }),
  }, now);
  return { controller, calls, setContext(next: AuthContext) { context = next; } };
}

function errorKind(state: AuthState) {
  assert.equal(state.status, 'error');
  return state.issue.kind;
}

for (const [result, next] of [[signedIn, account], [challenged, challenge]] as const) {
  test(result.stage + ' response requires matching fresh context before any private read', async () => {
    const f = fixture(async () => result);
    await f.controller.refresh();
    f.setContext(next);
    const submitting = f.controller.login(credentials);
    assert.deepEqual(f.controller.getSnapshot(), { status: 'signing-in' });
    assert.equal(formViewFor(f.controller.getSnapshot()), 'draft-only');
    await submitting;
    const state = f.controller.getSnapshot();
    assert.equal(state.status, 'ready');
    assert.equal(state.context.authentication_stage, next.authentication_stage);
    await f.controller.login(credentials);
    assert.deepEqual(f.calls, ['context', 'login', 'context', ...(result === signedIn ? ['session'] : [])]);
  });
}

test('expired, unconfirmed and read-only contexts cannot write', async () => {
  let now = 0;
  const f = fixture(async () => signedIn, () => now);
  await f.controller.login(credentials);
  await f.controller.refresh();
  now = 60_000;
  await f.controller.login(credentials);
  assert.equal(f.controller.getSnapshot().status, 'stale');
  await f.controller.login(credentials);
  assert.deepEqual(f.calls, ['context']);
  const preview = fixture(undefined);
  await preview.controller.refresh();
  await preview.controller.login(credentials);
  assert.deepEqual(preview.calls, ['context']);
});

test('double submit, focus and manual recheck do not race a pending cookie change', async () => {
  let finish!: (result: typeof signedIn) => void;
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  await f.controller.refresh();
  const submitting = f.controller.login(credentials);
  await f.controller.login(credentials);
  f.controller.invalidate();
  await f.controller.refresh();
  assert.deepEqual(f.calls, ['context', 'login']);
  finish(signedIn);
  await submitting;
  assert.equal(errorKind(f.controller.getSnapshot()), 'login_unknown');
  assert.deepEqual(f.calls, ['context', 'login'], 'no passive read after invalidation');
  await f.controller.login(credentials);
  f.setContext(account);
  await f.controller.refresh();
  assert.deepEqual(f.calls, ['context', 'login', 'context', 'session']);
});

test('leaving the form before the POST starts prevents the write', async () => {
  const f = fixture(async () => signedIn);
  await f.controller.refresh();
  f.controller.subscribe(() => {
    if (f.controller.getSnapshot().status === 'signing-in') f.controller.invalidate();
  });
  await f.controller.login(credentials);
  assert.equal(f.controller.getSnapshot().status, 'stale');
  assert.deepEqual(f.calls, ['context']);
});

test('mismatched stages require manual reconciliation and never disclose private data', async () => {
  for (const [result, next] of [[signedIn, anonymous], [challenged, account]] as const) {
    const f = fixture(async () => result);
    await f.controller.refresh();
    f.setContext(next);
    await f.controller.login(credentials);
    assert.equal(errorKind(f.controller.getSnapshot()), 'login_unknown');
    assert.deepEqual(f.calls, ['context', 'login', 'context']);
  }
});

test('a different session or account after login never reaches the owner view', async () => {
  const otherId = '33333333-3333-4333-8333-333333333333';
  for (const changed of [
    { ...wireSession, session_id: otherId },
    { ...wireSession, account: { ...wireSession.account, account_id: otherId } },
  ]) {
    const replies: unknown[] = [anonymous, wireSession, account, changed];
    const adapter = createAuthAdapter(async () => Response.json(replies.shift()));
    const controller = createAuthController(adapter, () => 0);
    await controller.refresh();
    await controller.login(credentials);
    assert.equal(replies.length, 0);
    assert.equal(errorKind(controller.getSnapshot()), 'login_unknown');
    assert.ok(!JSON.stringify(controller.getSnapshot()).includes(changed.account.email));
  }
});

test('a different challenge after login also requires manual reconciliation', async () => {
  const f = fixture(async () => ({ ...challenged, challengeId: '22222222-2222-4222-8222-222222222222' }));
  await f.controller.refresh();
  f.setContext(challenge);
  await f.controller.login(credentials);
  assert.equal(errorKind(f.controller.getSnapshot()), 'login_unknown');
  assert.deepEqual(f.calls, ['context', 'login', 'context']);
});

test('rejected or ambiguous login requires a fresh context and never replays credentials', async () => {
  for (const kind of ['invalid_credentials', 'login_forbidden', 'login_input_invalid', 'login_context_invalid', 'login_unknown'] as const) {
    const f = fixture(async () => {
      if (kind === 'login_unknown') throw new Error(credentials.password);
      throw new AuthRequestError(authIssue(kind));
    });
    await f.controller.refresh();
    await f.controller.login(credentials);
    const state = f.controller.getSnapshot();
    assert.equal(errorKind(state), kind);
    assert.doesNotMatch(JSON.stringify(state), /test-only-password|anonymous-token/);
    await f.controller.login(credentials);
    await f.controller.refresh();
    assert.deepEqual(f.calls, ['context', 'login', 'context']);
    assert.equal(formViewFor(f.controller.getSnapshot()), 'editing');
  }
});

test('a rate-limited write keeps the wait even after lifecycle invalidation', async () => {
  let now = 0;
  const f = fixture(async () => { throw new AuthRequestError(authIssue('rate_limited', 5_000)); }, () => now);
  await f.controller.refresh();
  const submitting = f.controller.login(credentials);
  f.controller.invalidate();
  await submitting;
  now = 4_999;
  await f.controller.refresh();
  await f.controller.login(credentials);
  assert.equal(errorKind(f.controller.getSnapshot()), 'rate_limited');
  assert.deepEqual(f.calls, ['context', 'login']);
  now = 5_000;
  await f.controller.refresh();
  assert.deepEqual(f.calls, ['context', 'login', 'context']);
});
