import { useEffect, useState } from 'react';
import { count, nextOnHand, validate, type Command } from './commands';
import type { Product, Stock } from './contracts';
import { saleLabels } from './model';

export type DraftTarget = { operation: 'createProduct' } |
  { operation: 'updateProduct' | 'archiveProduct'; product: Product } |
  { operation: 'createInventoryMove'; product: Product; stock: Stock };

export const fieldNames: Record<string, string> = {
  name: '商品名', description: '説明', price: '価格（円）', display_order: '表示順', status: '販売状態',
  inventory_managed: '在庫管理', expected_version: '対象版', reason: '理由', quantity: '数量', target_on_hand: '訂正後の手元数',
  kind: '在庫操作', product_id: '商品ID', shop_id: '店舗ID',
};
export const operationNames = { createProduct: '商品作成', updateProduct: '商品編集', archiveProduct: '商品アーカイブ', createInventoryMove: '在庫移動' };
export function BodyFacts({ body }: { body: Command['body'] }) {
  return <dl className="mg-shop-facts">{Object.entries(body).map(([key, value]) =>
    <div key={key}><dt>{fieldNames[key] ?? key}</dt><dd>{typeof value === 'boolean' ? (value ? '対象' : '対象外') : String(value)}</dd></div>)}</dl>;
}
function integer(value: string) {
  if (!/^\d+$/.test(value)) throw new Error('数量・表示順は半角の整数で入力してください。');
  return count(Number(value));
}
export function Editor({ target, shopId, send, close }: { target: DraftTarget; shopId: string;
  send: (command: Command) => Promise<void>; close: () => void }) {
  const p = 'product' in target ? target.product : undefined;
  const [name, setName] = useState(p?.name ?? '');
  const [description, setDescription] = useState(p?.description ?? '');
  const [price, setPrice] = useState(p?.price ?? '');
  const [order, setOrder] = useState(String(p?.display_order ?? 0));
  const [managed, setManaged] = useState(p?.inventory_managed ?? true);
  const [status, setStatus] = useState(p?.status ?? 'ON_SALE');
  const [kind, setKind] = useState<'ADD' | 'WASTE' | 'CORRECTION'>('ADD');
  const [quantity, setQuantity] = useState('');
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState<Command>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { document.getElementById('m06-editor-title')?.focus(); }, [confirmed]);
  function command(): Command {
    if (target.operation === 'createInventoryMove') {
      const n = integer(quantity);
      const move = kind === 'CORRECTION' ? { kind, target_on_hand: n } as const : { kind, quantity: n };
      nextOnHand(target.stock, move);
      return { operation: target.operation, body: { ...move, reason, expected_version: target.stock.version, product_id: target.product.product_id } };
    }
    if (target.operation === 'archiveProduct') return { operation: target.operation, id: target.product.product_id, body: { expected_version: target.product.version, reason } };
    const fields = { name, description, price, display_order: integer(order), inventory_managed: managed };
    if (target.operation === 'createProduct') return { operation: target.operation, body: { ...fields, shop_id: shopId } };
    return { operation: target.operation, id: target.product.product_id, body: { ...fields, status, expected_version: target.product.version, reason } };
  }
  return <section className="mg-panel mg-settings" aria-label="変更内容"><h2 tabIndex={-1} id="m06-editor-title">{operationNames[target.operation]}{confirmed ? 'の確認' : ''}</h2>
    {p && <p>{p.name}（商品版 {p.version}）</p>}
    {target.operation === 'createInventoryMove' && <p>手元 {target.stock.on_hand} ／ 予約 {target.stock.reserved} ／ 販売可能 {target.stock.available} ／ 在庫版 {target.stock.version}</p>}
    {error && <p role="alert">{error}</p>}
    {confirmed ? <><BodyFacts body={confirmed.body} /><button type="button" className="mg-button" disabled={busy} onClick={async () => {
      setBusy(true);
      try { await send(confirmed); } catch (e) { setError(e instanceof Error ? e.message : '元の要求を照会してください。'); } finally { setBusy(false); }
    }}>変更を確定</button> <button className="mg-button" disabled={busy} onClick={() => setConfirmed(undefined)}>入力に戻る</button></> :
      <form onSubmit={e => { e.preventDefault(); try { const next = command(); validate(next); setError(''); setConfirmed(next); } catch (err) { setError((err as Error).message); } }}>
        {(target.operation === 'createProduct' || target.operation === 'updateProduct') && <>
          <label className="mg-field">商品名<input value={name} onChange={e => setName(e.target.value)} /></label>
          <label className="mg-field">説明<textarea value={description} onChange={e => setDescription(e.target.value)} /></label>
          <label className="mg-field">価格（円）<input inputMode="numeric" value={price} onChange={e => setPrice(e.target.value)} /></label>
          <label className="mg-field">表示順<input inputMode="numeric" value={order} onChange={e => setOrder(e.target.value)} /></label>
          <label><input type="checkbox" checked={managed} onChange={e => setManaged(e.target.checked)} /> 在庫管理対象</label>
          {target.operation === 'updateProduct' && <label className="mg-field">販売状態<select value={status} onChange={e => setStatus(e.target.value as Product['status'])}>
            {(['ON_SALE','STOPPED'] as const).map(s => <option value={s} key={s}>{saleLabels[s]}</option>)}</select></label>}
        </>}
        {target.operation === 'createInventoryMove' && <>
          <label className="mg-field">在庫操作<select value={kind} onChange={e => setKind(e.target.value as typeof kind)}>
            <option value="ADD">入荷</option><option value="WASTE">廃棄</option><option value="CORRECTION">手元数の訂正</option></select></label>
          <label className="mg-field">{kind === 'CORRECTION' ? '訂正後の手元数' : '数量'}<input inputMode="numeric" value={quantity} onChange={e => setQuantity(e.target.value)} /></label>
        </>}
        {target.operation !== 'createProduct' && <label className="mg-field">理由<textarea value={reason} onChange={e => setReason(e.target.value)} /></label>}
        <button className="mg-button" type="submit">変更内容を確認</button> <button className="mg-button" type="button" onClick={close}>閉じる</button>
      </form>}
  </section>;
}
