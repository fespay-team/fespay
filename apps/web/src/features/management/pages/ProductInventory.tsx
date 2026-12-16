import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ManagementReadError } from '../adapter';
import { Badge, EmptyState, LoadingState } from '../components/Status';
import type { EventGuide, Shop } from '../contracts';
import { formatCheckedAt, formatYen, type DisplayAuthority } from '../model';
import type { Product, ProductReader } from '../products/contracts';
import { checkScope, productAccess, saleLabels } from '../products/model';
import { Editor, type DraftTarget } from '../products/Editor';
import { Recovery } from '../products/Recovery';
import { canWrite, catalogChanged, databaseKey, type Context, type Workspace } from '../products/workspace';
import type { ProductScenario } from '../products/fixture';
import { useManagementRead, type ReadState } from '../useManagement';

function subscribeNetwork(listener: () => void) {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => { window.removeEventListener('online', listener); window.removeEventListener('offline', listener); };
}
type Scope = { eventId: string; shopId: string; reader: ProductReader; remaining: () => number; revision: number; edit?: (target: DraftTarget) => void; manageProduct: boolean; manageStock: boolean };

function ReadFailure({ error, remaining, retry }: { error: unknown; remaining: () => number; retry: () => void }) {
  const limited = error instanceof ManagementReadError && error.status === 429;
  const [tick, setTick] = useState(0);
  const delay = limited ? remaining() : 0;
  useEffect(() => {
    if (delay <= 0) return;
    const timer = setTimeout(() => setTick(tick + 1), Math.min(delay, 1000));
    return () => clearTimeout(timer);
  }, [delay, tick]);
  const message = error instanceof Error ? error.message : '接続を確認してください。';
  const retryLabel = error instanceof ManagementReadError && error.body.code === 'CURSOR_INVALID'
    ? '最初のページに戻る' : '再読み込み';
  return <section className="mg-state mg-state--error" role="alert">
    <h2>情報を取得できませんでした</h2><p>{error instanceof ManagementReadError && `HTTP ${error.status} · `}{message}</p>
    <button className="mg-button" disabled={delay > 0} onClick={() => { if (!remaining()) retry(); }}>
      {delay > 0 ? `あと${Math.ceil(delay / 1000)}秒` : retryLabel}
    </button>
  </section>;
}
function ReadResult<T>({ result, remaining, retry, children }: {
  result: ReadState<T>; remaining: () => number; retry: () => void; children: (data: T) => ReactNode;
}) {
  if (result.status === 'loading') return <LoadingState />;
  if (result.status === 'error') return <ReadFailure error={result.error} remaining={remaining} retry={retry} />;
  return children(result.data);
}

function ProductFacts({ product: p }: { product: Product }) {
  return <>
    <p>{p.description}</p>
    <dl className="mg-shop-facts">
      <div><dt>価格</dt><dd>{formatYen(p.price)}</dd></div>
      <div><dt>販売状態</dt><dd><Badge>{saleLabels[p.status]}</Badge>{p.status === 'ON_SALE' && p.available_quantity === 0 && ' 売切れ'}</dd></div>
      <div><dt>在庫管理</dt><dd>{p.inventory_managed ? '対象' : '対象外'}</dd></div>
      <div><dt>参考販売可能数</dt><dd>{p.available_quantity === null ? '対象外' : `${p.available_quantity}個`}</dd></div>
      <div><dt>商品版</dt><dd>{p.version}</dd></div>
      <div><dt>商品確認時刻</dt><dd><time dateTime={p.checked_at}>{formatCheckedAt(p.checked_at)}</time></dd></div>
    </dl>
  </>;
}
function Inventory({ eventId, shopId, reader, remaining, revision, edit, manageStock, product }: Scope & { product: Product }) {
  const id = product.product_id;
  const [retry, setRetry] = useState(0);
  const load = useCallback(async (signal: AbortSignal) =>
    checkScope(await reader.getProductInventory(eventId, id, signal), eventId, shopId, id), [reader, eventId, shopId, id]);
  const result = useManagementRead(JSON.stringify([eventId, shopId, id, retry, revision]), load);
  return <section className="mg-panel" aria-label="在庫情報"><h2>在庫情報</h2>
    <ReadResult result={result} remaining={remaining} retry={() => setRetry(n => n + 1)}>{stock => <>
      <dl className="mg-shop-facts">
        <div><dt>現在庫</dt><dd>{stock.on_hand}個</dd></div><div><dt>予約済み</dt><dd>{stock.reserved}個</dd></div>
        <div><dt>販売可能</dt><dd>{stock.available}個</dd></div><div><dt>在庫版</dt><dd>{stock.version}</dd></div>
        <div><dt>在庫確認時刻</dt><dd><time dateTime={stock.checked_at}>{formatCheckedAt(stock.checked_at)}</time></dd></div>
      </dl>{edit && manageStock && product.status !== 'ARCHIVED' && <button className="mg-button" onClick={() => edit({ operation: 'createInventoryMove', product, stock })}>在庫を変更</button>}</>}</ReadResult>
  </section>;
}

function Detail({ id, stockAllowed, ...scope }: Scope & { id: string; stockAllowed: boolean }) {
  const { reader, eventId, shopId, revision } = scope;
  const [retry, setRetry] = useState(0);
  const load = useCallback(async (signal: AbortSignal) =>
    checkScope(await reader.getProduct(eventId, id, signal), eventId, shopId, id), [reader, eventId, shopId, id]);
  const result = useManagementRead(JSON.stringify([eventId, shopId, id, retry, revision]), load);
  return <ReadResult result={result} remaining={scope.remaining} retry={() => setRetry(n => n + 1)}>{product => <>
    <section className="mg-panel" aria-label="商品詳細"><h2>{product.name}</h2><ProductFacts product={product} />
      {product.status !== 'ARCHIVED' && scope.edit && scope.manageProduct && <>
        <button className="mg-button" onClick={() => scope.edit?.({ operation: 'updateProduct', product })}>商品を編集</button>
        <button className="mg-button" onClick={() => scope.edit?.({ operation: 'archiveProduct', product })}>アーカイブする</button></>}
    </section>
    {stockAllowed && (product.inventory_managed ? <Inventory {...scope} product={product} /> : <p className="mg-scope-note">在庫管理対象外です。</p>)}
  </>}</ReadResult>;
}

function Catalog({ stockAllowed, ...scope }: Scope & { stockAllowed: boolean }) {
  const { reader, eventId, shopId, revision } = scope;
  const [name, setName] = useState('');
  const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
  const [id, setId] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const cursor = pages.at(-1);
  const load = useCallback(async (signal: AbortSignal) => {
    const page = await reader.listProducts(eventId, { shop_id: shopId, view: 'BUSINESS', name: name || undefined, cursor, limit: 3 }, signal);
    for (const product of page.items) checkScope(product, eventId, shopId);
    return page;
  }, [reader, eventId, shopId, name, cursor]);
  const result = useManagementRead(JSON.stringify([eventId, shopId, name, cursor, retry, revision]), load);
  if (id) return <>
    <button className="mg-button" onClick={() => setId(null)}>商品一覧に戻る</button>
    <Detail {...scope} id={id} stockAllowed={stockAllowed} />
  </>;
  return <section className="mg-panel mg-settings" aria-label="商品一覧">
    <h2>商品一覧</h2>{scope.edit && scope.manageProduct && <button className="mg-button" onClick={() => scope.edit?.({ operation: 'createProduct' })}>商品を作成</button>}
    <div className="mg-field"><label htmlFor="m06-search">商品名で検索</label>
      <input id="m06-search" type="search" value={name} onChange={e => { setName(e.target.value); setPages([undefined]); }} />
    </div>
    <ReadResult result={result} remaining={scope.remaining} retry={() => {
      if (result.status === 'error' && result.error instanceof ManagementReadError && result.error.body.code === 'CURSOR_INVALID') setPages([undefined]);
      setRetry(n => n + 1);
    }}>{page => <>
      {page.items.length === 0 ? <EmptyState title="該当する商品がありません">店舗と検索条件を確認してください。</EmptyState> :
        <ul className="mg-shop-list">{page.items.map(product => <li key={product.product_id} className="mg-shop-card">
          <h3><button className="mg-button" onClick={() => setId(product.product_id)}>{product.name}</button></h3>
          <ProductFacts product={product} />
        </li>)}</ul>}
      <nav aria-label="商品一覧のページ"><button className="mg-button" disabled={pages.length === 1}
        onClick={() => setPages(previous => previous.slice(0, -1))}>前のページ</button>
        <span> {pages.length}ページ </span>
        <button className="mg-button" disabled={!page.next_cursor}
          onClick={() => { if (page.next_cursor) setPages(previous => [...previous, page.next_cursor!]); }}>次のページ</button>
      </nav>
    </>}</ReadResult>
  </section>;
}

export function ProductInventory({ event, shop, authority, reader, remaining, workspace, scenario = 'normal', locked }: {
  event: EventGuide; shop: Shop; authority: DisplayAuthority; reader: ProductReader; remaining: () => number;
  workspace?: Workspace; scenario?: ProductScenario; locked?: () => boolean;
}) {
  const online = useSyncExternalStore(subscribeNetwork, () => navigator.onLine, () => true);
  const [draft, setDraft] = useState<DraftTarget>();
  const [tick, setTick] = useState(0);
  const mounted = useRef(false);
  const context = { authority, shop, lifecycle: event.lifecycle, scenario, locked: locked?.() ?? false, readWait: remaining };
  const latest = useRef(context);
  useLayoutEffect(() => { latest.current = context; mounted.current = true; return () => { mounted.current = false; }; });
  const source = (): Context => {
    if (!mounted.current) throw new Error('選択対象が変わりました。元の店舗で照会してください。');
    return { ...latest.current, locked: locked?.() ?? false, readWait: remaining };
  };
  useEffect(() => {
    const refresh = () => setTick(n => n + 1);
    const storage = (e: StorageEvent) => { if (e.key === databaseKey || e.key === null) refresh(); };
    const foreground = () => { if (!document.hidden) refresh(); };
    window.addEventListener('storage', storage);
    window.addEventListener(catalogChanged, refresh);
    document.addEventListener('visibilitychange', foreground);
    return () => { window.removeEventListener('storage', storage); window.removeEventListener(catalogChanged, refresh);
      document.removeEventListener('visibilitychange', foreground); };
  }, []);
  let ticket;
  let updateRequired = false;
  let storageError = false;
  try {
    ticket = workspace?.ticket(context);
    updateRequired = workspace?.requiresUpdate(authority.accountId) ?? false;
  } catch { storageError = true; }
  const { catalog, stock } = productAccess(authority, event.event_id, shop.shop_id);
  if (shop.event_id !== event.event_id || !stock) return null;
  return <div className="mg-products"><div className="mg-page-heading"><div><h1>商品・在庫</h1>
    <p className="mg-event-name">{event.name} ／ {shop.name}</p></div></div>
    {storageError && <p role="alert">保存済みの操作を確認できません。更新を停止しています。</p>}
    {updateRequired && <p role="alert">この画面版では新しい変更を開始できません。画面版を更新し、元の操作を確認してください。</p>}
    {workspace && ticket && <Recovery key={ticket.key} workspace={workspace} context={context} source={source} ticket={ticket} />}
    {workspace && draft && online && !storageError && canWrite(context, draft.operation === 'createInventoryMove', updateRequired) &&
      <fieldset hidden={!!ticket} disabled={!!ticket}><Editor target={draft} shopId={shop.shop_id} close={() => setDraft(undefined)} send={async command => {
        await workspace.start(source, command, () => setDraft(undefined));
      }} /></fieldset>}
    {!catalog ? <EmptyState title="在庫専任の担当者へ">現在の資格では業務商品一覧を取得できません。在庫を確認する商品の選択方法は未確定です。</EmptyState>
      : !online ? <p role="alert" className="mg-state">通信できません。接続が戻ると商品情報を再取得します。</p>
      : <div hidden={!!draft && !ticket}><Catalog eventId={event.event_id} shopId={shop.shop_id} reader={reader} remaining={remaining} stockAllowed={stock} revision={tick} manageProduct={canWrite(context, false, updateRequired)} manageStock={canWrite(context, true, updateRequired)}
        edit={workspace && !ticket && !storageError && !draft && !updateRequired ? setDraft : undefined} /></div>}
  </div>;
}
