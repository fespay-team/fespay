import { useEffect, useState } from 'react';
import type { AuthIssue } from '../contracts';
import { AuthNotice } from './AuthNotice';

export function RetryNotice({ issue, retry }: { issue: AuthIssue; retry: () => Promise<void> }) {
  const [now, setNow] = useState(() => performance.now());

  useEffect(() => {
    if (!issue.retryAt) return;
    const tick = () => setNow(performance.now());
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [issue.retryAt]);

  const seconds = Math.max(0, Math.ceil(((issue.retryAt ?? 0) - now) / 1000));

  return (
    <>
      <AuthNotice kind="error" title={issue.title}>{issue.message}</AuthNotice>
      <button type="button" className="auth-button" disabled={seconds > 0} onClick={() => void retry()}>
        {seconds > 0 ? `${seconds}秒後に再確認できます` : '認証状態を再確認'}
      </button>
    </>
  );
}
