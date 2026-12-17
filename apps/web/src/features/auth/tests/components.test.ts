import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthField } from '../components/AuthField';
import { AuthForm } from '../components/AuthForm';
import { AuthNotice } from '../components/AuthNotice';
import { RegistrationTerms } from '../components/RegistrationTerms';
import { AccountForms } from '../AccountForms';

test('field labels and instructions remain connected when errors are displayed', () => {
  const html = renderToStaticMarkup(createElement(AuthField, {
    id: 'email', label: 'メールアドレス', name: 'email', type: 'email', required: true,
    hint: '案内を受け取れるアドレス', error: '形式を確認してください。', 'aria-describedby': 'form-help',
  }));
  assert.match(html, /<label for="email">メールアドレス/);
  assert.match(html, /id="email"/);
  assert.match(html, /aria-describedby="form-help email-hint email-error"/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /id="email-hint"/);
  assert.match(html, /id="email-error"/);
});

test('a valid field has no dangling error description or false invalid state', () => {
  const html = renderToStaticMarkup(createElement(AuthField, { id: 'password', label: 'パスワード', type: 'password' }));
  assert.doesNotMatch(html, /aria-invalid="true"|aria-describedby|password-error/);
});

test('notices expose errors as alerts and information as non-success statuses', () => {
  const error = renderToStaticMarkup(createElement(AuthNotice, { title: '確認できません', kind: 'error' }, '再確認してください。'));
  assert.match(error, /role="alert"/);
  assert.match(error, /確認できません/);
  const info = renderToStaticMarkup(createElement(AuthNotice, { title: '入力を確認しました' }, 'ログインは準備中です。'));
  assert.match(info, /role="status"/);
  assert.doesNotMatch(info, /auth-notice--success/);
});

test('the preview clearly identifies unsent input and does not claim registration or login success', () => {
  const html = renderToStaticMarkup(createElement(AccountForms));
  assert.match(html, /入力内容は送信されません/);
  assert.match(html, /<h1 id="auth-title">ログイン<\/h1>/);
  assert.match(html, /Google で続ける/);
  assert.match(html, /type="password"/);
  assert.match(html, /autoComplete="current-password"/);
  assert.match(html, /aria-pressed="false"/);
  assert.doesNotMatch(html, /ログインできます|ログイン済みです|登録が完了|ログインが完了|auth-notice--success/);
  assert.doesNotMatch(html, /maxlength|localStorage|sessionStorage/i);
  assert.doesNotMatch(html, /もう一度ログイン/);
});

test('the login form explains why the user is back after confirmed sign-out', () => {
  const html = renderToStaticMarkup(createElement(AccountForms, { loginRequired: true }));
  assert.match(html, /role="status">続けるには、もう一度ログインしてください。/);
  assert.match(html, /入力内容は送信されません/);
});

test('password rules match the operation before the first submission', () => {
  for (const mode of ['login', 'register'] as const) {
    const html = renderToStaticMarkup(createElement(AuthForm, {
      draft: { mode, displayName: '', email: '' }, setDraft() {}, actionsDisabled: false,
      onLogin: async () => {},
      registration: mode === 'register' ? { termsUrl: '/terms/registration/1', verifiedTerms: { current: undefined }, policy: 'available', submit: async () => {} } : undefined,
    }));
    assert.match(html, /<form[^>]*method="post"/i);
    assert.match(html, /aria-label="パスワードを表示する"/);
    assert.match(html, /15〜128文字.*前後の空白/);
    if (mode === 'register') {
      assert.match(html, /よく使われるパスワード.*同じ文字の繰り返し/);
      assert.match(html, /autoComplete="new-password"/);
    } else {
      assert.doesNotMatch(html, /よく使われる|同じ文字の繰り返し/);
      assert.match(html, /autoComplete="current-password"/);
    }
  }
});

test('outdated policy explains how to return to registration before a POST', () => {
  const html = renderToStaticMarkup(createElement(RegistrationTerms, {
    registration: { termsUrl: '/terms/registration/1', verifiedTerms: { current: undefined }, policy: 'outdated', submit: async () => {} }, onChange() {},
    terms: { state: { status: 'loading' }, retry: () => undefined, confirm: () => undefined },
  }));
  assert.match(html, /入力内容が消えます。ログイン画面で「新規登録」/);
  assert.match(html, /type="button"[^>]*>画面を更新する/);
});

test('only the connected login form invites an actual sign-in', () => {
  const html = renderToStaticMarkup(createElement(AccountForms, { onLogin: async () => {} }));
  assert.match(html, /登録済みのメールアドレスとパスワード/);
  assert.doesNotMatch(html, /プレビュー|入力内容は送信されません/);
});
