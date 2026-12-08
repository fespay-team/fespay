import type { Register, RegisterAccess, RegisterScope } from './contracts';
import type { RegisterFixture } from './fixture';
import type { RegisterScenario } from './fixture';
import { createRegisterController } from './controller';
import { browserRegisterLease, createRegisterRecovery, type RegisterStorage } from './recovery';
import { uuid } from './model';
export function createRegisterWorkspace(storage:RegisterStorage,server:RegisterFixture,access:(actorId:string)=>RegisterAccess) {
  const controllers=new Map<string,ReturnType<typeof createRegisterController>>(),listeners=new Set<()=>void>();
  let snapshot:{locked:boolean;scope?:RegisterScope;error?:string}={locked:false};
  const scan=()=>storage.keys().filter(k=>k.startsWith('fespay:m05:v1:')&&k.includes(':record:')).flatMap(k=>{const raw=storage.getItem(k);if(raw===null)return[];const r=JSON.parse(raw);if(!r||!uuid(r.actorId)||!k.startsWith(`fespay:m05:v1:${r.actorId}:record:`))throw new Error('Invalid recovery owner');return createRegisterRecovery(r.actorId,storage).records();});
  function notify(){let next:typeof snapshot;try{const record=scan()[0],running=[...controllers.values()].find(c=>c.getSnapshot().record||c.getSnapshot().busy);next={locked:!!record||!!running,scope:running?.scope??record};}catch{next={locked:true,error:'M05復帰記録の確認に失敗しました。送信を停止しています。'};}
    const compact=(s:typeof snapshot)=>JSON.stringify([s.locked,s.scope?.actorId,s.scope?.eventId,s.scope?.shopId,s.scope?.registerId,s.error]);
    if(compact(next)!==compact(snapshot)){snapshot=next;listeners.forEach(l=>l());}
  }
  notify();
  return {server,getSnapshot:()=>snapshot,subscribe(l:()=>void){listeners.add(l);return()=>{listeners.delete(l);};},
    controller(scope:RegisterScope,scenario:()=>RegisterScenario){
      const key=JSON.stringify(scope);let c=controllers.get(key);if(!c){c=createRegisterController({scope,adapter:server.merchant(scope,()=>access(scope.actorId),scenario),access:()=>access(scope.actorId),recovery:createRegisterRecovery(scope.actorId,storage),lease:browserRegisterLease(scope),changed:notify});controllers.set(key,c);}return c;
    },
    async revalidate(){for(const c of controllers.values())c.invalidate();await Promise.all([...controllers.values()].map(c=>c.refresh()));notify();},
    dispose(){controllers.forEach(c=>c.suspend());server.dispose();},
  };
}
export type RegisterWorkspace=ReturnType<typeof createRegisterWorkspace>;
export function assignedRegisters(actorId:string,eventId:string,shopId:string,grants:readonly import('../contracts').Grant[]):Register[]{
  const ids=[...new Set(grants.filter(g=>g.active&&g.account_id===actorId&&g.event_id===eventId&&g.scope.role!=='EVENT_OPERATOR'&&g.scope.shop_id===shopId&&g.scope.permissions.includes('CREATE_PAYMENT_REQUEST')).flatMap(g=>g.scope.register_ids??[]))];
  return ids.map((id,i)=>({register_id:id,event_id:eventId,shop_id:shopId,name:`割当レジ ${i+1}`,active:true,version:'1',checked_at:'2026-10-15T03:00:00Z'}));
}
