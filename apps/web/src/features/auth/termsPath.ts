export const termsBase = '/terms/registration/';

export function isTermsVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
}

export function termsLink(value?: string) {
  if (value?.startsWith(termsBase) && isTermsVersion(value.slice(termsBase.length))) return value;
}
