import { useId } from 'react';
import { passwordHint } from '../formValidation';
import { useAuthForm, type AuthFormProps } from '../useAuthForm';
import { AuthField } from './AuthField';
import { AuthNotice } from './AuthNotice';
import { GoogleButton } from './GoogleButton';
import { forgotPasswordPath } from '../verificationLink';
import { PasswordField } from './PasswordField';
import { RegistrationTerms } from './RegistrationTerms';

export function AuthForm(props: AuthFormProps) {
  const id = useId();
  const { actionsDisabled, draft, registration } = props;
  const { errors, notice, change, submit, setNotice, clearConsentError, terms } = useAuthForm(props);
  const isLogin = draft.mode === 'login';

  return (
    <form method="post" onSubmit={submit} noValidate aria-label={isLogin ? 'ログイン' : '新規登録'}>
      <fieldset className="auth-fields" aria-label="アカウント情報" disabled={terms.state.status === 'confirming'}>
        {!isLogin && (
          <AuthField
            id={`${id}-name`} name="displayName" label="表示名" required autoComplete="nickname"
            defaultValue={draft.displayName} error={errors.displayName} hint="1〜40文字で入力してください。"
            onChange={event => change('displayName', event.target.value)}
          />
        )}
        <AuthField
          id={`${id}-email`} name="email" label="メールアドレス" type="email" required
          autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
          placeholder="name@example.com" defaultValue={draft.email} error={errors.email}
          onChange={event => change('email', event.target.value)}
        />
        <PasswordField
          id={`${id}-password`} name="password" label="パスワード" required
          autoComplete={isLogin ? 'current-password' : 'new-password'}
          hint={passwordHint(draft.mode)}
          error={errors.password}
          onChange={event => change('password', event.target.value)}
        />
        {isLogin && !props.canResetPassword && (
          <button
            type="button"
            className="auth-link auth-forgot"
            disabled={actionsDisabled}
            onClick={() => setNotice('パスワード再設定は準備中です。')}
          >
            パスワードを忘れた方
          </button>
        )}
        {isLogin && props.canResetPassword && !actionsDisabled && (
          <a className="auth-link auth-forgot" href={forgotPasswordPath}>パスワードを忘れた方</a>
        )}
        {registration && <RegistrationTerms registration={registration} terms={terms} error={errors.accepted} onChange={clearConsentError} />}
        {Object.values(errors).some(Boolean) && (
          <AuthNotice kind="error" title="入力内容を確認してください。">各項目の案内に沿って修正してください。</AuthNotice>
        )}
        {notice && <AuthNotice title={notice} />}
        <button className="auth-button" type="submit" disabled={actionsDisabled || (registration && (registration.policy !== 'available' || terms.state.status !== 'ready'))}>
          {isLogin ? 'ログイン' : '新規登録'}
        </button>
        <div className="auth-divider"><span>または</span></div>
        <GoogleButton disabled={actionsDisabled} onClick={() => setNotice('Googleログインは準備中です。')} />
      </fieldset>
    </form>
  );
}
