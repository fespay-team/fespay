import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createAuthAdapter } from '../api';
import { authIssue } from '../authIssues';
import { createAuthController } from '../controller';
import { ResetPassword } from '../components/ResetPassword';
import { VerifyEmail } from '../components/VerifyEmail';
import type { AuthState } from '../contracts';
import { readVerificationLink, resetPasswordPath, type VerificationLink } from '../verificationLink';
import { testSession } from './sessionFixtures';

function read(path: string, route?: '/auth/verify-email' | typeof resetPasswordPath) {
  const location = new URL(path, 'https://example.test');
  const history = { replaceState: (_: unknown, __: string, url: string) => { location.href = new URL(url, location).href; } };
  const link = readVerificationLink(location, history, route);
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

test('a malformed link offers resend even when initial context is unavailable', () => {
  const { link } = read('/auth/verify-email#token=first-secret&token=second-secret');
  assert.ok(link);
  for (const kind of ['network', 'rate_limited'] as const) {
    const html = renderToStaticMarkup(createElement(VerifyEmail, {
      link, state: { status: 'error', issue: authIssue(kind) },
      refresh: async () => {}, verify: () => assert.fail('invalid link cannot submit'),
    }));
    assert.match(html, /確認リンクが無効/);
    assert.match(html, /href="\/auth\/resend-verification"/);
    assert.match(html, /ログイン画面へ/);
    assert.doesNotMatch(html, /メールアドレスを確認する|first-secret|second-secret/);
  }
});

const context = {
  csrf_token: 'test-csrf', checked_at: new Date(0).toISOString(), expires_at: new Date(60_000).toISOString(),
};
const activeStates: AuthState[] = [
  { status: 'session-loading', expiresAt: 60_000 },
  {
    status: 'ready', expiresAt: 60_000, session: testSession(0),
    context: { ...context, authenticated: true, authentication_stage: 'AUTHENTICATED' },
  },
  {
    status: 'ready', expiresAt: 60_000,
    context: {
      ...context, authenticated: false, authentication_stage: 'LOGIN_CHALLENGE',
      login_challenge: {
        methods: ['TOTP'], expires_at: context.expires_at, challenge_id: '11111111-1111-4111-8111-111111111111',
      },
    },
  },
];

for (const route of ['/auth/verify-email', resetPasswordPath] as const) {
  const reset = route === resetPasswordPath;
  const unexpected = () => assert.fail('malformed link cannot be submitted');
  const render = (state: AuthState, link: VerificationLink) => {
    const props = { link, state, refresh: async () => {} };
    return renderToStaticMarkup(reset
      ? createElement(ResetPassword, { ...props, reset: unexpected })
      : createElement(VerifyEmail, { ...props, verify: unexpected }));
  };

  test(route + ' keeps a way back after a failed profile read with a well-formed link', () => {
    const { link } = read(route + '#token=private-link', route);
    assert.ok(link?.hadToken);
    const html = render({ status: 'error', issue: authIssue('unavailable'), hadActiveContext: true }, link);
    assert.match(html, /認証状態を再確認/);
    assert.match(html, /href="\/">アカウント画面へ/);
    assert.doesNotMatch(html, /private-link|<input|メールアドレスを確認する|再送する|再設定メールを申請する/);
    const offline = render({ status: 'error', issue: authIssue('network') }, link);
    assert.doesNotMatch(offline, /アカウント画面へ/);
  });

  test(route + ' keeps account navigation after a failed session read until a recheck confirms anonymity', async () => {
    const { link } = read(route, route);
    assert.ok(link && !link.hadToken);
    let now = performance.now();
    let contexts = 0, profiles = 0;
    const controller = createAuthController(createAuthAdapter(async (path, init) => {
      assert.equal(init?.method, 'GET');
      if (path === '/v1/auth/context') {
        contexts++;
        if (contexts === 2) throw new TypeError('offline');
        return Response.json(contexts === 5
          ? { ...context, authenticated: false, authentication_stage: 'ANONYMOUS' }
          : { ...context, authenticated: true, authentication_stage: 'AUTHENTICATED' });
      }
      assert.equal(path, '/v1/auth/session');
      return new Response(null, { status: [503, 429, 401][profiles++], headers: { 'Retry-After': '60' } });
    }), () => now);

    const retry = async (expected: RegExp) => {
      await controller.refresh();
      const state = controller.getSnapshot();
      assert.equal(state.status, 'error');
      assert.doesNotMatch(JSON.stringify(state), /test-csrf|person@example/);
      const html = render(state, link);
      assert.match(html, reset ? /この再設定リンクは無効/ : /確認リンクが無効/);
      assert.match(html, /href="\/">アカウント画面へ/);
      assert.match(html, expected);
      assert.doesNotMatch(html, /href="\/auth\/|再設定メールを申請|確認メールを再送|ログイン画面へ/);
    };
    await retry(/認証状態を再確認/); // The context was authenticated, but the session read failed.
    await retry(/認証状態を再確認/); // A failed context retry cannot establish anonymity.
    await retry(/<button[^>]*disabled[^>]*>\d+秒後/);
    await retry(/<button[^>]*disabled[^>]*>\d+秒後/);
    assert.deepEqual([contexts, profiles], [3, 2]);
    now = performance.now() + 60_000;
    await retry(/ログインし直す/);
    await controller.refresh();
    assert.deepEqual([contexts, profiles], [5, 3]);
    const html = render(controller.getSnapshot(), link);
    assert.match(html, reset ? /再設定メールを申請する/ : /確認メールを再送する/);
    assert.match(html, /ログイン画面へ/);
  });

  test(route + ' reports malformed links before session instructions and keeps account navigation', () => {
    for (const suffix of ['', '#token=', '#token=first-secret&token=second-secret']) {
      const { link } = read(route + suffix, route);
      assert.ok(link && !link.hadToken);
      for (const status of ['loading', 'stale'] as const) {
        const html = render({ status }, link);
        assert.match(html, reset ? /この再設定リンクは無効/ : /確認リンクが無効/);
        assert.doesNotMatch(html, /href="\/auth\/|再設定メールを申請|確認メールを再送|ログアウト/);
        if (status === 'stale') assert.match(html, /認証状態を再確認/);
        else assert.doesNotMatch(html, /<button/);
      }
      for (const state of activeStates) {
        const html = render(state, link);
        assert.match(html, reset ? /この再設定リンクは無効/ : /確認リンクが無効/);
        assert.match(html, /href="\/">アカウント画面へ/);
        assert.doesNotMatch(html, /別のログイン手続き|ログアウト|ブラウザー|再設定メールを申請/);
        assert.doesNotMatch(html, /<form|<button|href="\/auth\/|first-secret|second-secret|person@example/);
      }
    }
  });
}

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
