import type { AuthAdapter } from './contracts';
import { authIssue, authResponseIssue, AuthRequestError } from './authIssues';
import { parseAuthContext } from './parseAuthContext';

export { authIssue, AuthRequestError } from './authIssues';
export { parseAuthContext } from './parseAuthContext';

/** Same-origin FesPay adapter only. Better Auth's internal handler is not exposed. */
export function createAuthAdapter(fetcher: typeof fetch = fetch): AuthAdapter {
  return {
    async getContext(signal) {
      const controller = new AbortController();
      let timedOut = false;
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) controller.abort();

      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 10_000);

      try {
        const response = await fetcher('/v1/auth/context', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (response.status !== 200) {
          throw new AuthRequestError(authResponseIssue(
            response.status,
            response.headers.get('Retry-After'),
          ));
        }
        const contentType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          throw new AuthRequestError(authIssue('invalid_response'));
        }

        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new AuthRequestError(authIssue('invalid_response'));
        }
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
