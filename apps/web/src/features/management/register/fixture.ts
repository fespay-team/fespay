import { ManagementReadError } from '../adapter';
import type { Page } from '../contracts';
import type { AmountPaymentRequest, CancelPayment, CreateAmountPayment, PaymentResult, PaymentTransaction, RegisterAccess, RegisterAdapter, RegisterContext, RegisterOperation, RegisterScope } from './contracts';
import { canonical, contextProblem, positiveMoney, uuid, version } from './model';
export const registerScenarios = ['normal','pending','lost-response','unknown','rate-limited','read-rate-limited','read-error','offline','auth-required','forbidden','update-required','stops-unknown'] as const;
export type RegisterScenario = typeof registerScenarios[number];
export const registerFailure = (status: number, code: string, message: string, retryAfter?: string) => new ManagementReadError(status, { code, message, request_id: 'm05-fixture', retryable: [202,429,500,503].includes(status) }, retryAfter);
type Command = { hash: string; scope:RegisterScope; result: PaymentResult; work?: () => Promise<AmountPaymentRequest>; failures?:number; retryAt?:number };
interface Token { actorId: string; eventId: string; expires: number; used: boolean }
/** Synthetic server shared by merchants and explicitly separate payer principals.
 * Controllers never own this store. GETs read canonical state and never settle pending POSTs.
 * Expiry is a separate worker; all writes use one server queue (not a DB/ledger simulation).
 */
export function createRegisterFixture(options: { context(scope: RegisterScope): Promise<RegisterContext>; now?: () => number; autoWorker?: boolean; initialStops?:string[] }) {
  const origin = performance.now(), epoch = Date.parse('2026-10-15T03:00:00Z'); let offset = 0;
  const now = () => (options.now?.() ?? epoch + performance.now() - origin) + offset;
  const time = () => new Date(now()).toISOString();
  const requests = new Map<string, AmountPaymentRequest>(), transactions = new Map<string, PaymentTransaction>();
  const origins = new Map<string,RegisterScope>();let policyScheduled=false, retryScheduled=false, disposed=false;
  const commands = new Map<string, Command>(), tokens = new Map<string, Token>();
  const balances = new Map<string, bigint>(), memberships = new Set<string>(), disabledPayers = new Set<string>();
  const stopped = new Set<string>(options.initialStops); let serviceStop = false;
  const cursors = new Map<string, { identity: string; offset: number }>();
  let queue: Promise<unknown> = Promise.resolve(), writes = 0;
  function serial<T>(f: () => Promise<T> | T): Promise<T> { const task = queue.then(f); queue = task.catch(() => {}); return task; }
  const workers = new Set<ReturnType<typeof setTimeout>>();
  function later(f: () => Promise<unknown>, ms = 1400) { if (options.autoWorker === false || disposed) return; const timer = setTimeout(() => { workers.delete(timer); void f().catch(() => {}); }, ms); workers.add(timer); }
  function expire() { for (const p of requests.values()) if (p.status === 'AWAITING_APPROVAL' && now() >= Date.parse(p.approval_expires_at)) { p.status = 'EXPIRED'; p.version = (BigInt(p.version) + 1n).toString(); p.checked_at = time(); } }
  function stopPending(eventId?: string, shopId?: string) { for (const p of requests.values()) if (p.status === 'AWAITING_APPROVAL' && (!eventId || p.event_id === eventId) && (!shopId || p.shop_id === shopId)) { p.status = 'CANCELLED'; p.version = (BigInt(p.version) + 1n).toString(); p.checked_at = time(); } }
  async function context(s: RegisterScope) { const c = structuredClone(await options.context(s)); c.stopped ||= serviceStop || stopped.has(s.eventId) || stopped.has(s.shopId); return c; }
  async function reconcile(){
    expire();
    for(const p of requests.values())if(p.status==='AWAITING_APPROVAL'){
      try{const c=await context(origins.get(p.payment_request_id)!);if(c.stopsKnown&&(c.stopped||!c.shop.accepting_new_payments||c.shop.status!=='OPEN')){p.status='CANCELLED';p.version=(BigInt(p.version)+1n).toString();p.checked_at=time();}}catch{/* Missing current conditions never imply a terminal outcome. */}
    }
  }
  function armPolicy(){if(options.autoWorker===false||policyScheduled)return;policyScheduled=true;later(async()=>{policyScheduled=false;await serial(reconcile);if([...requests.values()].some(p=>p.status==='AWAITING_APPROVAL'))armPolicy();},1000);}
  function armRetry() {
    if (options.autoWorker === false || disposed || retryScheduled) return;
    const pending = [...commands.values()].filter(e => e.work);
    if (!pending.length) return;
    retryScheduled = true;
    const delay = Math.max(1000, Math.min(...pending.map(e => (e.retryAt ?? now() + 1400) - now())));
    later(async () => { retryScheduled = false; await flush(true); }, delay);
  }
  function page<T>(values: T[], identity: string, query: { cursor?: string; limit?: number }): Page<T> {
    const size = query.limit ?? 50;
    if (!Number.isInteger(size) || size < 1 || size > 100) throw registerFailure(422,'VALIDATION_ERROR','一覧件数が不正です。');
    const prior = query.cursor ? cursors.get(query.cursor) : undefined;
    if (query.cursor && (!prior || prior.identity !== identity)) throw registerFailure(422,'VALIDATION_ERROR','カーソルの対象が異なります。');
    const start = prior?.offset ?? 0; let next_cursor: string | null = null;
    if (start + size < values.length) { next_cursor = crypto.randomUUID(); cursors.set(next_cursor,{identity,offset:start+size}); }
    return { items: structuredClone(values.slice(start,start+size)), next_cursor, checked_at: time() };
  }
  function merchant(scope: RegisterScope, access: () => RegisterAccess, scenario: () => RegisterScenario = () => 'normal'): RegisterAdapter {
    const faults = new Set<string>();
    async function authorize(eventId: string, mutation = false) {
      const a = access(); if (!a.authenticated || scenario() === 'auth-required') throw registerFailure(401,'AUTH_REQUIRED','同じ店舗担当者でログインしてください。');
      if (!a.online || scenario() === 'offline') throw new TypeError('fixture offline');
      if (eventId !== scope.eventId) throw registerFailure(404,'RESOURCE_NOT_FOUND','対象を確認できません。');
      const c = await context(scope);
      if (scenario() === 'stops-unknown') c.stopsKnown = false;
      if (scenario() === 'forbidden' || contextProblem(c,scope)) throw registerFailure(403,'FORBIDDEN','現在の会計権限・レジ割当がありません。');
      if (mutation && (!a.currentRevision || scenario() === 'update-required')) throw registerFailure(409,'CLIENT_UPDATE_REQUIRED','更新が必要です。既存結果は照会できます。');
      return c;
    }
    async function read(eventId: string) {
      await authorize(eventId);
      if (scenario() === 'read-error') throw registerFailure(503,'DEPENDENCY_UNAVAILABLE','正本を取得できません。');
      if (scenario() === 'read-rate-limited' && !faults.has('read429')) { faults.add('read429'); throw registerFailure(429,'RATE_LIMITED','照会の待機が必要です。','30'); }
    }
    function resource(id: string) { const p = requests.get(id); if (!p || p.event_id !== scope.eventId || p.shop_id !== scope.shopId) throw registerFailure(404,'RESOURCE_NOT_FOUND','対象を確認できません。'); return p; }
    function copy(p: AmountPaymentRequest) { return structuredClone({ ...p, checked_at: time() }); }
    async function command(eventId: string, operation: RegisterOperation, id: string | undefined, body: unknown, key: string, work: () => Promise<AmountPaymentRequest>) {
      // Every result, including a key conflict or an already committed result, requires current read authorization.
      await authorize(eventId);
      if (!/^[!-~]{1,128}$/.test(key)) throw registerFailure(422,'VALIDATION_ERROR','元キーが不正です。');
      const identity = canonical([scope.actorId,eventId,operation,key]), hash = canonical([operation,eventId,id,body]);
      return serial(async () => {
        await authorize(eventId);
        const previous = commands.get(identity);
        if (previous) {
          if(previous.scope.shopId!==scope.shopId||previous.scope.registerId!==scope.registerId)throw registerFailure(404,'RESOURCE_NOT_FOUND','元操作の対象を確認できません。');
          if (previous.hash !== hash) throw registerFailure(409,'IDEMPOTENCY_CONFLICT','元要求と内容が異なります。');
          if (previous.result.status === 'SUCCEEDED') return copy(resource(previous.result.resource.resource_id));
          if (previous.result.status === 'REJECTED') throw registerFailure(409,previous.result.rejection.code,previous.result.rejection.message);
          throw registerFailure(202,'REQUEST_IN_PROGRESS','元キーで結果を確認してください。');
        }
        await authorize(eventId,true);
        const fault = `${scenario()}:${operation}`;
        if (!faults.has(fault)) {
          faults.add(fault);
          if (scenario() === 'rate-limited') throw registerFailure(429,'RATE_LIMITED','元の内容とキーを保持して待機してください。','30');
          if (scenario() === 'unknown') throw new TypeError('fixture disconnected before acceptance');
        }
        const entry: Command = {hash,scope:structuredClone(scope),result:{status:'PENDING',checked_at:time()}};
        const execute = async () => {
          try {
            if(!access().authenticated||scenario()==='auth-required'||scenario()==='forbidden')throw registerFailure(403,'FORBIDDEN','現在の店舗主体を確認できません。');
            // Accepted work uses current server authorization, independent of client transport.
            const c = await context(scope);
            if (contextProblem(c,scope)) throw registerFailure(403,'FORBIDDEN','現在の会計権限がありません。');
            const p = await work(); entry.result = {status:'SUCCEEDED',resource:{resource_type:'payment_request',resource_id:p.payment_request_id,query_path:`/v1/events/${eventId}/payment-requests/${p.payment_request_id}`},checked_at:time()}; writes++; return copy(p);
          } catch (e) {
            if (e instanceof ManagementReadError && e.status >= 400 && e.status < 500 && e.status !== 429) { entry.result = {status:'REJECTED',rejection:{code:e.body.code,message:e.body.message},checked_at:time()}; entry.work = undefined; }
            else { entry.failures = (entry.failures ?? 0) + 1; entry.retryAt = now() + Math.min(30000, 1000 * 2 ** Math.min(5, entry.failures - 1)); }
            armRetry();
            throw e;
          }
        };
        entry.work = execute; commands.set(identity,entry);
        if (scenario() === 'pending' && !faults.has(`accepted-pending:${operation}`)) { faults.add(`accepted-pending:${operation}`); entry.retryAt = now() + 1400; armRetry(); throw registerFailure(202,'REQUEST_IN_PROGRESS','受理済みです。元キーで照会してください。'); }
        const result = await execute(); entry.work = undefined;
        if (scenario() === 'lost-response' && !faults.has(`lost:${operation}`)) { faults.add(`lost:${operation}`); throw new TypeError('fixture committed, response lost'); }
        return result;
      });
    }
    return {
      async context() { const c = await authorize(scope.eventId); if (scenario() === 'stops-unknown') c.stopsKnown = false; return c; },
      async resolveQrToken(body) {
        await read(body.event_id);
        if (body.purpose !== 'PAYMENT_B' || Object.keys(body).some(k => !['event_id','purpose','token'].includes(k))) throw registerFailure(422,'VALIDATION_ERROR','B支払用tokenが必要です。');
        const t = tokens.get(body.token);
        if (!t || t.eventId !== scope.eventId) throw registerFailure(404,'RESOURCE_NOT_FOUND','tokenを確認できません。');
        if (t.used || now() >= t.expires) throw registerFailure(409,t.used?'TOKEN_CONSUMED':'TOKEN_EXPIRED','支払QRを再確認してください。');
        return {purpose:'PAYMENT_B',event_id:scope.eventId,subject:{account_id:t.actorId,display_name:'DEMO 来場者',verification_code:'DEMO-B-1042'},expires_at:new Date(t.expires).toISOString()};
      },
      async createPaymentRequest(eventId,body,key) {
        if (Object.keys(body).sort().join() !== ['amount','basis','mode','payer_token','register_id','shop_id'].join() || body.mode !== 'B' || body.basis !== 'AMOUNT' || !positiveMoney(body.amount) || body.shop_id !== scope.shopId || body.register_id !== scope.registerId || typeof body.payer_token !== 'string') throw registerFailure(422,'VALIDATION_ERROR','会計本文が不正です。');
        const fixed = structuredClone(body);
        return command(eventId,'createPaymentRequest',undefined,fixed,key,async () => {
          const c = await context(scope), problem = contextProblem(c,scope,true,now()); if (problem) throw registerFailure(409,'INVALID_STATE',problem);
          if(scenario()==='stops-unknown')throw registerFailure(503,'DEPENDENCY_UNAVAILABLE','停止情報を確認できません。');
          expire(); const t = tokens.get(fixed.payer_token);
          if (!t || t.eventId !== eventId) throw registerFailure(404,'RESOURCE_NOT_FOUND','支払tokenを確認できません。');
          if (t.used || now() >= t.expires) throw registerFailure(409,t.used?'TOKEN_CONSUMED':'TOKEN_EXPIRED','QRは失効または関連付け済みです。');
          if (disabledPayers.has(t.actorId) || !memberships.has(`${eventId}:${t.actorId}`)) throw registerFailure(403,'FORBIDDEN','来場者の現在参加を確認できません。');
          if ([...requests.values()].some(p => p.event_id === eventId && p.payer_account_id === t.actorId && p.status === 'AWAITING_APPROVAL')) throw registerFailure(409,'INVALID_STATE','別の会計を確認中です。');
          const p: AmountPaymentRequest = {payment_request_id:crypto.randomUUID(),event_id:eventId,shop_id:fixed.shop_id,register_id:fixed.register_id,mode:'B',basis:'AMOUNT',amount:fixed.amount,currency:'JPY',content_version:'1',version:'1',status:'AWAITING_APPROVAL',payer_account_id:t.actorId,approval_expires_at:new Date(now()+180000).toISOString(),created_at:time(),checked_at:time()};
          t.used = true; requests.set(p.payment_request_id,p);origins.set(p.payment_request_id,structuredClone(scope));armPolicy();return p;
        });
      },
      async getPaymentRequest(eventId,id) { await read(eventId); return copy(resource(id)); },
      async cancelPaymentRequest(eventId,id,body,key) {
        if (!version(body.expected_version) || typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 1000 || Object.keys(body).some(k => !['expected_version','reason'].includes(k))) throw registerFailure(422,'VALIDATION_ERROR','取消理由・版が不正です。');
        const fixed: CancelPayment = structuredClone(body);
        return command(eventId,'cancelPaymentRequest',id,fixed,key,async () => {
          expire(); const p = resource(id);
          if (p.register_id !== scope.registerId || p.version !== fixed.expected_version || p.status !== 'AWAITING_APPROVAL') throw registerFailure(409,'VERSION_CONFLICT','最新の会計状態を確認してください。');
          p.status = 'CANCELLED'; p.version = (BigInt(p.version)+1n).toString(); p.checked_at = time(); return p;
        });
      },
      async getMyTransactionResultByKey(eventId,operation,key) { await read(eventId); if (!['createPaymentRequest','cancelPaymentRequest'].includes(operation)) throw registerFailure(422,'VALIDATION_ERROR','操作が不正です。'); const entry=commands.get(canonical([scope.actorId,eventId,operation,key]));if(entry&&(entry.scope.shopId!==scope.shopId||entry.scope.registerId!==scope.registerId))throw registerFailure(404,'RESOURCE_NOT_FOUND','元操作の対象を確認できません。');return structuredClone(entry?.result ?? {status:'UNKNOWN',checked_at:time()}); },
      async listPaymentRequests(eventId,q) { await read(eventId); if(q.scope!=='SHOP'||q.shop_id!==scope.shopId)throw registerFailure(403,'FORBIDDEN','自店舗のみ照会できます。'); return page([...requests.values()].filter(p=>p.event_id===eventId&&p.shop_id===q.shop_id).map(copy),canonical([scope.actorId,eventId,q.shop_id,'requests']),q); },
      async getTransaction(eventId,id) { await read(eventId); const t=transactions.get(id); if(!t||![...requests.values()].some(p=>p.event_id===eventId&&p.shop_id===scope.shopId&&p.transaction_id===id))throw registerFailure(404,'RESOURCE_NOT_FOUND','取引を確認できません。');return structuredClone(t); },
      async listTransactions(eventId,q) { await read(eventId); if(q.scope!=='SHOP'||q.shop_id!==scope.shopId)throw registerFailure(403,'FORBIDDEN','自店舗のみ照会できます。'); const ids=new Set([...requests.values()].filter(p=>p.event_id===eventId&&p.shop_id===q.shop_id).map(p=>p.transaction_id));return page([...transactions.values()].filter(t=>ids.has(t.transaction_id)).sort((a,b)=>b.occurred_at.localeCompare(a.occurred_at)||b.transaction_id.localeCompare(a.transaction_id)),canonical([scope.actorId,eventId,q.shop_id,'transactions']),q); },
    };
  }
  async function flush(onlyDue = false) { return serial(async () => { try { for (const entry of commands.values()) if(entry.work && (!onlyDue || now() >= (entry.retryAt ?? 0))) { const work=entry.work; try {await work();entry.work=undefined;}catch { /* Technical errors retain accepted work; business rejections are terminal. */ } } await reconcile(); } finally { armRetry(); } }); }
  /** Explicitly different principal. Never part of RegisterAdapter or merchant controller. */
  function payer(actorId: string) {
    const active = (eventId: string) => { if (!memberships.has(`${eventId}:${actorId}`)||disabledPayers.has(actorId))throw registerFailure(403,'FORBIDDEN','本人参加を確認できません。'); };
    return {
      issueQrToken(eventId: string) { active(eventId); const token=crypto.randomUUID()+crypto.randomUUID(); tokens.set(token,{actorId,eventId,expires:now()+60000,used:false});return {purpose:'PAYMENT_B' as const,event_id:eventId,token,expires_at:new Date(now()+60000).toISOString()}; },
      async approvePaymentRequest(scope: RegisterScope,id: string,body: {expected_version:string;content_version:string;approved:true}) {
        const fixed = structuredClone(body);
        return serial(async () => {
          active(scope.eventId); expire(); const p=requests.get(id);
          if(!p||p.event_id!==scope.eventId||p.shop_id!==scope.shopId||p.register_id!==scope.registerId||p.payer_account_id!==actorId)throw registerFailure(403,'FORBIDDEN','関連付け本人だけが承認できます。');
          if(fixed.approved!==true||fixed.content_version!==p.content_version||!version(fixed.expected_version))throw registerFailure(422,'VALIDATION_ERROR','明示承認と固定内容版が必要です。');
          if(p.status==='SUCCEEDED')return structuredClone(p);
          const origin = origins.get(id);
          if (!origin) throw registerFailure(409,'INVALID_STATE','元の会計資格を確認できません。');
          const c = await context(origin);
          active(p.event_id); expire();
          const problem=contextProblem(c,origin,true,now());
          if(problem)throw registerFailure(409,'INVALID_STATE',problem);
          if(fixed.expected_version!==p.version||fixed.content_version!==p.content_version||p.status!=='AWAITING_APPROVAL'||now()>=Date.parse(p.approval_expires_at)||serviceStop||stopped.has(p.event_id)||stopped.has(p.shop_id))throw registerFailure(409,'INVALID_STATE','現在の会計・承認期限を確認してください。');
          const bucket=`${p.event_id}:${actorId}`, balance=balances.get(bucket)??0n;
          if(balance<BigInt(p.amount))throw registerFailure(409,'INSUFFICIENT_BALANCE','利用可能額が不足しています。');
          const transactionId=crypto.randomUUID(); balances.set(bucket,balance-BigInt(p.amount)); p.status='SUCCEEDED';p.version=(BigInt(p.version)+1n).toString();p.transaction_id=transactionId;p.checked_at=time();
          transactions.set(transactionId,{transaction_id:transactionId,event_id:p.event_id,type:'PAYMENT',status:'SUCCEEDED',amount:p.amount,currency:'JPY',occurred_at:time()});return structuredClone(p);
        });
      },
      async declinePaymentRequest(eventId:string,id:string,expected_version:string) {return serial(()=>{active(eventId);expire();const p=requests.get(id);if(!p||p.event_id!==eventId||p.payer_account_id!==actorId)throw registerFailure(403,'FORBIDDEN','本人だけが拒否できます。');if(p.status!=='AWAITING_APPROVAL'||p.version!==expected_version)throw registerFailure(409,'INVALID_STATE','現在状態を確認してください。');p.status='DECLINED';p.version=(BigInt(p.version)+1n).toString();return structuredClone(p);});},
    };
  }
  return {merchant,payer,flush,context,serverTime:now,
    seedPayer(actorId:string,eventId:string,amount='100000') {if(!uuid(actorId)||!uuid(eventId)||!/^\d{1,30}$/.test(amount))throw new Error('Invalid seed');memberships.add(`${eventId}:${actorId}`);balances.set(`${eventId}:${actorId}`,BigInt(amount));},
    setPayerActive(actorId:string,active:boolean){if(active)disabledPayers.delete(actorId);else disabledPayers.add(actorId);},
    async advance(ms:number){offset+=ms;await serial(expire);},
    async setStop(id:string,active:boolean){if(!uuid(id))throw new Error('Invalid stop target');await serial(()=>{if(active){stopped.add(id);for(const p of requests.values())if((p.event_id===id||p.shop_id===id)&&p.status==='AWAITING_APPROVAL'){p.status='CANCELLED';p.version=(BigInt(p.version)+1n).toString();p.checked_at=time();}}else stopped.delete(id);});},
    async setServiceStop(active:boolean){await serial(()=>{serviceStop=active;if(active)stopPending();});},
    inspect(){return structuredClone({requests:[...requests.values()],transactions:[...transactions.values()],writes,balances:Object.fromEntries([...balances].map(([k,v])=>[k,v.toString()]))});},
    dispose(){disposed=true;for(const timer of workers)clearTimeout(timer);workers.clear();policyScheduled=false;retryScheduled=false;},
  };
}
export type RegisterFixture = ReturnType<typeof createRegisterFixture>;
