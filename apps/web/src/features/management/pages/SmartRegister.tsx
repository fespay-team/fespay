import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Grant } from '../contracts';
import { formatCheckedAt, formatYen } from '../model';
import { assignedRegisters, type RegisterWorkspace } from '../register/workspace';
import type { RegisterScenario } from '../register/fixture';
import { registerScenarios } from '../register/fixture';
import { contextProblem, positiveMoney, terminal } from '../register/model';
import type { RegisterController } from '../register/controller';
import { Badge } from '../components/Status';

export function SmartRegisterPage({actorId,eventId,shopId,grants,workspace,scenario,onScenario}: {actorId:string;eventId:string;shopId:string;grants:readonly Grant[];workspace:RegisterWorkspace;scenario:()=>RegisterScenario;onScenario:(s:RegisterScenario)=>void}) {
  const options=assignedRegisters(actorId,eventId,shopId,grants);
  const recovery=workspace.getSnapshot().scope;
  const recoveryMatches=recovery?.actorId===actorId&&recovery.eventId===eventId&&recovery.shopId===shopId;
  const [selected,setSelected]=useState(options[0]?.register_id??'');
  const register=options.find(r=>r.register_id===(recoveryMatches?recovery.registerId:selected));
  if(!register)return <section className="mg-panel"><h1>スマホレジ</h1><p role="alert">現在の会計grantと有効なレジ割当を確認できません。</p></section>;
  const scope={actorId,eventId,shopId,registerId:register.register_id};
  const controller=workspace.controller(scope,scenario);
  return <RegisterPanel key={JSON.stringify(scope)} controller={controller} workspace={workspace} registerOptions={options} onRegister={setSelected} scenario={scenario()} onScenario={onScenario}/>;
}
function RegisterPanel({controller,workspace,registerOptions,onRegister,scenario,onScenario}: {controller:RegisterController;workspace:RegisterWorkspace;registerOptions:ReturnType<typeof assignedRegisters>;onRegister:(id:string)=>void;scenario:RegisterScenario;onScenario:(s:RegisterScenario)=>void}) {
  const s=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot),[reason,setReason]=useState(''),[tick,setTick]=useState(0),[qaMessage,setQaMessage]=useState('');
  const server=workspace.server,scope=controller.scope;
  useEffect(()=>{void controller.load();return()=>controller.suspend();},[controller]);
  useEffect(()=>{setReason('');setQaMessage('');},[s.record?.id]);
  useEffect(()=>{const t=setInterval(()=>setTick(v=>v+1),1000);return()=>clearInterval(t);},[]);
  const ready=s.validated&&!s.busy&&!s.retryAt&&!s.storageError;
  const canStart=ready&&!!s.context&&!contextProblem(s.context,scope,true)&&scenario!=='update-required';
  const left=s.request?Math.max(0,Math.ceil((Date.parse(s.request.approval_expires_at)-server.serverTime())/1000)):undefined;
  const qrLeft=s.preview?Math.max(0,Math.ceil((Date.parse(s.preview.expires_at)-server.serverTime())/1000)):undefined;
  const safeNext=terminal(s.request)&&(s.request?.status!=='SUCCEEDED'||!!s.transaction)||s.commandStatus==='REJECTED'&&!s.record?.requestId;
  const labels={AWAITING_APPROVAL:'本人承認待ち',SUCCEEDED:'成立取引を照合中',DECLINED:'本人が拒否',CANCELLED:'未成立会計を取消済み',EXPIRED:'承認期限切れ'};
  async function qa(action:()=>unknown|Promise<unknown>){try{await action();setQaMessage('別主体のfixture操作を実行しました。店舗側で正本を照会してください。');}catch(e){setQaMessage(e instanceof Error?e.message:'fixture操作に失敗しました。');}}
  const payerId='00000008-0000-4000-8000-000000000001';
  return <div className="mg-settings mg-register" data-register-phase={s.phase}>
    <div className="mg-page-heading"><div><p className="mg-eyebrow">SMART REGISTER / M05</p><h1>スマホレジ</h1><p>B方式 · 金額入力</p></div><Badge tone="purple">DEMO / fixture</Badge></div>
    <section className="mg-panel"><h2>現在の会計対象</h2><dl className="mg-charge-facts"><div><dt>イベント</dt><dd>{s.context?.event.name??scope.eventId}</dd></div><div><dt>店舗</dt><dd>{s.context?.shop.name??'現在資格を確認中'}</dd></div><div><dt>担当者</dt><dd>{scope.actorId}</dd></div><div><dt>現在資格</dt><dd>{s.validated?'現在の会計grant・レジ割当を確認済み':'再確認が必要'}</dd></div></dl>
      <label htmlFor="register-id">レジ</label><select id="register-id" value={scope.registerId} disabled={s.locked} onChange={e=>{if(!controller.getSnapshot().locked)onRegister(e.target.value);}}>{registerOptions.map(r=><option key={r.register_id} value={r.register_id}>{r.name}</option>)}</select>
      <p>通常レジには現金処理用MFAを一律要求しません。最終認可は実API統合で別途検証します。</p>
      {s.context&&contextProblem(s.context,scope,true)&&<p role="status">{contextProblem(s.context,scope,true)}</p>}
      <button className="mg-button" disabled={s.busy||!!s.retryAt} onClick={()=>void controller.refresh()}>現在資格と元会計を再確認</button>
    </section>
    <section className="mg-panel mg-register-notice" aria-label="通信・処理状態"><p role="status" aria-live="polite">{s.message}</p>{s.storageError&&<p role="alert">{s.storageError}</p>}
      {s.retryAt!==undefined&&<p role="status">429待機中：{Number.isFinite(s.retryAt)?Math.max(0,Math.ceil((s.retryAt-performance.now())/1000)):'長時間'}秒。自動POST再送はしません。</p>}
      {!s.validated&&<p>新規操作を停止しています。通信復帰後に同じ担当者で再確認してください。</p>}
      {s.record&&<p className="mg-register-id">未確認記録：{s.record.id} / 元操作：{s.record.operation} / コマンド結果：{s.commandStatus??'確認中'}</p>}
    </section>
    {!s.record&&<section className="mg-panel" aria-labelledby="register-entry"><h2 id="register-entry">会計内容の入力</h2>
      <label htmlFor="register-amount">支払金額（円）</label><input id="register-amount" inputMode="numeric" autoComplete="off" value={s.amount} disabled={!ready} aria-describedby="register-amount-help" onChange={e=>controller.edit(s.token,e.target.value)}/><p id="register-amount-help">1〜30桁の正の整数。小数・符号・カンマは使用しません。</p>
      <label htmlFor="register-token">fixture専用B支払token</label><input id="register-token" autoComplete="off" spellCheck={false} value={s.token} disabled={!ready} onChange={e=>controller.edit(e.target.value,s.amount)}/><p>正式QR形式・実カメラは未実装です。任意URLへ遷移しません。</p>
      <button className="mg-button" disabled={!canStart||!positiveMoney(s.amount)||!s.token} onClick={()=>void controller.resolve()}>B支払tokenを照合</button>
      {s.preview&&<div className="mg-charge-summary"><h3>対象者・店舗・金額の確認</h3><p>{s.preview.subject.display_name} / {s.preview.subject.verification_code}</p><p>{s.context?.event.name} / {s.context?.shop.name}</p><p className="mg-charge-amount">{formatYen(s.amount)}</p><p>QR読取期限の目安：{qrLeft}秒。要求作成後の本人承認期限は別の180秒です。</p>
        <label className="mg-register-check"><input id="register-reviewed" type="checkbox" checked={s.reviewed} disabled={!canStart} onChange={e=>controller.review(e.target.checked)}/>対象者・店舗・金額を確認しました</label>
        <button className="mg-button mg-button--primary" disabled={!canStart||!s.reviewed} onClick={()=>void controller.create()}>本人へ支払要求を送る</button></div>}
    </section>}
    {s.request&&<section className="mg-panel" aria-labelledby="register-result"><h2 id="register-result">{s.phase==='succeeded'?'支払い成立を確認':labels[s.request.status]}</h2><p>{s.context?.event.name} / {s.context?.shop.name}</p><p className="mg-charge-amount">{formatYen(s.request.amount)}</p><p className="mg-register-id">会計ID：{s.request.payment_request_id}</p>
      {s.request.status==='AWAITING_APPROVAL'&&<><p role="status" aria-live="polite">本人承認期限の目安：{left}秒。{left!==undefined&&left<=30?'期限が近づいています。':''}{left===0?'正本の期限切れ状態を照会してください。':''}</p><p>店舗は本人承認を代行できません。要求作成だけでは残高を減らしません。</p><label htmlFor="register-reason">未成立会計の取消理由</label><input id="register-reason" value={reason} maxLength={1000} disabled={!ready} onChange={e=>setReason(e.target.value)}/><button className="mg-button" disabled={!ready||!controller.canCancel()||!reason.trim()||scenario==='update-required'} onClick={()=>void controller.cancel(reason)}>未成立会計を取り消す</button></>}
      {s.transaction&&<><p className="mg-register-id">成立取引ID：{s.transaction.transaction_id}</p><p>成立時刻：{formatCheckedAt(s.transaction.occurred_at)}</p><p>会計と取引のID・金額・イベント・種別を照合済みです。</p></>}
      {s.request.status==='SUCCEEDED'&&!s.transaction&&<p role="status">対応する成立取引の照合中です。商品引渡しの成立確認には使用しないでください。</p>}
    </section>}
    {s.record&&<div className="mg-charge-actions"><button className="mg-button" disabled={s.busy||!!s.retryAt} onClick={()=>void controller.refresh()}>元要求と正本を照会</button>
      {s.retryAllowed&&<button className="mg-button" disabled={!canStart} onClick={()=>void controller.retryOriginal()}>保持した同じ本文・キーで再送</button>}
      <button className="mg-button" disabled={!ready||!safeNext} onClick={()=>void controller.next()}>終端を再確認して次の会計へ</button></div>}
    <section className="mg-panel"><h2>自店舗の未確認会計・会計履歴</h2><button className="mg-button" disabled={!ready} onClick={()=>void controller.list()}>自店舗の一覧を取得</button>{s.listError&&<p role="alert">{s.listError}</p>}
      {s.records.filter(r=>r.eventId===scope.eventId&&r.shopId===scope.shopId).map(r=><p className="mg-register-id" key={r.id}>端末の未確認記録：{r.id}（一覧未検出でも保持）</p>)}
      <h3>未確認会計</h3><ul>{s.requests.filter(p=>p.status==='AWAITING_APPROVAL').map(p=><li key={p.payment_request_id}><span>{formatYen(p.amount)} · {labels[p.status]}</span><button className="mg-button" disabled={!ready||s.locked||p.register_id!==scope.registerId} onClick={()=>void controller.open(p)}>同じレジの会計を確認</button></li>)}</ul>
      <h3>成立履歴</h3><ul>{s.history.map(t=><li key={t.transaction_id}><span>{formatYen(t.amount)} · {formatCheckedAt(t.occurred_at)}</span><span className="mg-register-id">{t.transaction_id}</span></li>)}</ul><p>自店舗の現在の照会権限内のみ。売上総額・返金操作は表示しません。</p>
    </section>
    <details className="mg-panel mg-register-qa"><summary>別主体・障害のfixture検証（業務操作ではありません）</summary><p>架空の来場者本人と店舗は同じ模擬サーバーを参照します。正式U05・認証・実決済ではありません。</p>
      <label htmlFor="register-scenario">M05通信・資格のfixture</label><select id="register-scenario" value={scenario} onChange={e=>onScenario(e.target.value as RegisterScenario)}>{registerScenarios.map(v=><option key={v} value={v}>{v}</option>)}</select>
      <div className="mg-charge-actions"><button className="mg-button" disabled={s.locked||!ready} onClick={()=>void qa(()=>{const token=server.payer(payerId).issueQrToken(scope.eventId);controller.edit(token.token,s.amount||'1000');})}>来場者fixtureからB tokenを受け取る</button>
      <button className="mg-button" onClick={()=>void qa(async()=>{await server.setStop(scope.shopId,false);await controller.refresh();})}>DEMO店舗の緊急停止を解除</button>
      <button className="mg-button" disabled={!s.request||s.request.status!=='AWAITING_APPROVAL'} onClick={()=>void qa(()=>server.payer(payerId).approvePaymentRequest(scope,s.request!.payment_request_id,{expected_version:s.request!.version,content_version:s.request!.content_version,approved:true}))}>別主体の来場者fixtureが承認</button>
      <button className="mg-button" disabled={!s.request||s.request.status!=='AWAITING_APPROVAL'} onClick={()=>void qa(()=>server.payer(payerId).declinePaymentRequest(scope.eventId,s.request!.payment_request_id,s.request!.version))}>別主体の来場者fixtureが拒否</button></div><p role="status">{qaMessage}</p>
    </details>
  </div>;
}
