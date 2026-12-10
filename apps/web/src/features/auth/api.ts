import type { AuthAdapter } from './contracts';
import { authIssue, authResponseIssue, AuthRequestError, type AuthRead } from './authIssues';
import { parseMySession } from './mySession';
import { parseAuthContext } from './parseAuthContext';
import { invalidResponse } from './responseChecks';

export { authIssue, AuthRequestError } from './authIssues';
export { parseAuthContext } from './parseAuthContext';

async function readPayload(read: AuthRead, response: Response): Promise<unknown> {
  if (response.status !== 200) {
    const issue = authResponseIssue(read, response.status, response.headers.get('Retry-After'));
    throw new AuthRequestError(issue);
  }
  const mediaType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') return invalidResponse();

  // A failed download is retryable. Only a completed, malformed body is invalid.
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return invalidResponse();
  }
}

/** Same-origin FesPay adapter only. Better Auth's internal handler is not exposed. */
export function createAuthAdapter(fetcher: typeof fetch = fetch): AuthAdapter {
  async function get<T>(read: AuthRead, signal: AbortSignal, parse: (value: unknown) => T): Promise<T> {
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
      const response = await fetcher(`/v1/auth/${read}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      return parse(await readPayload(read, response));
    } catch (error) {
      if (signal.aborted) throw error;
      if (timedOut) throw new AuthRequestError(authIssue('timeout'));
      if (error instanceof AuthRequestError) throw error;
      throw new AuthRequestError(authIssue('network'));
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
    }
  }
  return {
    getContext: signal => get('context', signal, parseAuthContext),
    getMySession: signal => get('session', signal, parseMySession),
  };
}
