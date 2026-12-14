export type AuthFormMode = 'login' | 'register';
export type AuthFormValues = { displayName: string; email: string; password: string };
export type AuthFormErrors = Partial<Record<keyof AuthFormValues, string>>;

// Match the API's z.email() for new input. Existing account data is read separately.
const emailPattern = /^(?:[a-z0-9_'+-]+\.)*[a-z0-9_'+-]*[a-z0-9_+-]@(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/i;

export function emailError(email: string, typeMismatch = false) {
  if (!email) return 'メールアドレスを入力してください。';
  if (Array.from(email).length > 254) return 'メールアドレスは254文字以内で入力してください。';
  if (typeMismatch || !emailPattern.test(email)) return 'メールアドレスの形式を確認してください。';
}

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
  const invalidEmail = emailError(values.email, emailTypeMismatch);
  if (invalidEmail) errors.email = invalidEmail;

  const passwordLength = Array.from(values.password).length;
  if (passwordLength === 0) errors.password = 'パスワードを入力してください。';
  else if (passwordLength < 15 || passwordLength > 128) errors.password = 'パスワードは15〜128文字で入力してください。';
  else if (mode === 'register' && /^(.)\1+$/su.test(values.password)) {
    errors.password = '同じ文字の繰り返しは使えません。異なる文字を組み合わせてください。';
  }
  return errors;
}
