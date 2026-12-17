import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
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

async function seedAmountPayment(owner: Pool, eventId: string, actorId: string, accountId: string, amount: string) {
  return inTransaction(owner, async db => {
    const shopId = randomUUID();
    const requestId = randomUUID();
    const transactionId = randomUUID();
    const idempotencyId = randomUUID();
    await db.query("INSERT INTO public.shops(id,event_id,name,status,features) VALUES($1,$2,'試験返金店舗','OPEN','{}')",
      [shopId, eventId]);
    await db.query(
      `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
       VALUES($1,'EVENT',$2,$3,'createPaymentRequest',$4,$5,'SUCCEEDED','payment_request',$6)`,
      [idempotencyId, eventId, actorId, randomUUID(), Buffer.alloc(32, 13), requestId]);
    await db.query(
      `INSERT INTO public.payment_requests(id,event_id,shop_id,payer_account_id,mode,basis,status,amount,content_snapshot,content_hash,transaction_id)
       VALUES($1,$2,$3,$4,'A','AMOUNT','SUCCEEDED',$5,'{}',$6,$7)`,
      [requestId, eventId, shopId, accountId, amount, Buffer.alloc(32, 14), transactionId]);
    await db.query(
      `INSERT INTO public.transactions(id,event_id,type,amount,actor_account_id,idempotency_id,payment_request_id,origin_kind,origin_id,occurred_at)
       VALUES($1,$2,'PAYMENT',$3,$4,$5,$6,'PAYMENT',$6,clock_timestamp())`,
      [transactionId, eventId, amount, actorId, idempotencyId, requestId]);
    await db.query(
      `INSERT INTO public.ledger_entries(id,event_id,transaction_id,account_code,wallet_id,shop_id,amount)
       VALUES(gen_random_uuid(),$1,$2,'WALLET_AVAILABLE',$3,NULL,-($4::numeric)),
             (gen_random_uuid(),$1,$2,'SHOP_SALES',NULL,$5,$4)`,
      [eventId, transactionId, (await db.query<{ id: string }>(
        'SELECT id FROM public.wallets WHERE event_id=$1 AND account_id=$2', [eventId, accountId])).rows[0].id, amount, shopId]);
    await db.query('UPDATE public.wallets SET available_amount=available_amount-$3 WHERE event_id=$1 AND account_id=$2',
      [eventId, accountId, amount]);
    return { shopId, requestId, transactionId };
  });
}

async function seedPurchaseRefund(
  owner: Pool, eventId: string, operatorId: string, shopId: string, originalTransactionId: string,
  status: 'REQUESTED' | 'INVESTIGATING' | 'REJECTED' = 'REQUESTED',
) {
  return inTransaction(owner, async db => {
    const id = randomUUID();
    const idempotencyId = randomUUID();
    await db.query(
      `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
       VALUES($1,'EVENT',$2,$3,'createPurchaseRefundRequest',$4,$5,'SUCCEEDED','purchase_refund',$6)`,
      [idempotencyId, eventId, operatorId, randomUUID(), Buffer.alloc(32, 15), id]);
    await db.query(
      `INSERT INTO public.refunds(id,event_id,shop_id,original_transaction_id,requested_by,basis,amount,status,reason,idempotency_id,
                                 investigation_code,rejection_code)
       VALUES($1,$2,$3,$4,$5,'AMOUNT',100,$6,'試験中の金額入力返金',$7,
              CASE WHEN $6='INVESTIGATING' THEN 'DB_UNAVAILABLE' END,
              CASE WHEN $6='REJECTED' THEN 'INVALID_STATE' END)`,
      [id, eventId, shopId, originalTransactionId, operatorId, status, idempotencyId]);
    return id;
  });
}

async function seedChargeCorrection(
  owner: Pool, eventId: string, operatorId: string, accountId: string,
  source: { transactionId: string; operationId: string },
  cashReturnStatus: 'PENDING_RETURN' | 'RETURNED' | 'INVESTIGATING', caseStatus?: 'OPEN' | 'INVESTIGATING',
) {
  return inTransaction(owner, async db => {
    const correctionId = randomUUID();
    const transactionId = randomUUID();
    const idempotencyId = randomUUID();
    await db.query(
      `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
       VALUES($1,'EVENT',$2,$3,'correctCharge',$4,$5,'SUCCEEDED','cash_operation',$6)`,
      [idempotencyId, eventId, operatorId, randomUUID(), Buffer.alloc(32, 16), source.operationId]);
    await db.query(
      `INSERT INTO public.transactions(id,event_id,type,amount,actor_account_id,idempotency_id,source_transaction_id,origin_kind,origin_id,occurred_at)
       VALUES($1,$2,'CHARGE_REVERSAL',1,$3,$4,$5,'CORRECTION',$6,clock_timestamp())`,
      [transactionId, eventId, operatorId, idempotencyId, source.transactionId, correctionId]);
    await db.query(
      `INSERT INTO public.ledger_entries(id,event_id,transaction_id,account_code,amount)
       VALUES(gen_random_uuid(),$1,$2,'EVENT_CASH',1),(gen_random_uuid(),$1,$2,'EXPIRED_VALUE',-1)`,
      [eventId, transactionId]);
    await db.query(
      `INSERT INTO public.cash_corrections(id,event_id,cash_operation_id,original_transaction_id,kind,amount,balance_source,
                                           transaction_id,cash_return_status,reason)
       VALUES($1,$2,$3,$4,'CHARGE_REVERSAL',1,'AVAILABLE',$5,$6,'試験用の誤チャージ訂正')`,
      [correctionId, eventId, source.operationId, source.transactionId, transactionId, cashReturnStatus]);
    if (caseStatus) await db.query(
      `INSERT INTO public.cash_cases(id,event_id,source_type,correction_id,status,cash_fact,db_outcome,reason)
       VALUES(gen_random_uuid(),$1,'CORRECTION',$2,$3,'UNKNOWN','UNKNOWN','訂正に関連する試験調査')`,
      [eventId, correctionId, caseStatus]);
    return correctionId;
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
    const event = async (options: {
      lifecycle?: string; guidePublic?: boolean; mode?: 'PUBLIC' | 'PASSWORD'; password?: string;
      termsVersion?: number; durationMs?: number;
    } = {}) => {
      const id = randomUUID();
      const now = Date.now();
      const window = {
        starts_at: new Date(now - 60000).toISOString(),
        ends_at: new Date(now + 86400000).toISOString(),
      };
      const endsAt = new Date(now + (options.durationMs ?? 86400000));
      await owner.query(
        `INSERT INTO public.events(id,owner_account_id,name,lifecycle,listed,guide_public,participation_mode,starts_at,ends_at)
         VALUES($1,$2,'参加テスト',$3,false,$4,$5,$6,$7)`,
        [id, organizer.id, options.lifecycle ?? 'PUBLISHED', options.guidePublic ?? true,
          options.mode ?? 'PUBLIC', new Date(now - 86400000), endsAt],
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
    async function call(path: string, actor: Actor | null, status: number | number[], options: {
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
      assert.ok(Array.isArray(status) ? status.includes(response.status) : response.status === status,
        `${options.method ?? 'GET'} ${path}: expected ${JSON.stringify(status)}, received ${response.status} ${JSON.stringify(body)}`);
      return { body, response };
    }
    const join = (id: string, actor: Actor, key: string, terms = '1', password?: string, expectedVersion?: string) => call(
      `/v1/events/${id}/participations`, actor, 201,
      { method: 'POST', key, body: {
        terms_version: terms, accepted: true,
        ...(password ? { participation_password: password } : {}),
        ...(expectedVersion ? { expected_version: expectedVersion } : {}),
      } },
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
      const successResult = await call(path + '/transaction-results', attendee, 200, {
        key: 'join-same', query: '?operation=joinEvent',
      });
      assert.equal(successResult.body.status, 'SUCCEEDED');
      assert.equal(successResult.body.resource.resource_type, 'participation');
      assert.equal(successResult.body.resource.resource_id, first.body.participation_id);
      assert.equal((await call(path + '/transaction-results', other, 200, {
        key: 'join-same', query: '?operation=joinEvent',
      })).body.status, 'UNKNOWN');
      const pendingId = randomUUID();
      await owner.query(
        `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
         VALUES($1,'EVENT',$2,$3,'joinEvent','pending-join-result',$4,'PENDING')`,
        [pendingId, id, attendee.id, Buffer.alloc(32, 17)],
      );
      assert.equal((await call(path + '/transaction-results', attendee, 200, {
        key: 'pending-join-result', query: '?operation=joinEvent',
      })).body.status, 'PENDING');
      assert.equal((await call(path + '/transaction-results', attendee, 200, {
        key: 'never-seen', query: '?operation=joinEvent',
      })).body.status, 'UNKNOWN');
      assert.equal((await call(`/v1/events/${randomUUID()}/transaction-results`, attendee, 200, {
        key: 'join-same', query: '?operation=joinEvent',
      })).body.status, 'UNKNOWN');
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

      for (const status of ['ACTIVE', 'LEFT', 'SUSPENDED'] as const) {
        const eventWithMarkerNoWallet = await event();
        const markedMembership = randomUUID();
        await owner.query(
          `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at,participant_joined_at)
           VALUES($1,$2,$3,$4,1,clock_timestamp(),clock_timestamp())`,
          [markedMembership, eventWithMarkerNoWallet, organizer.id, status],
        );
        assert.equal((await call(`/v1/events/${eventWithMarkerNoWallet}/participations`, organizer, 503, {
          method: 'POST', key: `marker-wallet-${status}`, body: { terms_version: '1', accepted: true },
        })).body.code, 'DEPENDENCY_UNAVAILABLE');
        assert.equal((await owner.query('SELECT status FROM public.memberships WHERE id=$1', [markedMembership])).rows[0].status, status);

        const eventWithWalletNoMarker = await event();
        const unmarkedMembership = randomUUID();
        await owner.query(
          `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at)
           VALUES($1,$2,$3,$4,1,clock_timestamp())`, [unmarkedMembership, eventWithWalletNoMarker, other.id, status],
        );
        await owner.query(
          'INSERT INTO public.wallets(id,event_id,account_id) VALUES(gen_random_uuid(),$1,$2)',
          [eventWithWalletNoMarker, other.id],
        );
        assert.equal((await call(`/v1/events/${eventWithWalletNoMarker}/participations`, other, 503, {
          method: 'POST', key: `wallet-marker-${status}`, body: { terms_version: '1', accepted: true },
        })).body.code, 'DEPENDENCY_UNAVAILABLE');
        assert.equal((await owner.query('SELECT status FROM public.memberships WHERE id=$1', [unmarkedMembership])).rows[0].status, status);
      }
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

    await t.test('charge preparation and leave serialize in either membership lock order', { timeout: 30000 }, async () => {
      await owner.query(
        `INSERT INTO public.service_control(id,singleton,status) VALUES(gen_random_uuid(),true,'ENABLED')
         ON CONFLICT (singleton) DO UPDATE SET status='ENABLED'`,
      );
      await owner.query(
        `UPDATE public.auth_contexts SET business_mfa_verified_at=clock_timestamp(),last_business_activity_at=clock_timestamp()
          WHERE account_id=$1`, [organizer.id],
      );
      const waitForBlocked = async (fragment: string) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const waiting = await owner.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND state='active'
               AND wait_event_type='Lock' AND query LIKE $1 AND pid<>pg_backend_pid() ORDER BY query_start LIMIT 1`,
            [`%${fragment}%`],
          );
          if (waiting.rows[0]) return waiting.rows[0].pid;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        const active = await owner.query<{ pid: number; wait_event_type: string | null; query: string }>(
          `SELECT pid,wait_event_type,left(query,240) AS query FROM pg_stat_activity
            WHERE datname=current_database() AND state='active' AND pid<>pg_backend_pid()`,
        );
        throw new Error(`request did not wait on expected lock query: ${fragment}; active=${JSON.stringify(active.rows)}`);
      };
      const createChargeToken = async (eventId: string) => {
        const raw = randomBytes(32).toString('base64url');
        await owner.query(
          `INSERT INTO public.tokens(id,event_id,purpose,subject_account_id,token_hash,expires_at)
           VALUES(gen_random_uuid(),$1,'RECEPTION',$2,$3,clock_timestamp()+interval '5 minutes')`,
          [eventId, attendee.id, createHash('sha256').update(raw).digest()],
        );
        return raw;
      };
      const prepareCharge = (eventId: string, suffix: string, identityToken: string, status = 201) =>
        call(`/v1/events/${eventId}/charges`, organizer, status, {
          method: 'POST', key: `charge-${suffix}`, body: { identity_token: identityToken, amount: '100' },
        });
      const blockerFor = async (eventId: string) => {
        const blocker = await owner.connect();
        await blocker.query('BEGIN');
        await blocker.query(
          'SELECT id FROM public.memberships WHERE event_id=$1 AND account_id=$2 FOR UPDATE', [eventId, attendee.id],
        );
        return blocker;
      };

      const chargeFirstEvent = await event();
      const chargeFirstJoined = await join(chargeFirstEvent, attendee, 'charge-first-join');
      const chargeFirstToken = await createChargeToken(chargeFirstEvent);
      const chargeFirstBlocker = await blockerFor(chargeFirstEvent);
      try {
        const charge = prepareCharge(chargeFirstEvent, 'first', chargeFirstToken);
        await waitForBlocked('m.account_id,w.id AS wallet_id');
        const leave = call(`/v1/events/${chargeFirstEvent}/participations/me`, attendee, 409, {
          method: 'DELETE', key: 'leave-after-charge-lock',
          body: { expected_version: chargeFirstJoined.body.version, confirmed: true, reason: 'チャージが先にロックを取得' },
        });
        // チャージが参加者行の待ち列で先行し、退出はactor行で後続することを確認する。
        await waitForBlocked('FROM public.accounts WHERE auth_user_ref=$1 FOR UPDATE');
        await chargeFirstBlocker.query('COMMIT');
        const [prepared, rejectedLeave] = await Promise.all([charge, leave]);
        assert.equal(prepared.body.status, 'PREPARED');
        assert.equal(rejectedLeave.body.code, 'PARTICIPATION_NOT_SETTLED');
        assert.equal((await owner.query(
          "SELECT count(*)::int AS count FROM public.cash_operations WHERE event_id=$1 AND account_id=$2 AND type='CHARGE' AND status='PREPARED'",
          [chargeFirstEvent, attendee.id],
        )).rows[0].count, 1);
        assert.equal((await owner.query('SELECT status FROM public.memberships WHERE event_id=$1 AND account_id=$2',
          [chargeFirstEvent, attendee.id])).rows[0].status, 'ACTIVE');
      } finally {
        await chargeFirstBlocker.query('ROLLBACK').catch(() => {});
        chargeFirstBlocker.release();
      }

      const leaveFirstEvent = await event();
      const leaveFirstJoined = await join(leaveFirstEvent, attendee, 'leave-first-join');
      const leaveFirstToken = await createChargeToken(leaveFirstEvent);
      const leaveFirstBlocker = await blockerFor(leaveFirstEvent);
      try {
        const leave = call(`/v1/events/${leaveFirstEvent}/participations/me`, attendee, 200, {
          method: 'DELETE', key: 'leave-first-lock',
          body: { expected_version: leaveFirstJoined.body.version, confirmed: true, reason: '退出が先にロックを取得' },
        });
        await waitForBlocked('m.id,m.status,m.version::text,m.participant_joined_at,w.id AS wallet_id');
        const charge = prepareCharge(leaveFirstEvent, 'second', leaveFirstToken, 404);
        // 退出がmembership行で先行し、チャージは対象者確認で後続することを確認する。
        await waitForBlocked('SELECT status FROM public.accounts WHERE id=$1 FOR SHARE');
        await leaveFirstBlocker.query('COMMIT');
        const [left, rejectedCharge] = await Promise.all([leave, charge]);
        assert.equal(left.body.status, 'LEFT');
        assert.equal(rejectedCharge.body.code, 'RESOURCE_NOT_FOUND');
        assert.equal((await owner.query('SELECT status FROM public.memberships WHERE event_id=$1 AND account_id=$2',
          [leaveFirstEvent, attendee.id])).rows[0].status, 'LEFT');
        assert.equal((await owner.query(
          "SELECT count(*)::int AS count FROM public.cash_operations WHERE event_id=$1 AND account_id=$2 AND type='CHARGE'",
          [leaveFirstEvent, attendee.id],
        )).rows[0].count, 0);
      } finally {
        await leaveFirstBlocker.query('ROLLBACK').catch(() => {});
        leaveFirstBlocker.release();
      }
    });

    await t.test('join rechecks the event cutoff with database time immediately before confirmation', { timeout: 20000 }, async () => {
      const id = await event({ durationMs: 3000 });
      const suspensionId = randomUUID();
      await owner.query(
        `INSERT INTO public.suspensions(id,event_id,shop_id,active,reason) VALUES($1,$2,NULL,true,'試験用の一時停止')`,
        [suspensionId, id],
      );
      const blocker = await owner.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('UPDATE public.suspensions SET active=false WHERE id=$1', [suspensionId]);
        const pending = call(`/v1/events/${id}/participations`, attendee, 409, {
          method: 'POST', key: 'join-cutoff-lock-wait', body: { terms_version: '1', accepted: true },
        });
        let waitingOnSuspension = false;
        for (let i = 0; i < 100; i++) {
          const state = await owner.query<{ waiting: boolean }>(
            `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='active'
               AND query LIKE '%FROM public.suspensions%') AS waiting`,
          );
          if (state.rows[0].waiting) { waitingOnSuspension = true; break; }
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.equal(waitingOnSuspension, true, 'join request did not reach its post-membership suspension lock');
        await new Promise(resolve => setTimeout(resolve, 3100));
        await blocker.query('COMMIT');
        const rejected = await pending;
        assert.equal(rejected.body.code, 'INVALID_STATE');
        assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.memberships WHERE event_id=$1 AND account_id=$2',
          [id, attendee.id])).rows[0].count, 0);
        assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2',
          [id, attendee.id])).rows[0].count, 0);
        assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='joinEvent'", [id])).rows[0].count, 0);
      } finally {
        await blocker.query('ROLLBACK').catch(() => {});
        blocker.release();
      }

      const staffedEvent = await event({ durationMs: 3000 });
      const staffMembershipId = randomUUID();
      await owner.query(
        `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at)
         VALUES($1,$2,$3,'ACTIVE',1,clock_timestamp())`, [staffMembershipId, staffedEvent, staff.id],
      );
      const staffSuspensionId = randomUUID();
      await owner.query(
        `INSERT INTO public.suspensions(id,event_id,shop_id,active,reason) VALUES($1,$2,NULL,true,'試験用の一時停止')`,
        [staffSuspensionId, staffedEvent],
      );
      const staffBlocker = await owner.connect();
      try {
        await staffBlocker.query('BEGIN');
        await staffBlocker.query('UPDATE public.suspensions SET active=false WHERE id=$1', [staffSuspensionId]);
        const pendingStaffTransition = call(`/v1/events/${staffedEvent}/participations`, staff, 409, {
          method: 'POST', key: 'staff-join-cutoff-lock-wait', body: { terms_version: '1', accepted: true },
        });
        let staffWaitingOnSuspension = false;
        for (let i = 0; i < 100; i++) {
          const state = await owner.query<{ waiting: boolean }>(
            `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='active'
               AND query LIKE '%FROM public.suspensions%') AS waiting`,
          );
          if (state.rows[0].waiting) { staffWaitingOnSuspension = true; break; }
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.equal(staffWaitingOnSuspension, true, 'staff transition did not reach the post-membership suspension lock');
        await new Promise(resolve => setTimeout(resolve, 3100));
        await staffBlocker.query('COMMIT');
        assert.equal((await pendingStaffTransition).body.code, 'INVALID_STATE');
        const state = await owner.query<{ status: string; participant_joined_at: Date | null }>(
          'SELECT status,participant_joined_at FROM public.memberships WHERE id=$1', [staffMembershipId],
        );
        assert.equal(state.rows[0].status, 'ACTIVE');
        assert.equal(state.rows[0].participant_joined_at, null);
        assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2',
          [staffedEvent, staff.id])).rows[0].count, 0);
      } finally {
        await staffBlocker.query('ROLLBACK').catch(() => {});
        staffBlocker.release();
      }
    });

    await t.test('LEFT participants rejoin with current consent and preserve their membership, wallet, money history, and grant state', async () => {
      const leftEvent = await event();
      const joined = await join(leftEvent, attendee, 'join-before-leave');
      const path = `/v1/events/${leftEvent}/participations`;
      const membershipId = joined.body.participation_id;
      const walletBefore = await owner.query<{ id: string; available_amount: string; held_amount: string; refund_only_amount: string }>(
        `SELECT id,available_amount::text,held_amount::text,refund_only_amount::text
           FROM public.wallets WHERE event_id=$1 AND account_id=$2`, [leftEvent, attendee.id],
      );
      await seedCharge(owner, leftEvent, organizer.id, attendee.id, '100');
      await seedAmountPayment(owner, leftEvent, organizer.id, attendee.id, '100');
      await owner.query(
        `INSERT INTO public.grants(id,event_id,account_id,shop_id,role,active,granted_by)
         VALUES(gen_random_uuid(),$1,$2,NULL,'EVENT_OPERATOR',false,$3)`, [leftEvent, attendee.id, organizer.id],
      );
      const firstJoinAt = (await owner.query<{ value: string }>(
        `SELECT to_char(participant_joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value
           FROM public.memberships WHERE id=$1`, [membershipId],
      )).rows[0].value;
      const ledgerCountBeforeLeave = (await owner.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM public.ledger_entries WHERE event_id=$1', [leftEvent],
      )).rows[0].count;
      const transactionCountBeforeLeave = (await owner.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM public.transactions WHERE event_id=$1', [leftEvent],
      )).rows[0].count;
      const left = await call('/v1/events/' + leftEvent + '/participations/me', attendee, 200, {
        method: 'DELETE', key: 'leave-before-rejoin',
        body: { expected_version: joined.body.version, confirmed: true, reason: '退会後に再参加' },
      });
      assert.equal(left.body.status, 'LEFT');
      assert.equal(left.body.version, '2');
      assert.equal((await owner.query<{ value: string }>(
        `SELECT to_char(participant_joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value
           FROM public.memberships WHERE id=$1`, [membershipId],
      )).rows[0].value, firstJoinAt);

      const oldJoinReplay = await join(leftEvent, attendee, 'join-before-leave');
      assert.equal(oldJoinReplay.body.status, 'LEFT');
      assert.equal(oldJoinReplay.body.version, '2');
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='joinEvent'", [leftEvent])).rows[0].count, 1);

      assert.equal((await call(path, attendee, 422, {
        method: 'POST', key: 'rejoin-missing-version', body: { terms_version: '1', accepted: true },
      })).body.code, 'VALIDATION_ERROR');
      assert.equal((await call(path, attendee, 409, {
        method: 'POST', key: 'rejoin-stale-version',
        body: { terms_version: '1', accepted: true, expected_version: '1' },
      })).body.code, 'VERSION_CONFLICT');
      assert.equal((await call(`/v1/events/${leftEvent}/transaction-results`, attendee, 200, {
        key: 'rejoin-stale-version', query: '?operation=joinEvent',
      })).body.status, 'REJECTED');

      await owner.query(
        `INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by)
         VALUES(gen_random_uuid(),$1,2,$2,clock_timestamp(),$3)`,
        [leftEvent, JSON.stringify({ participation_terms: '再参加時の現行条件' }), organizer.id],
      );
      await owner.query(
        'UPDATE public.event_settings SET policy_version=2,version=version+1,updated_at=clock_timestamp() WHERE event_id=$1', [leftEvent],
      );
      const passwordHash = await passwordHasher.hash('correct-password');
      await owner.query(
        'UPDATE public.events SET participation_mode=\'PASSWORD\' WHERE id=$1', [leftEvent],
      );
      await owner.query(
        'UPDATE public.event_settings SET participation_password_ref=$2 WHERE event_id=$1', [leftEvent, passwordHash],
      );
      assert.equal((await call(path, attendee, 409, {
        method: 'POST', key: 'rejoin-old-terms',
        body: { terms_version: '1', accepted: true, expected_version: left.body.version },
      })).body.code, 'TERMS_VERSION_MISMATCH');
      assert.equal((await call(path, attendee, 403, {
        method: 'POST', key: 'rejoin-wrong-password',
        body: { terms_version: '2', accepted: true, expected_version: left.body.version, participation_password: 'wrong-password' },
      })).body.code, 'PASSWORD_INVALID');
      await new Promise(resolve => setTimeout(resolve, 10));
      const rejoined = await join(leftEvent, attendee, 'rejoin-current-version', '2', 'correct-password', left.body.version);
      assert.equal(rejoined.body.status, 'ACTIVE');
      assert.equal(rejoined.body.participation_id, membershipId);
      assert.equal(rejoined.body.version, '3');
      assert.equal(rejoined.body.accepted_terms_version, '2');

      const walletAfter = await owner.query<{ id: string; available_amount: string; held_amount: string; refund_only_amount: string }>(
        `SELECT id,available_amount::text,held_amount::text,refund_only_amount::text
           FROM public.wallets WHERE event_id=$1 AND account_id=$2`, [leftEvent, attendee.id],
      );
      assert.deepEqual(walletAfter.rows, walletBefore.rows);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.memberships WHERE event_id=$1 AND account_id=$2', [leftEvent, attendee.id])).rows[0].count, 1);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [leftEvent, attendee.id])).rows[0].count, 1);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.ledger_entries WHERE event_id=$1', [leftEvent])).rows[0].count, ledgerCountBeforeLeave);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.transactions WHERE event_id=$1', [leftEvent])).rows[0].count, transactionCountBeforeLeave);
      const rejoinTimes = await owner.query<{ joined_at: string; safe_changes: Record<string, unknown> }>(
        `SELECT to_char(participant_joined_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS joined_at,
                (SELECT safe_changes FROM public.audit WHERE event_id=$1 AND action='joinEvent' AND target_id=$2
                  ORDER BY created_at DESC LIMIT 1) AS safe_changes
           FROM public.memberships WHERE id=$2`, [leftEvent, membershipId],
      );
      assert.notEqual(rejoinTimes.rows[0].joined_at, firstJoinAt);
      assert.equal(rejoinTimes.rows[0].safe_changes.rejoined, true);
      assert.equal(rejoinTimes.rows[0].safe_changes.from_status, 'LEFT');
      assert.equal(rejoinTimes.rows[0].safe_changes.accepted_terms_version, '2');
      assert.equal(rejoinTimes.rows[0].safe_changes.prior_participant_joined_at, firstJoinAt);
      assert.equal(rejoinTimes.rows[0].safe_changes.participant_joined_at, rejoinTimes.rows[0].joined_at);
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='joinEvent'", [leftEvent])).rows[0].count, 2);
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='leaveEvent'", [leftEvent])).rows[0].count, 1);
      assert.deepEqual((await owner.query('SELECT active FROM public.grants WHERE event_id=$1 AND account_id=$2', [leftEvent, attendee.id])).rows, [{ active: false }]);

      const endedEvent = await event();
      const endedJoin = await join(endedEvent, attendee, 'ended-rejoin-first');
      const endedLeft = await call(`/v1/events/${endedEvent}/participations/me`, attendee, 200, {
        method: 'DELETE', key: 'ended-rejoin-leave',
        body: { expected_version: endedJoin.body.version, confirmed: true, reason: '終了後の再参加を拒否' },
      });
      const memberBlocker = await owner.connect();
      let rejoinAfterEnd: Promise<{ body: any; response: Response }> | undefined;
      try {
        await memberBlocker.query('BEGIN');
        await memberBlocker.query('SELECT id FROM public.memberships WHERE id=$1 FOR UPDATE', [endedJoin.body.participation_id]);
        await owner.query('UPDATE public.events SET ends_at=clock_timestamp()+interval \'300 milliseconds\' WHERE id=$1', [endedEvent]);
        rejoinAfterEnd = call(`/v1/events/${endedEvent}/participations`, attendee, 409, {
          method: 'POST', key: 'ended-rejoin',
          body: { terms_version: '1', accepted: true, expected_version: endedLeft.body.version },
        });
        const waitDeadline = Date.now() + 5000;
        let waitingForMembership = false;
        while (Date.now() < waitDeadline) {
          const blocked = await owner.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='active'
               AND wait_event_type='Lock' AND query LIKE '%FROM public.memberships m%' AND pid<>pg_backend_pid() LIMIT 1`,
          );
          if (blocked.rowCount) { waitingForMembership = true; break; }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(waitingForMembership, true, 'rejoin request should wait for the locked membership');
        await new Promise(resolve => setTimeout(resolve, 400));
        await memberBlocker.query('COMMIT');
        assert.equal((await rejoinAfterEnd).body.code, 'INVALID_STATE');
      } finally {
        await memberBlocker.query('ROLLBACK').catch(() => {});
        memberBlocker.release();
      }
      assert.equal((await owner.query('SELECT status FROM public.memberships WHERE event_id=$1 AND account_id=$2', [endedEvent, attendee.id])).rows[0].status, 'LEFT');

      const orphanGrantEvent = await event();
      const orphanJoined = await join(orphanGrantEvent, attendee, 'orphan-grant-first');
      const orphanLeft = await call(`/v1/events/${orphanGrantEvent}/participations/me`, attendee, 200, {
        method: 'DELETE', key: 'orphan-grant-leave',
        body: { expected_version: orphanJoined.body.version, confirmed: true, reason: '権限不整合の再参加拒否' },
      });
      await owner.query(
        `INSERT INTO public.grants(id,event_id,account_id,shop_id,role,active,granted_by)
         VALUES(gen_random_uuid(),$1,$2,NULL,'EVENT_OPERATOR',true,$3)`, [orphanGrantEvent, attendee.id, organizer.id],
      );
      assert.equal((await call(`/v1/events/${orphanGrantEvent}/participations`, attendee, 409, {
        method: 'POST', key: 'orphan-grant-rejoin',
        body: { terms_version: '1', accepted: true, expected_version: orphanLeft.body.version },
      })).body.code, 'INVALID_STATE');
      assert.equal((await owner.query('SELECT status FROM public.memberships WHERE id=$1', [orphanJoined.body.participation_id])).rows[0].status, 'LEFT');
      assert.equal((await owner.query('SELECT active FROM public.grants WHERE event_id=$1 AND account_id=$2', [orphanGrantEvent, attendee.id])).rows[0].active, true);

      const suspendedEvent = await event();
      await owner.query(
        `INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at)
         VALUES(gen_random_uuid(),$1,$2,'SUSPENDED',1,clock_timestamp())`,
        [suspendedEvent, attendee.id],
      );
      assert.equal((await call('/v1/events/' + suspendedEvent + '/participations', attendee, 409, {
        method: 'POST', key: 'suspended-rejoin',
        body: { terms_version: '1', accepted: true, expected_version: '1' },
      })).body.code, 'INVALID_STATE');
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [suspendedEvent, attendee.id])).rows[0].count, 0);
    });

    await t.test('rejoin replay and concurrent distinct keys are serialized by the membership version', async () => {
      const sameKeyEvent = await event();
      const sameKeyJoined = await join(sameKeyEvent, staff, 'same-key-rejoin-first');
      const sameKeyLeft = await call(`/v1/events/${sameKeyEvent}/participations/me`, staff, 200, {
        method: 'DELETE', key: 'same-key-rejoin-leave',
        body: { expected_version: sameKeyJoined.body.version, confirmed: true, reason: '同じキーで再参加試験' },
      });
      const sameKeyResults = await Promise.all([
        join(sameKeyEvent, staff, 'same-key-rejoin', '1', undefined, sameKeyLeft.body.version),
        join(sameKeyEvent, staff, 'same-key-rejoin', '1', undefined, sameKeyLeft.body.version),
      ]);
      assert.equal(sameKeyResults[0].body.participation_id, sameKeyJoined.body.participation_id);
      assert.equal(sameKeyResults[1].body.participation_id, sameKeyJoined.body.participation_id);
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='joinEvent'", [sameKeyEvent])).rows[0].count, 2);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [sameKeyEvent, staff.id])).rows[0].count, 1);

      const distinctEvent = await event();
      const distinctJoined = await join(distinctEvent, staff, 'distinct-key-rejoin-first');
      const distinctLeft = await call(`/v1/events/${distinctEvent}/participations/me`, staff, 200, {
        method: 'DELETE', key: 'distinct-key-rejoin-leave',
        body: { expected_version: distinctJoined.body.version, confirmed: true, reason: '異なるキーで再参加試験' },
      });
      const race = await Promise.all([
        call(`/v1/events/${distinctEvent}/participations`, staff, [201, 409], {
          method: 'POST', key: 'distinct-key-rejoin-a',
          body: { terms_version: '1', accepted: true, expected_version: distinctLeft.body.version },
        }),
        call(`/v1/events/${distinctEvent}/participations`, staff, [201, 409], {
          method: 'POST', key: 'distinct-key-rejoin-b',
          body: { terms_version: '1', accepted: true, expected_version: distinctLeft.body.version },
        }),
      ]);
      assert.deepEqual(race.map(result => result.response.status).sort(), [201, 409]);
      assert.equal(race.find(result => result.response.status === 409)?.body.code, 'VERSION_CONFLICT');
      assert.equal(race.filter(result => result.response.status === 201).length, 1);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [distinctEvent, staff.id])).rows[0].count, 1);
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='joinEvent'", [distinctEvent])).rows[0].count, 2);
      assert.equal((await owner.query('SELECT status,version::text FROM public.memberships WHERE event_id=$1 AND account_id=$2', [distinctEvent, staff.id])).rows[0].status, 'ACTIVE');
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

    await t.test('leaving blocks buyer-owned open refunds through original ledger wallets, including amount-only payments', async () => {
      const pendingEvent = await event();
      const pendingJoined = await join(pendingEvent, attendee, 'refund-own-join');
      await seedCharge(owner, pendingEvent, organizer.id, attendee.id, '100');
      const payment = await seedAmountPayment(owner, pendingEvent, organizer.id, attendee.id, '100');
      await seedPurchaseRefund(owner, pendingEvent, organizer.id, payment.shopId, payment.transactionId, 'REQUESTED');
      const pending = await call(`/v1/events/${pendingEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'refund-own-block', body: {
          expected_version: pendingJoined.body.version, confirmed: true, reason: '返金確認中',
        },
      });
      assert.equal(pending.body.code, 'PARTICIPATION_NOT_SETTLED');
      assert.equal((await owner.query('SELECT available_amount::text FROM public.wallets WHERE event_id=$1 AND account_id=$2',
        [pendingEvent, attendee.id])).rows[0].available_amount, '0');
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.refund_lines WHERE event_id=$1', [pendingEvent])).rows[0].count, 0);
      assert.equal((await owner.query('SELECT status FROM public.memberships WHERE id=$1', [pendingJoined.body.participation_id])).rows[0].status, 'ACTIVE');

      const investigatingEvent = await event();
      const investigatingJoined = await join(investigatingEvent, attendee, 'refund-own-investigating-join');
      await seedCharge(owner, investigatingEvent, organizer.id, attendee.id, '100');
      const investigatingPayment = await seedAmountPayment(owner, investigatingEvent, organizer.id, attendee.id, '100');
      await seedPurchaseRefund(owner, investigatingEvent, organizer.id, investigatingPayment.shopId,
        investigatingPayment.transactionId, 'INVESTIGATING');
      assert.equal((await call(`/v1/events/${investigatingEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'refund-own-investigating-block', body: {
          expected_version: investigatingJoined.body.version, confirmed: true, reason: '返金調査中',
        },
      })).body.code, 'PARTICIPATION_NOT_SETTLED');
      assert.equal((await owner.query('SELECT status FROM public.memberships WHERE id=$1',
        [investigatingJoined.body.participation_id])).rows[0].status, 'ACTIVE');

      const otherEvent = await event();
      const otherJoined = await join(otherEvent, attendee, 'refund-other-attendee-join');
      await join(otherEvent, other, 'refund-other-owner-join');
      await seedCharge(owner, otherEvent, organizer.id, other.id, '100');
      const otherPayment = await seedAmountPayment(owner, otherEvent, organizer.id, other.id, '100');
      await seedPurchaseRefund(owner, otherEvent, organizer.id, otherPayment.shopId, otherPayment.transactionId, 'INVESTIGATING');
      assert.equal((await call(`/v1/events/${otherEvent}/participations/me`, attendee, 200, {
        method: 'DELETE', key: 'refund-other-does-not-block', body: {
          expected_version: otherJoined.body.version, confirmed: true, reason: '他人の返金は対象外',
        },
      })).body.status, 'LEFT');

      const resolvedEvent = await event();
      const resolvedJoined = await join(resolvedEvent, attendee, 'refund-resolved-join');
      await seedCharge(owner, resolvedEvent, organizer.id, attendee.id, '100');
      const resolvedPayment = await seedAmountPayment(owner, resolvedEvent, organizer.id, attendee.id, '100');
      await seedPurchaseRefund(owner, resolvedEvent, organizer.id, resolvedPayment.shopId, resolvedPayment.transactionId, 'REJECTED');
      assert.equal((await call(`/v1/events/${resolvedEvent}/participations/me`, attendee, 200, {
        method: 'DELETE', key: 'refund-resolved-does-not-block', body: {
          expected_version: resolvedJoined.body.version, confirmed: true, reason: '返金拒否済み',
        },
      })).body.status, 'LEFT');
    });

    await t.test('leaving blocks correction cash-return and correction investigation only for the affected participant', async () => {
      const pendingEvent = await event();
      const pendingJoined = await join(pendingEvent, attendee, 'correction-pending-join');
      const pendingCharge = await seedCharge(owner, pendingEvent, organizer.id, attendee.id, '100');
      await seedAmountPayment(owner, pendingEvent, organizer.id, attendee.id, '100');
      await seedChargeCorrection(owner, pendingEvent, organizer.id, attendee.id, pendingCharge, 'PENDING_RETURN');
      const pending = await call(`/v1/events/${pendingEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'correction-pending-block', body: {
          expected_version: pendingJoined.body.version, confirmed: true, reason: '現金返却待ち',
        },
      });
      assert.equal(pending.body.code, 'PARTICIPATION_NOT_SETTLED');

      const investigationEvent = await event();
      const investigationJoined = await join(investigationEvent, attendee, 'correction-case-join');
      const investigationCharge = await seedCharge(owner, investigationEvent, organizer.id, attendee.id, '100');
      await seedAmountPayment(owner, investigationEvent, organizer.id, attendee.id, '100');
      await seedChargeCorrection(owner, investigationEvent, organizer.id, attendee.id, investigationCharge,
        'RETURNED', 'INVESTIGATING');
      assert.equal((await call(`/v1/events/${investigationEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'correction-case-block', body: {
          expected_version: investigationJoined.body.version, confirmed: true, reason: '訂正の調査中',
        },
      })).body.code, 'PARTICIPATION_NOT_SETTLED');

      const returnedEvent = await event();
      const returnedJoined = await join(returnedEvent, attendee, 'correction-returned-join');
      const returnedCharge = await seedCharge(owner, returnedEvent, organizer.id, attendee.id, '100');
      await seedAmountPayment(owner, returnedEvent, organizer.id, attendee.id, '100');
      await seedChargeCorrection(owner, returnedEvent, organizer.id, attendee.id, returnedCharge, 'RETURNED');
      assert.equal((await call(`/v1/events/${returnedEvent}/participations/me`, attendee, 200, {
        method: 'DELETE', key: 'correction-returned-does-not-block', body: {
          expected_version: returnedJoined.body.version, confirmed: true, reason: '現金返却済み',
        },
      })).body.status, 'LEFT');

      const otherEvent = await event();
      const selfJoined = await join(otherEvent, attendee, 'correction-other-member-join');
      await join(otherEvent, other, 'correction-other-owner-join');
      const otherCharge = await seedCharge(owner, otherEvent, organizer.id, other.id, '100');
      await seedAmountPayment(owner, otherEvent, organizer.id, other.id, '100');
      await seedChargeCorrection(owner, otherEvent, organizer.id, other.id, otherCharge,
        'PENDING_RETURN', 'INVESTIGATING');
      assert.equal((await call(`/v1/events/${otherEvent}/participations/me`, attendee, 200, {
        method: 'DELETE', key: 'correction-other-does-not-block', body: {
          expected_version: selfJoined.body.version, confirmed: true, reason: '他人の現金訂正は対象外',
        },
      })).body.status, 'LEFT');
    });

    await t.test('leaving preserves history and blocks balances, holds, incomplete orders, unresolved cases, and active staff', async () => {
      const leaveEvent = await event();
      const joined = await join(leaveEvent, attendee, 'leave-join');
      const leavePath = `/v1/events/${leaveEvent}/participations/me`;
      const body = { expected_version: '1', confirmed: true, reason: '参加を終了します' };
      await call(leavePath, attendee, 422, { method: 'DELETE', key: 'leave-nul-reason', body: {
        ...body, reason: '退出理由\0の不正値',
      } });
      await call(leavePath, attendee, 422, { method: 'DELETE', key: 'leave-blank-reason', body: {
        ...body, reason: '　 \t',
      } });
      assert.equal((await owner.query('SELECT status FROM public.memberships WHERE id=$1', [joined.body.participation_id])).rows[0].status, 'ACTIVE');
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM public.audit WHERE event_id=$1 AND action='leaveEvent'", [leaveEvent])).rows[0].count, 0);
      const left = await call(leavePath, attendee, 200, { method: 'DELETE', key: 'leave-once', body });
      assert.equal(left.body.status, 'LEFT');
      assert.equal((await call(leavePath, attendee, 200, { method: 'DELETE', key: 'leave-once', body })).body.status, 'LEFT');
      const leaveResult = await call(`/v1/events/${leaveEvent}/transaction-results`, attendee, 200, {
        key: 'leave-once', query: '?operation=leaveEvent',
      });
      assert.equal(leaveResult.body.status, 'SUCCEEDED');
      assert.equal(leaveResult.body.resource.resource_id, joined.body.participation_id);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.wallets WHERE event_id=$1 AND account_id=$2', [leaveEvent, attendee.id])).rows[0].count, 1);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.memberships WHERE id=$1 AND status=\'LEFT\'', [joined.body.participation_id])).rows[0].count, 1);
      assert.equal((await call('/v1/events/' + leaveEvent + '/participations', attendee, 422, {
        method: 'POST', key: 'leave-rejoin',
        body: { terms_version: '1', accepted: true },
      })).body.code, 'VALIDATION_ERROR');

      const balanceEvent = await event();
      await join(balanceEvent, attendee, 'balance-join');
      await seedCharge(owner, balanceEvent, organizer.id, attendee.id, '100');
      const balanceBlocked = await call(`/v1/events/${balanceEvent}/participations/me`, attendee, 409, {
        method: 'DELETE', key: 'balance-block', body,
      });
      assert.equal(balanceBlocked.body.code, 'PARTICIPATION_NOT_SETTLED');
      assert.equal((await call(`/v1/events/${balanceEvent}/transaction-results`, attendee, 200, {
        key: 'balance-block', query: '?operation=leaveEvent',
      })).body.status, 'REJECTED');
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
