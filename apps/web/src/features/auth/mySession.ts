import { hasOnlyKeys, invalidResponse, isUtc, isUuid } from './responseChecks';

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

  return { displayName: display_name, email, emailVerified: email_verified, accountStatus: status } as const;
}

/** Compare validated UTC strings without truncating fractional seconds to milliseconds. */
function utcSortKey(value: string): string {
  const fraction = value.slice(20, -1).replace(/0+$/, '');
  return value.slice(0, 19) + fraction;
}

export function parseMySession(value: unknown): MySession {
  if (!hasOnlyKeys(value, sessionKeys) || !isUuid(value.session_id)) return invalidResponse();
  const { checked_at, idle_expires_at, absolute_expires_at, business_mfa_expires_at, privileged_mfa_verified_at } = value;
  if (
    !isUtc(checked_at) || !isUtc(idle_expires_at) || !isUtc(absolute_expires_at)
    || utcSortKey(idle_expires_at) > utcSortKey(absolute_expires_at)
    || (business_mfa_expires_at !== null && !isUtc(business_mfa_expires_at))
    || (privileged_mfa_verified_at !== null && !isUtc(privileged_mfa_verified_at))
  ) return invalidResponse();

  return {
    ...readAccount(value.account),
    idleExpiresAt: idle_expires_at,
    absoluteExpiresAt: absolute_expires_at,
    checkedAt: checked_at,
  };
}
