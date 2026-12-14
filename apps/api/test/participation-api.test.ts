import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { passwordHasher } from '../src/password.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { observeAuthContract } from './auth-contract.js';
import { createBusinessSessionFixture } from './business-session-fixture.js';
import { financialSettings, insertFinancialPolicy } from './financial-policy-fixture.js';
import { startDatabase } from './database.js';

async function inTransaction<T>(pool: Pool, action: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await action(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

async function seedCharge(owner: Pool, eventId: string, actorId: string, accountId: string, amount: string) {
  return inTransaction(owner, async db => {
  const transactionId = randomUUID();
  const operationId = randomUUID();
  const wallet = (await db.query<{ id: string }>(
    'SELECT id FROM public.wallets WHERE event_id=$1 AND account_id=$2', [eventId, accountId])).rows[0];
  const hash = Buffer.alloc(32, 7);
  const transactionIdempotency = randomUUID();
  await db.query(
    `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
     VALUES($1,'EVENT',$2,$3,'completeCharge',$4,$5,'SUCCEEDED','cash_operation',$6)`,
    [transactionIdempotency, eventId, actorId, randomUUID(), hash, operationId]);
  await db.query(
    `INSERT INTO public.transactions(id,event_id,type,amount,actor_account_id,idempotency_id,origin_kind,origin_id,occurred_at,financial_policy_version)
     VALUES($1,$2,'CHARGE',$3,$4,$5,'CHARGE',$6,clock_timestamp(),1)`,
    [transactionId, eventId, amount, actorId, transactionIdempotency, operationId]);
  await db.query(
    `INSERT INTO public.cash_operations(id,event_id,account_id,operator_account_id,type,status,amount,transaction_id,cash_received_confirmed)
     VALUES($1,$2,$3,$4,'CHARGE','SUCCEEDED',$5,$6,true)`,
    [operationId, eventId, accountId, actorId, amount, transactionId]);
  await db.query(
    `INSERT INTO public.ledger_entries(id,event_id,transaction_id,account_code,wallet_id,amount)
     VALUES(gen_random_uuid(),$1,$2,'EVENT_CASH',NULL,$3),
           (gen_random_uuid(),$1,$2,'WALLET_AVAILABLE',$4,$5)`,
    [eventId, transactionId, (-BigInt(amount)).toString(), wallet.id, amount]);
  await db.query('UPDATE public.wallets SET available_amount=$3 WHERE event_id=$1 AND account_id=$2',
    [eventId, accountId, amount]);
  return { transactionId, operationId, walletId: wallet.id };
  });
}

async function seedIncompleteOrder(owner: Pool, eventId: string, actorId: string, accountId: string, walletId: string) {
  return inTransaction(owner, async db => {
  const shopId = randomUUID();
  const productId = randomUUID();
  const requestId = randomUUID();
  const transactionId = randomUUID();
  const orderId = randomUUID();
  const keyId = randomUUID();
  await db.query(
    `INSERT INTO public.shops(id,event_id,name,status,features) VALUES($1,$2,'試験店舗','OPEN','{}')`, [shopId,eventId]);
  await db.query(
    `INSERT INTO public.products(id,event_id,shop_id,name,price,status) VALUES($1,$2,$3,'試験商品',10,'ON_SALE')`,
    [productId,eventId,shopId]);
  await db.query(
    `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
     VALUES($1,'EVENT',$2,$3,'approvePaymentRequest',$4,$5,'SUCCEEDED','transaction',$6)`,
    [keyId,eventId,actorId,randomUUID(),Buffer.alloc(32,11),transactionId]);
  await db.query(
    `INSERT INTO public.payment_requests(id,event_id,shop_id,payer_account_id,mode,basis,status,amount,content_snapshot,content_hash,content_version,transaction_id)
     VALUES($1,$2,$3,$4,'A','ITEMS','SUCCEEDED',10,'{}',$5,1,$6)`,
    [requestId,eventId,shopId,accountId,Buffer.alloc(32,12),transactionId]);
  await db.query(
    `INSERT INTO public.transactions(id,event_id,type,amount,actor_account_id,idempotency_id,payment_request_id,origin_kind,origin_id,occurred_at)
     VALUES($1,$2,'PAYMENT',10,$3,$4,$5,'PAYMENT',$5,clock_timestamp())`,
    [transactionId,eventId,actorId,keyId,requestId]);
  await db.query(
    `INSERT INTO public.ledger_entries(id,event_id,transaction_id,account_code,wallet_id,shop_id,amount)
     VALUES(gen_random_uuid(),$1,$2,'WALLET_AVAILABLE',$3,NULL,-10),
           (gen_random_uuid(),$1,$2,'SHOP_SALES',NULL,$4,10)`, [eventId,transactionId,walletId,shopId]);
  await db.query('UPDATE public.wallets SET available_amount=90 WHERE event_id=$1 AND account_id=$2',[eventId,accountId]);
  await db.query(
    `INSERT INTO public.orders(id,event_id,shop_id,account_id,payment_request_id,transaction_id,display_number,route,fulfillment_status,total_amount)
     VALUES($1,$2,$3,$4,$5,$6,$7,'REGISTER_A','ACCEPTED',10)`,
    [orderId,eventId,shopId,accountId,requestId,transactionId,'test-'+orderId.slice(0,8)]);
  await db.query(
    `INSERT INTO public.order_lines(id,event_id,shop_id,order_id,product_id,product_name_snapshot,unit_price,quantity,line_total,product_version)
     VALUES(gen_random_uuid(),$1,$2,$3,$4,'試験商品',10,1,10,1)`,[eventId,shopId,orderId,productId]);
  });
}

async function seedOpenCase(owner: Pool, eventId: string, actorId: string, accountId: string) {
  const operationId = randomUUID();
  await owner.query(
    `INSERT INTO public.cash_operations(id,event_id,account_id,operator_account_id,type,status,amount)
     VALUES($1,$2,$3,$4,'CHARGE','INVESTIGATING',1)`, [operationId,eventId,accountId,actorId]);
  await owner.query(
    `INSERT INTO public.cash_cases(id,event_id,source_type,cash_operation_id,status,cash_fact,db_outcome,reason)
     VALUES(gen_random_uuid(),$1,'CHARGE',$2,'OPEN','UNKNOWN','UNKNOWN','試験用の未解決案件')`,[eventId,operationId]);
}

async function seedHeldBalance(owner: Pool, eventId: string, actorId: string, accountId: string, walletId: string) {
  return inTransaction(owner, async db => {
  const cashOperationId = randomUUID();
  const holdId = randomUUID();
  const transactionId = randomUUID();
  const keyId = randomUUID();
  await db.query(
    `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
     VALUES($1,'EVENT',$2,$3,'prepareCashRefund',$4,$5,'SUCCEEDED','cash_refund',$6)`,
    [keyId, eventId, actorId, randomUUID(), Buffer.alloc(32, 9), cashOperationId]);
  await db.query(
    `INSERT INTO public.cash_operations(id,event_id,account_id,operator_account_id,type,balance_source,status,amount)
     VALUES($1,$2,$3,$4,'CASH_REFUND','AVAILABLE','HELD',30)`,
    [cashOperationId, eventId, accountId, actorId]);
  await db.query(
    `INSERT INTO public.transactions(id,event_id,type,amount,actor_account_id,idempotency_id,origin_kind,origin_id,occurred_at)
     VALUES($1,$2,'CASH_REFUND_HOLD',30,$3,$4,'HOLD',$5,clock_timestamp())`,
    [transactionId, eventId, actorId, keyId, holdId]);
  await db.query(
    `INSERT INTO public.holds(id,event_id,wallet_id,cash_operation_id,source_bucket,hold_transaction_id,amount,status,warning_at,investigate_after)
     VALUES($1,$2,$3,$4,'AVAILABLE',$5,30,'HELD',clock_timestamp()+interval '5 minutes',clock_timestamp()+interval '30 minutes')`,
    [holdId, eventId, walletId, cashOperationId, transactionId]);
  await db.query(
    `INSERT INTO public.ledger_entries(id,event_id,transaction_id,account_code,wallet_id,amount)
     VALUES(gen_random_uuid(),$1,$2,'WALLET_AVAILABLE',$3,-30),
           (gen_random_uuid(),$1,$2,'WALLET_HELD',$3,30)`,
    [eventId, transactionId, walletId]);
  await db.query('UPDATE public.wallets SET available_amount=70,held_amount=30 WHERE event_id=$1 AND account_id=$2',
    [eventId, accountId]);
  });
}

test('event participation and consent APIs use verified sessions and atomic membership/wallet state', { timeout: 180000 }, async t => {
  const database = await startDatabase();
  const owner = new Pool({ connectionString: database.adminUrl });
  const pool = new Pool({ connectionString: database.appUrl });
  try {
    await applyDevelopmentMigrations(database.adminUrl, database.appPassword, true);
    const { app, login, config } = createBusinessSessionFixture(owner, pool, database.appUrl);
    const observed = observeAuthContract(app, path => path.replace(/(\/events\/)[^/]+/, '$1{event_id}'));
    const [organizer, attendee, other, staff] = await Promise.all(
      ['organizer', 'attendee', 'other', 'staff'].map(login),
    );
    type Actor = typeof organizer;
    const event = async (options: { lifecycle?: string; guidePublic?: boolean; mode?: 'PUBLIC' | 'PASSWORD'; password?: string; termsVersion?: number } = {}) => {
      const id = randomUUID();
      const now = Date.now();
      const window = {
        starts_at: new Date(now - 60000).toISOString(),
        ends_at: new Date(now + 86400000).toISOString(),
      };
      await owner.query(
        `INSERT INTO public.events(id,owner_account_id,name,lifecycle,listed,guide_public,participation_mode,starts_at,ends_at)
         VALUES($1,$2,'参加テスト',$3,false,$4,$5,$6,$7)`,
        [id, organizer.id, options.lifecycle ?? 'PUBLISHED', options.guidePublic ?? true,
          options.mode ?? 'PUBLIC', new Date(now - 86400000), new Date(now + 86400000)],
      );
      const termsVersion = options.termsVersion ?? 1;
      await owner.query(
        `INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by)
         VALUES(gen_random_uuid(),$1,$2,$3,clock_timestamp(),$4)`,
        [id, termsVersion, JSON.stringify({ participation_terms: `参加条件 ${termsVersion}` }), organizer.id],
      );
      const settings = financialSettings(window);
      await insertFinancialPolicy(owner, id, organizer.id, 1, settings);
      const passwordHash = options.password ? await passwordHasher.hash(options.password) : null;
      await owner.query(
        `INSERT INTO public.event_settings(id,event_id,policy_version,settings,participation_password_ref,financial_policy_version)
         VALUES(gen_random_uuid(),$1,$2,$3,$4,1)`,
        [id, termsVersion, JSON.stringify(settings), passwordHash],
      );
      return id;
    };
    async function call(path: string, actor: Actor | null, status: number, options: {
      method?: 'POST' | 'DELETE'; body?: object; key?: string; csrf?: string; query?: string; revision?: string;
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
      const response = await observed.api.request(path + (options.query ?? ''), {
        method: options.method,
        headers,
        body: options.body && JSON.stringify(options.body),
      });
      const body = await response.json();
      assert.equal(response.status, status, `${options.method ?? 'GET'} ${path}: ${JSON.stringify(body)}`);
      return { body, response };
    }
    const join = (id: string, actor: Actor, key: string, terms = '1', password?: string) => call(
      `/v1/events/${id}/participations`, actor, 201,
      { method: 'POST', key, body: { terms_version: terms, accepted: true, ...(password ? { participation_password: password } : {}) } },
    );

    await t.test('public unlisted event joins once, replays safely, and exposes only the caller history', async () => {
      const id = await event();
      const path = `/v1/events/${id}`;
      const [first, simultaneous] = await Promise.all([
        join(id, attendee, 'join-same'), join(id, attendee, 'join-same'),
      ]);
      assert.equal(first.body.participation_id, simultaneous.body.participation_id);
      assert.equal(first.body.status, 'ACTIVE');
      assert.equal(first.body.accepted_terms_version, '1');
      assert.equal(first.response.headers.get('cache-control'), 'no-store');
      assert.equal(first.response.headers.get('x-fespay-contract-revision'), '1');
      const repeated = await join(id, attendee, 'join-another-key');
      assert.equal(repeated.body.participation_id, first.body.participation_id);
      const wallet = await owner.query(
        'SELECT available_amount::text,held_amount::text,refund_only_amount::text FROM public.wallets WHERE event_id=$1 AND account_id=$2',
        [id, attendee.id],
      );
      assert.deepEqual(wallet.rows, [{ available_amount: '0', held_amount: '0', refund_only_amount: '0' }]);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.memberships WHERE event_id=$1 AND account_id=$2', [id, attendee.id])).rows[0].count, 1);
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='joinEvent'", [id])).rows[0].count, 1);
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.grants WHERE event_id=$1 AND account_id=$2", [id, attendee.id])).rows[0].count, 0);
      assert.equal((await call(path + '/participations/me', attendee, 200)).body.participation_id, first.body.participation_id);
      assert.equal((await call('/v1/accounts/me/participations', attendee, 200)).body.items.some((item: { event_id: string }) => item.event_id === id), true);
      assert.equal((await call(path + '/participations/me', other, 404)).body.code, 'RESOURCE_NOT_FOUND');
      assert.equal((await call(path + '/participations', null, 401, { method: 'POST', key: 'anon', body: { terms_version: '1', accepted: true } })).body.code, 'AUTH_REQUIRED');
      assert.equal((await call(path + '/participations', attendee, 422, { method: 'POST', key: 'unknown-query', body: { terms_version: '1', accepted: true }, query: '?unexpected=x' })).body.code, 'VALIDATION_ERROR');
      assert.equal((await call(path + '/participations', attendee, 409, {
        method: 'POST', key: 'old-client-new-command', revision: '0', body: { terms_version: '1', accepted: true },
      })).body.code, 'CLIENT_UPDATE_REQUIRED');
      // A successful replay keeps the original result even when the client revision is now old.
      assert.equal((await call(path + '/participations', attendee, 201, {
        method: 'POST', key: 'join-same', revision: '0', body: { terms_version: '1', accepted: true },
      })).body.participation_id, first.body.participation_id);
    });

    await t.test('staff-only membership is not participation until current terms and access checks pass', async () => {
      const id = await event();
      const membershipId = randomUUID();
      const membershipCreatedAt = new Date(Date.now() - 3600000).toISOString();
      await owner.query(
        `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at)
         VALUES($1,$2,$3,'ACTIVE',1,$4)`,
        [membershipId, id, staff.id, membershipCreatedAt],
      );
      await owner.query(
        `INSERT INTO public.grants(id,event_id,account_id,shop_id,role,granted_by)
         VALUES(gen_random_uuid(),$1,$2,NULL,'EVENT_OPERATOR',$3)`, [id, staff.id, organizer.id],
      );
      const path = '/v1/events/' + id + '/participations/me';
      assert.equal((await call(path, staff, 404)).body.code, 'RESOURCE_NOT_FOUND');
      assert.equal((await call(path, staff, 404, {
        method: 'DELETE', key: 'staff-only-leave',
        body: { expected_version: '1', confirmed: true, reason: '一般参加ではない' },
      })).body.code, 'RESOURCE_NOT_FOUND');
      assert.equal((await call('/v1/accounts/me/participations', staff, 200)).body.items.some(
        (item: { event_id: string }) => item.event_id === id), false);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [id, staff.id])).rows[0].count, 0);

      await owner.query(
        `INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by)
         VALUES(gen_random_uuid(),$1,2,$2,clock_timestamp(),$3)`,
        [id, JSON.stringify({ participation_terms: '改定後の参加条件' }), organizer.id],
      );
      await owner.query(
        'UPDATE public.event_settings SET policy_version=2,version=version+1,updated_at=clock_timestamp() WHERE event_id=$1', [id],
      );
      const stale = await call('/v1/events/' + id + '/participations', staff, 409, {
        method: 'POST', key: 'staff-old-terms', body: { terms_version: '1', accepted: true },
      });
      assert.equal(stale.body.code, 'TERMS_VERSION_MISMATCH');
      assert.equal((await owner.query('SELECT participant_joined_at FROM public.memberships WHERE id=$1', [membershipId])).rows[0].participant_joined_at, null);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [id, staff.id])).rows[0].count, 0);

      const joined = await join(id, staff, 'staff-current-terms', '2');
      assert.equal(joined.body.participation_id, membershipId);
      assert.equal(joined.body.accepted_terms_version, '2');
      const state = await owner.query(
        `SELECT m.id,m.accepted_policy_version::text AS accepted_policy_version,
                m.participant_joined_at IS NOT NULL AS joined,
                to_char(m.joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
           FROM public.memberships m WHERE m.id=$1`, [membershipId],
      );
      assert.equal(state.rows[0].id, membershipId);
      assert.equal(state.rows[0].accepted_policy_version, '2');
      assert.equal(state.rows[0].joined, true);
      assert.equal(new Date(state.rows[0].created_at).getTime(), new Date(membershipCreatedAt).getTime());
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [id, staff.id])).rows[0].count, 1);
      assert.deepEqual((await owner.query(
        'SELECT role,active FROM public.grants WHERE event_id=$1 AND account_id=$2', [id, staff.id],
      )).rows, [{ role: 'EVENT_OPERATOR', active: true }]);
      assert.equal((await call(path, staff, 200)).body.participation_id, membershipId);
      assert.equal((await call('/v1/accounts/me/participations', staff, 200)).body.items.some(
        (item: { event_id: string }) => item.event_id === id), true);
      const replay = await join(id, staff, 'staff-current-terms-replay', '2');
      assert.equal(replay.body.participation_id, membershipId);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [id, staff.id])).rows[0].count, 1);
    });

    await t.test('participant/wallet state mismatches fail closed without repairing data', async () => {
      const missingWalletEvent = await event();
      const missingWalletMembership = randomUUID();
      await owner.query(
        `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at,participant_joined_at)
         VALUES($1,$2,$3,'ACTIVE',1,clock_timestamp(),clock_timestamp())`,
        [missingWalletMembership, missingWalletEvent, staff.id],
      );
      const missingPath = '/v1/events/' + missingWalletEvent + '/participations/me';
      assert.equal((await call(missingPath, staff, 503)).body.code, 'DEPENDENCY_UNAVAILABLE');
      assert.equal((await call('/v1/accounts/me/participations', staff, 503)).body.code, 'DEPENDENCY_UNAVAILABLE');
      assert.equal((await call('/v1/events/' + missingWalletEvent + '/participations', staff, 503, {
        method: 'POST', key: 'missing-wallet-join', body: { terms_version: '1', accepted: true },
      })).body.code, 'DEPENDENCY_UNAVAILABLE');
      assert.equal((await call(missingPath, staff, 503, {
        method: 'DELETE', key: 'missing-wallet-leave',
        body: { expected_version: '1', confirmed: true, reason: '異常状態' },
      })).body.code, 'DEPENDENCY_UNAVAILABLE');
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [missingWalletEvent, staff.id])).rows[0].count, 0);
      assert.equal((await owner.query('SELECT status,participant_joined_at IS NOT NULL AS joined FROM public.memberships WHERE id=$1', [missingWalletMembership])).rows[0].joined, true);

      const unexpectedWalletEvent = await event();
      await owner.query(
        `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at)
         VALUES(gen_random_uuid(),$1,$2,'ACTIVE',1,clock_timestamp())`, [unexpectedWalletEvent, other.id],
      );
      await owner.query(
        'INSERT INTO public.wallets(id,event_id,account_id) VALUES(gen_random_uuid(),$1,$2)', [unexpectedWalletEvent, other.id],
      );
      assert.equal((await call('/v1/events/' + unexpectedWalletEvent + '/participations/me', other, 503)).body.code, 'DEPENDENCY_UNAVAILABLE');
      assert.equal((await call('/v1/accounts/me/participations', other, 503)).body.code, 'DEPENDENCY_UNAVAILABLE');
    });

    await t.test('different idempotency keys racing the first join create one participation and wallet', async () => {
      const id = await event();
      const results = await Promise.all([
        join(id, staff, 'first-join-race-a'),
        join(id, staff, 'first-join-race-b'),
      ]);
      assert.equal(results[0].body.participation_id, results[1].body.participation_id);
      const state = await owner.query(
        `SELECT id,participant_joined_at IS NOT NULL AS joined FROM public.memberships WHERE event_id=$1 AND account_id=$2`,
        [id, staff.id],
      );
      assert.equal(state.rows.length, 1);
      assert.equal(state.rows[0].id, results[0].body.participation_id);
      assert.equal(state.rows[0].joined, true);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [id, staff.id])).rows[0].count, 1);
      assert.equal((await owner.query(`SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='joinEvent' AND target_id=$2`, [id, results[0].body.participation_id])).rows[0].count, 1);
      assert.equal((await owner.query(`SELECT count(*)::int AS count FROM public.idempotency_keys WHERE event_id=$1 AND operation='joinEvent' AND actor_account_id=$2 AND status='SUCCEEDED'`, [id, staff.id])).rows[0].count, 2);
    });

    await t.test('LEFT and SUSPENDED memberships cannot be rejoined', async () => {
      const leftEvent = await event();
      const joined = await join(leftEvent, attendee, 'join-before-leave');
      const left = await call('/v1/events/' + leftEvent + '/participations/me', attendee, 200, {
        method: 'DELETE', key: 'leave-before-rejoin',
        body: { expected_version: joined.body.version, confirmed: true, reason: '退会後の再参加拒否' },
      });
      assert.equal(left.body.status, 'LEFT');
      assert.equal((await call('/v1/events/' + leftEvent + '/participations', attendee, 409, {
        method: 'POST', key: 'left-rejoin',
        body: { terms_version: '1', accepted: true },
      })).body.code, 'INVALID_STATE');

      const suspendedEvent = await event();
      await owner.query(
        `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at)
         VALUES(gen_random_uuid(),$1,$2,'SUSPENDED',1,clock_timestamp())`,
        [suspendedEvent, attendee.id],
      );
      assert.equal((await call('/v1/events/' + suspendedEvent + '/participations', attendee, 409, {
        method: 'POST', key: 'suspended-rejoin',
        body: { terms_version: '1', accepted: true },
      })).body.code, 'INVALID_STATE');
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [suspendedEvent, attendee.id])).rows[0].count, 0);
    });

    await t.test('active participants must use their recorded terms version; distinct keys cannot duplicate a concurrent join', async () => {
      const id = await event();
      const original = await join(id, attendee, 'active-terms-original', '1');
      await owner.query(
        `INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by)
         VALUES(gen_random_uuid(),$1,2,$2,clock_timestamp(),$3)`,
        [id, JSON.stringify({ participation_terms: '更新後の参加条件' }), organizer.id],
      );
      await owner.query(
        'UPDATE public.event_settings SET policy_version=2,version=version+1,updated_at=clock_timestamp() WHERE event_id=$1', [id],
      );

      const [left, right] = await Promise.all([
        join(id, attendee, 'active-terms-new-key-a', '1'),
        join(id, attendee, 'active-terms-new-key-b', '1'),
      ]);
      assert.equal(left.body.participation_id, original.body.participation_id);
      assert.equal(right.body.participation_id, original.body.participation_id);
      assert.equal(left.body.accepted_terms_version, '1');
      assert.equal(right.body.accepted_terms_version, '1');

      const differentTerms = await call(`/v1/events/${id}/participations`, attendee, 409, {
        method: 'POST', key: 'active-terms-version-two',
        body: { terms_version: '2', accepted: true },
      });
      assert.equal(differentTerms.body.code, 'TERMS_VERSION_MISMATCH');
      assert.equal((await owner.query(
        'SELECT count(*)::int AS count FROM public.memberships WHERE event_id=$1 AND account_id=$2', [id, attendee.id],
      )).rows[0].count, 1);
      assert.equal((await owner.query(
        'SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [id, attendee.id],
      )).rows[0].count, 1);
      assert.equal((await owner.query(
        "SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='joinEvent'", [id],
      )).rows[0].count, 1);
    });

    await t.test('cursor is signed, actor-bound, and pages retained participation history', async () => {
      const firstEvent = await event();
      const secondEvent = await event();
      await join(firstEvent, attendee, 'cursor-join-1');
      await join(secondEvent, attendee, 'cursor-join-2');
      const first = await call('/v1/accounts/me/participations', attendee, 200, { query: '?limit=1' });
      assert.equal(first.body.items.length, 1);
      assert.ok(first.body.next_cursor);
      const next = await call('/v1/accounts/me/participations', attendee, 200, { query: `?limit=1&cursor=${encodeURIComponent(first.body.next_cursor)}` });
      assert.equal(next.body.items.length, 1);
      assert.notEqual(first.body.items[0].participation_id, next.body.items[0].participation_id);
      assert.equal((await call('/v1/accounts/me/participations', other, 422,
        { query: `?cursor=${encodeURIComponent(first.body.next_cursor)}` })).body.code, 'VALIDATION_ERROR');
    });

    await t.test('password, current terms, lifecycle, and private guide gates follow the event contract', async () => {
      const passwordEvent = await event({ mode: 'PASSWORD', password: 'event-secret-123' });
      const passwordPath = `/v1/events/${passwordEvent}/participations`;
      const wrong = await call(passwordPath, attendee, 403, {
        method: 'POST', key: 'wrong-password', body: { terms_version: '1', accepted: true, participation_password: 'not-the-password' },
      });
      assert.equal(wrong.body.code, 'PASSWORD_INVALID');
      assert.equal(JSON.stringify(wrong.body).includes('not-the-password'), false);
      const right = await join(passwordEvent, attendee, 'right-password', '1', 'event-secret-123');
      assert.equal(right.body.status, 'ACTIVE');
      const rateLimitedEvent = await event({ mode: 'PASSWORD', password: 'event-secret-456' });
      for (let attempt = 0; attempt < 10; attempt++) {
        const result = await call(`/v1/events/${rateLimitedEvent}/participations`, attendee, 403, {
          method: 'POST', key: `bad-password-${attempt}`,
          body: { terms_version: '1', accepted: true, participation_password: 'incorrect-password' },
        });
        assert.equal(result.body.code, 'PASSWORD_INVALID');
      }
      assert.equal((await call(`/v1/events/${rateLimitedEvent}/participations`, attendee, 429, {
        method: 'POST', key: 'bad-password-blocked',
        body: { terms_version: '1', accepted: true, participation_password: 'incorrect-password' },
      })).body.code, 'RATE_LIMITED');
      const changedTerms = await event({ termsVersion: 2 });
      assert.equal((await call(`/v1/events/${changedTerms}/participations`, attendee, 409, {
        method: 'POST', key: 'stale-terms', body: { terms_version: '1', accepted: true },
      })).body.code, 'TERMS_VERSION_MISMATCH');
      const draft = await event({ lifecycle: 'DRAFT' });
      assert.equal((await call(`/v1/events/${draft}/participations`, attendee, 409, {
        method: 'POST', key: 'draft', body: { terms_version: '1', accepted: true },
      })).body.code, 'INVALID_STATE');
      const privateGuide = await event({ guidePublic: false });
      assert.equal((await call(`/v1/events/${privateGuide}/participations`, attendee, 404, {
        method: 'POST', key: 'private-guide', body: { terms_version: '1', accepted: true },
      })).body.code, 'RESOURCE_NOT_FOUND');
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.memberships WHERE event_id=$1 AND account_id=$2', [privateGuide, attendee.id])).rows[0].count, 0);
    });

    await t.test('leaving preserves history and blocks balances, holds, incomplete orders, unresolved cases, and active staff', async () => {
      const leaveEvent = await event();
      const joined = await join(leaveEvent, attendee, 'leave-join');
      const leavePath = `/v1/events/${leaveEvent}/participations/me`;
      const body = { expected_version: '1', confirmed: true, reason: '参加を終了します' };
      const left = await call(leavePath, attendee, 200, { method: 'DELETE', key: 'leave-once', body });
      assert.equal(left.body.status, 'LEFT');
      assert.equal((await call(leavePath, attendee, 200, { method: 'DELETE', key: 'leave-once', body })).body.status, 'LEFT');
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [leaveEvent, attendee.id])).rows[0].count, 1);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.memberships WHERE id=$1 AND status=\'LEFT\'', [joined.body.participation_id])).rows[0].count, 1);
      assert.equal((await call('/v1/events/' + leaveEvent + '/participations', attendee, 409, {
        method: 'POST', key: 'leave-rejoin',
        body: { terms_version: '1', accepted: true },
      })).body.code, 'INVALID_STATE');

      const balanceEvent = await event();
      await join(balanceEvent, attendee, 'balance-join');
      await seedCharge(owner, balanceEvent, organizer.id, attendee.id, '100');
      const balanceBlocked = await call(`/v1/events/${balanceEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'balance-block', body,
      });
      assert.equal(balanceBlocked.body.code, 'PARTICIPATION_NOT_SETTLED');
      assert.equal((await owner.query('SELECT available_amount::text FROM public.wallets WHERE event_id=$1 AND account_id=$2',[balanceEvent,attendee.id])).rows[0].available_amount,'100');

      const heldEvent = await event();
      await join(heldEvent, attendee, 'held-join');
      const charge = await seedCharge(owner, heldEvent, organizer.id, attendee.id, '100');
      await seedHeldBalance(owner, heldEvent, organizer.id, attendee.id, charge.walletId);
      const heldBlocked = await call(`/v1/events/${heldEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'held-block', body,
      });
      assert.equal(heldBlocked.body.code, 'PARTICIPATION_NOT_SETTLED');

      const orderEvent = await event();
      await join(orderEvent, attendee, 'order-join');
      const orderCharge = await seedCharge(owner, orderEvent, organizer.id, attendee.id, '100');
      await seedIncompleteOrder(owner, orderEvent, organizer.id, attendee.id, orderCharge.walletId);
      const orderBlocked = await call(`/v1/events/${orderEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'order-block', body,
      });
      assert.equal(orderBlocked.body.code, 'PARTICIPATION_NOT_SETTLED');

      const caseEvent = await event();
      await join(caseEvent, attendee, 'case-join');
      await seedOpenCase(owner, caseEvent, organizer.id, attendee.id);
      const caseBlocked = await call(`/v1/events/${caseEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'case-block', body,
      });
      assert.equal(caseBlocked.body.code, 'PARTICIPATION_NOT_SETTLED');

      const staffedEvent = await event();
      const staffed = await join(staffedEvent, staff, 'staffed-join');
      await owner.query(
        `INSERT INTO public.grants(id,event_id,account_id,shop_id,role,granted_by)
         VALUES(gen_random_uuid(),$1,$2,NULL,'EVENT_OPERATOR',$3)`, [staffedEvent, staff.id, organizer.id]);
      const blocked = await call(`/v1/events/${staffedEvent}/participations/me`, staff, 409, {
        method: 'DELETE', key: 'staff-cannot-leave',
        body: { expected_version: staffed.body.version, confirmed: true, reason: '権限を維持中' },
      });
      assert.equal(blocked.body.code, 'PARTICIPATION_NOT_SETTLED');
      assert.equal((await call(`/v1/events/${staffedEvent}/participations/me`, staff, 200)).body.status, 'ACTIVE');
    });

    const contract = observed.validate();
    assert.match(contract, /^Validated \d+ real responses against OpenAPI$/);
    t.diagnostic(contract);
  } finally {
    await pool.end();
    await owner.end();
    await database.stop();
  }
});
