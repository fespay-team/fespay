import type { AuthIssue, AuthIssueKind, EmailAction } from './contracts';

const issueText: Record<AuthIssueKind, [string, string]> = {
  network: [
    '通信できませんでした',
    '接続を確認して、もう一度お試しください。',
  ],
  timeout: [
    '確認に時間がかかっています',
    '接続を確認して、もう一度お試しください。',
  ],
  context_unauthorized: [
    'ログイン状態を確認できませんでした',
    'もう一度お試しください。繰り返す場合は運営へお問い合わせください。',
  ],
  unauthorized: [
    '現在のログインでは本人情報を表示できません',
    'ログイン状態を確認し、必要な場合はログイン画面に戻ります。',
  ],
  forbidden: [
    '認証情報を利用できません',
    'アカウントの状態を確認してください。解決しない場合は運営へお問い合わせください。',
  ],
  rate_limited: [
    '少し時間をおいてお試しください',
    '確認の回数が上限に達しました。待ち時間が終わると再確認できます。',
  ],
  unavailable: [
    'ただいま確認できません',
    '時間をおいて、もう一度お試しください。',
  ],
  invalid_response: [
    '認証状態を読み取れませんでした',
    '認証状態を再確認してください。解決しない場合は運営へお問い合わせください。',
  ],
  challenge_expired: [
    '追加認証の有効期限が切れました',
    '認証状態を再確認して、ログインをやり直してください。',
  ],
  invalid_credentials: [
    'ログインできませんでした',
    'メールアドレスとパスワードを確認してください。',
  ],
  login_forbidden: [
    'このアカウントではログインできません',
    'メールアドレスの確認がお済みかお確かめください。解決しない場合は運営へお問い合わせください。',
  ],
  login_context_invalid: [
    'ログインの準備をやり直してください',
    '認証状態を再確認してください。',
  ],
  login_input_invalid: [
    '入力内容を確認してください',
    'メールアドレスの形式とパスワードの入力条件を確認してください。',
  ],
  login_unknown: [
    'ログイン結果を確認できませんでした',
    'パスワードは再送せず、まず現在の認証状態を確認してください。',
  ],
  terms_changed: ['利用規約が更新されました', '画面を更新し、最新の規約をご確認のうえ、もう一度同意してください。'],
  update_required: ['画面の更新が必要です', '画面を更新してから、もう一度お試しください。'],
  email_input_invalid: [
    '入力内容を確認してください',
    'メールアドレスの形式を確認してください。登録時は推測されにくいパスワードをお使いください。',
  ],
  email_context_invalid: ['認証状態が変わりました', '認証状態を確認してから、もう一度お試しください。'],
  link_invalid: ['確認リンクが無効です', '確認メールを開き、リンクをもう一度確認してください。'],
  link_expired: ['確認リンクの期限が切れました', '確認メールを再送し、新しいリンクを開いてください。'],
  link_used: ['この確認リンクは使用済みです', '確認がお済みの場合はログインしてください。'],
  verification_unknown: ['確認結果を取得できませんでした', 'ログインをお試しください。未確認の場合は確認メールを再送できます。'],
  email_request_unknown: ['受付結果を確認できませんでした', 'まず確認メールが届いているかご確認ください。'],
};

export function authIssue(kind: AuthIssueKind, retryAt?: number): AuthIssue {
  const [title, message] = issueText[kind];
  return { kind, title, message, ...(retryAt === undefined ? {} : { retryAt }) };
}

export function unknownEmailOutcome(action: EmailAction['kind'] | 'login') {
  if (action === 'login') return authIssue('login_unknown');
  return authIssue(action === 'verify' ? 'verification_unknown' : 'email_request_unknown');
}

export class AuthRequestError extends Error {
  constructor(public readonly issue: AuthIssue) {
    super(issue.kind);
    this.name = 'AuthRequestError';
  }
}

export type AuthRead = 'context' | 'session';

export function needsLoginAction(kind: AuthIssueKind): boolean {
  return kind === 'unauthorized' || kind === 'challenge_expired';
}

export function authResponseIssue(read: AuthRead, status: number, retryAfter: string | null): AuthIssue {
  if (status === 401) return authIssue(read === 'context' ? 'context_unauthorized' : 'unauthorized');
  if (status === 403) return authIssue('forbidden');
  if (status === 429) return rateLimitIssue(retryAfter);
  return authIssue('unavailable');
}

export function rateLimitIssue(retryAfter: string | null): AuthIssue {
  const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 30;
  const now = performance.now();
  // A valid but unrepresentably long wait must never become a short fallback.
  const maxSeconds = Math.floor((Number.MAX_SAFE_INTEGER - now) / 1000);
  const deadline = seconds <= maxSeconds ? now + Math.max(1, seconds) * 1000 : Infinity;
  return authIssue('rate_limited', deadline);
}
