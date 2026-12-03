import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import type { CreateShop, Shop } from '../contracts';
import type { SettingsSectionState } from '../commandState';
import { canDisplayShopManagement, formatCheckedAt, ownsEvent, type DisplayAuthority } from '../model';
import { shopFeatureLabels, type ShopDraft } from '../shopModel';
import type { ShopWorkspace } from '../shopState';
import { SettingsField, SettingsSelect, SettingsToggle } from '../components/SettingsFields';
import { Badge } from '../components/Status';

type Controller = { load(): Promise<void>; save(): Promise<void>; confirm(): Promise<void>; refreshConflict(): Promise<void>; acceptLatestVersion(): void; startAnother(): void };
const labels = { name: '店舗名', description: '説明', status: '店舗状態', visible: '公開', accepting_new_payments: '新規決済の受付設定', features: '機能設定' } as const;
const featureKeys = Object.keys(shopFeatureLabels) as (keyof Shop['features'])[];
const display = (value: unknown): string => typeof value === 'boolean' ? value ? 'ON' : 'OFF' : typeof value === 'object' && value !== null
  ? Object.entries(shopFeatureLabels).map(([k, label]) => `${label}: ${(value as Record<string, boolean>)[k] ? 'ON' : 'OFF'}`).join(' / ') : String(value);

function ShopForm<D extends CreateShop>({ title, prefix, state, controller, edit, children, creating = false }: {
  title: string; prefix: string; state: SettingsSectionState<Shop, D>; controller: Controller; edit(draft: D): void; children?: ReactNode; creating?: boolean;
}) {
  const d = state.draft, locked = ['saving', 'pending', 'rate-limited'].includes(state.status) || (creating && state.status === 'saved');
  return <section className="mg-panel" aria-labelledby={`${prefix}-title`}><h2 id={`${prefix}-title`}>{title}</h2>
    {state.loading ? <p role="status" aria-busy="true">店舗を読み込み中です。</p> : state.loadError ? <div role="alert"><p>{state.loadError}</p>{state.message && <p role="status">{state.message}</p>}<button type="button" className="mg-button" disabled={state.retryAt !== undefined} onClick={() => void controller.load()}>再読込</button></div> : d && <>
      {state.resource && <p className="mg-note">{creating ? '作成した店舗' : '編集の基準版'}：{creating ? state.resource.name : state.resource.version} ／ 正本確認：{formatCheckedAt(state.resource.checked_at)}</p>}
      <form noValidate onSubmit={e => { e.preventDefault(); void controller.save(); }}>
        <fieldset className="mg-settings-fields" disabled={locked}><legend>{title}の入力</legend>
          <SettingsField prefix={prefix} field="name" label="店舗名" value={d.name} onChange={name => edit({ ...d, name })} errors={state.fields} help="1〜100文字" />
          <SettingsField prefix={prefix} field="description" label="説明" multiline value={d.description} onChange={description => edit({ ...d, description })} errors={state.fields} help="0〜1000文字" />
          {children}
        </fieldset>
        <button type="submit" className="mg-button" disabled={(locked && state.status !== 'rate-limited') || state.status === 'conflict' || state.retryAt !== undefined}>{state.status === 'rate-limited' ? '元の要求を再試行' : creating ? '店舗を作成' : '店舗を保存'}</button>
      </form>
      <div className="mg-settings-save-state">
        <div role={['error', 'conflict'].includes(state.status) ? 'alert' : 'status'} aria-live="polite"><Badge>{({ idle: '未保存', saving: '保存中', saved: '保存済み', pending: '確認中', 'rate-limited': '再試行待機', conflict: '競合', error: 'エラー' })[state.status]}</Badge><p>{state.message}</p></div>
        {Object.keys(state.fields).length > 0 && <p className="mg-field-error">入力エラーのある項目を修正してください。</p>}
        {state.status === 'pending' && <button type="button" className="mg-button" disabled={state.checking || state.retryAt !== undefined} onClick={() => void controller.confirm()}>元の要求の保存結果を確認</button>}
        {creating && state.status === 'saved' && <button type="button" className="mg-button" onClick={() => controller.startAnother()}>別の店舗を作成する</button>}
        {state.status === 'conflict' && <>
          <button type="button" className="mg-button" disabled={state.checking || state.retryAt !== undefined} onClick={() => void controller.refreshConflict()}>最新情報を確認</button>
          {state.latest && <div className="mg-settings-conflict"><p>最新の版：{state.latest.version} ／ 編集の基準版：{state.resource?.version}</p>
            <dl>{Object.entries(labels).filter(([key]) => key === 'features'
              ? featureKeys.some(feature => state.latest!.features[feature] !== (d as Partial<ShopDraft>).features?.[feature])
              : JSON.stringify(state.latest![key as keyof Shop]) !== JSON.stringify((d as unknown as Record<string, unknown>)[key])).map(([key, label]) => <div key={key}><dt>{label}</dt>
              <dd>最新の正本：{display(state.latest![key as keyof Shop])}</dd><dd>編集中：{display((d as unknown as Record<string, unknown>)[key])}</dd></div>)}</dl>
            <p>続行すると編集内容を保持したまま最新の版を基準に保存します。差分のある項目は編集中の値で上書きします。</p>
            <button type="button" className="mg-button" onClick={() => controller.acceptLatestVersion()}>差分を確認し、編集内容を保持して続ける</button>
          </div>}
        </>}
      </div>
    </>}
  </section>;
}

function ShopCreateForm({ eventId, authority, workspace, onSaved }: { eventId: string; authority: DisplayAuthority; workspace: ShopWorkspace; onSaved(shop: Shop): void }) {
  const controller = workspace.creator(eventId, 'create', authority);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => { if (state.status === 'saved' && state.resource) onSaved(state.resource); }, [state.status, state.resource, onSaved]);
  return <ShopForm title="店舗作成" prefix="shop-create" state={state} controller={controller} edit={controller.edit} creating />;
}
function ShopEditForm({ eventId, shopId, authority, workspace, onSaved }: { eventId: string; shopId: string; authority: DisplayAuthority; workspace: ShopWorkspace; onSaved(shop: Shop): void }) {
  const controller = workspace.editor(eventId, shopId, authority);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot), d = state.draft;
  useEffect(() => { void controller.load({ automatic: true }); }, [controller]);
  useEffect(() => { if (state.status === 'saved' && state.resource) onSaved(state.resource); }, [state.status, state.resource, onSaved]);
  const edit = <K extends keyof ShopDraft>(key: K, value: ShopDraft[K]) => { if (d) controller.edit({ ...d, [key]: value }); };
  return <ShopForm title="店舗編集" prefix="shop-edit" state={state} controller={controller} edit={controller.edit}>{d && <>
    <SettingsSelect prefix="shop-edit" field="status" label="店舗状態" value={d.status} onChange={v => edit('status', v as Shop['status'])} errors={state.fields}>
      <option value="OPEN">営業中（OPEN）</option><option value="CLOSED">閉店（CLOSED）</option><option value="ARCHIVED">アーカイブ（ARCHIVED）</option>
    </SettingsSelect>
    <SettingsToggle prefix="shop-edit" field="visible" label="店舗を公開する" value={d.visible} onChange={v => edit('visible', v)} errors={state.fields} />
    <SettingsToggle prefix="shop-edit" field="accepting_new_payments" label="新規決済を受付する" value={d.accepting_new_payments} onChange={v => edit('accepting_new_payments', v)} errors={state.fields} />
    <fieldset className="mg-settings-group"><legend>店舗の機能</legend><div className="mg-settings-grid">{Object.entries(shopFeatureLabels).map(([key, label]) => <SettingsToggle key={key} prefix="shop-edit" field={`features.${key}`} label={label}
      value={d.features[key as keyof Shop['features']]} onChange={v => edit('features', { ...d.features, [key]: v })} errors={state.fields} />)}</div></fieldset>
    <SettingsField prefix="shop-edit" field="reason" label="変更理由" multiline value={d.reason} onChange={v => edit('reason', v)} errors={state.fields} help="1〜1000文字、空白のみ不可" />
  </>}</ShopForm>;
}
export function ShopManagementPage({ eventId, shops, shopId, authority, workspace, onSelect, onSaved }: {
  eventId: string; shops: Shop[]; shopId: string | null; authority: DisplayAuthority; workspace: ShopWorkspace; onSelect(id: string): void; onSaved(shop: Shop): void;
}) {
  const owner = ownsEvent(authority, eventId);
  const localShops = shops.filter(s => s.event_id === eventId);
  const selected = localShops.find(s => s.shop_id === shopId);
  return <div className="mg-settings">
    <div className="mg-page-heading"><div><p className="mg-eyebrow">SHOP MANAGEMENT / M03</p><h1>店舗・運営管理</h1></div><Badge>DEMO / fixture</Badge></div>
    <p className="mg-note">公開・営業状態・新規決済の受付設定は個別の設定です。主催者条件、機能の依存関係、現在の停止・受付可否はAPI側で最終確認します。</p>
    <section className="mg-panel"><h2>選択イベントの店舗一覧</h2>
      {localShops.length === 0 ? <p>店舗がありません。</p> : <ul className="mg-shop-list">{localShops.map(shop => <li className="mg-shop-card" key={shop.shop_id}>
        <h3>{shop.name}</h3><p>{shop.description}</p><p>{shop.status} ／ {shop.visible ? '公開' : '非公開'} ／ 新規決済：{shop.accepting_new_payments ? '受付する' : '受付しない'}</p>
        {canDisplayShopManagement(authority, eventId, shop.shop_id) && <button type="button" className="mg-button" aria-pressed={shop.shop_id === shopId} onClick={() => onSelect(shop.shop_id)}>{shop.name}を編集</button>}
      </li>)}</ul>}
    </section>
    {owner && <ShopCreateForm eventId={eventId} authority={authority} workspace={workspace} onSaved={onSaved} />}
    {selected && canDisplayShopManagement(authority, eventId, selected.shop_id) ? <ShopEditForm key={`${eventId}:${selected.shop_id}`} eventId={eventId} shopId={selected.shop_id} authority={authority} workspace={workspace} onSaved={onSaved} /> : <p>管理対象の店舗を選択してください。</p>}
  </div>;
}
