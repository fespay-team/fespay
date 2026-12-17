import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHarness } from './registerSupport';
import { createRegisterController } from '../register/controller';
import { registerFailure } from '../register/fixture';
import type { RegisterRecord } from '../register/recovery';

type Harness = ReturnType<typeof registerHarness>;
async function approve(h: Harness) {
  const p = h.c.getSnapshot().request!;
  await h.payer.approvePaymentRequest(h.scope, p.payment_request_id, { expected_version:p.version, content_version:p.content_version, approved:true });
}

test('R2 missed storage event releases only the completed command and adopts the next live journal', async () => {
  const h = registerHarness(), peer = h.controller();
  await h.create(); await peer.load(); await approve(h); await h.c.next();
  assert.equal(h.recovery.records().length, 0);
  await h.create('700'); const second = h.c.getSnapshot().record!;
  await peer.refresh(); assert.deepEqual(peer.getSnapshot().record, second);
  await approve(h); await h.c.next(); await peer.refresh();
  assert.equal(peer.getSnapshot().locked, false); assert.equal(peer.getSnapshot().phase, 'input');
  assert.equal(peer.getSnapshot().transaction, undefined); assert.equal(h.sends(), 2);
});

test('R2 failure to persist terminal proof leaves the live record intact', async () => {
  const h = registerHarness(); await h.create(); await approve(h);
  const before = h.recovery.records(); h.storage.setItem = () => { throw new Error('quota'); };
  await h.c.next(); assert.deepEqual(h.recovery.records(), before); assert.ok(h.c.getSnapshot().locked);
});

for (const nextPayment of [false,true]) test(`R2-A observer misses create request ID until terminal, new payment=${nextPayment}`, async t => {
  const origin=registerHarness(), otherServer=registerHarness();
  const observer=origin.controller(otherServer.adapter);
  const post=origin.adapter.createPaymentRequest;
  t.mock.method(origin.adapter,'createPaymentRequest',async (...args:Parameters<typeof post>)=>{
    await observer.refresh();
    const early=observer.getSnapshot().record;
    assert.ok(early); assert.equal(early.key,args[2]); assert.equal(early.requestId,undefined);
    return post(...args);
  });
  await origin.create(); t.mock.restoreAll();
  const first=origin.c.getSnapshot().record!;
  assert.ok(first.requestId); assert.equal(observer.getSnapshot().record?.id,first.id);
  await approve(origin); await origin.c.next();
  assert.equal(origin.recovery.records().length,0);
  if(nextPayment) await origin.create('700');
  assert.equal(observer.getSnapshot().record?.requestId,undefined);
  await observer.refresh();
  assert.deepEqual(observer.getSnapshot().record,origin.c.getSnapshot().record);
  assert.equal(observer.getSnapshot().locked,nextPayment);
  assert.equal(observer.getSnapshot().transaction,undefined);
  assert.notEqual(observer.getSnapshot().phase,'succeeded');
  assert.equal(otherServer.sends(),0); assert.equal(origin.sends(),nextPayment?2:1);
});

test('R2 plain deletion and unreadable storage never release the observer', async () => {
  const h = registerHarness(); await h.create(); const peer = h.controller(); await peer.load();
  const r = h.recovery.records()[0]; h.recovery.remove(r); await peer.refresh();
  assert.deepEqual(peer.getSnapshot().record,r);
  h.storage.setItem(`fespay:m05:v1:${r.actorId}:record:${r.id}`,'{'); await peer.refresh();
  assert.ok(peer.getSnapshot().storageError); assert.deepEqual(peer.getSnapshot().record,r);
});

test('R2 receipt expires after a day and is removed on the next new journal in its event', async t => {
  const h = registerHarness(), peer = h.controller(); await h.create(); await peer.load();
  const r = h.recovery.records()[0]; await approve(h); await h.c.next();
  const slot = [...h.data.keys()].find(k=>k.endsWith(r.id))!;
  const receipt = JSON.parse(h.data.get(slot)!);
  assert.deepEqual(Object.keys(receipt).sort(), [...Object.keys(r),'finishedAt','terminalConfirmed','keyResolvedRequest'].sort());
  t.mock.method(Date,'now',()=>receipt.finishedAt+86400000);
  await peer.refresh(); assert.deepEqual(peer.getSnapshot().record,r);
  await h.create('700'); assert.ok(!h.data.has(slot)); assert.equal(h.recovery.records().length,1);
});

test('R2 UNKNOWN for the original command cannot publish a receipt for a paid resource', async () => {
  const h = registerHarness(); await h.create(); await approve(h);
  const original=h.recovery.records()[0];
  const c=h.controller({...h.adapter,getMyTransactionResultByKey:async()=>({status:'UNKNOWN',checked_at:new Date().toISOString()})});
  await c.load(); await c.next(); assert.deepEqual(h.recovery.records(),[original]); assert.ok(c.getSnapshot().record);
});

for (const variant of ['wrong-key','other-operation','different-known-ID','legacy-early','legacy-known','expired','no-receipt','corrupt'] as const) {
  test(`R2-A terminal matching safeguards: ${variant}`, async t => {
    const h=registerHarness(), peer=registerHarness();
    await h.create(); const record=h.recovery.records()[0];
    const local={...record};
    if(variant==='different-known-ID') local.requestId=crypto.randomUUID();
    else if(variant!=='legacy-known') delete local.requestId;
    if(variant==='wrong-key') local.key=crypto.randomUUID();
    if(variant==='other-operation') local.operation='cancelPaymentRequest';
    peer.recovery.put(local); await peer.c.load();
    await approve(h); await h.c.next();
    const slot=`fespay:m05:v1:${record.actorId}:record:${record.id}`;
    const receipt=JSON.parse(h.data.get(slot)!);
    assert.equal(receipt.keyResolvedRequest,true);
    if(variant==='legacy-early'||variant==='legacy-known') delete receipt.keyResolvedRequest;
    if(variant==='expired') t.mock.method(Date,'now',()=>receipt.finishedAt+86400000);
    if(variant==='corrupt') receipt.keyResolvedRequest='true';
    if(variant==='no-receipt') peer.data.delete(slot); else peer.data.set(slot,JSON.stringify(receipt));
    await peer.c.refresh();
    assert.deepEqual(peer.c.getSnapshot().record,variant==='legacy-known'?undefined:local);
    assert.equal(peer.c.getSnapshot().transaction,undefined); assert.equal(peer.sends(),0);
  });
}

test('R2-A a terminal GET alone cannot certify a create key that returned REJECTED', async () => {
  const h=registerHarness(); await h.create(); await approve(h);
  const r=h.recovery.records()[0];
  const c=h.controller({...h.adapter,getMyTransactionResultByKey:async()=>({status:'REJECTED',rejection:{code:'INVALID_STATE',message:'fixture'},checked_at:new Date().toISOString()})});
  await c.load(); await c.next();
  assert.equal(h.recovery.finished(r),true);
  assert.equal(h.recovery.finished({...r,requestId:undefined}),false);
});

for (const field of ['id','actorId','eventId','shopId','registerId','operation','key','requestId'] as const) {
  test(`R2 a terminal receipt with another ${field} cannot release the local command`, async () => {
    const h = registerHarness(); await h.create(); const r = h.recovery.records()[0];
    const other: RegisterRecord = {...r, [field]:field==='operation'?'cancelPaymentRequest':crypto.randomUUID()};
    const peerStore = registerHarness(); peerStore.recovery.put(r);
    const peer = peerStore.c; await peer.load();
    assert.deepEqual(peer.getSnapshot().record,r);
    await approve(h); await h.c.next();
    const [slot,raw] = [...h.data].find(([k])=>k.includes(':record:')) ?? ['', ''];
    peerStore.data.clear();
    if (raw) {
      const source = JSON.parse(raw);
      const changed = { ...source, [field]: other[field] };
      peerStore.data.set(slot.replace(r.actorId,other.actorId).replace(r.id,other.id),JSON.stringify(changed));
    }
    await peer.refresh(); assert.deepEqual(peer.getSnapshot().record,r);
    assert.equal(peerStore.sends(),0);
  });
}

for (const fault of ['503-once','503-persistent','mismatch','429','access'] as const) {
  test(`R3 automatic GET until matching transaction or 120s deadline: ${fault}`, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const h = registerHarness(); await h.create(); await approve(h);
    let reads = 0, recovered = false;
    const c = createRegisterController({scope:h.scope, recovery:h.recovery, access:()=>h.access, now:h.mono,
      lease:{run:async f=>f()}, adapter:{...h.adapter, async getTransaction(...args) {
        reads++;
        if (!recovered && fault==='429') throw registerFailure(429,'RATE_LIMITED','wait','30');
        if (!recovered && (fault!=='503-once'||reads===1)) {
          if (fault==='mismatch') return {...await h.adapter.getTransaction(...args),amount:'1',transaction_id:crypto.randomUUID()};
          throw registerFailure(503,'DEPENDENCY_UNAVAILABLE','temporary');
        }
        return h.adapter.getTransaction(...args);
      }}});
    const stop = c.subscribe(()=>{}); t.after(stop); await c.load();
    assert.equal(reads,1); assert.equal(c.getSnapshot().phase,'checking'); assert.equal(c.getSnapshot().transaction,undefined);
    const tick = async (ms:number) => { h.advance(ms); t.mock.timers.tick(ms); await new Promise<void>(done=>setImmediate(done)); };
    if (fault==='503-persistent'||fault==='mismatch') {
      await tick(1999); assert.equal(reads,1); await tick(1); assert.equal(reads,2);
      for(let ms=4000;ms<=30000;ms+=2000) await tick(2000);
      const before=reads; await tick(4999); assert.equal(reads,before); await tick(1); assert.equal(reads,before+1);
      for(let ms=40000;ms<=120000;ms+=5000) await tick(5000);
      assert.ok(c.getSnapshot().manualCheck); const last=reads; await tick(10000); assert.equal(reads,last);
      await c.next(); assert.ok(c.getSnapshot().record); recovered=true; await c.refresh();
    } else if (fault==='429') {
      recovered=true; await tick(29999); assert.equal(reads,1); await tick(1);
    } else if (fault==='access') {
      h.access.online=false; await tick(2000); h.access.online=true; h.access.authenticated=false; await tick(2000);
      h.access.authenticated=true; h.context.grants[5].active=false; await tick(2000); assert.equal(reads,1);
      h.context.grants[5].active=true; recovered=true; await tick(2000);
    } else { await tick(2000); }
    assert.equal(c.getSnapshot().phase,'succeeded'); assert.equal(c.getSnapshot().transaction?.transaction_id,h.server.inspect().transactions[0].transaction_id);
    assert.equal(h.sends(),1);
  });
}
