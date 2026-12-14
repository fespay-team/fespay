import { useRetrySeconds } from '../useRetrySeconds';
import type { AuthIssue } from '../contracts';
import { needsLoginAction } from '../authIssues';
import { AuthNotice } from './AuthNotice';

function retryLabel(seconds: number, kind: AuthIssue['kind'], label = '認証状態を再確認') {
  if (!Number.isFinite(seconds)) return '再確認は待機中です';
  if (seconds > 0) return `${seconds}秒後に再確認できます`;
  if (needsLoginAction(kind)) return 'ログインし直す';
  if (kind === 'invalid_credentials' || kind === 'login_input_invalid') return '入力し直す';
  return label;
}

export function RetryNotice({ issue, retry, label }: { issue: AuthIssue; retry: () => Promise<void>; label?: string }) {
  const seconds = useRetrySeconds(issue.retryAt ?? 0);
  const reload = issue.kind === 'update_required' || issue.kind === 'terms_changed';

  return (
    <>
      <AuthNotice kind="error" title={issue.title}>{issue.message}</AuthNotice>
      <button type="button" className="auth-button" disabled={seconds > 0} onClick={() => reload ? window.location.reload() : void retry()}>
        {reload ? '画面を更新する' : retryLabel(seconds, issue.kind, label)}
      </button>
    </>
  );
}
