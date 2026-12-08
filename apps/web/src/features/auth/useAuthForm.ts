import { useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { validateAuthForm, type AuthFormErrors, type AuthFormMode, type AuthFormValues } from './formValidation';

export type AuthDraft = Pick<AuthFormValues, 'displayName' | 'email'> & { mode: AuthFormMode };
export interface AuthFormProps {
  draft: AuthDraft;
  setDraft: Dispatch<SetStateAction<AuthDraft>>;
  actionsDisabled: boolean;
}

export function useAuthForm({ draft, setDraft, actionsDisabled }: AuthFormProps) {
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<AuthFormErrors>({});
  const [notice, setNotice] = useState('');
  const { mode, displayName, email } = draft;
  const values: AuthFormValues = { displayName, email, password };

  function change(field: keyof AuthFormValues, value: string) {
    if (field === 'password') setPassword(value);
    else setDraft(current => ({ ...current, [field]: value }));
    setErrors(current => ({ ...current, [field]: undefined }));
    setNotice('');
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (actionsDisabled) return;

    const emailInput = event.currentTarget.elements.namedItem('email');
    const emailTypeMismatch = emailInput instanceof HTMLInputElement && emailInput.validity.typeMismatch;
    const nextErrors = validateAuthForm(mode, values, emailTypeMismatch);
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
