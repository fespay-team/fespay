import type { AuthAdapter } from '../contracts';
import type { MySession } from '../mySession';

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
