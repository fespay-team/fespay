/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import { AuthApp } from './features/auth/AuthApp';
import { readVerificationLink } from './features/auth/verificationLink';
import { resendPath } from './features/auth/components/ResendEmail';

const root = document.getElementById('root');
if (!root) throw new Error('root element is missing');
const termsUrl = import.meta.env.VITE_REGISTRATION_TERMS_URL;
const verification = readVerificationLink(window.location, window.history);
createRoot(root).render(
  <StrictMode>
    <AuthApp termsUrl={termsUrl} verification={verification} resend={window.location.pathname === resendPath} />
  </StrictMode>,
);
