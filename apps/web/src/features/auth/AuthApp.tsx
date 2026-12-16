import { createAuthAdapter } from './api';
import type { AuthAdapter } from './contracts';
import { formViewFor } from './formRecovery';
import { useAuth } from './useAuth';
import { AccountForms } from './AccountForms';
import { AuthLayout } from './components/AuthLayout';
import { AuthStatus } from './components/AuthStatus';
import './auth.css';

const liveAdapter = createAuthAdapter();

export function AuthApp({ adapter = liveAdapter }: { adapter?: AuthAdapter }) {
  const { state, refresh, login } = useAuth(adapter);
  const view = formViewFor(state);

  return (
    <AuthLayout>
      <AuthStatus state={state} retry={refresh} hasForm={view === 'editing' || view === 'checking'} />
      {view !== 'discard' && (
        <AccountForms
          view={view}
          onLogin={adapter.loginEmail ? login : undefined}
          recheck={state.status === 'stale' ? refresh : undefined}
          loginRequired={state.status === 'ready' && !state.session && state.loginRequired}
        />
      )}
    </AuthLayout>
  );
}
