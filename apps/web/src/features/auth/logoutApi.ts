import { clientRevision, readJsonResponse, requestAuth } from './authHttp';
import { authIssue, AuthRequestError, rateLimitIssue } from './authIssues';
import { hasOnlyKeys } from './responseChecks';
import { isUtc } from './utcTime';

/** This control can revoke only the session associated with the current cookie. */
export async function revokeCurrentSession(fetcher: typeof fetch, csrfToken: string, signal: AbortSignal) {
  if (!csrfToken) throw new AuthRequestError(authIssue('login_changed'));
  try {
    await requestAuth(fetcher, 'sessions/revoke', signal, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        'X-FesPay-Client-Revision': String(clientRevision),
      },
      body: JSON.stringify({ scope: 'CURRENT' }),
    }, async response => {
      const { status } = response;
      if (status === 429) throw new AuthRequestError(rateLimitIssue(response.headers.get('Retry-After')));
      const payload = await readJsonResponse(response);
      const code = payload && typeof payload === 'object' && 'code' in payload ? payload.code : undefined;
      if (status === 401 && code === 'AUTH_REQUIRED') throw new AuthRequestError(authIssue('unauthorized'));
      if (status === 403 && code === 'CSRF_INVALID') throw new AuthRequestError(authIssue('login_changed'));
      if (status === 403 && code === 'FORBIDDEN') throw new AuthRequestError(authIssue('forbidden'));
      if (status !== 200 || !hasOnlyKeys(payload, ['revoked_count', 'current_session_revoked', 'checked_at'])
        || payload.revoked_count !== 1 || payload.current_session_revoked !== true || !isUtc(payload.checked_at)) {
        throw new AuthRequestError(authIssue('logout_unknown'));
      }
    });
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof AuthRequestError && !['timeout', 'network', 'invalid_response'].includes(error.issue.kind)) {
      throw error;
    }
    // The server may have committed the revocation before the response was lost.
    throw new AuthRequestError(authIssue('logout_unknown'));
  }
}
