import { parseMySession } from '../mySession';

const day = 24 * 60 * 60 * 1000;

/** Mirror one synthetic session: reads extend idle time, never its absolute lifetime. */
export function createFixtureSession(now = Date.now) {
  const createdAt = now();
  const absoluteExpiresAt = createdAt + 30 * day;
  let idleExpiresAt = createdAt + 7 * day;

  return function readSession() {
    const checkedAt = now();
    if (checkedAt >= idleExpiresAt) return null;
    idleExpiresAt = Math.min(checkedAt + 7 * day, absoluteExpiresAt);
    return parseMySession({
      session_id: '93902740-9d05-4081-89d9-11b126dfb79a',
      account: {
        account_id: 'c5daca02-aaf7-40dc-ab59-4810bb98fe8d',
        display_name: 'デモ利用者',
        email: 'visitor@example.test',
        email_verified: true,
        status: 'ACTIVE',
        version: '1',
      },
      idle_expires_at: new Date(idleExpiresAt).toISOString(),
      absolute_expires_at: new Date(absoluteExpiresAt).toISOString(),
      business_mfa_expires_at: null,
      privileged_mfa_verified_at: null,
      checked_at: new Date(checkedAt).toISOString(),
    });
  };
}
