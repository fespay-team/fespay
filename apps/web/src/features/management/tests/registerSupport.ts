import { events,shops,grants,profiles } from '../fixtures';
import type { RegisterContext,RegisterScope,RegisterAccess,RegisterAdapter } from '../register/contracts';
import { createRegisterFixture, type RegisterScenario } from '../register/fixture';
import { createRegisterRecovery,type RegisterStorage } from '../register/recovery';
import { createRegisterController } from '../register/controller';
export function registerHarness(){
  let clock=Date.parse('2026-10-15T03:00:00Z'),mono=0,scenario:RegisterScenario='normal';
  const scope:RegisterScope={actorId:profiles[3].accountId,eventId:events[0].event_id,shopId:shops[0].shop_id,registerId:grants[5].scope.register_ids![0]};
  const context:RegisterContext={event:structuredClone(events[0]),shop:structuredClone(shops[0]),register:{register_id:scope.registerId,event_id:scope.eventId,shop_id:scope.shopId,name:'DEMO register',active:true,version:'1',checked_at:new Date(clock).toISOString()},grants:structuredClone(grants),features:{amount_input:'OPTIONAL',payment_a:'OPTIONAL',payment_b:'OPTIONAL',fixed_qr:'OPTIONAL',products:'OPTIONAL',inventory:'OPTIONAL',orders:'OPTIONAL',mobile_orders:'OPTIONAL'},stopsKnown:true,stopped:false};
  const access:RegisterAccess={authenticated:true,online:true,currentRevision:true};
  const data=new Map<string,string>(),storage:RegisterStorage={getItem:k=>data.get(k)??null,setItem:(k,v)=>{data.set(k,v);},removeItem:k=>{data.delete(k);},keys:()=>[...data.keys()]};
  const server=createRegisterFixture({now:()=>clock,autoWorker:false,context:async s=>({...structuredClone(context),register:{...context.register,register_id:s.registerId,shop_id:s.shopId},shop:{...context.shop,shop_id:s.shopId}})});
  const payerId='00000008-0000-4000-8000-000000000001',payer=server.payer(payerId);
  server.seedPayer(payerId,scope.eventId,'999999999999999999999999999999');
  const adapter=server.merchant(scope,()=>access,()=>scenario),recovery=createRegisterRecovery(scope.actorId,storage);
  let sends=0;const wrapped:RegisterAdapter={...adapter,createPaymentRequest:async(...a)=>{sends++;return adapter.createPaymentRequest(...a);},cancelPaymentRequest:async(...a)=>{sends++;return adapter.cancelPaymentRequest(...a);}};
  const controller=(a:RegisterAdapter=wrapped)=>createRegisterController({scope,adapter:a,access:()=>access,recovery,lease:{run:async f=>f()},now:()=>mono,poll:false});
  const c=controller();
  async function prepare(amount='1000'){await c.load();const token=payer.issueQrToken(scope.eventId).token;c.edit(token,amount);await c.resolve();c.review(true);return token;}
  async function create(amount='1000'){await prepare(amount);await c.create();return c.getSnapshot().request!;}
  return {scope,context,access,data,storage,server,payer,payerId,adapter:wrapped,recovery,c,controller,prepare,create,
    scenario(s:RegisterScenario){scenario=s;},advance(ms:number){clock+=ms;mono+=ms;},sends:()=>sends,mono:()=>mono};
}
export const createBody=(h:ReturnType<typeof registerHarness>,token:string,amount='1000')=>({shop_id:h.scope.shopId,register_id:h.scope.registerId,mode:'B' as const,basis:'AMOUNT' as const,amount,payer_token:token});
