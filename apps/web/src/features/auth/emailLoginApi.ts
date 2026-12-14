import { postEmail } from './authHttp';
import { authIssue, AuthRequestError } from './authIssues';
import type { EmailCredentials, LoginResult } from './contracts';
import { readSession } from './mySession';
import { isLoginChallenge } from './parseAuthContext';

function readLogin(status: number, payload: unknown, code: unknown): LoginResult {
  if (status === 200) return { stage: 'AUTHENTICATED', identity: readSession(payload).identity };
  if (status === 202 && isLoginChallenge(payload)) {
    return { stage: 'LOGIN_CHALLENGE', challengeId: payload.challenge_id };
  }
  if (status === 401 && code === 'AUTH_INVALID') throw new AuthRequestError(authIssue('invalid_credentials'));
  if (status === 403 && code === 'FORBIDDEN') throw new AuthRequestError(authIssue('login_forbidden'));
  if (status === 422 && code === 'VALIDATION_ERROR') throw new AuthRequestError(authIssue('login_input_invalid'));
  throw new AuthRequestError(authIssue('login_unknown'));
}

export function sendEmailLogin(
  fetcher: typeof fetch, { email, password }: EmailCredentials, csrfToken: string, signal: AbortSignal,
) {
  return postEmail(fetcher, signal, {
    action: 'login', path: 'email/login', body: { email, password }, csrfToken,
  }, readLogin);
}
