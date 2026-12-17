import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuthAdapter, AuthRequestError } from '../api';
import type { AuthIssueKind, EmailAction } from '../contracts';

const email = 'guest@example.test';
const password = ' password with spaces 🎆 ';
const registration = { kind: 'register', termsVersion: '1', displayName: '来場者', email, password, accepted: true } as const;
const verify = { kind: 'verify', token: 'private-link' } as const;
const resend = { kind: 'resend', email } as const;
const requestReset = { kind: 'request-reset', email } as const;
const reset = { kind: 'reset', token: verify.token, newPassword: password } as const;
const ack = { accepted: true, checked_at: '2026-12-14T10:10:00.123Z' };

function send(input: EmailAction, fetcher: typeof fetch, csrf = 'test-csrf') {
  return createAuthAdapter(fetcher).submitEmail(input, csrf, new AbortController().signal);
}

function expectIssue(kind: AuthIssueKind) {
  return (error: unknown) => {
    assert.ok(error instanceof AuthRequestError);
    assert.equal(error.issue.kind, kind);
    assert.doesNotMatch(JSON.stringify(error.issue) + error.message, /private-link|password with spaces|guest@/);
    return true;
  };
}

for (const [action, path, body, status] of [
  [registration, 'register', { display_name: '来場者', email, password, terms_version: '1', accepted: true }, 202],
  [verify, 'verify', { token: verify.token }, 200],
  [resend, 'verification-requests', { email }, 202],
  [requestReset, 'password-reset-requests', { email }, 202],
  [reset, 'password-reset', { token: reset.token, new_password: password }, 200],
] as const) {
  test(path + ' sends only its own fields and accepts the documented acknowledgement', async () => {
    let calls = 0;
    await send(action, async (url, init) => {
      calls++;
      assert.equal(url, '/v1/auth/email/' + path);
      assert.equal(init?.method, 'POST');
      assert.equal(init?.credentials, 'same-origin');
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.redirect, 'error');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('X-CSRF-Token'), 'test-csrf');
      assert.equal(headers.get('X-FesPay-Client-Revision'), '1');
      assert.deepEqual(JSON.parse(String(init?.body)), body);
      return Response.json(ack, { status });
    });
    assert.equal(calls, 1);
  });
}

test('missing consent, CSRF or an empty/oversized link never causes a request', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return Response.json(ack); };
  for (const termsVersion of ['', '0', '01', '1.5', '/terms', '１']) {
    await assert.rejects(send({ ...registration, termsVersion }, fetcher), expectIssue('email_input_invalid'));
  }
  await assert.rejects(send({ ...registration, accepted: false }, fetcher), expectIssue('email_input_invalid'));
  await assert.rejects(send(registration, fetcher, ''), expectIssue('email_context_invalid'));
  for (const token of ['', 'a'.repeat(1025)]) {
    await assert.rejects(send({ kind: 'verify', token }, fetcher), expectIssue('link_invalid'));
    await assert.rejects(send({ ...reset, token }, fetcher), expectIssue('link_invalid'));
  }
  await assert.rejects(send(reset, fetcher, ''), expectIssue('email_context_invalid'));
  for (const newPassword of ['', 'a'.repeat(15), '🔐'.repeat(13) + 'x', 'x'.repeat(128) + ' ']) {
    await assert.rejects(send({ ...reset, newPassword }, fetcher), expectIssue('reset_input_invalid'));
  }
  assert.equal(calls, 0);
});

test('rejections use the operation, HTTP status and stable code, never the raw message', async () => {
  for (const [action, status, code, expected] of [
    [registration, 409, 'TERMS_VERSION_MISMATCH', 'terms_changed'],
    [registration, 409, 'CLIENT_UPDATE_REQUIRED', 'update_required'],
    [resend, 409, 'CLIENT_UPDATE_REQUIRED', 'email_request_unknown'],
    [verify, 409, 'CLIENT_UPDATE_REQUIRED', 'verification_unknown'],
    [registration, 422, 'VALIDATION_ERROR', 'registration_input_invalid'],
    [resend, 400, 'MALFORMED_REQUEST', 'email_format_invalid'],
    [registration, 413, 'PAYLOAD_TOO_LARGE', 'email_too_large'],
    [resend, 415, 'UNSUPPORTED_MEDIA_TYPE', 'email_format_invalid'],
    [resend, 403, 'FORBIDDEN', 'forbidden'],
    [resend, 422, 'VALIDATION_ERROR', 'email_input_invalid'],
    [resend, 403, 'CSRF_INVALID', 'email_context_invalid'],
    [verify, 409, 'TOKEN_EXPIRED', 'link_expired'],
    [verify, 409, 'TOKEN_CONSUMED', 'link_used'],
    [verify, 401, 'AUTH_INVALID', 'link_invalid'],
    [verify, 400, 'MALFORMED_REQUEST', 'email_format_invalid'],
    [verify, 413, 'PAYLOAD_TOO_LARGE', 'email_too_large'],
    [verify, 415, 'UNSUPPORTED_MEDIA_TYPE', 'email_format_invalid'],
    [verify, 422, 'VALIDATION_ERROR', 'link_invalid'],
    [verify, 503, 'TOKEN_CONSUMED', 'verification_unknown'],
    [requestReset, 422, 'VALIDATION_ERROR', 'email_input_invalid'],
    [requestReset, 403, 'CSRF_INVALID', 'email_context_invalid'],
    [requestReset, 500, 'INTERNAL_ERROR', 'reset_request_unknown'],
    [reset, 409, 'TOKEN_EXPIRED', 'link_expired'],
    [reset, 409, 'TOKEN_CONSUMED', 'link_used'],
    [reset, 401, 'AUTH_INVALID', 'link_invalid'],
    [reset, 422, 'VALIDATION_ERROR', 'reset_input_invalid'],
    [reset, 403, 'CSRF_INVALID', 'email_context_invalid'],
    [reset, 503, 'TOKEN_CONSUMED', 'reset_unknown'],
  ] as const) {
    await assert.rejects(send(action, async () => Response.json({ code, message: verify.token }, { status })), expectIssue(expected));
  }
  await assert.rejects(send(resend, async () => new Response(null, { status: 429 })), expectIssue('rate_limited'));
});

test('unexpected acknowledgements and lost responses never count as success or trigger a second POST', async () => {
  for (const response of [Response.json(ack), Response.json({ ...ack, accepted: false }, { status: 202 }),
    Response.json({ ...ack, checked_at: 'invalid' }, { status: 202 }),
    Response.json({ ...ack, token: verify.token }, { status: 202 }), new Response('<html>')]) {
    await assert.rejects(send(registration, async () => response), expectIssue('email_request_unknown'));
  }
  await assert.rejects(send(reset, async () => Response.json(ack, { status: 202 })), expectIssue('reset_unknown'));
  await assert.rejects(send(requestReset, async () => Response.json(ack)), expectIssue('reset_request_unknown'));
  let calls = 0;
  await assert.rejects(send(verify, async () => { calls++; throw new Error(verify.token); }), expectIssue('verification_unknown'));
  assert.equal(calls, 1);
});
