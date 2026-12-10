import { authIssue, AuthRequestError, needsLoginAction } from './authIssues';
import type { AuthAdapter, AuthIssue, AuthState } from './contracts';
import { readAuthState } from './readAuthState';

/** Keep the anonymous form mounted, but never carry forward credentials. */
function unverified(status: 'loading' | 'stale', previous: AuthState): AuthState {
  const wasAnonymous = previous.status === 'ready'
    ? previous.context.authentication_stage === 'ANONYMOUS'
    : 'checkingAnonymous' in previous && previous.checkingAnonymous;
  return wasAnonymous ? { status, checkingAnonymous: true } : { status };
}

/** Request generations also guard adapters that ignore abort. */
export function createAuthController(adapter: AuthAdapter, now = () => performance.now()) {
  let state: AuthState = { status: 'loading' };
  let generation = 0;
  let pending: AbortController | undefined;
  let rateLimit: AuthIssue | undefined;
  // Remember only that sign-in may be needed, never the previous account or its dates.
  let promptOnNextAnonymous = false;
  const listeners = new Set<() => void>();
  const publish = (next: AuthState) => { state = next; listeners.forEach(listener => listener()); };
  function publishIssue(issue: AuthIssue) {
    if (issue.kind === 'rate_limited') rateLimit = issue;
    if (needsLoginAction(issue.kind)) promptOnNextAnonymous = true;
    publish({ status: 'error', issue });
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async refresh() {
      if (rateLimit?.retryAt !== undefined && now() < rateLimit.retryAt) {
        publish({ status: 'error', issue: rateLimit });
        return;
      }
      rateLimit = undefined;
      const request = ++generation;
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      publish(unverified('loading', state));
      try {
        const next = await readAuthState(adapter, controller.signal, now, expiresAt => {
          promptOnNextAnonymous = true;
          publish({ status: 'session-loading', expiresAt });
        });
        if (request !== generation || controller.signal.aborted) return;
        if (next.status === 'ready' && !next.session) {
          const awaitingChallenge = next.context.authentication_stage === 'LOGIN_CHALLENGE';
          const showLoginPrompt = !awaitingChallenge && promptOnNextAnonymous;
          promptOnNextAnonymous = awaitingChallenge;
          publish(showLoginPrompt ? { ...next, loginRequired: true } : next);
        } else {
          publish(next);
        }
      } catch (error) {
        if (request !== generation || controller.signal.aborted) return;
        publishIssue(error instanceof AuthRequestError ? error.issue : authIssue('network'));
      } finally {
        if (request === generation) pending = undefined;
      }
    },
    invalidate(expected = state) {
      if (expected !== state || state.status === 'error' || state.status === 'stale') return;
      ++generation;
      pending?.abort();
      pending = undefined;
      if (state.status === 'ready' && state.challengeExpiresAt !== undefined && state.challengeExpiresAt <= now()) {
        publishIssue(authIssue('challenge_expired'));
      } else {
        publish(unverified('stale', state));
      }
    },
  };
}
