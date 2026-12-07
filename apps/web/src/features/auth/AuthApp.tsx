import { useRef } from 'react';
import { createAuthAdapter } from './api';
import type { AuthAdapter } from './contracts';
import { useAuth } from './useAuth';
import { AuthFormPreview } from './AuthFormPreview';
import { AuthLayout } from './components/AuthLayout';
import { AuthStatus } from './components/AuthStatus';
import './auth.css';

const liveAdapter = createAuthAdapter();

export function AuthApp({ adapter = liveAdapter }: { adapter?: AuthAdapter }) {
  const { state, refresh } = useAuth(adapter);
  const showForm = useRef(false);

  // Keep anonymous input mounted during revalidation, without retaining a valid context.
  if (state.status === 'ready') {
    showForm.current = state.context.authentication_stage === 'ANONYMOUS';
  } else if (state.status === 'error') {
    showForm.current = false;
  }

  return (
    <AuthLayout>
      <AuthStatus state={state} retry={refresh} hasForm={showForm.current} />
      {showForm.current && <AuthFormPreview disabled={state.status !== 'ready'} />}
    </AuthLayout>
  );
}
