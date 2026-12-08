import type { AuthContext, LoginChallenge } from './contracts';
import { authIssue, AuthRequestError } from './authIssues';

const contextKeys = [
  'csrf_token', 'expires_at', 'checked_at',
  'authenticated', 'authentication_stage', 'login_challenge',
];
const challengeKeys = ['challenge_id', 'methods', 'expires_at'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const utcFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !utcFormat.test(value)) return false;
  const date = new Date(value);
  // Date.parse alone rolls impossible calendar dates into the next month.
  return Number.isFinite(date.getTime())
    && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

function isLoginChallenge(value: unknown): value is LoginChallenge {
  if (!isObject(value)) return false;
  return Object.keys(value).every(key => challengeKeys.includes(key))
    && typeof value.challenge_id === 'string'
    && uuid.test(value.challenge_id)
    && isUtc(value.expires_at)
    && Array.isArray(value.methods)
    && value.methods.length >= 1
    && value.methods.length <= 2
    && new Set(value.methods).size === value.methods.length
    && value.methods.every(method => method === 'TOTP' || method === 'RECOVERY_CODE');
}

function invalidResponse(): never {
  throw new AuthRequestError(authIssue('invalid_response'));
}

export function parseAuthContext(value: unknown): AuthContext {
  if (!isObject(value)) return invalidResponse();
  if (
    Object.keys(value).some(key => !contextKeys.includes(key))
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
