import { authIssue, AuthRequestError } from './authIssues';
import type { AuthAdapter, AuthState } from './contracts';
import { parseAuthContext } from './parseAuthContext';

/** A server lifetime measured from request start, independent of the device's wall clock. */
function deadline(start: number, checked: string, expires: string) {
  return start + (Date.parse(expires) - Date.parse(checked));
}

export async function readAuthState(
  adapter: AuthAdapter,
  signal: AbortSignal,
  now: () => number,
  onSessionStart: (contextDeadline: number) => void,
): Promise<AuthState> {
  const start = now();
  const context = parseAuthContext(await adapter.getContext(signal));
  signal.throwIfAborted();
  const expiresAt = deadline(start, context.checked_at, context.expires_at);
  if (expiresAt <= now()) throw new AuthRequestError(authIssue('invalid_response'));

  if (context.authentication_stage === 'ANONYMOUS') {
    return { status: 'ready', context, expiresAt };
  }
  if (context.authentication_stage === 'LOGIN_CHALLENGE') {
    const challengeExpiresAt = deadline(start, context.checked_at, context.login_challenge.expires_at);
    if (challengeExpiresAt <= now()) throw new AuthRequestError(authIssue('challenge_expired'));
    return { status: 'ready', context, expiresAt, challengeExpiresAt };
  }

  // Arm the context deadline before reading private data; don't publish the account yet.
  onSessionStart(expiresAt);
  signal.throwIfAborted();
  const sessionStart = now();
  if (expiresAt <= sessionStart) return { status: 'stale' };
  const session = await adapter.getMySession(signal);
  signal.throwIfAborted();
  const usableUntil = Math.min(
    expiresAt,
    deadline(sessionStart, session.checkedAt, session.idleExpiresAt),
    deadline(sessionStart, session.checkedAt, session.absoluteExpiresAt),
  );
  if (!Number.isFinite(usableUntil)) throw new AuthRequestError(authIssue('invalid_response'));
  if (usableUntil <= now()) return { status: 'stale' };
  return { status: 'ready', context, session, expiresAt: usableUntil };
}
