import { useState } from 'react';
import { AuthForm } from './components/AuthForm';
import { resendPath } from './components/ResendEmail';
import { editHandlers, type FormRecoveryProps } from './formRecovery';
import type { AuthDraft, AuthFormProps } from './useAuthForm';
import type { Registration } from './registration';

interface Props extends FormRecoveryProps {
  loginRequired?: boolean;
  canResetPassword?: boolean;
  onLogin?: AuthFormProps['onLogin'];
  registration?: Registration;
}

export function AccountForms({ view = 'editing', recheck, loginRequired = false, onLogin, canResetPassword, registration }: Props) {
  const [draft, setDraft] = useState<AuthDraft>({ mode: 'login', displayName: '', email: '' });
  // Only non-secret fields survive submission or a failed context check.
  if (view === 'draft-only') return null;
  const isLogin = draft.mode === 'login';
  const connected = isLogin ? Boolean(onLogin) : Boolean(registration);
  const actionsDisabled = view === 'checking';
  const instructions = isLogin
    ? '登録済みのメールアドレスとパスワードを入力してください。'
    : 'メールアドレスの確認後にログインできます。';

  return (
    <section aria-labelledby="auth-title" {...editHandlers({ view, recheck })}>
      <div className="auth-heading">
        <h1 id="auth-title">{isLogin ? 'ログイン' : '新規登録'}</h1>
        {isLogin && loginRequired && <p role="status">続けるには、もう一度ログインしてください。</p>}
        <p>{connected ? instructions : '入力確認用のプレビューです。入力内容は送信されません。'}</p>
      </div>
      <AuthForm
        key={draft.mode + (registration?.rejectedVersion ?? '')} draft={draft} setDraft={setDraft} actionsDisabled={actionsDisabled}
        canResetPassword={canResetPassword} onLogin={onLogin} registration={isLogin ? undefined : registration}
      />
      <p className="auth-switch">
        {isLogin ? 'はじめての方は' : 'アカウントをお持ちの方は'}
        <button
          type="button"
          className="auth-link"
          disabled={actionsDisabled}
          onClick={() => setDraft({ mode: isLogin ? 'register' : 'login', displayName: '', email: '' })}
        >
          {isLogin ? '新規登録' : 'ログイン'}
        </button>
      </p>
      {isLogin && onLogin && !actionsDisabled && (
        <a className="auth-link auth-resend" href={resendPath}>確認メールが届かない方</a>
      )}
    </section>
  );
}
