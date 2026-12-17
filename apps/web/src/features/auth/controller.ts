import { authIssue, AuthRequestError, needsLoginAction, unknownEmailOutcome } from './authIssues';
import type { AuthAdapter, AuthIssue, AuthState, EmailAction, EmailCredentials, ExpectedAuth } from './contracts';
import { readAuthState } from './readAuthState';
import { isTermsVersion } from './termsPath';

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
  let writeInvalidated = false;
  let rejectedTermsVersion: string | undefined;
  // Keep the expected stage or login IDs across retries, outside the UI snapshot.
  let expectedLogin: ExpectedAuth | undefined;
  let rateLimit: AuthIssue | undefined;
  let promptOnNextAnonymous = false;
  // A failed profile read or retry does not establish anonymity. Retain no session data.
  let hadActiveContext = false;
  const listeners = new Set<() => void>();
  const publish = (next: AuthState) => { state = next; listeners.forEach(listener => listener()); };
  function publishIssue(issue: AuthIssue) {
    if (issue.kind === 'rate_limited') rateLimit = issue;
    if (needsLoginAction(issue.kind)) promptOnNextAnonymous = true;
    publish(hadActiveContext ? { status: 'error', issue, hadActiveContext: true } : { status: 'error', issue });
  }
  function needsFormRecheck() {
    return state.status === 'stale' && state.checkingAnonymous;
  }

  async function read(reason: 'refresh' | 'submit' = 'refresh') {
    if (rateLimit?.retryAt !== undefined && now() < rateLimit.retryAt) {
      publishIssue(rateLimit);
      return;
    }
    rateLimit = undefined;
    pendingRead?.abort();
    const request = new AbortController();
    pendingRead = request;
    // An explicit submit owns the input until this check finishes. Do not allow further edits.
    publish(reason === 'submit' ? { status: 'loading' } : unverified('loading', state));
    try {
      const next = await readAuthState(adapter, request.signal, now, expiresAt => {
        promptOnNextAnonymous = true;
        hadActiveContext = true;
        publish({ status: 'session-loading', expiresAt });
      }, expectedLogin);
      if (request.signal.aborted) return;
      if (next.status === 'ready') expectedLogin = undefined;
      if (next.status === 'ready' && !next.session) {
        const awaitingChallenge = next.context.authentication_stage === 'LOGIN_CHALLENGE';
        hadActiveContext = awaitingChallenge;
        const showLoginPrompt = !awaitingChallenge && promptOnNextAnonymous;
        promptOnNextAnonymous = awaitingChallenge;
        publish(showLoginPrompt ? { ...next, loginRequired: true } : next);
      } else {
        publish(next);
      }
      return next.status === 'ready' && next.context.authentication_stage === 'ANONYMOUS';
    } catch (error) {
      if (!request.signal.aborted) publishIssue(error instanceof AuthRequestError ? error.issue : authIssue('network'));
    } finally {
      if (pendingRead === request) pendingRead = undefined;
    }
  }

  function isWriting() {
    return state.status === 'signing-in' || state.status === 'signing-out' || state.status === 'submitting-email';
  }

  function beginWrite(pending: Extract<AuthState, { status: 'signing-in' | 'signing-out' | 'submitting-email' }>) {
    const stage = pending.status === 'signing-out' ? 'AUTHENTICATED' : 'ANONYMOUS';
    if (state.status !== 'ready' || state.context.authentication_stage !== stage) return;
    if (state.expiresAt <= now()) {
      publish({ status: 'stale' });
      return;
    }
    const token = state.context.csrf_token;
    writeInvalidated = false;
    // Block other writes before dispatch. A subscriber may invalidate the form synchronously.
    publish(pending);
    if (writeInvalidated) {
      publish({ status: 'stale' });
      return;
    }
    return token;
  }

  async function submitEmail(action: EmailAction) {
    if (!adapter.submitEmail) return;
    if (action.kind === 'register' && rejectedTermsVersion
      && (!isTermsVersion(action.termsVersion) || BigInt(action.termsVersion) <= BigInt(rejectedTermsVersion))) return;
    const consumesLink = action.kind === 'verify' || action.kind === 'reset';
    if (!consumesLink && needsFormRecheck() && !(await read('submit'))) return;
    const token = beginWrite({ status: 'submitting-email', action: action.kind });
    if (!token) return;
    try {
      await adapter.submitEmail(action, token, new AbortController().signal);
      publish({ status: 'email-complete', action: action.kind, completedAt: now() });
    } catch (error) {
      if (action.kind === 'register' && error instanceof AuthRequestError && error.issue.kind === 'terms_changed') {
        // Discard the submitted fields. A new attempt must check anonymous state again.
        rejectedTermsVersion = action.termsVersion;
        publish(writeInvalidated ? { status: 'stale' } : { status: 'stale', checkingAnonymous: true });
        return;
      }
      publishIssue(error instanceof AuthRequestError ? error.issue : unknownEmailOutcome(action.kind));
    }
  }

  async function login(credentials: EmailCredentials) {
    if (!adapter.loginEmail) return;
    if (needsFormRecheck() && !(await read('submit'))) return;
    const token = beginWrite({ status: 'signing-in' });
    if (!token) return;
    try {
      expectedLogin = await adapter.loginEmail(credentials, token, new AbortController().signal);
      promptOnNextAnonymous = true;
      if (writeInvalidated) {
        publishIssue(authIssue('login_unknown'));
        return;
      }
      await read();
    } catch (error) {
      publishIssue(error instanceof AuthRequestError ? error.issue : authIssue('login_unknown'));
    }
  }

  async function logout() {
    if (!adapter.logout) return;
    const token = beginWrite({ status: 'signing-out' });
    if (!token) return;
    promptOnNextAnonymous = false;
    // A failed response cannot prove which session the browser will hold on retry.
    expectedLogin = { stage: 'ANONYMOUS', logoutConfirmed: false };
    try {
      await adapter.logout(token, new AbortController().signal);
      expectedLogin = { stage: 'ANONYMOUS', logoutConfirmed: true };
      if (writeInvalidated) {
        publish({ status: 'stale' });
        return;
      }
      await read();
    } catch (error) {
      publishIssue(error instanceof AuthRequestError ? error.issue : authIssue('logout_unknown'));
    }
  }

  return {
    getSnapshot: () => state,
    get rejectedTermsVersion() { return rejectedTermsVersion; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async refresh() {
      if (!isWriting()) await read();
    },
    login,
    logout,
    submitEmail,
    invalidate(expected = state, mode: 'preserve-form' | 'discard-form' = 'preserve-form') {
      if (expected !== state || state.status === 'error') return;
      // A page or session change can follow a visibility event that kept the form mounted.
      const discard = mode === 'discard-form';
      if (state.status === 'stale' && !(discard && state.checkingAnonymous)) return;
      // Keep email receipts. A session change during a write requires a fresh, manual read.
      if (state.status === 'email-complete') return;
      if (isWriting()) {
        writeInvalidated = true;
        return;
      }
      pendingRead?.abort();
      pendingRead = undefined;
      if (state.status === 'ready' && state.challengeExpiresAt !== undefined && state.challengeExpiresAt <= now()) {
        publishIssue(authIssue('challenge_expired'));
      } else {
        publish(discard ? { status: 'stale' } : unverified('stale', state));
      }
    },
  };
}
