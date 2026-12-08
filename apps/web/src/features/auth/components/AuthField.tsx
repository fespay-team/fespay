import type { ComponentPropsWithRef, ReactNode } from 'react';

export interface AuthFieldProps extends ComponentPropsWithRef<'input'> {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  endAdornment?: ReactNode;
}

export function AuthField({
  id, label, hint, error, endAdornment, className,
  'aria-describedby': describedBy, ...inputProps
}: AuthFieldProps) {
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const descriptionIds = [describedBy, hintId, errorId].filter(Boolean).join(' ');

  return (
    <div className="auth-field">
      <label htmlFor={id}>{label}</label>
      <div className={endAdornment ? 'auth-input-wrap auth-input-wrap--action' : 'auth-input-wrap'}>
        <input
          {...inputProps}
          id={id}
          className={['auth-input', className].filter(Boolean).join(' ')}
          aria-describedby={descriptionIds || undefined}
          aria-invalid={error ? true : inputProps['aria-invalid']}
        />
        {endAdornment}
      </div>
      {hint && <p id={hintId} className="auth-field-hint">{hint}</p>}
      {error && <p id={errorId} className="auth-field-error">{error}</p>}
    </div>
  );
}
