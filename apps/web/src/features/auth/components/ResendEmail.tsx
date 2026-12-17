import { useId, useState, type FormEvent } from 'react';
import { forgotPasswordPath } from '../verificationLink';
import { emailError } from '../formValidation';
import { editHandlers, focusInvalidField, type FormRecoveryProps } from '../formRecovery';
import { useRetrySeconds } from '../useRetrySeconds';
import { AuthField } from './AuthField';

export const resendPath = '/auth/resend-verification';

export function EmailReceipt({ completedAt, reset }: { completedAt: number; reset?: boolean }) {
  const seconds = useRetrySeconds(completedAt + 60_000);
  return (
    <section className="auth-state">
      <h1>{reset ? '再設定メールをご確認ください' : 'メールをご確認ください'}</h1>
      <p role="status">{reset
        ? '再設定できるアドレスにメールをお送りします。30分以内にメールのリンクを開いてください。'
        : '確認が必要なアドレスにメールをお送りします。24時間以内にメールのリンクを開いてください。'}</p>
      <p>届かない場合は迷惑メールフォルダーもご確認ください。{!reset && '確認済みの方はログインできます。'}</p>
      <a className="auth-button" href="/">ログイン画面へ</a>
      {seconds > 0 ? (
        <button className="auth-button auth-button--secondary" disabled>{seconds}秒後に再送できます</button>
      ) : (
        <a className="auth-button auth-button--secondary" href={reset ? forgotPasswordPath : resendPath}>
          {reset ? '再設定メールをもう一度送信' : '確認メールを再送する'}
        </a>
      )}
    </section>
  );
}

interface Props extends FormRecoveryProps {
  reset?: boolean;
  resend: (email: string) => void;
}

export function ResendEmail({ resend, reset, view, recheck }: Props) {
  const id = useId();
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string>();
  if (view === 'draft-only') return null;
  const disabled = view === 'checking';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const input = event.currentTarget.elements.namedItem('email');
    if (!(input instanceof HTMLInputElement)) return;
    setEmail(input.value);
    const message = emailError(input.value, input.validity.typeMismatch);
    if (message) {
      focusInvalidField(input, () => setError(message));
      return;
    }
    setError(undefined);
    resend(input.value);
  }

  return (
    <form className="auth-state" method="post" noValidate onSubmit={submit} {...editHandlers({ view, recheck })}>
      <h1>{reset ? 'パスワードの再設定' : '確認メールの再送'}</h1>
      <p>登録したアドレスを入力してください。送信は1分に1回、1時間に5回までです。</p>
      <AuthField id={id} label="メールアドレス" type="email" name="email" autoComplete="email"
        required spellCheck={false} autoCapitalize="none" error={error} defaultValue={email}
        onChange={event => { setEmail(event.target.value); setError(undefined); }} />
      <button className="auth-button" type="submit" disabled={disabled}>
        {reset ? '再設定メールを送信' : '確認メールを再送する'}
      </button>
      {disabled ? (
        <button type="button" className="auth-button auth-button--secondary" disabled>ログイン画面へ</button>
      ) : (
        <a className="auth-button auth-button--secondary" href="/">ログイン画面へ</a>
      )}
    </form>
  );
}
