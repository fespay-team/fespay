import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthStatus } from '../components/AuthStatus';
import { authIssue, AuthRequestError } from '../authIssues';
import { createAuthAdapter } from '../api';
import type { AuthContext, AuthState, EmailLogin } from '../contracts';
import { createAuthController } from '../controller';
import { formViewFor } from '../formRecovery';
import type { SessionIdentity } from '../mySession';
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
  const checks: (SessionIdentity | undefined)[] = [];
  const controller = createAuthController({
    async getContext() { calls.push('context'); return context; },
    async getMySession(_signal, expected) {
      calls.push('session');
      checks.push(expected);
      return testSession(0);
    },
    loginEmail: loginEmail && ((input, token, signal) => {
      calls.push('login');
      assert.deepEqual(input, credentials);
      assert.equal(token, 'anonymous-token');
      return loginEmail(input, token, signal);
    }),
  }, now);
  return { controller, calls, checks, setContext(next: AuthContext) { context = next; } };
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

test('the first login after returning to an anonymous tab rechecks once and submits only once', async () => {
  const f = fixture(async () => {
    f.setContext(account);
    return signedIn;
  });
  await f.controller.refresh();
  f.controller.invalidate();

  const first = f.controller.login(credentials);
  assert.deepEqual(f.calls, ['context', 'context']);
  await Promise.all([first, f.controller.login(credentials)]);
  assert.deepEqual(f.calls, ['context', 'context', 'login', 'context', 'session']);
  assert.equal(f.controller.getSnapshot().status, 'ready');
});

test('after a tab switch a new session or challenge prevents login with the old form', async () => {
  for (const next of [account, challenge]) {
    const f = fixture(async () => signedIn);
    await f.controller.refresh();
    f.controller.invalidate();
    f.setContext(next);
    await f.controller.login(credentials);
    assert.deepEqual(f.calls, ['context', 'context', ...(next === account ? ['session'] : [])]);
  }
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
  assert.deepEqual(f.checks, [signedIn.identity]);
  await f.controller.refresh();
  assert.deepEqual(f.checks, [signedIn.identity, undefined], 'successful verification releases the IDs');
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

test('an anonymous context immediately after login asks for a new sign-in without a private read', async () => {
  const f = fixture(async () => signedIn);
  await f.controller.refresh();
  await f.controller.login(credentials);
  const state = f.controller.getSnapshot();
  assert.ok(state.status === 'ready' && !state.session && state.loginRequired);
  assert.deepEqual(f.calls, ['context', 'login', 'context']);
});

test('a different login stage blocks private reads until an anonymous context permits a new login', async () => {
  for (const [result, next] of [[signedIn, challenge], [challenged, account]] as const) {
    const f = fixture(async () => result);
    await f.controller.refresh();
    f.setContext(next);
    await f.controller.login(credentials);
    assert.equal(errorKind(f.controller.getSnapshot()), 'login_changed');
    await f.controller.refresh();
    assert.equal(errorKind(f.controller.getSnapshot()), 'login_changed');
    assert.deepEqual(f.calls, ['context', 'login', 'context', 'context']);
    f.setContext(anonymous);
    await f.controller.refresh();
    const state = f.controller.getSnapshot();
    assert.ok(state.status === 'ready' && !state.session && state.loginRequired);
    assert.equal(formViewFor(state), 'editing');
  }
});

const otherId = '33333333-3333-4333-8333-333333333333';
const otherAccount = {
  ...wireSession,
  account: { ...wireSession.account, account_id: otherId, display_name: '別の利用者', email: 'other@example.test' },
};

async function loginWithSessions(...sessions: (typeof wireSession | Response)[]) {
  let posts = 0;
  const adapter = createAuthAdapter(async (url, request) => {
    if (request?.method === 'POST') {
      posts++;
      return Response.json(wireSession);
    }
    if (url === '/v1/auth/context') return Response.json(posts ? account : anonymous);
    const session = sessions.shift();
    return session instanceof Response ? session : Response.json(session);
  });
  const controller = createAuthController(adapter, () => 0);
  await controller.refresh();
  await controller.login(credentials);
  return { controller, posts: () => posts };
}

test('manual rechecks keep rejecting a different session or account after login', async () => {
  for (const changed of [{ ...wireSession, session_id: otherId }, otherAccount]) {
    const { controller, posts } = await loginWithSessions(changed, changed, changed);
    assert.equal(errorKind(controller.getSnapshot()), 'login_changed');
    for (let i = 0; i < 2; i++) {
      await controller.refresh();
      const state = controller.getSnapshot();
      assert.equal(errorKind(state), 'login_changed');
      const html = renderToStaticMarkup(createElement(AuthStatus, { state, retry: controller.refresh, hasForm: false }));
      assert.doesNotMatch(html, /アカウント画面を開く|href="\/"|別の利用者|other@example/);
      assert.ok(!JSON.stringify(state).includes(changed.account.email));
      assert.ok(!JSON.stringify(state).includes(wireSession.session_id));
    }
    assert.equal(posts(), 1);
  }
});

test('a 503 followed by an account switch never reveals the new account on retry', async () => {
  const { controller, posts } = await loginWithSessions(new Response(null, { status: 503 }), otherAccount);
  assert.equal(errorKind(controller.getSnapshot()), 'unavailable');
  await controller.refresh();
  const state = controller.getSnapshot();
  assert.equal(errorKind(state), 'login_changed');
  assert.doesNotMatch(JSON.stringify(state), /別の利用者|other@example/);
  assert.equal(posts(), 1);
});

test('a 503 followed by the original session recovers without another login POST', async () => {
  const { controller, posts } = await loginWithSessions(new Response(null, { status: 503 }), wireSession);
  assert.equal(errorKind(controller.getSnapshot()), 'unavailable');
  await controller.refresh();
  const state = controller.getSnapshot();
  assert.ok(state.status === 'ready' && state.session);
  assert.equal(state.session.email, wireSession.account.email);
  assert.equal(posts(), 1);
});

test('a different challenge after login also requires manual reconciliation', async () => {
  const f = fixture(async () => ({ ...challenged, challengeId: '22222222-2222-4222-8222-222222222222' }));
  await f.controller.refresh();
  f.setContext(challenge);
  await f.controller.login(credentials);
  assert.equal(errorKind(f.controller.getSnapshot()), 'login_changed');
  await f.controller.refresh();
  assert.equal(errorKind(f.controller.getSnapshot()), 'login_changed');
  assert.deepEqual(f.calls, ['context', 'login', 'context', 'context']);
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
