import type { ReactNode } from 'react';
import type { AuthState } from '../contracts';
import { AuthNotice } from './AuthNotice';
import { MySessionDetails } from './MySessionDetails';
import { RetryNotice } from './RetryNotice';

interface Props {
  state: AuthState;
  retry: () => Promise<void>;
  hasForm: boolean;
}

export function AuthStatus({ state, retry, hasForm }: Props) {
  let content: ReactNode;
  let action: string | undefined;
  switch (state.status) {
    case 'signing-in':
      content = <AuthNotice title="ログイン情報を確認しています" />;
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
