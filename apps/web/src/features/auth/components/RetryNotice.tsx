import { useEffect, useState } from 'react';
import type { AuthIssue } from '../contracts';
import { needsLoginAction } from '../authIssues';
import { AuthNotice } from './AuthNotice';

function retryLabel(seconds: number, kind: AuthIssue['kind']) {
  if (!Number.isFinite(seconds)) return '再確認は待機中です';
  if (seconds > 0) return `${seconds}秒後に再確認できます`;
  if (needsLoginAction(kind)) return 'ログインし直す';
  if (kind === 'invalid_credentials' || kind === 'login_input_invalid') return '入力し直す';
  return '認証状態を再確認';
}

export function RetryNotice({ issue, retry }: { issue: AuthIssue; retry: () => Promise<void> }) {
  const [now, setNow] = useState(() => performance.now());
  const deadline = issue.retryAt ?? 0;

  useEffect(() => {
    if (!deadline || !Number.isFinite(deadline)) return;
    let timer: number | undefined;
    function tick() {
      const current = performance.now();
      setNow(current);
      const remaining = deadline - current;
      if (remaining > 0) timer = window.setTimeout(tick, Math.min(1000, Math.ceil(remaining)));
    }
    tick();
    return () => window.clearTimeout(timer);
  }, [deadline]);

  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));

  return (
    <>
      <AuthNotice kind="error" title={issue.title}>{issue.message}</AuthNotice>
      <button type="button" className="auth-button" disabled={seconds > 0} onClick={() => void retry()}>
        {retryLabel(seconds, issue.kind)}
      </button>
    </>
  );
}
