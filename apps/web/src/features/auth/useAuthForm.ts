import { useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import type { EmailCredentials } from './contracts';
import { validateAuthForm, type AuthFormErrors, type AuthFormMode, type AuthFormValues } from './formValidation';

export type AuthDraft = Pick<AuthFormValues, 'displayName' | 'email'> & { mode: AuthFormMode };
export interface AuthFormProps {
  draft: AuthDraft;
  setDraft: Dispatch<SetStateAction<AuthDraft>>;
  actionsDisabled: boolean;
  onLogin?: (credentials: EmailCredentials) => Promise<void>;
}

export function useAuthForm({ draft, setDraft, actionsDisabled, onLogin }: AuthFormProps) {
  const [errors, setErrors] = useState<AuthFormErrors>({});
  const [notice, setNotice] = useState('');
  const { mode } = draft;

  function change(field: keyof AuthFormValues, value: string) {
    if (field !== 'password') setDraft(current => ({ ...current, [field]: value }));
    setErrors(current => ({ ...current, [field]: undefined }));
    setNotice('');
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (actionsDisabled) return;

    // Password managers can fill inputs without firing React's change events.
    const fields = event.currentTarget.elements;
    function input(name: keyof typeof errors) {
      const element = fields.namedItem(name);
      return element instanceof HTMLInputElement ? element : undefined;
    }
    const emailInput = input('email');
    const passwordInput = input('password');
    if (!emailInput || !passwordInput) return;
    const email = emailInput.value;
    const password = passwordInput.value;
    const displayName = input('displayName')?.value ?? '';
    setDraft({ mode, email, displayName });
    const nextErrors: typeof errors = validateAuthForm(mode, { displayName, email, password }, emailInput.validity.typeMismatch);
    setErrors(nextErrors);
    setNotice('');
    const firstInvalid = (['displayName', 'email', 'password'] as const).find(field => nextErrors[field]);

    if (firstInvalid) {
      input(firstInvalid)?.focus();
      return;
    }

    if (mode === 'login' && onLogin) {
      passwordInput.value = '';
      void onLogin({ email, password });
      return;
    }

    setNotice(mode === 'login' ? 'ログイン機能は準備中です。' : '登録機能は準備中です。');
  }

  return { errors, notice, change, submit, setNotice };
}
