/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import { AuthApp } from './features/auth/AuthApp';
import { forgotPasswordPath, readVerificationLink, resetPasswordPath } from './features/auth/verificationLink';
import { resendPath } from './features/auth/components/ResendEmail';

const root = document.getElementById('root');
if (!root) throw new Error('root element is missing');
const termsUrl = import.meta.env.VITE_REGISTRATION_TERMS_URL;
const verification = readVerificationLink(window.location, window.history);
const recovery = window.location.pathname === forgotPasswordPath
  ? 'request' : readVerificationLink(window.location, window.history, resetPasswordPath);
createRoot(root).render(
  <StrictMode>
    <AuthApp termsUrl={termsUrl} verification={verification} recovery={recovery}
      resend={window.location.pathname === resendPath} />
  </StrictMode>,
);
