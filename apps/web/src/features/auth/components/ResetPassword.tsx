import { useId, useState, type FormEvent } from 'react';
import { useEmailLink } from '../useEmailLink';
import type { AuthState } from '../contracts';
import { focusInvalidField } from '../formRecovery';
import { passwordError, passwordHint } from '../formValidation';
import { forgotPasswordPath, type VerificationLink } from '../verificationLink';
import { AuthNotice } from './AuthNotice';
import { AuthStatus } from './AuthStatus';
import { RetryNotice } from './RetryNotice';
import { PasswordField } from './PasswordField';

interface Props {
  link: VerificationLink;
  state: AuthState;
  refresh: () => Promise<void>;
  reset: (token: string, password: string) => void;
}

export function ResetPassword({ link, state, refresh, reset }: Props) {
  const { done, otherSession, problem, showAccountLink } = useEmailLink('reset', link, state);
  if (!done && !problem && state.status !== 'ready') {
    return <AuthStatus state={state} retry={refresh} hasForm={false} showAccountLink={showAccountLink} />;
  }

  function content() {
    if (done) return (
      <AuthNotice kind="success" title="パスワードを再設定しました">
        すべての端末でログアウトしました。新しいパスワードでログインしてください。
      </AuthNotice>
    );
    if (problem) return (
      <>
        <AuthNotice title={problem.title} kind="error">
          {showAccountLink ? '再設定メールのリンクが途中で切れていないか確認してください。' : problem.message}
        </AuthNotice>
        {showAccountLink && state.status === 'error' && <RetryNotice issue={state.issue} retry={refresh} />}
        {showAccountLink && state.status === 'stale' && (
          <button type="button" className="auth-button" onClick={() => void refresh()}>認証状態を再確認</button>
        )}
        {!showAccountLink && <a className="auth-button" href={forgotPasswordPath}>再設定メールを申請する</a>}
      </>
    );
    if (otherSession) return (
      <AuthNotice title="別のログイン手続きが有効です">
        {state.status === 'ready' && state.session
          ? 'ログアウトしてから再設定メールのリンクをもう一度開くか、ログインしていないブラウザーで開いてください。'
          : 'ログインしていないブラウザーで再設定メールのリンクを開いてください。'}
      </AuthNotice>
    );
    if (!link.read()) return (
      <AuthNotice title="ログイン状態が変わりました">再設定メールのリンクをもう一度開いてください。</AuthNotice>
    );
    return <NewPasswordForm link={link} reset={reset} />;
  }

  return (
    <section className="auth-state">
      <h1>パスワードの再設定</h1>
      {content()}
      <a className={done ? 'auth-button' : 'auth-button auth-button--secondary'} href="/">
        {showAccountLink ? 'アカウント画面へ' : 'ログイン画面へ'}
      </a>
    </section>
  );
}

function NewPasswordForm({ link, reset }: Pick<Props, 'link' | 'reset'>) {
  const id = useId();
  const [errors, setErrors] = useState<{ password?: string; confirmation?: string }>({});

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = event.currentTarget.elements;
    const password = fields.namedItem('password');
    const confirm = fields.namedItem('confirmPassword');
    if (!(password instanceof HTMLInputElement) || !(confirm instanceof HTMLInputElement)) return;
    const error = passwordError(password.value, 'register');
    const mismatch = password.value === confirm.value ? undefined : '新しいパスワードと一致しません。';
    if (error || mismatch) {
      focusInvalidField(error ? password : confirm, () => setErrors({ password: error, confirmation: mismatch }));
      return;
    }
    const token = link.read();
    if (token) reset(token, password.value);
  }

  return (
    <form className="auth-state" method="post" noValidate onSubmit={submit}>
      <PasswordField id={id + '-password'} name="password" label="新しいパスワード" required
        autoComplete="new-password" hint={passwordHint('register')} error={errors.password}
        onChange={() => setErrors({})} />
      <PasswordField id={id + '-confirm'} name="confirmPassword" label="新しいパスワード（確認）" required
        autoComplete="new-password" error={errors.confirmation}
        onChange={() => setErrors({ password: errors.password })} />
      <p>再設定すると、すべての端末でログアウトします。</p>
      <button className="auth-button" type="submit">パスワードを再設定</button>
    </form>
  );
}
