import type { ReactNode } from 'react';
import type { AuthState } from '../contracts';
import { AuthNotice } from './AuthNotice';
import { MySessionDetails } from './MySessionDetails';
import { RetryNotice } from './RetryNotice';
import { EmailReceipt, resendPath } from './ResendEmail';

interface Props {
  state: AuthState;
  retry: () => Promise<void>;
  hasForm: boolean;
  showAccountLink?: boolean;
  onLogout?: () => Promise<void>;
}

export function AuthStatus({ state, retry, hasForm, showAccountLink, onLogout }: Props) {
  let content: ReactNode;
  let action: string | undefined;
  switch (state.status) {
    case 'submitting-email':
      if (state.action === 'verify') content = <AuthNotice title="メールアドレスを確認しています" />;
      else if (state.action === 'reset') content = <AuthNotice title="パスワードを再設定しています" />;
      else content = <AuthNotice title="お申し込みを受け付けています" />;
      break;
    case 'email-complete':
      return <EmailReceipt completedAt={state.completedAt} reset={state.action === 'request-reset'} />;
    case 'signing-in':
      content = <AuthNotice title="ログイン情報を確認しています" />;
      break;
    case 'signing-out':
      content = <AuthNotice title="ログアウトしています" />;
      break;
    case 'loading':
    case 'session-loading':
      content = (
        <AuthNotice title={state.status === 'session-loading' ? '本人情報を確認しています' : '認証状態を確認しています'}>
          しばらくお待ちください。
        </AuthNotice>
      );
      break;
    case 'error':
      content = <RetryNotice issue={state.issue} retry={retry} />;
      break;
    case 'stale':
      if (hasForm) return null;
      content = <AuthNotice title="続ける前にログイン状態の確認が必要です" />;
      action = '続ける';
      break;
    case 'ready':
      if (state.context.authentication_stage === 'ANONYMOUS') return null;
      if (state.session) {
        content = <MySessionDetails session={state.session} />;
      } else {
        content = <AuthNotice title="追加認証が必要です">ログインはまだ完了していません。追加認証の画面は準備中です。</AuthNotice>;
        action = '認証状態を再確認';
      }
      break;
  }

  return (
    <div className="auth-state">
      {!hasForm && <h1>アカウント</h1>}
      {content}
      {state.status === 'ready' && state.session && onLogout && (
        <button type="button" className="auth-button auth-button--secondary" onClick={() => void onLogout()}>
          ログアウト
        </button>
      )}
      {state.status === 'error' && (showAccountLink || state.issue.kind === 'logout_changed' || state.issue.kind === 'logout_unconfirmed') && (
        <a className="auth-button auth-button--secondary" href="/">
          {showAccountLink ? 'アカウント画面へ' : 'アカウント画面を開く'}
        </a>
      )}
      {state.status === 'error' && state.issue.kind === 'login_forbidden' && (
        <a className="auth-button auth-button--secondary" href={resendPath}>確認メールが届かない方</a>
      )}
      {state.status === 'error' && state.issue.kind === 'update_required' && (
        <a className="auth-button auth-button--secondary" href="/">ログイン画面へ</a>
      )}
      {action && (
        <button
          type="button"
          className={state.status === 'stale' ? 'auth-button' : 'auth-button auth-button--secondary'}
          onClick={() => void retry()}
        >
          {action}
        </button>
      )}
    </div>
  );
}
