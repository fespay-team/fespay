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

test('authenticated account view shows only the owner information, without session times or recovery actions', () => {
  const html = render({ status: 'ready', context, session, expiresAt: 1000 });
  assert.match(html, /デモ利用者/);
  assert.match(html, /visitor@example\.test/);
  assert.match(html, /メール確認<\/dt><dd>確認済み/);
  assert.match(html, /アカウントの状態<\/dt><dd>有効/);
  assert.doesNotMatch(html, /<time\b|datetime=|<button\b|現在のセッション|期限|確認日時|日本時間|2026[/-]/i);
  for (const value of [session.idleExpiresAt, session.absoluteExpiresAt, session.checkedAt]) {
    assert.ok(!html.includes(value));
  }
  assert.doesNotMatch(html, /never-render-this|[0-9a-f]{8}-[0-9a-f]{4}-|MFA/i);
});

test('an unverified context offers continuation without claiming that the login expired', () => {
  const html = render({ status: 'stale' });
  assert.match(html, /<button[^>]*>続ける<\/button>/);
  assert.doesNotMatch(html, /ログインし直す|失効|メールアドレス|デモ利用者/);
});

test('a 401 offers a way back to login; ordinary failures and rate limits do not', () => {
  const markup = (kind: Parameters<typeof authIssue>[0], retryAt?: number) =>
    render({ status: 'error', issue: authIssue(kind, retryAt) });
  assert.match(markup('unauthorized'), /<button[^>]*>ログインし直す<\/button>/);
  assert.match(markup('challenge_expired'), /<button[^>]*>ログインし直す<\/button>/);
  assert.match(markup('invalid_credentials'), /<button[^>]*>入力し直す<\/button>/);
  assert.match(markup('login_forbidden'), /href="\/auth\/resend-verification"/);
  assert.doesNotMatch(markup('invalid_credentials'), /resend-verification/);
  assert.match(markup('login_unknown'), /<button[^>]*>認証状態を再確認<\/button>/);
  const changed = markup('login_changed');
  assert.match(changed, /別のアカウントやセッションに切り替わった可能性/);
  assert.match(changed, /<button[^>]*>認証状態を再確認<\/button>/);
  for (const kind of ['context_unauthorized', 'network', 'unavailable', 'forbidden'] as const) {
    const html = markup(kind);
    assert.match(html, /<button[^>]*>認証状態を再確認<\/button>/);
    assert.doesNotMatch(html, /ログインし直す/);
  }
  assert.match(markup('rate_limited', performance.now() + 60_000), /<button[^>]*disabled[^>]*>\d+秒後/);
});

test('registration and resend errors guide the user to edit or return to login', () => {
  const registration = render({ status: 'error', issue: authIssue('registration_input_invalid') });
  assert.match(registration, /よく使われるパスワード/);
  assert.match(registration, /入力し直す/);
  const invalid = render({ status: 'error', issue: authIssue('email_input_invalid') });
  assert.match(invalid, /入力し直す/);
  assert.doesNotMatch(invalid, /パスワード/);
  for (const kind of ['terms_changed', 'update_required'] as const) {
    const outdated = render({ status: 'error', issue: authIssue(kind) });
    assert.match(outdated, /画面を更新する/);
    assert.match(outdated, /入力内容が消えます。ログイン画面で「新規登録」/);
    if (kind === 'update_required') assert.match(outdated, /href="\/">ログイン画面へ/);
  }
});

test('before session completion and after failure no personal data or login confirmation is shown', () => {
  const states: AuthState[] = [
    { status: 'signing-in' },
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
