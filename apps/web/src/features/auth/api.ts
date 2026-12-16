import type { AuthAdapter, EmailLogin } from './contracts';
import { readJsonResponse, requestAuth } from './authHttp';
import { authResponseIssue, AuthRequestError, type AuthRead } from './authIssues';
import { sendEmailLogin } from './emailLoginApi';
import { parseMySession } from './mySession';
import { parseAuthContext } from './parseAuthContext';

export { authIssue, AuthRequestError } from './authIssues';
export { parseAuthContext } from './parseAuthContext';

/** Same-origin FesPay adapter only. Better Auth's internal handler is not exposed. */
export function createAuthAdapter(fetcher: typeof fetch = fetch): AuthAdapter & { loginEmail: EmailLogin } {
  function get<T>(read: AuthRead, signal: AbortSignal, parse: (value: unknown) => T): Promise<T> {
    return requestAuth(fetcher, read, signal, { method: 'GET' }, async response => {
      if (response.status !== 200) {
        throw new AuthRequestError(authResponseIssue(read, response.status, response.headers.get('Retry-After')));
      }
      return parse(await readJsonResponse(response));
    });
  }
  return {
    getContext: signal => get('context', signal, parseAuthContext),
    getMySession: (signal, expected) => get('session', signal, value => parseMySession(value, expected)),
    loginEmail: (credentials, csrfToken, signal) => sendEmailLogin(fetcher, credentials, csrfToken, signal),
  };
}
