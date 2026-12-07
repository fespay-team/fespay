import { authIssue, AuthRequestError } from '../api';
import type { AuthAdapter, AuthContext } from '../contracts';

export const scenarios = {
  anonymous: '未ログイン', authenticated: 'ログイン済み', challenge: '追加認証待ち',
  expired: '追加認証の期限切れ', network: '通信失敗', unauthorized: '認証切れ（401）',
  forbidden: '利用不可（403）', unavailable: 'サービス停止（503）', rate_limited: '回数制限（429）',
} as const;
export type Scenario = keyof typeof scenarios;

/** Development entry only. Does not create a session or persist credentials. */
export function createFixtureAdapter(scenario: Scenario): AuthAdapter {
  return { async getContext(signal) {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
      const abort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 350);
      signal.addEventListener('abort', abort, { once: true });
    });
    if (['network', 'unauthorized', 'forbidden', 'unavailable', 'rate_limited'].includes(scenario)) {
      const kind = scenario as 'network' | 'unauthorized' | 'forbidden' | 'unavailable' | 'rate_limited';
      throw new AuthRequestError(authIssue(kind, kind === 'rate_limited' ? performance.now() + 5000 : undefined));
    }
    const now = Date.now();
    const base = { csrf_token: 'demo-only-no-session', checked_at: new Date(now).toISOString(), expires_at: new Date(now + 60_000).toISOString() };
    const context: AuthContext = scenario === 'challenge' || scenario === 'expired'
      ? { ...base, authentication_stage: 'LOGIN_CHALLENGE', authenticated: false,
        login_challenge: { challenge_id: '12345678-1234-4234-8234-123456789abc', methods: ['TOTP', 'RECOVERY_CODE'], expires_at: new Date(now + (scenario === 'expired' ? -1000 : 30_000)).toISOString() } }
      : scenario === 'authenticated'
        ? { ...base, authentication_stage: 'AUTHENTICATED', authenticated: true }
        : { ...base, authentication_stage: 'ANONYMOUS', authenticated: false };
    return context;
  } };
}
