import { useEffect } from 'react';
import { authIssue } from '../authIssues';
import type { AuthState } from '../contracts';
import type { VerificationLink } from '../verificationLink';
import { AuthNotice } from './AuthNotice';
import { AuthStatus } from './AuthStatus';
import { resendPath } from './ResendEmail';

interface Props {
  link: VerificationLink;
  state: AuthState;
  refresh: () => Promise<void>;
  verify: (token: string) => void;
}

export function VerifyEmail({ link, state, refresh, verify }: Props) {
  const done = state.status === 'email-complete' && state.action === 'verify';
  const otherSession = state.status === 'ready' && state.context.authentication_stage !== 'ANONYMOUS';
  const issue = state.status === 'error' ? state.issue : undefined;
  const linkError = issue && ['link_used', 'link_expired', 'link_invalid', 'verification_unknown'].includes(issue.kind)
    ? issue : undefined;

  useEffect(() => {
    if (done || otherSession || linkError || state.status === 'session-loading') link.clear();
  }, [link, done, otherSession, linkError, state.status]);

  function confirm() {
    const token = link.read();
    if (token) verify(token);
  }

  if (!done && !linkError && state.status !== 'ready') {
    return <AuthStatus state={state} retry={refresh} hasForm={false} />;
  }

  function content() {
    if (done) return (
      <AuthNotice title="メールアドレスを確認しました" kind="success">
        登録したメールアドレスとパスワードでログインしてください。
      </AuthNotice>
    );
    if (otherSession) return (
      <AuthNotice title="別のログイン手続きが有効です">
        ログインしていないブラウザーで確認メールのリンクを開いてください。
      </AuthNotice>
    );
    const error = linkError ?? (!link.hadToken ? authIssue('link_invalid') : undefined);
    if (error) return (
      <>
        <AuthNotice title={error.title} kind="error">{error.message}</AuthNotice>
        <a className="auth-button" href={resendPath}>確認メールを再送する</a>
      </>
    );
    if (!link.read()) return (
      <AuthNotice title="ログイン状態が変わりました">
        確認メールのリンクをもう一度開いてください。
      </AuthNotice>
    );
    return (
      <>
        <p>ご自身でFesPayの登録を申し込んだ場合のみ、確認を進めてください。</p>
        <button type="button" className="auth-button" onClick={confirm}>メールアドレスを確認する</button>
      </>
    );
  }

  return (
    <section className="auth-state">
      <h1>メールアドレスの確認</h1>
      {content()}
      <a className={done ? 'auth-button' : 'auth-button auth-button--secondary'} href="/">
        {otherSession ? 'アカウント画面へ' : 'ログイン画面へ'}
      </a>
    </section>
  );
}
