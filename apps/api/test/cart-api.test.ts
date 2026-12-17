import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { observeAuthContract } from './auth-contract.js';
import { createBusinessSessionFixture } from './business-session-fixture.js';
import { startDatabase } from './database.js';
import { financialSettings, insertFinancialPolicy } from './financial-policy-fixture.js';

test('P03 cart commands save references without changing stock or payments', { timeout: 120000 }, async t => {
  const database = await startDatabase();
  const owner = new Pool({ connectionString: database.adminUrl });
  const pool = new Pool({ connectionString: database.appUrl });
  try {
    await applyDevelopmentMigrations(database.adminUrl, database.appPassword, true);
    const { app, login, config } = createBusinessSessionFixture(owner, pool, database.appUrl);
    const observed = observeAuthContract(app, path => path
      .replace(/(\/events\/)[^/]+/, '$1{event_id}').replace(/(\/carts\/)[^/]+$/, '$1{cart_id}'));
    const [organizer, buyer, other, staffOnly] = await Promise.all(['organizer', 'buyer', 'other', 'staff-only'].map(login));
    type Actor = typeof buyer;

    const event = randomUUID();
    const otherEvent = randomUUID();
    const mainShop = randomUUID();
    const secondShop = randomUUID();
    const foreignShop = randomUUID();
    const privateShop = randomUUID();
    const fixedIdentifier = randomBytes(24).toString('base64url');
    const item = randomUUID();
    const secondItem = randomUUID();
    const otherShopItem = randomUUID();
    const foreignItem = randomUUID();
    const stopped = randomUUID();
    const expensive = randomUUID();

    const window = { starts_at: '2026-12-08T00:00:00Z', ends_at: '2026-12-09T00:00:00Z' };
    const shopFeatures = { products: true, orders: true, mobile_orders: true, fixed_qr: true };
    const policy = {
      ...financialSettings(window), mobile_orders_enabled: true,
      features: { products: 'OPTIONAL', orders: 'OPTIONAL', mobile_orders: 'OPTIONAL', fixed_qr: 'OPTIONAL' },
    };
    await owner.query(
      `INSERT INTO public.events(id,owner_account_id,name,lifecycle,starts_at,ends_at)
       SELECT id,$3,'学園祭','PUBLISHED',now(),now()+interval '1 day' FROM unnest(ARRAY[$1,$2]::uuid[]) AS ids(id)`,
      [event, otherEvent, organizer.id],
    );
    await owner.query(
      "INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by) VALUES(gen_random_uuid(),$1,1,'{}',now(),$2)",
      [event, organizer.id],
    );
    await insertFinancialPolicy(owner, event, organizer.id, 1, policy);
    await owner.query(
      'INSERT INTO public.event_settings(id,event_id,policy_version,settings,financial_policy_version) VALUES(gen_random_uuid(),$1,1,$2,1)',
      [event, policy],
    );
    await owner.query(
      `INSERT INTO public.memberships(id,event_id,account_id,accepted_policy_version,joined_at,participant_joined_at)
       VALUES(gen_random_uuid(),$1,$2,1,now(),now()),(gen_random_uuid(),$1,$3,1,now(),now()),
             (gen_random_uuid(),$1,$4,1,now(),NULL)`, [event, buyer.id, other.id, staffOnly.id],
    );
    await owner.query(
      `INSERT INTO public.wallets(id,event_id,account_id)
       VALUES(gen_random_uuid(),$1,$2),(gen_random_uuid(),$1,$3)`, [event, buyer.id, other.id],
    );
    await owner.query(
      `INSERT INTO public.shops(id,event_id,name,status,visible,features,public_identifier) VALUES
        ($1,$5,'本店','OPEN',true,$7,$8),($2,$5,'別店舗','OPEN',true,$7,NULL),
        ($3,$6,'別イベント店','OPEN',true,$7,NULL),($4,$5,'非公開店舗','OPEN',false,$7,NULL)`,
      [mainShop, secondShop, foreignShop, privateShop, event, otherEvent, shopFeatures, fixedIdentifier],
    );
    await owner.query(
      `INSERT INTO public.products(id,event_id,shop_id,name,price,status,version,inventory_managed) VALUES
        ($1,$7,$9,'たこ焼き',9007199254740993,'ON_SALE',9007199254740993,true),
        ($2,$7,$9,'飲み物',10,'ON_SALE',1,false),($3,$7,$10,'別店舗商品',30,'ON_SALE',1,false),
        ($4,$8,$11,'他イベント商品',50,'ON_SALE',1,false),($5,$7,$9,'販売停止',30,'STOPPED',1,false),
        ($6,$7,$9,'価格上限',999999999999999999999999999999,'ON_SALE',1,false)`,
      [item, secondItem, otherShopItem, foreignItem, stopped, expensive, event, otherEvent, mainShop, secondShop, foreignShop],
    );
    await owner.query(
      'INSERT INTO public.inventory(id,event_id,shop_id,product_id,on_hand) VALUES(gen_random_uuid(),$1,$2,$3,2)',
      [event, mainShop, item],
    );

    const base = `/v1/events/${event}`;
    const carts = base + '/carts';
    const resultPath = (operation: string) => base + '/transaction-results?operation=' + operation;
    type Options = {
      method?: 'POST' | 'PATCH'; body?: object; key?: string; revision?: string; csrf?: string;
    };
    async function request(path: string, actor: Actor | null, options: Options) {
      const headers = new Headers();
      if (actor) headers.set('Cookie', actor.cookie);
      if (options.key) headers.set('Idempotency-Key', options.key);
      if (options.method) {
        headers.set('Content-Type', 'application/json');
        headers.set('Origin', config.origin);
        headers.set('X-FesPay-Client-Revision', options.revision ?? '1');
        if (actor) headers.set('X-CSRF-Token', options.csrf ?? actor.csrf);
      }
      return observed.api.request(path, { method: options.method, headers,
        body: options.body && JSON.stringify(options.body) });
    }
    async function call(path: string, actor: Actor | null, expected: number, options: Options = {}) {
      const res = await request(path, actor, options);
      const body = await res.json();
      assert.equal(res.status, expected, `${options.method ?? 'GET'} ${path} ${JSON.stringify(body)}`);
      return body;
    }
    const create = { method: 'POST', key: 'new-cart', body: {
      shop_id: mainShop, lines: [{ product_id: item, quantity: 2 }, { product_id: secondItem, quantity: 1 }],
    } } as const;
    const createWith = (shop_id: string, lines: Array<{ product_id: string; quantity: number }>, key: string = randomUUID()) =>
      ({ method: 'POST', key, body: { shop_id, lines } }) as const;
    let cartId: string;
    let cartPath: string;

    await t.test('participation, same-shop selection and bounded precise reference amounts', async () => {
      await call(carts, null, 401, create);
      await call(carts, organizer, 404, create);
      await call(carts, buyer, 422, { ...create, key: undefined });
      await call(carts, buyer, 403, { ...create, csrf: 'invalid' });
      await call(carts, staffOnly, 404, createWith(mainShop, []));
      assert.equal((await call(carts, buyer, 409, { ...create, revision: '0' })).code, 'CLIENT_UPDATE_REQUIRED');
      await call(carts, buyer, 422, { ...create, body: { ...create.body, account_id: other.id } });
      await call(carts, buyer, 404, createWith(privateShop, []));
      await call(carts, buyer, 404, createWith(foreignShop, []));
      for (const product_id of [otherShopItem, foreignItem, randomUUID()]) {
        await call(carts, buyer, 404, createWith(mainShop, [{ product_id: item, quantity: 1 }, { product_id, quantity: 1 }]));
      }
      await call(carts, buyer, 409, createWith(mainShop, [{ product_id: stopped, quantity: 1 }]));
      await call(carts, buyer, 422, createWith(mainShop, [
        { product_id: item, quantity: 1 }, { product_id: item.toUpperCase(), quantity: 1 },
      ]));
      for (const quantity of [0, 1000, 1.5]) {
        await call(carts, buyer, 422, createWith(mainShop, [{ product_id: item, quantity }]));
      }
      await call(carts, buyer, 422, createWith(mainShop,
        Array.from({ length: 51 }, () => ({ product_id: randomUUID(), quantity: 1 }))));
      await call(carts, buyer, 422, createWith(mainShop, [{ product_id: expensive, quantity: 2 }]));
      await call(carts, buyer, 422, createWith(mainShop,
        [{ product_id: expensive, quantity: 1 }, { product_id: secondItem, quantity: 1 }]));
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM public.carts')).rows[0].n, 0);

      const [saved, replayed] = await Promise.all([call(carts, buyer, 201, create), call(carts, buyer, 201, create)]);
      cartId = saved.cart_id;
      cartPath = carts + '/' + cartId;
      assert.equal(replayed.cart_id, cartId);
      assert.equal(saved.reference_total, '18014398509481996');
      assert.equal(saved.lines.find((line: { product_id: string }) => line.product_id === item).product_version, '9007199254740993');
      assert.equal(saved.status, 'OPEN');
      assert.equal(saved.route, 'MOBILE');
      assert.equal(saved.version, '1');
      assert.equal(saved.payment_request_id, undefined);
      assert.deepEqual((await owner.query('SELECT on_hand::int, reserved::int FROM public.inventory WHERE product_id=$1',
        [item])).rows[0], { on_hand: 2, reserved: 0 });
      assert.equal((await call(carts, buyer, 201, { ...create, revision: '0',
        body: { lines: [{ quantity: 2, product_id: item }, { quantity: 1, product_id: secondItem }], shop_id: mainShop },
      })).cart_id, cartId);
      await call(carts, buyer, 409, { ...create, body: { ...create.body, lines: [...create.body.lines].reverse() } });
      assert.equal((await call(resultPath('createCart'), buyer, 200, { key: create.key })).resource.resource_id, cartId);
      assert.equal((await call(resultPath('createCart'), other, 200, { key: create.key })).status, 'UNKNOWN');
      await call(cartPath, other, 404);
      await call(cartPath, organizer, 404);
      await call(`/v1/events/${otherEvent}/carts/${cartId}`, buyer, 404);
      await call(cartPath + '?shop_id=' + mainShop, buyer, 422);
      assert.equal((await call(cartPath, buyer, 200)).account_id, buyer.id);

      const staffCart = randomUUID();
      await owner.query(
        `INSERT INTO public.carts(id,event_id,shop_id,account_id,route,status,reference_total)
         VALUES($1,$2,$3,$4,'MOBILE','OPEN',0)`, [staffCart, event, mainShop, staffOnly.id],
      );
      await call(carts + '/' + staffCart, staffOnly, 404, {
        method: 'PATCH', key: 'staff-only-cart-update', body: { expected_version: '1', lines: [] },
      });
      assert.equal((await owner.query('SELECT version::text FROM public.carts WHERE id=$1', [staffCart])).rows[0].version, '1');

      const empty = await call(carts, buyer, 201, createWith(mainShop, [], 'empty'));
      assert.deepEqual(empty.lines, []);
      assert.equal(empty.reference_total, '0');
      const max = await call(carts, buyer, 201, createWith(mainShop, [{ product_id: expensive, quantity: 1 }], 'max'));
      assert.equal(max.reference_total, '9'.repeat(30));
      const many = await owner.query<{ id: string }>(
        `INSERT INTO public.products(id,event_id,shop_id,name,price,status,inventory_managed)
         SELECT gen_random_uuid(),$1,$2,'追加商品',1,'ON_SALE',false FROM generate_series(1,50) RETURNING id`,
        [event, mainShop]);
      const maxLines = await call(carts, buyer, 201,
        createWith(mainShop, many.rows.map(({ id }) => ({ product_id: id, quantity: 999 })), 'many'));
      assert.equal(maxLines.lines.length, 50);
      assert.equal(maxLines.reference_total, '49950');
      const stillEditable = await call(carts, buyer, 201,
        createWith(mainShop, [{ product_id: secondItem, quantity: 2 }], 'price-increase'));
      const expensiveCart = carts + '/' + stillEditable.cart_id;
      await owner.query('UPDATE public.products SET price=$2 WHERE id=$1', [secondItem, '9'.repeat(30)]);
      await call(expensiveCart, buyer, 422);
      const reduced = await call(expensiveCart, buyer, 200, { method: 'PATCH', key: 'reduce', body: {
        expected_version: stillEditable.version, lines: [{ product_id: secondItem, quantity: 1 }],
      } });
      assert.equal(reduced.reference_total, '9'.repeat(30));
      await owner.query('UPDATE public.products SET price=10 WHERE id=$1', [secondItem]);
    });

    await t.test('only new or increased managed quantities must fit available stock; carts never hold it', async () => {
      const limited = randomUUID();
      await owner.query(
        `INSERT INTO public.products(id,event_id,shop_id,name,price,status,inventory_managed)
         VALUES($1,$2,$3,'数量限定商品',10,'ON_SALE',true)`, [limited, event, mainShop]);
      const line = (quantity: number) => ({ product_id: limited, quantity });
      const buyOne = createWith(mainShop, [line(1)]);
      assert.equal((await call(carts, buyer, 409, buyOne)).code, 'INSUFFICIENT_STOCK');
      await owner.query(
        'INSERT INTO public.inventory(id,event_id,shop_id,product_id,on_hand) VALUES(gen_random_uuid(),$1,$2,$3,0)',
        [event, mainShop, limited]);
      const fixed = { ...buyOne, key: randomUUID(), body: { ...buyOne.body, fixed_shop_identifier: fixedIdentifier } };
      assert.equal((await call(carts, buyer, 409, fixed)).code, 'INSUFFICIENT_STOCK');

      const empty = await call(carts, buyer, 201, createWith(mainShop, []));
      const path = carts + '/' + empty.cart_id;
      const edit = (expected_version: string, lines: Array<{ product_id: string; quantity: number }>) =>
        ({ method: 'PATCH', key: randomUUID(), body: { expected_version, lines } }) as const;
      const unmanaged = { product_id: secondItem, quantity: 1 };
      assert.equal((await call(path, buyer, 409, edit(empty.version, [unmanaged, line(1)]))).code, 'INSUFFICIENT_STOCK');
      assert.deepEqual((await call(path, buyer, 200)).lines, []);

      await owner.query('UPDATE public.inventory SET on_hand=2 WHERE product_id=$1', [limited]);
      assert.equal((await call(carts, buyer, 409, fixed)).code, 'INSUFFICIENT_STOCK');
      assert.equal((await call(resultPath('createCart'), buyer, 200, { key: fixed.key })).rejection.code, 'INSUFFICIENT_STOCK');
      await call(carts, other, 201, createWith(mainShop, [line(2)]));
      const one = await call(path, buyer, 200, edit(empty.version, [line(1)]));
      const tooMany = edit(one.version, [line(3)]);
      assert.equal((await call(path, buyer, 409, tooMany)).code, 'INSUFFICIENT_STOCK');
      assert.equal((await call(resultPath('updateCart'), buyer, 200, { key: tooMany.key })).rejection.code, 'INSUFFICIENT_STOCK');
      const two = await call(path, buyer, 200, edit(one.version, [line(2)]));
      assert.deepEqual((await owner.query('SELECT on_hand::int,reserved::int FROM public.inventory WHERE product_id=$1',
        [limited])).rows[0], { on_hand: 2, reserved: 0 });

      await owner.query('UPDATE public.inventory SET on_hand=0 WHERE product_id=$1', [limited]);
      const retained = await call(path, buyer, 200, edit(two.version, [line(2), unmanaged]));
      const reduced = await call(path, buyer, 200, edit(retained.version, [line(1), unmanaged]));
      const removed = await call(path, buyer, 200, edit(reduced.version, [unmanaged]));
      assert.deepEqual(removed.lines.map((row: { product_id: string }) => row.product_id), [secondItem]);
      assert.equal((await call(path, buyer, 409, edit(removed.version, [line(1), unmanaged]))).code, 'INSUFFICIENT_STOCK');
    });

    await t.test('fixed shop identity, current features and no bypass of either mobile permission', async () => {
      const fixed = { method: 'POST', key: 'fixed', body: {
        ...create.body, fixed_shop_identifier: fixedIdentifier,
      } } as const;
      await call(carts, buyer, 404, { ...fixed, body: { ...fixed.body, fixed_shop_identifier: 'x'.repeat(24) } });
      const accepted = await call(carts, buyer, 201, fixed);
      assert.equal(accepted.route, 'FIXED_QR');
      const newIdentifier = randomBytes(24).toString('base64url');
      await owner.query('UPDATE public.shops SET public_identifier=$2 WHERE id=$1', [mainShop, newIdentifier]);
      await call(carts, buyer, 404, { ...fixed, key: 'old-identifier' });
      assert.equal((await call(carts, buyer, 201, fixed)).cart_id, accepted.cart_id);

      await owner.query("UPDATE public.event_settings SET settings=jsonb_set(settings,'{mobile_orders_enabled}','false') WHERE event_id=$1", [event]);
      assert.equal((await call(carts, buyer, 422, { ...fixed, key: 'organizer-off',
        body: { ...fixed.body, fixed_shop_identifier: newIdentifier } })).code, 'FEATURE_DEPENDENCY');
      assert.equal((await call(carts, buyer, 201, fixed)).cart_id, accepted.cart_id);
      await owner.query('UPDATE public.event_settings SET settings=$2 WHERE event_id=$1', [event, policy]);
      await owner.query('UPDATE public.shops SET features=$2 WHERE id=$1', [mainShop, { ...shopFeatures, mobile_orders: false }]);
      await call(carts, buyer, 422, { ...create, key: 'shop-off' });
      await call(carts, buyer, 422, { ...fixed, key: 'shop-off-fixed',
        body: { ...fixed.body, fixed_shop_identifier: newIdentifier } });
      await owner.query('UPDATE public.shops SET features=$2 WHERE id=$1', [mainShop, { ...shopFeatures, fixed_qr: false }]);
      await call(carts, buyer, 422, { ...fixed, key: 'qr-off',
        body: { ...fixed.body, fixed_shop_identifier: newIdentifier } });
      await owner.query('UPDATE public.shops SET features=$2 WHERE id=$1', [mainShop, { ...shopFeatures, orders: false }]);
      await call(carts, buyer, 422, { ...create, key: 'orders-off' });
      await owner.query('UPDATE public.shops SET features=$2 WHERE id=$1', [mainShop, shopFeatures]);
    });

    await t.test('required mobile orders still require the shop to opt in on both routes', async () => {
      await owner.query('UPDATE public.event_settings SET settings=$2 WHERE event_id=$1', [
        event, { ...policy, features: { ...policy.features, mobile_orders: 'REQUIRED' } },
      ]);
      const identifier = randomBytes(24).toString('base64url');
      const mobile = createWith(secondShop, []);
      const fixed = { ...mobile, key: randomUUID(), body: { ...mobile.body, fixed_shop_identifier: identifier } };
      await owner.query('UPDATE public.shops SET features=$2,public_identifier=$3 WHERE id=$1',
        [secondShop, { ...shopFeatures, mobile_orders: false }, identifier]);
      assert.equal((await call(carts, buyer, 422, mobile)).code, 'FEATURE_DEPENDENCY');
      assert.equal((await call(carts, buyer, 422, fixed)).code, 'FEATURE_DEPENDENCY');
      await owner.query('UPDATE public.shops SET features=$2 WHERE id=$1', [secondShop, shopFeatures]);
      assert.equal((await call(carts, buyer, 201, fixed)).route, 'FIXED_QR');
      assert.equal((await call(carts, buyer, 201, mobile)).route, 'MOBILE');
      await owner.query('UPDATE public.event_settings SET settings=$2 WHERE event_id=$1', [event, policy]);
    });

    await t.test('shop-scoped rejections follow current storefront visibility', async () => {
      const rejected = createWith(mainShop, [{ product_id: stopped, quantity: 1 }]);
      const lookup = resultPath('createCart');
      assert.equal((await call(carts, buyer, 409, rejected)).code, 'INVALID_STATE');
      assert.equal((await call(lookup, buyer, 200, { key: rejected.key })).status, 'REJECTED');
      await owner.query('UPDATE public.shops SET visible=false WHERE id=$1', [mainShop]);
      await call(carts, buyer, 404, rejected);
      await call(lookup, buyer, 404, { key: rejected.key });
      assert.equal((await call(lookup, buyer, 200, { key: create.key })).resource.resource_id, cartId);
      await owner.query('UPDATE public.shops SET visible=true WHERE id=$1', [mainShop]);
      assert.equal((await call(lookup, buyer, 200, { key: rejected.key })).rejection.code, 'INVALID_STATE');
    });

    await t.test('reprice and replace open lines, preserve pending quotes and guard concurrent edits', async () => {
      await owner.query('UPDATE public.products SET price=5,version=version+1 WHERE id=$1', [item]);
      const repriced = await call(cartPath, buyer, 200);
      assert.equal(repriced.reference_total, '20');
      assert.equal(repriced.version, '1');
      assert.equal(repriced.lines.find((line: { product_id: string }) => line.product_id === item).product_version, '9007199254740994');
      const update = { method: 'PATCH', key: 'edit', body: {
        expected_version: '1', lines: [{ product_id: secondItem, quantity: 3 }],
      } } as const;
      await call(cartPath, other, 404, update);
      await call(cartPath, buyer, 404, { ...update, body: {
        ...update.body, lines: [{ product_id: otherShopItem, quantity: 1 }],
      } });
      const replaced = await call(cartPath, buyer, 200, update);
      assert.deepEqual(replaced.lines.map((line: { product_id: string }) => line.product_id), [secondItem]);
      assert.equal(replaced.reference_total, '30');
      assert.equal(replaced.version, '2');
      const stale = await call(cartPath, buyer, 409, { ...update, key: 'other-edit' });
      assert.equal(stale.code, 'VERSION_CONFLICT');
      assert.equal(stale.current_state_or_query.query_path, cartPath);
      const staleResult = await call(resultPath('updateCart'), buyer, 200, { key: 'other-edit' });
      assert.equal(staleResult.status, 'REJECTED');
      assert.equal(staleResult.rejection.code, 'VERSION_CONFLICT');
      assert.equal((await call(cartPath, buyer, 409, { ...update, key: 'other-edit', revision: '0' })).code,
        'VERSION_CONFLICT');

      const race = { ...update, body: { ...update.body, expected_version: '2', lines: [] } };
      const statuses = await Promise.all(['race-one', 'race-two'].map(async key =>
        (await request(cartPath, buyer, { ...race, key })).status));
      assert.deepEqual(statuses.sort(), [200, 409]);
      const current = await call(cartPath, buyer, 200, { ...update, revision: '0' });
      assert.equal(current.version, '3');
      assert.deepEqual(current.lines, []);
      assert.equal((await call(resultPath('updateCart'), buyer, 200, { key: update.key })).resource.version, '3');
      assert.equal((await owner.query(
        "SELECT count(*)::int AS n FROM public.audit WHERE target_id=$1 AND action='updateCart'", [cartId])).rows[0].n, 2);
      const notifications = await owner.query(
        `SELECT aggregate_version::text AS version FROM public.outbox
          WHERE event_id=$1 AND aggregate_id=$2 AND aggregate_type='CART' ORDER BY aggregate_version`, [event, cartId]);
      assert.deepEqual(notifications.rows.map(row => row.version), ['1', '2', '3']);

      const ready = await call(cartPath, buyer, 200, { ...update, key: 'choose-item-for-quote', body: {
        expected_version: '3', lines: [{ product_id: item, quantity: 2 }],
      } });
      assert.equal(ready.reference_total, '10');
      const payment = randomUUID();
      const expires = '2099-01-01T00:00:00Z';
      await owner.query(
        `INSERT INTO public.payment_requests(id,event_id,shop_id,payer_account_id,mode,basis,status,amount,
             content_snapshot,content_hash,approval_expires_at,reservation_expires_at)
         VALUES($1,$2,$3,$4,'MOBILE','ITEMS','AWAITING_APPROVAL',10,$5,$6,$7,$7)`,
        [payment, event, mainShop, buyer.id, { lines: [{ product_id: item, quantity: 2, unit_price: '5' }] },
          randomBytes(32), expires],
      );
      await owner.query('UPDATE public.inventory SET on_hand=2,reserved=2 WHERE product_id=$1', [item]);
      await owner.query(
        `INSERT INTO public.stock_reservations(id,event_id,shop_id,product_id,payment_request_id,quantity,status,expires_at)
         VALUES(gen_random_uuid(),$1,$2,$3,$4,2,'RESERVED',$5)`, [event, mainShop, item, payment, expires]);
      await owner.query("UPDATE public.carts SET status='CHECKOUT_PENDING',payment_request_id=$2,version=version+1 WHERE id=$1",
        [cartId, payment]);
      const pending = await call(cartPath, buyer, 409, { ...race, key: 'pending',
        body: { ...race.body, expected_version: '5' } });
      assert.equal(pending.code, 'INVALID_STATE');
      assert.equal((await call(resultPath('updateCart'), buyer, 200, { key: 'pending' })).rejection.code,
        'INVALID_STATE');
      assert.equal((await call(cartPath, buyer, 200)).payment_request_id, payment);
      assert.equal((await call(cartPath, buyer, 200, update)).status, 'CHECKOUT_PENDING');
      const quote = (await owner.query(
        'SELECT status,content_snapshot FROM public.payment_requests WHERE id=$1', [payment])).rows[0];
      assert.equal(quote.status, 'AWAITING_APPROVAL');
      assert.equal(quote.content_snapshot.lines[0].unit_price, '5');

      await owner.query("UPDATE public.memberships SET status='LEFT' WHERE event_id=$1 AND account_id=$2", [event, buyer.id]);
      await call(carts, buyer, 404, { ...create, key: 'left' });
      await call(cartPath, buyer, 404, { ...race, key: 'left' });
      assert.equal((await call(cartPath, buyer, 200)).payment_request_id, payment);
      assert.equal((await call(resultPath('updateCart'), buyer, 200, { key: update.key })).resource.resource_id, cartId);
      const dbState = (await owner.query(
        `SELECT (SELECT count(*)::int FROM public.payment_requests) AS payments,
                (SELECT count(*)::int FROM public.transactions) AS transactions,
                (SELECT count(*)::int FROM public.stock_reservations) AS reservations,
                (SELECT count(*)::int FROM public.stock_moves) AS moves,
                (SELECT reserved::int FROM public.inventory WHERE product_id=$1) AS reserved`,
        [item])).rows[0];
      assert.deepEqual(dbState, { payments: 1, transactions: 0, reservations: 1, moves: 0, reserved: 2 });

      const select = (quantity: number) => createWith(mainShop, [{ product_id: item, quantity }]);
      assert.equal((await call(carts, other, 409, select(1))).code, 'INSUFFICIENT_STOCK');
      await owner.query('UPDATE public.inventory SET on_hand=3 WHERE product_id=$1', [item]);
      assert.equal((await call(carts, other, 409, select(2))).code, 'INSUFFICIENT_STOCK');
      await call(carts, other, 201, select(1));
      await owner.query("UPDATE public.stock_reservations SET expires_at=now()-interval '1 second' WHERE payment_request_id=$1", [payment]);
      await call(carts, other, 201, select(3));
      assert.equal((await owner.query('SELECT reserved::int FROM public.inventory WHERE product_id=$1', [item])).rows[0].reserved, 2);
    });

    await t.test('former participants can recover owned effects without creating new cart versions', async () => {
      const initial = createWith(mainShop, []);
      const created = await call(carts, other, 201, initial);
      const owned = carts + '/' + created.cart_id;
      const update = { method: 'PATCH', key: 'replace-own', body: {
        expected_version: '1', lines: [{ product_id: secondItem, quantity: 1 }],
      } } as const;
      const edited = await call(owned, other, 200, update);
      const stale = { ...update, key: 'stale-own' };
      await call(owned, other, 409, stale);
      await owner.query("UPDATE public.memberships SET status='LEFT' WHERE event_id=$1 AND account_id=$2", [event, other.id]);
      assert.equal((await call(carts, other, 201, { ...initial, revision: '0' })).cart_id, created.cart_id);
      assert.equal((await call(owned, other, 200, { ...update, revision: '0' })).version, edited.version);
      assert.equal((await call(owned, other, 409, stale)).code, 'VERSION_CONFLICT');
      assert.equal((await call(resultPath('updateCart'), other, 200, { key: stale.key })).status, 'REJECTED');
      await call(carts, other, 404, { ...initial, key: 'new-after-leaving' });
      await call(owned, other, 404, { ...update, key: 'edit-after-leaving', body: { expected_version: edited.version, lines: [] } });
      const { rows } = await owner.query(
        `SELECT aggregate_version::text AS version, payload FROM public.outbox
          WHERE event_id=$1 AND aggregate_type='CART' AND aggregate_id=$2 AND event_type='resource.changed'
          ORDER BY aggregate_version`, [event, created.cart_id]);
      assert.deepEqual(rows, ['1', '2'].map(version => ({
        version, payload: { resource_type: 'cart', resource_id: created.cart_id, version },
      })));
    });

    t.diagnostic(observed.validate());
  } finally {
    await Promise.all([owner.end(), pool.end()]);
    await database.stop();
  }
});
