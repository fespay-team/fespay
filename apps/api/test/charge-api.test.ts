import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { createChargeApi } from '../src/charge-api.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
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
  const requestIds = new WeakMap<Request, string>();
  const api = createApp(async () => {}, createChargeApi({
    config,
    codec,
    withActor: async <T>(_headers: Headers, action: (client: import('pg').PoolClient, actor: typeof operator) => Promise<T>) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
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
  const seedToken = async (expiresAt = new Date(Date.now() + 60000)) => {
    const raw = randomBytes(32).toString('base64url');
    await owner.query(
      `INSERT INTO public.tokens(id,event_id,purpose,subject_account_id,token_hash,expires_at)
       VALUES($1,$2,'RECEPTION',$3,$4,$5)`,
      [randomUUID(), eventId, targetId, createHash('sha256').update(raw).digest(), expiresAt],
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

    for (const stop of ['window', 'service', 'event', 'shop'] as const) {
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
        const prepared = await call('POST', `/v1/events/${eventId}/charges`,
          { identity_token: await seedToken(), amount: '350' }, { 'Idempotency-Key': randomUUID() });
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
        } else {
          await owner.query('INSERT INTO public.suspensions(id,event_id,shop_id,reason) VALUES($1,$2,$3,$4)', [suspensionId, eventId, shopId, '受付停止']);
        }
        try {
          const activityBefore = await businessActivity();
          const newPreparation = await call('POST', `/v1/events/${eventId}/charges`,
            { identity_token: await seedToken(), amount: '350' }, { 'Idempotency-Key': randomUUID() });
          assert.equal(newPreparation.response.status, 409);
          const mismatched = await call('POST', path, { ...body, amount: '351' }, { 'Idempotency-Key': randomUUID() });
          assert.equal(mismatched.response.status, 409);
          const before = await investigationState(chargeId, key);
          const moneyBefore = await moneyState();
          assert.equal(before.charge.status, 'PREPARED');
          assert.equal(before.cases, null);
          assert.equal(before.audit, null);
          assert.equal(before.outbox, null);
          assert.equal(before.saved, null);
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
          } else {
            await owner.query('UPDATE public.suspensions SET active=false WHERE id=$1', [suspensionId]);
          }
        }
      });
    }

    await t.test('charge window boundaries use the locked database clock', async (t) => {
      // Override only the clock in these requests; PostgreSQL still parses and returns timestamptz.
      await owner.query(`
        CREATE SCHEMA charge_test_clock;
        CREATE FUNCTION charge_test_clock.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
          AS $$ SELECT current_setting('charge_test.fixed_time')::timestamptz $$;
        GRANT USAGE ON SCHEMA charge_test_clock TO fespay_app;
      `);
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
