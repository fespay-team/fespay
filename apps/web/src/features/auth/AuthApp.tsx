import { createAuthAdapter } from './api';
import type { AuthAdapter } from './contracts';
import { formViewFor } from './formRecovery';
import { useAuth } from './useAuth';
import { termsLink, useRegistrationPolicy } from './registration';
import { AccountForms } from './AccountForms';
import { AuthLayout } from './components/AuthLayout';
import { AuthStatus } from './components/AuthStatus';
import { VerifyEmail } from './components/VerifyEmail';
import type { VerificationLink } from './verificationLink';
import './auth.css';

const liveAdapter = createAuthAdapter();

interface Props {
  adapter?: AuthAdapter;
  termsUrl?: string;
  verification?: VerificationLink;
}

export function AuthApp({ adapter = liveAdapter, termsUrl, verification }: Props) {
  const { state, refresh, login, submitEmail } = useAuth(adapter);
  const url = termsLink(termsUrl);
  const policy = useRegistrationPolicy(Boolean(url && adapter.submitEmail && !verification));
  const view = formViewFor(state);

  if (verification && adapter.submitEmail) {
    return (
      <AuthLayout>
        <VerifyEmail link={verification} state={state} refresh={refresh}
          verify={token => void submitEmail({ kind: 'verify', token })} />
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <AuthStatus state={state} retry={refresh} hasForm={view === 'editing' || view === 'checking'} />
      {view !== 'discard' && (
        <AccountForms
          view={view}
          onLogin={adapter.loginEmail ? login : undefined}
          registration={url && adapter.submitEmail ? { termsUrl: url, policy, submit: submitEmail } : undefined}
          recheck={state.status === 'stale' ? refresh : undefined}
          loginRequired={state.status === 'ready' && !state.session && state.loginRequired}
        />
      )}
    </AuthLayout>
  );
}
