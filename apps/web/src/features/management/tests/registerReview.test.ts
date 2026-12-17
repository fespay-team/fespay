import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { registerHarness, createBody } from './registerSupport';
import { createRegisterController } from '../register/controller';
import { createRegisterFixture } from '../register/fixture';
import { createRegisterWorkspace } from '../register/workspace';
import { profiles } from '../fixtures';
import type { RegisterAdapter } from '../register/contracts';
import { contextProblem } from '../register/model';
import { registerFailure } from '../register/fixture';

async function drain() { for (let i = 0; i < 60; i++) await Promise.resolve(); }
async function tick(t: TestContext, h: ReturnType<typeof registerHarness>, ms: number) { h.advance(ms); t.mock.timers.tick(ms); await drain(); }
function controlled(h: ReturnType<typeof registerHarness>, adapter: RegisterAdapter = h.adapter, poll = false) {
  return createRegisterController({ scope: h.scope, adapter, recovery: h.recovery, access: () => h.access,
    lease: { run: async f => f() }, now: h.mono, poll });
}
async function prepare(h: ReturnType<typeof registerHarness>, c: ReturnType<typeof controlled>, amount = '1000', payerId = h.payerId) {
  await c.load(); c.edit(h.server.payer(payerId).issueQrToken(h.scope.eventId).token, amount);
  await c.resolve(); c.review(true);
}

for (const mode of ['pending', 'unknown'] as const) test(`P1-01 restored ${mode} cancellation cannot replace the original key`, async () => {
  const h = registerHarness(); await h.create(); h.scenario(mode); await h.c.cancel('first cancellation');
  const original = h.recovery.records()[0]; assert.equal(original.operation, 'cancelPaymentRequest');
  const restored = h.controller(); await restored.load();
  assert.equal(restored.getSnapshot().commandStatus, mode === 'pending' ? 'PENDING' : 'UNKNOWN');
  assert.equal(restored.getSnapshot().request?.status, 'AWAITING_APPROVAL');
  const before = h.sends(); await restored.cancel('must not replace');
  assert.equal(h.sends(), before); assert.deepEqual(h.recovery.records(), [original]);
});

test('P1-01 a durably rejected cancel with canonical pending request may be explicitly cancelled again', async () => {
  const h = registerHarness(); const p = await h.create();
  await assert.rejects(h.adapter.cancelPaymentRequest(h.scope.eventId, p.payment_request_id, { expected_version: '999', reason: 'stale version' }, 'rejected-cancel'));
  const old = h.recovery.records()[0];
  h.recovery.put({ ...old, operation: 'cancelPaymentRequest', key: 'rejected-cancel' }, old);
  const restored = h.controller(); await restored.load();
  assert.equal(restored.getSnapshot().commandStatus, 'REJECTED');
  await restored.cancel('confirmed final rejection, retry explicitly');
  assert.equal(restored.getSnapshot().request?.status, 'CANCELLED');
  assert.notEqual(restored.getSnapshot().record?.key, 'rejected-cancel');
});

test('P1-02 another valid cashier cannot substitute for the revoked originating cashier at approval', async () => {
  const h = registerHarness(); const p = await h.create(); h.context.grants[5].active = false;
  const replacement = { ...h.scope, actorId: profiles[0].accountId };
  // Grant 0 independently authorizes this replacement on this exact shop/register.
  assert.ok(h.context.grants[0].active && h.context.grants[0].account_id === replacement.actorId);
  assert.ok(h.context.grants[0].scope.register_ids?.includes(replacement.registerId));
  await assert.rejects(h.payer.approvePaymentRequest(replacement, p.payment_request_id,
    { expected_version: p.version, content_version: p.content_version, approved: true }));
  assert.equal(h.server.inspect().transactions.length, 0);
});

test('P1-02 payer participation is rechecked after asynchronous context acquisition', async () => {
  const h = registerHarness(); let hold = false, release!: () => void, entered!: () => void;
  const barrier = new Promise<void>(r => { entered = r; });
  const server = createRegisterFixture({ autoWorker: false, now: h.server.serverTime, context: async () => {
    if (hold) { entered(); await new Promise<void>(r => { release = r; }); }
    return structuredClone(h.context);
  } });
  server.seedPayer(h.payerId, h.scope.eventId); const payer = server.payer(h.payerId);
  const a = server.merchant(h.scope, () => h.access);
  const p = await a.createPaymentRequest(h.scope.eventId, createBody(h, payer.issueQrToken(h.scope.eventId).token), 'create');
  hold = true;
  const approval = payer.approvePaymentRequest(h.scope, p.payment_request_id, { expected_version: p.version, content_version: p.content_version, approved: true });
  await barrier; server.setPayerActive(h.payerId, false); hold = false; release();
  await assert.rejects(approval); assert.equal(server.inspect().transactions.length, 0); server.dispose();
});

test('P2-01 first payment after a long idle screen still polls from its own start', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); const h = registerHarness(), c = controlled(h, h.adapter, true);
  const unsubscribe = c.subscribe(() => {}); t.after(() => { unsubscribe(); c.suspend(); });
  await c.load(); await tick(t, h, 125000); await prepare(h, c); await c.create();
  const p = c.getSnapshot().request!;
  await h.payer.approvePaymentRequest(h.scope, p.payment_request_id, { expected_version: p.version, content_version: p.content_version, approved: true });
  await tick(t, h, 2000); assert.equal(c.getSnapshot().phase, 'succeeded');
});

test('P2-01 known approval waiting remains automatically observable past 120s until the 180s terminal state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); const h = registerHarness(), c = controlled(h, h.adapter, true);
  const unsubscribe = c.subscribe(() => {}); t.after(() => { unsubscribe(); c.suspend(); });
  await prepare(h, c); await c.create(); await tick(t, h, 125000);
  await tick(t, h, 55000); await h.server.advance(0); await tick(t, h, 5000);
  assert.equal(c.getSnapshot().request?.status, 'EXPIRED');
});

test('P2-01 unresolved command polls 2s then 5s and exposes manual checking after two minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); const h = registerHarness(); h.scenario('unknown'); let reads = 0;
  const c = controlled(h, { ...h.adapter, getMyTransactionResultByKey: async (...args) => { reads++; return h.adapter.getMyTransactionResultByKey(...args); } }, true);
  const unsubscribe = c.subscribe(() => {}); t.after(() => { unsubscribe(); c.suspend(); });
  await c.load(); await tick(t, h, 125000); await prepare(h, c); await c.create();
  await tick(t, h, 1999); assert.equal(reads, 0); await tick(t, h, 1); assert.equal(reads, 1);
  await tick(t, h, 28000); const before = reads;
  await tick(t, h, 4999); assert.equal(reads, before); await tick(t, h, 1); assert.ok(reads > before);
  await tick(t, h, 90000);
  assert.equal((c.getSnapshot() as { manualCheck?: boolean }).manualCheck, true);
  assert.ok(c.getSnapshot().record); assert.equal(h.sends(), 1);
});

test('P2-02 accepted worker retries a transient context outage without manual flush or client GET', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); const h = registerHarness(); let outage = false, failedCalls = 0;
  const server = createRegisterFixture({ now: h.server.serverTime, context: async () => {
    if (outage) { failedCalls++; throw new Error('temporary source outage'); } return structuredClone(h.context);
  } }); t.after(server.dispose); server.seedPayer(h.payerId, h.scope.eventId);
  const a = server.merchant(h.scope, () => h.access, () => 'pending');
  await assert.rejects(a.createPaymentRequest(h.scope.eventId, createBody(h, server.payer(h.payerId).issueQrToken(h.scope.eventId).token), 'accepted'));
  outage = true; await tick(t, h, 1400); assert.ok(failedCalls > 0); assert.equal(server.inspect().requests.length, 0);
  outage = false; await tick(t, h, 1000); await tick(t, h, 2000);
  assert.equal(server.inspect().requests.length, 1); assert.equal(server.inspect().writes, 1);
});

test('P2-03 an initialized idle controller adopts a newly shared record and stays query-only on UNKNOWN', async () => {
  const h = registerHarness(); await h.c.load();
  const external = { ...h.scope, id: crypto.randomUUID(), operation: 'createPaymentRequest' as const, key: 'other-tab' };
  h.recovery.put(external); await h.c.refresh();
  assert.equal(h.c.getSnapshot().record?.key, 'other-tab');
  assert.equal(h.c.getSnapshot().commandStatus, 'UNKNOWN');
  await h.c.create(); assert.equal(h.sends(), 0); assert.ok(h.c.getSnapshot().locked);
});

test('P2-03 workspace refresh rebinds its initialized controller to an added recovery record', async () => {
  const h = registerHarness(), w = createRegisterWorkspace(h.storage, h.server, () => h.access);
  const c = w.controller(h.scope, () => 'normal'); await c.load();
  h.recovery.put({ ...h.scope, id: crypto.randomUUID(), operation: 'createPaymentRequest', key: 'shared-key' });
  await w.revalidate(); assert.equal(c.getSnapshot().record?.key, 'shared-key'); assert.ok(w.getSnapshot().locked); w.dispose();
});

test('additional safety: PENDING once observed prevents a later UNKNOWN from reviving a 429 resend', async () => {
  const h = registerHarness(); h.scenario('rate-limited'); let status: 'PENDING' | 'UNKNOWN' = 'PENDING';
  const c = controlled(h, { ...h.adapter, getMyTransactionResultByKey: async () => ({ status, checked_at: new Date().toISOString() }) });
  await prepare(h, c); await c.create(); h.advance(30000); await c.refresh();
  assert.equal(c.getSnapshot().commandStatus, 'PENDING'); status = 'UNKNOWN'; await c.refresh();
  const before = h.sends(); await c.retryOriginal(); assert.equal(h.sends(), before); assert.equal(c.getSnapshot().retryAllowed, false);
});

function deferredLease() {
  let hold=false, entered!:()=>void, release!:()=>void;
  let barrier=Promise.resolve();
  return {run:async<T>(f:()=>Promise<T>)=>{if(hold){entered();await new Promise<void>(r=>{release=r;});hold=false;}return f();},
    arm(){hold=true;barrier=new Promise<void>(r=>{entered=r;});},wait:()=>barrier,release:()=>release()};
}

for(const operation of ['create','cancel','retry','open','next'] as const)for(const change of ['generation','grant','record'] as const)
test(`P2-03 ${operation} rechecks ${change} after waiting for its lease`,async()=>{
  const h=registerHarness(),lease=deferredLease();
  const c=createRegisterController({scope:h.scope,adapter:h.adapter,recovery:h.recovery,access:()=>h.access,lease,now:h.mono,poll:false});
  let request:Awaited<ReturnType<typeof h.create>>|undefined;
  if(operation==='open'){
    await c.load();request=await h.adapter.createPaymentRequest(h.scope.eventId,createBody(h,h.payer.issueQrToken(h.scope.eventId).token),'list-request');
  }else{
    if(operation==='retry')h.scenario('rate-limited');
    await prepare(h,c);await c.create();
    if(operation==='retry'){h.advance(30000);await c.refresh();assert.equal(c.getSnapshot().retryAllowed,true);}
    if(operation==='next'){await c.cancel('terminal before next');assert.equal(c.getSnapshot().request?.status,'CANCELLED');}
  }
  const before=h.sends();
  // Create needs an unlocked draft rather than an already submitted request.
  if(operation==='create'){await c.cancel('prepare terminal');await c.next();await prepare(h,c);}
  lease.arm();
  const beforeAction=h.sends();
  const action=operation==='create'?c.create():operation==='cancel'?c.cancel('cancel'):operation==='retry'?c.retryOriginal():operation==='open'?c.open(request!):c.next();
  await lease.wait();
  if(change==='generation')c.invalidate();
  if(change==='grant')h.context.grants[5].active=false;
  if(change==='record'){
    const old=h.recovery.records()[0];
    h.recovery.put({...h.scope,id:old?.id??crypto.randomUUID(),operation:'cancelPaymentRequest',key:'newer-tab-key',...(old?.requestId?{requestId:old.requestId}:{})},old);
  }
  const records=h.recovery.records();lease.release();await action;
  assert.equal(h.sends(),beforeAction);assert.deepEqual(h.recovery.records(),records);
  if(change==='record')assert.equal(h.recovery.records()[0].key,'newer-tab-key');
  assert.ok(h.sends()>=before);
});

test('P2-03 changed same-id shared record replaces local operation without retaining resend body',async()=>{
  const h=registerHarness();h.scenario('rate-limited');await h.create();const old=h.recovery.records()[0];
  h.recovery.put({...old,operation:'cancelPaymentRequest',key:'replacement'},old);h.advance(30000);await h.c.refresh();
  assert.equal(h.c.getSnapshot().record?.key,'replacement');assert.equal(h.c.getSnapshot().retryAllowed,false);
  await h.c.retryOriginal();assert.equal(h.sends(),1);
});

test('P2-03 foreign scope stays separate and blocks POST even after the originating tab closes',async()=>{
  const h=registerHarness();await h.c.load();const other={...h.scope,shopId:'00000002-0000-4000-8000-000000000002',id:crypto.randomUUID(),operation:'createPaymentRequest' as const,key:'foreign-shop'};
  h.recovery.put(other);await h.c.refresh();h.c.edit('anything','500');await h.c.create();
  assert.equal(h.c.getSnapshot().record,undefined);assert.ok(h.c.getSnapshot().locked);assert.equal(h.sends(),0);assert.deepEqual(h.recovery.records(),[other]);
});

test('P2-03 stale controller cannot delete or update a replacement journal after local record removal',async()=>{
  const h=registerHarness();await h.create();await h.c.cancel('terminal');const old=h.recovery.records()[0];h.recovery.remove(old);
  const replacement={...h.scope,id:crypto.randomUUID(),operation:'createPaymentRequest' as const,key:'another-accounting'};h.recovery.put(replacement);
  await h.c.refresh();await h.c.next();await h.c.cancel('stale');
  assert.deepEqual(h.recovery.records(),[replacement]);assert.ok(h.c.getSnapshot().locked);assert.equal(h.sends(),2);
});

test('P2-03 observed PENDING is monotonic durable metadata across controller recreation',async()=>{
  const h=registerHarness();h.scenario('rate-limited');const c=controlled(h,{...h.adapter,getMyTransactionResultByKey:async()=>({status:'PENDING',checked_at:new Date().toISOString()})});
  await prepare(h,c);await c.create();h.advance(30000);await c.refresh();assert.equal(h.recovery.records()[0].pendingObserved,true);
  const restored=h.controller();await restored.load();assert.equal(restored.getSnapshot().commandStatus,'UNKNOWN');await restored.retryOriginal();await restored.create();assert.equal(h.sends(),1);
});

test('P2-03 recovery refuses removal of PENDING evidence for the same operation and key',()=>{
  const h=registerHarness(),record={...h.scope,id:crypto.randomUUID(),operation:'createPaymentRequest' as const,key:'observed',pendingObserved:true as const};h.recovery.put(record);
  const {pendingObserved:_,...stripped}=record;
  assert.throws(()=>h.recovery.put(stripped,record));assert.deepEqual(h.recovery.records(),[record]);
});

test('additional safety: distinct payers A and B never share amount, confirmation, request or transaction',async()=>{
  const h=registerHarness();const first=await h.create('1000');await h.payer.approvePaymentRequest(h.scope,first.payment_request_id,{expected_version:first.version,content_version:first.content_version,approved:true});await h.c.refresh();const txA=h.c.getSnapshot().transaction!;
  await h.c.next();const empty=h.c.getSnapshot();for(const key of ['request','transaction','preview','record','commandStatus'] as const)assert.equal(empty[key],undefined);assert.equal(empty.reviewed,false);assert.equal(empty.amount,'');assert.equal(empty.token,'');
  const payerB='00000008-0000-4000-8000-000000000002';h.server.seedPayer(payerB,h.scope.eventId);await prepare(h,h.c,'500',payerB);assert.equal(h.c.getSnapshot().preview?.subject.account_id,payerB);await h.c.create();const second=h.c.getSnapshot().request!;
  assert.notEqual(second.payment_request_id,first.payment_request_id);assert.equal(second.payer_account_id,payerB);assert.equal(second.amount,'500');assert.equal(h.c.getSnapshot().transaction,undefined);assert.equal(h.c.getSnapshot().reviewed,false);
  await h.server.payer(payerB).approvePaymentRequest(h.scope,second.payment_request_id,{expected_version:second.version,content_version:second.content_version,approved:true});await h.c.refresh();assert.notEqual(h.c.getSnapshot().transaction!.transaction_id,txA.transaction_id);await h.c.list();assert.equal(h.c.getSnapshot().history.length,2);
});

test('additional safety: QR race uses two independently authorized shops and distinct registers',async()=>{
  const h=registerHarness();const b={...h.scope,shopId:'00000002-0000-4000-8000-000000000002',registerId:'00000006-0000-4000-8000-000000000002'};
  h.context.grants.push({...structuredClone(h.context.grants[5]),grant_id:crypto.randomUUID(),scope:{role:'CASHIER',permissions:['CREATE_PAYMENT_REQUEST'],shop_id:b.shopId,register_ids:[b.registerId]}});
  const adapterB=h.server.merchant(b,()=>h.access);
  assert.equal(contextProblem(await h.adapter.context(),h.scope,true,h.server.serverTime()),undefined);
  assert.equal(contextProblem(await adapterB.context(),b,true,h.server.serverTime()),undefined);
  const token=h.payer.issueQrToken(h.scope.eventId).token;
  const results=await Promise.allSettled([h.adapter.createPaymentRequest(h.scope.eventId,createBody(h,token),'race-a'),adapterB.createPaymentRequest(b.eventId,{...createBody(h,token),shop_id:b.shopId,register_id:b.registerId},'race-b')]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);const loser=results.find(r=>r.status==='rejected') as PromiseRejectedResult;
  assert.equal(loser.reason.status,409);assert.equal(loser.reason.body.code,'TOKEN_CONSUMED');assert.equal(h.server.inspect().requests.length,1);
});

test('P2-02 technical retry backs off, revalidates qualification and never reruns final business rejection',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const h=registerHarness();let outage=true,calls=0;
  const server=createRegisterFixture({now:h.server.serverTime,context:async()=>{calls++;if(outage)throw new Error('temporary');return structuredClone(h.context);}});t.after(server.dispose);
  server.seedPayer(h.payerId,h.scope.eventId);outage=false;const a=server.merchant(h.scope,()=>h.access,()=> 'pending');
  await assert.rejects(a.createPaymentRequest(h.scope.eventId,createBody(h,server.payer(h.payerId).issueQrToken(h.scope.eventId).token),'retry'));
  outage=true;await tick(t,h,1400);const n=calls;await tick(t,h,999);assert.equal(calls,n);await tick(t,h,1);assert.ok(calls>n);const n2=calls;await tick(t,h,1999);assert.equal(calls,n2);
  outage=false;h.context.grants[5].active=false;await tick(t,h,1);h.context.grants[5].active=true;
  assert.equal((await a.getMyTransactionResultByKey(h.scope.eventId,'createPaymentRequest','retry')).status,'REJECTED');const settled=calls;await tick(t,h,60000);assert.equal(calls,settled);assert.equal(server.inspect().writes,0);assert.equal(server.inspect().requests.length,0);
});

test('P2-01 reconnect and full 429 wait preserve automatic canonical expiry verification',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const h=registerHarness();let rate=false;
  const c=controlled(h,{...h.adapter,getPaymentRequest:async(...a)=>{if(rate){rate=false;throw registerFailure(429,'RATE_LIMITED','wait','30');}return h.adapter.getPaymentRequest(...a);}},true);
  const unsub=c.subscribe(()=>{});t.after(()=>{unsub();c.suspend();});await prepare(h,c);await c.create();h.access.online=false;c.invalidate();await tick(t,h,125000);h.access.online=true;rate=true;await c.refresh();assert.equal(c.getSnapshot().retryAt,155000);
  await tick(t,h,29999);assert.equal(c.getSnapshot().validated,false);await tick(t,h,1);assert.equal(c.getSnapshot().request?.status,'AWAITING_APPROVAL');await tick(t,h,30000);await h.server.advance(0);await tick(t,h,5000);assert.equal(c.getSnapshot().request?.status,'EXPIRED');assert.equal(h.sends(),1);
});
