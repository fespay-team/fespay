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
  if (state.status === 'ready' && state.context.authentication_stage === 'ANONYMOUS') return null;

  return (
    <div className="auth-state">
      {!hasForm && <h1>アカウント</h1>}
      {(state.status === 'loading' || state.status === 'session-loading') && (
        <div aria-busy="true">
          <AuthNotice title={state.status === 'session-loading' ? '本人情報を確認しています' : '認証状態を確認しています'}>
            しばらくお待ちください。
          </AuthNotice>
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
          {state.session ? (
            <>
              <AuthNotice kind="success" title="ログイン済みです" />
              <MySessionDetails session={state.session} />
            </>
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
