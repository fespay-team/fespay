import { authIssue, authResponseIssue, AuthRequestError } from '../authIssues';
import type { AuthAdapter, AuthContext } from '../contracts';
import { createFixtureSession } from './sessionFixture';

export const scenarios = {
  anonymous: '未ログイン',
  authenticated: 'ログイン済み',
  session_revoked: '本人情報の取得前にセッション失効（401）',
  challenge: '追加認証待ち',
  expired: '追加認証の期限切れ',
  network: '通信失敗',
  unauthorized: '認証切れ（401）',
  forbidden: '利用不可（403）',
  unavailable: 'サービス停止（503）',
  rate_limited: '回数制限（429）',
} as const;
export type Scenario = keyof typeof scenarios;

function fixtureContext(scenario: Scenario): AuthContext {
  const now = Date.now();
  const base = {
    csrf_token: 'demo-only-no-session',
    checked_at: new Date(now).toISOString(),
    expires_at: new Date(now + 60_000).toISOString(),
  };
  switch (scenario) {
    case 'anonymous':
      return { ...base, authentication_stage: 'ANONYMOUS', authenticated: false };
    case 'authenticated':
    case 'session_revoked':
      return { ...base, authentication_stage: 'AUTHENTICATED', authenticated: true };
    case 'challenge':
    case 'expired':
      return {
        ...base, authentication_stage: 'LOGIN_CHALLENGE', authenticated: false,
        login_challenge: {
          challenge_id: '12345678-1234-4234-8234-123456789abc',
          methods: ['TOTP', 'RECOVERY_CODE'],
          expires_at: new Date(now + (scenario === 'expired' ? -1000 : 30_000)).toISOString(),
        },
      };
    case 'rate_limited':
      throw new AuthRequestError(authResponseIssue(429, '5'));
    default:
      throw new AuthRequestError(authIssue(scenario));
  }
}

function waitForFixture(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 350);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** Development entry only. Does not create a session or persist credentials. */
export function createFixtureAdapter(scenario: Scenario): AuthAdapter {
  const readSession = createFixtureSession();
  let currentScenario = scenario;
  return {
    async getContext(signal) {
      await waitForFixture(signal);
      if ((currentScenario === 'authenticated' || currentScenario === 'session_revoked') && !readSession()) {
        currentScenario = 'anonymous';
      }
      return fixtureContext(currentScenario);
    },
    async getMySession(signal) {
      await waitForFixture(signal);
      if (currentScenario === 'authenticated') {
        const session = readSession();
        if (session) return session;
        currentScenario = 'anonymous';
      } else if (currentScenario === 'session_revoked') {
        currentScenario = 'anonymous';
      }
      throw new AuthRequestError(authIssue('unauthorized'));
    },
  };
}
