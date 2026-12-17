import { useEmailLink } from '../useEmailLink';
import type { AuthState } from '../contracts';
import type { VerificationLink } from '../verificationLink';
import { AuthNotice } from './AuthNotice';
import { AuthStatus } from './AuthStatus';
import { RetryNotice } from './RetryNotice';
import { resendPath } from './ResendEmail';

interface Props {
  link: VerificationLink;
  state: AuthState;
  refresh: () => Promise<void>;
  verify: (token: string) => void;
}

export function VerifyEmail({ link, state, refresh, verify }: Props) {
  const { done, otherSession, problem, showAccountLink } = useEmailLink('verify', link, state);

  function confirm() {
    const token = link.read();
    if (token) verify(token);
  }

  if (!done && !problem && state.status !== 'ready') {
    return <AuthStatus state={state} retry={refresh} hasForm={false} showAccountLink={showAccountLink} />;
  }

  function content() {
    if (done) return (
      <AuthNotice title="メールアドレスを確認しました" kind="success">
        登録したメールアドレスとパスワードでログインしてください。
      </AuthNotice>
    );
    if (problem) return (
      <>
        <AuthNotice title={problem.title} kind="error">{problem.message}</AuthNotice>
        {showAccountLink && state.status === 'error' && <RetryNotice issue={state.issue} retry={refresh} />}
        {showAccountLink && state.status === 'stale' && (
          <button type="button" className="auth-button" onClick={() => void refresh()}>認証状態を再確認</button>
        )}
        {!showAccountLink && <a className="auth-button" href={resendPath}>確認メールを再送する</a>}
      </>
    );
    if (otherSession) return (
      <AuthNotice title="別のログイン手続きが有効です">
        ログインしていないブラウザーで確認メールのリンクを開いてください。
      </AuthNotice>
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
        {showAccountLink ? 'アカウント画面へ' : 'ログイン画面へ'}
      </a>
    </section>
  );
}
