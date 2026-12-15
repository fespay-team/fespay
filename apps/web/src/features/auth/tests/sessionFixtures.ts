import type { AuthAdapter } from '../contracts';
import type { MySession } from '../mySession';

export const wireSession = {
  session_id: '11111111-1111-4111-8111-111111111111',
  account: {
    account_id: '22222222-2222-4222-8222-222222222222', display_name: '来場者🎆',
    email: 'guest+test@example.test', email_verified: true, status: 'ACTIVE', version: '9007199254740993',
  },
  checked_at: '2026-12-08T03:10:20.123456Z', idle_expires_at: '2026-12-15T03:10:20.123456Z',
  absolute_expires_at: '2027-01-06T08:00:00Z', business_mfa_expires_at: null,
  privileged_mfa_verified_at: '2026-12-07T03:10:20Z',
};

export function contextOnly(getContext: AuthAdapter['getContext']): AuthAdapter {
  return { getContext, getMySession() { throw new Error('Unexpected session request'); } };
}

export function testSession(checked: number, values: Partial<MySession> = {}): MySession {
  return {
    displayName: 'テスト参加者', email: 'person@example.test', emailVerified: true,
    accountStatus: 'ACTIVE', checkedAt: new Date(checked).toISOString(),
    idleExpiresAt: new Date(checked + 7 * 86_400_000).toISOString(),
    absoluteExpiresAt: new Date(checked + 30 * 86_400_000).toISOString(),
    ...values,
  };
}
