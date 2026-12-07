export type AuthFormMode = 'login' | 'register';
export type AuthFormValues = { displayName: string; email: string; password: string };
export type AuthFormErrors = Partial<Record<keyof AuthFormValues, string>>;

// OpenAPI DisplayName / Email / Password constraints. Count Unicode code points,
// and preserve the input exactly: passwords must not be trimmed or normalized.
export function validateAuthForm(
  mode: AuthFormMode,
  values: AuthFormValues,
  emailTypeMismatch = false,
): AuthFormErrors {
  const errors: AuthFormErrors = {};
  if (mode === 'register') {
    const nameLength = Array.from(values.displayName).length;
    if (nameLength === 0) errors.displayName = '表示名を入力してください。';
    else if (nameLength > 40) errors.displayName = '表示名は40文字以内で入力してください。';
    else if (/[\u0000-\u001f\u007f]/u.test(values.displayName)) errors.displayName = '表示名に制御文字は使えません。';
  }
  if (!values.email) errors.email = 'メールアドレスを入力してください。';
  else if (Array.from(values.email).length > 254) errors.email = 'メールアドレスは254文字以内で入力してください。';
  else if (emailTypeMismatch || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u.test(values.email)) {
    errors.email = 'メールアドレスの形式を確認してください。';
  }

  const passwordLength = Array.from(values.password).length;
  if (passwordLength === 0) errors.password = 'パスワードを入力してください。';
  else if (passwordLength < 15 || passwordLength > 128) errors.password = 'パスワードは15〜128文字で入力してください。';
  return errors;
}
