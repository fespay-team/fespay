import type { AuthContext, LoginChallenge } from './contracts';
import { hasOnlyKeys, invalidResponse, isUtc, isUuid } from './responseChecks';

const contextKeys = [
  'csrf_token', 'expires_at', 'checked_at',
  'authenticated', 'authentication_stage', 'login_challenge',
];
const challengeKeys = ['challenge_id', 'methods', 'expires_at'];

function isLoginChallenge(value: unknown): value is LoginChallenge {
  return hasOnlyKeys(value, challengeKeys)
    && isUuid(value.challenge_id)
    && isUtc(value.expires_at)
    && Array.isArray(value.methods)
    && value.methods.length >= 1
    && value.methods.length <= 2
    && new Set(value.methods).size === value.methods.length
    && value.methods.every(method => method === 'TOTP' || method === 'RECOVERY_CODE');
}

export function parseAuthContext(value: unknown): AuthContext {
  if (
    !hasOnlyKeys(value, contextKeys)
    || typeof value.csrf_token !== 'string'
    || value.csrf_token.length < 1
    || value.csrf_token.length > 1024
    || !isUtc(value.expires_at)
    || !isUtc(value.checked_at)
    || Date.parse(value.expires_at) <= Date.parse(value.checked_at)
  ) {
    return invalidResponse();
  }

  const stage = value.authentication_stage;
  if (stage !== 'ANONYMOUS' && stage !== 'LOGIN_CHALLENGE' && stage !== 'AUTHENTICATED') {
    return invalidResponse();
  }
  if (value.authenticated !== (stage === 'AUTHENTICATED')) return invalidResponse();

  if (stage === 'LOGIN_CHALLENGE') {
    if (!isLoginChallenge(value.login_challenge)) return invalidResponse();
  } else if ('login_challenge' in value) {
    return invalidResponse();
  }
  return value as unknown as AuthContext;
}
