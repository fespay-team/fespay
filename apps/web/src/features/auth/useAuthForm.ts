import { useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import type { EmailCredentials } from './contracts';
import { focusInvalidField } from './formRecovery';
import type { Registration } from './registration';
import { useRegistrationTerms } from './useRegistrationTerms';
import { validateAuthForm, type AuthFormErrors, type AuthFormMode, type AuthFormValues } from './formValidation';

export type AuthDraft = Pick<AuthFormValues, 'displayName' | 'email'> & { mode: AuthFormMode };
export interface AuthFormProps {
  draft: AuthDraft;
  setDraft: Dispatch<SetStateAction<AuthDraft>>;
  actionsDisabled: boolean;
  canResetPassword?: boolean;
  onLogin?: (credentials: EmailCredentials) => Promise<void>;
  registration?: Registration;
}

export function useAuthForm({ draft, setDraft, actionsDisabled, onLogin, registration }: AuthFormProps) {
  const [errors, setErrors] = useState<AuthFormErrors & { accepted?: string }>({});
  const [notice, setNotice] = useState('');
  const { mode } = draft;
  const terms = useRegistrationTerms(registration);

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
    if (registration && !input('accepted')?.checked) {
      nextErrors.accepted = '利用規約を確認して同意してください。';
    }
    setNotice('');
    const firstInvalid = (['displayName', 'email', 'password', 'accepted'] as const).find(field => nextErrors[field]);

    if (firstInvalid) {
      focusInvalidField(input(firstInvalid), () => setErrors(nextErrors));
      return;
    }
    setErrors({});

    if (mode === 'login' && onLogin) {
      passwordInput.value = '';
      void onLogin({ email, password });
      return;
    }

    if (mode === 'register' && registration) {
      if (registration.policy !== 'available' || terms.state.status !== 'ready') return;
      passwordInput.value = '';
      void terms.confirm()?.then(termsVersion => {
        if (!termsVersion || !passwordInput.isConnected || document.visibilityState !== 'visible') return;
        void registration.submit({ kind: 'register', displayName, email, password, termsVersion, accepted: true });
      });
      return;
    }

    setNotice(mode === 'login' ? 'ログイン機能は準備中です。' : '登録機能は準備中です。');
  }

  function clearConsentError() {
    setErrors(current => ({ ...current, accepted: undefined }));
  }
  return { errors, notice, change, submit, setNotice, clearConsentError, terms };
}
