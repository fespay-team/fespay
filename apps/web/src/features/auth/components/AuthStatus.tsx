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
  switch (state.status) {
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
      content = (
        <AuthNotice title="認証状態の再確認が必要です">続けるには認証状態を再確認してください。</AuthNotice>
      );
      break;
    case 'ready':
      if (state.context.authentication_stage === 'ANONYMOUS') return null;
      content = state.session ? (
        <>
          <AuthNotice kind="success" title="ログイン済みです" />
          <MySessionDetails session={state.session} />
        </>
      ) : (
        <AuthNotice title="追加認証が必要です">ログインはまだ完了していません。追加認証の画面は準備中です。</AuthNotice>
      );
      break;
  }

  return (
    <div className="auth-state">
      {!hasForm && <h1>アカウント</h1>}
      {content}
      {(state.status === 'stale' || state.status === 'ready') && (
        <button
          type="button"
          className={state.status === 'stale' ? 'auth-button' : 'auth-button auth-button--secondary'}
          onClick={() => void retry()}
        >
          認証状態を再確認
        </button>
      )}
    </div>
  );
}
