import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthRequestError, createAuthAdapter } from '../api';
import { parseMySession } from '../mySession';

const checkedAt = '2026-12-08T03:10:20.123456Z';
const idleExpiresAt = '2026-12-15T03:10:20.123456Z';
const absoluteExpiresAt = '2027-01-06T08:00:00Z';
const account = {
  account_id: '22222222-2222-4222-8222-222222222222', display_name: '来場者🎆',
  email: 'guest+test@example.test', email_verified: true, status: 'ACTIVE', version: '9007199254740993',
};
const session = {
  session_id: '11111111-1111-4111-8111-111111111111', account,
  idle_expires_at: idleExpiresAt, absolute_expires_at: absoluteExpiresAt, checked_at: checkedAt,
  business_mfa_expires_at: null, privileged_mfa_verified_at: '2026-12-07T03:10:20Z',
};

test('getMySession uses the same-origin cookie and returns only the personal display fields', async () => {
  const api = createAuthAdapter(async (path, init) => {
    assert.equal(path, '/v1/auth/session');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.body, undefined);
    assert.deepEqual([...new Headers(init?.headers)], [['accept', 'application/json']]);
    return Response.json(session);
  });
  assert.deepEqual(await api.getMySession(new AbortController().signal), {
    displayName: account.display_name, email: account.email, emailVerified: true, accountStatus: 'ACTIVE',
    checkedAt, idleExpiresAt, absoluteExpiresAt,
  });
});

test('getMySession rejects incomplete or contradictory success payloads', async () => {
  const badAccounts = [
    { ...account, account_id: 'provider-internal-id' }, { ...account, status: 'UNKNOWN' },
    { ...account, version: 1 }, { ...account, email_verified: 'yes' }, { ...account, email: 'invalid' },
    { ...account, email: 'guest@-example.com' }, { ...account, email: 'guest@example..test' },
    { ...account, email: 'bad<name>@example.test' }, { ...account, email: 'guest..last@example.test' },
    { ...account, display_name: '改行\n名' }, { ...account, display_name: '🎆'.repeat(41) },
    { ...account, extraSecret: 'unexpected' },
  ];
  const badSessions = [
    ...badAccounts.map(bad => ({ ...session, account: bad })),
    { ...session, session_id: '' }, { ...session, checked_at: '2026-02-30T00:00:00Z' },
    { ...session, business_mfa_expires_at: undefined }, { ...session, privileged_mfa_verified_at: 0 },
    { ...session, idle_expires_at: '2027-01-06T08:00:00.000001Z' }, { ...session, extra: 'unexpected' },
  ];
  for (const bad of badSessions) {
    const api = createAuthAdapter(async () => Response.json(bad));
    await assert.rejects(api.getMySession(new AbortController().signal), (error: unknown) =>
      error instanceof AuthRequestError && error.issue.kind === 'invalid_response');
  }
});

test('wire precision, account status and email verification are not inferred or normalized', () => {
  const quotedEmail = '"example..alias"@example.test';
  assert.equal(parseMySession({ ...session, account: { ...account, email: quotedEmail } }).email, quotedEmail);
  for (const status of ['LOCKED', 'DELETION_PENDING']) {
    const result = parseMySession({
      ...session, idle_expires_at: absoluteExpiresAt.replace('Z', '.000000Z'),
      account: { ...account, status, display_name: '🎆'.repeat(40), email_verified: false },
    });
    assert.equal(result.accountStatus, status);
    assert.equal(result.emailVerified, false);
    assert.equal(result.checkedAt, checkedAt);
    assert.equal(result.idleExpiresAt, '2027-01-06T08:00:00.000000Z');
  }
});

test('server errors do not expose session data or turn into an anonymous session', async () => {
  for (const [status, kind] of [[401, 'unauthorized'], [403, 'forbidden'], [429, 'rate_limited'], [503, 'unavailable']] as const) {
    const api = createAuthAdapter(async () => Response.json(session, { status, headers: { 'Retry-After': '10' } }));
    await assert.rejects(api.getMySession(new AbortController().signal), (error: unknown) => {
      assert.ok(error instanceof AuthRequestError);
      assert.equal(error.issue.kind, kind);
      assert.doesNotMatch(JSON.stringify(error.issue), /guest\+test|来場者|11111111/);
      if (status === 429) assert.ok(error.issue.retryAt! > performance.now());
      return true;
    });
  }
});
