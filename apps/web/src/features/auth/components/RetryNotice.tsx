import { useRetrySeconds } from '../useRetrySeconds';
import type { AuthIssue } from '../contracts';
import { needsLoginAction } from '../authIssues';
import { AuthNotice } from './AuthNotice';

function retryLabel(seconds: number, kind: AuthIssue['kind'], label = '認証状態を再確認') {
  if (!Number.isFinite(seconds)) return '再確認は待機中です';
  if (seconds > 0) return `${seconds}秒後に再確認できます`;
  if (needsLoginAction(kind)) return 'ログインし直す';
  if (['invalid_credentials', 'login_input_invalid', 'registration_input_invalid', 'email_input_invalid', 'reset_input_invalid'].includes(kind)) {
    return '入力し直す';
  }
  return label;
}

export function ReloadNotice({ issue }: { issue: AuthIssue }) {
  return (
    <>
      <AuthNotice kind="error" title={issue.title}>{issue.message}</AuthNotice>
      <button type="button" className="auth-button" onClick={() => window.location.reload()}>画面を更新する</button>
    </>
  );
}

export function RetryNotice({ issue, retry, label }: { issue: AuthIssue; retry: () => Promise<void>; label?: string }) {
  const seconds = useRetrySeconds(issue.retryAt ?? 0);
  if (issue.kind === 'update_required' || issue.kind === 'terms_changed') return <ReloadNotice issue={issue} />;

  return (
    <>
      <AuthNotice kind="error" title={issue.title}>{issue.message}</AuthNotice>
      <button type="button" className="auth-button" disabled={seconds > 0} onClick={() => void retry()}>
        {retryLabel(seconds, issue.kind, label)}
      </button>
    </>
  );
}
