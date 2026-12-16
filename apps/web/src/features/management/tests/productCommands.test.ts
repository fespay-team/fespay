import test from 'node:test';
import assert from 'node:assert/strict';
import { events, grants, profiles, shops, type ProfileId } from '../fixtures';
import { applyCommand, nextOnHand, validate, type Command } from '../products/commands';
import { createProductFixture, createProductReadLimits, seedCatalog } from '../products/fixture';
import { createProductWorkspace, type Context } from '../products/workspace';

const shop = shops[0];
const fields = { name: 'お茶', description: '緑茶', price: '9'.repeat(30), display_order: 0, inventory_managed: true };
const create = { operation: 'createProduct', body: { ...fields, shop_id: shop.shop_id } } as const;
const now = '2026-12-16T00:00:00Z';
const seed = seedCatalog().products[0];
function authority(id: ProfileId) {
  const p = profiles.find(row => row.id === id)!;
  return { accountId: p.accountId, ownedEventIds: p.ownedEventIds, grants };
}
function harness() {
  let raw: string | null = null;
  let time = 1;
  let online = true;
  let delay = async (_ms: number) => {};
  let chain = Promise.resolve();
  let locks = 0;
  const gates = new Map<number, { promise: Promise<void>; entered: () => void; release: () => void }>();
  const context: Context = { authority: authority('owner'), shop, lifecycle: events[0].lifecycle, scenario: 'normal', locked: false };
  const runtime = {
    read: () => raw, save: (value: string) => { raw = value; },
    lock<T>(run: () => T) {
      const id = ++locks, gate = gates.get(id);
      const task = chain.then(async () => { if (gate) { gate.entered(); await gate.promise; } return run(); });
      chain = task.then(() => {}, () => {});
      return task;
    },
    changed() {}, now: () => time, online: () => online, sleep: (ms: number) => delay(ms),
  };
  const workspace = createProductWorkspace(runtime);
  return { workspace, context, source: () => context, tab: () => createProductWorkspace(runtime), db: () => JSON.parse(raw!),
    delay: (fn: typeof delay) => { delay = fn; },
    advance: (ms: number) => { time += ms; }, now: () => time, online: (v: boolean) => { online = v; },
    raw: () => raw, setRaw: (value: string) => { raw = value; },
    holdLock(id: number) {
      let markEntered!: () => void, unlock!: () => void;
      const entered = new Promise<void>(resolve => { markEntered = resolve; });
      const promise = new Promise<void>(resolve => { unlock = resolve; });
      gates.set(locks + id, { promise, entered: markEntered, release: unlock });
      return { entered, release: () => { gates.delete(locks + id); unlock(); } };
    } };
}
test('create, edit exact price and independent versions, stop releases reservations, archive cannot revive', () => {
  const data = seedCatalog();
  const id = applyCommand(data, shop, create, now);
  const p = data.products.find(p => p.product_id === id)!;
  assert.equal(p.price, fields.price); assert.equal(p.version, '1'); assert.equal(data.stocks[id].version, '1');
  const update = { operation: 'updateProduct', id: seed.product_id, body: { ...fields, status: 'STOPPED', reason: '一時停止', expected_version: seed.version } } as const;
  applyCommand(data, shop, update, now);
  assert.equal(data.products[0].version, '9007199254740994'); assert.equal(data.stocks[seed.product_id].reserved, 0);
  const sibling = data.products.find(row => row.product_id !== seed.product_id && row.shop_id === seed.shop_id && row.inventory_managed)!;
  assert.equal(data.stocks[sibling.product_id].reserved, 0);
  assert.equal(data.products.find(row => row.product_id === sibling.product_id)?.available_quantity, data.stocks[sibling.product_id].on_hand);
  assert.equal(data.stocks[sibling.product_id].version, '15');
  assert.equal(data.reservations.find(row => row.lines.some(line => line.product_id === seed.product_id))?.status, 'CANCELLED');
  assert.throws(() => applyCommand(data, shop, update, now), { code: 'VERSION_CONFLICT' });
  applyCommand(data, shop, { operation: 'archiveProduct', id, body: { expected_version: '1', reason: '販売終了' } }, now);
  assert.throws(() => applyCommand(data, shop, { ...update, id, body: { ...update.body, expected_version: '2' } }, now), { code: 'INVALID_STATE' });
});
test('stock protection, correction target, exact move quantity, version conflict and release conditions', () => {
  const data = seedCatalog();
  const id = applyCommand(data, shop, create, now);
  const move = (c: Command) => applyCommand(data, shop, c, now);
  const base = { reason: '実査', product_id: id, expected_version: '1' };
  const add = { operation: 'createInventoryMove', body: { ...base, kind: 'ADD', quantity: 12 } } as const;
  move(add); assert.throws(() => move(add), { code: 'VERSION_CONFLICT' });
  const correction = move({ operation: 'createInventoryMove', body: { ...base, kind: 'CORRECTION', target_on_hand: 3, expected_version: '2' } });
  assert.equal(data.moves[correction].quantity, 9);
  move({ operation: 'createInventoryMove', body: { ...base, kind: 'WASTE', quantity: 3, expected_version: '3' } });
  assert.equal(data.stocks[id].on_hand, 0);
  const disable = { operation: 'updateProduct', id, body: { ...fields, inventory_managed: false, status: 'ON_SALE', expected_version: '1', reason: '解除' } } as const;
  assert.throws(() => move(disable), { code: 'INVALID_STATE' });
  const unused = move(create); move({ ...disable, id: unused }); assert.equal(data.products.find(p => p.product_id === unused)?.available_quantity, null);
  const stock = data.stocks[seed.product_id];
  assert.equal(nextOnHand(stock, { kind: 'CORRECTION', target_on_hand: stock.reserved }), stock.reserved);
  assert.throws(() => nextOnHand(stock, { kind: 'WASTE', quantity: 8 }), { code: 'INSUFFICIENT_STOCK' });
  assert.throws(() => nextOnHand(stock, { kind: 'ADD', quantity: 2147483647 }), { code: 'VALIDATION_ERROR' });
});
for (const price of ['0','01','1.2','1e2','1'.repeat(31)]) test('reject invalid price ' + price, () =>
  assert.throws(() => validate({ ...create, body: { ...create.body, price } }), { code: 'VALIDATION_ERROR' }));
test('reject unknown runtime sale states and inventory move kinds', () => {
  const update: Command = { operation: 'updateProduct', id: seed.product_id,
    body: { ...fields, status: 'ON_SALE', expected_version: seed.version, reason: '確認' } };
  Object.assign(update.body, { status: 'DELETED' });
  assert.throws(() => validate(update), { code: 'VALIDATION_ERROR' });
  const move: Command = { operation: 'createInventoryMove', body: {
    product_id: seed.product_id, expected_version: '14', reason: '確認', kind: 'ADD', quantity: 1,
  } };
  Object.assign(move.body, { kind: 'RETURN_TO_STOCK' });
  assert.throws(() => validate(move), { code: 'VALIDATION_ERROR' });
  const unsafeMove: Parameters<typeof nextOnHand>[1] = { kind: 'ADD', quantity: 1 };
  Object.assign(unsafeMove, { kind: 'RETURN_TO_STOCK' });
  assert.throws(() => nextOnHand(seedCatalog().stocks[seed.product_id], unsafeMove), { code: 'VALIDATION_ERROR' });
});
test('reject missing reason, zero ADD and out-of-range correction', () => {
  const body = { expected_version: '14', reason: '理由', product_id: seed.product_id };
  for (const move of [{ kind: 'ADD', quantity: 0 }, { kind: 'WASTE', quantity: 1, reason: ' ' }, { kind: 'CORRECTION', target_on_hand: 2147483648 }] as const)
    assert.throws(() => validate({ operation: 'createInventoryMove', body: { ...body, ...move } }), { code: 'VALIDATION_ERROR' });
});
test('two tabs, one unresolved command; reload and reconnect only query; current grants required for results', async () => {
  const f = harness(), other = f.tab();
  const replies = await Promise.allSettled([f.workspace.start(f.source, create), other.start(f.source, create)]);
  assert.equal(replies.filter(r => r.status === 'fulfilled').length, 1); assert.equal(f.db().writes, 1);
  const ticket = other.ticket(f.context)!;
  assert.equal(other.confirmed(ticket), undefined);
  assert.ok(!JSON.stringify(ticket).includes(fields.name));
  f.online(false); assert.throws(() => other.inspect(f.source, ticket)); f.online(true);
  const reload = f.tab();
  assert.equal(reload.inspect(f.source, ticket).status, 'SUCCEEDED');
  f.context.authority = authority('revoked'); assert.throws(() => reload.inspect(f.source, ticket), { code: 'FORBIDDEN' });
  f.context.authority = authority('owner'); await reload.finish(f.source, ticket);
  assert.equal(f.db().writes, 1); assert.equal(reload.ticket(f.context), undefined);
});
test('202 and lost response recover the original key with one write', async () => {
  const f = harness();
  f.context.scenario = 'accepted'; assert.equal(await f.workspace.start(f.source, create), 202);
  const t = f.workspace.ticket(f.context)!;
  assert.equal(f.tab().inspect(f.source, t).status, 'PENDING');
  await assert.rejects(f.workspace.retry(f.source,t));
  f.advance(3001); assert.equal(f.tab().inspect(f.source,t).status, 'SUCCEEDED');
  await f.workspace.finish(f.source,t);
  f.context.scenario = 'lost'; await assert.rejects(f.workspace.start(f.source,create));
  assert.equal(f.tab().inspect(f.source,f.workspace.ticket(f.context)!).status,'SUCCEEDED'); assert.equal(f.db().writes,2);
});
test('late 429 preserves original digest and key across tabs; UNKNOWN alone never authorizes resend', async () => {
  const f = harness(); f.context.scenario = 'late-limit';
  await f.workspace.start(f.source, create);
  const t = f.workspace.ticket(f.context)!;
  assert.equal(f.workspace.inspect(f.source,t).status,'UNKNOWN');
  await assert.rejects(f.workspace.retry(f.source,t));
  f.advance(11000); assert.equal(f.tab().inspect(f.source,t).status,'RATE_LIMITED');
  f.advance(4999); await assert.rejects(f.workspace.retry(f.source,t));
  f.advance(1); f.context.scenario = 'normal';
  const reload = f.tab();
  await assert.rejects(reload.retry(f.source,t,{ ...create,body:{ ...create.body, price:'1' } }));
  assert.equal(f.db().writes,1);
  await reload.retry(f.source,t,structuredClone(create));
  assert.equal(reload.ticket(f.context)?.key,t.key); assert.equal(reload.ticket(f.context)?.digest,t.digest);
  assert.equal(reload.inspect(f.source,t).status,'SUCCEEDED'); assert.equal(f.db().writes,2);
});
test('current M04 lock, shop and operation grant gate sends independently of reading', async () => {
  const f = harness(); f.context.locked = true; await assert.rejects(f.workspace.start(f.source,create));
  f.context.locked = false;
  for (const id of ['cashier','stock-manager','revoked'] as const) {
    f.context.authority = authority(id); await assert.rejects(f.workspace.start(f.source,create), { code: 'FORBIDDEN' });
  }
  f.context.authority = authority('catalog-operator');
  const move = { operation: 'createInventoryMove', body: { product_id: seed.product_id, expected_version: '14', reason: '入荷', kind: 'ADD', quantity: 1 } } as const;
  await assert.rejects(f.workspace.start(f.source,move), { code: 'FORBIDDEN' });
  f.context.authority = authority('stock-manager'); await f.workspace.start(f.source,move);
  const t = f.workspace.ticket(f.context)!;
  const outcome = f.workspace.inspect(f.source,t);
  assert.equal(outcome.status,'SUCCEEDED'); assert.equal(outcome.stock?.available,8); assert.equal(outcome.product,undefined);
  f.context.shop = shops[1]; assert.throws(() => f.workspace.inspect(f.source,t), { code: 'FORBIDDEN' });
});
test('revision rejection and conflict remain queryable without writing again', async () => {
  const f = harness(); f.context.scenario = 'old-client';
  await assert.rejects(f.workspace.start(f.source, create), { code: 'CLIENT_UPDATE_REQUIRED' });
  let t = f.workspace.ticket(f.context)!; assert.equal(f.workspace.inspect(f.source,t).status,'CLIENT_UPDATE_REQUIRED');
  f.context.scenario = 'normal'; await f.workspace.retry(f.source, t);
  assert.equal(f.workspace.inspect(f.source,t).status,'SUCCEEDED');
  await f.workspace.finish(f.source,t);
  await f.workspace.start(f.source,{ operation:'archiveProduct', id: seed.product_id, body:{ expected_version:'1',reason:'競合' } });
  t = f.workspace.ticket(f.context)!; const result = f.workspace.inspect(f.source,t);
  assert.equal(result.code,'VERSION_CONFLICT'); assert.equal(result.product?.version,seed.version);
  assert.equal(f.db().writes,3);
});

test('CLIENT_UPDATE_REQUIRED is nonterminal, gates every shop, and only explicit current-policy replay reuses its key', async () => {
  const f = harness();
  f.context.scenario = 'old-client';
  await assert.rejects(f.workspace.start(f.source, create), { code: 'CLIENT_UPDATE_REQUIRED' });
  const original = f.workspace.ticket(f.context)!;
  assert.equal(f.workspace.inspect(f.source, original).status, 'CLIENT_UPDATE_REQUIRED');
  assert.equal(f.workspace.inspect(f.source, original).code, 'CLIENT_UPDATE_REQUIRED');
  assert.equal(f.workspace.requiresUpdate(f.context.authority.accountId), true);
  await assert.rejects(f.workspace.finish(f.source, original));
  assert.equal(f.db().writes, 1);
  f.context.shop = shops[1];
  await assert.rejects(f.workspace.start(f.source, { ...create, body: { ...create.body, shop_id: shops[1].shop_id, name: 'another shop action' } }));
  assert.equal(f.db().writes, 1);
  f.context.shop = shop;
  f.context.scenario = 'normal';
  await f.workspace.retry(f.source, original);
  assert.equal(f.workspace.ticket(f.context)?.key, original.key);
  assert.equal(f.workspace.ticket(f.context)?.digest, original.digest);
  assert.equal(f.workspace.inspect(f.source, original).status, 'SUCCEEDED');
});

test('a read 429 arriving while an explicit retry waits for the send lock preserves key, body and zero writes', async () => {
  const f = harness();
  f.context.scenario = '429';
  await f.workspace.start(f.source, create);
  const original = f.workspace.ticket(f.context)!;
  f.context.scenario = 'normal';
  let readWaitUntil = 0;
  f.context.readWait = () => Math.max(0, readWaitUntil - f.now());
  f.advance(5001);
  const held = f.holdLock(1), retry = f.workspace.retry(f.source, original);
  await held.entered;
  readWaitUntil = f.now() + 30000;
  held.release();
  await assert.rejects(retry, { code: 'RATE_LIMITED' });
  assert.equal(f.workspace.ticket(f.context)?.key, original.key);
  assert.equal(f.workspace.ticket(f.context)?.digest, original.digest);
  assert.equal(f.db().writes, 1);
  f.advance(30000);
  await f.workspace.retry(f.source, original);
  assert.equal(f.db().writes, 2);
  assert.equal(f.workspace.inspect(f.source, original).status, 'SUCCEEDED');
});

test('read Retry-After is shared across tabs/reloads, scopes, connection changes, and later shorter waits', async () => {
  const f = harness(), actor = f.context.authority.accountId;
  const limits = createProductReadLimits(f.now, { remaining: f.workspace.readRemaining, observe: f.workspace.observeReadWait });
  await limits.observe(actor, 30);
  f.advance(10000);
  await limits.observe(actor, 5);
  assert.equal(limits.remaining(actor), 20000);
  const afterReload = createProductReadLimits(f.now, { remaining: f.tab().readRemaining, observe: f.tab().observeReadWait });
  assert.equal(afterReload.remaining(actor), 20000);
  f.context.shop = shops[1];
  f.online(false);
  assert.equal(afterReload.remaining(actor), 20000);
  f.advance(19999);
  assert.equal(afterReload.remaining(actor), 1);
  f.online(true);
  f.advance(1);
  assert.equal(afterReload.remaining(actor), 0);
});

test('malformed tickets, mismatched receipt digests and stale keys fail closed without deleting recovery state', async () => {
  const f = harness();
  await f.workspace.start(f.source, create);
  const ticket = f.workspace.ticket(f.context)!;
  const value = f.db();
  const receiptKey = JSON.stringify([ticket.actor, ticket.event, ticket.operation, ticket.key]);
  value.receipts[receiptKey].digest = '0'.repeat(64);
  f.setRaw(JSON.stringify(value));
  assert.throws(() => f.workspace.inspect(f.source, ticket), /一致しません/);
  await assert.rejects(f.workspace.finish(f.source, ticket), /一致しません/);
  assert.ok(f.db().tickets[JSON.stringify([ticket.actor, ticket.event, ticket.shop])]);
  assert.equal(f.db().writes, 1);
  f.setRaw('{"tickets":{"broken":{"sent":true}}}');
  assert.throws(() => f.workspace.ticket(f.context), /保存済みの操作記録/);
  await assert.rejects(f.workspace.start(f.source, create), /保存済みの操作記録/);
});

test('current authority is checked again after lock wait; stale finish cannot remove a newer request', async () => {
  const f = harness(), held = f.holdLock(1), pending = f.workspace.start(f.source, create);
  await held.entered;
  f.context.authority = authority('revoked');
  held.release();
  await assert.rejects(pending, { code: 'FORBIDDEN' });
  assert.equal(f.raw(), null);
  f.context.authority = authority('owner');
  assert.equal(f.workspace.ticket(f.context), undefined);
  await f.workspace.start(f.source, create);
  const first = f.workspace.ticket(f.context)!;
  await f.workspace.finish(f.source, first);
  await f.workspace.start(f.source, create);
  const second = f.workspace.ticket(f.context)!;
  await assert.rejects(f.workspace.finish(f.source, first));
  assert.equal(f.workspace.ticket(f.context)?.key, second.key);
  assert.equal(f.db().writes, 2);
});

test('a read 429 is durably applied to other fixture instances and recovered only after its full wait', async () => {
  const f = harness(), actor = f.context.authority.accountId;
  const limits = createProductReadLimits(f.now, { remaining: f.workspace.readRemaining, observe: f.workspace.observeReadWait });
  const reader = (scenario: '429' | 'normal', workspace = f.workspace) => createProductFixture(
    () => f.context.authority, shops, scenario,
    createProductReadLimits(f.now, { remaining: workspace.readRemaining, observe: workspace.observeReadWait }),
    workspace.catalog, workspace.remaining,
  );
  const limitedReader = reader('429');
  await assert.rejects(limitedReader.listProducts(shop.event_id, { shop_id: shop.shop_id, view: 'BUSINESS' }, new AbortController().signal));
  assert.equal(limits.remaining(actor), 5000);
  const otherTab = f.tab(), resumed = reader('normal', otherTab);
  await assert.rejects(resumed.listProducts(shop.event_id, { shop_id: shop.shop_id, view: 'BUSINESS' }, new AbortController().signal));
  f.advance(5000);
  assert.equal((await resumed.listProducts(shop.event_id, { shop_id: shop.shop_id, view: 'BUSINESS' }, new AbortController().signal)).items.length, 6);
});

for (const operation of ['create', 'edit', 'archive', 'inventory'] as const) test(`${operation} rechecks a new read-side 429 inside the final send lock`, async () => {
  const f = harness(), held = f.holdLock(2);
  let readWaitUntil = 0;
  f.context.readWait = () => Math.max(0, readWaitUntil - f.now());
  const command: Command = operation === 'create' ? create
    : operation === 'edit' ? { operation: 'updateProduct', id: seed.product_id, body: {
      ...fields, expected_version: seed.version, reason: '価格変更', status: 'STOPPED',
    } }
    : operation === 'archive' ? { operation: 'archiveProduct', id: seed.product_id, body: {
      expected_version: seed.version, reason: '販売終了',
    } }
    : { operation: 'createInventoryMove', body: {
      product_id: seed.product_id, expected_version: '14', reason: '入荷', kind: 'ADD', quantity: 1,
    } };
  const pending = f.workspace.start(f.source, command);
  await held.entered;
  const ticket = f.workspace.ticket(f.context)!;
  readWaitUntil = f.now() + 30000;
  held.release();
  await assert.rejects(pending);
  assert.equal(f.workspace.inspect(f.source, ticket).status, 'UNSENT');
  assert.equal(f.db().writes, 0);
});

test('late reply cannot replace another resolved action; captured inputs survive subsequent edits', async () => {
  const f = harness();
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.delay(() => new Promise<void>(resolve => { release = resolve; entered(); }));
  f.context.scenario = 'late';
  type Create = Extract<Command, { operation: 'createProduct' }>;
  let input: Create = { operation: 'createProduct', body: { ...fields, shop_id: shop.shop_id } };
  const old = f.workspace.start(f.source, input);
  input = { ...input, body: { ...input.body, name: '編集後' } };
  await waiting;
  const original = f.workspace.ticket(f.context)!;
  assert.equal(f.workspace.inspect(f.source, original).product?.name, fields.name);
  await f.workspace.finish(f.source, original);
  f.context.scenario = 'normal';
  await f.workspace.start(f.source, create);
  const next = f.workspace.ticket(f.context)!;
  release(); await old;
  assert.notEqual(next.key, original.key);
  assert.equal(f.workspace.ticket(f.context)?.key, next.key);
  assert.equal(f.db().writes, 2);
});
test('two manual retries claim a single dispatch; revocation and offline leave the original refusal intact', async () => {
  const f = harness();
  f.context.scenario = '429';
  await f.workspace.start(f.source, create);
  const t = f.workspace.ticket(f.context)!;
  f.advance(5001);
  f.context.scenario = '403';
  await assert.rejects(f.workspace.retry(f.source,t), { code: 'FORBIDDEN' });
  f.context.scenario = 'normal';
  f.online(false); await assert.rejects(f.workspace.retry(f.source,t)); f.online(true);
  const other = f.tab();
  const retries = await Promise.allSettled([f.workspace.retry(f.source,t), other.retry(f.source,t,create)]);
  assert.equal(retries.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.db().writes, 2);
  assert.equal(f.workspace.inspect(f.source,t).status, 'SUCCEEDED');
});
test('stock boundaries include maximum and reservation floor; product and inventory versions are independent', () => {
  const data = seedCatalog(), stock = data.stocks[seed.product_id];
  const body = { expected_version: stock.version, reason: '棚卸', product_id: seed.product_id };
  applyCommand(data, shop, { operation: 'createInventoryMove', body: { ...body, kind: 'CORRECTION', target_on_hand: 2147483647 } }, now);
  assert.equal(data.products[0].version, seed.version);
  assert.throws(() => applyCommand(data, shop, { operation: 'createInventoryMove', body: {
    ...body, kind: 'ADD', quantity: 1, expected_version: stock.version } }, now), { code: 'VALIDATION_ERROR' });
  applyCommand(data, shop, { operation: 'createInventoryMove', body: {
    ...body, kind: 'CORRECTION', target_on_hand: stock.reserved, expected_version: stock.version } }, now);
  assert.equal(stock.available, 0);
  assert.equal(data.products[0].status, 'ON_SALE');
});


for (const operation of ['updateProduct', 'archiveProduct'] as const) {
  for (const corruption of ['missing', 'different'] as const) {
    test(`receipt-target-integrity: ${operation} rejects ${corruption} resource`, async () => {
      const f = harness();
      const command: Command = operation === 'updateProduct'
        ? {
            operation,
            id: seed.product_id,
            body: {
              ...fields,
              status: 'ON_SALE',
              reason: 'receipt verification',
              expected_version: seed.version,
            },
          }
        : {
            operation,
            id: seed.product_id,
            body: {
              reason: 'receipt verification',
              expected_version: seed.version,
            },
          };

      await f.workspace.start(f.source, command);
      const ticket = f.workspace.ticket(f.context)!;
      assert.equal(f.workspace.inspect(f.source, ticket).status, 'SUCCEEDED');

      const original = f.raw()!;
      const data = f.db();
      const receiptKey = JSON.stringify([
        ticket.actor, ticket.event, ticket.operation, ticket.key,
      ]);

      if (corruption === 'missing') {
        delete data.receipts[receiptKey].resource;
      } else {
        const other = seedCatalog().products.find(p =>
          p.shop_id === seed.shop_id &&
          p.event_id === seed.event_id &&
          p.product_id !== seed.product_id
        )!;
        data.receipts[receiptKey].resource = other.product_id;
      }

      f.setRaw(JSON.stringify(data));

      assert.throws(() => f.workspace.inspect(f.source, ticket));
      await assert.rejects(f.workspace.finish(f.source, ticket));
      assert.equal(f.workspace.ticket(f.context)?.key, ticket.key);
      assert.equal(f.workspace.ticket(f.context)?.digest, ticket.digest);
      assert.equal(f.db().writes, 1);

      f.setRaw(original);
      assert.equal(f.workspace.inspect(f.source, ticket).status, 'SUCCEEDED');
      await f.workspace.finish(f.source, ticket);
      assert.equal(f.workspace.ticket(f.context), undefined);
      assert.equal(f.db().writes, 1);
    });
  }
}


for (const operation of ['updateProduct', 'archiveProduct'] as const) {
  for (const corruption of ['aggregate', 'missing', 'partial'] as const) {
    test(`reservation-release-integrity: ${operation} rejects ${corruption}`, async () => {
      const f = harness();
      const data = seedCatalog();

      const reservation = data.reservations.find(row =>
        row.status === 'ACTIVE' &&
        row.lines.some(line => line.product_id === seed.product_id)
      )!;

      const targetLine = reservation.lines.find(line =>
        line.product_id === seed.product_id
      )!;

      const siblingLine = reservation.lines.find(line =>
        line.product_id !== seed.product_id
      )!;

      if (corruption === 'aggregate') {
        targetLine.quantity = 2;

        data.reservations.push({
          ...reservation,
          payment_request_id: 'qa-extra-reservation',
          lines: [
            { product_id: seed.product_id, quantity: 1 },
            { product_id: siblingLine.product_id, quantity: 1 },
          ],
        });
      } else if (corruption === 'missing') {
        data.reservations = data.reservations.filter(row =>
          row.payment_request_id !== reservation.payment_request_id
        );
      } else {
        targetLine.quantity = 1;
      }

      f.setRaw(JSON.stringify({
        catalog: data,
        tickets: {},
        receipts: {},
        writes: 0,
        waits: {},
        readWaits: {},
        clientUpdateRequired: {},
      }));

      const before = structuredClone(f.db().catalog);

      const command: Command = operation === 'updateProduct'
        ? {
            operation,
            id: seed.product_id,
            body: {
              ...fields,
              status: 'STOPPED',
              reason: 'reservation integrity',
              expected_version: seed.version,
            },
          }
        : {
            operation,
            id: seed.product_id,
            body: {
              reason: 'reservation integrity',
              expected_version: seed.version,
            },
          };

      await f.workspace.start(f.source, command);

      const ticket = f.workspace.ticket(f.context)!;
      const result = f.workspace.inspect(f.source, ticket);

      assert.equal(result.status, 'REJECTED');
      assert.equal(result.code, 'INVALID_STATE');
      assert.deepEqual(f.db().catalog, before);
      assert.equal(f.db().writes, 1);

      await f.workspace.finish(f.source, ticket);
      assert.deepEqual(f.db().catalog, before);
      assert.equal(f.db().writes, 1);
    });
  }
}

test('reservation-release-integrity: valid totals preserve unrelated reservations', async () => {
  const f = harness();
  const data = seedCatalog();

  const reservation = data.reservations.find(row =>
    row.lines.some(line => line.product_id === seed.product_id)
  )!;

  const sibling = reservation.lines.find(line =>
    line.product_id !== seed.product_id
  )!.product_id;

  reservation.lines = [
    { product_id: seed.product_id, quantity: 1 },
    { product_id: sibling, quantity: 1 },
  ];

  data.reservations.push({
    ...reservation,
    payment_request_id: 'qa-second-reservation',
    lines: [
      { product_id: seed.product_id, quantity: 2 },
      { product_id: sibling, quantity: 1 },
    ],
  }, {
    ...reservation,
    payment_request_id: 'qa-unrelated-reservation',
    lines: [{ product_id: sibling, quantity: 1 }],
  });

  f.setRaw(JSON.stringify({
    catalog: data,
    tickets: {},
    receipts: {},
    writes: 0,
    waits: {},
    readWaits: {},
    clientUpdateRequired: {},
  }));

  await f.workspace.start(f.source, {
    operation: 'archiveProduct',
    id: seed.product_id,
    body: {
      reason: 'valid reservation totals',
      expected_version: seed.version,
    },
  });

  const ticket = f.workspace.ticket(f.context)!;
  assert.equal(f.workspace.inspect(f.source, ticket).status, 'SUCCEEDED');

  const after = f.db().catalog;

  assert.equal(after.stocks[seed.product_id].reserved, 0);
  assert.equal(after.stocks[sibling].reserved, 1);
  assert.equal(after.stocks[sibling].version, '15');
  assert.equal(after.stocks[sibling].available, after.stocks[sibling].on_hand - 1);

  assert.equal(after.reservations.find(
    (row: { payment_request_id: string }) =>
      row.payment_request_id === 'qa-second-reservation'
  ).status, 'CANCELLED');

  assert.equal(after.reservations.find(
    (row: { payment_request_id: string }) =>
      row.payment_request_id === 'qa-unrelated-reservation'
  ).status, 'ACTIVE');

  assert.equal(f.db().writes, 1);
});
