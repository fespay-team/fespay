import { canDisplayPermission, type DisplayAuthority } from '../model';
import type { EventGuide, Shop } from '../contracts';
import { applyCommand, CommandError, targetId, validate, type CatalogData, type Command } from './commands';
import { productAccess } from './model';
import { seedCatalog, type ProductScenario } from './fixture';

export const databaseKey = 'fespay:m06:fixture:v1';
export const catalogChanged = 'fespay:m06:catalog-changed';
export type Context = { authority: DisplayAuthority; shop: Shop; lifecycle: EventGuide['lifecycle']; scenario: ProductScenario; locked: boolean; readWait?: () => number };
export type ContextSource = () => Context;
type Identity = { actor: string; event: string; shop: string; operation: Command['operation']; product?: string; key: string };
export type Ticket = Identity & { digest: string; sent: boolean; waitUntil: number; throttled: boolean; responseAt?: number; directError?: { code: string; message: string }; sentAt: number };
type Receipt = { digest: string; resource?: string; code?: string; message?: string; visibleAt: number };
type Database = { catalog: CatalogData; tickets: Record<string, Ticket>; receipts: Record<string, Receipt>; writes: number; waits: Record<string, number> };
type Runtime = {
  read(): string | null; save(raw: string): void; lock<T>(run: () => T): Promise<T>;
  now(): number; sleep(ms: number): Promise<void>; online(): boolean; changed(): void;
};
const area = (actor: string, event: string, shop: string) => JSON.stringify([actor, event, shop]);
const receiptId = (t: Identity) => JSON.stringify([t.actor, t.event, t.operation, t.key]);
function deny(message: string): never { throw new CommandError('FORBIDDEN', message); }
function check(context: Context, t: Identity, write: boolean) {
  const { authority, shop, scenario } = context;
  if (scenario === '401' || scenario === '403' || authority.accountId !== t.actor || shop.event_id !== t.event || shop.shop_id !== t.shop)
    deny('現在の資格と店舗を確認してください。');
  const inventory = t.operation === 'createInventoryMove';
  const allowed = write || inventory
    ? canDisplayPermission(authority, t.event, t.shop, inventory ? 'MANAGE_INVENTORY' : 'MANAGE_PRODUCTS')
    : productAccess(authority, t.event, t.shop).catalog;
  if (!allowed || (write && context.locked)) deny('現在この操作を実行できません。');
}
export function canWrite(c: Context, inventory: boolean) {
  return !['401', '403', '404', '422', '500', '503', 'offline'].includes(c.scenario) && !c.locked && c.lifecycle !== 'COMPLETED' && canDisplayPermission(c.authority, c.shop.event_id, c.shop.shop_id,
    inventory ? 'MANAGE_INVENTORY' : 'MANAGE_PRODUCTS');
}
async function fingerprint(eventId: string, command: Command) {
  const body = Object.fromEntries(Object.entries(command.body).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const encoded = new TextEncoder().encode(JSON.stringify({ event_id_or_global_scope: eventId,
    method: command.operation === 'archiveProduct' ? 'DELETE' : command.operation === 'updateProduct' ? 'PATCH' : 'POST',
    operationId: command.operation, path_resource_ids: 'id' in command ? [command.id] : [], validated_body: body }));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoded)), n => n.toString(16).padStart(2, '0')).join('');
}
export function browserRuntime(): Runtime {
  return {
    read: () => localStorage.getItem(databaseKey), save: raw => localStorage.setItem(databaseKey, raw),
    lock: run => {
      if (!navigator.locks) throw new Error('排他制御を利用できないため更新できません。');
      return navigator.locks.request(databaseKey, run);
    },
    now: Date.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), online: () => navigator.onLine,
    changed: () => window.dispatchEvent(new Event(catalogChanged)),
  };
}
export function createProductWorkspace(runtime: Runtime) {
  // Only the origin tab retains the confirmed request body. The fixture server persists
  // canonical resources, a digest and result pointers. Recovery never reconstructs a request.
  const attempts = new Map<string, Command>();
  function database(): Database {
    const raw = runtime.read();
    return raw === null ? { catalog: seedCatalog(), tickets: {}, receipts: {}, writes: 0, waits: {} } : JSON.parse(raw);
  }
  function transact<T>(run: (db: Database) => T) {
    return runtime.lock(() => {
      const db = database();
      const result = run(db);
      runtime.save(JSON.stringify(db));
      runtime.changed();
      return result;
    });
  }
  function ticket(c: Context) { return database().tickets[area(c.authority.accountId, c.shop.event_id, c.shop.shop_id)]; }
  function available(c: Context) {
    if (['404', '422', '500', '503'].includes(c.scenario)) throw new Error('HTTP ' + c.scenario + ' · 現在の取得資格・接続状態を確認してください。');
    if (!runtime.online() || c.scenario === 'offline') throw new Error('通信が戻ってから元の操作を確認してください。');
  }
  async function send(source: ContextSource, t: Ticket, command: Command, manual: boolean) {
    const c = source();
    check(c, t, true);
    available(c);
    const delayedLimit = c.scenario === 'late-limit';
    const digest = await fingerprint(t.event, command);
    const scope = area(t.actor, t.event, t.shop);
    await transact(db => {
      const current = source();
      check(current, t, true);
      available(current);
      const active = db.tickets[scope];
      if (!active || active.key !== t.key || active.digest !== digest) throw new CommandError('IDEMPOTENCY_CONFLICT', '元の要求内容を確認できません。');
      if (Math.max(active.waitUntil, db.waits[t.actor] ?? 0) > runtime.now()) throw new Error('再試行待機中です。');
      if (manual && !active.throttled) throw new Error('この要求は再試行済みです。');
      active.sent = true;
      delete active.responseAt;
      db.writes++;
      const index = receiptId(t);
      const existing = db.receipts[index];
      if (existing && existing.digest !== digest) throw new CommandError('IDEMPOTENCY_CONFLICT', '元の要求内容と異なります。');
      if (existing) return;
      if (delayedLimit || current.scenario === '429') {
        // The simulated server has refused the write. A late response and its full
        // Retry-After remain recoverable even when the sending tab is closed.
        active.responseAt = runtime.now() + (delayedLimit ? 11000 : 0);
        active.waitUntil = Math.max(active.waitUntil, active.responseAt + 5000);
        db.waits[t.actor] = Math.max(db.waits[t.actor] ?? 0, active.waitUntil);
        active.throttled = true;
        return;
      }
      active.throttled = false;
      const receipt: Receipt = { digest, visibleAt: runtime.now() + (c.scenario === 'accepted' ? 3000 : 0) };
      try {
        if (current.scenario === 'old-client') throw new CommandError('CLIENT_UPDATE_REQUIRED', '新しい更新には画面の更新が必要です。元の要求は照会できます。');
        if (current.lifecycle === 'COMPLETED') throw new CommandError('INVALID_STATE', '完了済みイベントです。');
        const next = structuredClone(db.catalog);
        receipt.resource = applyCommand(next, current.shop, command, new Date(runtime.now()).toISOString());
        db.catalog = next;
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        if (!['VERSION_CONFLICT', 'INSUFFICIENT_STOCK', 'INVALID_STATE'].includes(error.code)) {
          active.directError = { code: error.code, message: error.message };
          return;
        }
        receipt.code = error.code;
        receipt.message = error.message;
      }
      db.receipts[index] = receipt;
    });
    if (c.scenario === 'late' || delayedLimit) await runtime.sleep(11000);
    if (c.scenario === 'lost') throw new Error('更新の応答が失われました。元の要求を照会してください。');
    return c.scenario === 'accepted' ? 202 : undefined;
  }
  // The deadline only ends the client's wait. Late completion may update the
  // fixture server record, never an editor or a newer operation in this tab.
  async function dispatch(source: ContextSource, t: Ticket, command: Command, manual = false) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([send(source, t, command, manual), new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 10000);
      })]);
    } finally { clearTimeout(timer); }
  }
  async function start(source: ContextSource, input: Command, reserved?: () => void) {
    const c = source();
    const command = structuredClone(input);
    validate(command);
    const t: Ticket = { actor: c.authority.accountId, event: c.shop.event_id, shop: c.shop.shop_id,
      product: targetId(command), key: crypto.randomUUID(), operation: command.operation, digest: await fingerprint(c.shop.event_id, command),
      sent: false, waitUntil: 0, throttled: false, sentAt: runtime.now() };
    await transact(db => {
      const current = source();
      check(current, t, true);
      available(current);
      const scope = area(t.actor, t.event, t.shop);
      if ((current.readWait?.() ?? 0) > 0 || (db.waits[t.actor] ?? 0) > runtime.now()) throw new Error('HTTP 429 · 待機期限後に操作してください。');
      if (db.tickets[scope]) throw new Error('先に元の操作の結果を確認してください。');
      db.tickets[scope] = t;
    });
    attempts.set(t.key, command);
    reserved?.();
    return dispatch(source, t, command);
  }
  function inspect(source: ContextSource, t: Ticket) {
    const c = source();
    check(c, t, false);
    available(c);
    const db = database();
    const active = db.tickets[area(t.actor, t.event, t.shop)];
    if (!active || active.key !== t.key || active.operation !== t.operation || active.product !== t.product || active.digest !== t.digest)
      throw new Error('この操作の表示は終了しました。');
    if (!active.sent) return { status: 'UNSENT' as const };
    if (active.responseAt && active.responseAt > runtime.now()) return { status: 'UNKNOWN' as const };
    const until = Math.max(active.waitUntil, db.waits[t.actor] ?? 0, runtime.now() + (c.readWait?.() ?? 0));
    if (until > runtime.now()) return { status: 'RATE_LIMITED' as const, until };
    if (active.directError) return { status: 'REFUSED' as const, ...active.directError };
    const receipt = db.receipts[receiptId(t)];
    if (!receipt) return { status: 'UNKNOWN' as const, retry: active.throttled && attempts.has(t.key), reenter: active.throttled && !attempts.has(t.key) };
    if (runtime.now() < receipt.visibleAt) return { status: 'PENDING' as const };
    const product = db.catalog.products.find(p => p.event_id === t.event && p.shop_id === t.shop && p.product_id ===
      (t.operation === 'createProduct' ? receipt.resource : t.product));
    if (receipt.code) return { status: 'REJECTED' as const, code: receipt.code, message: receipt.message,
      product: productAccess(c.authority, t.event, t.shop).catalog ? product : undefined,
      stock: t.product && productAccess(c.authority, t.event, t.shop).stock ? db.catalog.stocks[t.product] : undefined };
    if (!product) throw new Error('商品正本の対象を確認できません。');
    if (t.operation === 'createInventoryMove') {
      const move = db.catalog.moves[receipt.resource!];
      if (!move || move.product_id !== product.product_id || move.event_id !== t.event || move.shop_id !== t.shop) throw new Error('在庫移動の正本を確認できません。');
      return { status: 'SUCCEEDED' as const, move, stock: db.catalog.stocks[move.product_id] };
    }
    return { status: 'SUCCEEDED' as const, product };
  }
  async function retry(source: ContextSource, t: Ticket, reentered?: Command) {
    const result = inspect(source, t);
    const command = attempts.get(t.key) ?? (reentered && structuredClone(reentered));
    if (result.status !== 'UNKNOWN' || !(result.retry || result.reenter) || !command || await fingerprint(t.event, command) !== t.digest) throw new Error('同じ要求を再試行できません。');
    check(source(), t, true);
    attempts.set(t.key, command);
    return dispatch(source, t, command, true);
  }
  async function finish(source: ContextSource, t: Ticket) {
    await transact(db => {
      const result = inspect(source, t);
      if (result.status !== 'SUCCEEDED' && result.status !== 'REJECTED' && result.status !== 'REFUSED' && result.status !== 'UNSENT') throw new Error('結果確認中です。');
      delete db.tickets[area(t.actor, t.event, t.shop)];
    });
    attempts.delete(t.key);
  }
  const remaining = (actor: string) => Math.max(0, (database().waits[actor] ?? 0) - runtime.now());
  return { catalog: () => database().catalog, remaining, ticket, start, inspect, finish, retry,
    confirmed: (t: Ticket) => structuredClone(attempts.get(t.key)) };
}
export type Workspace = ReturnType<typeof createProductWorkspace>;
