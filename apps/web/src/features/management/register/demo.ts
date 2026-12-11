import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { grants, profiles, suspensions } from '../fixtures';
import type { ProfileId } from '../fixtures';
import type { SettingsWorkspace } from '../settingsState';
import type { createShopFixture } from '../shopAdapter';
import { assignedRegisters, createRegisterWorkspace } from './workspace';
import { createRegisterFixture, type RegisterScenario } from './fixture';
import { activeRegisterRecords, type RegisterStorage } from './recovery';
const storage=():RegisterStorage=>({getItem:k=>localStorage.getItem(k),setItem:(k,v)=>localStorage.setItem(k,v),removeItem:k=>localStorage.removeItem(k),keys:()=>Object.keys(localStorage)});
export function initialRegisterProfile():ProfileId {
  const tabProfile = typeof window !== 'undefined' && window.history.state?.managementDemoProfile;
  if (profiles.some(p => p.id === tabProfile)) return tabProfile;
  try {for(const r of activeRegisterRecords(storage())){const p=profiles.find(p=>p.accountId===r.actorId);if(p)return p.id;}}catch{/* Workspace fails closed on invalid storage. */}return 'owner';
}
/** Demo-only composition from committed M02/M03 sources. No initial-value fallback. */
export function useRegisterDemo(profile:ProfileId,settings:SettingsWorkspace,shops:ReturnType<typeof createShopFixture>) {
  const sources=useRef(new Map<string,{settings:SettingsWorkspace;shops:ReturnType<typeof createShopFixture>}>());
  const scenarioRef=useRef<RegisterScenario>('normal'),[scenario,setScenarioState]=useState<RegisterScenario>('normal');
  sources.current.set(profiles.find(p=>p.id===profile)!.accountId,{settings,shops});
  const [workspace]=useState(()=>{
    const server=createRegisterFixture({initialStops:suspensions.filter(s=>s.active).map(s=>s.scope==='EVENT'?s.event_id:s.shop_id),context:async scope=>{
      const source=sources.current.get(scope.actorId);if(!source)throw new Error('現在の確定済み設定の取得元がありません。');
      const event=source.settings.fixture.getChargeEvent(scope.eventId),policy=source.settings.fixture.getShopPolicy(scope.eventId);
      const shop=await source.shops.adapter.getShop(scope.eventId,scope.shopId,new AbortController().signal);
      const register=assignedRegisters(scope.actorId,scope.eventId,scope.shopId,grants).find(r=>r.register_id===scope.registerId);if(!register)throw new Error('現在のレジ割当がありません。');
      return {event,shop,register,grants:structuredClone(grants.filter(g=>g.account_id===scope.actorId&&g.event_id===scope.eventId&&g.scope.role!=='EVENT_OPERATOR'&&g.scope.shop_id===scope.shopId)),features:policy.features,stopsKnown:true,stopped:false};
    }});
    for(const e of ['00000001-0000-4000-8000-000000000001','00000001-0000-4000-8000-000000000002'])server.seedPayer('00000008-0000-4000-8000-000000000001',e,'999999999999999999999999999999');
    return createRegisterWorkspace(storage(),server,()=>({authenticated:scenarioRef.current!=='auth-required',online:scenarioRef.current!=='offline'&&navigator.onLine,currentRevision:scenarioRef.current!=='update-required'}));
  });
  const state=useSyncExternalStore(workspace.subscribe,workspace.getSnapshot,workspace.getSnapshot);
  useEffect(()=>{
    const changed=()=>{void workspace.revalidate();},prevent=(e:BeforeUnloadEvent)=>{if(workspace.getSnapshot().locked){e.preventDefault();e.returnValue='';}};
    const shared=(e:StorageEvent)=>{if(e.key===null||e.key.startsWith('fespay:m05:'))void workspace.revalidate();};
    window.addEventListener('online',changed);window.addEventListener('offline',changed);document.addEventListener('visibilitychange',changed);window.addEventListener('storage',shared);window.addEventListener('beforeunload',prevent);
    return()=>{window.removeEventListener('online',changed);window.removeEventListener('offline',changed);document.removeEventListener('visibilitychange',changed);window.removeEventListener('storage',shared);window.removeEventListener('beforeunload',prevent);};
  },[workspace]);
  return {workspace,state,scenario:()=>scenarioRef.current,scenarioValue:scenario,setScenario(s:RegisterScenario){scenarioRef.current=s;setScenarioState(s);void workspace.revalidate();}};
}
export type RegisterDemo=ReturnType<typeof useRegisterDemo>;
