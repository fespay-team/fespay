import { authIssue, AuthRequestError } from './authIssues';
import { hasOnlyKeys, invalidResponse, isUuid } from './responseChecks';
import { isBeforeUtc, isUtc } from './utcTime';

export interface SessionIdentity {
  sessionId: string;
  accountId: string;
}

/** Only fields shown on U01 or used to expire its display. */
export interface MySession {
  displayName: string;
  email: string;
  emailVerified: boolean;
  accountStatus: 'ACTIVE' | 'LOCKED' | 'DELETION_PENDING';
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  checkedAt: string;
}

const sessionKeys = [
  'session_id', 'account', 'idle_expires_at', 'absolute_expires_at',
  'business_mfa_expires_at', 'privileged_mfa_verified_at', 'checked_at',
];
const accountKeys = ['account_id', 'display_name', 'email', 'email_verified', 'status', 'version'];

const controlCharacter = /[\u0000-\u001f\u007f]/u;
const emailAtom = /^[a-z\d!#$%&'*+/=?^_`{|}~-]+$/i;
const quotedLocalPart = /^"(?:[^"\\]|\\.)*"$/u;
const domainLabel = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;

function isDisplayName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
    && [...value].length <= 40 && !controlCharacter.test(value);
}

function isEmail(value: unknown): value is string {
  if (typeof value !== 'string' || [...value].length > 254 || controlCharacter.test(value)) return false;
  const at = value.lastIndexOf('@');
  if (at < 1) return false;
  const localPart = value.slice(0, at);
  const validLocal = localPart.split('.').every(atom => emailAtom.test(atom)) || quotedLocalPart.test(localPart);
  return validLocal && value.slice(at + 1).split('.').every(label => domainLabel.test(label));
}

function readAccount(account: unknown) {
  if (!hasOnlyKeys(account, accountKeys) || !isUuid(account.account_id)) return invalidResponse();
  const { display_name, email, email_verified, status, version } = account;
  if (
    !isDisplayName(display_name) || !isEmail(email)
    || typeof email_verified !== 'boolean'
    || (status !== 'ACTIVE' && status !== 'LOCKED' && status !== 'DELETION_PENDING')
    || typeof version !== 'string' || !/^[1-9][0-9]*$/.test(version)
  ) return invalidResponse();

  return { accountId: account.account_id, displayName: display_name, email, emailVerified: email_verified, accountStatus: status } as const;
}

export function readSession(value: unknown): { identity: SessionIdentity; details: MySession } {
  if (!hasOnlyKeys(value, sessionKeys) || !isUuid(value.session_id)) return invalidResponse();
  const { checked_at, idle_expires_at, absolute_expires_at, business_mfa_expires_at, privileged_mfa_verified_at } = value;
  if (
    !isUtc(checked_at) || !isUtc(idle_expires_at) || !isUtc(absolute_expires_at)
    || isBeforeUtc(absolute_expires_at, idle_expires_at)
    || (business_mfa_expires_at !== null && !isUtc(business_mfa_expires_at))
    || (privileged_mfa_verified_at !== null && !isUtc(privileged_mfa_verified_at))
  ) return invalidResponse();

  const { accountId, ...account } = readAccount(value.account);
  return {
    identity: { sessionId: value.session_id, accountId },
    details: { ...account, idleExpiresAt: idle_expires_at, absoluteExpiresAt: absolute_expires_at, checkedAt: checked_at },
  };
}

export function parseMySession(value: unknown, expected?: SessionIdentity): MySession {
  const { identity, details } = readSession(value);
  if (expected && (identity.sessionId !== expected.sessionId || identity.accountId !== expected.accountId)) {
    throw new AuthRequestError(authIssue('login_changed'));
  }
  return details;
}
