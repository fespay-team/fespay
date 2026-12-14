import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthAdapter } from '../api';
import { authIssue, AuthRequestError } from '../authIssues';
import { createAuthController } from '../controller';
import type { AuthAdapter, AuthContext, AuthState } from '../contracts';
import { contextOnly, testSession } from './sessionFixtures';

const checked = Date.parse('2026-12-04T01:00:00Z');
const anonymous = (lifetime = 30_000): Extract<AuthContext, { authentication_stage: 'ANONYMOUS' }> => ({
  csrf_token: 'memory-only-token', authentication_stage: 'ANONYMOUS', authenticated: false,
  checked_at: new Date(checked).toISOString(), expires_at: new Date(checked + lifetime).toISOString(),
});
function deferredAdapter() {
  const requests: { signal: AbortSignal; resolve: (value: AuthContext) => void; reject: (reason: unknown) => void }[] = [];
  const adapter: AuthAdapter = {
    getContext: signal => new Promise((resolve, reject) => requests.push({ signal, resolve, reject })),
    getMySession: async () => testSession(checked),
  };
  return { adapter, requests };
}
function ready(state: AuthState) {
  assert.equal(state.status, 'ready');
  if (state.status !== 'ready') throw new Error('Expected ready state');
  return state;
}
function issue(state: AuthState) {
  assert.equal(state.status, 'error');
  if (state.status !== 'error') throw new Error('Expected error state');
  return state.issue;
}

test('a newer context wins when the older adapter ignores cancellation', async () => {
  const source = deferredAdapter();
  const controller = createAuthController(source.adapter, () => 1_000);
  const older = controller.refresh();
  const newer = controller.refresh();
  assert.equal(source.requests[0].signal.aborted, true);
  const current: AuthContext = { ...anonymous(), authentication_stage: 'AUTHENTICATED', authenticated: true, csrf_token: 'current-token' };
  source.requests[1].resolve(current);
  await newer;
  source.requests[0].resolve(anonymous());
  await older;
  assert.deepEqual(ready(controller.getSnapshot()).context, current);
});

test('a stale rejection cannot replace a newer successful context', async () => {
  const source = deferredAdapter();
  const controller = createAuthController(source.adapter, () => 1_000);
  const older = controller.refresh(), newer = controller.refresh();
  source.requests[1].resolve(anonymous());
  await newer;
  source.requests[0].reject(new AuthRequestError(authIssue('unauthorized')));
  await older;
  assert.equal(controller.getSnapshot().status, 'ready');
});

test('refresh removes the previous token before the next response arrives', async () => {
  const source = deferredAdapter();
  const controller = createAuthController(source.adapter, () => 1_000);
  const first = controller.refresh();
  source.requests[0].resolve(anonymous());
  await first;
  const next = controller.refresh();
  assert.deepEqual(controller.getSnapshot(), { status: 'loading', checkingAnonymous: true });
  source.requests[1].reject(new Error('transport unavailable'));
  await next;
  assert.equal(issue(controller.getSnapshot()).kind, 'network');
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /memory-only-token/);
});

test('invalidation cancels pending work and an eventual response cannot restore the token', async () => {
  const source = deferredAdapter();
  const controller = createAuthController(source.adapter, () => 1_000);
  const pending = controller.refresh();
  controller.invalidate();
  assert.equal(source.requests[0].signal.aborted, true);
  source.requests[0].resolve(anonymous());
  await pending;
  assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
});

test('server lifetime is mapped to local request start despite a skewed device clock', async () => {
  let localNow = 500;
  const source = deferredAdapter();
  const controller = createAuthController(source.adapter, () => localNow);
  const pending = controller.refresh();
  localNow = 1_500;
  source.requests[0].resolve(anonymous(10_000));
  await pending;
  assert.equal(ready(controller.getSnapshot()).expiresAt, 10_500);
});

test('a valid context that expires in transit is stale, not a malformed response', async () => {
  let localNow = 500;
  const source = deferredAdapter();
  const controller = createAuthController(source.adapter, () => localNow);
  const pending = controller.refresh();
  localNow = 10_500;
  source.requests[0].resolve(anonymous(10_000));
  await pending;
  assert.deepEqual(controller.getSnapshot(), { status: 'stale' });
});

test('challenge lifetime is independent of CSRF lifetime and never implies authenticated state', async () => {
  const context: AuthContext = { ...anonymous(30_000), authentication_stage: 'LOGIN_CHALLENGE',
    login_challenge: { challenge_id: '11111111-1111-4111-8111-111111111111', methods: ['TOTP'],
      expires_at: new Date(checked + 5_000).toISOString() } };
  let now = 500;
  const controller = createAuthController(contextOnly(async () => context), () => now);
  await controller.refresh();
  const state = ready(controller.getSnapshot());
  assert.equal(state.context.authenticated, false);
  assert.equal(state.expiresAt, 30_500);
  assert.equal(state.challengeExpiresAt, 5_500);
  now = state.challengeExpiresAt!;
  controller.invalidate(state);
  assert.equal(issue(controller.getSnapshot()).kind, 'challenge_expired');
  assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /memory-only-token/);
});

test('an already expired challenge cannot become ready even with a fresh context', async () => {
  const context: AuthContext = { ...anonymous(), authentication_stage: 'LOGIN_CHALLENGE',
    login_challenge: { challenge_id: '11111111-1111-4111-8111-111111111111', methods: ['RECOVERY_CODE'],
      expires_at: new Date(checked).toISOString() } };
  const controller = createAuthController(contextOnly(async () => context), () => 500);
  await controller.refresh();
  assert.equal(issue(controller.getSnapshot()).kind, 'challenge_expired');
});

test('a stale expiry callback cannot invalidate a more recent refresh', async () => {
  const source = deferredAdapter();
  const controller = createAuthController(source.adapter, () => 500);
  const first = controller.refresh();
  source.requests[0].resolve(anonymous());
  await first;
  const previous = ready(controller.getSnapshot());
  const pending = controller.refresh();
  controller.invalidate(previous);
  assert.equal(source.requests[1].signal.aborted, false);
  source.requests[1].resolve(anonymous());
  await pending;
  assert.equal(controller.getSnapshot().status, 'ready');
  controller.invalidate(previous);
  assert.equal(controller.getSnapshot().status, 'ready');
});

test('retry attempts remain blocked until the server rate-limit deadline', async () => {
  let localNow = 500, calls = 0;
  const controller = createAuthController(contextOnly(async () => {
    calls++;
    if (calls === 1) throw new AuthRequestError(authIssue('rate_limited', 5_500));
    return anonymous();
  }), () => localNow);
  await controller.refresh();
  localNow = 5_499;
  await controller.refresh();
  assert.equal(calls, 1);
  assert.equal(issue(controller.getSnapshot()).kind, 'rate_limited');
  localNow = 5_500;
  await controller.refresh();
  assert.equal(calls, 2);
  assert.equal(controller.getSnapshot().status, 'ready');
});

test('clearing hidden-page data does not bypass the rate-limit wait on resume', async () => {
  let localNow = 500, calls = 0;
  const controller = createAuthController(contextOnly(async () => {
    calls++;
    if (calls === 1) throw new AuthRequestError(authIssue('rate_limited', 5_500));
    return anonymous();
  }), () => localNow);
  await controller.refresh();
  controller.invalidate();
  await controller.refresh();
  assert.equal(calls, 1, 'hide and show must not send another request before Retry-After');
  assert.equal(issue(controller.getSnapshot()).kind, 'rate_limited');
  localNow = 5_500;
  await controller.refresh();
  assert.equal(calls, 2);
});

test('invalid and unavailable adapter results stay errors without retaining credentials', async () => {
  for (const error of [new AuthRequestError(authIssue('unavailable')), new Error('secret-internal-error')]) {
    const controller = createAuthController(contextOnly(async () => { throw error; }));
    await controller.refresh();
    assert.equal(controller.getSnapshot().status, 'error');
    assert.doesNotMatch(JSON.stringify(controller.getSnapshot()), /secret-internal-error/);
  }
  const calls: string[] = [];
  const adapter = createAuthAdapter(async path => {
    calls.push(String(path));
    return Response.json({ ...anonymous(), authentication_stage: 'AUTHENTICATED' });
  });
  const controller = createAuthController(adapter);
  await controller.refresh();
  assert.equal(issue(controller.getSnapshot()).kind, 'invalid_response');
  assert.deepEqual(calls, ['/v1/auth/context'], 'an invalid context must not start a private read');
});

test('subscribers can detach without receiving later state changes', async () => {
  const controller = createAuthController(contextOnly(async () => anonymous()));
  const states: AuthState[] = [];
  const unsubscribe = controller.subscribe(() => states.push(controller.getSnapshot()));
  await controller.refresh();
  assert.deepEqual(states.map(state => state.status), ['loading', 'ready']);
  unsubscribe();
  controller.invalidate();
  assert.equal(states.length, 2);
});
