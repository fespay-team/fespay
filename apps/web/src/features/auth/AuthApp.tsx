import { createAuthAdapter } from './api';
import type { AuthAdapter } from './contracts';
import { formViewFor } from './formRecovery';
import { useAuth } from './useAuth';
import { AuthFormPreview } from './AuthFormPreview';
import { AuthLayout } from './components/AuthLayout';
import { AuthStatus } from './components/AuthStatus';
import './auth.css';

const liveAdapter = createAuthAdapter();

export function AuthApp({ adapter = liveAdapter }: { adapter?: AuthAdapter }) {
  const { state, refresh } = useAuth(adapter);
  const view = formViewFor(state);

  return (
    <AuthLayout>
      <AuthStatus state={state} retry={refresh} hasForm={view === 'editing' || view === 'checking'} />
      {view !== 'discard' && (
        <AuthFormPreview
          view={view}
          recheck={state.status === 'stale' ? refresh : undefined}
          loginRequired={state.status === 'ready' && !state.session && state.loginRequired}
        />
      )}
    </AuthLayout>
  );
}
