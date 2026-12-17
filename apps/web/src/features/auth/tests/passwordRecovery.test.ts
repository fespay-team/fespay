import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccountForms } from '../AccountForms';
import { authIssue } from '../authIssues';
import { AuthStatus } from '../components/AuthStatus';
import { ResetPassword } from '../components/ResetPassword';
import { ResendEmail } from '../components/ResendEmail';
import type { AuthState } from '../contracts';
import { forgotPasswordPath, readVerificationLink, resetPasswordPath } from '../verificationLink';
import { testSession } from './sessionFixtures';

const context = {
  csrf_token: 'test-csrf', checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString(),
};
const anonymous: AuthState = {
  status: 'ready', expiresAt: 60_000,
  context: { ...context, authentication_stage: 'ANONYMOUS', authenticated: false },
};

function open(suffix = '#token=private-reset') {
  const location = new URL(resetPasswordPath + suffix, 'https://example.test');
  const history = { replaceState: (_: unknown, __: string, url: string) => { location.href = new URL(url, location).href; } };
  assert.equal(readVerificationLink(location, history), undefined);
  const link = readVerificationLink(location, history, resetPasswordPath);
  assert.ok(link);
  assert.equal(location.href, 'https://example.test/');
  const render = (state: AuthState) => renderToStaticMarkup(createElement(ResetPassword, {
    link, state, refresh: async () => {}, reset: () => assert.fail('must wait for an explicit submission'),
  }));
  return { link, render };
}

test('only a connected login links to a recovery form, which asks for email only', () => {
  const login = (enabled: boolean) => renderToStaticMarkup(createElement(AccountForms, { canResetPassword: enabled }));
  assert.ok(login(true).includes(forgotPasswordPath));
  assert.ok(!login(false).includes(forgotPasswordPath));
  assert.match(login(false), /<button[^>]*>パスワードを忘れた方<\/button>/);
  assert.doesNotMatch(login(true), /<button[^>]*>パスワードを忘れた方<\/button>/);
  const html = renderToStaticMarkup(createElement(ResendEmail, { reset: true, resend: () => {} }));
  assert.match(html, /name="email"/);
  assert.match(html, /<form[^>]*method="post"/i);
  assert.match(html, /再設定メールを送信/);
  assert.doesNotMatch(html, /name="password"|displayName|確認メールを再送/);
});

test('reset receipt is neutral, gives a 30 minute expiry and waits 60 seconds before resending', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const render = () => renderToStaticMarkup(createElement(AuthStatus, {
    state: { status: 'email-complete', action: 'request-reset', completedAt: 0 },
    retry: async () => {}, hasForm: false,
  }));
  assert.match(render(), /再設定メールをご確認ください/);
  assert.match(render(), /30分以内/);
  assert.doesNotMatch(render(), /送信しました|登録されていません|24時間/);
  now = 59_999;
  assert.match(render(), /disabled[^>]*>1秒後/);
  assert.ok(!render().includes(forgotPasswordPath));
  now++;
  assert.ok(render().includes(forgotPasswordPath));
});

test('only one reset fragment is accepted, URL is cleared and no secret is rendered', () => {
  const { link, render } = open();
  assert.equal(link.read(), 'private-reset');
  const html = render(anonymous);
  assert.match(html, /name="password"/);
  assert.match(html, /name="confirmPassword"/);
  assert.match(html, /<form[^>]*method="post"/i);
  assert.match(html, /aria-label="新しいパスワードを表示する"/);
  assert.match(html, /aria-label="新しいパスワード（確認）を表示する"/);
  assert.equal(html.match(/autoComplete="new-password"/gi)?.length, 2);
  assert.doesNotMatch(html, /private-reset|test-csrf/);
  link.clear();
  assert.match(render(anonymous), /再設定メールのリンクをもう一度開いて/);
  for (const suffix of ['', '?token=value', '#token=', '?x=1#token=a', '#token=a&token=b', '#token=' + 'a'.repeat(1025)]) {
    const invalid = open(suffix);
    assert.equal(invalid.link.read(), undefined);
    const invalidHtml = invalid.render(anonymous);
    assert.match(invalidHtml, /この再設定リンクは無効/);
    assert.ok(invalidHtml.includes(forgotPasswordPath));
    assert.match(invalidHtml, /ログイン画面へ/);
    assert.doesNotMatch(invalidHtml, /<form/);
  }
});

test('each password toggle controls its own field and starts in the hidden state', () => {
  const { render } = open();
  const html = render(anonymous);
  for (const [field, label] of [['password', '新しいパスワード'], ['confirmPassword', '新しいパスワード（確認）']]) {
    const input = html.match(/<input\b[^>]*>/g)?.find(tag => tag.includes('name="' + field + '"'));
    const id = input?.match(/\bid="([^"]+)"/)?.[1];
    assert.ok(id);
    const toggle = html.match(/<button\b[^>]*>/g)?.find(tag => tag.includes('aria-label="' + label + 'を表示する"'));
    assert.ok(toggle);
    assert.ok(toggle.includes('aria-controls="' + id + '"'));
    assert.match(toggle, /aria-pressed="false"/);
  }
});

test('existing sessions and stale contexts cannot submit a password reset', () => {
  const { render } = open();
  const signedIn = render({
    status: 'ready', context: { ...context, authenticated: true, authentication_stage: 'AUTHENTICATED' },
    session: testSession(0), expiresAt: 60_000,
  });
  assert.match(signedIn, /ログアウトしてから/);
  assert.doesNotMatch(signedIn, /<form|person@example|private-reset/);
  assert.doesNotMatch(render({ status: 'stale', checkingAnonymous: true }), /<form/);
});

test('a pending login challenge never suggests an unavailable logout button', () => {
  const { render } = open();
  const html = render({
    status: 'ready', expiresAt: 60_000, context: {
      ...context, authenticated: false, authentication_stage: 'LOGIN_CHALLENGE',
      login_challenge: {
        methods: ['TOTP'], expires_at: context.expires_at, challenge_id: '11111111-1111-4111-8111-111111111111',
      },
    },
  });
  assert.match(html, /ログインしていないブラウザー/);
  assert.doesNotMatch(html, /ログアウトしてから|<form|private-reset/);
});

test('a rejected password can be re-entered after a manual check without opening a new link', () => {
  const { render } = open();
  const html = render({ status: 'error', issue: authIssue('reset_input_invalid') });
  assert.match(html, /入力し直す/);
  assert.doesNotMatch(html, /<form|private-reset|再設定メールを申請する/);
  assert.match(render(anonymous), /name="confirmPassword"/);
});

test('terminal reset outcomes provide a way forward without showing or resubmitting credentials', () => {
  const { render } = open();
  for (const [kind, expected] of [
    ['link_used', /使用済み/], ['link_expired', /有効期限が切れ/], ['link_invalid', /無効/],
    ['reset_unknown', /新しいパスワードでログインをお試し/],
  ] as const) {
    const html = render({ status: 'error', issue: authIssue(kind) });
    assert.match(html, expected);
    assert.ok(html.includes(forgotPasswordPath));
    assert.doesNotMatch(html, /<form|private-reset|確認メールを再送/);
  }
  const success = render({ status: 'email-complete', action: 'reset', completedAt: 0 });
  assert.match(success, /パスワードを再設定しました/);
  assert.match(success, /ログイン画面へ/);
  assert.doesNotMatch(success, /<form|private-reset|再設定メールを申請/);
});
