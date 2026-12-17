import { useRef } from 'react';
import { createAuthAdapter } from './api';
import type { AuthAdapter } from './contracts';
import { formViewFor } from './formRecovery';
import { useAuth } from './useAuth';
import { termsLink, useRegistrationPolicy, type TermsEdition } from './registration';
import { AccountForms } from './AccountForms';
import { AuthLayout } from './components/AuthLayout';
import { AuthStatus } from './components/AuthStatus';
import { VerifyEmail } from './components/VerifyEmail';
import { ResendEmail } from './components/ResendEmail';
import type { VerificationLink } from './verificationLink';
import './auth.css';

const liveAdapter = createAuthAdapter();

interface Props {
  adapter?: AuthAdapter;
  termsUrl?: string;
  verification?: VerificationLink;
  resend?: boolean;
}

export function AuthApp({ adapter = liveAdapter, termsUrl, verification, resend }: Props) {
  const { state, draftKey, refresh, login, submitEmail, rejectedTermsVersion } = useAuth(adapter, verification?.clear);
  // Changing forms must reset consent, but never allow an older or replaced edition.
  const verifiedTerms = useRef<TermsEdition | undefined>(undefined);
  const url = termsLink(termsUrl);
  const policy = useRegistrationPolicy(
    Boolean(url && adapter.submitEmail && !verification && !resend),
    state.status === 'error' && state.issue.kind === 'update_required',
  );
  const view = formViewFor(state);

  if (verification && adapter.submitEmail) {
    return (
      <AuthLayout>
        <VerifyEmail link={verification} state={state} refresh={refresh}
          verify={token => void submitEmail({ kind: 'verify', token })} />
      </AuthLayout>
    );
  }

  function form() {
    if (view === 'discard') return null;
    const recheck = state.status === 'stale' ? refresh : undefined;
    if (resend && adapter.submitEmail) {
      return <ResendEmail key={draftKey} view={view} recheck={recheck} resend={email => void submitEmail({ kind: 'resend', email })} />;
    }
    return (
      <AccountForms
        key={draftKey}
        view={view}
        onLogin={adapter.loginEmail ? login : undefined}
        registration={url && adapter.submitEmail ? {
          termsUrl: url, verifiedTerms, policy, submit: submitEmail, rejectedVersion: rejectedTermsVersion,
        } : undefined}
        recheck={recheck}
        loginRequired={state.status === 'ready' && !state.session && state.loginRequired}
      />
    );
  }

  return (
    <AuthLayout>
      <AuthStatus state={state} retry={refresh} hasForm={view === 'editing' || view === 'checking'} />
      {form()}
    </AuthLayout>
  );
}
