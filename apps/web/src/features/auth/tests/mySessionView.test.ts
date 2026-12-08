import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthRequestError, authIssue } from '../authIssues';
import { AuthStatus } from '../components/AuthStatus';
import type { AuthState } from '../contracts';
import { createFixtureAdapter } from '../demo/fixtures';
import { createFixtureSession } from '../demo/sessionFixture';

const checked = '2026-12-08T16:23:42.000Z';
const session = createFixtureSession(() => Date.parse(checked))();
assert.ok(session);
const context = {
  authentication_stage: 'AUTHENTICATED', authenticated: true, csrf_token: 'never-render-this',
  checked_at: checked, expires_at: '2026-12-08T16:53:42.000Z',
} as const;

const render = (state: AuthState) => renderToStaticMarkup(
  createElement(AuthStatus, { state, retry: async () => {}, hasForm: false }),
);

test('authenticated account view distinguishes both deadlines and formats the server times in Japan time', () => {
  const html = render({ status: 'ready', context, session, expiresAt: 1000 });
  assert.match(html, /デモ利用者/);
  assert.match(html, /visitor@example\.test/);
  assert.match(html, /メール確認<\/dt><dd>確認済み/);
  assert.match(html, /操作がない場合の有効期限/);
  assert.match(html, /操作の有無にかかわらない最終期限/);
  for (const time of [session.idleExpiresAt, session.absoluteExpiresAt, checked]) assert.ok(html.includes(time));
  assert.match(html, /2026\/12\/09 1:23:42/); // 16:23 UTC is the next day in Japan.
  assert.doesNotMatch(html, /never-render-this|[0-9a-f]{8}-[0-9a-f]{4}-|MFA/i);
});

test('before session completion and after failure no personal data or login confirmation is shown', () => {
  const states: AuthState[] = [
    { status: 'ready', expiresAt: 1000, context: { ...context, authentication_stage: 'ANONYMOUS', authenticated: false } },
    { status: 'ready', expiresAt: 1000, context: {
      ...context, authentication_stage: 'LOGIN_CHALLENGE', authenticated: false,
      login_challenge: { challenge_id: '88e29468-3566-46e2-aef5-8b885eeb54af', methods: ['TOTP'], expires_at: context.expires_at },
    } },
    { status: 'session-loading', expiresAt: 1000 },
    { status: 'error', issue: authIssue('unauthorized') },
    { status: 'stale' },
  ];
  for (const state of states) {
    assert.doesNotMatch(render(state), /visitor@example\.test|メールアドレス|ログイン済みです|最終確認日時/);
  }
});

test('revoked demo: authentication check precedes a 401, then a manual retry returns anonymous', async () => {
  const adapter = createFixtureAdapter('session_revoked');
  const signal = new AbortController().signal;
  assert.equal((await adapter.getContext(signal)).authentication_stage, 'AUTHENTICATED');
  await assert.rejects(adapter.getMySession(signal), error =>
    error instanceof AuthRequestError && error.issue.kind === 'unauthorized');
  assert.equal((await adapter.getContext(signal)).authentication_stage, 'ANONYMOUS');
});

test('demo sessions expire after seven idle days and never extend their thirty-day final deadline', () => {
  const start = Date.parse(checked);
  const day = 86_400_000;
  let now = start;
  const activeSession = createFixtureSession(() => now);
  const inactiveSession = createFixtureSession(() => now);
  const finalDeadline = new Date(start + 30 * day).toISOString();

  // Access the same session often enough to keep its idle deadline alive.
  for (const elapsedDays of [0, 6, 7, 12, 18, 24, 29]) {
    now = start + elapsedDays * day;
    const current = activeSession();
    assert.ok(current);
    assert.equal(current.absoluteExpiresAt, finalDeadline);
    assert.equal(current.idleExpiresAt, new Date(start + Math.min(elapsedDays + 7, 30) * day).toISOString());
    if (elapsedDays >= 7) assert.equal(inactiveSession(), null);
  }
  now = start + 30 * day;
  assert.equal(activeSession(), null);
});
