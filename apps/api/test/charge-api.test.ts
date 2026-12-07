import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { createChargeApi } from '../src/charge-api.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { csrf, tokenCodec } from '../src/auth-tokens.js';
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
  const sessionId = 'charge-test-session';
  const operator = { privateId: sessionId, userId: 'operator-user', accountId: operatorId, publicId: randomUUID(), now: Date.now(), created: new Date(), expires: Date.now() + 3600000, absolute: Date.now() + 3600000, account: { account_id: operatorId, display_name: 'Operator', email: 'operator@example.test', email_verified: true, status: 'ACTIVE', version: '1' }, mfaExpires: Date.now() + 3600000, privilegedMfa: null };
  const requestIds = new WeakMap<Request, string>();
  const api = createApp(async () => {}, createChargeApi({
    config,
    codec,
    withActor: async <T>(_headers: Headers, action: (client: import('pg').PoolClient, actor: typeof operator) => Promise<T>) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await action(client, { ...operator, now: Date.now(), mfaExpires: Date.now() + 3600000 });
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
  const csrfToken = csrf(codec, 'session:' + sessionId, Date.now() + 3600000);
  const call = async (method: string, path: string, body?: object, extra: Record<string, string | undefined> = {}) => {
    const headers: Record<string, string> = {
      origin: config.origin,
      'content-type': 'application/json',
      'X-CSRF-Token': csrfToken,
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
  try {
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    const now = new Date();
    const eventStart = new Date(now.getTime() - 86400000);
    const eventEnd = new Date(now.getTime() + 86400000);
    await owner.query('INSERT INTO public.accounts(id) VALUES($1),($2),($3)', [operatorId, targetId, eventOwnerId]);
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
    await owner.query(
      'INSERT INTO public.event_settings(id,event_id,policy_version,settings) VALUES($1,$2,1,$3)',
      [randomUUID(), eventId, JSON.stringify({ charge_window: { starts_at: new Date(now.getTime() - 3600000).toISOString(), ends_at: new Date(now.getTime() + 3600000).toISOString() } })],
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
      const first = await call('POST', `/v1/events/${eventId}/charges`, body);
      assert.equal(first.response.status, 201);
      assert.equal(first.data.status, 'PREPARED');
      assert.equal(first.data.amount, '1500');
      assert.equal(first.data.target.display_name, 'Target');
      assert.equal((await owner.query('SELECT available_amount::text FROM public.wallets WHERE id=$1', [walletId])).rows[0].available_amount, '0');
      const retry = await call('POST', `/v1/events/${eventId}/charges`, body);
      assert.equal(retry.response.status, 201);
      assert.equal(retry.data.charge_id, first.data.charge_id);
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
    });

    await t.test('cancellation requires a PREPARED version and never changes the wallet', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '500' }, { 'Idempotency-Key': 'prepare-key-0003' });
      const cancelled = await call('POST', `/v1/events/${eventId}/charges/${prepared.data.charge_id}/cancel`, {
        expected_version: prepared.data.version,
        cash_not_received_confirmed: true,
        reason: '現金未受領を確認',
      }, { 'Idempotency-Key': 'cancel-key-0003' });
      assert.equal(cancelled.response.status, 200);
      assert.equal(cancelled.data.status, 'CANCELLED');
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
      await owner.query(
        'INSERT INTO public.grants(id,event_id,account_id,role,active,granted_by) VALUES($1,$2,$3,$4,true,$5)',
        [correctionGrantId, eventId, correctionAccountId, 'EVENT_OPERATOR', eventOwnerId],
      );
      await owner.query(
        `INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,permission) VALUES
         ($1,$2,$3,$4,'CHARGE'),($5,$2,$3,$4,'CORRECT_CASH')`,
        [randomUUID(), eventId, correctionGrantId, correctionAccountId, randomUUID()],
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
        cancelled = await call('POST', `/v1/events/${eventId}/charges/${prepared.data.charge_id}/cancel`, {
          expected_version: prepared.data.version,
          cash_not_received_confirmed: true,
          reason: '現金未受領を確認',
        }, { 'Idempotency-Key': `cancel-correction-${randomUUID()}` });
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

    await t.test('service stop records received cash for investigation and same-key replay does not duplicate it', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '310' }, {
        'Idempotency-Key': `stopped-service-prepare-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      const completeKey = `stopped-service-complete-${randomUUID()}`;
      const before = (await owner.query(
        `SELECT w.available_amount::text AS amount,w.version::text AS version,
                (SELECT count(*)::text FROM public.transactions WHERE event_id=$2) AS transactions,
                (SELECT count(*)::text FROM public.ledger_entries WHERE event_id=$2) AS ledger_entries
           FROM public.wallets w WHERE w.id=$1`,
        [walletId, eventId],
      )).rows[0];
      await owner.query("UPDATE public.service_control SET status='EMERGENCY_STOP' WHERE singleton=true");
      try {
        const body = { expected_version: prepared.data.version, amount: '310', cash_received_confirmed: true };
        const denied = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, body, { 'Idempotency-Key': completeKey });
        assert.equal(denied.response.status, 409);
        assert.equal(denied.data.code, 'INVALID_STATE');
        assert.equal(denied.data.current_state_or_query.status, 'INVESTIGATING');
        assert.deepEqual((await owner.query(
          'SELECT status,cash_received_confirmed FROM public.cash_operations WHERE event_id=$1 AND id=$2',
          [eventId, chargeId],
        )).rows[0], { status: 'INVESTIGATING', cash_received_confirmed: true });
        assert.deepEqual((await owner.query(
          'SELECT status,cash_fact,db_outcome FROM public.cash_cases WHERE event_id=$1 AND cash_operation_id=$2',
          [eventId, chargeId],
        )).rows[0], { status: 'INVESTIGATING', cash_fact: 'RECEIVED', db_outcome: 'NOT_COMMITTED' });
        assert.equal(Number((await owner.query(
          "SELECT count(*) FROM public.audit WHERE event_id=$1 AND action='CHARGE_INVESTIGATING' AND target_id=$2",
          [eventId, chargeId],
        )).rows[0].count), 1);
        assert.equal(Number((await owner.query(
          "SELECT count(*) FROM public.outbox WHERE event_id=$1 AND aggregate_id=$2 AND event_type='CHARGE_INVESTIGATING'",
          [eventId, chargeId],
        )).rows[0].count), 1);
        assert.deepEqual((await owner.query(
          `SELECT w.available_amount::text AS amount,w.version::text AS version,
                  (SELECT count(*)::text FROM public.transactions WHERE event_id=$2) AS transactions,
                  (SELECT count(*)::text FROM public.ledger_entries WHERE event_id=$2) AS ledger_entries
             FROM public.wallets w WHERE w.id=$1`,
          [walletId, eventId],
        )).rows[0], before);

        const replay = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, body, { 'Idempotency-Key': completeKey });
        assert.equal(replay.response.status, 409);
        assert.equal(replay.data.code, 'INVALID_STATE');
        assert.equal(Number((await owner.query('SELECT count(*) FROM public.cash_cases WHERE event_id=$1 AND cash_operation_id=$2', [eventId, chargeId])).rows[0].count), 1);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.audit WHERE event_id=$1 AND action='CHARGE_INVESTIGATING' AND target_id=$2", [eventId, chargeId])).rows[0].count), 1);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.outbox WHERE event_id=$1 AND aggregate_id=$2 AND event_type='CHARGE_INVESTIGATING'", [eventId, chargeId])).rows[0].count), 1);
      } finally {
        await owner.query("UPDATE public.service_control SET status='ENABLED' WHERE singleton=true");
      }
    });

    await t.test('failed investigation recording rolls back all service-stop records', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '312' }, {
        'Idempotency-Key': `stopped-rollback-prepare-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      const completeKey = `stopped-rollback-complete-${randomUUID()}`;
      await owner.query("UPDATE public.service_control SET status='EMERGENCY_STOP' WHERE singleton=true");
      await owner.query(`CREATE FUNCTION public.reject_charge_investigation_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test investigation outbox failure'; END $$`);
      await owner.query(`CREATE TRIGGER reject_charge_investigation_outbox BEFORE INSERT ON public.outbox FOR EACH ROW WHEN (NEW.event_type='CHARGE_INVESTIGATING') EXECUTE FUNCTION public.reject_charge_investigation_outbox()`);
      try {
        const failed = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, {
          expected_version: prepared.data.version, amount: '312', cash_received_confirmed: true,
        }, { 'Idempotency-Key': completeKey });
        assert.equal(failed.response.status, 500);
        assert.deepEqual((await owner.query('SELECT status,cash_received_confirmed FROM public.cash_operations WHERE id=$1', [chargeId])).rows[0], {
          status: 'PREPARED', cash_received_confirmed: false,
        });
        assert.equal(Number((await owner.query('SELECT count(*) FROM public.cash_cases WHERE cash_operation_id=$1', [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.audit WHERE action='CHARGE_INVESTIGATING' AND target_id=$1", [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.outbox WHERE aggregate_id=$1 AND event_type='CHARGE_INVESTIGATING'", [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.idempotency_keys WHERE event_id=$1 AND operation='completeCharge' AND key=$2", [eventId, completeKey])).rows[0].count), 0);
      } finally {
        await owner.query('DROP TRIGGER reject_charge_investigation_outbox ON public.outbox');
        await owner.query('DROP FUNCTION public.reject_charge_investigation_outbox()');
        await owner.query("UPDATE public.service_control SET status='ENABLED' WHERE singleton=true");
      }
    });

    await t.test('service stop still validates the requested amount and charge version', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '313' }, {
        'Idempotency-Key': `stopped-invalid-input-prepare-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      await owner.query("UPDATE public.service_control SET status='EMERGENCY_STOP' WHERE singleton=true");
      try {
        const wrongAmount = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, {
          expected_version: prepared.data.version, amount: '314', cash_received_confirmed: true,
        }, { 'Idempotency-Key': `stopped-wrong-amount-${randomUUID()}` });
        assert.equal(wrongAmount.response.status, 409);
        const wrongVersion = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, {
          expected_version: String(BigInt(prepared.data.version) + 1n), amount: '313', cash_received_confirmed: true,
        }, { 'Idempotency-Key': `stopped-wrong-version-${randomUUID()}` });
        assert.equal(wrongVersion.response.status, 409);
        assert.deepEqual((await owner.query('SELECT status,cash_received_confirmed FROM public.cash_operations WHERE id=$1', [chargeId])).rows[0], {
          status: 'PREPARED', cash_received_confirmed: false,
        });
        assert.equal(Number((await owner.query('SELECT count(*) FROM public.cash_cases WHERE cash_operation_id=$1', [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.audit WHERE action='CHARGE_INVESTIGATING' AND target_id=$1", [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.outbox WHERE aggregate_id=$1 AND event_type='CHARGE_INVESTIGATING'", [chargeId])).rows[0].count), 0);
      } finally {
        await owner.query("UPDATE public.service_control SET status='ENABLED' WHERE singleton=true");
      }
    });

    await t.test('service stop does not bypass an active event suspension', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '314' }, {
        'Idempotency-Key': `stopped-suspended-prepare-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      const suspensionId = randomUUID();
      await owner.query('INSERT INTO public.suspensions(id,event_id,reason) VALUES($1,$2,$3)', [suspensionId, eventId, 'Service-stop investigation guard test']);
      await owner.query("UPDATE public.service_control SET status='EMERGENCY_STOP' WHERE singleton=true");
      try {
        const denied = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, {
          expected_version: prepared.data.version, amount: '314', cash_received_confirmed: true,
        }, { 'Idempotency-Key': `stopped-suspended-complete-${randomUUID()}` });
        assert.equal(denied.response.status, 409);
        assert.deepEqual((await owner.query('SELECT status,cash_received_confirmed FROM public.cash_operations WHERE id=$1', [chargeId])).rows[0], {
          status: 'PREPARED', cash_received_confirmed: false,
        });
        assert.equal(Number((await owner.query('SELECT count(*) FROM public.cash_cases WHERE cash_operation_id=$1', [chargeId])).rows[0].count), 0);
      } finally {
        await owner.query('DELETE FROM public.suspensions WHERE id=$1', [suspensionId]);
        await owner.query("UPDATE public.service_control SET status='ENABLED' WHERE singleton=true");
      }
    });

    await t.test('service stop does not let a non-assigned user investigate another operator\'s charge', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '315' }, {
        'Idempotency-Key': `stopped-wrong-operator-prepare-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      await owner.query("UPDATE public.service_control SET status='DRAINING' WHERE singleton=true");
      try {
        const previousAccountId = operator.accountId;
        const previousPublicAccountId = operator.account.account_id;
        let denied: Awaited<ReturnType<typeof call>> | undefined;
        try {
          operator.accountId = eventOwnerId;
          operator.account.account_id = eventOwnerId;
          denied = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, {
            expected_version: prepared.data.version, amount: '315', cash_received_confirmed: true,
          }, { 'Idempotency-Key': `stopped-wrong-operator-complete-${randomUUID()}` });
        } finally {
          operator.accountId = previousAccountId;
          operator.account.account_id = previousPublicAccountId;
        }
        assert.ok(denied);
        assert.equal(denied.response.status, 403);
        assert.deepEqual((await owner.query('SELECT status,cash_received_confirmed FROM public.cash_operations WHERE id=$1', [chargeId])).rows[0], {
          status: 'PREPARED', cash_received_confirmed: false,
        });
        assert.equal(Number((await owner.query('SELECT count(*) FROM public.cash_cases WHERE cash_operation_id=$1', [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.audit WHERE action='CHARGE_INVESTIGATING' AND target_id=$1", [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.outbox WHERE aggregate_id=$1 AND event_type='CHARGE_INVESTIGATING'", [chargeId])).rows[0].count), 0);
      } finally {
        await owner.query("UPDATE public.service_control SET status='ENABLED' WHERE singleton=true");
      }
    });

    await t.test('service stop does not let an unauthorized user create an investigation', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '320' }, {
        'Idempotency-Key': `stopped-unauthorized-prepare-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      const unauthorizedAccountId = randomUUID();
      await owner.query('INSERT INTO public.accounts(id) VALUES($1)', [unauthorizedAccountId]);
      await owner.query("UPDATE public.service_control SET status='CLOSED' WHERE singleton=true");
      try {
        const previousAccountId = operator.accountId;
        const previousPublicAccountId = operator.account.account_id;
        let denied: Awaited<ReturnType<typeof call>> | undefined;
        try {
          operator.accountId = unauthorizedAccountId;
          operator.account.account_id = unauthorizedAccountId;
          denied = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, {
            expected_version: prepared.data.version, amount: '320', cash_received_confirmed: true,
          }, { 'Idempotency-Key': `stopped-unauthorized-complete-${randomUUID()}` });
        } finally {
          operator.accountId = previousAccountId;
          operator.account.account_id = previousPublicAccountId;
        }
        assert.ok(denied);
        assert.equal(denied.response.status, 403);
        assert.deepEqual((await owner.query('SELECT status,cash_received_confirmed FROM public.cash_operations WHERE id=$1', [chargeId])).rows[0], {
          status: 'PREPARED', cash_received_confirmed: false,
        });
        assert.equal(Number((await owner.query('SELECT count(*) FROM public.cash_cases WHERE cash_operation_id=$1', [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.audit WHERE action='CHARGE_INVESTIGATING' AND target_id=$1", [chargeId])).rows[0].count), 0);
        assert.equal(Number((await owner.query("SELECT count(*) FROM public.outbox WHERE aggregate_id=$1 AND event_type='CHARGE_INVESTIGATING'", [chargeId])).rows[0].count), 0);
      } finally {
        await owner.query("UPDATE public.service_control SET status='ENABLED' WHERE singleton=true");
      }
    });

    await t.test('completion after the charge window closes records received cash for investigation', async () => {
      const raw = await seedToken();
      const prepared = await call('POST', `/v1/events/${eventId}/charges`, { identity_token: raw, amount: '350' }, {
        'Idempotency-Key': `window-crossing-${randomUUID()}`,
      });
      assert.equal(prepared.response.status, 201);
      const chargeId = prepared.data.charge_id as string;
      const completeKey = `closed-window-complete-${randomUUID()}`;
      const before = (await owner.query(
        `SELECT w.available_amount::text AS amount,w.version::text AS version,
                (SELECT count(*)::text FROM public.transactions WHERE event_id=$2) AS transactions,
                (SELECT count(*)::text FROM public.ledger_entries WHERE event_id=$2) AS ledger_entries
           FROM public.wallets w WHERE w.id=$1`,
        [walletId, eventId],
      )).rows[0];
      const previousWindow = (await owner.query('SELECT settings->\'charge_window\' AS charge_window FROM public.event_settings WHERE event_id=$1', [eventId])).rows[0].charge_window;
      await owner.query(
        `UPDATE public.event_settings
            SET settings=jsonb_set(settings,'{charge_window,ends_at}',to_jsonb($2::text))
          WHERE event_id=$1`,
        [eventId, new Date(Date.now() - 1000).toISOString()],
      );
      try {
        const denied = await call('POST', `/v1/events/${eventId}/charges/${chargeId}/complete`, {
          expected_version: prepared.data.version,
          amount: '350',
          cash_received_confirmed: true,
        }, { 'Idempotency-Key': completeKey });
        assert.equal(denied.response.status, 409);
        assert.equal(denied.data.code, 'INVALID_STATE');
        assert.equal(denied.data.current_state_or_query.status, 'INVESTIGATING');
        const operation = (await owner.query('SELECT status,cash_received_confirmed FROM public.cash_operations WHERE id=$1', [chargeId])).rows[0];
        assert.deepEqual(operation, { status: 'INVESTIGATING', cash_received_confirmed: true });
        const investigation = (await owner.query(
          `SELECT status,cash_fact,db_outcome FROM public.cash_cases WHERE cash_operation_id=$1`,
          [chargeId],
        )).rows[0];
        assert.deepEqual(investigation, { status: 'INVESTIGATING', cash_fact: 'RECEIVED', db_outcome: 'NOT_COMMITTED' });
        assert.equal(Number((await owner.query(
          "SELECT count(*) FROM public.audit WHERE event_id=$1 AND action='CHARGE_INVESTIGATING' AND target_id=$2",
          [eventId, chargeId],
        )).rows[0].count), 1);
        assert.equal(Number((await owner.query(
          "SELECT count(*) FROM public.outbox WHERE event_id=$1 AND aggregate_id=$2 AND event_type='CHARGE_INVESTIGATING'",
          [eventId, chargeId],
        )).rows[0].count), 1);
        const savedResult = (await owner.query(
          `SELECT status,rejection_code FROM public.idempotency_keys WHERE event_id=$1 AND operation='completeCharge' AND key=$2`,
          [eventId, completeKey],
        )).rows[0];
        assert.deepEqual(savedResult, { status: 'REJECTED', rejection_code: 'INVALID_STATE' });
        const recovered = await call('GET', `/v1/events/${eventId}/transaction-results?operation=completeCharge`, undefined, {
          'Idempotency-Key': completeKey,
        });
        assert.equal(recovered.response.status, 200);
        assert.deepEqual(recovered.data.rejection, {
          code: 'INVALID_STATE',
          message: '要求は確定的に拒否されました。',
        });
        assert.deepEqual((await owner.query(
          `SELECT w.available_amount::text AS amount,w.version::text AS version,
                  (SELECT count(*)::text FROM public.transactions WHERE event_id=$2) AS transactions,
                  (SELECT count(*)::text FROM public.ledger_entries WHERE event_id=$2) AS ledger_entries
             FROM public.wallets w WHERE w.id=$1`,
          [walletId, eventId],
        )).rows[0], before);
      } finally {
        await owner.query(
          `UPDATE public.event_settings SET settings=jsonb_set(settings,'{charge_window}', $2::jsonb) WHERE event_id=$1`,
          [eventId, JSON.stringify(previousWindow)],
        );
      }
    });
  } finally {
    await pool.end();
    await owner.end();
    await db.stop();
  }
});
