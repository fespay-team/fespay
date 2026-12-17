import type { AuthAdapter } from './contracts';
import { readJsonResponse, requestAuth } from './authHttp';
import { authResponseIssue, AuthRequestError, type AuthRead } from './authIssues';
import { sendEmailLogin } from './emailLoginApi';
import { submitEmail } from './emailActions';
import { revokeCurrentSession } from './logoutApi';
import { parseMySession } from './mySession';
import { parseAuthContext } from './parseAuthContext';

export { AuthRequestError } from './authIssues';
export { parseAuthContext } from './parseAuthContext';

/** Same-origin FesPay adapter only. Better Auth's internal handler is not exposed. */
export function createAuthAdapter(fetcher: typeof fetch = fetch): Required<AuthAdapter> {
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
    logout: (csrfToken, signal) => revokeCurrentSession(fetcher, csrfToken, signal),
    submitEmail: (action, csrfToken, signal) => submitEmail(fetcher, action, csrfToken, signal),
  };
}
