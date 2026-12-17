import { authIssue, AuthRequestError } from './authIssues';
import type { AuthAdapter, AuthState, ExpectedAuth } from './contracts';
import { invalidResponse } from './responseChecks';
import { wholeMillisecondsBetween } from './utcTime';

/** A server lifetime measured from request start, independent of the device's wall clock. */
function deadline(start: number, checked: string, expires: string) {
  return start + wholeMillisecondsBetween(checked, expires);
}

export async function readAuthState(
  adapter: AuthAdapter,
  signal: AbortSignal,
  now: () => number,
  onSessionStart: (contextDeadline: number) => void,
  expectedLogin?: ExpectedAuth,
): Promise<AuthState> {
  const start = now();
  signal.throwIfAborted();
  const context = await adapter.getContext(signal);
  signal.throwIfAborted();
  const expiresAt = deadline(start, context.checked_at, context.expires_at);
  if (!Number.isFinite(expiresAt)) return invalidResponse();
  if (expiresAt <= now()) return { status: 'stale' };
  // An anonymous context ends the pending login and allows a new sign-in.
  if (expectedLogin && context.authentication_stage !== 'ANONYMOUS' && context.authentication_stage !== expectedLogin.stage) {
    if (expectedLogin.stage === 'ANONYMOUS') {
      throw new AuthRequestError(authIssue(expectedLogin.logoutConfirmed ? 'logout_changed' : 'logout_unconfirmed'));
    }
    throw new AuthRequestError(authIssue('login_changed'));
  }

  if (!context.authenticated) {
    switch (context.authentication_stage) {
      case 'ANONYMOUS':
        return { status: 'ready', context, expiresAt };
      case 'LOGIN_CHALLENGE': {
        if (expectedLogin?.stage === 'LOGIN_CHALLENGE' && context.login_challenge.challenge_id !== expectedLogin.challengeId) {
          throw new AuthRequestError(authIssue('login_changed'));
        }
        const challengeExpiresAt = deadline(start, context.checked_at, context.login_challenge.expires_at);
        if (challengeExpiresAt <= now()) throw new AuthRequestError(authIssue('challenge_expired'));
        return { status: 'ready', context, expiresAt, challengeExpiresAt };
      }
      default:
        return invalidResponse();
    }
  }

  if (context.authentication_stage !== 'AUTHENTICATED') return invalidResponse();
  // Arm the context deadline before reading private data; don't publish the account yet.
  onSessionStart(expiresAt);
  signal.throwIfAborted();
  const sessionStart = now();
  if (expiresAt <= sessionStart) return { status: 'stale' };
  // Another tab can replace the cookie between a successful login and this read.
  const expected = expectedLogin?.stage === 'AUTHENTICATED' ? expectedLogin.identity : undefined;
  const session = await adapter.getMySession(signal, expected);
  signal.throwIfAborted();
  const usableUntil = Math.min(
    expiresAt,
    deadline(sessionStart, session.checkedAt, session.idleExpiresAt),
    deadline(sessionStart, session.checkedAt, session.absoluteExpiresAt),
  );
  if (!Number.isFinite(usableUntil)) return invalidResponse();
  if (usableUntil <= now()) return { status: 'stale' };
  return { status: 'ready', context, session, expiresAt: usableUntil };
}
