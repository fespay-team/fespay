import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import { AuthApp } from './features/auth/AuthApp';

const root = document.getElementById('root');
if (!root) throw new Error('root element is missing');
createRoot(root).render(<StrictMode><AuthApp /></StrictMode>);
