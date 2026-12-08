import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { createAuth } from '../src/auth.js';
import { SESSION_COOKIE } from '../src/auth-tokens.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { createSessionApi } from '../src/session-api.js';
import { observeAuthContract } from './auth-contract.js';
import { financialSettings, insertFinancialPolicy } from './financial-policy-fixture.js';
import { startDatabase } from './database.js';

test('catalog and inventory use active sessions, scoped grants and atomic updates', { timeout: 120000 }, async t => {
  const database = await startDatabase();
  const owner = new Pool({ connectionString: database.adminUrl });
  const pool = new Pool({ connectionString: database.appUrl });
  try {
    await applyDevelopmentMigrations(database.adminUrl, database.appPassword, true);
    const config = readConfig({
      DATABASE_URL: database.appUrl,
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      APP_ORIGIN: 'https://fespay.test',
    });
    const delivered = new Map<string, string>();
    const auth = createAuth(config, pool, async mail => { delivered.set(mail.email, mail.url); });
    const app = createApp(async () => {}, createSessionApi(config, auth, pool));
    const observed = observeAuthContract(app, path => path
      .replace(/(\/events\/)[^/]+/, '$1{event_id}')
      .replace(/(\/products\/)[^/]+/, '$1{product_id}')
      .replace(/(\/inventory-moves\/)[^/]+/, '$1{inventory_move_id}'));

    async function login(name: string) {
      const email = `${name}@example.test`;
      const password = randomBytes(24).toString('hex');
      const internal = (path: string, body: object) => auth.handler(new Request(config.origin + '/api/auth/' + path, {
        method: 'POST',
        headers: { origin: config.origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }));
      assert.equal((await internal('sign-up/email', { name, email, password })).status, 200);
      assert.ok((await auth.handler(new Request(delivered.get(email)!))).status < 400);
      const signedIn = await internal('sign-in/email', { email, password });
      assert.equal(signedIn.status, 200);
      const cookie = signedIn.headers.getSetCookie().find(value => value.startsWith(SESSION_COOKIE + '='))!.split(';')[0];
      const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
      assert.ok(session);
      const id = randomUUID();
      await owner.query('INSERT INTO public.accounts(id,auth_user_ref) VALUES($1,$2)', [id, session.user.id]);
      await owner.query(
        'INSERT INTO public.account_profiles(id,account_id,email,display_name,email_verified_at) VALUES(gen_random_uuid(),$1,$2,$3,now())',
        [id, email, name],
      );
      const response = await app.request('/v1/auth/context', { headers: { cookie } });
      assert.equal(response.status, 200);
      return { id, cookie, csrf: String((await response.json()).csrf_token) };
    }
    const [organizer, attendee, cashier, productManager, stockManager] = await Promise.all(
      ['organizer', 'attendee', 'cashier', 'products', 'stock'].map(login),
    );
    type Actor = typeof organizer;
    const event = randomUUID();
    const otherEvent = randomUUID();
    const shop = randomUUID();
    const otherShop = randomUUID();
    const hiddenShop = randomUUID();
    const eventPath = `/v1/events/${event}`;
    const productList = eventPath + '/products';
    const moves = eventPath + '/inventory-moves';
    const listAt = (shopId: string) => productList + '?shop_id=' + shopId;
    const resultAt = (operation: string) => eventPath + '/transaction-results?operation=' + operation;
    await owner.query(
      `INSERT INTO public.events(id,owner_account_id,name,lifecycle,starts_at,ends_at)
       SELECT id,$3,'学園祭','PUBLISHED',now(),now()+interval '1 day' FROM unnest(ARRAY[$1,$2]::uuid[]) AS ids(id)`,
      [event, otherEvent, organizer.id],
    );
    await owner.query(
      `INSERT INTO public.shops(id,event_id,name,status,visible,features) VALUES
       ($1,$4,'屋台','OPEN',true,'{"products":true,"inventory":true}'),
       ($2,$4,'準備中','CLOSED',false,'{"products":true,"inventory":false}'),
       ($3,$5,'他イベント','OPEN',true,'{"products":true,"inventory":true}')`,
      [shop, hiddenShop, otherShop, event, otherEvent],
    );
    await owner.query(
      `INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by)
       VALUES(gen_random_uuid(),$1,1,'{}',now(),$2)`,
      [event, organizer.id],
    );
    await owner.query(
      `INSERT INTO public.memberships(id,event_id,account_id,accepted_policy_version,joined_at)
       VALUES(gen_random_uuid(),$1,$2,1,now()),(gen_random_uuid(),$1,$3,1,now())`,
      [event, attendee.id, organizer.id],
    );
    const giveGrant = async (actor: Actor, permission: string) => {
      const id = randomUUID();
      await owner.query(
        `INSERT INTO public.grants(id,event_id,account_id,shop_id,role,granted_by)
         VALUES($1,$2,$3,$4,'CASHIER',$5)`, [id, event, actor.id, shop, organizer.id]);
      await owner.query(
        `INSERT INTO public.grant_permissions(id,event_id,account_id,grant_id,shop_id,permission)
         VALUES(gen_random_uuid(),$1,$2,$3,$4,$5)`, [event, actor.id, id, shop, permission]);
      return id;
    };
    await giveGrant(cashier, 'CREATE_PAYMENT_REQUEST');
    const productGrant = await giveGrant(productManager, 'MANAGE_PRODUCTS');
    const stockGrant = await giveGrant(stockManager, 'MANAGE_INVENTORY');

    async function inventoryVersions(productId: string): Promise<string[]> {
      const { rows } = await owner.query(
        `SELECT aggregate_version::text AS version, payload FROM public.outbox
          WHERE event_id=$1 AND aggregate_type='INVENTORY' AND aggregate_id=$2 AND event_type='resource.changed'
          ORDER BY aggregate_version`, [event, productId],
      );
      for (const row of rows) {
        assert.deepEqual(row.payload, { resource_type: 'inventory', resource_id: productId, version: row.version });
      }
      return rows.map(row => row.version);
    }

    async function call(path: string, actor: Actor | null, status: number, options: {
      method?: 'POST' | 'PATCH' | 'DELETE'; body?: object; key?: string; revision?: string; csrf?: string;
    } = {}) {
      const headers = new Headers();
      if (actor) headers.set('cookie', actor.cookie);
      if (options.key) headers.set('Idempotency-Key', options.key);
      if (options.method) {
        headers.set('content-type', 'application/json');
        headers.set('origin', config.origin);
        if (actor) headers.set('X-CSRF-Token', options.csrf ?? actor.csrf);
        headers.set('X-FesPay-Client-Revision', options.revision ?? '1');
      }
      const res = await observed.api.request(path, { method: options.method, headers,
        body: options.body && JSON.stringify(options.body) });
      const body = await res.json();
      assert.equal(res.status, status, `${options.method ?? 'GET'} ${path} ${JSON.stringify(body)}`);
      return body;
    }

    const fields = { name: 'たこ焼き 100%', description: '税込', price: '9007199254740993',
      display_order: 3, inventory_managed: true };
    const create = { method: 'POST', body: { ...fields, shop_id: shop }, key: 'create-a' } as const;
    let item: string, product: string, otherProduct: string, unmanagedProduct: string;
    let moveId: string;

    await t.test('creation, participant and business views, literal search, and scoped cursor', async () => {
      assert.equal((await call(productList, cashier, 404, create)).code, 'RESOURCE_NOT_FOUND');
      assert.equal((await call(productList, productManager, 403, { ...create, csrf: 'invalid' })).code, 'CSRF_INVALID');
      assert.equal((await call(productList, productManager, 409, { ...create, revision: '0' })).code, 'CLIENT_UPDATE_REQUIRED');
      await call(productList, productManager, 422, { ...create, body: { ...create.body, unknown: true } });
      await call(productList, organizer, 422, { ...create, body: { ...create.body, shop_id: hiddenShop } });
      await call(productList, organizer, 404, { ...create, body: { ...create.body, shop_id: otherShop } });
      const [created, repeated] = await Promise.all([call(productList, productManager, 201, create), call(productList, productManager, 201, create)]);
      product = created.product_id;
      assert.equal(repeated.product_id, product);
      assert.equal(created.price, fields.price);
      assert.equal(created.available_quantity, 0);
      assert.equal(created.version, '1');
      item = productList + '/' + product;
      const other = await call(productList, organizer, 201, {
        ...create, key: 'create-b', body: { ...create.body, name: '飲み物', display_order: 2 },
      });
      otherProduct = other.product_id;
      unmanagedProduct = (await call(productList, organizer, 201, {
        ...create, key: 'create-c', body: { ...create.body, name: 'かき氷', inventory_managed: false },
      })).product_id;

      await call(listAt(shop), null, 401);
      await call(listAt(hiddenShop), attendee, 404);
      await call(listAt(shop) + '&view=BUSINESS', attendee, 404);
      await call(listAt(hiddenShop) + '&view=BUSINESS', cashier, 404);
      await call(listAt(shop) + '&view=BUSINESS', cashier, 200);
      await call(`/v1/events/${otherEvent}/products/${product}`, productManager, 404);
      const first = await call(listAt(shop) + '&limit=1', attendee, 200);
      assert.equal(first.items[0].product_id, otherProduct);
      const next = '&cursor=' + first.next_cursor;
      const second = await call(listAt(shop) + '&limit=1' + next, attendee, 200);
      assert.equal(second.items.length, 1);
      assert.notEqual(second.items[0].product_id, otherProduct);
      const third = await call(listAt(shop) + '&limit=1&cursor=' + second.next_cursor, attendee, 200);
      assert.deepEqual([second.items[0].product_id, third.items[0].product_id].sort(), [product, unmanagedProduct].sort());
      assert.equal(third.next_cursor, null);
      await call(listAt(shop) + next, organizer, 422);
      await call(listAt(shop) + next + '&name=x', attendee, 422);
      await call(listAt(shop) + next + 'bad', attendee, 422);
      assert.equal((await call(listAt(shop) + '&name=%25', attendee, 200)).items[0].product_id, product);
      assert.equal((await call(item, attendee, 200)).available_quantity, 0);
      await call(item + '/inventory', attendee, 404);
      await call(item + '/inventory', cashier, 404);
      assert.equal((await call(item + '/inventory', productManager, 200)).version, '1');
    });

    await t.test('stock guards, same-key recovery, and current permissions', async () => {
      const add = { method: 'POST', key: 'add-1', body: {
        product_id: product, kind: 'ADD', quantity: 10, expected_version: '1', reason: '入荷',
      } } as const;
      await call(moves, productManager, 404, add);
      const [one, two] = await Promise.all([call(moves, stockManager, 201, add), call(moves, stockManager, 201, add)]);
      moveId = one.inventory_move_id;
      assert.equal(two.inventory_move_id, moveId);
      assert.deepEqual([one.stock.on_hand, one.stock.reserved, one.stock.available, one.stock.version], [10, 0, 10, '2']);
      await call(moves, stockManager, 409, { ...add, body: { ...add.body, quantity: 11 } });
      await call(moves, stockManager, 409, { ...add, key: 'stale' });
      const rejected = await call(resultAt('createInventoryMove'), stockManager, 200, { key: 'stale' });
      assert.equal(rejected.status, 'REJECTED');
      assert.equal(rejected.rejection.code, 'VERSION_CONFLICT');
      assert.deepEqual(await inventoryVersions(product), ['1', '2']);
      assert.equal((await call(moves, stockManager, 422, { ...add, key: 'overflow',
        body: { ...add.body, expected_version: '2', quantity: 2147483647 } })).code, 'VALIDATION_ERROR');
      const zero = await call(moves, stockManager, 201, { ...add, key: 'correction', body: {
        product_id: product, kind: 'CORRECTION', target_on_hand: 10, expected_version: '2', reason: '実査',
      } });
      assert.equal(zero.quantity, 0);
      assert.equal(zero.stock.version, '3');
      assert.equal((await call(moves, stockManager, 201, { ...add, revision: '0' })).stock.version, '3');
      const resultKey = { key: add.key };
      await call(resultAt('bogusOperation'), stockManager, 422, resultKey);
      assert.equal((await call(resultAt('createInventoryMove'), stockManager, 200, resultKey)).resource.resource_id, moveId);
      assert.equal((await call(resultAt('createInventoryMove'), organizer, 200, resultKey)).status, 'UNKNOWN');

      const racing = { ...add, body: { ...add.body, quantity: 1, expected_version: '3' } };
      const concurrent = await Promise.all([stockManager, organizer].map(async actor => {
        const response = await observed.api.request(moves, { method: 'POST', headers: {
          cookie: actor.cookie, origin: config.origin, 'content-type': 'application/json',
          'x-csrf-token': actor.csrf, 'x-fespay-client-revision': '1', 'idempotency-key': 'race',
        }, body: JSON.stringify(racing.body) });
        return response.status;
      }));
      assert.deepEqual(concurrent.sort(), [201, 409]);
      assert.equal((await call(item + '/inventory', organizer, 200)).on_hand, 11);
      assert.equal((await call(moves + '/' + moveId, stockManager, 200)).quantity, 10);

      await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [stockGrant]);
      await call(moves, stockManager, 404, add);
      await call(moves + '/' + moveId, stockManager, 404);
      await call(resultAt('createInventoryMove'), stockManager, 404, resultKey);
      await call(resultAt('createInventoryMove'), stockManager, 404, { key: 'stale' });
      assert.equal((await owner.query(
        "SELECT count(*)::int AS n FROM public.audit WHERE target_id=$1 AND action='createInventoryMove'", [moveId])).rows[0].n, 1);
    });

    async function seedRequest(productIds: string[], expired: boolean, reserve: boolean) {
      const requestId = randomUUID();
      const cartId = randomUUID();
      const expires = expired ? '2000-01-01T00:00:00Z' : '2099-01-01T00:00:00Z';
      await owner.query(
        `INSERT INTO public.payment_requests(id,event_id,shop_id,payer_account_id,mode,basis,status,amount,
            content_snapshot,content_hash,approval_expires_at,reservation_expires_at)
         VALUES($1,$2,$3,$4,'MOBILE','ITEMS','AWAITING_APPROVAL',100,$5,$6,$7,$7)`,
        [requestId, event, shop, attendee.id,
          JSON.stringify({ lines: productIds.map(product_id => ({ product_id, unit_price: fields.price, product_version: '1' })) }),
          randomBytes(32), expires],
      );
      await owner.query(
        `INSERT INTO public.carts(id,event_id,shop_id,account_id,route,status,payment_request_id)
         VALUES($1,$2,$3,$4,'MOBILE','CHECKOUT_PENDING',$5)`, [cartId, event, shop, attendee.id, requestId],
      );
      if (reserve) {
        await owner.query(
          `UPDATE public.inventory SET on_hand=greatest(on_hand,5),reserved=reserved+2
            WHERE product_id=ANY($1::uuid[])`, [productIds],
        );
        await owner.query(
          `INSERT INTO public.stock_reservations(id,event_id,shop_id,product_id,payment_request_id,quantity,status,expires_at)
           SELECT gen_random_uuid(),$1,$2,product_id,$3,2,'RESERVED',$4 FROM unnest($5::uuid[]) AS ids(product_id)`,
          [event, shop, requestId, expires, productIds],
        );
      }
      return { requestId, cartId };
    }

    await t.test('price edits preserve pending quotes; stop and expiry release every line', async () => {
      const active = await seedRequest([product, otherProduct], false, true);
      const stock = await call(item + '/inventory', organizer, 200);
      assert.equal(stock.reserved, 2);
      const waste = { method: 'POST', key: 'unsafe-waste', body: {
        product_id: product, kind: 'WASTE', quantity: 10, expected_version: stock.version, reason: '廃棄',
      } } as const;
      const rejection = await call(moves, organizer, 409, waste);
      assert.equal(rejection.code, 'INSUFFICIENT_STOCK');
      assert.equal(rejection.current_state_or_query.query_path, item + '/inventory');
      assert.equal((await call(resultAt('createInventoryMove'), organizer, 200, { key: waste.key })).rejection.code,
        'INSUFFICIENT_STOCK');
      const update = { method: 'PATCH', key: 'price-1', body: {
        ...fields, price: '1200', reason: '価格改定', status: 'ON_SALE', expected_version: '1',
      } } as const;
      const changed = await call(item, productManager, 200, update);
      assert.equal(changed.version, '2');
      assert.equal(changed.price, '1200');
      const quote = async () => (await owner.query(
        'SELECT status, content_snapshot FROM public.payment_requests WHERE id=$1', [active.requestId])).rows[0];
      const before = await quote();
      assert.equal(before.status, 'AWAITING_APPROVAL');
      assert.equal(before.content_snapshot.lines[0].unit_price, fields.price);
      await call(item, organizer, 409, { ...update, key: 'stale-product-version' });
      await call(item, organizer, 409, { ...update, key: 'disable-used-stock',
        body: { ...update.body, expected_version: '2', inventory_managed: false } });
      const stopped = await call(item, productManager, 200, { ...update, key: 'stop', body: {
        ...update.body, expected_version: '2', status: 'STOPPED', reason: '販売停止',
      } });
      assert.equal(stopped.version, '3');
      assert.equal((await quote()).status, 'CANCELLED');
      assert.deepEqual((await quote()).content_snapshot, before.content_snapshot);
      assert.equal((await owner.query('SELECT status FROM public.carts WHERE id=$1', [active.cartId])).rows[0].status, 'OPEN');
      assert.equal((await call(productList + '/' + otherProduct + '/inventory', organizer, 200)).reserved, 0);
      await call(item, attendee, 404);
      assert.equal((await call(item, cashier, 200)).status, 'STOPPED');
      assert.equal((await call(item, productManager, 200, { ...update, revision: '0' })).status, 'STOPPED');
      assert.equal((await call(resultAt('updateProduct'), productManager, 200, { key: update.key })).resource.version, '3');

      assert.deepEqual(await inventoryVersions(product), ['1', '2', '3', '4', '5']);
      assert.deepEqual(await inventoryVersions(otherProduct), ['1', '2']);
      // Releasing the reservation does not change the saved reason to a version conflict.
      assert.equal((await call(moves, organizer, 409, waste)).code, 'INSUFFICIENT_STOCK');
      const expired = await seedRequest([otherProduct], true, true);
      const staleMove = { ...waste, key: 'expiry-conflict', body: { ...waste.body, product_id: otherProduct,
        expected_version: '2', quantity: 1 } };
      assert.equal((await call(moves, organizer, 409, staleMove)).code, 'VERSION_CONFLICT');
      assert.equal((await owner.query('SELECT status FROM public.payment_requests WHERE id=$1', [expired.requestId]))
        .rows[0].status, 'AWAITING_APPROVAL');
      assert.deepEqual(await inventoryVersions(otherProduct), ['1', '2']);
      assert.equal((await call(productList + '/' + otherProduct + '/inventory', organizer, 200)).reserved, 0);
      assert.equal((await owner.query('SELECT status FROM public.payment_requests WHERE id=$1', [expired.requestId])).rows[0].status, 'EXPIRED');
      assert.deepEqual(await inventoryVersions(otherProduct), ['1', '2', '3']);
      const snapshotOnly = await seedRequest([unmanagedProduct], false, false);
      await call(productList + '/' + unmanagedProduct, organizer, 200, { method: 'DELETE', key: 'archive', body: {
        expected_version: '1', reason: '取り扱い終了',
      } });
      assert.equal((await owner.query('SELECT status FROM public.payment_requests WHERE id=$1', [snapshotOnly.requestId])).rows[0].status, 'CANCELLED');
      assert.equal((await call(productList + '/' + unmanagedProduct, cashier, 200)).status, 'ARCHIVED');
      assert.ok((await owner.query('SELECT count(*)::int AS n FROM public.stock_moves WHERE product_id=$1', [product])).rows[0].n >= 3);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM public.transactions')).rows[0].n, 0);
    });

    await t.test('original product commands remain readable with a current cashier grant', async () => {
      const stale = { method: 'PATCH', key: 'manager-stale', body: {
        ...fields, status: 'ON_SALE', reason: '価格改定', expected_version: '1',
      } } as const;
      assert.equal((await call(item, productManager, 409, stale)).code, 'VERSION_CONFLICT');
      const cashierGrant = await giveGrant(productManager, 'CREATE_PAYMENT_REQUEST');
      await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [productGrant]);
      assert.equal((await call(resultAt('createProduct'), productManager, 200, { key: create.key })).resource.resource_id, product);
      assert.equal((await call(productList, productManager, 201, { ...create, revision: '0' })).product_id, product);
      const rejected = await call(resultAt('updateProduct'), productManager, 200, { key: stale.key });
      assert.equal(rejected.rejection.code, 'VERSION_CONFLICT');
      assert.equal((await call(item, productManager, 409, stale)).current_state_or_query.query_path, item);
      assert.equal((await call(item, productManager, 409, { ...stale, body: { ...stale.body, expected_version: '3' } }))
        .code, 'IDEMPOTENCY_CONFLICT');
      await call(productList, productManager, 404, { ...create, key: 'cashier-new' });
      await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [cashierGrant]);
      await call(resultAt('createProduct'), productManager, 404, { key: create.key });
      await call(resultAt('updateProduct'), productManager, 404, { key: stale.key });
      await call(productList, productManager, 404, create);
    });

    await t.test('event policy takes precedence and manual waste accepts the 32-bit boundary', async () => {
      const window = { starts_at: '2026-12-08T00:00:00Z', ends_at: '2026-12-09T00:00:00Z' };
      const settings = { ...financialSettings(window), features: { products: 'REQUIRED', inventory: 'REQUIRED' } };
      await insertFinancialPolicy(owner, event, organizer.id, 1, settings);
      await owner.query(
        `INSERT INTO public.event_settings(id,event_id,policy_version,settings,financial_policy_version)
         VALUES(gen_random_uuid(),$1,1,$2,1)`, [event, settings]);
      const managed = await call(productList, organizer, 201, { ...create, key: 'required',
        body: { ...create.body, shop_id: hiddenShop } });
      const add = { method: 'POST', key: 'maximum', body: {
        product_id: managed.product_id, kind: 'ADD', quantity: 2147483647, expected_version: '1', reason: '上限確認',
      } } as const;
      assert.equal((await call(moves, organizer, 201, add)).stock.on_hand, 2147483647);
      const removed = await call(moves, organizer, 201, { ...add, key: 'negative-delta',
        body: { ...add.body, kind: 'WASTE', expected_version: '2', reason: '廃棄' } });
      assert.equal(removed.quantity, 2147483647);
      assert.equal(removed.stock.on_hand, 0);

      await owner.query(
        `UPDATE public.event_settings SET settings=jsonb_set(settings,'{features,products}','"PROHIBITED"')
          WHERE event_id=$1`, [event]);
      await call(productList, organizer, 422, { ...create, key: 'prohibited' });
      await call(listAt(shop), attendee, 404);
      assert.equal((await call(moves, organizer, 201, add)).inventory_move_id,
        (await call(resultAt('createInventoryMove'), organizer, 200, { key: add.key })).resource.resource_id);
    });

    await t.test('event completion blocks new catalog and stock effects and preserves saved results', async () => {
      await owner.query(
        `UPDATE public.event_settings SET settings=jsonb_set(settings,'{features,products}','"REQUIRED"')
          WHERE event_id=$1`, [event]);
      await owner.query("UPDATE public.events SET lifecycle='COMPLETED' WHERE id=$1", [event]);
      const productAt = productList + '/' + otherProduct;
      const before = await call(productAt, organizer, 200);
      const stock = await call(productAt + '/inventory', organizer, 200);
      const reason = { expected_version: before.version, reason: '棚卸し' };
      const versions = await inventoryVersions(otherProduct);
      const createAfterClose = { ...create, key: 'completed-create' };
      assert.equal((await call(productList, organizer, 409, createAfterClose)).code, 'INVALID_STATE');
      assert.equal((await call(resultAt('createProduct'), organizer, 200, { key: createAfterClose.key })).rejection.code,
        'INVALID_STATE');
      assert.equal((await call(productAt, organizer, 409, { method: 'PATCH', key: 'completed-update',
        body: { ...fields, ...reason, status: 'STOPPED' } })).code, 'INVALID_STATE');
      assert.equal((await call(productAt, organizer, 409, { method: 'DELETE', key: 'completed-archive',
        body: reason })).code, 'INVALID_STATE');
      assert.equal((await call(moves, organizer, 409, { method: 'POST', key: 'completed-add', body: {
        product_id: otherProduct, expected_version: stock.version, kind: 'ADD', quantity: 1, reason: '入荷',
      } })).code, 'INVALID_STATE');
      assert.deepEqual(await inventoryVersions(otherProduct), versions);
      assert.equal((await call(productAt, organizer, 200)).version, before.version);
      const original = { ...create, key: 'create-b', body: { ...create.body, name: '飲み物', display_order: 2 } };
      assert.equal((await call(productList, organizer, 201, original)).product_id, otherProduct);
      assert.equal((await call(resultAt('createProduct'), organizer, 200, { key: original.key })).status, 'SUCCEEDED');
    });

    t.diagnostic(observed.validate());
  } finally {
    await Promise.all([owner.end(), pool.end()]);
    await database.stop();
  }
});
