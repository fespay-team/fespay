import { useId } from 'react';
import { useAuthForm, type AuthFormProps } from '../useAuthForm';
import { AuthField } from './AuthField';
import { AuthNotice } from './AuthNotice';
import { GoogleButton } from './GoogleButton';
import { PasswordField } from './PasswordField';

export function AuthForm(props: AuthFormProps) {
  const id = useId();
  const { actionsDisabled, draft } = props;
  const { values, errors, notice, change, submit, setNotice } = useAuthForm(props);
  const isLogin = draft.mode === 'login';

  return (
    <form onSubmit={submit} noValidate aria-label={isLogin ? 'ログイン' : '新規登録'}>
      <fieldset className="auth-fields" aria-label="アカウント情報">
        {!isLogin && (
          <AuthField
            id={`${id}-name`} name="displayName" label="表示名" required autoComplete="nickname"
            value={values.displayName} error={errors.displayName} hint="1〜40文字で入力してください。"
            onChange={event => change('displayName', event.target.value)}
          />
        )}
        <AuthField
          id={`${id}-email`} name="email" label="メールアドレス" type="email" required
          autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
          placeholder="name@example.com" value={values.email} error={errors.email}
          onChange={event => change('email', event.target.value)}
        />
        <PasswordField
          id={`${id}-password`} name="password" label="パスワード" required
          autoComplete={isLogin ? 'current-password' : 'new-password'}
          hint="15〜128文字で入力してください。前後の空白も文字数に含まれます。"
          value={values.password} error={errors.password}
          onChange={event => change('password', event.target.value)}
        />
        {isLogin && (
          <button
            type="button"
            className="auth-link auth-forgot"
            disabled={actionsDisabled}
            onClick={() => setNotice('パスワード再設定は準備中です。')}
          >
            パスワードを忘れた方
          </button>
        )}
        {Object.values(errors).some(Boolean) && (
          <AuthNotice kind="error" title="入力内容を確認してください。">各項目の案内に沿って修正してください。</AuthNotice>
        )}
        {notice && <AuthNotice title={notice}>入力内容は送信されません。</AuthNotice>}
        <button className="auth-button" type="submit" disabled={actionsDisabled}>
          {isLogin ? 'ログイン' : '新規登録'}
        </button>
        <div className="auth-divider"><span>または</span></div>
        <GoogleButton disabled={actionsDisabled} onClick={() => setNotice('Googleログインは準備中です。')} />
      </fieldset>
    </form>
  );
}
