import { authIssue, AuthRequestError, rateLimitIssue, unknownEmailOutcome } from './authIssues';
import type { EmailAction } from './contracts';
import { invalidResponse } from './responseChecks';

export const clientRevision = 1;

export async function readJsonResponse(response: Response): Promise<unknown> {
  const mediaType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') return invalidResponse();

  // Keep a broken connection distinct from a completed but malformed JSON body.
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return invalidResponse();
  }
}

interface AuthRequest {
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}

export async function requestAuth<T>(
  fetcher: typeof fetch, endpoint: string, signal: AbortSignal, request: AuthRequest,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 10_000);

  try {
    const response = await fetcher(`/v1/auth/${endpoint}`, {
      ...request, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { Accept: 'application/json', ...request.headers }, signal: controller.signal,
    });
    return await read(response);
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

interface EmailPost {
  path: string;
  body: object;
  csrfToken: string;
  action: EmailAction['kind'] | 'login';
}

/** A missing acknowledgement can follow a committed write. Never retry the POST automatically. */
export async function postEmail<T>(
  fetcher: typeof fetch, signal: AbortSignal, { path, body, csrfToken, action }: EmailPost,
  read: (status: number, payload: unknown, code: unknown) => T,
): Promise<T> {
  const invalidContext = action === 'login' ? 'login_context_invalid' : 'email_context_invalid';
  if (!csrfToken) throw new AuthRequestError(authIssue(invalidContext));
  try {
    return await requestAuth(fetcher, path, signal, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        'X-FesPay-Client-Revision': String(clientRevision),
      },
      body: JSON.stringify(body),
    }, async response => {
      const { status } = response;
      if (status === 429) throw new AuthRequestError(rateLimitIssue(response.headers.get('Retry-After')));
      const payload = await readJsonResponse(response);
      const code = payload && typeof payload === 'object' && 'code' in payload ? payload.code : undefined;
      if ((status === 403 && code === 'CSRF_INVALID') || (status === 401 && code === 'AUTH_REQUIRED')) {
        throw new AuthRequestError(authIssue(invalidContext));
      }
      if (status === 413 && code === 'PAYLOAD_TOO_LARGE') {
        throw new AuthRequestError(authIssue('email_too_large'));
      }
      if ((status === 400 && code === 'MALFORMED_REQUEST')
        || (status === 415 && code === 'UNSUPPORTED_MEDIA_TYPE')) {
        throw new AuthRequestError(authIssue('email_format_invalid'));
      }
      return read(status, payload, code);
    });
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof AuthRequestError && !['timeout', 'network', 'invalid_response'].includes(error.issue.kind)) {
      throw error;
    }
    throw new AuthRequestError(unknownEmailOutcome(action));
  }
}
