import { useEffect, useRef, useState } from 'react';
import { createAuthAdapter } from './api';
import type { AuthAdapter, AuthIssue } from './contracts';
import { useAuth } from './useAuth';
import { AuthLayout } from './components/AuthLayout';
import { AuthNotice } from './components/AuthNotice';
import { AuthFormPreview } from './AuthFormPreview';
import './auth.css';

const liveAdapter = createAuthAdapter();

function RetryNotice({ issue, retry }: { issue: AuthIssue; retry: () => Promise<void> }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!issue.retryAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [issue.retryAt]);
  const seconds = Math.max(0, Math.ceil(((issue.retryAt ?? 0) - now) / 1000));
  return <div className="auth-state">
    <AuthNotice kind="error" title={issue.title}>{issue.message}</AuthNotice>
    <button type="button" className="auth-button" disabled={seconds > 0} onClick={() => void retry()}>
      {seconds > 0 ? `${seconds}秒後に再確認できます` : '認証状態を再確認'}
    </button>
  </div>;
}

export function AuthApp({ adapter = liveAdapter }: { adapter?: AuthAdapter }) {
  const { state, refresh } = useAuth(adapter);
  const anonymousForm = useRef(false);
  if (state.status === 'ready') anonymousForm.current = state.context.authentication_stage === 'ANONYMOUS';
  else if (state.status === 'error') anonymousForm.current = false;
  return <AuthLayout title="FesPay をはじめる" description="イベントの楽しさを、もっと身軽に。">
    {state.status === 'loading' && <div className="auth-state" aria-busy="true">
      <AuthNotice title="認証状態を確認しています">しばらくお待ちください。</AuthNotice>
    </div>}
    {state.status === 'error' && <RetryNotice issue={state.issue} retry={refresh} />}
    {anonymousForm.current && <AuthFormPreview disabled={state.status !== 'ready'} />}
    {state.status === 'ready' && state.context.authentication_stage === 'LOGIN_CHALLENGE' && <div className="auth-state">
      <AuthNotice title="追加認証が必要です">ログインはまだ完了していません。追加認証の画面は準備中です。</AuthNotice>
      <button type="button" className="auth-button auth-button--secondary" onClick={() => void refresh()}>認証状態を再確認</button>
    </div>}
    {state.status === 'ready' && state.context.authentication_stage === 'AUTHENTICATED' && <div className="auth-state">
      <AuthNotice kind="success" title="ログイン済みです">認証状態を確認しました。アカウント情報の表示は準備中です。</AuthNotice>
      <button type="button" className="auth-button auth-button--secondary" onClick={() => void refresh()}>認証状態を再確認</button>
    </div>}
  </AuthLayout>;
}
