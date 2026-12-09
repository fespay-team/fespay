import { useEffect, useState, useSyncExternalStore } from 'react';
import type { EventGuide } from '../contracts';
import type { ChargeActor } from '../chargeWorkspace';
import { chargeAccessMessage, hasCashPermission, validChargeAmount } from '../chargeModel';
import { formatCheckedAt, formatYen } from '../model';
import { SettingsField } from '../components/SettingsFields';
import { Badge } from '../components/Status';

export function ReceptionChargePage({ event, actor }: { event: EventGuide; actor: ChargeActor }) {
  const controller = actor.controller(event.event_id);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [reason, setReason] = useState(''), [issuing, setIssuing] = useState(false);
  const [qrNow, setQrNow] = useState(() => actor.fixture.serverTime());
  const access = actor.access(), actorId = access.authority.accountId;
  const readMessage = chargeAccessMessage(access, actorId, event.event_id);
  const sendMessage = chargeAccessMessage(access, actorId, event.event_id, true);
  const canRead = !readMessage, waiting = state.retryAt !== undefined;
  const disabled = state.busy || waiting || !!state.storageError || !!sendMessage || state.accessBlocked || state.queryOnly || state.canonicalRequired || state.cashConflict || state.cashUnverified;
  const charge = canRead && !state.accessBlocked ? state.charge : undefined;
  const target = canRead && !state.accessBlocked ? state.target : undefined;
  const pending = state.pendingOperation !== undefined;
  const operator = charge ? charge.assigned_operator_account_id === actorId : true;
  const canCharge = hasCashPermission(access.authority, event.event_id, 'CHARGE');
  useEffect(() => { void controller.load(); }, [controller]);
  useEffect(() => { setReason(''); }, [charge?.charge_id]);
  useEffect(() => {
    if (!state.qrExpiresAt || state.status !== 'input') return;
    const update = () => setQrNow(actor.fixture.serverTime()); update();
    const timer = setInterval(update, 1000); return () => clearInterval(timer);
  }, [actor, state.qrExpiresAt, state.status]);
  useEffect(() => {
    const revalidate = () => { void controller.revalidate('lifecycle'); };
    document.addEventListener('visibilitychange', revalidate); window.addEventListener('online', revalidate); window.addEventListener('offline', revalidate);
    return () => { document.removeEventListener('visibilitychange', revalidate); window.removeEventListener('online', revalidate); window.removeEventListener('offline', revalidate); };
  }, [controller]);
  const issue = async () => {
    if (state.locked || state.busy || issuing) return;
    setIssuing(true);
    try { const token = await actor.fixture.issueFixtureToken(event.event_id); controller.edit(token, state.amount || '1000'); }
    finally { setIssuing(false); }
  };
  return <div className="mg-settings mg-reception">
    <div className="mg-page-heading"><div><p className="mg-eyebrow">RECEPTION / M04</p><h1>受付・チャージ</h1><p className="mg-event-name">{event.name}</p></div><Badge tone="purple">DEMO / 模擬現金</Badge></div>
    <section className="mg-panel" aria-labelledby="charge-context-title"><h2 id="charge-context-title">受付の業務対象</h2>
      <dl className="mg-charge-facts"><div><dt>イベント</dt><dd>{event.name}</dd></div><div><dt>受付担当者</dt><dd>{actorId}</dd></div><div><dt>業務モード</dt><dd>現金チャージ</dd></div>
        <div><dt>現在資格</dt><dd>{readMessage ?? (canCharge ? 'チャージ表示資格あり（fixture）' : '照会・訂正管理の表示資格のみ')}</dd></div>
        <div><dt>業務追加認証</dt><dd>{access.businessMfa && access.authenticated ? '成立を模擬（実MFA未統合）' : '追加認証が必要'}</dd></div></dl>
      <p className="mg-note">fixtureサーバー時刻：{formatCheckedAt(actor.fixture.serverTime())}。実API・実認証・実現金は使用しません。</p>
    </section>
    <div className="mg-panel mg-charge-notice" role="status" aria-live="polite"><p>{readMessage || sendMessage || state.message || '受付用QRを照合して準備します。準備だけでは残高は増えません。'}</p>
      {state.storageError && <p role="alert">{state.storageError}</p>}
      {state.canonicalRequired && <p role="alert">復帰後の正本確認が必要です。確認が完了するまで現金受領・確定・取消を停止しています。</p>}
      {state.cashConflict && <p role="alert">正本の取消と端末の現金受領事実に差異があります。準備・元要求・受領事実を保持し、次の受付へ進まず管理者の現金調査へ進んでください。即時返却・再受領はしないでください。</p>}
      {state.cashUnverified && <p role="alert">正本には未受領取消が記録されていますが、端末の現金事実は未確認です。未受領と推測せず、元の準備と要求を保持して管理者へ確認してください。</p>}
      {state.requestId && <p className="mg-note">問合せ用request_id：{state.requestId}</p>}
      {state.locked && <p className="mg-note">未完了の現金処理を保持しています。イベント・店舗・担当者・業務モードの切替と自動再読込を止めています。</p>}
    </div>
    {state.status === 'input' && <section className="mg-panel" aria-labelledby="charge-input-title"><h2 id="charge-input-title">1. QR照合と金額入力</h2>
      <p className="mg-note">この段階はfixture専用token入力です。実際のQR URL形式・カメラ読取はFE-1との接続後に対応します。外部URLへは移動しません。</p>
      <details className="mg-settings-dev-info"><summary>fixture用の受付情報</summary><p>架空の来場者の60秒tokenを作ります。参加者本人のQR発行APIを受付担当へ開放する機能ではありません。</p>
        <button className="mg-button" type="button" disabled={disabled || state.locked || issuing} onClick={() => void issue()}>DEMO用受付tokenを生成</button></details>
      <fieldset className="mg-settings-fields" disabled={disabled || state.locked || !canCharge}><legend>受付情報</legend>
        <SettingsField prefix="charge" field="token" label="受付用token（fixture専用）" value={state.token} onChange={token => controller.edit(token, state.amount)} errors={{}} autoComplete="off" help="QR・tokenは通常ログ・復帰記録へ保存しません。" />
        <button className="mg-button" type="button" disabled={!state.token || !access.currentRevision} onClick={() => void controller.resolve()}>受付QRを照合</button>
        {target && <div className="mg-settings-protection"><p>対象者：{target.display_name}</p><p>照合番号：<strong>{target.verification_code}</strong></p></div>}
        {state.qrExpiresAt && <><p className="mg-note" aria-live="off">受付QRの表示期限まで約{Math.max(0, Math.ceil((Date.parse(state.qrExpiresAt) - Date.parse(qrNow)) / 1000))}秒（fixture時刻に基づく目安）。期限の最終判定はサーバーが行い、準備済みチャージの期限には流用しません。</p>
          {Date.parse(state.qrExpiresAt) - Date.parse(qrNow) <= 10000 && <p role="status">受付QRの表示期限が近いか期限を過ぎています。必要なら本人の新しいQRを確認してください。自動再発行はしません。</p>}</>}
        <SettingsField prefix="charge" field="amount" label="チャージ金額（円）" value={state.amount} onChange={amount => controller.edit(state.token, amount)} errors={{}} inputMode="numeric" autoComplete="off" help="1〜30桁の正の整数。1,000円は1000と入力します。独自の業務上限はありません。" />
        {validChargeAmount(state.amount) && <p className="mg-charge-amount">{formatYen(state.amount)}</p>}
        <button className="mg-button" type="button" disabled={!target || !validChargeAmount(state.amount) || !access.currentRevision} onClick={() => void controller.prepare()}>チャージを準備</button>
      </fieldset>
    </section>}
    {charge && <section className="mg-panel" aria-labelledby="charge-resource-title"><h2 id="charge-resource-title">{charge.status === 'PREPARED' ? '2. 対象と現金の確認' : 'チャージの正本結果'}</h2>
      <div className="mg-charge-summary"><Badge tone={charge.status === 'SUCCEEDED' ? 'blue' : 'warning'}>{pending ? state.rejected ? '最終拒否・現金確認が必要' : '元要求を確認中' : ({ PREPARED: '準備済み・付与前', SUCCEEDED: 'チャージ成立', CANCELLED: '取消', INVESTIGATING: '現金調査中' })[charge.status]}</Badge>
        {pending && <p>取得した正本の状態：{charge.status}。元要求の未成立・現金未受領は推測しません。</p>}
        <p className="mg-charge-amount">{formatYen(charge.amount)}</p><p>対象者：<strong>{charge.target.display_name}</strong> ／ 照合番号：<strong>{charge.target.verification_code}</strong></p>
        <p>イベント：{event.name}</p><p>現金受領額と付与額は同額です。</p></div>
      <dl className="mg-charge-facts"><div><dt>準備ID</dt><dd>{charge.charge_id}</dd></div><div><dt>版</dt><dd>{charge.version}</dd></div><div><dt>割当担当者</dt><dd>{charge.assigned_operator_account_id}</dd></div>
        <div><dt>正本確認時刻（成立時刻とは別）</dt><dd>{formatCheckedAt(charge.checked_at)}</dd></div><div><dt>端末での現金確認</dt><dd>{({ unreceived: '未受領', received: '受領確認済み', unknown: '受領状態は未確認' })[state.cash]}</dd></div></dl>
      {charge.status === 'PREPARED' && <>
        <p className="mg-note">QRの表示期限を準備の期限には流用しません。確定時の現在権限・受付期間はサーバー側で再検証します。</p>
        <fieldset className="mg-settings-fields" disabled={disabled || pending || !operator || !canCharge}><legend>対象・同額・現金の明示確認</legend>
          <label className="mg-settings-toggle"><input id="charge-reviewed" type="checkbox" checked={state.reviewed} onChange={e => controller.review(e.target.checked)} /><span>対象者・照合番号・イベント・受領予定額と付与額を確認しました</span></label>
          {state.cash === 'unknown' && <><p role="alert">再読込等で現金受領の事実を復元できません。未受領と推測しないでください。</p><button className="mg-button" type="button" disabled={!state.reviewed} onClick={() => void controller.observeCash('unreceived')}>現金未受領を明示確認</button></>}
          <button className="mg-button" type="button" disabled={!state.reviewed || state.cash === 'received'} onClick={() => void controller.observeCash('received')}>現金を受領したことを確認</button>
          <button className="mg-button" type="button" disabled={!state.reviewed || state.cash !== 'received'} onClick={() => void controller.complete()}>同額のチャージを確定</button>
        </fieldset>
        <fieldset className="mg-settings-fields" disabled={disabled || pending || state.cash !== 'unreceived'}><legend>現金未受領の取消</legend>
          <SettingsField prefix="charge" field="reason" label="未受領取消の理由" value={reason} onChange={setReason} errors={{}} />
          <button className="mg-button" type="button" disabled={!/\S/.test(reason)} onClick={() => void controller.cancel(reason)}>未受領の準備を取り消す</button>
        </fieldset>
      </>}
      {charge.status === 'SUCCEEDED' && <><p className="mg-charge-id">成立取引ID：{charge.transaction_id}</p>
        <p>現金受領記録を確認しました。来場者端末で本人の残高・履歴を再取得して照合してください。</p>
        {state.transaction ? <p>成立時刻：{formatCheckedAt(state.transaction.occurred_at)}</p> : <button className="mg-button" type="button" disabled={state.busy || waiting || !canRead} onClick={() => void controller.transaction()}>成立時刻を取得</button>}</>}
      {charge.status === 'INVESTIGATING' && <p role="alert">案件ID：{charge.case_id}。調査解決・再確定・現金返却は今回の実装対象外です。管理者へ確認してください。</p>}
      {charge.status === 'CANCELLED' && <p>{state.cashConflict ? '正本はCANCELLED（未受領取消）、端末では受領確認済みです。差異は未解決です。' : charge.cash_returned_confirmed ? '受領後返却済みです。再返却はしないでください。' : '正本には未受領取消が記録されています。端末の現金確認は上記の表示を確認してください。残高付与はありません。'}</p>}
    </section>}
    {state.canonicalRequired && !state.recoveryRecord && ['succeeded', 'cancelled'].includes(state.status) &&
      <button className="mg-button" type="button" disabled={state.busy || waiting || !canRead} onClick={() => void controller.refresh()}>準備IDで正本を取得</button>}
    {(pending || state.recoveryRecord) && <section className="mg-panel" aria-labelledby="charge-recovery-title"><h2 id="charge-recovery-title">元の要求・準備の結果確認</h2>
      <p>処理中・結果不明は失敗を意味しません。現金の再受領・即返却・別IDでの付与を行わないでください。</p>
      {state.queryOnly && state.recoveryRecord && <p className="mg-charge-id">この画面の照会対象：{state.recoveryRecord.operation} ／ {state.recoveryRecord.chargeId ?? '準備ID未受信'}（照会専用）</p>}
      <p className="mg-note">{state.queryOnly ? '他タブ由来の古い記録を照会専用で保持しています。共有記録の消失は未成立を意味しません。自動ポーリングは止め、手動で元の要求を確認できます。' : '10秒未応答で確認中。前面・オンライン時に元キーGETを最初30秒は2秒、その後5秒間隔で照会します。2分後も未確認記録を残し、この手動照会を利用できます。'}</p>
      <div className="mg-charge-actions"><button className="mg-button" type="button" disabled={state.busy || waiting || !canRead} onClick={() => void controller.confirm()}>元の要求の結果を照会</button>
        {state.recoveryRecord?.chargeId && <button className="mg-button" type="button" disabled={state.busy || waiting || !canRead} onClick={() => void controller.refresh()}>準備IDで正本を取得</button>}
        {state.canRetry && <button className="mg-button" type="button" disabled={!state.retryOriginalAllowed || !canRead || !!sendMessage} onClick={() => void controller.retryOriginal()}>保持した同じ本文・キーで再試行</button>}
        {state.canonicalRequired && state.retryOriginalAllowed && <p className="mg-note">待機していた準備要求を、保持した本文・キーで手動送信できます。UNKNOWNは未成立の証明ではありません。新しい受付は停止中です。</p>}
        {state.canConfirmRejectedUnreceived && <button className="mg-button" type="button" disabled={disabled} onClick={() => void controller.confirmRejectedUnreceived()}>現金未受領を明示確認（最終拒否済み）</button>}
        {state.canAcknowledgeRejection && <button className="mg-button" type="button" disabled={state.busy || waiting || !canRead || state.canonicalRequired || state.cashConflict || !!state.storageError} onClick={() => void controller.acknowledgeRejection()}>{charge && ['SUCCEEDED', 'CANCELLED'].includes(charge.status) ? '既存の成立・取消結果を確認して終了' : '最終拒否と未受領を確認して続ける'}</button>}</div>
    </section>}
    {['succeeded', 'cancelled'].includes(state.status) && <button className="mg-button" type="button" disabled={state.locked || state.busy || !canRead || state.canonicalRequired || state.cashConflict} onClick={() => controller.another()}>次の受付へ</button>}
    <section className="mg-panel" aria-labelledby="charge-list-title"><h2 id="charge-list-title">担当分の未確認・未完了一覧</h2>
      <button className="mg-button" type="button" disabled={state.busy || waiting || !canRead} onClick={() => void controller.list()}>担当分の一覧を再取得</button>
      {state.records.filter(r => r.eventId === event.event_id).map(r => <p className="mg-charge-id" key={r.id}>復帰記録：{r.operation} ／ {r.chargeId ? `準備ID ${r.chargeId}` : '準備ID未受信'}（元キーは画面・URLへ表示しません）</p>)}
      {canRead && !state.accessBlocked && state.charges.filter(c => ['PREPARED', 'INVESTIGATING'].includes(c.status)).map(c => <article className="mg-settings-protection" key={c.charge_id}>
        <p>{c.target.display_name} ／ {c.target.verification_code} ／ {formatYen(c.amount)} ／ {c.status}</p><p className="mg-charge-id">準備ID：{c.charge_id}</p>
        <button className="mg-button" type="button" disabled={state.locked || state.busy || waiting} onClick={() => void controller.open(c)}>この準備の正本を確認</button></article>)}
      {!state.records.length && !state.charges.some(c => ['PREPARED', 'INVESTIGATING'].includes(c.status)) && <p className="mg-note">現在表示している未確認記録はありません。一覧の有無だけで要求の未成立は証明できません。</p>}
    </section>
  </div>;
}
