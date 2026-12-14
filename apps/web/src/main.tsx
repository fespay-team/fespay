/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import { AuthApp } from './features/auth/AuthApp';

const root = document.getElementById('root');
if (!root) throw new Error('root element is missing');
const termsUrl = import.meta.env.VITE_REGISTRATION_TERMS_URL;
createRoot(root).render(<StrictMode><AuthApp termsUrl={termsUrl} /></StrictMode>);
