import { authIssue, AuthRequestError, parseAuthContext } from './api';
import type { AuthAdapter, AuthIssue, AuthState } from './contracts';

/** Memory-only state. Request generations also guard adapters that ignore abort. */
export function createAuthController(adapter: AuthAdapter, now: () => number = Date.now) {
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
      publish({ status: 'loading' });
      try {
        const context = parseAuthContext(await adapter.getContext(controller.signal));
        if (request !== generation || controller.signal.aborted) return;
        // Server durations avoid local clock skew; request start is conservative about network latency.
        const checkedAt = Date.parse(context.checked_at);
        const refreshAt = startedAt + Date.parse(context.expires_at) - checkedAt;
        const challengeExpiresAt = context.authentication_stage === 'LOGIN_CHALLENGE'
          ? startedAt + Date.parse(context.login_challenge.expires_at) - checkedAt : undefined;
        if (challengeExpiresAt !== undefined && challengeExpiresAt <= now()) {
          publish({ status: 'error', issue: authIssue('challenge_expired') });
        } else if (refreshAt <= now()) {
          publish({ status: 'error', issue: authIssue('invalid_response') });
        } else {
          publish({ status: 'ready', context, refreshAt, challengeExpiresAt });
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
    expireChallenge() {
      ++generation;
      pending?.abort();
      pending = undefined;
      publish({ status: 'error', issue: authIssue('challenge_expired') });
    },
    clear() {
      ++generation;
      pending?.abort();
      pending = undefined;
      publish({ status: 'loading' });
    },
  };
}
