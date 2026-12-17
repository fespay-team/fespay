import { useId } from 'react';
import type { Registration } from '../registration';
import type { useRegistrationTerms } from '../useRegistrationTerms';
import { authIssue } from '../authIssues';
import { ReloadNotice, RetryNotice } from './RetryNotice';

interface Props {
  registration: Registration;
  terms: ReturnType<typeof useRegistrationTerms>;
  error?: string;
  onChange: () => void;
}

export function RegistrationTerms({ registration, terms, error, onChange }: Props) {
  const errorId = useId();
  const { policy, rejectedVersion } = registration;
  const { state } = terms;
  return (
    <div className="auth-terms">
      {state.status === 'loading' && <p role="status">利用規約を確認しています。</p>}
      {state.status === 'unavailable' && (
        <>
          <p className="auth-field-error" role="alert">
            {rejectedVersion && '利用規約が更新されました。'}最新の規約を読み込めないため登録できません。
          </p>
          <button type="button" className="auth-link" onClick={terms.retry}>利用規約を再読み込み</button>
        </>
      )}
      {'page' in state && (
        <>
          {state.changed && (
            <>
              <p role="alert">利用規約が更新されました。新しい本文を確認し、再度同意してください。</p>
              <section className="auth-terms-body" tabIndex={0} aria-label="更新された利用規約">
                {state.page.paragraphs.map(({ heading, text }, index) =>
                  heading ? <h2 key={index}>{text}</h2> : <p key={index}>{text}</p>)}
              </section>
            </>
          )}
          <a href={state.page.url} target="_blank" rel="noopener noreferrer">利用規約（第{state.page.version}版）を読む ↗</a>
          <label>
            <input key={state.page.sha256} type="checkbox" name="accepted" required onChange={onChange}
              aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined} />
            利用規約に同意する
          </label>
          {error && <p className="auth-field-error" id={errorId}>{error}</p>}
          {state.status === 'confirming' && <p role="status">同意した版を確認しています。</p>}
        </>
      )}
      {policy === 'checking' && <p role="status">登録の準備をしています。</p>}
      {typeof policy === 'object' && <RetryNotice {...policy} label="登録の準備を再確認" />}
      {policy === 'outdated' && <ReloadNotice issue={authIssue('update_required')} />}
    </div>
  );
}
