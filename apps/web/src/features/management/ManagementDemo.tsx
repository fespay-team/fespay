import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ManagementAdapter } from './adapter';
import { ManagementReadError } from './adapter';
import type { EventGuide, Shop } from './contracts';
import { profiles, scenarios, shops as initialShops, type ProfileId, type ScenarioId } from './fixtures';
import { changeEvent, currentGrants, managementNavigation, mergeShopResources, ownsEvent, validShopId, type ManagementSelection } from './model';
import { loadBootstrap, loadEventContext, useManagementRead, type EventContext } from './useManagement';
import { ManagementLayout } from './components/ManagementLayout';
import { ContextSelectors } from './components/ContextSelectors';
import { Badge, EmptyState, ErrorState, LoadingState } from './components/Status';
import { ShopStatusList } from './components/ShopStatusList';
import { OrganizerHome } from './pages/OrganizerHome';
import { EventSettingsPage } from './pages/EventSettings';
import { canSelectSettingsScenario } from './demoSettings';
import { settingsScenarios, type SettingsScenario } from './settingsAdapter';
import { createSettingsWorkspace, type SettingsWorkspace } from './settingsState';
import { createShopFixture, shopScenarios, type ShopScenario } from './shopAdapter';
import { createShopWorkspace, type ShopWorkspace } from './shopState';
import { ShopManagementPage } from './pages/ShopManagement';
import { createChargeWorkspace, type ChargeActor } from './chargeWorkspace';
import { chargeScenarios, type ChargeScenario } from './chargeFixture';
import { ReceptionChargePage } from './pages/ReceptionCharge';
import { SmartRegisterPage } from './pages/SmartRegister';
import { initialRegisterProfile, useRegisterDemo, type RegisterDemo } from './register/demo';
import './management.css';
import './register/register.css';

export function ManagementDemo() {
  const [profile, setProfile] = useState<ProfileId>(initialRegisterProfile);
  useEffect(() => {
    // Preserve this tab's demo selector on reload while another actor has a journal.
    window.history.replaceState({ ...window.history.state, managementDemoProfile: profile }, '');
  }, [profile]);
  const [scenario, setScenario] = useState<ScenarioId>('normal');
  const [settingsScenario, setSettingsScenario] = useState<SettingsScenario>('success');
  const [shopScenario, setShopScenario] = useState<ShopScenario>('success');
  const [chargeScenario, setChargeScenario] = useState<ChargeScenario>('normal');
  const chargeSource = useRef<{ profile: ProfileId; workspace: SettingsWorkspace } | undefined>(undefined);
  const chargeWorkspace = useMemo(() => createChargeWorkspace({
    getItem: key => window.localStorage.getItem(key), setItem: (key, value) => window.localStorage.setItem(key, value),
    removeItem: key => window.localStorage.removeItem(key), keys: () => Object.keys(window.localStorage),
  }, { event: (eventId, actorProfile) => {
    const source = chargeSource.current;
    if (!source || source.profile !== actorProfile) throw new ManagementReadError(503, { code: 'DEPENDENCY_UNAVAILABLE', message: '現在のイベント設定を確認できません。', request_id: 'management-charge-source', retryable: true });
    return source.workspace.fixture.getChargeEvent(eventId);
  } }), []);
  const chargeActor = chargeWorkspace.actor(profile);
  const chargeState = useSyncExternalStore(chargeActor.subscribe, chargeActor.getSnapshot, chargeActor.getSnapshot);
  useEffect(() => {
    const preventReload = (e: BeforeUnloadEvent) => { if (chargeActor.getSnapshot().locked) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', preventReload);
    const recoveryChanged = (e: StorageEvent) => { const prefix = `fespay:m04:v1:${chargeActor.access().authority.accountId}`;
      if (e.key === null || e.key === prefix || e.key.startsWith(`${prefix}:`)) void chargeActor.revalidate('storage'); };
    window.addEventListener('storage', recoveryChanged);
    return () => { window.removeEventListener('beforeunload', preventReload); window.removeEventListener('storage', recoveryChanged); };
  }, [chargeActor]);
  const shopRecords = useMemo(() => structuredClone(scenario === 'empty-shops' ? [] : initialShops), [profile, scenario]);
  const settingsWorkspace = useMemo(() => {
    const workspace = createSettingsWorkspace(profile, shopRecords);
    workspace.fixture.setScenario(settingsScenario);
    return workspace;
  }, [profile]);
  chargeSource.current = { profile, workspace: settingsWorkspace };
  // Display scenarios replace fixture data, not the actor's M02 editing session.
  useEffect(() => {
    settingsWorkspace.fixture.setShopRecords(shopRecords);
  }, [settingsWorkspace, shopRecords]);
  const shopFixture = useMemo(() => {
    const fixture = createShopFixture(profile, scenario, shopRecords, settingsWorkspace.fixture.getShopPolicy);
    fixture.setScenario(shopScenario);
    return fixture;
  }, [profile, scenario, shopRecords, settingsWorkspace]);
  const adapter = shopFixture.adapter;
  const shopWorkspace = useMemo(() => createShopWorkspace(adapter), [adapter]);
  const registerDemo = useRegisterDemo(profile, settingsWorkspace, shopFixture);
  const interactionLocked = chargeState.locked || registerDemo.state.locked;
  const settingsAllowed = (next: SettingsScenario) =>
    canSelectSettingsScenario(settingsScenario, next, chargeState.locked, registerDemo.state.locked);
  const account = profiles.find(p => p.id === profile)!;
  return <div className="management-demo">
    <div className="mg-demo-banner"><strong>DEMO / fixture</strong><span>管理画面の実装確認用 · 架空データのみ · API通信なし</span></div>
    {registerDemo.state.error && <p role="alert">{registerDemo.state.error}</p>}
    <details className="mg-demo-controls" open><summary>確認用データの切り替え</summary><div className="mg-demo-fields">
      <div className="mg-field"><label htmlFor="management-profile">表示資格のfixture</label><select id="management-profile" value={profile} disabled={interactionLocked} onChange={e => { if (!chargeActor.getSnapshot().locked && !registerDemo.workspace.getSnapshot().locked) { const next = e.target.value as ProfileId; chargeWorkspace.actor(next).setScenario('normal'); setProfile(next); setChargeScenario('normal'); } }}>
        {profiles.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
      </select></div>
      <div className="mg-field"><label htmlFor="management-scenario">データ・取得状態のfixture</label><select id="management-scenario" value={scenario} disabled={interactionLocked} onChange={e => { if (!chargeActor.getSnapshot().locked && !registerDemo.workspace.getSnapshot().locked) setScenario(e.target.value as ScenarioId); }}>
        {scenarios.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select></div>
      <div className="mg-field"><label htmlFor="management-settings-scenario">M02 保存・取得のfixture</label>
        <select id="management-settings-scenario" value={settingsScenario} disabled={!settingsAllowed('success')} onChange={e => {
          const value = e.target.value as SettingsScenario;
          if (!canSelectSettingsScenario(settingsWorkspace.fixture.getScenario(), value,
            chargeActor.getSnapshot().locked, registerDemo.workspace.getSnapshot().locked)) return;
          settingsWorkspace.fixture.setScenario(value);
          setSettingsScenario(value);
        }}>
          {settingsScenarios.map(([id, label]) => <option key={id} value={id} disabled={id !== settingsScenario && !settingsAllowed(id)}>{label}</option>)}
        </select>
      </div>
      <div className="mg-field"><label htmlFor="management-shop-scenario">M03 店舗操作のfixture</label><select id="management-shop-scenario" value={shopScenario} disabled={interactionLocked} onChange={e => {
        if (chargeActor.getSnapshot().locked || registerDemo.workspace.getSnapshot().locked) return;
        const value = e.target.value as ShopScenario;
        shopFixture.setScenario(value); setShopScenario(value);
      }}>{shopScenarios.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></div>
      <div className="mg-field"><label htmlFor="management-charge-scenario">M04 チャージのfixture</label><select id="management-charge-scenario" value={chargeScenario} disabled={registerDemo.state.locked && !chargeState.eventId} onChange={e => {
        if(registerDemo.workspace.getSnapshot().locked && !chargeActor.getSnapshot().eventId)return;
        const value = e.target.value as ChargeScenario; chargeActor.setScenario(value); setChargeScenario(value);
      }}>{chargeScenarios.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></div>
      <p className="mg-muted">実ログイン・権限変更は行いません。未実装の管理画面はナビに明記しています。</p>
    </div></details>
    <ManagementWorkspace key={`${profile}:${scenario}`} adapter={adapter} accountId={account.accountId} settingsWorkspace={settingsWorkspace} shopWorkspace={shopWorkspace} chargeActor={chargeActor} registerDemo={registerDemo} />
  </div>;
}
function ManagementWorkspace({ adapter, accountId, settingsWorkspace, shopWorkspace, chargeActor, registerDemo }: { adapter: ManagementAdapter; accountId: string; settingsWorkspace: SettingsWorkspace; shopWorkspace: ShopWorkspace; chargeActor: ChargeActor; registerDemo:RegisterDemo }) {
  const [retry, setRetry] = useState(0);
  const [guideOverrides, setGuideOverrides] = useState<Record<string, EventGuide>>({});
  const onGuideSaved = useCallback((guide: EventGuide) => setGuideOverrides(previous => previous[guide.event_id]?.version === guide.version ? previous : { ...previous, [guide.event_id]: guide }), []);
  const chargeEventId = chargeActor.getSnapshot().eventId;
  const registerRecovery = !chargeEventId && registerDemo.state.locked ? registerDemo.state.scope : undefined;
  const [selection, setSelection] = useState<ManagementSelection>({ eventId: chargeEventId ?? registerRecovery?.eventId ?? null, shopId: registerRecovery?.shopId ?? null });
  const load = useCallback((signal: AbortSignal) => loadBootstrap(adapter, signal), [adapter]);
  const bootstrap = useManagementRead(`events:${retry}`, load);
  const events = useMemo(() => bootstrap.status === 'ready' ? bootstrap.data.events.map(event => guideOverrides[event.event_id] ?? event) : [], [bootstrap, guideOverrides]);
  const recoveryEventId = chargeEventId ?? registerRecovery?.eventId;
  const event = recoveryEventId ? events.find(e => e.event_id === recoveryEventId) : events.find(e => e.event_id === selection.eventId) ?? events[0];
  const selectEvent = (id: string) => { if (!chargeActor.getSnapshot().locked && !registerDemo.workspace.getSnapshot().locked && events.some(e => e.event_id === id)) setSelection(changeEvent(id)); };
  if (registerRecovery && (registerRecovery.actorId !== accountId || bootstrap.status === 'ready' && !event)) return <ManagementLayout navigation={[]} activeId="context" onNavigate={() => {}} selectors={null}><p role="alert">別の担当者または現在の権限外のM05復帰記録があります。対象を置換せず送信を停止しています。元の担当者・イベントで再確認してください。</p></ManagementLayout>;
  if (bootstrap.status !== 'ready' || !event) return <ManagementLayout navigation={[]} activeId="context" onNavigate={() => {}}
    selectors={<ContextSelectors events={events} ownedEventIds={[]} eventId={null} shops={[]} shopId={null} loading={bootstrap.status === 'loading'} onEventChange={selectEvent} onShopChange={() => {}} />}>
    {bootstrap.status === 'loading' ? <LoadingState /> : bootstrap.status === 'error' ? <ErrorState error={bootstrap.error} onRetry={() => setRetry(n => n + 1)} /> :
      <EmptyState title="管理できるイベントがありません">現在の所有・active grantに対応するイベントがありません。主催者ホームや業務集計は表示しません。</EmptyState>}
  </ManagementLayout>;
  return <SelectedEventWorkspace adapter={adapter} accountId={accountId} events={events} event={event} ownedEvents={bootstrap.data.ownedEvents} settingsWorkspace={settingsWorkspace} shopWorkspace={shopWorkspace} chargeActor={chargeActor} registerDemo={registerDemo} onGuideSaved={onGuideSaved}
    shopId={registerRecovery?.shopId ?? selection.shopId} onEventChange={selectEvent} onShopChange={shopId => { if (!chargeActor.getSnapshot().locked && !registerDemo.workspace.getSnapshot().locked) setSelection({ eventId: event.event_id, shopId }); }} />;
}
function SelectedEventWorkspace({ adapter, accountId, events, event, ownedEvents, shopId, onEventChange, onShopChange, settingsWorkspace, shopWorkspace, chargeActor, registerDemo, onGuideSaved }: {
  adapter: ManagementAdapter; accountId: string; events: EventGuide[]; event: EventGuide; ownedEvents: EventGuide[];
  shopId: string | null; onEventChange: (id: string) => void; onShopChange: (id: string | null) => void;
  settingsWorkspace: SettingsWorkspace; onGuideSaved: (guide: EventGuide) => void;
  shopWorkspace: ShopWorkspace;
  chargeActor: ChargeActor;
  registerDemo:RegisterDemo;
}) {
  const [retry, setRetry] = useState(0);
  const [page, setPage] = useState(() => chargeActor.getSnapshot().eventId ? 'M04' : registerDemo.state.locked ? 'M05' : 'M01');
  const chargeState = useSyncExternalStore(chargeActor.subscribe, chargeActor.getSnapshot, chargeActor.getSnapshot);
  const [shopOverrides, setShopOverrides] = useState<Record<string, Shop>>({});
  const appliedShopSaves = useRef(new Map<string, string>());
  const load = useCallback((signal: AbortSignal) => loadEventContext(adapter, accountId, ownedEvents, event.event_id, signal), [adapter, accountId, ownedEvents, event.event_id]);
  const result = useManagementRead(`event:${event.event_id}:${retry}`, load);
  const context = result.status === 'ready' ? result.data : null;
  const shops = context ? mergeShopResources(event.event_id, context.shops, Object.values(shopOverrides)) : [];
  const selectedShopId = validShopId(event.event_id, shopId, shops);
  useEffect(() => {
    // Hide immediately via selectedShopId, then clear the stored selection so a
    // later scope expansion cannot silently reselect a previously hidden shop.
    if (context && shopId !== selectedShopId) onShopChange(null);
  }, [context, shopId, selectedShopId, onShopChange]);
  const onShopSaved = useCallback((shop: Shop) => {
    if (!context || shop.event_id !== event.event_id) return;
    const listed = context.shops.some(s => s.event_id === event.event_id && s.shop_id === shop.shop_id);
    if (!listed && !ownsEvent(context.authority, event.event_id)) return;
    const identity = `${shop.event_id}:${shop.shop_id}`;
    const appliedVersion = appliedShopSaves.current.get(identity);
    if (appliedVersion && BigInt(appliedVersion) >= BigInt(shop.version)) return;
    appliedShopSaves.current.set(identity, shop.version);
    setShopOverrides(previous => ({ ...previous, [shop.shop_id]: shop }));
    // A create response does not expand the viewable set. Confirm membership
    // using the current list; deduplicate the saved effect after its remount.
    if (!listed) setRetry(n => n + 1);
  }, [context, event.event_id]);
  const navigation = context ? managementNavigation(context.authority, event.event_id, selectedShopId) : [];
  const interactionLocked = chargeState.locked || registerDemo.state.locked;
  const activeId = chargeState.eventId ? 'M04' : registerDemo.state.locked ? 'M05' : chargeState.locked ? 'M04' : navigation.some(item => item.id === page && item.available) ? page : 'context';
  return <ManagementLayout navigation={navigation} activeId={activeId} interactionLocked={interactionLocked} onNavigate={id => { if (!chargeActor.getSnapshot().locked && !registerDemo.workspace.getSnapshot().locked) setPage(id); }} selectors={
    <ContextSelectors events={events} ownedEventIds={ownedEvents.map(e => e.event_id)} eventId={event.event_id} shops={shops} shopId={selectedShopId} loading={result.status === 'loading'} interactionLocked={interactionLocked}
      onEventChange={onEventChange} onShopChange={id => onShopChange(validShopId(event.event_id, id, shops))} />
  }>
    {result.status === 'loading' ? <LoadingState /> : result.status === 'error' ? <ErrorState error={result.error} onRetry={() => setRetry(n => n + 1)} /> : <>
      <AuthoritySummary eventId={event.event_id} context={result.data} />
      {activeId === 'M05' ? (selectedShopId ? <SmartRegisterPage actorId={accountId} eventId={event.event_id} shopId={selectedShopId} grants={result.data.authority.grants} workspace={registerDemo.workspace} scenario={registerDemo.scenario} onScenario={registerDemo.setScenario}/> : <p role="alert">元の店舗を確認してください。</p>) : activeId === 'M04' ? <ReceptionChargePage key={`${accountId}:${event.event_id}`} event={event} actor={chargeActor} /> : activeId === 'M03' ? <ShopManagementPage key={event.event_id} eventId={event.event_id} shops={shops} shopId={selectedShopId} authority={result.data.authority} workspace={shopWorkspace} onSelect={onShopChange} onSaved={onShopSaved} /> : activeId === 'M02' ? <EventSettingsPage key={event.event_id} event={event} authority={result.data.authority} workspace={settingsWorkspace} onGuideSaved={onGuideSaved} /> : activeId === 'M01' ? <OrganizerHome event={event} context={{ ...result.data, shops }} shopId={selectedShopId} /> : <>
        <div className="mg-page-heading"><div><p className="mg-eyebrow">MANAGEMENT CONTEXT</p><h1>選択中の管理対象</h1><p className="mg-event-name">{event.name}</p></div></div>
        <section className="mg-panel"><h2>現在の表示資格に対応するナビゲーション</h2><p>権限外の管理導線と主催者用の主要指標は表示しません。業務画面は後続の実装で追加します。</p></section>
        <ShopStatusList shops={shops} suspensions={result.data.suspensions} shopId={selectedShopId} />
      </>}
    </>}
  </ManagementLayout>;
}
function AuthoritySummary({ eventId, context }: { eventId: string; context: EventContext }) {
  const grants = currentGrants(context.authority, eventId);
  return <section className="mg-authority" aria-label="現在の表示資格"><strong>表示資格</strong>
    {ownsEvent(context.authority, eventId) && <Badge tone="purple">主催者（現在の所有）</Badge>}
    {grants.map(g => <Badge key={g.grant_id}>{({ EVENT_OPERATOR: '運営担当', SHOP_MANAGER: '店舗管理者', CASHIER: 'レジ担当' })[g.scope.role]} · {g.scope.role}</Badge>)}
    {grants.length > 0 && <span className="mg-authority-permissions">付与権限：{[...new Set(grants.flatMap(g => g.scope.permissions))].join(' / ') || 'なし'}</span>}
    <small>fixtureの表示判定です。API側の現在認可は未統合です。</small>
  </section>;
}
