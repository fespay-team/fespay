import type { InputHTMLAttributes, Ref } from 'react';

export interface AuthFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  ref?: Ref<HTMLInputElement>;
}

export function AuthField({ id, label, hint, error, className, ref, 'aria-describedby': describedBy, ...inputProps }: AuthFieldProps) {
  const descriptionIds = [describedBy, hint ? `${id}-hint` : undefined, error ? `${id}-error` : undefined]
    .filter(Boolean).join(' ') || undefined;

  return <div className="auth-field">
    <label htmlFor={id}>{label}{inputProps.required && <span className="auth-required">必須</span>}</label>
    <input {...inputProps} ref={ref} id={id} className={['auth-input', className].filter(Boolean).join(' ')}
      aria-describedby={descriptionIds} aria-invalid={error ? true : inputProps['aria-invalid']} />
    {hint && <p id={`${id}-hint`} className="auth-field-hint">{hint}</p>}
    {error && <p id={`${id}-error`} className="auth-field-error">{error}</p>}
  </div>;
}
