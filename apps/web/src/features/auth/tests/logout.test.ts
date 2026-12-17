import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthRequestError, createAuthAdapter } from '../api';
import { AuthStatus } from '../components/AuthStatus';
import type { AuthContext, AuthState } from '../contracts';
import { createAuthController } from '../controller';
import { formViewFor } from '../formRecovery';
import { testSession } from './sessionFixtures';

const times = { checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString() };
const account: AuthContext = { ...times, authenticated: true, authentication_stage: 'AUTHENTICATED', csrf_token: 'active-token' };
const anonymous: AuthContext = { ...times, authenticated: false, authentication_stage: 'ANONYMOUS', csrf_token: 'fresh-token' };
const challenge: AuthContext = {
  ...times, authenticated: false, authentication_stage: 'LOGIN_CHALLENGE', csrf_token: 'challenge-token',
  login_challenge: { challenge_id: '11111111-1111-4111-8111-111111111111', methods: ['TOTP'], expires_at: times.expires_at },
};
const receipt = { revoked_count: 1, current_session_revoked: true, checked_at: times.checked_at };

function fixture(fetcher: typeof fetch = async () => Response.json(receipt)) {
  let context: AuthContext | Error = account;
  let now = 0;
  const calls: string[] = [];
  const controller = createAuthController({
    async getContext() {
      calls.push('context');
      if (context instanceof Error) throw context;
      return context;
    },
    async getMySession() { calls.push('session'); return testSession(0); },
    logout: createAuthAdapter((url, init) => {
      calls.push('logout');
      return fetcher(url, init);
    }).logout,
  }, () => now);
  return {
    controller, calls,
    setContext(next: AuthContext | Error) { context = next; },
    setTime(next: number) { now = next; },
  };
}

function render(state: AuthState, onLogout?: () => Promise<void>) {
  return renderToStaticMarkup(createElement(AuthStatus, { state, onLogout, retry: async () => {}, hasForm: false }));
}

test('one CURRENT write removes the account immediately and only fresh anonymous state enables login', async () => {
  const f = fixture(async (url, init) => {
    assert.equal(url, '/v1/auth/sessions/revoke');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.redirect, 'error');
    assert.deepEqual([...new Headers(init?.headers)], [
      ['accept', 'application/json'], ['content-type', 'application/json'],
      ['x-csrf-token', 'active-token'], ['x-fespay-client-revision', '1'],
    ]);
    assert.deepEqual(JSON.parse(String(init?.body)), { scope: 'CURRENT' });
    return Response.json(receipt);
  });
  const { getSnapshot, refresh, logout } = f.controller;
  await refresh();
  assert.doesNotMatch(render(getSnapshot()), /ログアウト/);
  assert.match(render(getSnapshot(), logout), /<button[^>]*>ログアウト<\/button>/);
  f.setContext(anonymous);
  const pending = logout();
  assert.deepEqual(getSnapshot(), { status: 'signing-out' });
  assert.equal(formViewFor(getSnapshot()), 'discard');
  assert.doesNotMatch(render(getSnapshot(), logout), /person@example\.test|active-token|<button/);
  await Promise.all([logout(), refresh(), pending]);
  assert.deepEqual(getSnapshot(), { status: 'ready', context: anonymous, expiresAt: 60_000 });
  assert.equal(formViewFor(getSnapshot()), 'editing');
  assert.doesNotMatch(render(getSnapshot(), logout), /ログアウト/);
  await logout();
  assert.deepEqual(f.calls, ['context', 'session', 'logout', 'context']);
});

test('stale, expired, incomplete and synchronously invalidated sessions cannot initiate a write', async () => {
  const f = fixture();
  await f.controller.logout();
  await f.controller.refresh();
  f.setTime(60_000);
  await f.controller.logout();
  assert.equal(f.controller.getSnapshot().status, 'stale');
  await f.controller.logout();
  f.setContext(challenge);
  await f.controller.refresh();
  await f.controller.logout();
  f.setContext(account);
  await f.controller.refresh();
  f.controller.subscribe(() => {
    if (f.controller.getSnapshot().status === 'signing-out') f.controller.invalidate();
  });
  await f.controller.logout();
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  assert.deepEqual(f.calls, ['context', 'session', 'context', 'context', 'session']);
});

test('a revoked cookie cannot automatically load another session or a login challenge', async () => {
  for (const next of [account, challenge]) {
    const f = fixture();
    await f.controller.refresh();
    f.setContext(next);
    await f.controller.logout();
    const state = f.controller.getSnapshot();
    assert.equal(state.status, 'error');
    assert.equal(state.issue.kind, 'logout_changed');
    assert.match(render(state), /ログアウト後にログイン状態が変わりました/);
    assert.match(render(state), /href="\/">アカウント画面を開く/);
    assert.doesNotMatch(render(state), /本人情報<|@|active-token|challenge-token/);
    await f.controller.refresh();
    assert.match(render(f.controller.getSnapshot()), /アカウント画面を開く/);
    assert.equal(f.controller.getSnapshot().status, 'error');
    assert.deepEqual(f.calls, ['context', 'session', 'logout', 'context', 'context']);
    f.setContext(anonymous);
    await f.controller.refresh();
    assert.deepEqual(f.controller.getSnapshot(), { status: 'ready', context: anonymous, expiresAt: 60_000 });
  }
});

test('a tab change during logout prevents a passive read after the response', async () => {
  const f = fixture();
  await f.controller.refresh();
  const pending = f.controller.logout();
  f.controller.invalidate();
  await pending;
  assert.deepEqual(f.controller.getSnapshot(), { status: 'stale' });
  assert.deepEqual(f.calls, ['context', 'session', 'logout']);
});

test('missing CSRF and cancelled requests never send a write', async () => {
  let calls = 0;
  const { logout } = createAuthAdapter(async () => { calls++; return Response.json(receipt); });
  const request = new AbortController();
  await assert.rejects(logout('', request.signal), AuthRequestError);
  request.abort();
  await assert.rejects(logout('active-token', request.signal), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('missing or inconsistent receipts hide private data and require manual context recheck without replay', async () => {
  for (const response of [
    Response.json({ ...receipt, revoked_count: 0 }), Response.json({ ...receipt, revoked_count: 2 }),
    Response.json({ ...receipt, current_session_revoked: false }), Response.json({ ...receipt, checked_at: 'invalid' }),
    Response.json({ ...receipt, extra: 'raw-secret' }), Response.json(receipt, { status: 202 }),
    new Response('raw-secret'), Response.json({ code: 'AUTH_REQUIRED' }, { status: 503 }), undefined,
  ]) {
    const f = fixture(async () => {
      if (!response) throw new Error('raw-secret');
      return response;
    });
    await f.controller.refresh();
    f.setContext(anonymous);
    await f.controller.logout();
    const state = f.controller.getSnapshot();
    assert.equal(state.status, 'error');
    assert.equal(state.issue.kind, 'logout_unknown');
    assert.doesNotMatch(JSON.stringify(state), /raw-secret|active-token|person@example\.test/);
    assert.match(render(state), /認証状態を再確認/);
    await f.controller.logout();
    assert.deepEqual(f.calls, ['context', 'session', 'logout']);
    await f.controller.refresh();
    assert.deepEqual(f.calls, ['context', 'session', 'logout', 'context']);
  }
});

test('lost logout never reads a profile or sends another write until anonymity is confirmed', async () => {
  const switched = { ...account, csrf_token: 'switched-context' };
  for (const next of [account, switched, challenge]) {
    const f = fixture(async () => { throw new TypeError('offline'); });
    await f.controller.refresh();
    await f.controller.logout();
    f.controller.invalidate(undefined, 'discard-form');
    f.setContext(next);
    await f.controller.refresh();
    const blocked = f.controller.getSnapshot();
    assert.equal(blocked.status, 'error');
    assert.equal(blocked.issue.kind, 'logout_unconfirmed');
    assert.doesNotMatch(JSON.stringify(blocked), /active-token|switched-context|person@example/);
    const html = render(blocked, f.controller.logout);
    assert.match(html, /href="\/">アカウント画面を開く/);
    assert.doesNotMatch(html, /本人情報<|>ログアウト<|person@example/);
    await f.controller.logout();
    await f.controller.refresh();
    assert.deepEqual(f.calls, ['context', 'session', 'logout', 'context', 'context']);

    f.setContext(anonymous);
    await f.controller.refresh();
    assert.equal(formViewFor(f.controller.getSnapshot()), 'editing');
    f.setContext(account);
    await f.controller.refresh();
    assert.equal(f.controller.getSnapshot().status, 'ready');
    assert.equal(f.calls.filter(c => c === 'session').length, 2);
    assert.equal(f.calls.filter(c => c === 'logout').length, 1);
  }
});

test('a failed context recheck cannot undo the logout guard after an invalid reply or rejection', async () => {
  for (const response of [
    Response.json({ ...receipt, current_session_revoked: false }),
    Response.json({ code: 'CSRF_INVALID' }, { status: 403 }),
    Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 }),
  ]) {
    const f = fixture(async () => response);
    await f.controller.refresh();
    await f.controller.logout();
    f.setContext(new TypeError('offline'));
    await f.controller.refresh();
    const failed = f.controller.getSnapshot();
    assert.equal(failed.status, 'error');
    assert.equal(failed.issue.kind, 'network');
    f.setContext(account);
    await f.controller.refresh();
    const blocked = f.controller.getSnapshot();
    assert.equal(blocked.status, 'error');
    assert.equal(blocked.issue.kind, 'logout_unconfirmed');
    assert.deepEqual(f.calls, ['context', 'session', 'logout', 'context', 'context']);
  }
});

test('a timeout leaves the outcome unknown without retrying the write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('lost response')), { once: true });
  }));
  await f.controller.refresh();
  const pending = f.controller.logout();
  t.mock.timers.tick(10_000);
  await pending;
  const state = f.controller.getSnapshot();
  assert.equal(state.status, 'error');
  assert.equal(state.issue.kind, 'logout_unknown');
  assert.deepEqual(f.calls, ['context', 'session', 'logout']);
});

test('only recognized status/code pairs map to rejected session or CSRF errors', async () => {
  for (const [status, code, kind] of [
    [401, 'AUTH_REQUIRED', 'unauthorized'], [403, 'CSRF_INVALID', 'login_changed'],
    [403, 'FORBIDDEN', 'forbidden'], [401, 'FORBIDDEN', 'logout_unknown'],
  ] as const) {
    const f = fixture(async () => Response.json({ code }, { status }));
    await f.controller.refresh();
    await f.controller.logout();
    const state = f.controller.getSnapshot();
    assert.equal(state.status, 'error');
    assert.equal(state.issue.kind, kind);
    assert.deepEqual(f.calls, ['context', 'session', 'logout']);
  }
});

test('a 429 blocks rechecking until Retry-After expires, without replaying logout', async t => {
  t.mock.method(performance, 'now', () => 0);
  const f = fixture(async () => new Response(null, { status: 429, headers: { 'Retry-After': '10' } }));
  await f.controller.refresh();
  await f.controller.logout();
  const state = f.controller.getSnapshot();
  assert.equal(state.status, 'error');
  assert.equal(state.issue.kind, 'rate_limited');
  assert.equal(state.issue.retryAt, 10_000);
  f.setContext(anonymous);
  f.setTime(9_999);
  await f.controller.refresh();
  assert.deepEqual(f.calls, ['context', 'session', 'logout']);
  f.setTime(10_000);
  await f.controller.refresh();
  assert.deepEqual(f.calls, ['context', 'session', 'logout', 'context']);
});
