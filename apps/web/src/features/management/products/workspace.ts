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
export type Ticket = Identity & { digest: string; sent: boolean; waitUntil: number; throttled: boolean; clientUpdateRequired?: boolean; responseAt?: number; directError?: { code: string; message: string }; sentAt: number };
type Receipt = { digest: string; resource?: string; code?: string; message?: string; visibleAt: number };
type Database = { catalog: CatalogData; tickets: Record<string, Ticket>; receipts: Record<string, Receipt>; writes: number; waits: Record<string, number>; readWaits: Record<string, number>; clientUpdateRequired: Record<string, boolean> };
type Runtime = {
  read(): string | null; save(raw: string): void; lock<T>(run: () => T): Promise<T>;
  now(): number; sleep(ms: number): Promise<void>; online(): boolean; changed(): void;
};
const area = (actor: string, event: string, shop: string) => JSON.stringify([actor, event, shop]);
const receiptId = (t: Identity) => JSON.stringify([t.actor, t.event, t.operation, t.key]);
const operations = ['createProduct', 'updateProduct', 'archiveProduct', 'createInventoryMove'];
function deny(message: string): never { throw new CommandError('FORBIDDEN', message); }
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function validDatabase(raw: string): Database {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('保存済みの操作記録を読み取れません。更新を停止しています。'); }
  if (!isRecord(value) || !isRecord(value.catalog) || !Array.isArray(value.catalog.products) ||
      !isRecord(value.catalog.stocks) || !isRecord(value.catalog.moves) || !Array.isArray(value.catalog.reservationHistory) ||
      (value.catalog.reservations !== undefined && (!Array.isArray(value.catalog.reservations) || !value.catalog.reservations.every(row =>
        isRecord(row) && typeof row.payment_request_id === 'string' && typeof row.event_id === 'string' &&
        typeof row.shop_id === 'string' && ['ACTIVE', 'CANCELLED'].includes(String(row.status)) &&
        Array.isArray(row.lines) && row.lines.every(line => isRecord(line) && typeof line.product_id === 'string' &&
          Number.isInteger(line.quantity) && Number(line.quantity) > 0)))) ||
      !isRecord(value.tickets) || !isRecord(value.receipts) || !Number.isSafeInteger(value.writes) || Number(value.writes) < 0 ||
      !isRecord(value.waits) || !Object.values(value.waits).every(n => typeof n === 'number' && Number.isFinite(n)) ||
      (value.readWaits !== undefined && (!isRecord(value.readWaits) || !Object.values(value.readWaits).every(n => typeof n === 'number' && Number.isFinite(n)))) ||
      (value.clientUpdateRequired !== undefined && (!isRecord(value.clientUpdateRequired) || !Object.values(value.clientUpdateRequired).every(n => typeof n === 'boolean'))))
    throw new Error('保存済みの操作記録が不正です。更新を停止しています。');
  for (const [scope, ticket] of Object.entries(value.tickets)) {
    if (!isRecord(ticket) || typeof ticket.actor !== 'string' || typeof ticket.event !== 'string' || typeof ticket.shop !== 'string' ||
        typeof ticket.key !== 'string' || !operations.includes(String(ticket.operation)) ||
        (ticket.product !== undefined && typeof ticket.product !== 'string') ||
        typeof ticket.digest !== 'string' || !/^[0-9a-f]{64}$/.test(ticket.digest) ||
        typeof ticket.sent !== 'boolean' || typeof ticket.waitUntil !== 'number' || !Number.isFinite(ticket.waitUntil) ||
        typeof ticket.throttled !== 'boolean' || (ticket.clientUpdateRequired !== undefined && typeof ticket.clientUpdateRequired !== 'boolean') ||
        (ticket.responseAt !== undefined && (typeof ticket.responseAt !== 'number' || !Number.isFinite(ticket.responseAt))) ||
        typeof ticket.sentAt !== 'number' || !Number.isFinite(ticket.sentAt) ||
        (ticket.directError !== undefined && (!isRecord(ticket.directError) || typeof ticket.directError.code !== 'string' || typeof ticket.directError.message !== 'string')) ||
        scope !== area(ticket.actor, ticket.event, ticket.shop))
      throw new Error('保存済みの操作記録が不正です。更新を停止しています。');
  }
  for (const [id, receipt] of Object.entries(value.receipts)) {
    if (!isRecord(receipt) || typeof receipt.digest !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.digest) ||
        (receipt.resource !== undefined && typeof receipt.resource !== 'string') ||
        (receipt.code !== undefined && typeof receipt.code !== 'string') ||
        (receipt.message !== undefined && typeof receipt.message !== 'string') ||
        typeof receipt.visibleAt !== 'number' || !Number.isFinite(receipt.visibleAt))
      throw new Error('保存済みの結果記録が不正です。更新を停止しています。');
    let identity: unknown;
    try { identity = JSON.parse(id); } catch { throw new Error('保存済みの結果記録が不正です。更新を停止しています。'); }
    if (!Array.isArray(identity) || identity.length !== 4 || identity.some(part => typeof part !== 'string') ||
        !operations.includes(String(identity[2])))
      throw new Error('保存済みの結果記録が不正です。更新を停止しています。');
  }
  const catalog = { ...value.catalog, reservations: value.catalog.reservations ?? [] };
  return { ...value, catalog, readWaits: value.readWaits ?? {}, clientUpdateRequired: value.clientUpdateRequired ?? {} } as unknown as Database;
}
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
export function canWrite(c: Context, inventory: boolean, updateRequired = false, recovery = false) {
  return !['401', '403', '404', '422', '500', '503', 'offline'].includes(c.scenario) && !c.locked && c.lifecycle !== 'COMPLETED' && canDisplayPermission(c.authority, c.shop.event_id, c.shop.shop_id,
    inventory ? 'MANAGE_INVENTORY' : 'MANAGE_PRODUCTS') && (!updateRequired || recovery);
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
    return raw === null ? { catalog: seedCatalog(), tickets: {}, receipts: {}, writes: 0, waits: {}, readWaits: {}, clientUpdateRequired: {} } : validDatabase(raw);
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
  function readWaitUntil(c: Context, db: Database) {
    const remaining = c.readWait?.() ?? 0;
    return Math.max(db.readWaits[c.authority.accountId] ?? 0, runtime.now() + remaining);
  }
  async function send(source: ContextSource, t: Ticket, command: Command, manual: boolean) {
    const c = source();
    check(c, t, true);
    available(c);
    const delayedLimit = c.scenario === 'late-limit';
    const digest = await fingerprint(t.event, command);
    const scope = area(t.actor, t.event, t.shop);
    let clientUpdateRequired = false;
    await transact(db => {
      const current = source();
      check(current, t, true);
      available(current);
      const active = db.tickets[scope];
      if (!active || active.key !== t.key || active.digest !== digest) throw new CommandError('IDEMPOTENCY_CONFLICT', '元の要求内容を確認できません。');
      const readWait = readWaitUntil(current, db);
      if (Math.max(active.waitUntil, db.waits[t.actor] ?? 0, readWait) > runtime.now())
        throw new CommandError('RATE_LIMITED', 'HTTP 429 · 待機期限後に元の操作を確認してください。');
      if (manual && !active.throttled && !active.clientUpdateRequired) throw new Error('この要求は再試行済みです。');
      if (db.clientUpdateRequired[t.actor] &&
          !(manual && active.clientUpdateRequired && current.scenario !== 'old-client'))
        throw new CommandError('CLIENT_UPDATE_REQUIRED', '現在の画面版と資格を確認してから元の要求を再開してください。');
      if (manual && active.clientUpdateRequired) {
        if (current.scenario === 'old-client') throw new CommandError('CLIENT_UPDATE_REQUIRED', '画面更新後に元の要求を再開してください。');
        active.clientUpdateRequired = false;
        delete db.clientUpdateRequired[t.actor];
      }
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
      if (current.scenario === 'old-client') {
        active.clientUpdateRequired = true;
        db.clientUpdateRequired[t.actor] = true;
        clientUpdateRequired = true;
        return;
      }
      const receipt: Receipt = { digest, visibleAt: runtime.now() + (c.scenario === 'accepted' ? 3000 : 0) };
      try {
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
    if (clientUpdateRequired) throw new CommandError('CLIENT_UPDATE_REQUIRED', '画面更新後に元の要求を照会・再開してください。');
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
      const readWait = readWaitUntil(current, db);
      if (Math.max(readWait, db.waits[t.actor] ?? 0) > runtime.now())
        throw new CommandError('RATE_LIMITED', 'HTTP 429 · 待機期限後に操作してください。');
      if (db.clientUpdateRequired[t.actor])
        throw new CommandError('CLIENT_UPDATE_REQUIRED', '画面更新後に元の要求を照会・再開してください。');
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
    if (active.clientUpdateRequired) return { status: 'CLIENT_UPDATE_REQUIRED' as const, code: 'CLIENT_UPDATE_REQUIRED' };
    if (!active.sent) return { status: 'UNSENT' as const };
    if (active.responseAt && active.responseAt > runtime.now()) return { status: 'UNKNOWN' as const };
    const until = Math.max(active.waitUntil, db.waits[t.actor] ?? 0, runtime.now() + (c.readWait?.() ?? 0));
    if (until > runtime.now()) return { status: 'RATE_LIMITED' as const, until };
    if (active.directError) return { status: 'REFUSED' as const, ...active.directError };
    const receipt = db.receipts[receiptId(t)];
    if (receipt && receipt.digest !== active.digest)
      throw new Error('保存済みの結果が元の要求と一致しません。復旧記録を保持しています。');
    if (!receipt) return { status: 'UNKNOWN' as const, retry: active.throttled && attempts.has(t.key), reenter: active.throttled && !attempts.has(t.key) };
    if (runtime.now() < receipt.visibleAt) return { status: 'PENDING' as const };
    const product = db.catalog.products.find(p => p.event_id === t.event && p.shop_id === t.shop && p.product_id ===
      (t.operation === 'createProduct' ? receipt.resource : t.product));
    if (receipt.code) return { status: 'REJECTED' as const, code: receipt.code, message: receipt.message,
      product: productAccess(c.authority, t.event, t.shop).catalog ? product : undefined,
      stock: t.product && productAccess(c.authority, t.event, t.shop).stock ? db.catalog.stocks[t.product] : undefined };
    if (!receipt.resource ||
        ((t.operation === 'updateProduct' || t.operation === 'archiveProduct') &&
          receipt.resource !== t.product)) {
      throw new Error('保存済みの結果と元の対象商品が一致しません。復旧記録を保持しています。');
    }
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
    const updateResume = result.status === 'CLIENT_UPDATE_REQUIRED' && source().scenario !== 'old-client';
    const retryAllowed = result.status === 'UNKNOWN' && (result.retry || result.reenter);
    if ((!updateResume && !retryAllowed) || !command || await fingerprint(t.event, command) !== t.digest) throw new Error('同じ要求を再試行できません。');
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
  const remaining = (actor: string) => Math.max(0, (database().waits[actor] ?? 0) - runtime.now(), (database().readWaits[actor] ?? 0) - runtime.now());
  const readRemaining = (actor: string) => Math.max(0, (database().readWaits[actor] ?? 0) - runtime.now());
  async function observeReadWait(actor: string, seconds: number) {
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Retry-Afterの値が不正です。');
    const deadline = runtime.now() + seconds * 1000;
    await transact(db => { db.readWaits[actor] = Math.max(db.readWaits[actor] ?? 0, deadline); });
  }
  const requiresUpdate = (actor: string) => database().clientUpdateRequired[actor] === true;
  return { catalog: () => database().catalog, remaining, readRemaining, observeReadWait, requiresUpdate, ticket, start, inspect, finish, retry,
    confirmed: (t: Ticket) => structuredClone(attempts.get(t.key)) };
}
export type Workspace = ReturnType<typeof createProductWorkspace>;
