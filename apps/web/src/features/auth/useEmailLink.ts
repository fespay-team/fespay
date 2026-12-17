import { useEffect } from 'react';
import { authIssue } from './authIssues';
import type { AuthIssue, AuthState } from './contracts';
import type { VerificationLink } from './verificationLink';

type Purpose = 'verify' | 'reset';

const resetTitles = {
  link_invalid: 'この再設定リンクは無効です',
  link_expired: 'この再設定リンクの有効期限が切れました',
  link_used: 'この再設定リンクは使用済みです',
};

function terminalIssue(purpose: Purpose, issue?: AuthIssue) {
  if (!issue) return;
  if (issue.kind === 'link_invalid' || issue.kind === 'link_expired' || issue.kind === 'link_used') {
    if (purpose === 'verify') return issue;
    return {
      title: resetTitles[issue.kind],
      message: 'もう一度、再設定メールを申請してください。リンクは30分間有効で、1回だけ使えます。',
    };
  }
  if (issue.kind === (purpose === 'verify' ? 'verification_unknown' : 'reset_unknown')) return issue;
}

/** A malformed URL is known before the context read. A cleared link is different:
 * the user must reopen the original email after a change of session. */
export function useEmailLink(purpose: Purpose, link: VerificationLink, state: AuthState) {
  const done = state.status === 'email-complete' && state.action === purpose;
  const otherSession = state.status === 'session-loading'
    || (state.status === 'ready' && state.context.authentication_stage !== 'ANONYMOUS');
  const issue = state.status === 'error' ? state.issue : undefined;
  const problem = terminalIssue(purpose, link.hadToken ? issue : authIssue('link_invalid'));
  const failedRecheck = state.status === 'error' && state.hadActiveContext === true;
  const discard = done || otherSession || failedRecheck || Boolean(problem);

  useEffect(() => {
    if (discard) link.clear();
  }, [discard, link]);

  // A stale or pending check does not tell us whether resending is available.
  const pending = (state.status === 'loading' || state.status === 'stale') && !state.checkingAnonymous;
  return { done, otherSession, problem, showAccountLink: otherSession || pending || failedRecheck };
}
