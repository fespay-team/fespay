import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthRequestError, authIssue } from '../authIssues';
import { AuthStatus } from '../components/AuthStatus';
import type { AuthState } from '../contracts';
import { createFixtureAdapter } from '../demo/fixtures';
import { fixtureSession } from '../demo/sessionFixture';

const checked = '2026-12-08T16:23:42.000Z';
const session = fixtureSession(Date.parse(checked));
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
