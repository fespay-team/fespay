import { authIssue, AuthRequestError, parseAuthContext } from './api';
import type { AuthAdapter, AuthIssue, AuthState } from './contracts';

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
  const listeners = new Set<() => void>();
  const publish = (next: AuthState) => { state = next; listeners.forEach(listener => listener()); };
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
      const startedAt = now();
      publish(unverified('loading', state));
      try {
        const context = parseAuthContext(await adapter.getContext(controller.signal));
        if (request !== generation || controller.signal.aborted) return;
        // Server durations avoid local clock skew; request start is conservative about network latency.
        const checkedAt = Date.parse(context.checked_at);
        const expiresAt = startedAt + (Date.parse(context.expires_at) - checkedAt);
        const challengeExpiresAt = context.authentication_stage === 'LOGIN_CHALLENGE'
          ? startedAt + (Date.parse(context.login_challenge.expires_at) - checkedAt) : undefined;
        if (challengeExpiresAt !== undefined && challengeExpiresAt <= now()) {
          publish({ status: 'error', issue: authIssue('challenge_expired') });
        } else if (expiresAt <= now()) {
          publish({ status: 'error', issue: authIssue('invalid_response') });
        } else {
          publish({ status: 'ready', context, expiresAt, challengeExpiresAt });
        }
      } catch (error) {
        if (request !== generation || controller.signal.aborted) return;
        const issue = error instanceof AuthRequestError ? error.issue : authIssue('network');
        if (issue.kind === 'rate_limited') rateLimit = issue;
        publish({ status: 'error', issue });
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
        publish({ status: 'error', issue: authIssue('challenge_expired') });
      } else {
        publish(unverified('stale', state));
      }
    },
  };
}
