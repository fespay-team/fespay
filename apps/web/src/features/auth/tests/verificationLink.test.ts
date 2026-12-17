import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { authIssue } from '../authIssues';
import { VerifyEmail } from '../components/VerifyEmail';
import type { AuthState } from '../contracts';
import { readVerificationLink } from '../verificationLink';

function read(path: string) {
  const location = new URL(path, 'https://example.test');
  const history = { replaceState: (_: unknown, __: string, url: string) => { location.href = new URL(url, location).href; } };
  const link = readVerificationLink(location, history as History);
  return { link, location };
}

test('only a single token in the verification fragment is accepted, and the URL is cleaned', () => {
  const path = '/auth/verify-email';
  const { link, location } = read(path + '#token=secret%2Bvalue');
  assert.equal(location.hash, '');
  assert.equal(location.pathname, '/');
  assert.equal(link?.read(), 'secret+value');
  link?.clear();
  assert.equal(link?.read(), undefined);
  for (const suffix of ['', '?token=secret', '?token=x#token=y', '#token=', '#token=a&token=b', '#token=a&other=b', '#token=' + 'a'.repeat(1025)]) {
    const invalid = read(path + suffix);
    assert.equal(invalid.location.href, 'https://example.test/');
    assert.equal(invalid.link?.hadToken, false);
    assert.equal(invalid.link?.read(), undefined);
  }
  assert.equal(read('/#auth-content').link, undefined);
});

test('after a session change a discarded link asks to reopen the email without claiming it was invalid', () => {
  const { link } = read('/auth/verify-email#token=private-link');
  assert.ok(link?.hadToken);
  link.clear();
  const html = renderToStaticMarkup(createElement(VerifyEmail, {
    link, refresh: async () => {}, verify: () => assert.fail('unexpected submission'),
    state: { status: 'ready', expiresAt: 1000, context: {
      authentication_stage: 'ANONYMOUS', authenticated: false, csrf_token: 'test-csrf',
      expires_at: '2026-12-14T10:00:00Z', checked_at: '2026-12-14T09:30:00Z',
    } },
  }));
  assert.match(html, /確認メールのリンクをもう一度開いて/);
  assert.doesNotMatch(html, /リンクが無効|確認メールを再送する|メールアドレスを確認する|private-link/);
});

test('opening a link never submits it, renders a token or declares login success', () => {
  const { link } = read('/auth/verify-email#token=private-link');
  assert.ok(link);
  const render = (state: AuthState) => renderToStaticMarkup(createElement(VerifyEmail, {
    link, state, refresh: async () => {}, verify: () => assert.fail('unexpected submission'),
  }));
  const html = render({ status: 'ready', expiresAt: 1000, context: {
    authentication_stage: 'ANONYMOUS', authenticated: false, csrf_token: 'csrf-secret',
    expires_at: '2026-12-14T10:00:00Z', checked_at: '2026-12-14T09:30:00Z',
  } });
  assert.match(html, /メールアドレスを確認する/);
  assert.doesNotMatch(html, /private-link|csrf-secret|確認しました/);
  for (const kind of ['link_expired', 'link_used', 'link_invalid', 'verification_unknown'] as const) {
    const result = render({ status: 'error', issue: authIssue(kind) });
    assert.ok(result.includes(authIssue(kind).title));
    assert.doesNotMatch(result, /メールアドレスを確認する|private-link/);
  }
  const done = render({ status: 'email-complete', action: 'verify', completedAt: 1 });
  assert.match(done, /メールアドレスを確認しました/);
  assert.doesNotMatch(done, /ログイン済み|private-link/);
  link.clear();
  const failure = render({ status: 'error', issue: authIssue('unavailable') });
  assert.match(failure, /認証状態を再確認/);
  assert.doesNotMatch(failure, /リンクが無効/);
  assert.match(render({ status: 'stale' }), /続ける/);
});
