import type { AuthContext, LoginChallenge } from './contracts';
import { hasOnlyKeys, invalidResponse, isUuid } from './responseChecks';
import { isBeforeUtc, isUtc } from './utcTime';

const contextKeys = [
  'csrf_token', 'expires_at', 'checked_at',
  'authenticated', 'authentication_stage', 'login_challenge',
];
const challengeKeys = ['challenge_id', 'methods', 'expires_at'];

export function isLoginChallenge(value: unknown): value is LoginChallenge {
  return hasOnlyKeys(value, challengeKeys)
    && isUuid(value.challenge_id)
    && isUtc(value.expires_at)
    && Array.isArray(value.methods)
    && value.methods.length >= 1
    && value.methods.length <= 2
    && new Set(value.methods).size === value.methods.length
    && value.methods.every(method => method === 'TOTP' || method === 'RECOVERY_CODE');
}

function isAuthContext(value: unknown): value is AuthContext {
  if (
    !hasOnlyKeys(value, contextKeys)
    || typeof value.csrf_token !== 'string'
    || value.csrf_token.length < 1
    || [...value.csrf_token].length > 1024
    || !isUtc(value.expires_at)
    || !isUtc(value.checked_at)
    || !isBeforeUtc(value.checked_at, value.expires_at)
  ) {
    return false;
  }

  switch (value.authentication_stage) {
    case 'LOGIN_CHALLENGE':
      return value.authenticated === false && isLoginChallenge(value.login_challenge);
    case 'ANONYMOUS':
    case 'AUTHENTICATED':
      return value.authenticated === (value.authentication_stage === 'AUTHENTICATED')
        && !('login_challenge' in value);
    default:
      return false;
  }
}

export function parseAuthContext(value: unknown): AuthContext {
  return isAuthContext(value) ? value : invalidResponse();
}
