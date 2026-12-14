import { useState, type KeyboardEvent } from 'react';
import { AuthForm } from './components/AuthForm';
import { isSubmitKey, type FormView } from './formRecovery';
import type { AuthDraft } from './useAuthForm';

interface Props {
  view?: Exclude<FormView, 'discard'>;
  recheck?: () => Promise<void>;
  loginRequired?: boolean;
}

/** The entry is a UI preview until the public authentication APIs are connected. */
export function AuthFormPreview({ view = 'editing', recheck, loginRequired = false }: Props) {
  const [draft, setDraft] = useState<AuthDraft>({ mode: 'login', displayName: '', email: '' });
  // Unmount the password field and its local state on failure, not on an ordinary recheck.
  if (view === 'draft-only') return null;
  const isLogin = draft.mode === 'login';
  const actionsDisabled = view === 'checking';

  function recheckOnInput(target: EventTarget) {
    if (recheck && target instanceof HTMLInputElement) void recheck();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (!(event.target instanceof HTMLInputElement)) return;
    if (actionsDisabled && isSubmitKey(event.nativeEvent)) event.preventDefault();
    recheckOnInput(event.target);
  }

  return (
    <section
      aria-labelledby="auth-title"
      onPointerDownCapture={event => recheckOnInput(event.target)}
      onKeyDownCapture={handleKeyDown}
      onInputCapture={event => recheckOnInput(event.target)}
    >
      <div className="auth-heading">
        <h1 id="auth-title">{isLogin ? 'ログイン' : '新規登録'}</h1>
        {isLogin && loginRequired && <p role="status">続けるには、もう一度ログインしてください。</p>}
        <p>入力確認用のプレビューです。入力内容は送信されません。</p>
      </div>
      <AuthForm key={draft.mode} draft={draft} setDraft={setDraft} actionsDisabled={actionsDisabled} />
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
    </section>
  );
}
