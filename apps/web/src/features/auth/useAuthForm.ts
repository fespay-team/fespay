import { useState, type FormEvent } from 'react';
import { validateAuthForm, type AuthFormErrors, type AuthFormMode, type AuthFormValues } from './formValidation';

const emptyValues: AuthFormValues = { displayName: '', email: '', password: '' };

export function useAuthForm(mode: AuthFormMode, disabled: boolean) {
  const [values, setValues] = useState<AuthFormValues>(emptyValues);
  const [errors, setErrors] = useState<AuthFormErrors>({});
  const [notice, setNotice] = useState('');

  function change(field: keyof AuthFormValues, value: string) {
    setValues(current => ({ ...current, [field]: value }));
    setErrors(current => ({ ...current, [field]: undefined }));
    setNotice('');
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;

    const nextErrors = validateAuthForm(mode, values);
    setErrors(nextErrors);
    setNotice('');
    const firstInvalid = (['displayName', 'email', 'password'] as const).find(field => nextErrors[field]);

    if (firstInvalid) {
      const input = event.currentTarget.elements.namedItem(firstInvalid);
      if (input instanceof HTMLElement) input.focus();
      return;
    }

    // Validate the UI only: never impersonate a successful registration or login.
    setNotice(mode === 'login' ? 'ログイン機能は準備中です。' : '登録機能は準備中です。');
  }

  return { values, errors, notice, change, submit, setNotice };
}
