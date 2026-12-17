import { useEffect, useState } from 'react';
import { AuthField, type AuthFieldProps } from './AuthField';

export function PasswordField(props: AuthFieldProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const hide = () => setVisible(false);
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, [visible]);

  return (
    <AuthField
      {...props}
      type={visible ? 'text' : 'password'}
      placeholder="パスワードを入力"
      autoCapitalize="none"
      spellCheck={false}
      endAdornment={
        <button
          type="button"
          className="auth-password-toggle"
          aria-label={props.label + (visible ? 'を隠す' : 'を表示する')}
          aria-controls={props.id}
          aria-pressed={visible}
          onClick={() => setVisible(current => !current)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
            <circle cx="12" cy="12" r="3" />
            {visible && <path d="m4 3 16 18" />}
          </svg>
        </button>
      }
    />
  );
}
