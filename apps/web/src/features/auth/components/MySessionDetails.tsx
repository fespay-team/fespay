import type { MySession } from '../mySession';

const accountLabels: Record<MySession['accountStatus'], string> = {
  ACTIVE: '有効',
  LOCKED: '利用停止中',
  DELETION_PENDING: '退会手続き中',
};

const japanTime = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  dateStyle: 'medium',
  timeStyle: 'medium',
});

function SessionTime({ value }: { value: string }) {
  return <time dateTime={value}>{japanTime.format(new Date(value))}</time>;
}

export function MySessionDetails({ session }: { session: MySession }) {
  return (
    <>
      <section className="auth-details" aria-labelledby="account-details">
        <h2 id="account-details">本人情報</h2>
        <dl>
          <dt>表示名</dt><dd>{session.displayName}</dd>
          <dt>メールアドレス</dt><dd>{session.email}</dd>
          <dt>メール確認</dt><dd>{session.emailVerified ? '確認済み' : '未確認'}</dd>
          <dt>アカウントの状態</dt><dd>{accountLabels[session.accountStatus]}</dd>
        </dl>
      </section>
      <section className="auth-details" aria-labelledby="session-details">
        <h2 id="session-details">現在のセッション</h2>
        <p>時刻は日本時間です。</p>
        <dl>
          <dt>操作がない場合の有効期限</dt><dd><SessionTime value={session.idleExpiresAt} /></dd>
          <dt>操作の有無にかかわらない最終期限</dt><dd><SessionTime value={session.absoluteExpiresAt} /></dd>
          <dt>最終確認日時</dt><dd><SessionTime value={session.checkedAt} /></dd>
        </dl>
      </section>
    </>
  );
}
