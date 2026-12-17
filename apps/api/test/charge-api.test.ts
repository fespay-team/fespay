import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { createBusinessSessionFixture } from './business-session-fixture.js';
import { createApp } from '../src/app.js';
import { createChargeApi } from '../src/charge-api.js';
import { clientRevisions } from '../src/client-policy.js';
import { createWalletApi } from '../src/wallet-api.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { ApiError } from '../src/http-input.js';
import { csrf, tokenCodec } from '../src/auth-tokens.js';
import { financialSettings, insertFinancialPolicy } from './financial-policy-fixture.js';
import { startDatabase } from './database.js';

test('charge preparation, completion and cancellation preserve ledger atomicity and idempotency', { timeout: 120000 }, async (t) => {
  const db = await startDatabase();
  const owner = new Pool({ connectionString: db.adminUrl });
  const pool = new Pool({ connectionString: db.appUrl });
  const config = readConfig({
    DATABASE_URL: db.appUrl,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    APP_ORIGIN: 'https://fespay.test',
  });
  const codec = tokenCodec(config.secret);
  const eventId = randomUUID();
  const eventOwnerId = randomUUID();
  const operatorId = randomUUID();
  const targetId = randomUUID();
  const walletId = randomUUID();
  const grantId = randomUUID();
  const sessionId = (id: string) => 'charge-test-session-' + id;
  const operator = { privateId: sessionId(operatorId), userId: 'operator-user', accountId: operatorId, publicId: randomUUID(), now: Date.now(), created: new Date(), expires: Date.now() + 3600000, absolute: Date.now() + 3600000, account: { account_id: operatorId, display_name: 'Operator', email: 'operator@example.test', email_verified: true, status: 'ACTIVE', version: '1' }, mfaExpires: Date.now() + 3600000, privilegedMfa: null };
  let fixedDatabaseTime: string | undefined;
  let useShortLockTimeout = false;
  const requestIds = new WeakMap<Request, string>();
  const api = createApp(async () => {}, createChargeApi({
    config,
    codec,
    withActor: async <T>(_headers: Headers, action: (client: import('pg').PoolClient, actor: typeof operator) => Promise<T>) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (useShortLockTimeout) await client.query("SET LOCAL lock_timeout = '100ms'");
        if (fixedDatabaseTime) {
          await client.query(
            `SELECT set_config('search_path','charge_test_clock,pg_catalog,public',true),
                    set_config('charge_test.fixed_time',$1,true)`,
            [fixedDatabaseTime],
          );
        }
        const privateId = sessionId(operator.accountId);
        const context = (await client.query('SELECT id FROM public.auth_contexts WHERE auth_session_ref=$1 FOR UPDATE', [privateId])).rows[0];
        const result = await action(client, { ...operator, privateId, publicId: context.id, now: Date.now() });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        // Match the production session boundary for the real lock error injected below.
        if (useShortLockTimeout && error instanceof Error && 'code' in error && error.code === '55P03')
          throw new ApiError('DB_UNAVAILABLE', 503, true, { cause: error });
        throw error;
      } finally { client.release(); }
    },
    sessionCookie: () => 'fespay_session=test',
    requestId: (request) => requestIds.get(request) ?? 'charge-test-request',
  }));
  const call = async (method: string, path: string, body?: object, extra: Record<string, string | undefined> = {}) => {
    const headers: Record<string, string> = {
      origin: config.origin,
      'content-type': 'application/json',
      'X-CSRF-Token': csrf(codec, 'session:' + sessionId(operator.accountId), Date.now() + 3600000),
      ...(body ? { 'Idempotency-Key': 'charge-key-0001' } : {}),
      ...(body && !Object.prototype.hasOwnProperty.call(extra, 'X-FesPay-Client-Revision')
        ? { 'X-FesPay-Client-Revision': '1' }
        : {}),
      ...Object.fromEntries(Object.entries(extra).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    };
    const request = new Request(config.origin + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    requestIds.set(request, randomUUID());
    const response = await api.fetch(request);
    return { response, data: await response.json() as Record<string, any> };
  };
  const seedToken = async (expiresAt: Date | string = new Date(Date.now() + 60000), subjectId: string = targetId) => {
    const raw = randomBytes(32).toString('base64url');
    await owner.query(
      `INSERT INTO public.tokens(id,event_id,purpose,subject_account_id,token_hash,expires_at)
       VALUES($1,$2,'RECEPTION',$3,$4,$5)`,
      [randomUUID(), eventId, subjectId, createHash('sha256').update(raw).digest(), expiresAt],
    );
    return raw;
  };
  const setFinancialSettings = async (settings: object) => owner.query(
    `WITH policy AS (
       INSERT INTO public.event_financial_policy_versions(event_id,version,conditions,recorded_by,reason)
       SELECT event_id,financial_policy_version+1,public.financial_policy_snapshot($2::jsonb),$3,'試験条件の更新'
         FROM public.event_settings WHERE event_id=$1 RETURNING version
     )
     UPDATE public.event_settings SET settings=$2::jsonb,financial_policy_version=(SELECT version FROM policy)
      WHERE event_id=$1`, [eventId, JSON.stringify(settings), eventOwnerId],
  );
  const seedBusinessSession = (accountId: string) => owner.query(
    `INSERT INTO public.auth_contexts(id,account_id,auth_session_ref,business_mfa_verified_at,last_business_activity_at)
     VALUES($1,$2,$3,now()-interval '1 hour',now()-interval '20 minutes')`,
    [randomUUID(), accountId, sessionId(accountId)],
  );
  const businessActivity = async () => (await owner.query(
    'SELECT version::text,business_mfa_verified_at,last_business_activity_at FROM public.auth_contexts WHERE auth_session_ref=$1',
    [sessionId(operator.accountId)],
  )).rows[0];
  try {
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    const now = new Date();
    const eventStart = new Date(now.getTime() - 86400000);
    const eventEnd = new Date(now.getTime() + 86400000);
    await owner.query('INSERT INTO public.accounts(id) VALUES($1),($2),($3)', [operatorId, targetId, eventOwnerId]);
    await seedBusinessSession(operatorId);
    await seedBusinessSession(eventOwnerId);
    await owner.query(
      `INSERT INTO public.account_profiles(id,account_id,email,display_name,email_verified_at) VALUES
       ($1,$2,'operator@example.test','Operator',now()),($3,$4,'target@example.test','Target',now())`,
      [randomUUID(), operatorId, randomUUID(), targetId],
    );
    await owner.query(
      'INSERT INTO public.events(id,owner_account_id,name,lifecycle,starts_at,ends_at) VALUES($1,$2,$3,$4,$5,$6)',
      [eventId, eventOwnerId, 'Charge test', 'RUNNING', eventStart, eventEnd],
    );
    await owner.query(
      'INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by) VALUES($1,$2,1,$3,$4,$5)',
      [randomUUID(), eventId, '{}', eventStart, eventOwnerId],
    );
    const settings = financialSettings({
      starts_at: new Date(now.getTime() - 3600000).toISOString(),
      ends_at: new Date(now.getTime() + 3600000).toISOString(),
    });
    await insertFinancialPolicy(owner, eventId, eventOwnerId, 1, settings);
    await owner.query(
      'INSERT INTO public.event_settings(id,event_id,policy_version,settings,financial_policy_version) VALUES($1,$2,1,$3,1)',
      [randomUUID(), eventId, JSON.stringify(settings)],
    );
    await owner.query(
      'INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at) VALUES($1,$2,$3,$4,1,$5)',
      [randomUUID(), eventId, targetId, 'ACTIVE', eventStart],
    );
    await owner.query('INSERT INTO public.wallets(id,event_id,account_id) VALUES($1,$2,$3)', [walletId, eventId, targetId]);
    await owner.query(
      'INSERT INTO public.grants(id,event_id,account_id,role,active,granted_by) VALUES($1,$2,$3,$4,true,$5)',
      [grantId, eventId, operatorId, 'EVENT_OPERATOR', eventOwnerId],
    );
    await owner.query(
      'INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,permission) VALUES($1,$2,$3,$4,$5)',
      [randomUUID(), eventId, grantId, operatorId, 'CHARGE'],
    );
    await owner.query('INSERT INTO public.service_control(id,status) VALUES($1,$2)', [randomUUID(), 'ENABLED']);

    await t.test('PREPARED consumes the short-lived identity token but does not move the wallet; same-key retry returns one resource', async () => {
      const raw = await seedToken();
      const body = { identity_token: raw, amount: '1500' };
      const previousActivity = await businessActivity();
      const first = await call('POST', `/v1/events/${eventId}/charges`, body);
      assert.equal(first.response.status, 201);
      assert.equal(first.data.status, 'PREPARED');
      assert.equal(first.data.amount, '1500');
      assert.equal(first.data.target.display_name, 'Target');
      assert.equal((await owner.query('SELECT available_amount::text FROM public.wallets WHERE id=$1', [walletId])).rows[0].available_amount, '0');
      const retry = await call('POST', `/v1/events/${eventId}/charges`, body);
      assert.equal(retry.response.status, 201);
      assert.equal(retry.data.charge_id, first.data.charge_id);
      const activity = await businessActivity();
      assert.equal(BigInt(activity.version), BigInt(previousActivity.version) + 1n);
      assert.ok(activity.last_business_activity_at > previousActivity.last_business_activity_at);
      assert.deepEqual(activity.business_mfa_verified_at, previousActivity.business_mfa_verified_at);
      assert.equal(Number((await owner.query("SELECT count(*) FROM public.cash_operations WHERE event_id=$1 AND type='CHARGE'", [eventId])).rows[0].count), 1);
      const different = await call('POST', `/v1/events/${eventId}/charges`, { ...body, amount: '1600' });
      assert.equal(different.response.status, 409);
      assert.equal(different.data.code, 'IDEMPOTENCY_CONFLICT');
      const consumedAgain = await call('POST', `/v1/events/${eventId}/charges`, body, { 'Idempotency-Key': 'prepare-other-key' });
      assert.equal(consumedAgain.response.status, 409);
      assert.equal(consumedAgain.data.code, 'TOKEN_CONSUMED');
      assert.ok(!JSON.stringify(first.data).includes(raw));
    });

    await t.test('the original idempotency key can recover a prepared charge result', async () => {
      const raw = await seedToken();
      const key = `recover-charge-${randomUUID()}`;
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '700' }, {
        'Idempotency-Key': key,
      });
      assert.equal(prepared.response.status, 201);

      const recovered = await call('GET', `/v1/events/${eventId}/transaction-results?operation=prepareCharge`, undefined, {
        'Idempotency-Key': key,
      });
      assert.equal(recovered.response.status, 200);
      assert.equal(recovered.data.status, 'SUCCEEDED');
      assert.equal(recovered.data.resource.resource_type, 'charge');
      assert.equal(recovered.data.resource.resource_id, prepared.data.charge_id);
      assert.equal(recovered.data.resource.status, 'PREPARED');

      const unknown = await call('GET', `/v1/events/${eventId}/transaction-results?operation=prepareCharge`, undefined, {
        'Idempotency-Key': `unknown-${randomUUID()}`,
      });
      assert.equal(unknown.response.status, 200);
      assert.equal(unknown.data.status, 'UNKNOWN');
    });

    await t.test('INVESTIGATING charge list items include their cash case id', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '600' }, {
        'Idempotency-Key': `investigating-charge-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      const caseId = randomUUID();
      await owner.query(
        "UPDATE public.cash_operations SET status='INVESTIGATING',reason='Integration test investigation' WHERE id=$1",
        [chargeId],
      );
      await owner.query(
        `INSERT INTO public.cash_cases(id,event_id,source_type,cash_operation_id,status,cash_fact,db_outcome,reason)
         VALUES($1,$2,'CHARGE',$3,'INVESTIGATING','UNKNOWN','UNKNOWN','Integration test investigation')`,
        [caseId, eventId, chargeId],
      );

      const listed = await call('GET', `/v1/events/${eventId}/charges?scope=EVENT&status=INVESTIGATING`);
      assert.equal(listed.response.status, 200);
      const item = listed.data.items.find((candidate: Record<string, any>) => candidate.charge_id === chargeId);
      assert.ok(item);
      assert.equal(item.case_id, caseId);
    });

    await t.test('same-key successful replay bypasses minimum revision for an older revision', async () => {
      const raw = await seedToken();
      const body = { identity_token: raw, amount: '375' };
      const key = `replay-old-${randomUUID()}`;
      const first = await call('POST', `/v1/events/${eventId}/charges`, body, {
        'Idempotency-Key': key,
        'X-FesPay-Client-Revision': '1',
      });
      assert.equal(first.response.status, 201);

      const retry = await call('POST', `/v1/events/${eventId}/charges`, body, {
        'Idempotency-Key': key,
        'X-FesPay-Client-Revision': '0',
      });
      assert.equal(retry.response.status, 201);
      assert.equal(retry.data.charge_id, first.data.charge_id);
      assert.equal(retry.data.status, first.data.status);
      const malformedRevision = await call('POST', `/v1/events/${eventId}/charges`, body, {
        'Idempotency-Key': key,
        'X-FesPay-Client-Revision': 'malformed',
      });
      assert.equal(malformedRevision.response.status, 422);
    });

    await t.test('same-key successful replay bypasses minimum revision when the header is absent', async () => {
      const raw = await seedToken();
      const body = { identity_token: raw, amount: '425' };
      const key = `replay-no-revision-${randomUUID()}`;
      const first = await call('POST', `/v1/events/${eventId}/charges`, body, {
        'Idempotency-Key': key,
        'X-FesPay-Client-Revision': '1',
      });
      assert.equal(first.response.status, 201);

      const retry = await call('POST', `/v1/events/${eventId}/charges`, body, {
        'Idempotency-Key': key,
        'X-FesPay-Client-Revision': undefined,
      });
      assert.equal(retry.response.status, 201);
      assert.equal(retry.data.charge_id, first.data.charge_id);
      assert.equal(retry.data.status, first.data.status);
    });

    await t.test('a raised minimum revision blocks new charges but allows successful same-key replays', async (subtest) => {
      // Keep current and minimum distinct so a client at the write boundary can still prepare a charge.
      const revisions: Readonly<Record<keyof typeof clientRevisions, number>> = clientRevisions;
      subtest.mock.property(revisions, 'current_revision', 3);
      subtest.mock.property(revisions, 'minimum_write_revision', 2);

      const body = { identity_token: await seedToken(), amount: '377' };
      const key = `raised-minimum-${randomUUID()}`;
      const prepare = (revision: string) => call('POST', `/v1/events/${eventId}/charges`, body, {
        'Idempotency-Key': key,
        'X-FesPay-Client-Revision': revision,
      });
      const chargeCount = async () => (await owner.query(
        "SELECT count(*)::int AS count FROM public.cash_operations WHERE event_id=$1 AND type='CHARGE'", [eventId],
      )).rows[0].count;
      const before = await chargeCount();

      for (const revision of ['1', '0']) {
        const rejected = await prepare(revision);
        assert.equal(rejected.response.status, 409);
        assert.equal(rejected.data.code, 'CLIENT_UPDATE_REQUIRED');
        assert.equal(rejected.response.headers.get('X-FesPay-Contract-Revision'), '3');
        assert.equal(rejected.response.headers.get('X-FesPay-Min-Write-Revision'), '2');
        assert.deepEqual(rejected.data.update_hint, {
          current_revision: 3,
          minimum_write_revision: 2,
          policy_path: '/v1/client-policy',
        });
      }
      assert.equal(await chargeCount(), before);
      assert.equal((await owner.query(
        "SELECT 1 FROM public.idempotency_keys WHERE event_id=$1 AND operation='prepareCharge' AND key=$2",
        [eventId, key],
      )).rowCount, 0);

      const first = await prepare('2');
      assert.equal(first.response.status, 201);
      assert.equal(first.data.status, 'PREPARED');
      const replay = await prepare('1');
      assert.equal(replay.response.status, 201);
      assert.equal(replay.data.charge_id, first.data.charge_id);
      assert.equal(replay.data.status, first.data.status);
      assert.equal(await chargeCount(), before + 1);
    });

    await t.test('new charge with an old client revision still requires an update', async () => {
      const key = `new-charge-old-revision-${randomUUID()}`;
      const result = await call('POST', `/v1/events/${eventId}/charges`, {
        identity_token: randomBytes(32).toString('base64url'),
        amount: '500',
      }, {
        'Idempotency-Key': key,
        'X-FesPay-Client-Revision': '0',
      });
      assert.equal(result.response.status, 409);
      assert.equal(result.data.code, 'CLIENT_UPDATE_REQUIRED');
      assert.deepEqual(result.data.update_hint, {
        minimum_write_revision: 1,
        current_revision: 1,
        policy_path: '/v1/client-policy',
      });
      assert.equal(Number((await owner.query(
        "SELECT count(*) FROM public.idempotency_keys WHERE event_id=$1 AND operation='prepareCharge' AND key=$2",
        [eventId, key],
      )).rows[0].count), 0);
    });

    await t.test('new charge without a client revision still requires an update', async () => {
      const key = `new-charge-no-revision-${randomUUID()}`;
      const result = await call('POST', `/v1/events/${eventId}/charges`, {
        identity_token: randomBytes(32).toString('base64url'),
        amount: '500',
      }, {
        'Idempotency-Key': key,
        'X-FesPay-Client-Revision': undefined,
      });
      assert.equal(result.response.status, 409);
      assert.equal(result.data.code, 'CLIENT_UPDATE_REQUIRED');
      assert.equal(Number((await owner.query(
        "SELECT count(*) FROM public.idempotency_keys WHERE event_id=$1 AND operation='prepareCharge' AND key=$2",
        [eventId, key],
      )).rows[0].count), 0);
    });

    await t.test('complete posts wallet, transaction, ledger, audit and outbox atomically and replays without a second credit', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '900' }, { 'Idempotency-Key': 'prepare-key-0002' });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      const body = { expected_version: prepared.data.version, amount: '900', cash_received_confirmed: true };
      await setFinancialSettings({ ...settings, cash_refund_location: '変更後の受付' });
      const beforeComplete = await businessActivity();
      const racing = await Promise.all([
        call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, body, { 'Idempotency-Key': 'complete-key-0002' }),
        call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, body, { 'Idempotency-Key': 'complete-key-0002' }),
      ]);
      assert.deepEqual(racing.map((item) => item.response.status), [200, 200]);
      const completed = racing[0];
      assert.equal(completed.data.status, 'SUCCEEDED');
      assert.equal((await owner.query('SELECT available_amount::text FROM public.wallets WHERE id=$1', [walletId])).rows[0].available_amount, '900');
      assert.equal(Number((await owner.query('SELECT count(*) FROM public.ledger_entries WHERE transaction_id=$1', [completed.data.transaction_id])).rows[0].count), 2);
      assert.equal(Number((await owner.query("SELECT count(*) FROM public.transactions WHERE origin_kind='CHARGE' AND origin_id=$1", [chargeId])).rows[0].count), 1);
      assert.equal(Number((await owner.query("SELECT count(*) FROM public.outbox WHERE aggregate_id=$1 AND event_type='CHARGE_SUCCEEDED'", [chargeId])).rows[0].count), 1);
      const applied = await owner.query(
        `SELECT t.financial_policy_version::text AS version,p.conditions->>'cash_refund_location' AS location
           FROM public.transactions t JOIN public.event_financial_policy_versions p
             ON p.event_id=t.event_id AND p.version=t.financial_policy_version WHERE t.id=$1`, [completed.data.transaction_id]);
      assert.deepEqual(applied.rows, [{ version: '2', location: '変更後の受付' }]);
      const retry = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, body, { 'Idempotency-Key': 'complete-key-0002' });
      assert.equal(retry.response.status, 200);
      assert.equal(retry.data.transaction_id, completed.data.transaction_id);
      assert.equal((await owner.query('SELECT available_amount::text FROM public.wallets WHERE id=$1', [walletId])).rows[0].available_amount, '900');
      const recovered = await call('GET', `/v1/events/${eventId}/transaction-results?operation=completeCharge`, undefined, {
        'Idempotency-Key': 'complete-key-0002',
      });
      assert.equal(recovered.response.status, 200);
      assert.equal(recovered.data.status, 'SUCCEEDED');
      assert.equal(recovered.data.transaction.transaction_id, completed.data.transaction_id);
      const original = await call('GET', `/v1/events/${eventId}/transaction-results?operation=prepareCharge`, undefined, {
        'Idempotency-Key': 'prepare-key-0002',
      });
      assert.equal(original.response.status, 200);
      assert.deepEqual(original.data.resource, {
        resource_type: 'charge', resource_id: chargeId, query_path: `/v1/events/${eventId}/charges/${chargeId}`,
        version: completed.data.version, status: 'SUCCEEDED',
      });
      assert.equal(original.data.transaction, undefined);
      const activity = await businessActivity();
      assert.equal(BigInt(activity.version), BigInt(beforeComplete.version) + 1n);
      assert.deepEqual(activity.business_mfa_verified_at, beforeComplete.business_mfa_verified_at);
    });

    await t.test('cancellation requires a PREPARED version and never changes the wallet', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '500' }, { 'Idempotency-Key': 'prepare-key-0003' });
      const beforeCancel = await businessActivity();
      const cancelled = await call('POST', `/v1/events/${eventId}/charges/${prepared.data.charge_id}/cancel`, {
        expected_version: prepared.data.version,
        cash_not_received_confirmed: true,
        reason: '現金未受領を確認',
      }, { 'Idempotency-Key': 'cancel-key-0003' });
      assert.equal(cancelled.response.status, 200);
      assert.equal(cancelled.data.status, 'CANCELLED');
      assert.equal(BigInt((await businessActivity()).version), BigInt(beforeCancel.version) + 1n);
      assert.equal((await owner.query('SELECT available_amount::text FROM public.wallets WHERE id=$1', [walletId])).rows[0].available_amount, '900');
    });

    await t.test('CORRECT_CASH permission can cancel another operator\'s unreceived charge without changing wallet or ledger', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '425' }, {
        'Idempotency-Key': `prepare-correction-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);

      const correctionAccountId = randomUUID();
      const correctionGrantId = randomUUID();
      await owner.query('INSERT INTO public.accounts(id) VALUES($1)', [correctionAccountId]);
      await seedBusinessSession(correctionAccountId);
      await owner.query(
        'INSERT INTO public.grants(id,event_id,account_id,role,active,granted_by) VALUES($1,$2,$3,$4,true,$5)',
        [correctionGrantId, eventId, correctionAccountId, 'EVENT_OPERATOR', eventOwnerId],
      );
      await owner.query(
        `INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,permission) VALUES
         ($1,$2,$3,$4,'CORRECT_CASH')`,
        [randomUUID(), eventId, correctionGrantId, correctionAccountId],
      );

      const before = (await owner.query(
        `SELECT w.available_amount::text AS available_amount,w.version::text AS wallet_version,
                (SELECT count(*)::text FROM public.ledger_entries le WHERE le.wallet_id=w.id) AS ledger_count,
                (SELECT count(*)::text FROM public.transactions tx WHERE tx.event_id=w.event_id) AS transaction_count
           FROM public.wallets w WHERE w.id=$1`,
        [walletId],
      )).rows[0];
      const previousAccountId = operator.accountId;
      const previousPublicAccountId = operator.account.account_id;
      let cancelled: Awaited<ReturnType<typeof call>> | undefined;
      try {
        operator.accountId = correctionAccountId;
        operator.account.account_id = correctionAccountId;
        const headers = { 'Idempotency-Key': `cancel-correction-${randomUUID()}` };
        const path = `/v1/events/${eventId}/charges/${prepared.data.charge_id}/cancel`;
        const body = { expected_version: prepared.data.version, cash_not_received_confirmed: true, reason: '現金未受領を確認' };
        cancelled = await call('POST', path, body, headers);
        assert.equal((await call('POST', path, body, headers)).response.status, 200);
        const result = await call('GET', `/v1/events/${eventId}/transaction-results?operation=cancelUnreceivedCharge`, undefined, headers);
        assert.equal(result.data.resource.resource_id, prepared.data.charge_id);
      } finally {
        operator.accountId = previousAccountId;
        operator.account.account_id = previousPublicAccountId;
      }

      assert.ok(cancelled);
      assert.equal(cancelled.response.status, 200);
      assert.equal(cancelled.data.status, 'CANCELLED');
      const stored = (await owner.query(
        'SELECT status,cash_not_delivered_confirmed FROM public.cash_operations WHERE id=$1',
        [prepared.data.charge_id],
      )).rows[0];
      assert.deepEqual(stored, { status: 'CANCELLED', cash_not_delivered_confirmed: true });
      const after = (await owner.query(
        `SELECT w.available_amount::text AS available_amount,w.version::text AS wallet_version,
                (SELECT count(*)::text FROM public.ledger_entries le WHERE le.wallet_id=w.id) AS ledger_count,
                (SELECT count(*)::text FROM public.transactions tx WHERE tx.event_id=w.event_id) AS transaction_count
           FROM public.wallets w WHERE w.id=$1`,
        [walletId],
      )).rows[0];
      assert.deepEqual(after, before);
    });

    await t.test('an event owner without a grant can cancel their own preparation', async () => {
      operator.accountId = eventOwnerId;
      operator.account.account_id = eventOwnerId;
      try {
        const preparation = await call('POST', `/v1/events/${eventId}/charges`,
          { identity_token: await seedToken(), amount: '250' }, { 'Idempotency-Key': randomUUID() });
        assert.equal(preparation.response.status, 201);
        const cancelled = await call('POST', `/v1/events/${eventId}/charges/${preparation.data.charge_id}/cancel`, {
          expected_version: preparation.data.version, cash_not_received_confirmed: true, reason: '未受領',
        }, { 'Idempotency-Key': randomUUID() });
        assert.equal(cancelled.response.status, 200);
        assert.equal(cancelled.data.status, 'CANCELLED');
      } finally {
        operator.accountId = operatorId;
        operator.account.account_id = operatorId;
      }
    });

    await t.test('a different event operator cannot complete an assigned charge', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '275' }, {
        'Idempotency-Key': `assigned-charge-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const previousAccountId = operator.accountId;
      const previousPublicAccountId = operator.account.account_id;
      try {
        operator.accountId = eventOwnerId;
        operator.account.account_id = eventOwnerId;
        const denied = await call('POST', `/v1/events/${eventId}/charges/${prepared.data.charge_id}/complete`, {
          expected_version: prepared.data.version,
          amount: '275',
          cash_received_confirmed: true,
        }, { 'Idempotency-Key': `wrong-operator-${randomUUID()}` });
        assert.equal(denied.response.status, 403);
        assert.equal((await owner.query('SELECT status FROM public.cash_operations WHERE id=$1', [prepared.data.charge_id])).rows[0].status, 'PREPARED');
      } finally {
        operator.accountId = previousAccountId;
        operator.account.account_id = previousPublicAccountId;
      }
    });

    await t.test('a suspended actor cannot start a new charge', async () => {
      const raw = await seedToken();
      const previousStatus = operator.account.status;
      try {
        operator.account.status = 'LOCKED';
        const denied = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '325' }, {
          'Idempotency-Key': `suspended-operator-${randomUUID()}`,
        });
        assert.equal(denied.response.status, 403);
        assert.equal(Number((await owner.query(
          "SELECT count(*) FROM public.cash_operations WHERE event_id=$1 AND type='CHARGE' AND amount=325",
          [eventId],
        )).rows[0].count), 0);
      } finally {
        operator.account.status = previousStatus;
      }
    });

    await t.test('a ledger failure rolls back the cash operation, wallet, transaction and idempotency row', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '250' }, { 'Idempotency-Key': 'prepare-key-rollback' });
      const chargeId = prepared.data.charge_id as string;
      const body = { expected_version: prepared.data.version, amount: '250', cash_received_confirmed: true };
      await owner.query(`CREATE FUNCTION public.reject_charge_ledger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test ledger failure'; END $$`);
      await owner.query(`CREATE TRIGGER reject_charge_ledger BEFORE INSERT ON public.ledger_entries FOR EACH ROW WHEN (NEW.account_code='EVENT_CASH') EXECUTE FUNCTION public.reject_charge_ledger()`);
      try {
        const failed = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, body, { 'Idempotency-Key': 'complete-key-rollback' });
        assert.equal(failed.response.status, 500);
        assert.equal((await owner.query('SELECT available_amount::text FROM public.wallets WHERE id=$1', [walletId])).rows[0].available_amount, '900');
        assert.equal((await owner.query('SELECT status FROM public.cash_operations WHERE id=$1', [chargeId])).rows[0].status, 'PREPARED');
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.transactions WHERE origin_id=$1", [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.idempotency_keys WHERE event_id=$1 AND operation='completeCharge' AND key='complete-key-rollback'", [eventId])).rows[0].count), 0);
      } finally {
        await owner.query('DROP TRIGGER reject_charge_ledger ON public.ledger_entries');
        await owner.query('DROP FUNCTION public.reject_charge_ledger()');
      }
      const retried = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, body, { 'Idempotency-Key': 'complete-key-rollback' });
      assert.equal(retried.response.status, 200);
      assert.deepEqual((await owner.query(
        'SELECT financial_policy_version::text FROM public.transactions WHERE origin_id=$1', [chargeId],
      )).rows, [{ financial_policy_version: '2' }]);
    });

    await t.test('expired identity tokens and missing current grant fail without creating a charge', async () => {
      const expired = await seedToken(new Date(Date.now() - 1000));
      const chargesBefore = Number((await owner.query(
        "SELECT count(*) FROM public.cash_operations WHERE event_id=$1 AND type='CHARGE'",
        [eventId],
      )).rows[0].count);
      const result = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: expired, amount: '500' }, { 'Idempotency-Key': 'expired-key-0004' });
      assert.equal(result.response.status, 409);
      assert.equal(result.data.code, 'TOKEN_EXPIRED');
      const chargesAfter = Number((await owner.query(
        "SELECT count(*) FROM public.cash_operations WHERE event_id=$1 AND type='CHARGE'",
        [eventId],
      )).rows[0].count);
      assert.equal(chargesAfter, chargesBefore);
      await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [grantId]);
      const unauthorized = await call('GET', `/v1/events/${eventId}/charges?scope=EVENT`);
      assert.equal(unauthorized.response.status, 403);
      await owner.query('UPDATE public.grants SET active=true WHERE id=$1', [grantId]);
    });

    const chargeQueryPath = (chargeId: string) => `/v1/events/${eventId}/charges/${chargeId}`;
    const assertInvestigationConflict = (result: Awaited<ReturnType<typeof call>>, chargeId: string) => {
      assert.equal(result.response.status, 409);
      assert.equal(result.data.code, 'INVALID_STATE');
      assert.equal(result.data.retryable, false);
      assert.equal(result.data.message, '現在チャージを受け付けていません。現金調査を確認してください。');
      assert.deepEqual(result.data.current_state_or_query, {
        resource_id: chargeId,
        status: 'INVESTIGATING',
        query_path: chargeQueryPath(chargeId),
      });
    };
    const moneyState = async () => (await owner.query(
      `SELECT available_amount::text,held_amount::text,refund_only_amount::text,version::text,
              (SELECT count(*)::int FROM public.transactions WHERE event_id=$2) AS transactions,
              (SELECT count(*)::int FROM public.ledger_entries WHERE event_id=$2) AS ledger_entries
         FROM public.wallets WHERE id=$1`,
      [walletId, eventId],
    )).rows[0];
    const snapshot = async () => ({
      money: await moneyState(),
      activity: await businessActivity(),
      rows: await Promise.all(
        ['idempotency_keys', 'cash_operations', 'cash_cases', 'transactions', 'ledger_entries', 'audit', 'outbox']
          .map(async (table) => (await owner.query(`SELECT * FROM public.${table} ORDER BY id`)).rows),
      ),
    });
    const assertError = (result: Awaited<ReturnType<typeof call>>, status: number, code: string, hiddenIds: string[]) => {
      assert.equal(result.response.status, status);
      assert.equal(result.data.code, code);
      assert.equal(result.data.current_state_or_query, undefined);
      for (const id of hiddenIds) assert.equal(JSON.stringify(result.data).includes(id), false);
    };
    await t.test('new preparations hide QR state until both grant and MFA checks pass', async () => {
      const valid = await seedToken();
      const expired = await seedToken(new Date(Date.now() - 1000));
      const consumed = await seedToken();
      const missing = randomBytes(32).toString('base64url');
      const wrongPurpose = await seedToken();
      const digest = (raw: string) => createHash('sha256').update(raw).digest();
      await owner.query('UPDATE public.tokens SET consumed_at=clock_timestamp() WHERE token_hash=$1', [digest(consumed)]);
      await owner.query("UPDATE public.tokens SET purpose='PAYMENT_B' WHERE token_hash=$1", [digest(wrongPurpose)]);
      const prepare = (raw: string) => call('POST', `/v1/events/${eventId}/charges`,
        { identity_token: raw, amount: '350' }, { 'Idempotency-Key': randomUUID() });
      const state = async () => ({
        ...await snapshot(),
        tokens: (await owner.query('SELECT * FROM public.tokens ORDER BY id')).rows,
      });
      const before = await state();
      const assertHidden = async (code: string) => {
        const bodies = [];
        for (const raw of [valid, expired, consumed, missing, wrongPurpose]) {
          const result = await prepare(raw);
          assertError(result, 403, code, [raw, targetId]);
          const { request_id, ...body } = result.data;
          assert.ok(request_id);
          bodies.push(body);
        }
        for (const body of bodies.slice(1)) assert.deepEqual(body, bodies[0]);
      };
      await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [grantId]);
      try {
        await assertHidden('FORBIDDEN');
      } finally {
        await owner.query('UPDATE public.grants SET active=true WHERE id=$1', [grantId]);
      }
      const previousMfa = operator.mfaExpires;
      try {
        operator.mfaExpires = 0;
        await assertHidden('MFA_REQUIRED');
      } finally {
        operator.mfaExpires = previousMfa;
      }
      for (const raw of [expired, missing, wrongPurpose])
        assertError(await prepare(raw), 409, 'TOKEN_EXPIRED', [raw, targetId]);
      assertError(await prepare(consumed), 409, 'TOKEN_CONSUMED', [consumed, targetId]);
      assert.deepEqual(await state(), before);
    });

    await t.test('missing and left memberships still return 404 without preparing a charge', async () => {
      const expectNotFound = async (subjectId: string) => {
        const token = await seedToken(undefined, subjectId);
        const before = await snapshot();
        const result = await call('POST', `/v1/events/${eventId}/charges`,
          { identity_token: token, amount: '350' }, { 'Idempotency-Key': randomUUID() });
        assertError(result, 404, 'RESOURCE_NOT_FOUND', [subjectId, token]);
        assert.deepEqual(await snapshot(), before);
        assert.deepEqual((await owner.query('SELECT consumed_at FROM public.tokens WHERE token_hash=$1',
          [createHash('sha256').update(token).digest()])).rows, [{ consumed_at: null }]);
      };
      await expectNotFound(eventOwnerId); // Active account without an event membership.
      const setStatus = (status: 'LEFT' | 'ACTIVE') => owner.query(
        'UPDATE public.memberships SET status=$3 WHERE event_id=$1 AND account_id=$2', [eventId, targetId, status],
      );
      await setStatus('LEFT');
      try {
        await expectNotFound(targetId);
      } finally {
        await setStatus('ACTIVE');
      }
    });

    const investigationState = async (id: string, key: string) => (await owner.query(
      `SELECT
         (SELECT to_jsonb(co) FROM public.cash_operations co WHERE co.id=$1) AS charge,
         (SELECT jsonb_agg(cc ORDER BY cc.id) FROM public.cash_cases cc WHERE cc.cash_operation_id=$1) AS cases,
         (SELECT jsonb_agg(a ORDER BY a.id) FROM public.audit a
           WHERE a.target_id=$1 AND a.action='CHARGE_INVESTIGATING') AS audit,
         (SELECT jsonb_agg(o ORDER BY o.id) FROM public.outbox o
           WHERE o.aggregate_id=$1 AND o.event_type='CHARGE_INVESTIGATING') AS outbox,
         (SELECT to_jsonb(k) FROM public.idempotency_keys k
           WHERE k.scope='EVENT' AND k.event_id=$2 AND k.actor_account_id=$3
             AND k.operation='completeCharge' AND k.key=$4) AS saved`,
      [id, eventId, operatorId, key],
    )).rows[0];

    for (const stop of ['window', 'service', 'event', 'shop', 'membership', 'account', 'settling', 'combined'] as const) {
      const stopMembership = stop === 'membership' || stop === 'combined';
      const stopAccount = stop === 'account' || stop === 'combined';
      const settling = stop === 'settling' || stop === 'combined';
      await t.test(`received cash is recorded once when intake stops (${stop})`, async () => {
        const shopId = stop === 'shop' ? randomUUID() : null;
        const activeGrant = shopId ? randomUUID() : grantId;
        if (shopId) {
          await owner.query("INSERT INTO public.shops(id,event_id,name,status) VALUES($1,$2,'受付','OPEN')", [shopId, eventId]);
          await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [grantId]);
          await owner.query(
            `INSERT INTO public.grants(id,event_id,account_id,shop_id,role,granted_by) VALUES($1,$2,$3,$4,'SHOP_MANAGER',$5)`,
            [activeGrant, eventId, operatorId, shopId, eventOwnerId],
          );
          await owner.query(
            `INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,shop_id,permission) VALUES($1,$2,$3,$4,$5,'CHARGE')`,
            [randomUUID(), eventId, activeGrant, operatorId, shopId],
          );
        }
        const preparePath = `/v1/events/${eventId}/charges`;
        const prepareBody = { identity_token: await seedToken(), amount: '350' };
        const prepareHeaders = { 'Idempotency-Key': randomUUID() };
        const prepared = await call('POST', preparePath, prepareBody, prepareHeaders);
        assert.equal(prepared.response.status, 201);
        const chargeId = prepared.data.charge_id;
        const key = randomUUID();
        const path = `/v1/events/${eventId}/charges/${chargeId}/complete`;
        const body = { expected_version: prepared.data.version, amount: '350', cash_received_confirmed: true };
        const headers = { 'Idempotency-Key': key };
        const lookup = () => call('GET', `/v1/events/${eventId}/transaction-results?operation=completeCharge`, undefined, headers);
        const previous = (await owner.query('SELECT settings FROM public.event_settings WHERE event_id=$1', [eventId])).rows[0].settings;
        const suspensionId = randomUUID();
        if (stop === 'window') {
          await setFinancialSettings({ ...previous,
            charge_window: { ...previous.charge_window, ends_at: new Date(Date.now() - 1000).toISOString() } });
        } else if (stop === 'service') {
          await owner.query("UPDATE public.service_control SET status='EMERGENCY_STOP'");
        } else if (stop === 'event' || stop === 'shop') {
          await owner.query('INSERT INTO public.suspensions(id,event_id,shop_id,reason) VALUES($1,$2,$3,$4)', [suspensionId, eventId, shopId, '受付停止']);
        }
        try {
          if (stopMembership) await owner.query(
            "UPDATE public.memberships SET status='SUSPENDED' WHERE event_id=$1 AND account_id=$2", [eventId, targetId],
          );
          if (stopAccount) await owner.query("UPDATE public.accounts SET status='SUSPENDED' WHERE id=$1", [targetId]);
          if (settling) await owner.query("UPDATE public.events SET lifecycle='SETTLING' WHERE id=$1", [eventId]);
          if (stop === 'combined') await owner.query("UPDATE public.service_control SET status='EMERGENCY_STOP'");
          const activityBefore = await businessActivity();
          const beforePreparation = await snapshot();
          const identityToken = await seedToken();
          const newPreparation = await call('POST', `/v1/events/${eventId}/charges`,
            { identity_token: identityToken, amount: '350' }, { 'Idempotency-Key': randomUUID() });
          assert.equal(newPreparation.response.status, 409);
          if (stop === 'membership' || stop === 'account') {
            assert.match(newPreparation.data.request_id, /^[0-9a-f-]{36}$/i);
            assert.deepEqual(newPreparation.data, {
              code: 'INVALID_STATE',
              message: '要求を完了できません。認証状態または入力を確認してください。',
              request_id: newPreparation.data.request_id,
              retryable: false,
            });
          }
          assert.deepEqual(await snapshot(), beforePreparation);
          const unusedToken = (await owner.query(
            'SELECT consumed_at FROM public.tokens WHERE token_hash=$1', [createHash('sha256').update(identityToken).digest()],
          )).rows[0];
          assert.equal(unusedToken.consumed_at, null);
          const preparedReplay = await call('POST', preparePath, prepareBody, prepareHeaders);
          assert.equal(preparedReplay.response.status, 201);
          assert.equal(preparedReplay.data.charge_id, chargeId);
          assert.deepEqual(await snapshot(), beforePreparation);
          const mismatched = await call('POST', path, { ...body, amount: '351' }, { 'Idempotency-Key': randomUUID() });
          assert.equal(mismatched.response.status, 409);
          const before = await investigationState(chargeId, key);
          const moneyBefore = await moneyState();
          assert.equal(before.charge.status, 'PREPARED');
          assert.equal(before.cases, null);
          assert.equal(before.audit, null);
          assert.equal(before.outbox, null);
          assert.equal(before.saved, null);
          if (stop === 'combined') {
            const beforeFailure = await snapshot();
            await owner.query(`CREATE FUNCTION public.reject_investigation_write() RETURNS trigger
              LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test investigation persistence failure'; END $$`);
            try {
              for (const table of ['cash_cases', 'audit', 'outbox']) {
                await owner.query(`CREATE TRIGGER reject_investigation_write BEFORE INSERT ON public.${table}
                  FOR EACH ROW EXECUTE FUNCTION public.reject_investigation_write()`);
                try {
                  assert.equal((await call('POST', path, body, headers)).response.status, 500);
                  assert.deepEqual(await snapshot(), beforeFailure);
                } finally {
                  await owner.query(`DROP TRIGGER reject_investigation_write ON public.${table}`);
                }
              }
            } finally {
              await owner.query('DROP FUNCTION public.reject_investigation_write()');
            }
          }
          const denied = await call('POST', path, body, headers);
          assertInvestigationConflict(denied, chargeId);
          const afterFirst = await investigationState(chargeId, key);
          assert.equal(afterFirst.charge.status, 'INVESTIGATING');
          assert.equal(afterFirst.charge.cash_received_confirmed, true);
          assert.equal(afterFirst.charge.transaction_id, null);
          assert.equal(afterFirst.cases.length, 1);
          assert.equal(afterFirst.cases[0].status, 'INVESTIGATING');
          assert.equal(afterFirst.cases[0].cash_fact, 'RECEIVED');
          assert.equal(afterFirst.cases[0].db_outcome, 'NOT_COMMITTED');
          assert.equal(afterFirst.audit.length, 1);
          assert.equal(afterFirst.outbox.length, 1);
          assert.equal(afterFirst.saved.status, 'REJECTED');
          assert.equal(afterFirst.saved.rejection_code, 'INVALID_STATE');
          assert.equal(afterFirst.saved.result_kind, 'CHARGE');
          assert.equal(afterFirst.saved.result_resource_id, chargeId);
          assert.deepEqual(await moneyState(), moneyBefore);

          const replay = await call('POST', path, body, headers);
          assertInvestigationConflict(replay, chargeId);
          assert.equal(replay.data.message, denied.data.message);
          assert.match(replay.data.request_id, /^[0-9a-f-]{36}$/i);
          assert.notEqual(replay.data.request_id, denied.data.request_id);
          assert.deepEqual(await investigationState(chargeId, key), afterFirst);
          assert.deepEqual(await moneyState(), moneyBefore);
          assert.deepEqual(await businessActivity(), activityBefore);

          const recovered = await lookup();
          assert.equal(recovered.response.status, 200);
          assert.equal(recovered.data.status, 'REJECTED');
          const currentCharge = await call('GET', chargeQueryPath(chargeId));
          assert.equal(currentCharge.response.status, 200);
          assert.equal(currentCharge.data.status, 'INVESTIGATING');
          const cancellation = await call('POST', `${chargeQueryPath(chargeId)}/cancel`, {
            expected_version: String(afterFirst.charge.version), cash_not_received_confirmed: true, reason: 'Test cancellation',
          }, { 'Idempotency-Key': randomUUID() });
          assert.equal(cancellation.response.status, 409);
          assert.equal(cancellation.data.code, 'VERSION_CONFLICT');
          assert.deepEqual(await investigationState(chargeId, key), afterFirst);
          assert.deepEqual(await moneyState(), moneyBefore);
          assert.deepEqual(recovered.data.rejection, { code: 'INVALID_STATE', message: '要求は確定的に拒否されました。' });
          if (shopId) {
            const beforeLockedReplay = await snapshot();
            const previousStatus = operator.account.status;
            try {
              operator.account.status = 'LOCKED';
              const hiddenIds = [chargeId, afterFirst.cases[0].id];
              assertError(await call('POST', path, body, headers), 403, 'FORBIDDEN', hiddenIds);
              assertError(await call('POST', path, { ...body, amount: '351' }, headers), 403, 'FORBIDDEN', hiddenIds);
              assertError(await lookup(), 403, 'FORBIDDEN', hiddenIds);
              assert.deepEqual(await snapshot(), beforeLockedReplay);
            } finally {
              operator.account.status = previousStatus;
            }
            await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [activeGrant]);
            const revokedReplay = await call('POST', path, body, headers);
            assert.equal(revokedReplay.response.status, 403);
            assert.equal(revokedReplay.data.current_state_or_query, undefined);
            assert.equal(JSON.stringify(revokedReplay.data).includes(afterFirst.cases[0].id), false);
            assert.equal(JSON.stringify(revokedReplay.data).includes(chargeId), false);
            assert.deepEqual(await investigationState(chargeId, key), afterFirst);
            assert.deepEqual(await moneyState(), moneyBefore);
            await owner.query('UPDATE public.grants SET active=true WHERE id=$1', [activeGrant]);

            // Compatibility change: replay now requires event-wide read access for an unbound rejection.
            await owner.query('UPDATE public.idempotency_keys SET result_resource_id=NULL WHERE event_id=$1 AND key=$2', [eventId, key]);
            const unboundBefore = await investigationState(chargeId, key);
            const legacyReplay = await call('POST', path, body, headers);
            assert.equal(legacyReplay.response.status, 403);
            assert.equal(legacyReplay.data.code, 'FORBIDDEN');
            assert.equal(legacyReplay.data.current_state_or_query, undefined);
            assert.equal((await lookup()).response.status, 403);
            // The same rule applies to pending records that have no resource yet.
            await owner.query(
              `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
               VALUES($1,'EVENT',$2,$3,'completeCharge',$4,$5,'PENDING')`,
              [randomUUID(), eventId, operatorId, 'unbound-pending', randomBytes(32)],
            );
            const pending = () => call('GET', `/v1/events/${eventId}/transaction-results?operation=completeCharge`, undefined, {
              'Idempotency-Key': 'unbound-pending',
            });
            assert.equal((await pending()).response.status, 403);
            await owner.query('UPDATE public.grants SET active=true WHERE id=$1', [grantId]);
            for (const [amount, code] of [['350', 'INVALID_STATE'], ['351', 'IDEMPOTENCY_CONFLICT']]) {
              const replay = await call('POST', path, { ...body, amount }, headers);
              assert.equal(replay.response.status, 409);
              assert.equal(replay.data.code, code);
              assert.equal(replay.data.current_state_or_query, undefined);
              assert.equal(JSON.stringify(replay.data).includes(chargeId), false);
            }
            assert.deepEqual(await investigationState(chargeId, key), unboundBefore);
            assert.deepEqual(await moneyState(), moneyBefore);
            assert.equal((await lookup()).data.status, 'REJECTED');
            assert.equal((await pending()).data.status, 'PENDING');
            await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [grantId]);
          }
          await owner.query('UPDATE public.grants SET active=false WHERE id=$1', [activeGrant]);
          const revoked = await lookup();
          assert.equal(revoked.response.status, 403);
          assert.equal(revoked.data.rejection, undefined);
        } finally {
          await owner.query('UPDATE public.grants SET active=true WHERE id=$1', [grantId]);
          if (stop === 'window') {
            await setFinancialSettings(previous);
          } else if (stop === 'service') {
            await owner.query("UPDATE public.service_control SET status='ENABLED'");
          } else if (stop === 'event' || stop === 'shop') {
            await owner.query('UPDATE public.suspensions SET active=false WHERE id=$1', [suspensionId]);
          }
          if (stopMembership) await owner.query(
            "UPDATE public.memberships SET status='ACTIVE' WHERE event_id=$1 AND account_id=$2", [eventId, targetId],
          );
          if (stopAccount) await owner.query("UPDATE public.accounts SET status='ACTIVE' WHERE id=$1", [targetId]);
          if (settling) await owner.query("UPDATE public.events SET lifecycle='RUNNING' WHERE id=$1", [eventId]);
          if (stop === 'combined') await owner.query("UPDATE public.service_control SET status='ENABLED'");
        }
      });
    }

    // Only the selected requests use the fixture clock; PostgreSQL keeps full timestamptz precision.
    await owner.query(`
      CREATE SCHEMA charge_test_clock;
      CREATE TABLE charge_test_clock.current_time_fixture (instant timestamptz NOT NULL);
      CREATE FUNCTION charge_test_clock.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
        AS $$ SELECT CASE WHEN current_setting('charge_test.fixed_time')='fixture'
          THEN (SELECT instant FROM charge_test_clock.current_time_fixture)
          ELSE current_setting('charge_test.fixed_time')::timestamptz END $$;
      GRANT USAGE ON SCHEMA charge_test_clock TO fespay_app;
      GRANT SELECT ON charge_test_clock.current_time_fixture TO fespay_app;
    `);

    await t.test('charge window boundaries use the locked database clock', async (t) => {
      const second = new Date(Date.now() + 5_000).toISOString().slice(0, 19);
      const endsAt = second + '.123900Z';
      const prepare = async () => call('POST', `/v1/events/${eventId}/charges`,
        { identity_token: await seedToken(), amount: '350' }, { 'Idempotency-Key': randomUUID() });
      const complete = (chargeId: string, version: string) =>
        call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`,
          { expected_version: version, amount: '350', cash_received_confirmed: true },
          { 'Idempotency-Key': randomUUID() });
      const balance = async () => BigInt((await owner.query(
        'SELECT available_amount::text FROM public.wallets WHERE id=$1', [walletId],
      )).rows[0].available_amount);
      const original = (await owner.query('SELECT settings FROM public.event_settings WHERE event_id=$1', [eventId])).rows[0].settings;
      const atEnd = await prepare();
      assert.equal(atEnd.response.status, 201);
      try {
        await setFinancialSettings({ ...original, charge_window: { ...original.charge_window, ends_at: endsAt } });

        await t.test('one microsecond before the end, preparation and completion succeed', async () => {
          fixedDatabaseTime = second + '.123899Z';
          const before = await balance();
          const prepared = await prepare();
          assert.equal(prepared.response.status, 201);
          const completed = await complete(prepared.data.charge_id, prepared.data.version);
          assert.equal(completed.response.status, 200);
          assert.equal(completed.data.status, 'SUCCEEDED');
          assert.equal(await balance(), before + 350n);
        });

        await t.test('at the exact end, intake closes and received cash goes to investigation', async () => {
          fixedDatabaseTime = endsAt;
          const before = await balance();
          const refused = await prepare();
          assert.equal(refused.response.status, 409);
          assert.equal(refused.data.code, 'INVALID_STATE');
          const completed = await complete(atEnd.data.charge_id, atEnd.data.version);
          assert.equal(completed.response.status, 409);
          assert.equal(completed.data.current_state_or_query.status, 'INVESTIGATING');
          assert.equal(await balance(), before);
          const cases = await owner.query('SELECT cash_fact,db_outcome FROM public.cash_cases WHERE cash_operation_id=$1', [atEnd.data.charge_id]);
          assert.deepEqual(cases.rows, [{ cash_fact: 'RECEIVED', db_outcome: 'NOT_COMMITTED' }]);
        });
      } finally {
        fixedDatabaseTime = undefined;
        await setFinancialSettings(original);
      }
    });

    await t.test('QR expiry uses the full database timestamp after acquiring the token lock', async (t) => {
      const second = new Date().toISOString().slice(0, 19);
      const expiresAt = second + '.123500Z';
      const tokenState = async (token: string) => {
        const row = (await owner.query(
          `SELECT id,version::text,
                  to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
                  to_char(consumed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS consumed_at
             FROM public.tokens WHERE token_hash=$1`,
          [createHash('sha256').update(token).digest()],
        )).rows[0];
        assert.equal(row.expires_at, expiresAt);
        return row;
      };
      const prepare = (token: string, key: string) => call('POST', `/v1/events/${eventId}/charges`,
        { identity_token: token, amount: '350' }, { 'Idempotency-Key': key });
      const state = async () => ({
        ...await snapshot(),
        inventory: (await owner.query('SELECT * FROM public.inventory ORDER BY id')).rows,
      });
      const assertExpired = async (result: Awaited<ReturnType<typeof call>>, token: string,
        before: Awaited<ReturnType<typeof state>>, beforeToken: Awaited<ReturnType<typeof tokenState>>) => {
        assertError(result, 409, 'TOKEN_EXPIRED', []);
        assert.equal(beforeToken.consumed_at, null);
        assert.deepEqual(await tokenState(token), beforeToken);
        assert.deepEqual(await state(), before);
      };

      await t.test('one microsecond before QR expiry succeeds and preserves the precise consumption time', async () => {
        const token = await seedToken(expiresAt);
        const key = randomUUID();
        const before = await state();
        const beforeToken = await tokenState(token);
        const instant = second + '.123499Z';
        fixedDatabaseTime = instant;
        try {
          const prepared = await prepare(token, key);
          assert.equal(prepared.response.status, 201);
          assert.equal(prepared.data.status, 'PREPARED');
          const consumed = await tokenState(token);
          assert.equal(consumed.consumed_at, instant);
          assert.equal(consumed.version, String(BigInt(beforeToken.version) + 1n));
          const after = await state();
          assert.equal(after.rows[1].length, before.rows[1].length + 1);
          assert.equal(after.rows[0].length, before.rows[0].length + 1);
          assert.deepEqual((await owner.query(`SELECT status,result_resource_id FROM public.idempotency_keys
            WHERE event_id=$1 AND actor_account_id=$2 AND operation='prepareCharge' AND key=$3`,
          [eventId, operatorId, key])).rows, [{ status: 'SUCCEEDED', result_resource_id: prepared.data.charge_id }]);
          assert.deepEqual(after.money, before.money);
          assert.deepEqual(after.rows.slice(3, 5), before.rows.slice(3, 5));
          assert.deepEqual(after.inventory, before.inventory);

          fixedDatabaseTime = expiresAt;
          const replay = await prepare(token, key);
          assert.equal(replay.response.status, 201);
          assert.equal(replay.data.charge_id, prepared.data.charge_id);
          assert.deepEqual(await tokenState(token), consumed);
          assert.deepEqual(await state(), after);
        } finally {
          fixedDatabaseTime = undefined;
        }
      });

      for (const [label, fraction] of [['at', '.123500Z'], ['one microsecond after', '.123501Z']] as const) {
        await t.test(`rejects ${label} QR expiry without changing persisted state`, async () => {
          const token = await seedToken(expiresAt);
          const before = await state();
          const beforeToken = await tokenState(token);
          fixedDatabaseTime = second + fraction;
          try {
            await assertExpired(await prepare(token, randomUUID()), token, before, beforeToken);
          } finally {
            fixedDatabaseTime = undefined;
          }
        });
      }

      await t.test('rejects a QR that expires while the request waits for its token lock', async () => {
        const token = await seedToken(expiresAt);
        const before = await state();
        const beforeToken = await tokenState(token);
        await owner.query('INSERT INTO charge_test_clock.current_time_fixture(instant) VALUES($1)',
          [second + '.123499Z']);
        let blocker: import('pg').PoolClient | undefined;
        let pending: ReturnType<typeof prepare> | undefined;
        let failure: unknown;
        try {
          blocker = await owner.connect();
          await blocker.query('BEGIN');
          const { pid } = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0];
          await blocker.query('SELECT id FROM public.tokens WHERE id=$1 FOR UPDATE', [beforeToken.id]);
          fixedDatabaseTime = 'fixture';
          pending = prepare(token, randomUUID());
          void pending.catch(() => {});
          const deadline = Date.now() + 6000;
          let blocked = false;
          while (!blocked && Date.now() < deadline) {
            const observed = await owner.query(`SELECT 1 FROM pg_stat_activity
              WHERE $1::int=ANY(pg_blocking_pids(pid)) AND query LIKE '%FROM public.tokens WHERE id=%FOR UPDATE%'`, [pid]);
            blocked = observed.rowCount === 1;
            if (!blocked) await delay(10);
          }
          assert.ok(blocked, 'expected the prepare request to wait for the QR row');
          await owner.query('UPDATE charge_test_clock.current_time_fixture SET instant=$1', [second + '.123501Z']);
          await blocker.query('COMMIT');
          await assertExpired(await pending, token, before, beforeToken);
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          const errors: unknown[] = [];
          if (blocker) {
            let discard = false;
            try {
              await blocker.query('ROLLBACK');
            } catch (error) {
              errors.push(error);
              discard = true;
            }
            try {
              if (discard) blocker.release(true);
              else blocker.release();
            } catch (error) {
              errors.push(error);
            }
          }
          try {
            await pending;
          } catch (error) {
            errors.push(error);
          }
          fixedDatabaseTime = undefined;
          try {
            await owner.query('DELETE FROM charge_test_clock.current_time_fixture');
          } catch (error) {
            errors.push(error);
          }
          if (errors.length) throw new AggregateError(errors, 'QR expiry test cleanup failed', { cause: failure });
        }
      });
    });

    await t.test('POST replays authorize saved and URL targets before comparing hashes or returning pending', async () => {
      const shopIds = [randomUUID(), randomUUID()];
      const shopGrants = [randomUUID(), randomUUID()];
      const setGrant = (id: string, active: boolean) =>
        owner.query('UPDATE public.grants SET active=$2 WHERE id=$1', [id, active]);
      const preparePath = `/v1/events/${eventId}/charges`;
      const prepare = async () => {
        const body = { identity_token: await seedToken(), amount: '125' };
        const key = randomUUID();
        const result = await call('POST', preparePath, body, { 'Idempotency-Key': key });
        assert.equal(result.response.status, 201);
        return { key, body, id: result.data.charge_id as string, version: result.data.version as string };
      };
      await setGrant(grantId, false);
      try {
        for (const [index, shopId] of shopIds.entries()) {
          const shopGrant = shopGrants[index];
          await owner.query("INSERT INTO public.shops(id,event_id,name,status) VALUES($1,$2,'再送テスト受付','OPEN')", [shopId, eventId]);
          await owner.query(
            `INSERT INTO public.grants(id,event_id,account_id,shop_id,role,active,granted_by)
             VALUES($1,$2,$3,$4,'SHOP_MANAGER',false,$5)`,
            [shopGrant, eventId, operatorId, shopId, eventOwnerId],
          );
          await owner.query(
            `INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,shop_id,permission)
             VALUES($1,$2,$3,$4,$5,'CHARGE')`,
            [randomUUID(), eventId, shopGrant, operatorId, shopId],
          );
        }
        await setGrant(shopGrants[0], true);
        const completed = await prepare();
        const cancelled = await prepare();
        const completeBody = { expected_version: completed.version, amount: '125', cash_received_confirmed: true };
        const cancelBody = { expected_version: cancelled.version, cash_not_received_confirmed: true, reason: '現金未受領' };
        const commands = [
          { operation: 'prepareCharge', path: preparePath, key: completed.key, body: completed.body, changed: { amount: '126' }, status: 201, id: completed.id },
          { operation: 'completeCharge', path: `${chargeQueryPath(completed.id)}/complete`, key: randomUUID(), body: completeBody, changed: { amount: '126' }, status: 200, id: completed.id },
          { operation: 'cancelUnreceivedCharge', path: `${chargeQueryPath(cancelled.id)}/cancel`, key: randomUUID(), body: cancelBody, changed: { reason: '再確認' }, status: 200, id: cancelled.id },
        ];
        const post = (command: typeof commands[number], path = command.path, body: object = command.body,
          key = command.key, revision = '1') => call('POST', path, body, {
          'Idempotency-Key': key, 'X-FesPay-Client-Revision': revision,
        });
        for (const command of commands) {
          const result = await post(command);
          assert.equal(result.response.status, command.status);
          assert.equal(result.data.charge_id, command.id);
        }

        for (const command of commands) {
          // Seed a bound PENDING row for this defense test; normal charge commands finish in one transaction.
          const pendingKey = randomUUID();
          const fixture = await owner.query(
            `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
             SELECT $1,scope,event_id,actor_account_id,operation,$2,request_hash,'PENDING',result_kind,result_resource_id
               FROM public.idempotency_keys
              WHERE event_id=$3 AND actor_account_id=$4 AND operation=$5 AND key=$6
                AND status='SUCCEEDED' AND result_kind='CHARGE' AND result_resource_id=$7`,
            [randomUUID(), pendingKey, eventId, operatorId, command.operation, command.key, command.id],
          );
          assert.equal(fixture.rowCount, 1);
          const pending = await post(command, command.path, command.body, pendingKey);
          assert.equal(pending.response.status, 202);
          assert.equal(pending.data.code, 'REQUEST_IN_PROGRESS');
          const lookup = (key: string) => call('GET',
            `/v1/events/${eventId}/transaction-results?operation=${command.operation}`,
            undefined, { 'Idempotency-Key': key });
          const recovered = await lookup(pendingKey);
          assert.equal(recovered.response.status, 200);
          assert.equal(recovered.data.status, 'PENDING');

          const beforeLockedReplay = await snapshot();
          const previousStatus = operator.account.status;
          try {
            operator.account.status = 'LOCKED';
            for (const key of [command.key, pendingKey]) {
              assertError(await post(command, command.path, command.body, key), 403, 'FORBIDDEN', [command.id]);
              assertError(await post(command, command.path, { ...command.body, ...command.changed }, key),
                403, 'FORBIDDEN', [command.id]);
              assertError(await lookup(key), 403, 'FORBIDDEN', [command.id]);
            }
            assert.deepEqual(await snapshot(), beforeLockedReplay);
          } finally {
            operator.account.status = previousStatus;
          }
        }

        await setGrant(shopGrants[0], false);
        await setGrant(shopGrants[1], true);
        const other = await prepare();
        const hiddenIds = [completed.id, cancelled.id, other.id];
        const beforeReplay = await snapshot();
        for (const command of commands) {
          assertError(await post(command), 403, 'FORBIDDEN', hiddenIds);
          assertError(await post(command, command.path, { ...command.body, ...command.changed }), 403, 'FORBIDDEN', hiddenIds);
        }
        for (const [savedAccess, urlAccess] of [[true, true], [true, false], [false, true], [false, false]]) {
          await setGrant(shopGrants[0], savedAccess);
          await setGrant(shopGrants[1], urlAccess);
          for (const [command, action] of [[commands[1], 'complete'], [commands[2], 'cancel']] as const) {
            const both = savedAccess && urlAccess;
            assertError(await post(command, `${chargeQueryPath(other.id)}/${action}`),
              both ? 409 : 403, both ? 'IDEMPOTENCY_CONFLICT' : 'FORBIDDEN', hiddenIds);
            assertError(await post(command, `${chargeQueryPath(randomUUID())}/${action}`),
              savedAccess ? 404 : 403, savedAccess ? 'RESOURCE_NOT_FOUND' : 'FORBIDDEN', hiddenIds);
          }
        }
        await setGrant(shopGrants[0], true);
        for (const command of commands) {
          assert.equal((await post(command)).response.status, command.status);
          assertError(await post(command, command.path, { ...command.body, ...command.changed }), 409, 'IDEMPOTENCY_CONFLICT', hiddenIds);
        }
        assert.deepEqual(await snapshot(), beforeReplay);

        await setGrant(shopGrants[1], true);
        for (const command of commands.slice(1)) {
          // Simulate inconsistent saved references while keeping the real URL's request hash.
          for (const [kind, id, status, code] of [
            ['CHARGE', other.id, 409, 'IDEMPOTENCY_CONFLICT'],
            ['CHARGE', randomUUID(), 404, 'RESOURCE_NOT_FOUND'],
            ['WALLET', command.id, 404, 'RESOURCE_NOT_FOUND'],
          ] as const) {
            const key = randomUUID();
            const fixture = await owner.query(
              `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
               SELECT $1,scope,event_id,actor_account_id,operation,$2,request_hash,'SUCCEEDED',$3,$4
                 FROM public.idempotency_keys
                WHERE event_id=$5 AND actor_account_id=$6 AND operation=$7 AND key=$8`,
              [randomUUID(), key, kind, id, eventId, operatorId, command.operation, command.key],
            );
            assert.equal(fixture.rowCount, 1);
            const before = await snapshot();
            assertError(await post(command, command.path, command.body, key), status, code, [...hiddenIds, id]);
            assertError(await post(command, command.path, { ...command.body, ...command.changed }, key),
              status, code, [...hiddenIds, id]);
            assert.deepEqual(await snapshot(), before);
          }
        }
        await setGrant(shopGrants[1], false);

        const otherEventId = randomUUID();
        await owner.query(
          'INSERT INTO public.events(id,owner_account_id,name,lifecycle,starts_at,ends_at) VALUES($1,$2,$3,$4,$5,$6)',
          [otherEventId, eventOwnerId, 'Other event', 'RUNNING', eventStart, eventEnd],
        );
        const foreignKey = randomUUID();
        await owner.query(
          `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
           VALUES($1,'EVENT',$2,$3,'prepareCharge',$4,$5,'SUCCEEDED','CHARGE',$6)`,
          [randomUUID(), otherEventId, operatorId, foreignKey, randomBytes(32), completed.id],
        );
        const beforeForeignReplay = await snapshot();
        assertError(await post(commands[0], `/v1/events/${otherEventId}/charges`, completed.body, foreignKey),
          404, 'RESOURCE_NOT_FOUND', hiddenIds);
        assert.deepEqual(await snapshot(), beforeForeignReplay);

        for (const command of commands) {
          // Reuse the canonical hash from a real command. The idempotency key is outside the hash.
          const pendingKey = randomUUID();
          const fixture = await owner.query(
            `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
             SELECT $1,scope,event_id,actor_account_id,operation,$2,request_hash,'PENDING'
               FROM public.idempotency_keys
              WHERE event_id=$3 AND actor_account_id=$4 AND operation=$5 AND key=$6`,
            [randomUUID(), pendingKey, eventId, operatorId, command.operation, command.key],
          );
          assert.equal(fixture.rowCount, 1);
          const beforePending = await snapshot();
          assertError(await post(command, command.path, command.body, pendingKey), 403, 'FORBIDDEN', hiddenIds);
          await setGrant(grantId, true);
          const pending = await post(command, command.path, command.body, pendingKey);
          assert.equal(pending.response.status, 202);
          assert.equal(pending.data.code, 'REQUEST_IN_PROGRESS');
          assert.equal(pending.data.retryable, true);
          assert.match(pending.data.request_id, /^[0-9a-f-]{36}$/i);
          assert.equal(pending.response.headers.get('Cache-Control'), 'no-store');
          const lookup = `/v1/events/${eventId}/transaction-results`;
          assert.deepEqual(pending.data.current_state_or_query, { query_path: lookup });
          assert.ok(pending.data.message.includes(`operation=${command.operation}`));
          assert.equal((await call('GET', `${lookup}?operation=${command.operation}`, undefined, {
            'Idempotency-Key': pendingKey,
          })).data.status, 'PENDING');
          assertError(await post(command, command.path, { ...command.body, ...command.changed }, pendingKey),
            409, 'IDEMPOTENCY_CONFLICT', hiddenIds);
          if (command.operation === 'prepareCharge') {
            const old = await post(command, command.path, command.body, pendingKey, '0');
            assert.equal(old.response.status, 409);
            assert.equal(old.data.code, 'CLIENT_UPDATE_REQUIRED');
          }
          await setGrant(grantId, false);
          assert.deepEqual(await snapshot(), beforePending);
        }
      } finally {
        await setGrant(grantId, true);
        for (const id of shopGrants) await setGrant(id, false);
      }
    });

    await t.test('both wallet history routes validate UTC dates and preserve microsecond bounds', async () => {
      const first = '2026-12-14T09:00:00.000001Z';
      const second = '2026-12-14T09:00:00.000002Z';
      const history = createApp(async () => {}, createWalletApi({
        config,
        codec,
        withActor: async <T>(_headers: Headers, action: (client: import('pg').PoolClient, actor: typeof operator) => Promise<T>) => {
          const client = await pool.connect();
          try {
            return await action(client, { ...operator, accountId: targetId, account: { ...operator.account, account_id: targetId } });
          } finally {
            client.release();
          }
        },
        sessionCookie: () => 'fespay_session=test',
        requestId: () => randomUUID(),
      }));

      // Give ordinary ledger postings precise timestamps without rewriting history.
      await owner.query(`
        CREATE FUNCTION public.set_history_test_time() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          NEW.occurred_at := (CASE NEW.amount
            WHEN 1 THEN '2026-12-14T09:00:00.000001Z'
            WHEN 2 THEN '2026-12-14T09:00:00.000002Z'
            WHEN 3 THEN '2026-12-14T09:01:00.000000Z'
            WHEN 4 THEN '2026-12-15T00:00:00.000000Z'
            WHEN 5 THEN '2024-03-01T00:00:00.000000Z'
            WHEN 6 THEN '2027-01-01T00:00:00.000000Z'
            WHEN 7 THEN '9999-12-31T23:59:59.999999Z'
          END)::timestamptz;
          RETURN NEW;
        END $$;
        CREATE TRIGGER set_history_test_time BEFORE INSERT ON public.transactions
          FOR EACH ROW EXECUTE FUNCTION public.set_history_test_time();
      `);
      try {
        for (const amount of ['1', '2', '3', '4', '5', '6', '7']) {
          const prepared = await call('POST', `/v1/events/${eventId}/charges`,
            { identity_token: await seedToken(), amount }, { 'Idempotency-Key': randomUUID() });
          assert.equal(prepared.response.status, 201);
          const completed = await call('POST', `${chargeQueryPath(prepared.data.charge_id)}/complete`, {
            expected_version: prepared.data.version, amount, cash_received_confirmed: true,
          }, { 'Idempotency-Key': randomUUID() });
          assert.equal(completed.response.status, 200);
        }
      } finally {
        await owner.query('DROP TRIGGER set_history_test_time ON public.transactions');
        await owner.query('DROP FUNCTION public.set_history_test_time()');
      }

      for (const route of ['wallet/activity', 'transactions']) {
        const read = (parameters: Record<string, string>) =>
          history.fetch(new Request(`${config.origin}/v1/events/${eventId}/${route}?${new URLSearchParams(parameters)}`));
        const invalidRanges: Record<string, string>[] = [
          { start: '2026-02-30T00:00:00Z' },
          { start: '2026-02-29T00:00:00Z' },
          { start: '2026-01-01T24:00:00Z' },
          { start: '2026-01-01T00:60:00Z' },
          { start: '2026-01-01T00:00:60Z' },
          { start: '0000-01-01T00:00:00Z' },
          { start: first, end: '2026-12-14T09:00:00.000001000Z' },
          { start: '2026-12-14T09:00:00.0000011Z', end: first },
          { start: '2026-12-14T09:00:00+00:00' },
          { start: '2026-12-14T09:00:00Z', end: '2026-12-14T09:00:00.000000Z' },
          { start: second, end: first },
        ];
        for (const parameters of invalidRanges) {
          const invalid = await read(parameters);
          assert.equal(invalid.status, 422);
          assert.equal((await invalid.json()).code, 'VALIDATION_ERROR');
        }
        assert.equal((await read({ start: '2024-02-29T00:00:00Z' })).status, 200);
        const ranges: { start: string; end: string; expected: string[] }[] = [
          { start: first, end: second, expected: [first] },
          { start: '2026-12-14T09:00:00.0000010Z', end: second, expected: [first] },
          { start: '2026-12-14T09:00:00.0000001Z', end: '2026-12-14T09:00:00.0000011Z', expected: [first] },
          { start: '2026-12-14T09:00:00.0000011Z', end: '2026-12-14T09:00:00.000002' + '0'.repeat(512) + '1Z', expected: [second] },
          { start: '2026-12-14T09:00:00.0000001Z', end: '2026-12-14T09:00:00.0000009Z', expected: [] },
          { start: '2026-12-14T09:00:59.9999999Z', end: '2026-12-14T09:01:00.0000001Z', expected: ['2026-12-14T09:01:00.000000Z'] },
          { start: '2026-12-14T23:59:59.9999999Z', end: '2026-12-15T00:00:00.0000001Z', expected: ['2026-12-15T00:00:00.000000Z'] },
          { start: '2024-02-29T23:59:59.9999999Z', end: '2024-03-01T00:00:00.0000001Z', expected: ['2024-03-01T00:00:00.000000Z'] },
          { start: '2026-12-31T23:59:59.9999999Z', end: '2027-01-01T00:00:00.0000001Z', expected: ['2027-01-01T00:00:00.000000Z'] },
          { start: '9999-12-31T23:59:59.999999Z', end: '9999-12-31T23:59:59.9999999Z', expected: ['9999-12-31T23:59:59.999999Z'] },
          { start: '9999-12-31T23:59:59.9999991Z', end: '9999-12-31T23:59:59.9999999Z', expected: [] },
        ];
        for (const { start, end, expected } of ranges) {
          const exact = await read({ start, end });
          assert.equal(exact.status, 200);
          const result = await exact.json();
          assert.deepEqual(result.items.map((item: { occurred_at: string }) => item.occurred_at), expected);
          assert.equal(result.next_cursor, null);
        }

        const bounds = { start: first, end: '2026-12-14T09:00:00.000003Z', limit: '1' };
        const page = await read(bounds);
        assert.equal(page.status, 200);
        const data = await page.json();
        assert.equal(data.items[0].occurred_at, second);
        assert.ok(data.next_cursor);
        const next = await read({ ...bounds, cursor: data.next_cursor });
        assert.equal(next.status, 200);
        assert.equal((await next.json()).items[0].occurred_at, first);
        for (const range of [
          { ...bounds, start: second },
          { ...bounds, start: '2026-12-14T09:00:00.0000010Z' },
          { ...bounds, start: '2026-12-14T09:00:00.0000001Z', end: '2026-12-14T09:00:00.0000009Z' },
        ]) {
          const changed = await read({ ...range, cursor: data.next_cursor });
          assert.equal(changed.status, 422);
          assert.equal((await changed.json()).code, 'CURSOR_INVALID');
        }
      }
    });

    for (const chargeWindow of [
      { starts_at: '2026-02-30T00:00:00Z', ends_at: '2026-03-02T00:00:00Z' },
      { starts_at: '2026-12-15T00:00:00Z', ends_at: '2026-12-14T00:00:00Z' },
    ]) {
      await t.test(`invalid stored charge window preserves received cash (${chargeWindow.starts_at})`, async () => {
        const previous = (await owner.query('SELECT settings FROM public.event_settings WHERE event_id=$1', [eventId])).rows[0].settings;
        const preparePath = `/v1/events/${eventId}/charges`;
        const prepared = await call('POST', preparePath,
          { identity_token: await seedToken(), amount: '350' }, { 'Idempotency-Key': randomUUID() });
        assert.equal(prepared.response.status, 201);
        const id = prepared.data.charge_id;
        const key = randomUUID();
        const headers = { 'Idempotency-Key': key };
        const body = { expected_version: prepared.data.version, amount: '350', cash_received_confirmed: true };
        const complete = () => call('POST', `${chargeQueryPath(id)}/complete`, body, headers);
        const lookup = () => call('GET', `/v1/events/${eventId}/transaction-results?operation=completeCharge`, undefined, headers);

        await setFinancialSettings({ ...previous, charge_window: chargeWindow });
        try {
          const identityToken = await seedToken();
          const before = await snapshot();
          const unavailable = await call('POST', preparePath,
            { identity_token: identityToken, amount: '350' }, { 'Idempotency-Key': randomUUID() });
          assert.equal(unavailable.response.status, 503);
          assert.equal(unavailable.data.code, 'DEPENDENCY_UNAVAILABLE');
          assert.deepEqual(await snapshot(), before);
          assert.deepEqual((await owner.query('SELECT consumed_at FROM public.tokens WHERE token_hash=$1',
            [createHash('sha256').update(identityToken).digest()])).rows, [{ consumed_at: null }]);

          assertInvestigationConflict(await complete(), id);
          const recorded = await investigationState(id, key);
          assert.equal(recorded.charge.status, 'INVESTIGATING');
          assert.equal(recorded.charge.cash_received_confirmed, true);
          assert.equal(recorded.charge.transaction_id, null);
          assert.deepEqual(recorded.cases.map(({ status, cash_fact, db_outcome }: Record<string, string>) =>
            ({ status, cash_fact, db_outcome })), [
            { status: 'INVESTIGATING', cash_fact: 'RECEIVED', db_outcome: 'NOT_COMMITTED' },
          ]);
          assert.equal(recorded.audit.length, 1);
          assert.equal(recorded.outbox.length, 1);
          assert.equal(recorded.saved.status, 'REJECTED');
          assert.equal(recorded.saved.rejection_code, 'INVALID_STATE');
          assert.equal(recorded.saved.result_kind, 'CHARGE');
          assert.equal(recorded.saved.result_resource_id, id);
          const recovered = await lookup();
          assert.equal(recovered.response.status, 200);
          assert.equal(recovered.data.status, 'REJECTED');
          const after = await snapshot();
          assertInvestigationConflict(await complete(), id);
          assert.deepEqual(await snapshot(), after);
          assert.deepEqual(after.money, before.money);
          assert.deepEqual(after.rows.slice(3, 5), before.rows.slice(3, 5));
        } finally {
          await setFinancialSettings(previous);
        }
      });
    }

    await t.test('a financial settings SQL lock failure rolls back the complete transaction', async () => {
      const preparePath = `/v1/events/${eventId}/charges`;
      const prepared = await call('POST', preparePath,
        { identity_token: await seedToken(), amount: '350' }, { 'Idempotency-Key': randomUUID() });
      assert.equal(prepared.response.status, 201);
      const id = prepared.data.charge_id;
      const key = randomUUID();
      const before = await snapshot();
      const blocker = await owner.connect();
      try {
        await blocker.query('BEGIN');
        const locked = await blocker.query('SELECT id FROM public.event_settings WHERE event_id=$1 FOR UPDATE', [eventId]);
        assert.equal(locked.rowCount, 1);
        useShortLockTimeout = true;
        const failed = await call('POST', `${chargeQueryPath(id)}/complete`, {
          expected_version: prepared.data.version, amount: '350', cash_received_confirmed: true,
        }, { 'Idempotency-Key': key });
        assert.equal(failed.response.status, 503);
        assert.equal(failed.data.code, 'DB_UNAVAILABLE');
        assert.deepEqual(await snapshot(), before);
        const state = await investigationState(id, key);
        assert.equal(state.charge.status, 'PREPARED');
        assert.equal(state.charge.cash_received_confirmed, false);
        assert.equal(state.saved, null);
      } finally {
        useShortLockTimeout = false;
        try {
          await blocker.query('ROLLBACK');
        } finally {
          blocker.release();
        }
      }
    });

    await t.test('a resolved received-cash case allows one credit and requires a valid financial policy', async () => {
      const previous = (await owner.query('SELECT settings FROM public.event_settings WHERE event_id=$1', [eventId])).rows[0].settings;
      const prepared = await call('POST', `/v1/events/${eventId}/charges`,
        { identity_token: await seedToken(), amount: '350' }, { 'Idempotency-Key': randomUUID() });
      assert.equal(prepared.response.status, 201);
      const id = prepared.data.charge_id;
      const initialBody = { expected_version: prepared.data.version, amount: '350', cash_received_confirmed: true };
      const complete = (input: typeof initialBody & { resolution_case_id?: string }, key: string = randomUUID()) =>
        call('POST', `${chargeQueryPath(id)}/complete`, input, { 'Idempotency-Key': key });
      const investigationKey = randomUUID();
      await setFinancialSettings({
        ...previous, charge_window: { starts_at: '2026-02-30T00:00:00Z', ends_at: '2026-03-02T00:00:00Z' },
      });
      let resolvedBody: typeof initialBody & { resolution_case_id: string };
      try {
        assertInvestigationConflict(await complete(initialBody, investigationKey), id);
        const investigated = await investigationState(id, investigationKey);
        const currentBody = { ...initialBody, expected_version: String(investigated.charge.version) };
        const before = await snapshot();
        assertError(await complete(initialBody), 409, 'VERSION_CONFLICT', []);
        assertError(await complete(currentBody), 409, 'CASH_FACT_UNRESOLVED', []);
        resolvedBody = { ...currentBody, resolution_case_id: investigated.cases[0].id };
        assertError(await complete(resolvedBody), 409, 'CASH_FACT_UNRESOLVED', []);
        assert.deepEqual(await snapshot(), before);

        await owner.query(`UPDATE public.cash_cases
          SET status='RESOLVED', resolved_at=clock_timestamp(), resolution_reason='Cash receipt and no credit verified',
              evidence_references='["receipt-test"]', version=version+1, updated_at=clock_timestamp()
          WHERE id=$1`, [resolvedBody.resolution_case_id]);
        const moneyBefore = await moneyState();
        assertInvestigationConflict(await complete(resolvedBody), id);
        const stillInvestigating = await investigationState(id, investigationKey);
        assert.equal(stillInvestigating.cases.length, 1);
        assert.equal(stillInvestigating.cases[0].status, 'RESOLVED');
        assert.equal(stillInvestigating.audit.length, 1);
        assert.equal(stillInvestigating.outbox.length, 1);
        assert.deepEqual(await moneyState(), moneyBefore);
      } finally {
        await setFinancialSettings(previous);
      }

      const beforeCredit = await moneyState();
      const creditKey = randomUUID();
      const credited = await complete(resolvedBody, creditKey);
      assert.equal(credited.response.status, 200);
      assert.equal(credited.data.status, 'SUCCEEDED');
      const afterCredit = await snapshot();
      assert.deepEqual(afterCredit.money, {
        ...beforeCredit,
        available_amount: String(BigInt(beforeCredit.available_amount) + 350n),
        version: String(BigInt(beforeCredit.version) + 1n),
        transactions: beforeCredit.transactions + 1,
        ledger_entries: beforeCredit.ledger_entries + 2,
      });
      const replay = await complete(resolvedBody, creditKey);
      assert.equal(replay.response.status, 200);
      assert.equal(replay.data.transaction_id, credited.data.transaction_id);
      assertError(await complete({ ...resolvedBody, expected_version: credited.data.version }), 409, 'VERSION_CONFLICT', []);
      assert.deepEqual(await snapshot(), afterCredit);
    });

    for (const stop of ['membership', 'account'] as const) {
      await t.test(`a resolved charge rejected during ${stop} suspension requires a new key after restoration`, async () => {
        const prepared = await call('POST', `/v1/events/${eventId}/charges`,
          { identity_token: await seedToken(), amount: '350' }, { 'Idempotency-Key': randomUUID() });
        assert.equal(prepared.response.status, 201);
        assert.equal(prepared.data.status, 'PREPARED');
        const id = prepared.data.charge_id;
        const initialBody = { expected_version: prepared.data.version, amount: '350', cash_received_confirmed: true };
        const complete = (input: typeof initialBody & { resolution_case_id?: string }, key: string) =>
          call('POST', `${chargeQueryPath(id)}/complete`, input, { 'Idempotency-Key': key });
        const setStatus = (status: 'ACTIVE' | 'SUSPENDED') => stop === 'membership'
          ? owner.query('UPDATE public.memberships SET status=$3 WHERE event_id=$1 AND account_id=$2', [eventId, targetId, status])
          : owner.query('UPDATE public.accounts SET status=$2 WHERE id=$1', [targetId, status]);
        const investigationKey = randomUUID();
        const rejectedKey = randomUUID();
        const assertRejectedLookup = async () => {
          const result = await call('GET', `/v1/events/${eventId}/transaction-results?operation=completeCharge`,
            undefined, { 'Idempotency-Key': rejectedKey });
          assert.equal(result.response.status, 200);
          assert.equal(result.data.status, 'REJECTED');
          assert.equal(result.data.rejection.code, 'INVALID_STATE');
        };

        let resolvedBody: typeof initialBody & { resolution_case_id: string };
        await setStatus('SUSPENDED');
        try {
          assertInvestigationConflict(await complete(initialBody, investigationKey), id);
          const investigated = await investigationState(id, investigationKey);
          assert.equal(investigated.charge.status, 'INVESTIGATING');
          assert.equal(investigated.charge.cash_received_confirmed, true);
          assert.equal(investigated.charge.transaction_id, null);
          assert.equal(investigated.cases.length, 1);
          const [cashCase] = investigated.cases;
          assert.equal(cashCase.status, 'INVESTIGATING');
          assert.equal(cashCase.cash_fact, 'RECEIVED');
          assert.equal(cashCase.db_outcome, 'NOT_COMMITTED');
          assert.equal(investigated.audit.length, 1);
          assert.equal(investigated.outbox.length, 1);

          const resolved = await owner.query(`UPDATE public.cash_cases
            SET status='RESOLVED', resolved_at=clock_timestamp(), resolution_reason='Cash receipt and no credit verified',
                evidence_references='["receipt-test"]', version=version+1, updated_at=clock_timestamp()
            WHERE id=$1`, [cashCase.id]);
          assert.equal(resolved.rowCount, 1);
          resolvedBody = { ...initialBody, expected_version: String(investigated.charge.version), resolution_case_id: cashCase.id };
          const before = await snapshot();
          const original = await investigationState(id, investigationKey);
          assert.equal(original.cases[0].status, 'RESOLVED');
          assert.equal(original.cases[0].cash_fact, 'RECEIVED');
          assert.equal(original.cases[0].db_outcome, 'NOT_COMMITTED');

          assertInvestigationConflict(await complete(resolvedBody, rejectedKey), id);
          const rejected = await investigationState(id, rejectedKey);
          assert.equal(rejected.saved.status, 'REJECTED');
          assert.equal(rejected.saved.rejection_code, 'INVALID_STATE');
          assert.equal(rejected.saved.result_kind, 'CHARGE');
          assert.equal(rejected.saved.result_resource_id, id);
          assert.deepEqual(await investigationState(id, investigationKey), original);
          const after = await snapshot();
          assert.deepEqual(after.money, before.money);
          assert.deepEqual(after.activity, before.activity);
          assert.deepEqual(after.rows.slice(1), before.rows.slice(1));
          assert.equal(after.rows[0].length, before.rows[0].length + 1);
          assert.deepEqual(after.rows[0].filter((row) => row.id !== rejected.saved.id), before.rows[0]);

          await assertRejectedLookup();
          assertInvestigationConflict(await complete(resolvedBody, rejectedKey), id);
          assert.deepEqual(await snapshot(), after);
        } finally {
          await setStatus('ACTIVE');
        }

        const beforeCredit = await snapshot();
        assertInvestigationConflict(await complete(resolvedBody, rejectedKey), id);
        await assertRejectedLookup();
        assert.deepEqual(await snapshot(), beforeCredit);

        const creditKey = randomUUID();
        const credited = await complete(resolvedBody, creditKey);
        assert.equal(credited.response.status, 200);
        assert.equal(credited.data.status, 'SUCCEEDED');
        assert.equal(credited.data.charge_id, id);
        assert.ok(credited.data.transaction_id);
        const afterCredit = await snapshot();
        assert.deepEqual(afterCredit.money, {
          ...beforeCredit.money,
          available_amount: String(BigInt(beforeCredit.money.available_amount) + 350n),
          version: String(BigInt(beforeCredit.money.version) + 1n),
          transactions: beforeCredit.money.transactions + 1,
          ledger_entries: beforeCredit.money.ledger_entries + 2,
        });
        assert.deepEqual(afterCredit.rows[2], beforeCredit.rows[2]);
        const replay = await complete(resolvedBody, creditKey);
        assert.equal(replay.response.status, 200);
        assert.equal(replay.data.status, 'SUCCEEDED');
        assert.equal(replay.data.transaction_id, credited.data.transaction_id);
        const rejectedReplay = await complete(resolvedBody, rejectedKey);
        assert.equal(rejectedReplay.response.status, 409);
        assert.equal(rejectedReplay.data.code, 'INVALID_STATE');
        assert.equal(rejectedReplay.data.retryable, false);
        assert.equal(rejectedReplay.data.message, 'この要求は拒否されました。対象のチャージは別の承認で成立済みです。');
        assert.deepEqual(rejectedReplay.data.current_state_or_query, {
          resource_id: id,
          status: 'SUCCEEDED',
          query_path: chargeQueryPath(id),
        });
        await assertRejectedLookup();
        assert.deepEqual(await snapshot(), afterCredit);
      });
    }

    await t.test('production charge transactions order account locks and retry aborted transactions', async (t) => {
      const sessionPool = new Pool({ connectionString: db.appUrl });
      t.after(() => sessionPool.end());
      let loseCommitResponse = false;
      let lostCommitResponses = 0;
      type Fault = 'rollback' | 'release before commit' | 'release after commit' | 'commit 40001' | 'candidate' | 'retry clock';
      let retryClock: { instant: string; next: string; writes: string[] } | undefined;
      let fault: Fault | undefined;
      let candidateMismatches = 0;
      let wrongSubject: string;
      type Attempt = {
        client: import('pg').PoolClient;
        locks: unknown[];
        releases: (boolean | Error | undefined)[];
        rollbacks: number;
        committed: boolean;
        processingError?: Error & { code: string };
        cleanupError?: Error;
      };
      const attempts: Attempt[] = [];
      const removedClients = new Set<import('pg').PoolClient>();
      sessionPool.on('remove', (client) => removedClients.add(client));
      sessionPool.on('connect', (client) => {
        const query = client.query.bind(client);
        let chargeWrite = false;
        let attempt: Attempt | undefined;
        client.query = ((...args: unknown[]) => {
          if (args[0] === 'BEGIN') {
            chargeWrite = false;
            attempt = undefined;
          }
          if (fault && typeof args[0] === 'string' && args[0].startsWith('SELECT subject_account_id FROM public.tokens')) {
            const mode = fault;
            const release = client.release.bind(client);
            const current: Attempt = { client, locks: [], releases: [], rollbacks: 0, committed: false };
            attempts.push(current);
            attempt = current;
            client.release = (argument) => {
              current.releases.push(argument);
              if (mode === 'release before commit' || mode === 'release after commit') {
                // Dispose the real fixture connection before simulating a release failure.
                release(true);
                current.cleanupError = new Error('private release failure');
                throw current.cleanupError;
              }
              release(argument);
            };
            return Reflect.apply(query, client, args).then((result: { rows: { subject_account_id: string }[] }) => {
              if (mode === 'candidate' && candidateMismatches > 0) {
                candidateMismatches--;
                return { ...result, rows: [{ subject_account_id: wrongSubject }] };
              }
              return result;
            });
          }
          const current = attempt;
          if (current && typeof args[0] === 'string') {
            const sql = args[0];
            const clock = retryClock;
            if (clock && fault === 'retry clock') {
              // Keep session authentication on real time. The business clock is local to this transaction.
              if (sql === 'SELECT id FROM public.events WHERE id=$1 FOR UPDATE') {
                return query(
                  `SELECT set_config('search_path','charge_test_clock,pg_catalog,public',true),
                          set_config('charge_test.fixed_time',$1,true)`, [clock.instant],
                ).then(() => Reflect.apply(query, client, args));
              }
              if (sql.startsWith('UPDATE public.tokens SET consumed_at')) {
                clock.writes.push((args[1] as string[])[1]);
              }
            }
            if (sql.includes('FROM public.accounts') && /FOR (UPDATE|SHARE)/.test(sql)) {
              current.locks.push(args[1]);
            }
            if (sql === 'ROLLBACK') {
              current.rollbacks++;
              if (clock && fault === 'retry clock' && attempts.length === 1) {
                return Reflect.apply(query, client, args).then((result: unknown) => {
                  // Advance only after PostgreSQL rolled back. The next attempt sets its own local clock.
                  clock.instant = clock.next;
                  return result;
                });
              }
              if (fault === 'rollback') {
                current.cleanupError = new Error('private ROLLBACK failure');
                return Promise.reject(current.cleanupError);
              }
            }
            if (sql.startsWith('UPDATE public.tokens SET consumed_at') &&
                (fault === 'rollback' || fault === 'release before commit')) {
              return Reflect.apply(query, client, args).then(() => {
                current.processingError = Object.assign(new Error('private SQL failure'), { code: '40001' });
                throw current.processingError;
              });
            }
            if (sql === 'COMMIT') {
              if (fault === 'commit 40001' && attempts.length === 1) {
                current.processingError = Object.assign(new Error('private COMMIT SQL failure'), { code: '40001' });
                return Promise.reject(current.processingError);
              }
              return Reflect.apply(query, client, args).then((result: unknown) => {
                current.committed = true;
                return result;
              });
            }
          }
          if (typeof args[0] === 'string' && args[0].startsWith('UPDATE public.tokens SET consumed_at'))
            chargeWrite = true;
          if (args[0] === 'COMMIT' && chargeWrite && loseCommitResponse) {
            loseCommitResponse = false;
            lostCommitResponses++;
            return Reflect.apply(query, client, args).then(() => {
              throw Object.assign(new Error('test lost COMMIT response'), { code: 'ECONNRESET' });
            });
          }
          return Reflect.apply(query, client, args);
        }) as typeof client.query;
      });
      const { app, login, config: sessionConfig } = createBusinessSessionFixture(owner, sessionPool, db.appUrl);
      const actors = [await login('charge-concurrency-a'), await login('charge-concurrency-b')];
      const [low, high] = actors.sort((a, b) => a.id.localeCompare(b.id));
      await owner.query(`UPDATE public.auth_contexts
        SET business_mfa_verified_at=clock_timestamp(),last_business_activity_at=clock_timestamp()
        WHERE account_id=ANY($1::uuid[])`, [[low.id, high.id]]);

      const otherEvent = randomUUID();
      await owner.query(`INSERT INTO public.events(id,owner_account_id,name,lifecycle,starts_at,ends_at)
        SELECT $2,owner_account_id,'Concurrent charge',lifecycle,starts_at,ends_at FROM public.events WHERE id=$1`,
      [eventId, otherEvent]);
      await owner.query(`INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by)
        SELECT $3,$2,policy_version,terms,effective_at,created_by FROM public.event_policies WHERE event_id=$1 AND policy_version=1`,
      [eventId, otherEvent, randomUUID()]);
      await insertFinancialPolicy(owner, otherEvent, eventOwnerId, 1, settings);
      await owner.query(`INSERT INTO public.event_settings(id,event_id,policy_version,settings,financial_policy_version)
        VALUES($1,$2,1,$3,1)`, [randomUUID(), otherEvent, JSON.stringify(settings)]);
      for (const event of [eventId, otherEvent]) {
        for (const actor of actors) {
          const grant = randomUUID();
          await owner.query(`INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at)
            VALUES($1,$2,$3,'ACTIVE',1,now())`, [randomUUID(), event, actor.id]);
          await owner.query('INSERT INTO public.wallets(id,event_id,account_id) VALUES($1,$2,$3)', [randomUUID(), event, actor.id]);
          await owner.query(`INSERT INTO public.grants(id,event_id,account_id,role,granted_by)
            VALUES($1,$2,$3,'EVENT_OPERATOR',$4)`, [grant, event, actor.id, eventOwnerId]);
          await owner.query(`INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,permission)
            VALUES($1,$2,$3,$4,'CHARGE')`, [randomUUID(), event, grant, actor.id]);
        }
      }

      const concurrentWallets = async () => (await owner.query(
        'SELECT * FROM public.wallets WHERE account_id=ANY($1::uuid[]) ORDER BY id',
        [[low.id, high.id]],
      )).rows;
      const token = async (event: string, subject: string) => {
        const value = randomBytes(32).toString('base64url');
        await owner.query(`INSERT INTO public.tokens(id,event_id,purpose,subject_account_id,token_hash,expires_at)
          VALUES($1,$2,'RECEPTION',$3,$4,clock_timestamp()+interval '5 minutes')`,
        [randomUUID(), event, subject, createHash('sha256').update(value).digest()]);
        return value;
      };
      const post = (actor: typeof low, event: string, path: string, body: object, key: string = randomUUID()) =>
        app.request(`${sessionConfig.origin}/v1/events/${event}/charges${path}`, {
          method: 'POST',
          headers: {
            cookie: actor.cookie, origin: sessionConfig.origin, 'content-type': 'application/json',
            'X-CSRF-Token': actor.csrf, 'X-FesPay-Client-Revision': '1', 'Idempotency-Key': key,
          },
          body: JSON.stringify(body),
        });
      const prepare = async (actor: typeof low, event: string, identityToken: string, key?: string): Promise<Response> =>
        post(actor, event, '', { identity_token: identityToken, amount: '11' }, key);
      const blockerPid = async (client: import('pg').PoolClient) =>
        (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const waitForBlockedQuery = async (blocker: number, fragment: string) => {
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          const result = await owner.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity
            WHERE $1::int=ANY(pg_blocking_pids(pid)) AND query LIKE $2`, [blocker, '%' + fragment + '%']);
          if (result.rows[0]) return result.rows[0].pid;
          await delay(10);
        }
        throw new Error('Expected lock wait on ' + fragment);
      };

      const cleanup = async (original: unknown, ...steps: (() => unknown)[]) => {
        const errors: unknown[] = [];
        for (const step of steps) {
          try {
            await step();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length) throw new AggregateError(errors, 'Concurrent charge fixture cleanup failed', { cause: original });
      };
      const rollbackAndRelease = async (client: import('pg').PoolClient) => {
        let discard = true;
        await cleanup(undefined, async () => {
          await client.query('ROLLBACK');
          discard = false;
        }, () => {
          if (discard) client.release(true);
          else client.release();
        });
      };
      const drain = async (pending: Promise<unknown>[]) => {
        const settled = await Promise.allSettled(pending);
        const errors = settled.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
        if (errors.length) throw new AggregateError(errors, 'Concurrent charge fixture request failed');
      };

      for (const mode of ['rollback', 'release before commit', 'release after commit', 'commit 40001'] as const) {
        await t.test(`charge connection cleanup: ${mode}`, async () => {
          const identity = await token(eventId, high.id);
          const key = randomUUID();
          const before = await snapshot();
          const walletsBefore = await concurrentWallets();
          attempts.length = 0;
          fault = mode;
          let response: Response;
          try {
            response = await prepare(low, eventId, identity, key);
          } finally {
            fault = undefined;
          }
          assert.equal(response.status, mode === 'commit 40001' ? 201 : 503);
          assert.equal(attempts.length, mode === 'commit 40001' ? 2 : 1);
          const first = attempts[0];
          assert.deepEqual(first.releases, [mode === 'rollback' ? true : undefined]);
          assert.equal(first.rollbacks, mode === 'release after commit' ? 0 : 1);
          assert.equal(first.committed, mode === 'release after commit');
          assert.equal(first.processingError?.code, mode === 'release after commit' ? undefined : '40001');
          if (mode === 'commit 40001') {
            assert.equal(attempts[1].committed, true);
            assert.deepEqual(attempts[1].releases, [undefined]);
          } else {
            assert.ok(first.cleanupError);
            const body = await response.text();
            const error = JSON.parse(body);
            assert.equal(error.code, 'DB_UNAVAILABLE');
            assert.equal(error.retryable, true);
            assert.ok(error.request_id);
            assert.doesNotMatch(body, /private |40001|ROLLBACK|postgresql:\/\//i);
            const removalDeadline = Date.now() + 3000;
            while (!removedClients.has(first.client) && Date.now() < removalDeadline) await delay(10);
            assert.ok(removedClients.has(first.client));
            const next = await sessionPool.connect();
            try {
              assert.notEqual(next, first.client);
            } finally {
              next.release();
            }
          }
          const tokenRow = (await owner.query(
            'SELECT consumed_at,version::text FROM public.tokens WHERE token_hash=$1',
            [createHash('sha256').update(identity).digest()],
          )).rows[0];
          if (mode === 'rollback' || mode === 'release before commit') {
            assert.deepEqual(tokenRow, { consumed_at: null, version: '1' });
            assert.deepEqual(await snapshot(), before);
          } else {
            assert.ok(tokenRow.consumed_at);
            assert.equal(tokenRow.version, '2');
            const rows = (await owner.query(
              'SELECT status,result_resource_id FROM public.idempotency_keys WHERE event_id=$1 AND actor_account_id=$2 AND key=$3',
              [eventId, low.id, key],
            )).rows;
            assert.equal(rows.length, 1);
            assert.equal(rows[0].status, 'SUCCEEDED');
            const replay = await prepare(low, eventId, identity, key);
            assert.equal(replay.status, 201);
            assert.equal((await replay.json()).charge_id, rows[0].result_resource_id);
          }
          assert.deepEqual(await concurrentWallets(), walletsBefore);
          assert.deepEqual((await snapshot()).rows.slice(3, 5), before.rows.slice(3, 5));
        });
      }

      for (const mismatches of [1, 3]) {
        await t.test(`charge candidate mismatch replans with at most three transactions (${mismatches})`, async () => {
          const identity = await token(eventId, high.id);
          const key = randomUUID();
          const before = await snapshot();
          const walletsBefore = await concurrentWallets();
          attempts.length = 0;
          wrongSubject = low.id;
          candidateMismatches = mismatches;
          fault = 'candidate';
          let response: Response;
          try {
            response = await prepare(low, eventId, identity, key);
          } finally {
            fault = undefined;
          }
          assert.equal(response.status, mismatches === 1 ? 201 : 503);
          assert.equal(attempts.length, mismatches === 1 ? 2 : 3);
          for (const failed of attempts.slice(0, mismatches)) {
            assert.equal(failed.rollbacks, 1);
            assert.deepEqual(failed.releases, [undefined]);
            assert.equal(failed.locks.length, 1);
            const [actorLock] = failed.locks;
            assert.ok(Array.isArray(actorLock));
            assert.equal(actorLock[1], low.id);
            assert.equal(failed.committed, false);
          }
          const stored = (await owner.query(
            'SELECT consumed_at,version::text FROM public.tokens WHERE token_hash=$1',
            [createHash('sha256').update(identity).digest()],
          )).rows[0];
          if (mismatches === 3) {
            assert.equal((await response.json()).code, 'DB_UNAVAILABLE');
            assert.deepEqual(stored, { consumed_at: null, version: '1' });
            assert.deepEqual(await snapshot(), before);
          } else {
            const succeeded = attempts[1];
            assert.equal(succeeded.committed, true);
            assert.equal(succeeded.locks.length, 2);
            assert.deepEqual(succeeded.locks[1], [high.id]);
            assert.ok(stored.consumed_at);
            assert.equal(stored.version, '2');
            assert.deepEqual((await owner.query(
              'SELECT status FROM public.idempotency_keys WHERE event_id=$1 AND actor_account_id=$2 AND key=$3',
              [eventId, low.id, key],
            )).rows, [{ status: 'SUCCEEDED' }]);
          }
          assert.deepEqual(await concurrentWallets(), walletsBefore);
          assert.deepEqual((await snapshot()).rows.slice(3, 5), before.rows.slice(3, 5));
        });
      }

      for (const sharedService of [false, true]) {
        await t.test(sharedService ? 'cross-event reciprocal charges wait on ordered accounts before service control'
          : 'same-event reciprocal charges wait on ordered accounts before the event', async () => {
          const secondEvent = sharedService ? otherEvent : eventId;
          const firstToken = await token(eventId, low.id);
          const secondToken = await token(secondEvent, high.id);
          const gate = await owner.connect();
          const requests: Promise<Response>[] = [];
          let failure: unknown;
          try {
            await gate.query('BEGIN');
            const gatePid = await blockerPid(gate);
            const fragment = sharedService ? 'FROM public.service_control' : 'FROM public.events WHERE id';
            if (sharedService) await gate.query('SELECT id FROM public.service_control FOR UPDATE');
            else await gate.query('SELECT id FROM public.events WHERE id=$1 FOR UPDATE', [eventId]);
            requests.push(prepare(high, eventId, firstToken));
            const firstPid = await waitForBlockedQuery(gatePid, fragment);
            requests.push(prepare(low, secondEvent, secondToken));
            await waitForBlockedQuery(firstPid, 'FROM public.accounts WHERE auth_user_ref');
            await gate.query('COMMIT');
            const results = await Promise.all(requests);
            assert.deepEqual(results.map((response) => response.status), [201, 201]);
          } catch (error) {
            failure = error;
            throw error;
          } finally {
            await cleanup(failure,
              () => rollbackAndRelease(gate),
              () => drain(requests),
            );
          }
        });
      }

      await t.test('self-charge takes the actor path', async () => {
        assert.equal((await prepare(low, eventId, await token(eventId, low.id))).status, 201);
      });

      await t.test('lost COMMIT response is recovered through the original key without an automatic retry', async () => {
        const identity = await token(eventId, high.id);
        const key = randomUUID();
        loseCommitResponse = true;
        try {
          const unknown = await prepare(low, eventId, identity, key);
          assert.equal(unknown.status, 503);
          assert.equal((await unknown.json()).code, 'DB_UNAVAILABLE');
          assert.equal(lostCommitResponses, 1);
          const stored = (await owner.query(
            "SELECT status,result_resource_id FROM public.idempotency_keys WHERE event_id=$1 AND actor_account_id=$2 AND key=$3",
            [eventId, low.id, key],
          )).rows;
          assert.equal(stored.length, 1);
          assert.equal(stored[0].status, 'SUCCEEDED');
          const replay = await prepare(low, eventId, identity, key);
          assert.equal(replay.status, 201);
          assert.equal((await replay.json()).charge_id, stored[0].result_resource_id);
        } finally {
          loseCommitResponse = false;
        }
      });

      for (const stop of ['account', 'membership'] as const) {
        await t.test(`production charge serializes with a direct ${stop} stop update`, async () => {
          const identity = await token(eventId, high.id);
          const reserved = await prepare(low, eventId, await token(eventId, high.id));
          assert.equal(reserved.status, 201);
          const charge = await reserved.json();
          const setStatus = (client: import('pg').PoolClient | Pool, status: string) => stop === 'account'
            ? client.query('UPDATE public.accounts SET status=$2 WHERE id=$1', [high.id, status])
            : client.query('UPDATE public.memberships SET status=$3 WHERE event_id=$1 AND account_id=$2', [eventId, high.id, status]);
          const stopper = await owner.connect();
          const requests: Promise<Response>[] = [];
          let stopping: Promise<unknown> | undefined;
          let gate: import('pg').PoolClient | undefined;
          let failure: unknown;
          try {
            gate = await owner.connect();
            await stopper.query('BEGIN');
            await setStatus(stopper, 'SUSPENDED');
            requests.push(prepare(low, eventId, identity));
            await waitForBlockedQuery(await blockerPid(stopper), stop === 'account' ? 'FOR SHARE' : 'FOR UPDATE OF m,w');
            await stopper.query('COMMIT');
            assert.equal((await requests[0]).status, 409);
            const beforeMoney = await snapshot();
            const walletsBefore = await concurrentWallets();
            const completionKey = randomUUID();
            const completion = await post(low, eventId, `/${charge.charge_id}/complete`, {
              expected_version: charge.version, amount: '11', cash_received_confirmed: true,
            }, completionKey);
            assert.equal(completion.status, 409);
            const investigation = (await owner.query(`SELECT co.status,co.cash_received_confirmed,cc.cash_fact,cc.db_outcome
              FROM public.cash_operations co JOIN public.cash_cases cc ON cc.cash_operation_id=co.id WHERE co.id=$1`,
            [charge.charge_id])).rows;
            assert.deepEqual(investigation, [{
              status: 'INVESTIGATING', cash_received_confirmed: true, cash_fact: 'RECEIVED', db_outcome: 'NOT_COMMITTED',
            }]);
            const afterMoney = await snapshot();
            assert.deepEqual(afterMoney.rows.slice(3, 5), beforeMoney.rows.slice(3, 5));
            assert.deepEqual(await concurrentWallets(), walletsBefore);
            assert.deepEqual((await owner.query('SELECT consumed_at FROM public.tokens WHERE token_hash=$1',
              [createHash('sha256').update(identity).digest()])).rows, [{ consumed_at: null }]);

            await setStatus(owner, 'ACTIVE');
            // Block token consumption after the accounts and membership rows have been acquired.
            const nextToken = await token(eventId, high.id);
            await gate.query('BEGIN');
            await gate.query('SELECT id FROM public.tokens WHERE token_hash=$1 FOR UPDATE',
              [createHash('sha256').update(nextToken).digest()]);
            requests.push(prepare(low, eventId, nextToken));
            const chargePid = await waitForBlockedQuery(await blockerPid(gate), 'FROM public.tokens WHERE id=');
            stopping = setStatus(stopper, 'SUSPENDED');
            void stopping.catch(() => {});
            await waitForBlockedQuery(chargePid, stop === 'account' ? 'UPDATE public.accounts' : 'UPDATE public.memberships');
            await gate.query('COMMIT');
            assert.equal((await requests[1]).status, 201);
            await stopping;
            assert.equal((await prepare(low, eventId, await token(eventId, high.id))).status, 409);
          } catch (error) {
            failure = error;
            throw error;
          } finally {
            await cleanup(failure,
              () => gate && rollbackAndRelease(gate),
              () => rollbackAndRelease(stopper),
              () => drain([...requests, ...(stopping ? [stopping] : [])]),
              () => setStatus(owner, 'ACTIVE'),
            );
          }
        });
      }

      await owner.query(`
        CREATE SEQUENCE public.charge_test_attempts;
        GRANT USAGE ON SEQUENCE public.charge_test_attempts TO fespay_app;
        CREATE FUNCTION public.charge_test_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE attempt bigint := nextval('public.charge_test_attempts');
        BEGIN
          IF TG_ARGV[0]='deadlock' AND attempt=1 THEN
            PERFORM pg_advisory_xact_lock(783881);
          ELSIF TG_ARGV[0]='recheck' AND attempt=1 THEN
            PERFORM pg_advisory_xact_lock(783881);
            RAISE EXCEPTION 'test charge retry with concurrent state change' USING ERRCODE='40001';
          ELSIF attempt <= TG_ARGV[1]::int THEN
            RAISE EXCEPTION 'test charge fault' USING ERRCODE=TG_ARGV[0];
          END IF;
          RETURN NEW;
        END $$;
      `);
      let fixtureFailure: unknown;
      try {
        await t.test('real PostgreSQL deadlock retries the whole prepare transaction', async () => {
          const identity = await token(eventId, high.id);
          const key = randomUUID();
          let gate: import('pg').PoolClient | undefined;
          let request: Promise<Response> | undefined;
          let failure: unknown;
          try {
            await owner.query(`CREATE TRIGGER charge_test_retry AFTER UPDATE ON public.tokens
            FOR EACH ROW WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
            EXECUTE FUNCTION public.charge_test_fail_write('deadlock','0')`);
            gate = await owner.connect();
            await gate.query('BEGIN');
            await gate.query("SET LOCAL deadlock_timeout='10s'");
            await gate.query('SELECT pg_advisory_xact_lock(783881)');
            request = prepare(low, eventId, identity, key);
            await waitForBlockedQuery(await blockerPid(gate), 'UPDATE public.tokens');
            const actorLock = await gate.query('SELECT id FROM public.accounts WHERE id=$1 FOR UPDATE', [low.id]);
            assert.equal(actorLock.rowCount, 1);
            await gate.query('COMMIT');
            const response = await request;
            assert.equal(response.status, 201);
            assert.equal((await owner.query('SELECT last_value::int AS attempts FROM public.charge_test_attempts')).rows[0].attempts, 2);
            assert.deepEqual((await owner.query(`SELECT status,count(*)::int AS count FROM public.idempotency_keys
              WHERE event_id=$1 AND actor_account_id=$2 AND key=$3 GROUP BY status`, [eventId, low.id, key])).rows,
            [{ status: 'SUCCEEDED', count: 1 }]);
            const prepared = await response.json();
            const tokenState = (await owner.query(`SELECT consumed_at,version::text FROM public.tokens WHERE token_hash=$1`,
              [createHash('sha256').update(identity).digest()])).rows[0];
            assert.ok(tokenState.consumed_at);
            assert.equal(tokenState.version, '2');
            assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.cash_operations WHERE id=$1',
              [prepared.charge_id])).rows[0].count, 1);
          } catch (error) {
            failure = error;
            throw error;
          } finally {
            await cleanup(failure,
              () => gate && rollbackAndRelease(gate),
              () => drain(request ? [request] : []),
              () => owner.query('DROP TRIGGER IF EXISTS charge_test_retry ON public.tokens'),
            );
          }
        });

        for (const [sqlstate, failures, status, attempts] of [
          ['40001', 1, 201, 2], ['40001', 3, 503, 3], ['08006', 1, 503, 1],
        ] as const) {
          await t.test(`prepare fault ${sqlstate} with ${failures} failed attempts`, async () => {
            const identity = await token(eventId, high.id);
            const key = randomUUID();
            const before = await snapshot();
            await owner.query('ALTER SEQUENCE public.charge_test_attempts RESTART WITH 1');
            await owner.query(`CREATE TRIGGER charge_test_retry AFTER UPDATE ON public.tokens
              FOR EACH ROW WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
              EXECUTE FUNCTION public.charge_test_fail_write('${sqlstate}','${failures}')`);
            try {
              const response = await prepare(low, eventId, identity, key);
              assert.equal(response.status, status);
              assert.equal((await owner.query('SELECT last_value::int AS attempts FROM public.charge_test_attempts')).rows[0].attempts, attempts);
              if (status === 503) {
                assert.equal((await response.json()).code, 'DB_UNAVAILABLE');
                assert.deepEqual(await snapshot(), before);
              }
              const [stored] = (await owner.query(`SELECT consumed_at,version::text FROM public.tokens WHERE token_hash=$1`,
                [createHash('sha256').update(identity).digest()])).rows;
              assert.equal(stored.version, status === 201 ? '2' : '1');
              assert.equal(stored.consumed_at !== null, status === 201);
            } finally {
              await owner.query('DROP TRIGGER charge_test_retry ON public.tokens');
            }
          });
        }

        for (const change of ['grant', 'expiry'] as const) {
          await t.test(`a full retry sees the current ${change} after rollback`, async () => {
            const identity = await token(eventId, high.id);
            const hash = createHash('sha256').update(identity).digest();
            const grant = (await owner.query<{ id: string }>(
              'SELECT id FROM public.grants WHERE event_id=$1 AND account_id=$2', [eventId, low.id],
            )).rows[0].id;
            let gate: import('pg').PoolClient | undefined;
            let updater: import('pg').PoolClient | undefined;
            let request: Promise<Response> | undefined;
            let update: Promise<unknown> | undefined;
            let failure: unknown;
            try {
              gate = await owner.connect();
              updater = await owner.connect();
              await owner.query('ALTER SEQUENCE public.charge_test_attempts RESTART WITH 1');
              await owner.query(`CREATE TRIGGER charge_test_retry AFTER UPDATE ON public.tokens
                FOR EACH ROW WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
                EXECUTE FUNCTION public.charge_test_fail_write('recheck','0')`);
              await gate.query('BEGIN');
              await gate.query('SELECT pg_advisory_xact_lock(783881)');
              request = prepare(low, eventId, identity);
              const firstPid = await waitForBlockedQuery(await blockerPid(gate), 'UPDATE public.tokens');
              const fragment = change === 'grant' ? 'UPDATE public.grants' : 'UPDATE public.tokens SET expires_at';
              update = change === 'grant'
                ? updater.query('UPDATE public.grants SET active=false WHERE id=$1', [grant])
                : updater.query("UPDATE public.tokens SET expires_at=clock_timestamp() WHERE token_hash=$1", [hash]);
              void update.catch(() => {});
              await waitForBlockedQuery(firstPid, fragment);
              await gate.query('COMMIT');
              await update;
              const rejected = await request;
              assert.equal(rejected.status, change === 'grant' ? 403 : 409);
              assert.equal((await rejected.json()).code, change === 'grant' ? 'FORBIDDEN' : 'TOKEN_EXPIRED');
              const [stored] = (await owner.query(
                'SELECT consumed_at,version::text FROM public.tokens WHERE token_hash=$1', [hash],
              )).rows;
              assert.deepEqual(stored, { consumed_at: null, version: '1' });
            } catch (error) {
              failure = error;
              throw error;
            } finally {
              await cleanup(failure,
                () => gate && rollbackAndRelease(gate),
                () => drain([...(request ? [request] : []), ...(update ? [update] : [])]),
                () => updater?.release(),
                () => owner.query('DROP TRIGGER IF EXISTS charge_test_retry ON public.tokens'),
                () => change === 'grant' ? owner.query('UPDATE public.grants SET active=true WHERE id=$1', [grant]) : undefined,
              );
            }
          });
        }

        await t.test('an aborted investigation is retried once and a committed 409 is returned as-is', async () => {
          const prepared = await prepare(low, eventId, await token(eventId, high.id));
          assert.equal(prepared.status, 201);
          const charge = await prepared.json();
          const key = randomUUID();
          const complete = () => post(low, eventId, `/${charge.charge_id}/complete`, {
            expected_version: charge.version, amount: '11', cash_received_confirmed: true,
          }, key);
          const before = await snapshot();
          const walletsBefore = await concurrentWallets();
          let failure: unknown;
          await owner.query("UPDATE public.accounts SET status='SUSPENDED' WHERE id=$1", [high.id]);
          await owner.query('ALTER SEQUENCE public.charge_test_attempts RESTART WITH 1');
          await owner.query(`CREATE TRIGGER charge_test_retry AFTER INSERT ON public.outbox
            FOR EACH ROW WHEN (NEW.event_type='CHARGE_INVESTIGATING')
            EXECUTE FUNCTION public.charge_test_fail_write('40001','1')`);
          try {
            const result = await complete();
            assert.equal(result.status, 409);
            assert.equal((await result.json()).current_state_or_query.resource_id, charge.charge_id);
            const replay = await complete();
            assert.equal(replay.status, 409);
            assert.equal((await owner.query('SELECT last_value::int AS attempts FROM public.charge_test_attempts')).rows[0].attempts, 2);
            const after = await snapshot();
            assert.deepEqual(after.rows.slice(3, 5), before.rows.slice(3, 5));
            assert.deepEqual(await concurrentWallets(), walletsBefore);
            for (const [table, column, action] of [
              ['cash_cases', 'cash_operation_id', ''],
              ['audit', 'target_id', "AND action='CHARGE_INVESTIGATING'"],
              ['outbox', 'aggregate_id', "AND event_type='CHARGE_INVESTIGATING'"],
            ]) {
              assert.equal((await owner.query(`SELECT count(*)::int AS count FROM public.${table}
                WHERE ${column}=$1 ${action}`, [charge.charge_id])).rows[0].count, 1);
            }
            const saved = (await owner.query(`SELECT status,result_resource_id FROM public.idempotency_keys
              WHERE event_id=$1 AND actor_account_id=$2 AND key=$3`, [eventId, low.id, key])).rows;
            assert.deepEqual(saved, [{ status: 'REJECTED', result_resource_id: charge.charge_id }]);
          } catch (error) {
            failure = error;
            throw error;
          } finally {
            await cleanup(failure,
              () => owner.query('DROP TRIGGER charge_test_retry ON public.outbox'),
              () => owner.query("UPDATE public.accounts SET status='ACTIVE' WHERE id=$1", [high.id]),
            );
          }
        });
        for (const [name, first, next, expected] of [
          ['RETRY-01', '.123499Z', '.123501Z', 409],
          ['RETRY-02', '.123497Z', '.123499Z', 201],
        ] as const) {
          await t.test(`${name}: prepare rechecks the same QR against the new database time after rollback`, async () => {
            const second = '2026-12-16T02:00:00';
            const expiresAt = second + '.123500Z';
            const key = randomUUID();
            const identity = randomBytes(32).toString('base64url');
            const hash = createHash('sha256').update(identity).digest();
            const original = (await owner.query('SELECT settings FROM public.event_settings WHERE event_id=$1',
              [eventId])).rows[0].settings;
            const context = (await owner.query(
              `SELECT id,business_mfa_verified_at::text AS verified,last_business_activity_at::text AS activity
                 FROM public.auth_contexts WHERE account_id=$1 AND revoked_at IS NULL`, [low.id],
            )).rows;
            assert.equal(context.length, 1);
            const [mfa] = context;
            const readToken = async () => (await owner.query(
              `SELECT version::text,
                      to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
                      to_char(consumed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS consumed_at,
                      updated_at = consumed_at AS same_time
                 FROM public.tokens WHERE token_hash=$1`, [hash],
            )).rows[0];
            const balances = async () => ({
              wallets: await concurrentWallets(),
              inventory: (await owner.query('SELECT * FROM public.inventory ORDER BY id')).rows,
            });
            const clock = { instant: second + first, next: second + next, writes: [] as string[] };
            let failure: unknown;
            try {
              // Keep the business window and MFA valid at the fixed clock, independent of the test date.
              await setFinancialSettings({ ...original, charge_window: {
                starts_at: '2026-12-16T01:00:00Z', ends_at: '2026-12-16T03:00:00Z',
              } });
              await owner.query('UPDATE public.auth_contexts SET business_mfa_verified_at=$2,last_business_activity_at=$2 WHERE id=$1',
                [mfa.id, second + 'Z']);
              await owner.query(`INSERT INTO public.tokens(id,event_id,purpose,subject_account_id,token_hash,expires_at)
                VALUES($1,$2,'RECEPTION',$3,$4,$5)`, [randomUUID(), eventId, high.id, hash, expiresAt]);
              await owner.query('ALTER SEQUENCE public.charge_test_attempts RESTART WITH 1');
              await owner.query(`CREATE TRIGGER charge_test_retry AFTER INSERT ON public.outbox
                FOR EACH ROW WHEN (NEW.event_type='CHARGE_PREPARED')
                EXECUTE FUNCTION public.charge_test_fail_write('40001','1')`);
              const before = await snapshot();
              const beforeMoney = await balances();
              const tokenBefore = await readToken();
              assert.equal(tokenBefore.expires_at, expiresAt);
              assert.equal(tokenBefore.consumed_at, null);
              attempts.length = 0;
              retryClock = clock;
              fault = 'retry clock';
              const response = await prepare(low, eventId, identity, key);
              fault = undefined;
              assert.equal(response.status, expected);
              assert.equal(attempts.length, 2);
              assert.deepEqual(attempts.map(a => a.rollbacks), [1, expected === 409 ? 1 : 0]);
              assert.deepEqual(attempts.map(a => a.releases.length), [1, 1]);
              assert.deepEqual(clock.writes, expected === 409 ? [second + first] : [second + first, second + next]);
              const sequence = (await owner.query('SELECT last_value::int,is_called FROM public.charge_test_attempts')).rows[0];
              assert.deepEqual(sequence, { last_value: expected === 409 ? 1 : 2, is_called: true });
              const body = await response.json();
              const after = await snapshot();
              assert.deepEqual(await balances(), beforeMoney);
              if (expected === 409) {
                assert.equal(body.code, 'TOKEN_EXPIRED');
                assert.deepEqual(await readToken(), tokenBefore);
                assert.deepEqual(after, before);
                return;
              }

              assert.equal(body.status, 'PREPARED');
              const consumed = await readToken();
              assert.deepEqual(consumed, {
                expires_at: expiresAt, consumed_at: second + next, same_time: true,
                version: String(BigInt(tokenBefore.version) + 1n),
              });
              assert.deepEqual(after.money, before.money);
              assert.deepEqual(after.rows.slice(2, 5), before.rows.slice(2, 5));
              for (const i of [0, 1, 5, 6]) assert.equal(after.rows[i].length, before.rows[i].length + 1);
              assert.deepEqual((await owner.query(
                `SELECT status,result_resource_id FROM public.idempotency_keys
                  WHERE event_id=$1 AND actor_account_id=$2 AND key=$3 AND operation='prepareCharge'`,
                [eventId, low.id, key],
              )).rows, [{ status: 'SUCCEEDED', result_resource_id: body.charge_id }]);
              const replay = await prepare(low, eventId, identity, key);
              assert.equal(replay.status, 201);
              assert.equal((await replay.json()).charge_id, body.charge_id);
              assert.deepEqual(await readToken(), consumed);
              assert.deepEqual(await snapshot(), after);
              assert.deepEqual(await balances(), beforeMoney);
            } catch (error) {
              failure = error;
              throw error;
            } finally {
              fault = undefined;
              retryClock = undefined;
              await cleanup(failure,
                () => owner.query('DROP TRIGGER IF EXISTS charge_test_retry ON public.outbox'),
                () => owner.query('DELETE FROM public.tokens WHERE token_hash=$1', [hash]),
                () => owner.query('UPDATE public.auth_contexts SET business_mfa_verified_at=$2,last_business_activity_at=$3 WHERE id=$1',
                  [mfa.id, mfa.verified, mfa.activity]),
                () => setFinancialSettings(original),
              );
            }
          });
        }
      } catch (error) {
        fixtureFailure = error;
        throw error;
      } finally {
        await cleanup(fixtureFailure,
          () => owner.query('DROP FUNCTION public.charge_test_fail_write()'),
          () => owner.query('DROP SEQUENCE public.charge_test_attempts'),
        );
      }
    });

    await t.test('missing financial policy blocks preparation and records already received cash for investigation', async () => {
      const prepare = async () => call('POST', `/v1/events/${eventId}/charges`,
        { identity_token: await seedToken(), amount: '300' }, { 'Idempotency-Key': randomUUID() });
      const prepared = await prepare();
      assert.equal(prepared.response.status, 201);
      await owner.query('DELETE FROM public.event_settings WHERE event_id=$1', [eventId]);
      const unavailable = await prepare();
      assert.equal(unavailable.response.status, 503);
      assert.equal(unavailable.data.code, 'DEPENDENCY_UNAVAILABLE');
      const id = prepared.data.charge_id;
      const key = randomUUID();
      const complete = () => call('POST', `${chargeQueryPath(id)}/complete`,
        { expected_version: prepared.data.version, amount: '300', cash_received_confirmed: true }, { 'Idempotency-Key': key });
      const moneyBefore = await moneyState();
      assertInvestigationConflict(await complete(), id);
      assert.deepEqual(await moneyState(), moneyBefore);
      const afterFirst = await investigationState(id, key);
      assertInvestigationConflict(await complete(), id);
      assert.deepEqual(await investigationState(id, key), afterFirst);
      assert.deepEqual(await moneyState(), moneyBefore);
      assert.deepEqual((await owner.query(
        'SELECT cash_fact,db_outcome FROM public.cash_cases WHERE cash_operation_id=$1', [id])).rows,
        [{ cash_fact: 'RECEIVED', db_outcome: 'NOT_COMMITTED' }]);
      assert.equal((await owner.query('SELECT id FROM public.transactions WHERE origin_id=$1', [id])).rowCount, 0);
    });
  } finally {
    await pool.end();
    await owner.end();
    await db.stop();
  }
});
