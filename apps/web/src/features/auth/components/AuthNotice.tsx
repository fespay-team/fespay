import type { ReactNode } from 'react';

export interface AuthNoticeProps {
  title: string;
  children?: ReactNode;
  kind?: 'info' | 'error' | 'success';
}

export function AuthNotice({ title, children, kind = 'info' }: AuthNoticeProps) {
  return <div className={`auth-notice auth-notice--${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.7" />
      {kind === 'success'
        ? <path d="m7.5 12 3 3 6-6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        : <><path d="M12 10v6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /><circle cx="12" cy="7" r="1" fill="currentColor" /></>}
    </svg>
    <div><p className="auth-notice-title">{title}</p>{children && <div className="auth-notice-description">{children}</div>}</div>
  </div>;
}
