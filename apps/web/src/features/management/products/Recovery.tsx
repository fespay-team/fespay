import { useEffect, useState } from 'react';
import { operationNames, BodyFacts, fieldNames, Editor, type DraftTarget } from './Editor';
import { productAccess } from './model';
import { canWrite, type Context, type ContextSource, type Ticket, type Workspace } from './workspace';

export function Recovery({ workspace, source, context, ticket }: { workspace: Workspace; source: ContextSource; context: Context; ticket: Ticket }) {
  const [tick, setTick] = useState(0);
  const [error, setError] = useState('');
  const [reentry, setReentry] = useState<DraftTarget>();
  const refresh = () => setTick(n => n + 1);
  let result;
  let loadError;
  try { result = workspace.inspect(() => context, ticket); } catch (e) { loadError = (e as Error).message; }
  const state = result?.status;
  const until = result?.status === 'RATE_LIMITED' ? result.until : 0;
  useEffect(() => {
    const onVisible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', refresh);
    const elapsed = Date.now() - ticket.sentAt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!document.hidden && navigator.onLine && (state === 'RATE_LIMITED' || (elapsed < 120000 && (state === 'PENDING' || state === 'UNKNOWN'))))
      timer = setTimeout(refresh, state === 'RATE_LIMITED' ? Math.max(1, Math.min(1000, until - Date.now())) : elapsed < 30000 ? 2000 : 5000);
    return () => { clearTimeout(timer); window.removeEventListener('online', refresh); document.removeEventListener('visibilitychange', onVisible); };
  }, [tick, state, ticket.sentAt, until]);
  const original = workspace.confirmed(ticket);
  const updateResumeReady = result?.status === 'CLIENT_UPDATE_REQUIRED' && context.scenario !== 'old-client';
  const mayRetry = canWrite(context, ticket.operation === 'createInventoryMove',
    workspace.requiresUpdate(ticket.actor), updateResumeReady);
  const mayReenter = ((result?.status === 'UNKNOWN' && result.reenter) || updateResumeReady) && mayRetry &&
    productAccess(context.authority, ticket.event, ticket.shop).catalog;
  const delay = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  async function act(f: () => Promise<unknown>) {
    setError('');
    try { await f(); } catch (e) { setError((e as Error).message); }
    refresh();
  }
  return <section className="mg-panel" aria-label="更新結果"><h2>{operationNames[ticket.operation]}の結果</h2>
    {(error || loadError) && <p role="alert">{error || loadError}</p>}
    <div role="status">
      {state === 'UNSENT' && <p>元の要求を確保しました。送信前です。</p>}
      {state === 'RATE_LIMITED' && <p>HTTP 429 · あと{delay}秒待って元の要求を照会してください。</p>}
      {state === 'UNKNOWN' && <p>結果確認中（UNKNOWN）。成立の有無を確認できません。</p>}
      {state === 'CLIENT_UPDATE_REQUIRED' && <p>画面版更新が必要です。元の要求は失敗確定ではなく、記録を保持しています。fixtureでは画面版を通常へ切り替えてから、同じ要求を明示的に再開してください。</p>}
      {state === 'PENDING' && <p>受付済み（202 / PENDING）。元の要求を照会しています。</p>}
      {result?.status === 'REFUSED' && <p>要求受付前に拒否 · {result.code} · {result.message}</p>}
      {result?.status === 'REJECTED' && <><p>更新拒否 · {result.code} · {result.message}</p>
        {result.code === 'VERSION_CONFLICT' && <><h3>確認時の入力</h3>{original ? <BodyFacts body={original.body} /> : <p>再読込前の入力は保持していません。</p>}
          {original && result.product && original.operation === 'updateProduct' && <><h3>入力と現在値の差分</h3><dl className="mg-shop-facts">{(['name', 'description', 'price', 'status', 'display_order', 'inventory_managed'] as const).filter(k => original.body[k] !== result.product![k]).map(k => <div key={k}><dt>{fieldNames[k]}</dt><dd>{String(original.body[k])} → {String(result.product![k])}</dd></div>)}</dl></>}
          <h3>最新の正本</h3>{result.product && <p>{result.product.name} ／ {result.product.description} ／ {result.product.price}円 ／ {result.product.status} ／ 表示順 {result.product.display_order} ／ 在庫管理 {result.product.inventory_managed ? '対象' : '対象外'} ／ 商品版 {result.product.version}</p>}
          {result.stock && <p>手元 {result.stock.on_hand} ／ 予約 {result.stock.reserved} ／ 販売可能 {result.stock.available} ／ 在庫版 {result.stock.version}</p>}</>}
      </>}
      {result?.status === 'SUCCEEDED' && <><p>正本で更新を確認しました。</p>
        {result.product && <p>{result.product.name} ／ {result.product.price}円 ／ {result.product.status} ／ 商品版 {result.product.version}</p>}
        {result.move && <p>移動ID {result.move.inventory_move_id} ／ {result.move.kind} ／ {result.move.quantity}個 ／ {result.move.reason}</p>}
        {result.stock && <p>手元 {result.stock.on_hand} ／ 予約 {result.stock.reserved} ／ 販売可能 {result.stock.available} ／ 在庫版 {result.stock.version}</p>}</>}
    </div>
    {state === 'UNSENT' && <button className="mg-button" onClick={() => void act(() => workspace.finish(source, ticket))}>未送信の操作を閉じる</button>}
    {state === 'SUCCEEDED' || state === 'REJECTED' || state === 'REFUSED' ? <button className="mg-button" onClick={() => void act(() => workspace.finish(source, ticket))}>結果を確認して閉じる</button> :
      <button className="mg-button" disabled={delay > 0} onClick={refresh}>元の要求を照会</button>}
    {mayReenter && <button className="mg-button" onClick={() => {
      try {
        const c = source();
        if (ticket.operation === 'createProduct') return setReentry({ operation: ticket.operation });
        const data = workspace.catalog();
        const product = data.products.find(p => p.product_id === ticket.product && p.event_id === c.shop.event_id && p.shop_id === c.shop.shop_id);
        if (!product) throw new Error('対象商品を確認できません。');
        if (ticket.operation === 'createInventoryMove') setReentry({ operation: ticket.operation, product, stock: data.stocks[product.product_id] });
        else setReentry({ operation: ticket.operation, product });
      } catch (e) { setError((e as Error).message); }
    }}>元の入力を再確認</button>}
    {reentry && mayReenter && <Editor target={reentry} shopId={ticket.shop}
      close={() => setReentry(undefined)} send={async command => { await workspace.retry(source, ticket, command); setReentry(undefined); refresh(); }} />}
    {result?.status === 'CLIENT_UPDATE_REQUIRED' && original && mayRetry &&
      <button className="mg-button" onClick={() => void act(() => workspace.retry(source, ticket))}>更新を確認して元の要求を再開</button>}
    {result?.status === 'UNKNOWN' && result.retry && mayRetry && <button className="mg-button" onClick={() => void act(() => workspace.retry(source, ticket))}>同じ内容で再試行</button>}
  </section>;
}
