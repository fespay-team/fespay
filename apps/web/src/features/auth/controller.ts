import { authIssue, AuthRequestError, needsLoginAction } from './authIssues';
import type { AuthAdapter, AuthIssue, AuthState, EmailCredentials, LoginResult } from './contracts';
import { readAuthState } from './readAuthState';

/** Keep the anonymous form mounted, but never carry forward credentials. */
function unverified(status: 'loading' | 'stale', previous: AuthState): AuthState {
  const wasAnonymous = previous.status === 'ready'
    ? previous.context.authentication_stage === 'ANONYMOUS'
    : 'checkingAnonymous' in previous && previous.checkingAnonymous;
  return wasAnonymous ? { status, checkingAnonymous: true } : { status };
}

export function createAuthController(adapter: AuthAdapter, now = () => performance.now()) {
  let state: AuthState = { status: 'loading' };
  let pendingRead: AbortController | undefined;
  let loginInvalidated = false;
  // Keep only the login IDs across retries. Never expose them in the UI snapshot.
  let expectedLogin: LoginResult | undefined;
  let rateLimit: AuthIssue | undefined;
  let promptOnNextAnonymous = false;
  const listeners = new Set<() => void>();
  const publish = (next: AuthState) => { state = next; listeners.forEach(listener => listener()); };
  function publishIssue(issue: AuthIssue) {
    if (issue.kind === 'rate_limited') rateLimit = issue;
    if (needsLoginAction(issue.kind)) promptOnNextAnonymous = true;
    publish({ status: 'error', issue });
  }
  async function read() {
    if (rateLimit?.retryAt !== undefined && now() < rateLimit.retryAt) {
      publish({ status: 'error', issue: rateLimit });
      return;
    }
    rateLimit = undefined;
    pendingRead?.abort();
    const request = new AbortController();
    pendingRead = request;
    publish(unverified('loading', state));
    try {
      const next = await readAuthState(adapter, request.signal, now, expiresAt => {
        promptOnNextAnonymous = true;
        publish({ status: 'session-loading', expiresAt });
      }, expectedLogin);
      if (request.signal.aborted) return;
      if (next.status === 'ready') expectedLogin = undefined;
      if (next.status === 'ready' && !next.session) {
        const awaitingChallenge = next.context.authentication_stage === 'LOGIN_CHALLENGE';
        const showLoginPrompt = !awaitingChallenge && promptOnNextAnonymous;
        promptOnNextAnonymous = awaitingChallenge;
        publish(showLoginPrompt ? { ...next, loginRequired: true } : next);
      } else {
        publish(next);
      }
    } catch (error) {
      if (!request.signal.aborted) publishIssue(error instanceof AuthRequestError ? error.issue : authIssue('network'));
    } finally {
      if (pendingRead === request) pendingRead = undefined;
    }
  }

  async function login(credentials: EmailCredentials) {
    if (!adapter.loginEmail || state.status !== 'ready' || state.context.authentication_stage !== 'ANONYMOUS') return;
    if (state.expiresAt <= now()) {
      publish({ status: 'stale' });
      return;
    }
    const token = state.context.csrf_token;
    loginInvalidated = false;
    publish({ status: 'signing-in' });
    if (loginInvalidated) {
      publish({ status: 'stale' });
      return;
    }
    try {
      expectedLogin = await adapter.loginEmail(credentials, token, new AbortController().signal);
      promptOnNextAnonymous = true;
      if (loginInvalidated) {
        publishIssue(authIssue('login_unknown'));
        return;
      }
      await read();
    } catch (error) {
      publishIssue(error instanceof AuthRequestError ? error.issue : authIssue('login_unknown'));
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async refresh() {
      if (state.status !== 'signing-in') await read();
    },
    login,
    invalidate(expected = state) {
      if (expected !== state || state.status === 'error' || state.status === 'stale') return;
      if (state.status === 'signing-in') {
        // Aborting a sent POST cannot undo its cookies. Wait before allowing another context read.
        loginInvalidated = true;
        return;
      }
      pendingRead?.abort();
      pendingRead = undefined;
      if (state.status === 'ready' && state.challengeExpiresAt !== undefined && state.challengeExpiresAt <= now()) {
        publishIssue(authIssue('challenge_expired'));
      } else {
        publish(unverified('stale', state));
      }
    },
  };
}
