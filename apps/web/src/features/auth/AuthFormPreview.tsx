import { useState } from 'react';
import { AuthForm } from './components/AuthForm';
import type { FormView } from './formRecovery';
import type { AuthDraft } from './useAuthForm';

interface Props {
  view?: Exclude<FormView, 'discard'>;
  recheck?: () => Promise<void>;
}

/** The entry is a UI preview until the public authentication APIs are connected. */
export function AuthFormPreview({ view = 'editing', recheck }: Props) {
  const [draft, setDraft] = useState<AuthDraft>({ mode: 'login', displayName: '', email: '' });
  // Unmount the password field and its local state on failure, not on an ordinary recheck.
  if (view === 'draft-only') return null;
  const isLogin = draft.mode === 'login';
  const disabled = view === 'checking';

  function recheckOnInput(target: EventTarget) {
    if (recheck && target instanceof HTMLInputElement) void recheck();
  }

  return (
    <section
      aria-labelledby="auth-title"
      onPointerDownCapture={event => recheckOnInput(event.target)}
      onKeyDownCapture={event => {
        if (disabled && event.target instanceof HTMLInputElement && event.key === 'Enter') {
          event.preventDefault();
        }
        recheckOnInput(event.target);
      }}
    >
      <div className="auth-heading">
        <h1 id="auth-title">{isLogin ? 'ログイン' : '新規登録'}</h1>
        <p>入力確認用のプレビューです。入力内容は送信されません。</p>
      </div>
      <AuthForm key={draft.mode} draft={draft} setDraft={setDraft} disabled={disabled} />
      <p className="auth-switch">
        {isLogin ? 'はじめての方は' : 'アカウントをお持ちの方は'}
        <button
          type="button"
          className="auth-link"
          disabled={disabled}
          onClick={() => setDraft({ mode: isLogin ? 'register' : 'login', displayName: '', email: '' })}
        >
          {isLogin ? '新規登録' : 'ログイン'}
        </button>
      </p>
    </section>
  );
}
