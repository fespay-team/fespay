import { useId } from 'react';
import type { Registration } from '../registration';
import { registrationTermsVersion } from '../emailActions';
import { AuthNotice } from './AuthNotice';
import { RetryNotice } from './RetryNotice';

interface Props {
  registration: Registration;
  error?: string;
  onChange: () => void;
}

export function RegistrationTerms({ registration, error, onChange }: Props) {
  const errorId = useId();
  const { termsUrl, policy } = registration;
  return (
    <div className="auth-terms">
      <a href={termsUrl} target="_blank" rel="noopener noreferrer">利用規約（第{registrationTermsVersion}版）を読む ↗</a>
      <label>
        <input type="checkbox" name="accepted" required onChange={onChange}
          aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined} />
        利用規約に同意する
      </label>
      {error && <p className="auth-field-error" id={errorId}>{error}</p>}
      {policy === 'checking' && <p role="status">登録の準備をしています。</p>}
      {typeof policy === 'object' && <RetryNotice {...policy} label="登録の準備を再確認" />}
      {policy === 'outdated' && (
        <AuthNotice kind="error" title="画面の更新が必要です">
          入力内容はリセットされます。<button type="button" className="auth-link" onClick={() => window.location.reload()}>画面を更新する</button>
        </AuthNotice>
      )}
    </div>
  );
}
