export interface VerificationLink {
  readonly hadToken: boolean;
  read: () => string | undefined;
  clear: () => void;
}

export function isVerificationToken(value: string | null): value is string {
  return value !== null && value.length > 0 && value.length <= 1024;
}

export const forgotPasswordPath = '/auth/forgot-password';
export const resetPasswordPath = '/auth/reset-password';

// Read once before React mounts. A remount or a skip-link click must not replace the token.
export function readVerificationLink(
  location: Pick<Location, 'pathname' | 'hash' | 'search'>, history: Pick<History, 'replaceState'>,
  path: '/auth/verify-email' | typeof resetPasswordPath = '/auth/verify-email',
) {
  if (location.pathname !== path) return;
  const values = new URLSearchParams(location.hash.slice(1));
  const candidate = values.get('token');
  let token = !location.search && values.size === 1 && isVerificationToken(candidate)
    ? candidate : undefined;
  // Strip secrets before mounting. Returning to / also makes the next emailed link
  // a fresh navigation instead of a hash change that would leave the old token in use.
  history.replaceState(null, '', '/');
  return {
    hadToken: Boolean(token),
    read: () => token,
    clear: () => { token = undefined; },
  } satisfies VerificationLink;
}
