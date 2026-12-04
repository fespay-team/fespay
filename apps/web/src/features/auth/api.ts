import type { AuthAdapter, AuthContext, AuthIssue, AuthIssueKind } from './contracts';

const issueText: Record<AuthIssueKind, [string, string]> = {
  network: ['通信できませんでした', '接続を確認して、もう一度お試しください。'],
  timeout: ['確認に時間がかかっています', '接続を確認して、もう一度お試しください。'],
  unauthorized: ['認証状態を確認できませんでした', 'ログインの有効期限が切れた可能性があります。認証状態を再確認してください。'],
  forbidden: ['認証情報を利用できません', 'アカウントの状態を確認してください。解決しない場合は運営へお問い合わせください。'],
  rate_limited: ['少し時間をおいてお試しください', '確認の回数が上限に達しました。待ち時間が終わると再確認できます。'],
  unavailable: ['ただいま確認できません', '時間をおいて、もう一度お試しください。'],
  invalid_response: ['認証状態を読み取れませんでした', '認証状態を再確認してください。解決しない場合は運営へお問い合わせください。'],
  challenge_expired: ['追加認証の有効期限が切れました', '認証状態を再確認して、ログインをやり直してください。'],
};

export function authIssue(kind: AuthIssueKind, retryAt?: number): AuthIssue {
  const [title, message] = issueText[kind];
  return { kind, title, message, ...(retryAt === undefined ? {} : { retryAt }) };
}

export class AuthRequestError extends Error {
  constructor(public readonly issue: AuthIssue) {
    super(issue.kind);
    this.name = 'AuthRequestError';
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const utc = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return false;
  const date = new Date(value);
  // Date.parse alone accepts impossible calendar dates by rolling into the next month.
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseAuthContext(value: unknown): AuthContext {
  const invalid = () => { throw new AuthRequestError(authIssue('invalid_response')); };
  if (!object(value)) return invalid();
  const allowed = ['csrf_token', 'expires_at', 'checked_at', 'authenticated', 'authentication_stage', 'login_challenge'];
  if (Object.keys(value).some(key => !allowed.includes(key))
    || typeof value.csrf_token !== 'string' || value.csrf_token.length < 1 || value.csrf_token.length > 1024
    || !utc(value.expires_at) || !utc(value.checked_at)
    || Date.parse(value.expires_at) <= Date.parse(value.checked_at)) return invalid();
  const stage = value.authentication_stage;
  if (stage !== 'ANONYMOUS' && stage !== 'LOGIN_CHALLENGE' && stage !== 'AUTHENTICATED') return invalid();
  if (value.authenticated !== (stage === 'AUTHENTICATED')) return invalid();
  if (stage === 'LOGIN_CHALLENGE') {
    const challenge = value.login_challenge;
    if (!object(challenge) || Object.keys(challenge).some(key => !['challenge_id', 'methods', 'expires_at'].includes(key))
      || typeof challenge.challenge_id !== 'string' || !uuid.test(challenge.challenge_id)
      || !utc(challenge.expires_at) || !Array.isArray(challenge.methods)
      || challenge.methods.length < 1 || challenge.methods.length > 2
      || new Set(challenge.methods).size !== challenge.methods.length
      || challenge.methods.some(method => method !== 'TOTP' && method !== 'RECOVERY_CODE')) return invalid();
  } else if ('login_challenge' in value) return invalid();
  return value as unknown as AuthContext;
}

/** Same-origin FesPay adapter only. Better Auth's internal handler is not exposed. */
export function createAuthAdapter(fetcher: typeof fetch = fetch): AuthAdapter {
  return {
    async getContext(signal) {
      const controller = new AbortController();
      let timedOut = false;
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) controller.abort();
      const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 10_000);
      try {
        const response = await fetcher('/v1/auth/context', {
          method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          headers: { Accept: 'application/json' }, signal: controller.signal,
        });
        if (response.status !== 200) {
          const kind = response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden'
            : response.status === 429 ? 'rate_limited' : 'unavailable';
          const retry = response.headers.get('Retry-After');
          const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : 30;
          throw new AuthRequestError(authIssue(kind, kind === 'rate_limited'
            ? Date.now() + Math.max(1, Number.isFinite(seconds) ? seconds : 30) * 1000 : undefined));
        }
        if (response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          throw new AuthRequestError(authIssue('invalid_response'));
        }
        let body: unknown;
        try { body = await response.json(); } catch { throw new AuthRequestError(authIssue('invalid_response')); }
        return parseAuthContext(body);
      } catch (error) {
        if (signal.aborted) throw error;
        if (timedOut) throw new AuthRequestError(authIssue('timeout'));
        if (error instanceof AuthRequestError) throw error;
        throw new AuthRequestError(authIssue('network'));
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
      }
    },
  };
}
