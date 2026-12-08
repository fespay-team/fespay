import type { ReactNode } from 'react';

const logoUrl = new URL('../../management/assets/fespay-icon.png', import.meta.url).href;

export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="auth-shell">
      <a className="auth-skip-link" href="#auth-content">本文へ移動</a>
      <header className="auth-header">
        <div className="auth-header-inner">
          <div className="auth-brand">
            <img src={logoUrl} alt="" width="32" height="32" />
            <span>FesPay</span>
          </div>
          <svg className="auth-lock" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="6" y="10" width="12" height="11" rx="2" />
            <path d="M9 10V6a3 3 0 0 1 6 0v4" />
          </svg>
        </div>
      </header>
      <main id="auth-content" className="auth-content" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
