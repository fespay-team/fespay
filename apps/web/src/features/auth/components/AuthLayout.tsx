import type { ReactNode } from 'react';
import '../auth.css';

const fespayIconUrl = new URL('../../management/assets/fespay-icon.png', import.meta.url).href;

export interface AuthLayoutProps {
  children: ReactNode;
  title: string;
  description?: string;
}

export function AuthLayout({ children, title, description }: AuthLayoutProps) {
  return <div className="auth-shell">
    <a className="auth-skip-link" href="#auth-content">本文へ移動</a>
    <header className="auth-header">
      <div className="auth-brand">
        <img src={fespayIconUrl} alt="" width="38" height="42" />
        <span>FesPay</span>
      </div>
      <span className="auth-header-caption">お祭りの時間を、もっと楽しもう。</span>
    </header>
    <main id="auth-content" className="auth-main" tabIndex={-1}>
      <aside className="auth-welcome" aria-label="FesPayへようこそ">
        <div>
          <p className="auth-eyebrow">WELCOME TO FESPAY</p>
          <h2>楽しむ準備は、<br />ここから。</h2>
          <p className="auth-welcome-description">あなたのアカウントで、<br />FesPayをはじめましょう。</p>
        </div>
        <svg className="auth-illustration" viewBox="0 0 360 270" aria-hidden="true" focusable="false">
          <circle cx="185" cy="143" r="101" fill="#e3f3e8" />
          <path d="M35 44 Q180 101 325 44" fill="none" stroke="#6a9879" strokeWidth="2" />
          <path d="m65 55 29 9-20 26z" fill="#a8d6b6" />
          <path d="m122 70 29 4-17 29z" fill="#f5ce75" />
          <path d="m181 75 29-1-13 30z" fill="#75b793" />
          <path d="m241 68 28-7-7 31z" fill="#b8cfec" />
          <g transform="rotate(-8 183 163)">
            <rect x="81" y="102" width="204" height="135" rx="19" fill="#cbdfd1" />
            <rect x="76" y="94" width="204" height="135" rx="19" fill="#fff" stroke="#b7d3c0" strokeWidth="2" />
            <path d="M77 132h202" stroke="#d7e9dd" strokeWidth="2" />
            <rect x="95" y="109" width="64" height="7" rx="3.5" fill="#79a58c" />
            <rect x="97" y="153" width="69" height="8" rx="4" fill="#c2d9ca" />
            <rect x="97" y="175" width="47" height="8" rx="4" fill="#e0ece4" />
            <circle cx="229" cy="174" r="28" fill="#197451" />
            <path d="m217 174 8 8 16-18" stroke="#fff" strokeWidth="4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </g>
          <path d="m46 153 4-9 4 9 9 4-9 4-4 9-4-9-9-4z" fill="#d8ac4f" />
          <circle cx="310" cy="195" r="6" fill="#9fbfdc" />
          <path d="m297 112 7 7m0-7-7 7" stroke="#80ad91" strokeWidth="3" strokeLinecap="round" />
        </svg>
        <p className="auth-welcome-note">はじめての方も、おかえりの方も。</p>
      </aside>
      <section className="auth-content" aria-labelledby="auth-page-title">
        <div className="auth-page-heading">
          <p className="auth-eyebrow">FESPAY ACCOUNT</p>
          <h1 id="auth-page-title">{title}</h1>
          {description && <p className="auth-muted">{description}</p>}
        </div>
        {children}
      </section>
    </main>
    <footer className="auth-footer">FesPay <span aria-hidden="true">·</span> お祭りをもっと身近に</footer>
  </div>;
}
