import type { MySession } from '../mySession';

const accountLabels: Record<MySession['accountStatus'], string> = {
  ACTIVE: '有効',
  LOCKED: '利用停止中',
  DELETION_PENDING: '退会手続き中',
};

export function MySessionDetails({ session }: { session: MySession }) {
  return (
    <section className="auth-details" aria-labelledby="account-details">
      <h2 id="account-details">本人情報</h2>
      <dl>
        <dt>表示名</dt><dd>{session.displayName}</dd>
        <dt>メールアドレス</dt><dd>{session.email}</dd>
        <dt>メール確認</dt><dd>{session.emailVerified ? '確認済み' : '未確認'}</dd>
        <dt>アカウントの状態</dt><dd>{accountLabels[session.accountStatus]}</dd>
      </dl>
    </section>
  );
}
