import type { AuthState } from '../contracts';
import { AuthNotice } from './AuthNotice';
import { RetryNotice } from './RetryNotice';

interface Props {
  state: AuthState;
  retry: () => Promise<void>;
  hasForm: boolean;
}

export function AuthStatus({ state, retry, hasForm }: Props) {
  if (state.status === 'ready' && hasForm) return null;

  return (
    <div className="auth-state">
      {!hasForm && <h1>アカウント</h1>}
      {state.status === 'loading' && (
        <div aria-busy="true">
          <AuthNotice title="認証状態を確認しています">しばらくお待ちください。</AuthNotice>
        </div>
      )}
      {state.status === 'stale' && (
        <>
          <AuthNotice title="認証状態の再確認が必要です">
            続けるには認証状態を再確認してください。
          </AuthNotice>
          <button type="button" className="auth-button" onClick={() => void retry()}>認証状態を再確認</button>
        </>
      )}
      {state.status === 'error' && <RetryNotice issue={state.issue} retry={retry} />}
      {state.status === 'ready' && (
        <>
          {state.context.authenticated ? (
            <AuthNotice kind="success" title="ログイン済みです">
              認証状態を確認しました。アカウント情報の表示は準備中です。
            </AuthNotice>
          ) : (
            <AuthNotice title="追加認証が必要です">
              ログインはまだ完了していません。追加認証の画面は準備中です。
            </AuthNotice>
          )}
          <button type="button" className="auth-button auth-button--secondary" onClick={() => void retry()}>
            認証状態を再確認
          </button>
        </>
      )}
    </div>
  );
}
