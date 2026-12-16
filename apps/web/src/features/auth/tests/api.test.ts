import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthRequestError, createAuthAdapter, parseAuthContext } from '../api';
import type { AuthContext, AuthIssueKind } from '../contracts';

const anonymous = (): AuthContext => ({
  csrf_token: 'memory-only-token', authentication_stage: 'ANONYMOUS', authenticated: false,
  checked_at: '2026-12-04T01:00:00Z', expires_at: '2026-12-04T01:30:00Z',
});
const challenge = () => ({
  challenge_id: '11111111-1111-4111-8111-111111111111', methods: ['TOTP', 'RECOVERY_CODE'],
  expires_at: '2026-12-04T01:05:00Z',
});
const isIssue = (kind: AuthIssueKind) => (error: unknown) => error instanceof AuthRequestError && error.issue.kind === kind;
const fetchResponse = (response: Response): typeof fetch => async () => response;

test('the three stages preserve the authoritative stage and authentication boolean', () => {
  const values = [anonymous(), { ...anonymous(), authentication_stage: 'AUTHENTICATED', authenticated: true },
    { ...anonymous(), authentication_stage: 'LOGIN_CHALLENGE', login_challenge: challenge() }];
  for (const value of values) assert.deepEqual(parseAuthContext(value), value);
});

test('contradictory authentication booleans and unknown stages cannot become ready', () => {
  for (const value of [
    { ...anonymous(), authenticated: true },
    { ...anonymous(), authentication_stage: 'AUTHENTICATED' },
    { ...anonymous(), authentication_stage: 'LOGIN_CHALLENGE', authenticated: true, login_challenge: challenge() },
    { ...anonymous(), authentication_stage: 'MFA_COMPLETE' },
  ]) assert.throws(() => parseAuthContext(value), isIssue('invalid_response'));
});

test('challenge data is required only while login is incomplete', () => {
  for (const value of [
    { ...anonymous(), authentication_stage: 'LOGIN_CHALLENGE' },
    { ...anonymous(), login_challenge: challenge() },
    { ...anonymous(), authentication_stage: 'AUTHENTICATED', authenticated: true, login_challenge: challenge() },
  ]) assert.throws(() => parseAuthContext(value), isIssue('invalid_response'));
});

test('a challenge rejects malformed identifiers, unavailable methods and duplicate methods', () => {
  for (const partial of [
    { challenge_id: 'private-auth-session' }, { methods: [] }, { methods: ['EMAIL'] },
    { methods: ['TOTP', 'TOTP'] }, { methods: ['TOTP', 'RECOVERY_CODE', 'TOTP'] },
    { expires_at: '2026-12-04T10:05:00+09:00' }, { secret: 'unexpected' },
  ]) assert.throws(() => parseAuthContext({ ...anonymous(), authentication_stage: 'LOGIN_CHALLENGE',
    login_challenge: { ...challenge(), ...partial } }), isIssue('invalid_response'));
});

test('invalid response structure, secrets, and timestamps are rejected', () => {
  for (const value of [null, [], {}, { ...anonymous(), extra: true }, { ...anonymous(), csrf_token: '' },
    { ...anonymous(), csrf_token: 'a'.repeat(1025) }, { ...anonymous(), authenticated: 'false' },
    { ...anonymous(), checked_at: 'not-a-date' }, { ...anonymous(), expires_at: anonymous().checked_at },
    { ...anonymous(), expires_at: '2026-12-04T00:59:59Z' },
  ]) assert.throws(() => parseAuthContext(value), isIssue('invalid_response'));
});

test('invalid calendar dates cannot be normalized into a valid authentication lifetime', () => {
  assert.throws(() => parseAuthContext({ ...anonymous(), checked_at: '2026-02-30T00:00:00Z',
    expires_at: '2026-03-03T00:00:00Z' }), isIssue('invalid_response'));
});

test('the opaque CSRF token length is measured in Unicode code points, as in OpenAPI', () => {
  const atLimit = '🔑'.repeat(1024);
  assert.equal(parseAuthContext({ ...anonymous(), csrf_token: atLimit }).csrf_token, atLimit);
  assert.throws(() => parseAuthContext({ ...anonymous(), csrf_token: atLimit + 'x' }), isIssue('invalid_response'));
});

test('the live adapter reads only the same-origin public context with credentials and no cache', async () => {
  let observed: { input: RequestInfo | URL; init?: RequestInit } | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    observed = { input, init };
    return Response.json(anonymous());
  };
  const result = await createAuthAdapter(fetcher).getContext(new AbortController().signal);
  assert.deepEqual(result, anonymous());
  assert.equal(observed?.input, '/v1/auth/context');
  assert.equal(observed?.init?.method, 'GET');
  assert.equal(observed?.init?.credentials, 'same-origin');
  assert.equal(observed?.init?.cache, 'no-store');
  assert.equal(observed?.init?.redirect, 'error');
  assert.equal(new Headers(observed?.init?.headers).get('Accept'), 'application/json');
  assert.equal(observed?.init?.body, undefined);
});

for (const [status, kind] of [[401, 'context_unauthorized'], [403, 'forbidden'], [429, 'rate_limited'], [503, 'unavailable']] as const) {
  test(`HTTP ${status} is ${kind} and never exposes a raw server body`, async () => {
    const secret = 'password=private-value&csrf_token=private-token';
    const adapter = createAuthAdapter(fetchResponse(Response.json({ code: secret, message: secret, request_id: secret },
      { status, headers: { 'Retry-After': '7' } })));
    const before = performance.now();
    await assert.rejects(adapter.getContext(new AbortController().signal), error => {
      assert.ok(error instanceof AuthRequestError);
      assert.equal(error.issue.kind, kind);
      assert.doesNotMatch(JSON.stringify(error.issue) + error.message, /private-value|private-token/);
      if (status === 429) {
        assert.ok(error.issue.retryAt! >= before + 7000);
        assert.ok(error.issue.retryAt! <= performance.now() + 7000);
      } else assert.equal(error.issue.retryAt, undefined);
      return true;
    });
  });
}

test('missing or invalid Retry-After never enables immediate repeated requests', async () => {
  for (const retryAfter of [undefined, 'nonsense', '-1', '0']) {
    const response = new Response(null, { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } });
    const before = performance.now();
    await assert.rejects(createAuthAdapter(fetchResponse(response)).getContext(new AbortController().signal), error => {
      assert.ok(error instanceof AuthRequestError);
      assert.equal(error.issue.kind, 'rate_limited');
      assert.ok(error.issue.retryAt! >= before + 1000);
      return true;
    });
  }
});

test('malformed JSON, HTML success, and malformed context do not turn into anonymous success', async () => {
  for (const response of [
    new Response('{invalid', { headers: { 'Content-Type': 'application/json' } }),
    new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } }),
    new Response(JSON.stringify(anonymous()), { headers: { 'Content-Type': 'application/jsonp' } }),
    Response.json({ authenticated: false }),
  ]) await assert.rejects(createAuthAdapter(fetchResponse(response)).getContext(new AbortController().signal), isIssue('invalid_response'));
});

test('network exceptions are sanitized instead of displaying transport or credential details', async () => {
  const fetcher: typeof fetch = async () => { throw new Error('secret-access-token in internal endpoint'); };
  await assert.rejects(createAuthAdapter(fetcher).getContext(new AbortController().signal), error => {
    assert.ok(error instanceof AuthRequestError);
    assert.equal(error.issue.kind, 'network');
    assert.doesNotMatch(JSON.stringify(error.issue) + error.message, /secret-access-token|internal endpoint/);
    return true;
  });
});

test('losing the connection during the response body is a retryable network error', async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(new TypeError('connection interrupted')); },
  });
  const partialResponse = new Response(stream, { headers: { 'Content-Type': 'application/json' } });
  const adapter = createAuthAdapter(fetchResponse(partialResponse));
  await assert.rejects(adapter.getContext(new AbortController().signal), isIssue('network'));
});

test('caller cancellation reaches the fetch without being mislabeled as a network failure', async () => {
  const caller = new AbortController();
  let fetchSignal: AbortSignal | undefined;
  const cancelled = new DOMException('cancelled', 'AbortError');
  const fetcher: typeof fetch = async (_input, init) => new Promise((_resolve, reject) => {
    fetchSignal = init!.signal as AbortSignal;
    fetchSignal.addEventListener('abort', () => reject(cancelled), { once: true });
  });
  const result = createAuthAdapter(fetcher).getContext(caller.signal);
  caller.abort();
  assert.equal(fetchSignal?.aborted, true);
  await assert.rejects(result, error => error === cancelled);
});
