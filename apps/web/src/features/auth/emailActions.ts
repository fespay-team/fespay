import { passwordError } from './formValidation';
import { postEmail } from './authHttp';
import { authIssue, AuthRequestError } from './authIssues';
import type { AuthIssueKind, EmailAction } from './contracts';
import { hasOnlyKeys, invalidResponse } from './responseChecks';
import { isUtc } from './utcTime';
import { isVerificationToken } from './verificationLink';
import { isTermsVersion } from './termsPath';

function requestFor(action: EmailAction) {
  switch (action.kind) {
    case 'register':
      if (!action.accepted || !isTermsVersion(action.termsVersion)) throw new AuthRequestError(authIssue('email_input_invalid'));
      return {
        path: 'email/register', status: 202,
        body: {
          email: action.email, password: action.password, display_name: action.displayName,
          terms_version: action.termsVersion, accepted: true,
        },
      };
    case 'request-reset':
      return { path: 'email/password-reset-requests', status: 202, body: { email: action.email } };
    case 'reset':
      if (!isVerificationToken(action.token)) throw new AuthRequestError(authIssue('link_invalid'));
      if (passwordError(action.newPassword, 'register')) throw new AuthRequestError(authIssue('reset_input_invalid'));
      return {
        path: 'email/password-reset', status: 200,
        body: { token: action.token, new_password: action.newPassword },
      };
    case 'resend':
      return { path: 'email/verification-requests', status: 202, body: { email: action.email } };
    case 'verify':
      if (!isVerificationToken(action.token)) throw new AuthRequestError(authIssue('link_invalid'));
      return { path: 'email/verify', status: 200, body: { token: action.token } };
  }
}

function rejection(action: EmailAction, status: number, code: unknown): AuthIssueKind | undefined {
  if (status === 403 && code === 'FORBIDDEN') return 'forbidden';
  if (action.kind === 'verify' || action.kind === 'reset') {
    if (status === 409 && code === 'TOKEN_EXPIRED') return 'link_expired';
    if (status === 409 && code === 'TOKEN_CONSUMED') return 'link_used';
    if (status === 401 && code === 'AUTH_INVALID') return 'link_invalid';
  } else if (action.kind === 'register' && status === 409) {
    if (code === 'CLIENT_UPDATE_REQUIRED') return 'update_required';
    if (code === 'TERMS_VERSION_MISMATCH') return 'terms_changed';
  }
  if (status === 422 && code === 'VALIDATION_ERROR') {
    if (action.kind === 'register') return 'registration_input_invalid';
    if (action.kind === 'reset') return 'reset_input_invalid';
    return action.kind === 'verify' ? 'link_invalid' : 'email_input_invalid';
  }
}

export async function submitEmail(
  fetcher: typeof fetch, action: EmailAction, csrfToken: string, signal: AbortSignal,
) {
  const { path, body, status: expected } = requestFor(action);
  await postEmail(fetcher, signal, { action: action.kind, path, body, csrfToken }, (status, payload, code) => {
    if (status !== expected) {
      const issue = rejection(action, status, code);
      if (!issue) return invalidResponse();
      throw new AuthRequestError(authIssue(issue));
    }
    if (!hasOnlyKeys(payload, ['accepted', 'checked_at']) || payload.accepted !== true || !isUtc(payload.checked_at)) {
      return invalidResponse();
    }
  });
}
