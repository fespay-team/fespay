import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { createAuth } from '../src/auth.js';
import { SESSION_COOKIE } from '../src/auth-tokens.js';
import { clientRevisions } from '../src/client-policy.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { createSessionApi } from '../src/session-api.js';
import { setTimeout as delay } from 'node:timers/promises';
import { createBusinessSessionFixture } from './business-session-fixture.js';
import { financialSettings, insertFinancialPolicy } from './financial-policy-fixture.js';
import { startDatabase } from './database.js';

test('reception QR issuance through the session API and PostgreSQL', { timeout: 120000 }, async (t) => {
  const db = await startDatabase();
  const owner = new Pool({ connectionString: db.adminUrl });
  const pool = new Pool({ connectionString: db.appUrl });
  let failure: unknown;
  try {
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    const config = readConfig({
      DATABASE_URL: db.appUrl,
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      APP_ORIGIN: 'https://fespay.test',
    });
    const delivered = new Map<string, string>();
    const auth = createAuth(config, pool, async (message) => {
      delivered.set(message.email, message.url);
    });
    const api = createApp(async () => {}, createSessionApi(config, auth, pool));
    const postHeaders = { 'content-type': 'application/json', origin: config.origin };
    const internal = (path: string, body: object) => auth.handler(new Request(config.origin + '/api/auth/' + path, {
      method: 'POST', headers: postHeaders, body: JSON.stringify(body),
    }));
    const user = { email: 'qr-participant@example.test', password: randomBytes(24).toString('hex') };
    assert.equal((await internal('sign-up/email', { ...user, name: 'Participant' })).status, 200);
    const verificationUrl = delivered.get(user.email);
    assert.ok(verificationUrl);
    assert.ok((await auth.handler(new Request(verificationUrl))).status < 400);
    const login = await internal('sign-in/email', user);
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie()
      .find((value) => value.startsWith(SESSION_COOKIE + '='))?.split(';')[0];
    assert.ok(cookie);
    const subject = randomUUID();
    const eventId = randomUUID();
    const otherEvent = randomUUID();
    const privateEvent = randomUUID();
    const eventOwner = randomUUID();
    const member = randomUUID();
    const authUser = (await owner.query('SELECT id FROM auth."user" WHERE email=$1', [user.email])).rows[0].id;
    await owner.query('INSERT INTO public.accounts(id,auth_user_ref) VALUES($1,$2),($3,NULL)',
      [subject, authUser, eventOwner]);
    await owner.query(
      'INSERT INTO public.account_profiles(id,account_id,email,display_name,email_verified_at) VALUES($1,$2,$3,$4,now())',
      [randomUUID(), subject, user.email, 'Participant'],
    );
    await owner.query(
      `INSERT INTO public.events(id,owner_account_id,name,lifecycle,guide_public,starts_at,ends_at)
       VALUES($1,$5,'Reception','RUNNING',true,now()-interval '1 day',now()+interval '1 day'),
             ($3,$2,'Other','RUNNING',true,now()-interval '1 day',now()+interval '1 day'),
             ($4,$5,'Private','RUNNING',false,now()-interval '1 day',now()+interval '1 day')`,
      [eventId, subject, otherEvent, privateEvent, eventOwner],
    );
    await owner.query(
      "INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by) VALUES($1,$2,1,'{}',now(),$3)",
      [randomUUID(), eventId, subject],
    );
    await owner.query(
      "INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at) VALUES($1,$2,$3,'ACTIVE',1,now())",
      [member, eventId, subject],
    );
    await owner.query('INSERT INTO public.wallets(id,event_id,account_id) VALUES($1,$2,$3)',
      [randomUUID(), eventId, subject]);
    const shop = randomUUID();
    const product = randomUUID();
    await owner.query("INSERT INTO public.shops(id,event_id,name,status) VALUES($1,$2,'Stock','OPEN')", [shop, eventId]);
    await owner.query(
      "INSERT INTO public.products(id,event_id,shop_id,name,price,status) VALUES($1,$2,$3,'Item',100,'ON_SALE')",
      [product, eventId, shop],
    );
    await owner.query(
      'INSERT INTO public.inventory(id,event_id,shop_id,product_id,on_hand) VALUES($1,$2,$3,$4,5)',
      [randomUUID(), eventId, shop, product],
    );

    const context = await api.request(config.origin + '/v1/auth/context', { headers: { cookie } });
    assert.equal(context.status, 200);
    const headers = {
      ...postHeaders, cookie, 'X-CSRF-Token': (await context.json()).csrf_token as string,
      'X-FesPay-Client-Revision': '1',
    };
    const body = { event_id: eventId, purpose: 'RECEPTION_IDENTITY' };
    const issue = (input: object = body, extra: Record<string, string> = {}) =>
      api.request(config.origin + '/v1/qr-tokens', {
        method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(input),
      });
    const rejected = async (res: Response, status: number, code: string) => {
      assert.equal(res.status, status);
      const data = await res.json();
      assert.equal(data.code, code);
      assert.ok(data.request_id);
      assert.equal(data.token, undefined);
      return data;
    };
    const tokenRows = async () => (await owner.query('SELECT * FROM public.tokens ORDER BY id')).rows;
    const audits = async () => (await owner.query('SELECT * FROM public.audit ORDER BY id')).rows;
    const businessRows = async () => Promise.all(
      ['wallets', 'ledger_entries', 'transactions', 'cash_operations', 'inventory', 'outbox']
        .map(async (table) => (await owner.query(`SELECT * FROM public.${table} ORDER BY id`)).rows),
    );
    const snapshot = async () => ({ tokens: await tokenRows(), audit: await audits(), business: await businessRows() });

    await t.test('issues an independent 60-second token, stores only its hash, and leaves money and stock unchanged', async () => {
      const before = await snapshot();
      const beforeClock = (await owner.query('SELECT clock_timestamp()::text AS at')).rows[0].at;
      const first = await issue();
      const afterClock = (await owner.query('SELECT clock_timestamp()::text AS at')).rows[0].at;
      assert.equal(first.status, 201);
      assert.equal(first.headers.get('Content-Type'), 'application/json');
      assert.equal(first.headers.get('Cache-Control'), 'no-store');
      assert.equal(first.headers.get('X-FesPay-Contract-Revision'), '1');
      assert.equal(first.headers.get('X-FesPay-Min-Write-Revision'), '1');
      const qr = await first.json();
      assert.deepEqual(Object.keys(qr).sort(), ['event_id', 'expires_at', 'purpose', 'token']);
      assert.equal(qr.event_id, eventId);
      assert.equal(qr.purpose, 'RECEPTION_IDENTITY');
      assert.match(qr.token, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(Buffer.from(qr.token, 'base64url').length, 32);
      const digest = createHash('sha256').update(qr.token, 'utf8').digest();
      const stored = (await owner.query(
        `SELECT *, expires_at - interval '60 seconds' BETWEEN $2::timestamptz AND $3::timestamptz AS clock_valid
           FROM public.tokens WHERE token_hash=$1`, [digest, beforeClock, afterClock],
      )).rows[0];
      assert.ok(stored);
      assert.deepEqual(stored.token_hash, digest);
      assert.equal(stored.event_id, eventId);
      assert.equal(stored.subject_account_id, subject);
      assert.equal(stored.purpose, 'RECEPTION');
      assert.equal(stored.expires_at.toISOString(), qr.expires_at);
      assert.equal(stored.clock_valid, true);
      for (const field of ['resource_id', 'binding_hash', 'consumed_at', 'revoked_at'])
        assert.equal(stored[field], null);

      const issuedRows = await tokenRows();
      const second = await issue();
      assert.equal(second.status, 201);
      const next = await second.json();
      assert.notEqual(next.token, qr.token);
      const after = await snapshot();
      const nextDigest = createHash('sha256').update(next.token, 'utf8').digest();
      const nextStored = after.tokens.find((row) => row.token_hash.equals(nextDigest));
      assert.ok(nextStored);
      assert.equal(nextStored.expires_at.toISOString(), next.expires_at);
      assert.equal(after.tokens.length, before.tokens.length + 2);
      assert.deepEqual(after.tokens.filter((row) => !row.token_hash.equals(nextDigest)), issuedRows);
      assert.equal(after.audit.filter((row) => row.action === 'RECEPTION_QR_ISSUED').length,
        before.audit.filter((row) => row.action === 'RECEPTION_QR_ISSUED').length + 2);
      const serialized = JSON.stringify(after);
      for (const token of [qr.token, next.token]) {
        assert.equal(serialized.includes(token), false);
        assert.equal(serialized.includes(Buffer.from(token).toString('hex')), false);
      }
      assert.deepEqual(after.business, before.business);
    });

    const raiseMinimum = (subtest: import('node:test').TestContext) => {
      const revisions: Readonly<Record<keyof typeof clientRevisions, number>> = clientRevisions;
      subtest.mock.property(revisions, 'current_revision', 3);
      subtest.mock.property(revisions, 'minimum_write_revision', 2);
    };
    const assertRevisionHeaders = (response: Response) => {
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.equal(response.headers.get('X-FesPay-Contract-Revision'), String(clientRevisions.current_revision));
      assert.equal(response.headers.get('X-FesPay-Min-Write-Revision'), String(clientRevisions.minimum_write_revision));
    };
    const assertUpdateRequired = async (response: Response) => {
      assertRevisionHeaders(response);
      const error = await rejected(response, 409, 'CLIENT_UPDATE_REQUIRED');
      assert.equal(error.retryable, false);
      assert.deepEqual(error.update_hint, { ...clientRevisions, policy_path: '/v1/client-policy' });
    };

    await t.test('M01-01: raising the write minimum rejects revision 1 without issuing a QR', async (subtest) => {
      raiseMinimum(subtest);
      const before = await snapshot();
      await assertUpdateRequired(await issue(body, { 'X-FesPay-Client-Revision': '1' }));
      assert.deepEqual(await snapshot(), before);
    });

    await t.test('M01-02: the minimum write revision can issue one QR below the current revision', async (subtest) => {
      raiseMinimum(subtest);
      const before = await snapshot();
      const response = await issue(body, { 'X-FesPay-Client-Revision': '2' });
      assert.equal(response.status, 201);
      assertRevisionHeaders(response);
      const digest = createHash('sha256').update((await response.json()).token).digest();
      const after = await snapshot();
      assert.equal(after.tokens.length, before.tokens.length + 1);
      const issued = after.tokens.find((row) => row.token_hash.equals(digest));
      assert.ok(issued);
      assert.equal(issued.purpose, 'RECEPTION');
      assert.equal(issued.event_id, eventId);
      assert.equal(issued.subject_account_id, subject);
      assert.deepEqual(after.tokens.filter((row) => row.id !== issued.id), before.tokens);
      assert.equal(after.audit.length, before.audit.length + 1);
      assert.equal(after.audit.filter((row) => row.action === 'RECEPTION_QR_ISSUED' &&
        row.target_id === issued.id && row.event_id === eventId && row.actor_account_id === subject).length, 1);
      assert.deepEqual(after.business, before.business);
    });

    await t.test('M01-03: a missing client revision is treated as zero without writes', async () => {
      const before = await snapshot();
      const withoutRevision = new Headers(headers);
      withoutRevision.delete('X-FesPay-Client-Revision');
      await assertUpdateRequired(await api.request(config.origin + '/v1/qr-tokens', {
        method: 'POST', headers: withoutRevision, body: JSON.stringify(body),
      }));
      assert.deepEqual(await snapshot(), before);
    });

    await t.test('rejects bad credentials, non-participants, disallowed events and invalid requests without writes', async () => {
      const before = await snapshot();
      await rejected(await issue(body, { cookie: '' }), 401, 'AUTH_REQUIRED');
      await rejected(await issue(body, { cookie: SESSION_COOKIE + '=invalid' }), 401, 'AUTH_REQUIRED');
      await rejected(await issue(body, { origin: 'https://other.test' }), 403, 'CSRF_INVALID');
      await rejected(await issue(body, { 'X-CSRF-Token': 'invalid' }), 403, 'CSRF_INVALID');
      const oldClient = await rejected(await issue(body, { 'X-FesPay-Client-Revision': '0' }), 409, 'CLIENT_UPDATE_REQUIRED');
      assert.equal(oldClient.update_hint.minimum_write_revision, 1);
      await rejected(await issue(body, { 'X-FesPay-Client-Revision': '1.0' }), 422, 'VALIDATION_ERROR');
      await rejected(await issue({ ...body, event_id: otherEvent }), 403, 'FORBIDDEN');
      await rejected(await issue({ ...body, event_id: privateEvent }), 404, 'RESOURCE_NOT_FOUND');
      await rejected(await issue({ ...body, event_id: randomUUID() }), 404, 'RESOURCE_NOT_FOUND');
      for (const input of [
        { ...body, purpose: 'PAYMENT_B' },
        { ...body, purpose: 'INVALID' },
        { ...body, payment_request_id: randomUUID() },
        { ...body, subject_account_id: randomUUID() },
        { ...body, event_id: 'invalid' },
      ]) await rejected(await issue(input), 422, 'VALIDATION_ERROR');

      await owner.query("UPDATE public.accounts SET status='SUSPENDED' WHERE id=$1", [subject]);
      try {
        await rejected(await issue(), 403, 'FORBIDDEN');
      } finally {
        await owner.query("UPDATE public.accounts SET status='ACTIVE' WHERE id=$1", [subject]);
      }
      await owner.query("UPDATE public.memberships SET status='LEFT' WHERE id=$1", [member]);
      try {
        await rejected(await issue(), 403, 'FORBIDDEN');
      } finally {
        await owner.query("UPDATE public.memberships SET status='ACTIVE' WHERE id=$1", [member]);
      }
      try {
        for (const lifecycle of ['DRAFT', 'COMPLETED']) {
          await owner.query('UPDATE public.events SET lifecycle=$2 WHERE id=$1', [eventId, lifecycle]);
          await rejected(await issue(), 409, 'INVALID_STATE');
        }
      } finally {
        await owner.query("UPDATE public.events SET lifecycle='RUNNING' WHERE id=$1", [eventId]);
      }
      assert.deepEqual(await snapshot(), before);
    });

    await t.test('rolls back an inserted token if the issuance transaction fails', async () => {
      const before = await snapshot();
      await owner.query(
        `CREATE FUNCTION public.test_reject_qr_insert() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'test QR storage failure'; END;
         $$`,
      );
      await owner.query(
        `CREATE TRIGGER test_reject_qr_insert AFTER INSERT ON public.tokens
         FOR EACH ROW WHEN (NEW.purpose='RECEPTION') EXECUTE FUNCTION public.test_reject_qr_insert()`,
      );
      try {
        await rejected(await issue(), 503, 'DB_UNAVAILABLE');
        assert.deepEqual(await snapshot(), before);
      } finally {
        await owner.query('DROP TRIGGER test_reject_qr_insert ON public.tokens');
        await owner.query('DROP FUNCTION public.test_reject_qr_insert()');
      }
    });

    await t.test('an issuance audit failure rolls back the inserted QR and allows a fresh issuance', async () => {
      const before = await snapshot();
      await owner.query(`
        CREATE SEQUENCE public.test_qr_audit_attempt;
        CREATE FUNCTION public.reject_qr_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF EXISTS (SELECT 1 FROM public.tokens WHERE id=NEW.target_id AND purpose='RECEPTION') THEN
            PERFORM nextval('public.test_qr_audit_attempt');
          END IF;
          RAISE EXCEPTION 'test issuance audit failure';
        END $$;
        GRANT USAGE ON SEQUENCE public.test_qr_audit_attempt TO fespay_app;
        CREATE TRIGGER reject_qr_audit BEFORE INSERT ON public.audit
          FOR EACH ROW WHEN (NEW.action='RECEPTION_QR_ISSUED')
          EXECUTE FUNCTION public.reject_qr_audit();
      `);
      try {
        await rejected(await issue(), 503, 'DB_UNAVAILABLE');
        // Sequence increments survive rollback, proving the trigger saw the inserted token.
        assert.equal((await owner.query('SELECT is_called FROM public.test_qr_audit_attempt')).rows[0].is_called, true);
        assert.deepEqual(await snapshot(), before);
      } finally {
        await owner.query(`DROP TRIGGER reject_qr_audit ON public.audit;
          DROP FUNCTION public.reject_qr_audit();
          DROP SEQUENCE public.test_qr_audit_attempt`);
      }
      const recovered = await issue();
      assert.equal(recovered.status, 201);
      const digest = createHash('sha256').update((await recovered.json()).token).digest();
      const after = await snapshot();
      const issued = after.tokens.find((row) => row.token_hash.equals(digest));
      assert.ok(issued);
      assert.deepEqual(after.tokens.filter((row) => row.id !== issued.id), before.tokens);
      assert.equal(after.audit.length, before.audit.length + 1);
      assert.equal(after.audit.filter((row) =>
        row.action === 'RECEPTION_QR_ISSUED' && row.target_id === issued.id).length, 1);
      assert.deepEqual(after.business, before.business);
    });

    await t.test('cannot issue with the revoked current session and retains previously issued QR rows', async () => {
      const before = await tokenRows();
      const revoke = await api.request(config.origin + '/v1/auth/sessions/revoke', {
        method: 'POST', headers, body: JSON.stringify({ scope: 'CURRENT' }),
      });
      assert.equal(revoke.status, 200);
      assert.equal((await revoke.json()).current_session_revoked, true);
      const afterLogout = await snapshot();
      assert.deepEqual(afterLogout.tokens, before);
      await rejected(await issue(), 401, 'AUTH_REQUIRED');
      assert.deepEqual(await snapshot(), afterLogout);
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    for (const close of [() => pool.end(), () => owner.end(), () => db.stop()]) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'QR issuance cleanup failed', { cause: failure });
  }
});

test('issued reception QR tokens can be prepared exactly once through the session API', { timeout: 120000 }, async (t) => {
  const db = await startDatabase();
  const owner = new Pool({ connectionString: db.adminUrl });
  const pool = new Pool({ connectionString: db.appUrl });
  try {
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    const { app, config, login } = createBusinessSessionFixture(owner, pool, db.appUrl);
    const visitor = await login('qr-flow-visitor');
    const operator = await login('qr-flow-operator');
    const secondOperator = await login('qr-flow-second-operator');
    const eventId = randomUUID();
    const otherEvent = randomUUID();
    const eventOwner = randomUUID();
    const amount = '350';
    const now = Date.now();
    const startsAt = new Date(now - 3600_000).toISOString();
    const endsAt = new Date(now + 3600_000).toISOString();
    const settings = financialSettings({ starts_at: startsAt, ends_at: endsAt });

    await owner.query(`UPDATE public.auth_contexts
      SET business_mfa_verified_at=clock_timestamp(),last_business_activity_at=clock_timestamp()
      WHERE account_id=ANY($1::uuid[])`, [[operator.id, secondOperator.id]]);
    await owner.query("INSERT INTO public.service_control(id,status) VALUES($1,'ENABLED')", [randomUUID()]);

    await owner.query('INSERT INTO public.accounts(id) VALUES($1)', [eventOwner]);
    for (const event of [eventId, otherEvent]) {
      await owner.query(`INSERT INTO public.events(id,owner_account_id,name,lifecycle,starts_at,ends_at)
        VALUES($1,$2,'QR charge fixture','RUNNING',$3,$4)`, [event, eventOwner, startsAt, endsAt]);
      await owner.query(`INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by)
        VALUES($1,$2,1,'{}',$3,$4)`, [randomUUID(), event, startsAt, eventOwner]);
      await insertFinancialPolicy(owner, event, eventOwner, 1, settings);
      await owner.query(`INSERT INTO public.event_settings(id,event_id,policy_version,settings,financial_policy_version)
        VALUES($1,$2,1,$3,1)`, [randomUUID(), event, JSON.stringify(settings)]);
      await owner.query(`INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at)
        VALUES($1,$2,$3,'ACTIVE',1,$4)`, [randomUUID(), event, visitor.id, startsAt]);
      await owner.query('INSERT INTO public.wallets(id,event_id,account_id) VALUES($1,$2,$3)',
        [randomUUID(), event, visitor.id]);
      for (const actor of [operator, secondOperator]) {
        const grant = randomUUID();
        await owner.query(`INSERT INTO public.grants(id,event_id,account_id,role,granted_by)
          VALUES($1,$2,$3,'EVENT_OPERATOR',$4)`, [grant, event, actor.id, eventOwner]);
        await owner.query(`INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,permission)
          VALUES($1,$2,$3,$4,'CHARGE')`, [randomUUID(), event, grant, actor.id]);
      }
    }

    const shop = randomUUID();
    const product = randomUUID();
    await owner.query("INSERT INTO public.shops(id,event_id,name,status) VALUES($1,$2,'QR stock fixture','OPEN')", [shop, eventId]);
    await owner.query(`INSERT INTO public.products(id,event_id,shop_id,name,price,status)
      VALUES($1,$2,$3,'Item',100,'ON_SALE')`, [product, eventId, shop]);
    await owner.query('INSERT INTO public.inventory(id,event_id,shop_id,product_id,on_hand) VALUES($1,$2,$3,$4,5)',
      [randomUUID(), eventId, shop, product]);

    const post = async (actor: typeof visitor, path: string, body: object, key?: string): Promise<Response> =>
      app.request(config.origin + path, {
        method: 'POST',
        headers: {
          cookie: actor.cookie, origin: config.origin, 'content-type': 'application/json',
          'X-CSRF-Token': actor.csrf, 'X-FesPay-Client-Revision': '1',
          ...(key === undefined ? {} : { 'Idempotency-Key': key }),
        },
        body: JSON.stringify(body),
      });
    const issue = async () => {
      const response = await post(visitor, '/v1/qr-tokens', { event_id: eventId, purpose: 'RECEPTION_IDENTITY' });
      assert.equal(response.status, 201);
      const data: { token?: unknown } = await response.json();
      assert.ok(typeof data.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(data.token));
      return data.token;
    };
    const prepare = (token: string, key: string, actor = operator, event = eventId) =>
      post(actor, `/v1/events/${event}/charges`, { identity_token: token, amount }, key);
    const assertError = async (response: Response, status: number, code: string) => {
      assert.equal(response.status, status);
      const result = await response.json();
      assert.equal(result.code, code);
      assert.ok(result.request_id);
    };
    const hash = (token: string) => createHash('sha256').update(token).digest();
    const tokenState = async (token: string) => (await owner.query(
      'SELECT id,consumed_at,version::text FROM public.tokens WHERE token_hash=$1', [hash(token)],
    )).rows[0];
    const financialState = async () => Promise.all(
      ['wallets', 'transactions', 'ledger_entries', 'inventory']
        .map(async (table) => (await owner.query(`SELECT * FROM public.${table} ORDER BY id`)).rows),
    );
    const state = async () => ({
      financial: await financialState(),
      operations: (await owner.query('SELECT * FROM public.cash_operations ORDER BY id')).rows,
      keys: (await owner.query('SELECT * FROM public.idempotency_keys ORDER BY id')).rows,
      audit: (await owner.query('SELECT * FROM public.audit ORDER BY id')).rows,
      outbox: (await owner.query('SELECT * FROM public.outbox ORDER BY id')).rows,
    });

    const assertPrepared = async (response: Response, actor: typeof operator, key: string, token: string,
      before: Awaited<ReturnType<typeof state>>, beforeToken: Awaited<ReturnType<typeof tokenState>>) => {
      assert.equal(response.status, 201);
      const prepared = await response.json();
      assert.equal(prepared.status, 'PREPARED');
      assert.equal(prepared.event_id, eventId);
      assert.equal(prepared.target.account_id, visitor.id);
      assert.equal(prepared.amount, amount);
      assert.equal(prepared.assigned_operator_account_id, actor.id);
      const after = await state();
      const added = after.operations.filter((row) => row.id === prepared.charge_id);
      assert.equal(added.length, 1);
      assert.equal(added[0].status, 'PREPARED');
      assert.equal(added[0].event_id, eventId);
      assert.equal(added[0].account_id, visitor.id);
      assert.equal(added[0].operator_account_id, actor.id);
      assert.equal(added[0].amount, amount);
      assert.equal(added[0].cash_received_confirmed, false);
      assert.equal(added[0].transaction_id, null);
      assert.deepEqual(after.operations.filter((row) => row.id !== prepared.charge_id), before.operations);
      const stored = await tokenState(token);
      assert.ok(stored.consumed_at instanceof Date);
      assert.equal(stored.version, String(BigInt(beforeToken.version) + 1n));
      assert.deepEqual((await owner.query(`SELECT status,result_kind,result_resource_id FROM public.idempotency_keys
        WHERE event_id=$1 AND actor_account_id=$2 AND operation='prepareCharge' AND key=$3`,
      [eventId, actor.id, key])).rows, [{ status: 'SUCCEEDED', result_kind: 'CHARGE', result_resource_id: prepared.charge_id }]);
      assert.equal(after.keys.length, before.keys.length + 1);
      const audits = after.audit.filter((row) => row.action === 'CHARGE_PREPARED');
      const events = after.outbox.filter((row) => row.event_type === 'CHARGE_PREPARED');
      assert.equal(audits.length, before.audit.filter((row) => row.action === 'CHARGE_PREPARED').length + 1);
      assert.equal(events.length, before.outbox.filter((row) => row.event_type === 'CHARGE_PREPARED').length + 1);
      const audit = audits.filter((row) => row.target_id === prepared.charge_id);
      const outbox = events.filter((row) => row.aggregate_id === prepared.charge_id);
      assert.equal(audit.length, 1);
      assert.equal(audit[0].event_id, eventId);
      assert.equal(audit[0].actor_account_id, actor.id);
      assert.equal(audit[0].target_type, 'CASH_OPERATION');
      assert.equal(outbox.length, 1);
      assert.equal(outbox[0].event_id, eventId);
      assert.equal(outbox[0].aggregate_type, 'CASH_OPERATION');
      assert.equal(outbox[0].payload.charge_id, prepared.charge_id);
      assert.deepEqual(after.financial, before.financial);
      return prepared.charge_id as string;
    };

    await t.test('a real issuance prepares a charge, replays by original key, and rejects reuse by another key', async () => {
      const token = await issue();
      const key = randomUUID();
      const before = await state();
      const beforeToken = await tokenState(token);
      assert.equal(beforeToken.consumed_at, null);
      const chargeId = await assertPrepared(await prepare(token, key), operator, key, token, before, beforeToken);
      const after = await state();
      const afterToken = await tokenState(token);

      const replay = await prepare(token, key);
      assert.equal(replay.status, 201);
      assert.equal((await replay.json()).charge_id, chargeId);
      const lookup = await app.request(config.origin + '/v1/events/' + eventId + '/transaction-results?operation=prepareCharge', {
        headers: { cookie: operator.cookie, 'Idempotency-Key': key },
      });
      assert.equal(lookup.status, 200);
      const recovered = await lookup.json();
      assert.equal(recovered.status, 'SUCCEEDED');
      assert.equal(recovered.resource.resource_id, chargeId);
      assert.equal(recovered.resource.status, 'PREPARED');
      assert.deepEqual(await state(), after);
      assert.deepEqual(await tokenState(token), afterToken);

      await assertError(await prepare(token, randomUUID()), 409, 'TOKEN_CONSUMED');
      assert.deepEqual(await state(), after);
      assert.deepEqual(await tokenState(token), afterToken);
    });

    const assertUnconsumedRejection = async (token: string, status: number, code: string, event = eventId) => {
      const before = await state();
      const beforeToken = await tokenState(token);
      assert.equal(beforeToken.consumed_at, null);
      await assertError(await prepare(token, randomUUID(), operator, event), status, code);
      assert.deepEqual(await tokenState(token), beforeToken);
      assert.deepEqual(await state(), before);
    };

    await t.test('an issued QR past its expiry is rejected without consuming it', async () => {
      const token = await issue();
      await owner.query("UPDATE public.tokens SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [hash(token)]);
      await assertUnconsumedRejection(token, 409, 'TOKEN_EXPIRED');
    });

    await t.test('a QR issued for another event is rejected despite current charge access there', async () => {
      await assertUnconsumedRejection(await issue(), 409, 'TOKEN_EXPIRED', otherEvent);
    });

    await t.test('the target account being suspended after issuance prevents preparation', async () => {
      const token = await issue();
      await owner.query("UPDATE public.accounts SET status='SUSPENDED' WHERE id=$1", [visitor.id]);
      try {
        await assertUnconsumedRejection(token, 409, 'INVALID_STATE');
      } finally {
        await owner.query("UPDATE public.accounts SET status='ACTIVE' WHERE id=$1", [visitor.id]);
      }
    });

    await t.test('the target membership being suspended after issuance prevents preparation', async () => {
      const token = await issue();
      await owner.query("UPDATE public.memberships SET status='SUSPENDED' WHERE event_id=$1 AND account_id=$2", [eventId, visitor.id]);
      try {
        await assertUnconsumedRejection(token, 409, 'INVALID_STATE');
      } finally {
        await owner.query("UPDATE public.memberships SET status='ACTIVE' WHERE event_id=$1 AND account_id=$2", [eventId, visitor.id]);
      }
    });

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

    await t.test('two concurrent operators can prepare only one charge with the same issued QR', async () => {
      const token = await issue();
      const firstKey = randomUUID();
      const secondKey = randomUUID();
      const before = await state();
      const beforeToken = await tokenState(token);
      const gate = await owner.connect();
      const requests: Promise<Response>[] = [];
      let failure: unknown;
      try {
        await gate.query('BEGIN');
        const { pid } = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0];
        await gate.query('SELECT id FROM public.tokens WHERE id=$1 FOR UPDATE', [beforeToken.id]);
        requests.push(prepare(token, firstKey));
        const firstPid = await waitForBlockedQuery(pid, 'FROM public.tokens WHERE id=');
        requests.push(prepare(token, secondKey, secondOperator));
        await waitForBlockedQuery(firstPid, 'FROM public.events WHERE id=');
        await gate.query('COMMIT');
        const [winner, loser] = await Promise.all(requests);
        await assertPrepared(winner, operator, firstKey, token, before, beforeToken);
        await assertError(loser, 409, 'TOKEN_CONSUMED');
        assert.equal((await owner.query(`SELECT id FROM public.idempotency_keys
          WHERE event_id=$1 AND actor_account_id=$2 AND operation='prepareCharge' AND key=$3`,
        [eventId, secondOperator.id, secondKey])).rowCount, 0);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        const cleanupErrors: unknown[] = [];
        let discard = false;
        try {
          await gate.query('ROLLBACK');
        } catch (error) {
          cleanupErrors.push(error);
          discard = true;
        }
        try {
          if (discard) gate.release(true);
          else gate.release();
        } catch (error) {
          cleanupErrors.push(error);
        }
        for (const result of await Promise.allSettled(requests)) {
          if (result.status === 'rejected') cleanupErrors.push(result.reason);
        }
        if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'QR concurrency cleanup failed', { cause: failure });
      }
    });

    await t.test('a failure after QR consumption rolls back preparation and the original request can retry', async () => {
      const token = await issue();
      const key = randomUUID();
      const before = await state();
      const beforeToken = await tokenState(token);
      await owner.query(`CREATE FUNCTION public.reject_prepared_qr_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'test QR preparation outbox failure'; END $$;
        CREATE TRIGGER reject_prepared_qr_outbox BEFORE INSERT ON public.outbox
          FOR EACH ROW WHEN (NEW.event_type='CHARGE_PREPARED')
          EXECUTE FUNCTION public.reject_prepared_qr_outbox()`);
      try {
        await assertError(await prepare(token, key), 503, 'DB_UNAVAILABLE');
        assert.deepEqual(await tokenState(token), beforeToken);
        assert.deepEqual(await state(), before);
      } finally {
        await owner.query(`DROP TRIGGER reject_prepared_qr_outbox ON public.outbox;
          DROP FUNCTION public.reject_prepared_qr_outbox()`);
      }
      await assertPrepared(await prepare(token, key), operator, key, token, before, beforeToken);
    });
  } finally {
    try {
      await Promise.all([pool.end(), owner.end()]);
    } finally {
      await db.stop();
    }
  }
});
