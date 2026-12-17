import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthRequestError, createAuthAdapter } from '../api';
import type { AuthIssueKind } from '../contracts';
import { wireSession as session } from './sessionFixtures';

const credentials = { email: 'Guest+test@example.test', password: ' pass phrase 🎆 with spaces ' };
const csrf = 'test-preauth-token';
const challenge = {
  challenge_id: '11111111-1111-4111-8111-111111111111', expires_at: '2026-12-10T12:10:00Z',
  methods: ['TOTP', 'RECOVERY_CODE'],
};

function login(fetcher: typeof fetch, token = csrf, signal = new AbortController().signal) {
  return createAuthAdapter(fetcher).loginEmail(credentials, token, signal);
}

function isIssue(kind: AuthIssueKind) {
  return (error: unknown) => {
    assert.ok(error instanceof AuthRequestError);
    assert.equal(error.issue.kind, kind);
    assert.doesNotMatch(JSON.stringify(error.issue) + error.message, /raw-secret/);
    return true;
  };
}

test('login posts the original credentials once with same-origin cookies and the current CSRF token', async () => {
  let posts = 0;
  const outcome = await login(async (url, init) => {
    posts++;
    assert.equal(url, '/v1/auth/email/login');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-store');
    assert.deepEqual([...new Headers(init?.headers)], [
      ['accept', 'application/json'], ['content-type', 'application/json'],
      ['x-csrf-token', csrf], ['x-fespay-client-revision', '1'],
    ]);
    assert.deepEqual(JSON.parse(String(init?.body)), credentials);
    return Response.json(session);
  });
  assert.equal(posts, 1);
  assert.deepEqual(outcome, {
    stage: 'AUTHENTICATED', identity: { sessionId: session.session_id, accountId: session.account.account_id },
  });
});

test('only 202 with a valid challenge is a challenge outcome, not an authenticated session', async () => {
  assert.deepEqual(await login(async () => Response.json(challenge, { status: 202 })), {
    stage: 'LOGIN_CHALLENGE', challengeId: challenge.challenge_id,
  });
  for (const response of [Response.json(session, { status: 202 }), Response.json(challenge),
    Response.json({ ...challenge, methods: [] }, { status: 202 }), Response.json({ session_id: 'raw-secret' }),
    new Response('<html>raw-secret</html>'), Response.json(session, { status: 201 })]) {
    await assert.rejects(login(async () => response), isIssue('login_unknown'));
  }
});

test('only known status/code pairs produce actionable feedback; never echo server messages', async () => {
  for (const [status, code, kind] of [
    [401, 'AUTH_INVALID', 'invalid_credentials'], [403, 'FORBIDDEN', 'login_forbidden'],
    [403, 'CSRF_INVALID', 'login_context_invalid'], [401, 'AUTH_REQUIRED', 'login_context_invalid'],
    [400, 'MALFORMED_REQUEST', 'email_format_invalid'],
    [413, 'PAYLOAD_TOO_LARGE', 'email_too_large'],
    [415, 'UNSUPPORTED_MEDIA_TYPE', 'email_format_invalid'],
    [503, 'UNSUPPORTED_MEDIA_TYPE', 'login_unknown'],
    [422, 'VALIDATION_ERROR', 'login_input_invalid'], [503, 'AUTH_INVALID', 'login_unknown'],
    [403, 'raw-secret', 'login_unknown'],
  ] as const) {
    const response = Response.json({ code, message: 'raw-secret' }, { status });
    await assert.rejects(login(async () => response), isIssue(kind));
  }
});

test('a 429 uses the monotonic Retry-After deadline even without a JSON body', async t => {
  t.mock.method(performance, 'now', () => 250);
  const response = new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  await assert.rejects(login(async () => response), error => {
    assert.ok(error instanceof AuthRequestError);
    assert.equal(error.issue.kind, 'rate_limited');
    assert.equal(error.issue.retryAt, 60_250);
    return true;
  });
});

test('a missing CSRF token or an already cancelled submission never sends credentials', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return Response.json(session); };
  await assert.rejects(login(fetcher, ''), isIssue('login_context_invalid'));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(login(fetcher, csrf, controller.signal), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('network failure and timeout have unknown outcomes and never replay the POST', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  await assert.rejects(login(async () => { calls++; throw new Error('raw-secret'); }), isIssue('login_unknown'));
  const pending = login((_url, init) => new Promise((_resolve, reject) => {
    calls++;
    init?.signal?.addEventListener('abort', () => reject(new Error('raw-secret')), { once: true });
  }));
  t.mock.timers.tick(10_000);
  await assert.rejects(pending, isIssue('login_unknown'));
  assert.equal(calls, 2);
});
