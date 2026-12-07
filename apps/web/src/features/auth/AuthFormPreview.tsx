import { useState } from 'react';
import { AuthForm } from './components/AuthForm';
import type { AuthFormMode } from './formValidation';

/** The entry is a UI preview until the public authentication APIs are connected. */
export function AuthFormPreview({ disabled = false }: { disabled?: boolean }) {
  const [mode, setMode] = useState<AuthFormMode>('login');
  const isLogin = mode === 'login';

  return (
    <section aria-labelledby="auth-title">
      <div className="auth-heading">
        <h1 id="auth-title">{isLogin ? 'ログイン' : '新規登録'}</h1>
        <p>入力確認用のプレビューです。入力内容は送信されません。</p>
      </div>
      <AuthForm key={mode} mode={mode} disabled={disabled} />
      <p className="auth-switch">
        {isLogin ? 'はじめての方は' : 'アカウントをお持ちの方は'}
        <button
          type="button"
          className="auth-link"
          disabled={disabled}
          onClick={() => setMode(isLogin ? 'register' : 'login')}
        >
          {isLogin ? '新規登録' : 'ログイン'}
        </button>
      </p>
    </section>
  );
}
