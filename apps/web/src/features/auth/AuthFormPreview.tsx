import { useId, useRef, useState, type FormEvent } from 'react';
import { AuthField } from './components/AuthField';
import { AuthNotice } from './components/AuthNotice';
import { validateAuthForm, type AuthFormErrors, type AuthFormMode, type AuthFormValues } from './formValidation';

const emptyValues: AuthFormValues = { displayName: '', email: '', password: '' };

/** Input preview only. No authentication request or browser persistence occurs. */
export function AuthFormPreview({ disabled = false }: { disabled?: boolean }) {
  const prefix = useId();
  const [mode, setMode] = useState<AuthFormMode>('login');
  const [values, setValues] = useState<AuthFormValues>(emptyValues);
  const [errors, setErrors] = useState<AuthFormErrors>({});
  const [showPassword, setShowPassword] = useState(false);
  const [checked, setChecked] = useState(false);
  const displayNameRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  function changeMode(next: AuthFormMode) {
    if (next === mode) return;
    setMode(next);
    setValues({ ...emptyValues });
    setErrors({});
    setShowPassword(false);
    setChecked(false);
  }

  function changeValue(field: keyof AuthFormValues, value: string) {
    setValues(current => ({ ...current, [field]: value }));
    setErrors(current => ({ ...current, [field]: undefined }));
    setChecked(false);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextErrors = validateAuthForm(mode, values);
    setErrors(nextErrors);
    setChecked(false);
    const firstInvalid = (['displayName', 'email', 'password'] as const).find(field => nextErrors[field]);
    if (firstInvalid) {
      ({ displayName: displayNameRef, email: emailRef, password: passwordRef })[firstInvalid].current?.focus();
      return;
    }
    setChecked(true);
  }

  return <div className="auth-form-preview">
    <div className="auth-mode-switch" role="group" aria-label="確認するフォーム">
      <button type="button" disabled={disabled} aria-pressed={mode === 'login'} onClick={() => changeMode('login')}>ログイン</button>
      <button type="button" disabled={disabled} aria-pressed={mode === 'register'} onClick={() => changeMode('register')}>新規登録</button>
    </div>
    <p className="auth-preview-note">画面を準備しています。入力内容は送信されません。</p>
    <form className="auth-form" onSubmit={handleSubmit} noValidate aria-label={mode === 'login' ? 'ログイン入力の確認' : '新規登録入力の確認'}>
      <fieldset className="auth-fields" disabled={disabled} aria-label="アカウント情報">
      {mode === 'register' && <AuthField ref={displayNameRef} id={`${prefix}-display-name`} label="表示名" name="displayName"
        required autoComplete="nickname" value={values.displayName} onChange={event => changeValue('displayName', event.target.value)}
        hint="1〜40文字で入力してください。" error={errors.displayName} />}
      <AuthField ref={emailRef} id={`${prefix}-email`} label="メールアドレス" name="email" type="email" inputMode="email"
        required autoComplete="email" autoCapitalize="none" spellCheck={false} placeholder="name@example.com"
        value={values.email} onChange={event => changeValue('email', event.target.value)} error={errors.email} />
      <div className="auth-password-field">
        <AuthField ref={passwordRef} id={`${prefix}-password`} label="パスワード" name="password" type={showPassword ? 'text' : 'password'}
          required autoComplete={mode === 'login' ? 'current-password' : 'new-password'} autoCapitalize="none" spellCheck={false}
          value={values.password} onChange={event => changeValue('password', event.target.value)}
          hint="15〜128文字。前後の空白もそのまま扱います。" error={errors.password} />
        <button className="auth-password-toggle" type="button" aria-controls={`${prefix}-password`}
          aria-label={showPassword ? 'パスワードを隠す' : 'パスワードを表示する'} onClick={() => setShowPassword(current => !current)}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true" focusable="false">
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" stroke="currentColor" strokeWidth="1.6" />
            <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.6" />
            {showPassword && <path d="m4 3 16 18" stroke="currentColor" strokeWidth="1.6" />}
          </svg>
          {showPassword ? 'パスワードを隠す' : 'パスワードを表示'}
        </button>
      </div>
      {Object.values(errors).some(Boolean) && <AuthNotice kind="error" title="入力内容を確認してください。">各項目の案内に沿って修正してください。</AuthNotice>}
      {checked && <AuthNotice title="入力内容を確認しました。">登録・ログイン機能は準備中です。</AuthNotice>}
      <button className="auth-button" type="submit">入力内容を確認<svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true" focusable="false"><path d="M4 10h12m-5-5 5 5-5 5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
      </fieldset>
    </form>
  </div>;
}
