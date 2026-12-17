import type { MySession, SessionIdentity } from './mySession';

/** Subset of the adopted getAuthContext contract; never persist this object. */
export interface LoginChallenge {
  challenge_id: string;
  methods: ('TOTP' | 'RECOVERY_CODE')[];
  expires_at: string;
}

interface ContextBase {
  csrf_token: string;
  expires_at: string;
  checked_at: string;
}

export type AuthContext = ContextBase & (
  | { authentication_stage: 'ANONYMOUS'; authenticated: false }
  | { authentication_stage: 'AUTHENTICATED'; authenticated: true }
  | { authentication_stage: 'LOGIN_CHALLENGE'; authenticated: false; login_challenge: LoginChallenge }
);

export type AuthIssueKind = 'network' | 'timeout' | 'context_unauthorized' | 'unauthorized' | 'forbidden'
  | 'rate_limited' | 'unavailable' | 'invalid_response' | 'challenge_expired'
  | 'invalid_credentials' | 'login_forbidden' | 'login_context_invalid' | 'login_input_invalid'
  | 'login_unknown' | 'login_changed' | 'logout_unknown' | 'logout_unconfirmed' | 'logout_changed'
  | 'reset_input_invalid' | 'reset_unknown' | 'reset_request_unknown'
  | 'terms_changed' | 'update_required' | 'email_input_invalid' | 'email_context_invalid'
  | 'registration_input_invalid' | 'email_format_invalid' | 'email_too_large'
  | 'link_invalid' | 'link_expired' | 'link_used' | 'verification_unknown' | 'email_request_unknown';

export interface AuthIssue {
  kind: AuthIssueKind;
  title: string;
  message: string;
  /** Deadline on performance.now()'s timeline, not a date. */
  retryAt?: number;
}

export type AuthState =
  | { status: 'loading' | 'stale'; checkingAnonymous?: true }
  | { status: 'signing-in' }
  | { status: 'signing-out' }
  | { status: 'submitting-email'; action: EmailAction['kind'] }
  | { status: 'email-complete'; action: EmailAction['kind']; completedAt: number }
  | { status: 'session-loading'; expiresAt: number }
  | { status: 'error'; issue: AuthIssue; hadActiveContext?: true }
  | {
      status: 'ready';
      context: Extract<AuthContext, { authenticated: false }>;
      expiresAt: number;
      challengeExpiresAt?: number;
      session?: never;
      loginRequired?: true;
    }
  | {
      status: 'ready';
      context: Extract<AuthContext, { authenticated: true }>;
      expiresAt: number;
      session: MySession;
      challengeExpiresAt?: never;
    };

export interface EmailCredentials {
  email: string;
  password: string;
}

/** Match follow-up reads, including retries. Never added to a session snapshot. */
export type LoginResult =
  | { stage: 'AUTHENTICATED'; identity: SessionIdentity }
  | { stage: 'LOGIN_CHALLENGE'; challengeId: string };

/** After a logout attempt a context check must not fetch a possibly different profile. */
export type ExpectedAuth = LoginResult | { stage: 'ANONYMOUS'; logoutConfirmed: boolean };

export type EmailLogin = (
  credentials: EmailCredentials, csrfToken: string, signal: AbortSignal,
) => Promise<LoginResult>;

export type EmailAction =
  | { kind: 'register'; termsVersion: string; displayName: string; email: string; password: string; accepted: boolean }
  | { kind: 'resend'; email: string }
  | { kind: 'verify'; token: string }
  | { kind: 'request-reset'; email: string }
  | { kind: 'reset'; token: string; newPassword: string };

export interface AuthAdapter {
  /** The adapter validates the wire response before resolving either read. */
  getContext(signal: AbortSignal): Promise<AuthContext>;
  getMySession(signal: AbortSignal, expected?: SessionIdentity): Promise<MySession>;
  loginEmail?: EmailLogin;
  logout?: (csrfToken: string, signal: AbortSignal) => Promise<void>;
  submitEmail?: (action: EmailAction, csrfToken: string, signal: AbortSignal) => Promise<void>;
}
