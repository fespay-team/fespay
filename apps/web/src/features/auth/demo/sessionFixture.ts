import { parseMySession } from '../mySession';

/** Synthetic server data for the demo; no real identities, cookies or sessions. */
export function fixtureSession(now = Date.now()) {
  const day = 24 * 60 * 60 * 1000;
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
    idle_expires_at: new Date(now + 7 * day).toISOString(),
    absolute_expires_at: new Date(now + 30 * day).toISOString(),
    business_mfa_expires_at: null,
    privileged_mfa_verified_at: null,
    checked_at: new Date(now).toISOString(),
  });
}
