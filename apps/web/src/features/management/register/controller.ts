import { ManagementReadError } from '../adapter';
import type { Page } from '../contracts';
import type { AmountPaymentRequest, CancelPayment, CreateAmountPayment, PaymentTransaction, RegisterAccess, RegisterAdapter, RegisterContext, RegisterOperation, RegisterScope, ResolvedPaymentB } from './contracts';
import { canonical, contextProblem, positiveMoney, terminal, uuid, verifyPayment, verifyPreview, verifyResult, verifyTransaction } from './model';
import { continuesCommand, type RegisterLease, type RegisterRecord, type RegisterRecovery } from './recovery';

export interface RegisterState {
  phase: 'input'|'checking'|'awaiting'|'succeeded'|'ended'; token:string;amount:string;reviewed:boolean;
  preview?:ResolvedPaymentB; request?:AmountPaymentRequest; transaction?:PaymentTransaction; context?:RegisterContext;
  validated:boolean; busy:boolean; locked:boolean; message:string; error?:string; retryAt?:number; storageError?:string;
  record?:RegisterRecord; records:RegisterRecord[]; requests:AmountPaymentRequest[]; history:PaymentTransaction[]; listError?:string;
  commandStatus?:'SUCCEEDED'|'REJECTED'|'PENDING'|'UNKNOWN'; retryAllowed:boolean; manualCheck?:boolean;
}
export function createRegisterController(options:{scope:RegisterScope;adapter:RegisterAdapter;access:()=>RegisterAccess;recovery:RegisterRecovery;lease:RegisterLease;now?:()=>number;foreground?:()=>boolean;changed?:()=>void;poll?:boolean}) {
  const {scope,adapter,recovery}=options, now=options.now??(()=>performance.now()), foreground=options.foreground??(()=>typeof document==='undefined'||!document.hidden);
  let state:RegisterState={phase:'input',token:'',amount:'',reviewed:false,validated:false,busy:false,locked:false,message:'現在資格を確認してください。',records:[],requests:[],history:[],retryAllowed:false};
  let epoch=0, active=false, initialized=false, subscribed=false, timer:ReturnType<typeof setTimeout>|undefined;
  let record:RegisterRecord|undefined, attempt:{operation:RegisterOperation;body:CreateAmountPayment|CancelPayment;key:string;hash:string;payerId?:string;rateLimited:boolean}|undefined;
  let started=now(), pendingObserved=false, queuedRefresh=false;
  let evidence:{identity:string;ticket:number;status:RegisterState['commandStatus'];resolvedCreateId?:string}|undefined;
  const waits=new Map<string,number>(), listeners=new Set<()=>void>(), observed429=new WeakSet<object>();
  const identity=(r:RegisterRecord)=>canonical([r.id,r.operation,r.key,r.requestId]);
  const sameScope=(r:RegisterScope)=>r.actorId===scope.actorId&&r.eventId===scope.eventId&&r.shopId===scope.shopId&&r.registerId===scope.registerId;
  function publish(patch:Partial<RegisterState>={}) {const next={...state,...patch};state={...next,record,locked:!!record||next.records.length>0||active||!!next.storageError,busy:active};for(const l of listeners)l();options.changed?.();}
  function stored<T>(f:()=>T):T {try{return f();}catch(e){publish({storageError:'復帰記録を確認・保存できません。送信を停止しています。'});throw e;}}
  function syncWaits(){for(const r of stored(()=>recovery.waits(scope.eventId)))if(!waits.has(r.id)){const seconds=Number(r.seconds);waits.set(r.id,seconds<=Math.floor((Number.MAX_SAFE_INTEGER-now())/1000)?now()+seconds*1000:Infinity);}for(const [id,end]of waits)if(now()>=end){stored(()=>recovery.clearWait(id));waits.delete(id);}const retryAt=waits.size?Math.max(...waits.values()):undefined;if(retryAt!==state.retryAt)publish({retryAt,retryAllowed:false});return retryAt!==undefined;}
  function permitted(mutation=false,newPayment=mutation){
    if(syncWaits()||state.storageError||!foreground()||!options.access().online)return false;
    if(mutation&&(stored(()=>recovery.records()).some(r=>!record||r.id!==record.id)||record&&!stored(()=>recovery.matches(record!))))return false;
    const a=options.access();if(!a.authenticated||(mutation&&!state.validated)||!state.context||contextProblem(state.context,scope)){publish({message:'現在資格と正本の再確認が必要です。'});return false;}
    if(mutation&&(!a.currentRevision||(newPayment&&contextProblem(state.context,scope,true)))){publish({message:!a.currentRevision?'画面更新が必要です。既存結果は照会できます。':contextProblem(state.context,scope,true)!});return false;}
    return true;
  }
  function observeWait(e:unknown){if(e instanceof ManagementReadError&&e.status===429&&!observed429.has(e)){observed429.add(e);const seconds=e.retryAfter&&/^\d+$/.test(e.retryAfter)?e.retryAfter:'5';stored(()=>recovery.addWait(scope.eventId,seconds));syncWaits();}}
  function fail(e:unknown){
    if(record)publish({validated:false,retryAllowed:false});
    const denied=e instanceof ManagementReadError&&[401,403].includes(e.status);
    observeWait(e);
    if(denied){epoch++;publish({validated:false,preview:undefined,request:undefined,transaction:undefined,requests:[],history:[],token:'',reviewed:false});}
    if(e instanceof ManagementReadError&&e.body.code==='CLIENT_UPDATE_REQUIRED')publish({validated:false});
    publish({phase:record?'checking':state.phase,error:e instanceof ManagementReadError?e.body.code:undefined,message:e instanceof ManagementReadError?e.body.message:'通信結果を確認できません。元要求を保持して照会してください。'});
  }
  async function flight(work:(ticket:number)=>Promise<void>){if(active)return;active=true;publish();const ticket=epoch;try{await work(ticket);}catch(e){try{if(current(ticket))fail(e);else observeWait(e);}catch{/* Storage failure already blocks writes. */}}finally{active=false;publish();schedule();if(queuedRefresh){queuedRefresh=false;void controller.refresh(false);}}}
  const current=(ticket:number)=>ticket===epoch;
  function writeRecord(next:RegisterRecord){stored(()=>recovery.put(next,record));record=next;publish();}
  function clearLocalRecord(records:RegisterRecord[],message:string) {
    record=undefined;attempt=undefined;evidence=undefined;pendingObserved=false;started=now();
    publish({records,phase:'input',token:'',amount:'',preview:undefined,request:undefined,transaction:undefined,
      reviewed:false,commandStatus:undefined,retryAllowed:false,manualCheck:false,error:undefined,message});
  }
  function syncRecords(){
    const records=stored(()=>recovery.records());
    if (record && !records.some(r=>r.id===record!.id) && stored(()=>recovery.finished(record!))) {
      clearLocalRecord(records,'元タブが同じ会計の終端を確認しました。');
    }
    const shared=record?records.find(r=>r.id===record!.id):records.find(sameScope);
    if(shared&&sameScope(shared)&&(!record||canonical(shared)!==canonical(record))){
      const sameCommand=record&&continuesCommand(record,shared);
      record=shared;pendingObserved=!!shared.pendingObserved||!!sameCommand&&pendingObserved;
      if(sameCommand&&shared.requestId&&attempt?.operation==='createPaymentRequest')attempt.rateLimited=false;
      if(!sameCommand){attempt=undefined;evidence=undefined;started=now();publish({phase:'checking',token:'',amount:'',preview:undefined,reviewed:false,request:undefined,transaction:undefined,commandStatus:undefined,retryAllowed:false,manualCheck:false,validated:false});}
    }
    // A removed/replaced local record remains query-only until its canonical end is known.
    publish({records});
  }
  async function updateRecord(patch:Partial<RegisterRecord>,ticket:number,held=false){
    const expected=record;if(!expected||options.lease.available?.()===false)return;
    const work=async()=>{if(!current(ticket)||record!==expected||!stored(()=>recovery.matches(expected)))throw new Error('別タブで復帰記録が変更されています。');writeRecord({...expected,...patch});};
    if(held)await work();else await options.lease.run(work);
  }
  function cancelReady(){return !!record?.requestId&&state.validated&&state.request?.payment_request_id===record.requestId&&state.request.status==='AWAITING_APPROVAL'&&(!record.key||evidence?.identity===identity(record)&&evidence.ticket===epoch&&(record.operation==='cancelPaymentRequest'?evidence.status==='REJECTED':evidence.status==='SUCCEEDED'));}
  async function fetchContext(ticket:number){
    if(syncWaits()||!options.access().online||!options.access().authenticated||!foreground())return false;
    let c:RegisterContext;try{c=await adapter.context();}catch(e){publish({validated:false});throw e;}if(!current(ticket))return false;
    const problem=contextProblem(c,scope);if(problem)throw new Error(problem);
    publish({context:c,validated:!record});return true;
  }
  async function apply(p:AmountPaymentRequest,ticket:number,held=false){
    const value=verifyPayment(p,scope,record?.requestId);
    if(!current(ticket))return;
    const old=state.request;if(old&&old.payment_request_id===value.payment_request_id&&BigInt(old.version)>BigInt(value.version))return;
    if(old&&old.payment_request_id===value.payment_request_id&&(old.amount!==value.amount||old.payer_account_id!==value.payer_account_id||old.content_version!==value.content_version))throw new Error('固定会計の内容が変更されています。');
    if(attempt?.operation==='createPaymentRequest'){const body=attempt.body as CreateAmountPayment;if(value.amount!==body.amount||value.payer_account_id!==attempt.payerId)throw new Error('元の会計内容と正本が一致しません。');}
    if(record&&!record.requestId&&stored(()=>recovery.matches(record!)))await updateRecord({requestId:value.payment_request_id},ticket,held);
    if(!current(ticket))return;
    publish({request:value,requests:[value,...state.requests.filter(p=>p.payment_request_id!==value.payment_request_id)],token:'',preview:undefined,reviewed:false,transaction:undefined,phase:value.status==='AWAITING_APPROVAL'?'awaiting':value.status==='SUCCEEDED'?'checking':'ended',message:value.status==='AWAITING_APPROVAL'?'支払要求を作成しました。来場者本人の承認を待っています。':'正本の会計状態を確認しました。'});
    if(value.status==='SUCCEEDED'){
      if(!permitted()||!current(ticket))return;
      const t=await adapter.getTransaction(scope.eventId,value.transaction_id!);if(!current(ticket)||!permitted())return;
      publish({transaction:verifyTransaction(t,value),history:[t,...state.history.filter(x=>x.transaction_id!==t.transaction_id)],phase:'succeeded',message:'支払要求と対応する成立取引を確認しました。'});
    }
    if(current(ticket)){publish({validated:true});return true;}
  }
  function limitedOriginal() {
    return !!record && sameScope(record) && !!attempt?.rateLimited &&
      attempt.key===record.key && attempt.operation===record.operation &&
      !pendingObserved && !record.pendingObserved;
  }
  function retryableTarget() {
    if(!attempt || !record || !limitedOriginal() || state.commandStatus!=='UNKNOWN')return false;
    if(attempt.operation==='createPaymentRequest')return !record.requestId;
    return state.request?.status==='AWAITING_APPROVAL' && state.request.payment_request_id===record.requestId &&
      (attempt.body as CancelPayment).expected_version===state.request.version;
  }
  async function confirm(ticket:number,held=false){
    evidence=undefined;
    if(!record||!permitted())return;
    const original=record;let requestId=record.requestId, resolvedCreateId:string|undefined;
    if(record.key){
      const r=verifyResult(await adapter.getMyTransactionResultByKey(scope.eventId,record.operation,record.key),scope);
      // A concurrent 429 can pause GETs, but cannot erase acceptance of the same command.
      if(r.status==='PENDING' && record===original)pendingObserved=true;
      if(!current(ticket)||record!==original)return;
      // Persist verified acceptance before the shared wait can pause this tab's reads.
      if(pendingObserved&&!record.pendingObserved&&stored(()=>recovery.matches(record!)))await updateRecord({pendingObserved:true},ticket,held);
      if(!current(ticket)||!permitted())return;
      publish({commandStatus:r.status});
      if(r.status==='SUCCEEDED'){
        if(!r.resource||r.resource.resource_type!=='payment_request'||!uuid(r.resource.resource_id)||record.requestId&&record.requestId!==r.resource.resource_id)throw new Error('元要求の対象参照が不正です。');
        requestId=r.resource.resource_id;
        if (original.operation==='createPaymentRequest') resolvedCreateId=requestId;
        if(!record.requestId&&stored(()=>recovery.matches(record!)))await updateRecord({requestId},ticket,held);
      }else if(r.status==='REJECTED'){
        if(!r.rejection?.code||!r.rejection.message)throw new Error('最終拒否の応答が不正です。');
        publish({message:`元操作の最終拒否：${r.rejection.message}。会計本体の状態は別に確認します。`});
      }
    }
    if (requestId) {
      if (!permitted() || !current(ticket)) return;
      const resource = await adapter.getPaymentRequest(scope.eventId,requestId);
      if (!current(ticket) || !await apply(resource,ticket,held)) return;
    }
    // Recheck access after the last asynchronous read while holding the mutation lock.
    if(held && state.commandStatus==='UNKNOWN' && limitedOriginal() && !await fetchContext(ticket))return;
    if(!current(ticket)||!permitted())return;
    if(state.commandStatus==='UNKNOWN' && limitedOriginal() && !stored(()=>recovery.matches(record!)))return;
    evidence={identity:identity(record),ticket,status:state.commandStatus,resolvedCreateId};
    const retryAllowed=retryableTarget() && options.access().currentRevision &&
      !contextProblem(state.context!,scope,record.operation==='createPaymentRequest');
    publish({validated:true,retryAllowed});
  }
  function schedule(){clearTimeout(timer);if(!subscribed||options.poll===false)return;
    const waiting=state.request?.status==='AWAITING_APPROVAL';
    const unresolved=!!record&&!waiting&&(!terminal(state.request)||(state.request?.status==='SUCCEEDED'&&!state.transaction));
    const manualCheck=unresolved&&now()-started>=120000;if(state.manualCheck!==manualCheck)publish({manualCheck,...(manualCheck?{message:'自動照会の時間を超えました。元要求を保持しています。手動で正本を照会してください。'}:{})});
    if(!record&&!state.retryAt||manualCheck&&!state.retryAt||!waiting&&!unresolved&&!state.retryAt)return;
    const delay=state.retryAt!==undefined?Math.min(Math.max(25,state.retryAt-now()),2147483647):now()-started<30000?2000:5000;
    timer=setTimeout(()=>{try{syncWaits();}catch{return;}if(record&&foreground()&&options.access().online&&!state.retryAt&&(waiting||now()-started<120000))void controller.refresh(false);else schedule();},delay);}
  async function send(operation:RegisterOperation,body:CreateAmountPayment|CancelPayment,ticket:number,retry=false){
    const expected=record;
    await options.lease.run(async()=>{
      if(!current(ticket)||record!==expected||!permitted(true,operation==='createPaymentRequest'))return;
      if(!await fetchContext(ticket)||!current(ticket))return;
      if(record)await confirm(ticket,true);
      if(!current(ticket)||!permitted(true,operation==='createPaymentRequest'))return;
      const others=stored(()=>recovery.records()).filter(r=>r.id!==record?.id);if(others.length)throw new Error('別タブに未確認会計があります。元の記録を確認してください。');
      if(retry){
        if(!attempt || !record || !state.retryAllowed || !retryableTarget() ||
          evidence?.ticket!==ticket || evidence.identity!==identity(record) ||
          canonical(body)!==attempt.hash || !recovery.matches(record))return;
      }else{
        if(operation==='cancelPaymentRequest'&&(!cancelReady()||(body as CancelPayment).expected_version!==state.request?.version)){publish({validated:false,message:'会計状態が変わりました。取消は送信していません。正本を再確認してください。'});return;}
        if(operation==='createPaymentRequest'&&(record||!state.preview||!state.reviewed||state.token!==(body as CreateAmountPayment).payer_token||state.amount!==(body as CreateAmountPayment).amount))return;
        const key=crypto.randomUUID();attempt={operation,body:structuredClone(body),key,hash:canonical(body),payerId:operation==='createPaymentRequest'?state.preview!.subject.account_id:undefined,rateLimited:false};
        const verifiedCreateLink=operation==='cancelPaymentRequest'&&record?.operation==='createPaymentRequest'&&
          !!record.key&&!!record.requestId&&evidence?.identity===identity(record)&&evidence.ticket===ticket&&
          evidence.status==='SUCCEEDED'&&evidence.resolvedCreateId===record.requestId;
        const inheritedCreateLink=record?.operation==='cancelPaymentRequest'&&!!record.createKey&&
          !!record.createRequestId&&record.createRequestId===record.requestId;
        const cancelKeyHistory=operation==='cancelPaymentRequest'&&record?.operation==='cancelPaymentRequest'&&record.key
          ?[...(record.cancelKeyHistory??[]),record.key]:undefined;
        const next:RegisterRecord={...scope,id:record?.id??crypto.randomUUID(),operation,key,...(record?.requestId?{requestId:record.requestId}:{}),
          ...(cancelKeyHistory?{cancelKeyHistory}:{}),
          ...(verifiedCreateLink?{createKey:record!.key,createRequestId:record!.requestId}:inheritedCreateLink?
            {createKey:record!.createKey,createRequestId:record!.createRequestId}:{})};
        writeRecord(next);started=now();pendingObserved=false;evidence=undefined;
      }
      const a=attempt!, submitted=record!;
      // Keep the journal before initiating the request; a timeout never cancels accepted server work.
      publish({phase:'checking',commandStatus:undefined,retryAllowed:false,message:'元要求を保存して送信しています。'});
      const request=operation==='createPaymentRequest'?adapter.createPaymentRequest(scope.eventId,a.body as CreateAmountPayment,a.key):adapter.cancelPaymentRequest(scope.eventId,record!.requestId!,a.body as CancelPayment,a.key);
      let timeout:ReturnType<typeof setTimeout>|undefined;
      let timedOut=false;
      const outcome=request.then(data=>({data}),async error=>{
        observeWait(error);
        // Waits are shared. Only the original in-memory command can acquire retry eligibility.
        if(!(error instanceof ManagementReadError) || attempt!==a || !record ||
          !continuesCommand(submitted,record) || !sameScope(record))return {error};
        if(error.status===429 && stored(()=>recovery.matches(record!)))a.rateLimited=true;
        if(error.status===202){
          // Block a retry immediately, including while waiting for the journal lock.
          pendingObserved=true;
          publish({retryAllowed:false});
          if(current(ticket)&&!record.pendingObserved&&stored(()=>recovery.matches(record!))){
            await updateRecord({pendingObserved:true},ticket,!timedOut);
          }
        }
        return {error};
      });
      try{
        const result=await Promise.race([outcome,new Promise<{error:Error}>(resolve=>{timeout=setTimeout(()=>{timedOut=true;resolve({error:new Error('10秒未応答')});},10000);})]);
        if(!current(ticket))return;
        if('error'in result){if(result.error instanceof ManagementReadError&&result.error.status===202)publish({commandStatus:'PENDING'});throw result.error;}
        publish({commandStatus:'SUCCEEDED'});await apply(result.data,ticket,true);if(current(ticket)&&record)evidence={identity:identity(record),ticket,status:'SUCCEEDED'};
      }finally{clearTimeout(timeout);}
    });
  }
  async function pages<T>(get:(cursor?:string)=>Promise<Page<T>>,ticket:number){const items:T[]=[];let cursor:string|undefined;const seen=new Set<string>();do{if(!current(ticket)||!permitted())return undefined;const p=await get(cursor);if(!Array.isArray(p.items)||p.items.length>100)throw new Error('一覧応答が不正です。');items.push(...p.items);cursor=p.next_cursor??undefined;if(cursor&&seen.has(cursor))throw new Error('一覧カーソルが循環しています。');if(cursor)seen.add(cursor);}while(cursor);return items;}
  const controller={
    scope,getSnapshot:()=>state,canCancel:cancelReady,canNext:()=>confirmedEnd(epoch),
    subscribe(l:()=>void){listeners.add(l);subscribed=true;schedule();return()=>{listeners.delete(l);subscribed=listeners.size>0;if(!subscribed)clearTimeout(timer);};},
    async load(){if(initialized)return;initialized=true;await controller.refresh();},
    edit(token:string,amount:string){if(active||record||state.storageError)return;epoch++;attempt=undefined;publish({token,amount,preview:undefined,reviewed:false,request:undefined,transaction:undefined,commandStatus:undefined,retryAllowed:false,phase:'input',message:''});},
    review(value:boolean){if(!active&&!record&&state.preview)publish({reviewed:value});},
    async resolve(){if(active||record||!state.token||!positiveMoney(state.amount)||!permitted(true))return;const token=state.token;await flight(async ticket=>{const value=verifyPreview(await adapter.resolveQrToken({event_id:scope.eventId,purpose:'PAYMENT_B',token}),scope);if(current(ticket)&&permitted(true))publish({preview:value,reviewed:false,message:'対象者・店舗・金額を確認してください。'});});},
    async create(){if(active||record||!state.preview||!state.reviewed||!positiveMoney(state.amount)||!permitted(true))return;const body:CreateAmountPayment={shop_id:scope.shopId,register_id:scope.registerId,mode:'B',basis:'AMOUNT',amount:state.amount,payer_token:state.token};await flight(ticket=>send('createPaymentRequest',body,ticket));},
    async cancel(reason:string){if(active||!cancelReady()||!reason.trim()||reason.length>1000||!permitted(true,false))return;const body:CancelPayment={expected_version:state.request!.version,reason};await flight(ticket=>send('cancelPaymentRequest',body,ticket));},
    async retryOriginal(){
      if(active || !attempt || !state.retryAllowed || !retryableTarget() ||
        !permitted(true,attempt.operation==='createPaymentRequest'))return;
      const original=attempt;
      await flight(ticket=>send(original.operation,original.body,ticket,true));
    },
    async refresh(invalidate=true){if(invalidate){epoch++;publish({validated:false,reviewed:false,retryAllowed:false});}if(active){queuedRefresh=true;return;}await flight(async ticket=>{syncRecords();if(!await fetchContext(ticket))return;if(record)await confirm(ticket);else publish({message:'現在の会計資格を確認しました。'});});},
    invalidate(){epoch++;publish({validated:false,preview:undefined,reviewed:false,retryAllowed:false,...(!options.access().authenticated?{request:undefined,transaction:undefined,requests:[],history:[],token:''}:{}),message:'復帰後の現在資格と正本を確認しています。'});clearTimeout(timer);},
    async list(){if(active||!permitted())return;await flight(async ticket=>{
      try{const requests=await pages(cursor=>adapter.listPaymentRequests(scope.eventId,{scope:'SHOP',shop_id:scope.shopId,cursor}),ticket);if(!requests)return;
        // Other registers in the same authorized shop may be listed, but opening them never changes this register's scope.
        for(const p of requests)verifyPayment(p,{...scope,registerId:p.register_id});
        const history=await pages(cursor=>adapter.listTransactions(scope.eventId,{scope:'SHOP',shop_id:scope.shopId,cursor}),ticket);if(!history)return;
        for(const t of history){const p=requests.find(p=>p.transaction_id===t.transaction_id);if(!p)throw new Error('取引と自店舗会計の対応を確認できません。');verifyTransaction(t,p);}
        if(current(ticket))publish({requests,history,listError:undefined,records:stored(()=>recovery.records())});
      }catch(e){publish({listError:'一覧を更新できません。既存の未確認記録を保持しています。'});throw e;}
    });},
    async open(p:AmountPaymentRequest){if(active||record||!permitted()||p.register_id!==scope.registerId)return;await flight(async ticket=>{const value=verifyPayment(await adapter.getPaymentRequest(scope.eventId,p.payment_request_id),scope,p.payment_request_id);if(!current(ticket)||!permitted())return;await options.lease.run(async()=>{if(!current(ticket)||!await fetchContext(ticket)||!current(ticket)||!permitted())return;if(stored(()=>recovery.records()).length)throw new Error('既存の未確認記録を確認してください。');writeRecord({...scope,id:crypto.randomUUID(),operation:'createPaymentRequest',requestId:value.payment_request_id});started=now();});if(record&&current(ticket))await apply(value,ticket);});},
    async next(){if(active||!record||!permitted())return;await flight(async ticket=>{await confirm(ticket);if(!current(ticket)||!permitted())return;
      if(!confirmedEnd(ticket)){publish({message:'元要求の終端または成立取引が未確認です。'});return;}
      const expected=record;await options.lease.run(async()=>{
        if(!current(ticket)||record!==expected||!await fetchContext(ticket)||!current(ticket)||!permitted()||!stored(()=>recovery.matches(expected!)))return;
        await confirm(ticket,true);
        if(!current(ticket)||!permitted()||!confirmedEnd(ticket))return;
        const cancelResult=evidence?.status==='UNKNOWN' ? 'UNKNOWN' : undefined;
        stored(()=>recovery.finish(record!,evidence?.resolvedCreateId,cancelResult));epoch++;
        clearLocalRecord(stored(()=>recovery.records()),'次の会計を入力できます。');
      });
    });},
    suspend(){clearTimeout(timer);},
  };
  function confirmedEnd(ticket:number) {
    if(!record||evidence?.ticket!==ticket||evidence.identity!==identity(record))return false;
    if(record.key && evidence.status!=='REJECTED' && evidence.status!=='SUCCEEDED'){
      // A verified payment is irreversible even if the rate-limited cancellation is still UNKNOWN.
      if(evidence.status!=='UNKNOWN' || record.operation!=='cancelPaymentRequest' || !limitedOriginal() ||
        !state.validated || state.retryAt!==undefined || !state.request ||
        !['SUCCEEDED','DECLINED','EXPIRED','CANCELLED'].includes(state.request.status))return false;
    }
    if(!record.requestId)return record.operation==='createPaymentRequest' && evidence.status==='REJECTED';
    return state.request?.payment_request_id===record.requestId && terminal(state.request) &&
      (state.request.status==='SUCCEEDED'
        ? !!state.transaction && state.transaction.transaction_id===state.request.transaction_id
        : !state.transaction);
  }
  return controller;
}
export type RegisterController=ReturnType<typeof createRegisterController>;
