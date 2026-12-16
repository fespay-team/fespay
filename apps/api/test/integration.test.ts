import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { getMigrations } from 'better-auth/db/migration';
import { createAuth } from '../src/auth.js';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { createEventMutationAccess, createEventSettingsAccess, createPrivateEventAccess } from '../src/event-auth.js';
import { createSessionApi } from '../src/session-api.js';
import { tokenCodec, SESSION_COOKIE } from '../src/auth-tokens.js';
import { passwordHasher } from '../src/password.js';
import { insertFinancialPolicy } from './financial-policy-fixture.js';
import { eventTermsCatalog } from '../src/event-terms.js';
import { startDatabase } from './database.js';

test('isolated PostgreSQL migrations and fixed Better Auth adapter', { timeout: 120000 }, async t => {
  const db = await startDatabase();
  const owner = new Pool({ connectionString: db.adminUrl });
  const app = new Pool({ connectionString: db.appUrl });
  const delivered: string[] = [];
  try {
    await t.test('status before first apply is pending without creating schema', async () => {
      const state = await applyDevelopmentMigrations(db.adminUrl, '', true, true);
      assert.ok(state.length >= 3 && state.every(row => row.status === 'pending'));
      assert.equal((await owner.query("SELECT to_regclass('fespay_meta.migrations') AS relation")).rows[0].relation, null);
    });
    await t.test('first apply and simultaneous repeats preserve each migration exactly once', async () => {
      await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
      await Promise.all([applyDevelopmentMigrations(db.adminUrl, db.appPassword, true), applyDevelopmentMigrations(db.adminUrl, db.appPassword, true)]);
      const manifest = JSON.parse(await readFile(new URL('../../../database/migrations/manifest.json',import.meta.url),'utf8'));
      assert.deepEqual((await owner.query('SELECT id FROM fespay_meta.migrations ORDER BY id')).rows.map(r=>r.id),manifest.map((m:{id:string})=>m.id));
      const businessSchema = await readFile(new URL('../../../docs/design/database/sql/initial-schema-draft.sql', import.meta.url), 'utf8');
      const expectedTables = [...businessSchema.matchAll(/^CREATE TABLE ([a-z_]+) \(/gm)].map(match => match[1]);
      expectedTables.push('account_deletions', 'profile_preservations', 'event_financial_policy_versions');
      const actualTables = await owner.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name");
      assert.deepEqual(actualTables.rows.map(row => row.table_name), expectedTables.sort());
      assert.equal(Number((await owner.query("SELECT count(*) FROM information_schema.tables WHERE table_schema='auth' AND table_name IN ('user','session','account','twoFactor','verification')")).rows[0].count), 5);
    });
    await t.test('recorded checksum drift refuses application', async () => {
      const original = (await owner.query("SELECT sha256 FROM fespay_meta.migrations WHERE id='0001-business'")).rows[0].sha256;
      await owner.query("UPDATE fespay_meta.migrations SET sha256='invalid' WHERE id='0001-business'");
      try { await assert.rejects(applyDevelopmentMigrations(db.adminUrl, db.appPassword, true), /Applied migration checksum mismatch/); }
      finally { await owner.query("UPDATE fespay_meta.migrations SET sha256=$1 WHERE id='0001-business'", [original]); }
    });
    await t.test('app role cannot change schema or migration history', async () => {
      for (const sql of ['CREATE TABLE public.forbidden(id int)', 'CREATE TABLE auth.forbidden(id int)', 'SELECT * FROM fespay_meta.migrations']) {
        await assert.rejects(app.query(sql), (error: unknown) => (error as { code: string }).code === '42501');
      }
    });
    const config = readConfig({ DATABASE_URL: db.appUrl, BETTER_AUTH_SECRET: randomBytes(32).toString('hex'), APP_ORIGIN: 'https://fespay.test' });
    const auth = createAuth(config, app, async message => { delivered.push(message.url); });
    await t.test('fixed config requires no additional Better Auth migration', async () => {
      const state = await getMigrations(auth.options);
      assert.equal(state.toBeCreated.length + state.toBeAdded.length + state.toBeAddedIndexes.length, 0);
      assert.equal(state.unsafeChanges.length + state.schemaProblems.length, 0);
      const expected = await readFile(new URL('../../../database/migrations/0002-auth.sql', import.meta.url), 'utf8');
      assert.match(expected, /"auth"\."twoFactor"/);
    });
    const email = 'fixture@example.test';
    const password = randomBytes(24).toString('hex');
    const call = (path: string, body?: object, cookie?: string, origin = config.origin) => auth.handler(new Request(config.origin+'/api/auth/'+path, {
      method: body ? 'POST' : 'GET',
      headers: { ...(body ? { 'content-type': 'application/json', origin } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }));
    let cookie = '';
    await t.test('unverified email cannot create a signed-in session', async () => {
      const signup = await call('sign-up/email', { email, password, name: 'Fixture' });
      assert.equal(signup.status, 200);
      assert.equal((await signup.json()).token, null);
      assert.equal(delivered.length, 1);
      assert.equal((await call('sign-in/email', { email, password })).status, 403);
      assert.equal(await auth.api.getSession({ headers: new Headers() }), null);
    });
    await t.test('verified login uses the contract cookie and hashed password', async () => {
      assert.ok((await auth.handler(new Request(delivered[0]))).status < 400);
      assert.ok(!(await call('sign-in/email', { email, password: 'incorrect-password' })).ok);
      const signin = await call('sign-in/email', { email, password });
      assert.equal(signin.status, 200);
      const cookies = signin.headers.getSetCookie();
      const session = cookies.find(value => value.startsWith('__Host-fespay.session='));
      assert.ok(session);
      for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/']) assert.ok(session.toLowerCase().includes(attribute.toLowerCase()));
      assert.ok(!/;\s*Domain=/i.test(session));
      cookie = cookies.map(value => value.split(';')[0]).join('; ');
      assert.ok(await auth.api.getSession({ headers: new Headers({ cookie }) }));
      const stored = (await owner.query('SELECT password FROM auth.account WHERE "providerId"=$1', ['credential'])).rows[0].password;
      assert.ok(stored && stored !== password);
    });
    await t.test('foreign Origin is rejected by the internal handler', async () => {
      assert.equal((await call('sign-out', {}, cookie, 'https://untrusted.test')).status, 403);
    });
    await t.test('deleted session is rejected on the next call without cookie cache', async () => {
      assert.ok(cookie);
      assert.ok(await auth.api.getSession({ headers: new Headers({ cookie }) }));
      await owner.query('DELETE FROM auth.session');
      assert.equal(await auth.api.getSession({ headers: new Headers({ cookie }) }), null);
    });
    await t.test('sign-out revokes a newly issued session', async () => {
      const signin = await call('sign-in/email', { email, password });
      const current = signin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      assert.ok(await auth.api.getSession({ headers: new Headers({ cookie: current }) }));
      assert.equal((await call('sign-out', {}, current)).status, 200);
      assert.equal(await auth.api.getSession({ headers: new Headers({ cookie: current }) }), null);
    });

    await t.test('public event discovery and guide reads enforce publication and OpenAPI shape', async () => {
      const ownerId = '00000000-0000-4000-8000-000000000031';
      await owner.query('INSERT INTO public.accounts(id) VALUES($1)', [ownerId]);
      await owner.query(
        'INSERT INTO public.account_profiles(id,account_id,email,email_verified_at,display_name) VALUES(gen_random_uuid(),$1,$2,clock_timestamp(),$3)',
        [ownerId, email, 'Fixture Owner'],
      );
      const verifyContactEmail = async (accountId: string, address: string) => {
        await owner.query(
          `WITH verified_token AS (
             INSERT INTO public.tokens(id,purpose,subject_account_id,binding_hash,expires_at,consumed_at)
             VALUES(gen_random_uuid(),'CONTACT_EMAIL',$1::uuid,public.contact_email_binding($1::uuid,$2::text),
                    clock_timestamp()+interval '1 day',clock_timestamp())
             RETURNING id,consumed_at
           )
           INSERT INTO public.contact_email_verifications(id,account_id,token_id,email,verified_at)
           SELECT gen_random_uuid(),$1::uuid,id,$2,consumed_at FROM verified_token`, [accountId,address],
        );
      };
      const addPendingContactEmail = async (accountId: string, address: string) => {
        await owner.query(
          `WITH pending_token AS (
             INSERT INTO public.tokens(id,purpose,subject_account_id,binding_hash,token_hash,expires_at)
             VALUES(gen_random_uuid(),'CONTACT_EMAIL',$1::uuid,public.contact_email_binding($1::uuid,$2::text),decode(repeat('00',32),'hex'),
                    clock_timestamp()+interval '1 day')
             RETURNING id
           )
           INSERT INTO public.contact_email_verifications(id,account_id,token_id,email)
           SELECT gen_random_uuid(),$1::uuid,id,$2 FROM pending_token`, [accountId,address],
        );
      };
      const ownerSignin = await call('sign-in/email', { email, password });
      const ownerCookie = ownerSignin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const ownerSession = await auth.api.getSession({ headers: new Headers({ cookie: ownerCookie }) });
      assert.ok(ownerSession);
      await owner.query('UPDATE public.accounts SET auth_user_ref=$1 WHERE id=$2', [ownerSession.user.id, ownerId]);
      await verifyContactEmail(ownerId, 'public@example.test');
      await verifyContactEmail(ownerId, 'event@example.test');
      await addPendingContactEmail(ownerId, 'pending@example.test');
      const otherContactOwner = '00000000-0000-4000-8000-000000000042';
      await owner.query('INSERT INTO public.accounts(id) VALUES($1)', [otherContactOwner]);
      await verifyContactEmail(otherContactOwner, 'other@example.test');
      const publishedId = '00000000-0000-4000-8000-000000000032';
      const unlistedId = '00000000-0000-4000-8000-000000000033';
      const privateId = '00000000-0000-4000-8000-000000000034';
      const futureId = '00000000-0000-4000-8000-000000000035';
      const publicListedId = '00000000-0000-4000-8000-000000000036';
      const publicUnlistedId = '00000000-0000-4000-8000-000000000037';
      const draftId = '00000000-0000-4000-8000-000000000039';
      const window = (start: string, end: string) => ({ starts_at: start, ends_at: end });
      const settings = {
        charge_window: window('2027-05-01T00:00:00.123100+09:00', '2027-05-01T00:00:00.123900+09:00'),
        payment_window: window('2027-05-01T00:00:00.1Z', '2027-05-01T09:00:00.1000001+09:00'),
        transfer_window: window('2027-05-01T00:00:00Z', '2027-05-01T00:00:00.1000000Z'),
        transfer_enabled: false,
        cash_refund_enabled: true,
        cash_refund_window: window('2027-05-03T00:00:00Z', '2027-05-03T02:00:00Z'),
        cash_refund_location: '受付',
        cash_refund_contact: { https_url: 'https://example.test/refund' },
        expiration_at: '2027-05-04T00:00:00.123456Z',
        expiration_terms: '試験用の有効期限条件',
        mobile_orders_enabled: false,
        settlement_cash_refund_window: window('2027-05-03T00:00:00Z', '2027-05-03T02:00:00Z'),
        settlement_cash_refund_location: '本部',
        settlement_cash_refund_contact: { verified_email: 'event@example.test' },
        features: {
          amount_input: 'OPTIONAL', payment_a: 'OPTIONAL', payment_b: 'OPTIONAL', fixed_qr: 'OPTIONAL',
          products: 'OPTIONAL', inventory: 'OPTIONAL', orders: 'OPTIONAL', mobile_orders: 'OPTIONAL',
        },
      };
      const addEvent = async (
        id: string,
        listed: boolean,
        guidePublic: boolean,
        day: number,
        mode: 'PUBLIC' | 'PASSWORD' = 'PASSWORD',
        lifecycle = 'PUBLISHED',
        startsAt = `2027-05-0${day}T01:00:00Z`,
        endsAt = `2027-05-0${day}T09:00:00Z`,
      ) => {
        await owner.query(
          `INSERT INTO public.events(id,owner_account_id,name,lifecycle,listed,guide_public,guide,
                                    participation_mode,starts_at,ends_at)
           VALUES($1,$2,$3,$10,$4,$5,$6,$7,$8,$9)`,
          [id, ownerId, `学園祭${day}`, listed, guidePublic,
            JSON.stringify({ description: '案内文', organizer_name: '実行委員会', venue: '中央広場', contact: { verified_email: 'public@example.test' } }), mode, startsAt, endsAt, lifecycle],
        );
        await owner.query(
          'INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by) VALUES(gen_random_uuid(),$1,2,$2,now(),$3)',
          [id, JSON.stringify({ participation_terms: '条件に同意してください' }), ownerId],
        );
        await insertFinancialPolicy(owner, id, ownerId, 1, settings);
        await owner.query(
          'INSERT INTO public.event_settings(id,event_id,policy_version,version,settings,financial_policy_version) VALUES(gen_random_uuid(),$1,2,3,$2,1)',
          [id, JSON.stringify(settings)],
        );
      };
      await addEvent(publishedId, true, true, 1, 'PASSWORD', 'PUBLISHED',
        '2027-05-01T00:00:00.123100+09:00', '2027-05-01T00:00:00.123900+09:00');
      await addEvent(unlistedId, false, true, 2);
      await addEvent(privateId, true, false, 3);
      await addEvent(futureId, true, true, 4, 'PUBLIC');
      await addEvent(publicListedId, true, true, 5, 'PUBLIC');
      await addEvent(publicUnlistedId, false, true, 6, 'PUBLIC');
      await addEvent(draftId, true, true, 7, 'PUBLIC', 'DRAFT');
      const conflictShopOne = '00000000-0000-4000-8000-000000000040';
      const conflictShopTwo = '00000000-0000-4000-8000-000000000041';
      await owner.query('INSERT INTO public.shops(id,event_id,name,status,features) VALUES($1,$3,$4,\'OPEN\',$5::jsonb),($2,$3,$6,\'CLOSED\',$7::jsonb)',
        [conflictShopOne, conflictShopTwo, privateId, '商品利用中', JSON.stringify({ products: true, orders: true }), '注文停止中', JSON.stringify({ orders: false })]);
      const sessionApi = createSessionApi(config, auth, app);
      const api = createApp(async () => {}, sessionApi, app, createPrivateEventAccess(sessionApi), config.secret,
        createEventSettingsAccess(sessionApi), createEventMutationAccess(sessionApi));
      const contractRecords: Array<Record<string, unknown>> = [];
      const recordWriteResponse = (path: string, method: string, response: Response, body: unknown,
        requestBody?: unknown, requestValid = true) => {
        contractRecords.push({ path, method, status: response.status, headers: {
          'cache-control': response.headers.get('cache-control'),
          'x-fespay-contract-revision': response.headers.get('x-fespay-contract-revision'),
          'x-fespay-min-write-revision': response.headers.get('x-fespay-min-write-revision'),
        }, body, ...(requestBody === undefined ? {} : { request_body: requestBody, request_valid: requestValid }) });
      };
      const get = async (target: typeof api, path: string, headers?: Headers) => {
        const response = await target.request(path, { headers });
        const body = await response.json();
        const requestPath = path.split('?')[0];
        contractRecords.push({
          path: requestPath?.replace(/^\/v1\/events\/[^/]+\/settings$/, '/v1/events/{event_id}/settings')
            .replace(/^\/v1\/events\/[^/]+$/, '/v1/events/{event_id}'),
          method: 'GET',
          status: response.status,
          headers: {
            'cache-control': response.headers.get('cache-control'),
            'x-fespay-contract-revision': response.headers.get('x-fespay-contract-revision'),
            'x-fespay-min-write-revision': response.headers.get('x-fespay-min-write-revision'),
          },
          body,
        });
        return { response, body };
      };
      const firstQuery = 'name=%E5%AD%A6%E5%9C%92%E7%A5%AD&venue=%E4%B8%AD%E5%A4%AE&limit=1';
      const currentTermsResponse = await api.request('/v1/events/terms/current');
      const currentTermsBody = await currentTermsResponse.json() as { terms_version: string; participation_terms: string };
      assert.equal(currentTermsResponse.status, 200);
      assert.equal(currentTermsBody.terms_version, '1');
      assert.equal(currentTermsBody.participation_terms, eventTermsCatalog.commonEventTerms()?.participationTerms);
      contractRecords.push({ path: '/v1/events/terms/current', method: 'GET', status: currentTermsResponse.status,
        headers: { 'cache-control': currentTermsResponse.headers.get('cache-control'),
          'x-fespay-contract-revision': currentTermsResponse.headers.get('x-fespay-contract-revision'),
          'x-fespay-min-write-revision': currentTermsResponse.headers.get('x-fespay-min-write-revision') }, body: currentTermsBody });
      const currentTermsWithQuery = await api.request('/v1/events/terms/current?unexpected=1');
      const currentTermsQueryBody = await currentTermsWithQuery.json() as { code: string };
      assert.equal(currentTermsWithQuery.status, 422);
      assert.equal(currentTermsQueryBody.code, 'VALIDATION_ERROR');
      contractRecords.push({ path: '/v1/events/terms/current', method: 'GET', status: currentTermsWithQuery.status,
        headers: { 'cache-control': currentTermsWithQuery.headers.get('cache-control'),
          'x-fespay-contract-revision': currentTermsWithQuery.headers.get('x-fespay-contract-revision'),
          'x-fespay-min-write-revision': currentTermsWithQuery.headers.get('x-fespay-min-write-revision') }, body: currentTermsQueryBody });
      const privateSettings = await get(api, `/v1/events/${privateId}/settings`, new Headers({ cookie: ownerCookie }));
      assert.equal(privateSettings.response.status, 200);
      assert.ok(privateSettings.response.headers.get('set-cookie')?.includes('__Host-fespay.session='));
      assert.equal((privateSettings.body as { settings_id: string }).settings_id.length, 36);
      assert.equal((privateSettings.body as { event_id: string }).event_id, privateId);
      assert.equal((privateSettings.body as { version: string }).version, '3');
      assert.equal((privateSettings.body as { terms_version: string }).terms_version, '2');
      assert.equal((privateSettings.body as { participation_terms: string }).participation_terms, '条件に同意してください');
      assert.deepEqual(
        Object.keys(privateSettings.body as object).sort(),
        ['settings_id', 'event_id', 'version', 'participation_mode', 'participation_terms', 'terms_version',
          'charge_window', 'payment_window', 'transfer_window', 'transfer_enabled', 'cash_refund_enabled',
          'cash_refund_window', 'cash_refund_location', 'cash_refund_contact', 'expiration_at', 'expiration_terms',
          'features', 'mobile_orders_enabled', 'first_charge_at', 'checked_at', 'settlement_cash_refund_window',
          'settlement_cash_refund_location', 'settlement_cash_refund_contact'].sort(),
      );
      assert.equal(JSON.stringify(privateSettings.body).includes('participation_password_ref'), false);
      const contextResponse = await api.request('/v1/auth/context', { headers: { cookie: ownerCookie } });
      const contextBody = await contextResponse.json() as { csrf_token: string };
      await owner.query('UPDATE public.auth_contexts SET privileged_mfa_verified_at=clock_timestamp() WHERE account_id=$1', [ownerId]);
      const updateBody = {
        expected_version: '3', participation_mode: 'PUBLIC', participation_terms: '更新後の試験用参加条件',
        ...settings,
        charge_window: window('2027-04-30T15:00:00.123100Z', '2027-04-30T15:00:00.123900Z'),
        payment_window: window('2027-05-01T00:00:00.1Z', '2027-05-01T00:00:00.100001Z'),
        transfer_window: window('2027-05-01T00:00:00Z', '2027-05-01T00:00:00.100001Z'),
        expiration_at: null,
        reason: '統合試験での条件更新', participation_password_change: { action: 'CLEAR' },
      };
      const updateHeaders = {
        cookie: ownerCookie, origin: config.origin, 'content-type': 'application/json', 'x-csrf-token': contextBody.csrf_token,
        'idempotency-key': 'settings-update-test-001', 'x-fespay-client-revision': '1',
      };
      const precisionGet = await get(api, `/v1/events/${futureId}/settings`, new Headers({ cookie: ownerCookie }));
      assert.equal(precisionGet.response.status, 200);
      const precisionSettings = precisionGet.body as typeof settings & {
        version: string; participation_mode: 'PUBLIC' | 'PASSWORD'; participation_terms: string;
        charge_window: { starts_at: string; ends_at: string }; payment_window: { starts_at: string; ends_at: string };
        transfer_window: { starts_at: string; ends_at: string }; cash_refund_window: { starts_at: string; ends_at: string };
        settlement_cash_refund_window: { starts_at: string; ends_at: string }; expiration_at: string | null;
      };
      const precisionRoundTrip = {
        ...settings,
        expected_version: precisionSettings.version,
        participation_mode: precisionSettings.participation_mode,
        participation_terms: precisionSettings.participation_terms,
        charge_window: precisionSettings.charge_window,
        payment_window: precisionSettings.payment_window,
        transfer_window: precisionSettings.transfer_window,
        cash_refund_window: precisionSettings.cash_refund_window,
        settlement_cash_refund_window: precisionSettings.settlement_cash_refund_window,
        expiration_at: precisionSettings.expiration_at,
        reason: 'GETしたJSONB日時の精度を保つ確認',
        participation_password_change: { action: 'KEEP' },
      };
      const precisionRoundTripResponse = await api.request(`/v1/events/${futureId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-precision-roundtrip-001' },
        body: JSON.stringify(precisionRoundTrip),
      });
      const precisionRoundTripBody = await precisionRoundTripResponse.json() as Record<string, unknown>;
      assert.equal(precisionRoundTripResponse.status, 200, JSON.stringify(precisionRoundTripBody));
      assert.equal((precisionRoundTripBody.payment_window as { ends_at: string }).ends_at, '2027-05-01T00:00:00.1000001Z');
      assert.equal(precisionRoundTripBody.expiration_at, '2027-05-04T00:00:00.123456Z');
      const precisionRaw = await owner.query(
        `SELECT settings->'payment_window'->>'ends_at' AS payment_end,
                settings->>'expiration_at' AS expiration_at,financial_policy_version::text
           FROM public.event_settings WHERE event_id=$1`, [futureId]);
      assert.deepEqual(precisionRaw.rows[0], {
        payment_end: '2027-05-01T09:00:00.1000001+09:00', expiration_at: '2027-05-04T00:00:00.123456Z', financial_policy_version: '1',
      });
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', precisionRoundTripResponse, precisionRoundTripBody, precisionRoundTrip);
      const transition = async (version: number, mode: 'PUBLIC' | 'PASSWORD', action: Record<string, unknown>, key: string) => {
        const response = await api.request(`/v1/events/${publicListedId}/settings`, {
          method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': key },
          body: JSON.stringify({ ...updateBody, expected_version: String(version), participation_mode: mode, participation_password_change: action }),
        });
        const result = await response.json() as Record<string, unknown>;
        recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', response, result);
        return { response, result };
      };
      const publicKeep = await transition(3, 'PUBLIC', { action: 'KEEP' }, 'settings-public-keep-001');
      assert.equal(publicKeep.response.status, 200);
      assert.equal(publicKeep.result.version, '4');
      const publicClear = await transition(4, 'PUBLIC', { action: 'CLEAR' }, 'settings-public-clear-001');
      assert.equal(publicClear.response.status, 200);
      assert.equal(publicClear.result.version, '5');
      const publicToPasswordKeep = await transition(5, 'PASSWORD', { action: 'KEEP' }, 'settings-public-password-keep-001');
      assert.equal(publicToPasswordKeep.response.status, 422);
      assert.equal(publicToPasswordKeep.result.code, 'VALIDATION_ERROR');
      const passwordSet = await transition(5, 'PASSWORD', { action: 'SET', password: '日本語の参加パスワード' }, 'settings-password-set-001');
      assert.equal(passwordSet.response.status, 200);
      assert.equal(passwordSet.result.version, '6');
      assert.equal(JSON.stringify(passwordSet.result).includes('日本語の参加パスワード'), false);
      assert.equal(JSON.stringify(passwordSet.result).includes('participation_password_ref'), false);
      const savedPassword = (await owner.query<{ participation_password_ref: string }>(
        'SELECT participation_password_ref FROM public.event_settings WHERE event_id=$1', [publicListedId],
      )).rows[0].participation_password_ref;
      assert.equal(await passwordHasher.verify({ hash: savedPassword, password: '日本語の参加パスワード' }), true);
      assert.equal(await passwordHasher.verify({ hash: savedPassword, password: '別の参加パスワード' }), false);
      const passwordToPublicKeep = await transition(6, 'PUBLIC', { action: 'KEEP' }, 'settings-password-public-keep-001');
      assert.equal(passwordToPublicKeep.response.status, 422);
      assert.equal(passwordToPublicKeep.result.code, 'VALIDATION_ERROR');
      const passwordKeep = await transition(6, 'PASSWORD', { action: 'KEEP' }, 'settings-password-keep-001');
      assert.equal(passwordKeep.response.status, 200);
      assert.equal(passwordKeep.result.version, '7');
      const passwordChange = await transition(7, 'PASSWORD', { action: 'SET', password: '新しい参加パスワード' }, 'settings-password-change-001');
      assert.equal(passwordChange.response.status, 200);
      assert.equal(passwordChange.result.version, '8');
      assert.equal(JSON.stringify(passwordChange.result).includes('新しい参加パスワード'), false);
      const changedPassword = (await owner.query<{ participation_password_ref: string }>(
        'SELECT participation_password_ref FROM public.event_settings WHERE event_id=$1', [publicListedId],
      )).rows[0].participation_password_ref;
      assert.equal(await passwordHasher.verify({ hash: changedPassword, password: '新しい参加パスワード' }), true);
      assert.equal(await passwordHasher.verify({ hash: changedPassword, password: '日本語の参加パスワード' }), false);
      const passwordToPublic = await transition(8, 'PUBLIC', { action: 'CLEAR' }, 'settings-password-public-clear-001');
      assert.equal(passwordToPublic.response.status, 200);
      assert.equal(passwordToPublic.result.version, '9');
      const invalidPasswordAction = await transition(9, 'PUBLIC', { action: 'INVALID' }, 'settings-invalid-password-action-001');
      assert.equal(invalidPasswordAction.response.status, 422);
      assert.equal(invalidPasswordAction.result.code, 'VALIDATION_ERROR');
      const unverifiedSettingsContact = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-unverified-contact-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '3', cash_refund_contact: { verified_email: 'unverified@example.test' } }),
      });
      assert.equal(unverifiedSettingsContact.status, 422);
      assert.equal((await unverifiedSettingsContact.json() as { code: string }).code, 'VALIDATION_ERROR');
      assert.equal((await owner.query('SELECT version::text FROM public.event_settings WHERE event_id=$1', [privateId])).rows[0].version, '3');
      const pendingSettingsContact = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-pending-contact-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '3', settlement_cash_refund_contact: { verified_email: 'pending@example.test' } }),
      });
      assert.equal(pendingSettingsContact.status, 422);
      assert.equal((await pendingSettingsContact.json() as { code: string }).code, 'VALIDATION_ERROR');
      assert.equal((await owner.query('SELECT version::text FROM public.event_settings WHERE event_id=$1', [privateId])).rows[0].version, '3');
      const patchSettings = () => api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: updateHeaders, body: JSON.stringify(updateBody),
      });
      const updatedSettingsResponse = await patchSettings();
      const updatedSettingsBody = await updatedSettingsResponse.json() as Record<string, unknown>;
      assert.equal(updatedSettingsResponse.status, 200);
      assert.equal(updatedSettingsBody.version, '4');
      assert.equal(updatedSettingsBody.terms_version, '3');
      assert.equal(updatedSettingsBody.participation_mode, 'PUBLIC');
      assert.equal(updatedSettingsBody.participation_terms, '更新後の試験用参加条件');
      const invalidRevisions = ['bad', '-1', '1.5', '2147483648'];
      for (const [index, revision] of invalidRevisions.entries()) {
        const invalidRevision = await api.request(`/v1/events/${privateId}/settings`, {
          method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': `settings-invalid-revision-${index}`, 'x-fespay-client-revision': revision },
          body: JSON.stringify({ ...updateBody, expected_version: '4' }),
        });
        const invalidRevisionBody = await invalidRevision.json() as { code: string };
        assert.equal(invalidRevision.status, 422, `revision ${revision}`);
        assert.equal(invalidRevisionBody.code, 'VALIDATION_ERROR');
        assert.equal(invalidRevision.headers.get('set-cookie'), null);
        recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', invalidRevision, invalidRevisionBody);
      }
      assert.equal((await owner.query('SELECT version::text FROM public.event_settings WHERE event_id=$1', [privateId])).rows[0].version, '4');
      const settingsRequestHash = (await owner.query(
        "SELECT request_hash FROM public.idempotency_keys WHERE key='settings-update-test-001'",
      )).rows[0].request_hash;
      const pendingSettingsKey = 'settings-update-pending-request-001';
      await owner.query(
        `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
         VALUES(gen_random_uuid(),'EVENT',$1::uuid,$2,'updateEventSettings',$3,$4,'PENDING')`,
        [privateId,ownerId,pendingSettingsKey,settingsRequestHash],
      );
      const pendingSettingsHeaders = { ...updateHeaders, 'idempotency-key': pendingSettingsKey };
      const pendingSettings = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...pendingSettingsHeaders, 'x-fespay-client-revision': '0' }, body: JSON.stringify(updateBody),
      });
      const pendingSettingsBody = await pendingSettings.json() as { code: string; retryable: boolean };
      assert.equal(pendingSettings.status, 202);
      assert.equal(pendingSettingsBody.code, 'REQUEST_IN_PROGRESS');
      assert.equal(pendingSettingsBody.retryable, true);
      assert.equal(pendingSettings.headers.get('set-cookie'), null);
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', pendingSettings, pendingSettingsBody);
      for (const revision of invalidRevisions) {
        const pendingSettingsInvalidRevision = await api.request(`/v1/events/${privateId}/settings`, {
          method: 'PATCH', headers: { ...pendingSettingsHeaders, 'x-fespay-client-revision': revision }, body: JSON.stringify(updateBody),
        });
        const pendingSettingsInvalidRevisionBody = await pendingSettingsInvalidRevision.json() as { code: string };
        assert.equal(pendingSettingsInvalidRevision.status, 422, `PENDING revision ${revision}`);
        assert.equal(pendingSettingsInvalidRevisionBody.code, 'VALIDATION_ERROR');
        assert.equal(pendingSettingsInvalidRevision.headers.get('set-cookie'), null);
        recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', pendingSettingsInvalidRevision, pendingSettingsInvalidRevisionBody);
      }
      const pendingSettingsChanged = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: pendingSettingsHeaders,
        body: JSON.stringify({ ...updateBody, reason: '保存済みPENDINGに異なる内容' }),
      });
      assert.equal(pendingSettingsChanged.status, 409);
      assert.equal((await pendingSettingsChanged.json() as { code: string }).code, 'IDEMPOTENCY_CONFLICT');
      await owner.query('DELETE FROM public.idempotency_keys WHERE event_id=$1::uuid AND key=$2', [privateId,pendingSettingsKey]);
      const savedSettingsResource = await owner.query(
        "SELECT result_kind,result_resource_id::text FROM public.idempotency_keys WHERE key='settings-update-test-001'",
      );
      assert.deepEqual(savedSettingsResource.rows[0], { result_kind: 'EVENT_SETTINGS', result_resource_id: updatedSettingsBody.settings_id });
      const updatedGuide = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.equal(updatedGuide.response.status, 200);
      assert.equal((updatedGuide.body as { terms_version: string }).terms_version, '3');
      assert.equal((updatedGuide.body as { participation_terms: string }).participation_terms, '更新後の試験用参加条件');
      assert.equal((updatedGuide.body as { public_policy: { version: string } }).public_policy.version, '4');
      const policyHistory = await owner.query(
        'SELECT policy_version::text,terms FROM public.event_policies WHERE event_id=$1::uuid ORDER BY policy_version', [privateId]);
      assert.equal(policyHistory.rowCount, 2);
      assert.deepEqual(policyHistory.rows[0].terms, { participation_terms: '条件に同意してください' });
      assert.deepEqual(policyHistory.rows[1].terms, { participation_terms: '更新後の試験用参加条件' });
      contractRecords.push({
        path: '/v1/events/{event_id}/settings', method: 'PATCH', status: updatedSettingsResponse.status,
        headers: {
          'cache-control': updatedSettingsResponse.headers.get('cache-control'),
          'x-fespay-contract-revision': updatedSettingsResponse.headers.get('x-fespay-contract-revision'),
          'x-fespay-min-write-revision': updatedSettingsResponse.headers.get('x-fespay-min-write-revision'),
        }, body: updatedSettingsBody,
      });
      const replayResponse = await patchSettings();
      const replayBody = await replayResponse.json() as { version: string; settings_id: string };
      assert.equal(replayResponse.status, 200);
      assert.equal(replayBody.version, '4');
      assert.equal(replayBody.settings_id, updatedSettingsBody.settings_id);
      const versionZeroReplay = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'x-fespay-client-revision': '0' }, body: JSON.stringify(updateBody),
      });
      assert.equal(versionZeroReplay.status, 200);
      assert.equal((await versionZeroReplay.json() as { settings_id: string }).settings_id, updatedSettingsBody.settings_id);
      for (const revision of invalidRevisions) {
        const invalidRevisionReplay = await api.request(`/v1/events/${privateId}/settings`, {
          method: 'PATCH', headers: { ...updateHeaders, 'x-fespay-client-revision': revision }, body: JSON.stringify(updateBody),
        });
        const invalidRevisionReplayBody = await invalidRevisionReplay.json() as { code: string };
        assert.equal(invalidRevisionReplay.status, 422, `successful replay revision ${revision}`);
        assert.equal(invalidRevisionReplayBody.code, 'VALIDATION_ERROR');
        assert.equal(invalidRevisionReplay.headers.get('set-cookie'), null);
        recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', invalidRevisionReplay, invalidRevisionReplayBody);
      }
      const maximumRevisionReplay = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'x-fespay-client-revision': '2147483647' }, body: JSON.stringify(updateBody),
      });
      assert.equal(maximumRevisionReplay.status, 200);
      assert.equal((await maximumRevisionReplay.json() as { settings_id: string }).settings_id, updatedSettingsBody.settings_id);
      const simultaneousReplays = await Promise.all([patchSettings(), patchSettings()]);
      assert.deepEqual(simultaneousReplays.map(response => response.status), [200, 200]);
      assert.equal((await owner.query('SELECT version::text FROM public.event_settings WHERE event_id=$1', [privateId])).rows[0].version, '4');
      const changedBody = { ...updateBody, reason: '同一キーで内容を変更' };
      const changedReplay = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'x-fespay-client-revision': '0' }, body: JSON.stringify(changedBody),
      });
      assert.equal(changedReplay.status, 409);
      const changedReplayBody = await changedReplay.json() as { code: string };
      assert.equal(changedReplayBody.code, 'IDEMPOTENCY_CONFLICT');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', changedReplay, changedReplayBody);
      const featureConflict = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-feature-conflict-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '4', features: {
          amount_input: 'OPTIONAL', payment_a: 'OPTIONAL', payment_b: 'OPTIONAL', fixed_qr: 'OPTIONAL',
          products: 'PROHIBITED', inventory: 'OPTIONAL', orders: 'REQUIRED', mobile_orders: 'OPTIONAL',
        } }),
      });
      const featureConflictBody = await featureConflict.json() as { code: string; feature_conflicts: Array<{ shop_id: string; feature: string; required_action: string; fields: string[] }> };
      assert.equal(featureConflict.status, 422);
      assert.equal(featureConflictBody.code, 'FEATURE_DEPENDENCY');
      assert.deepEqual(featureConflictBody.feature_conflicts, [
        { shop_id: conflictShopOne, feature: 'products', required_action: 'DISABLE_SHOP_FEATURE', fields: ['/features/products'] },
        { shop_id: conflictShopTwo, feature: 'orders', required_action: 'ENABLE_SHOP_FEATURE', fields: ['/features/orders'] },
      ]);
      assert.equal((await owner.query('SELECT version::text FROM public.event_settings WHERE event_id=$1', [privateId])).rows[0].version, '4');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', featureConflict, featureConflictBody);
      const mobileConflictShop = randomUUID();
      await owner.query(
        `INSERT INTO public.shops(id,event_id,name,status,features)
         VALUES($1,$2,'モバイル注文停止確認','OPEN',$3::jsonb)`,
        [mobileConflictShop, privateId, JSON.stringify({ products: true, orders: true, mobile_orders: true })],
      );
      const mobileProhibited = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-mobile-prohibited-conflict-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '4', features: {
          amount_input: 'OPTIONAL', payment_a: 'OPTIONAL', payment_b: 'OPTIONAL', fixed_qr: 'OPTIONAL',
          products: 'OPTIONAL', inventory: 'OPTIONAL', orders: 'OPTIONAL', mobile_orders: 'PROHIBITED',
        }, mobile_orders_enabled: false }),
      });
      const mobileProhibitedBody = await mobileProhibited.json() as { code: string; feature_conflicts: Array<Record<string, unknown>> };
      assert.equal(mobileProhibited.status, 422);
      assert.equal(mobileProhibitedBody.code, 'FEATURE_DEPENDENCY');
      assert.deepEqual(mobileProhibitedBody.feature_conflicts, [{
        shop_id: mobileConflictShop, feature: 'mobile_orders', required_action: 'DISABLE_SHOP_FEATURE', fields: ['/features/mobile_orders'],
      }]);
      assert.equal(mobileProhibitedBody.feature_conflicts.some(conflict => conflict.required_action === 'ENABLE_EVENT_MOBILE_ORDERS'), false);
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', mobileProhibited, mobileProhibitedBody);
      await owner.query("UPDATE public.shops SET features=features || '{\"mobile_orders\":false,\"products\":false}'::jsonb WHERE id=$1", [mobileConflictShop]);

      const boundaryShops: string[] = [];
      for (let index = 0; index < 50; index++) {
        const id = randomUUID();
        boundaryShops.push(id);
        await owner.query(
          `INSERT INTO public.shops(id,event_id,name,status,features)
           VALUES($1,$2,$3,'OPEN',$4::jsonb)`,
          [id, privateId, `競合上限試験${index + 1}`, JSON.stringify({ products: true, orders: false, mobile_orders: false })],
        );
      }
      const boundaryFeatureBody = { ...updateBody, expected_version: '4', features: {
        amount_input: 'OPTIONAL', payment_a: 'OPTIONAL', payment_b: 'OPTIONAL', fixed_qr: 'OPTIONAL',
        products: 'PROHIBITED', inventory: 'OPTIONAL', orders: 'REQUIRED', mobile_orders: 'OPTIONAL',
      } };
      const assertFeatureConflictCount = async (expected: number, key: string) => {
        const response = await api.request(`/v1/events/${privateId}/settings`, {
          method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': key }, body: JSON.stringify(boundaryFeatureBody),
        });
        const body = await response.json() as { code: string; feature_conflicts: Array<Record<string, unknown>> };
        assert.equal(response.status, 422);
        assert.equal(body.code, 'FEATURE_DEPENDENCY');
        assert.equal(body.feature_conflicts.length, expected);
        assert.equal(new Set(body.feature_conflicts.map(item => `${item.shop_id}:${item.feature}`)).size, expected);
        recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', response, body);
      };
      await assertFeatureConflictCount(102, 'settings-feature-conflicts-102');
      await owner.query("UPDATE public.shops SET features=features || '{\"orders\":true}'::jsonb WHERE id=$1", [boundaryShops[0]]);
      await assertFeatureConflictCount(101, 'settings-feature-conflicts-101');
      await owner.query("UPDATE public.shops SET features=features || '{\"orders\":true}'::jsonb WHERE id=$1", [boundaryShops[1]]);
      await assertFeatureConflictCount(100, 'settings-feature-conflicts-100');
      const zeroRevisionNewKey = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-old-client-001', 'x-fespay-client-revision': '0' },
        body: JSON.stringify({ ...updateBody, expected_version: '4' }),
      });
      const zeroRevisionBody = await zeroRevisionNewKey.json() as { code: string; update_hint: { minimum_write_revision: number; current_revision: number; policy_path: string } };
      assert.equal(zeroRevisionNewKey.status, 409);
      assert.equal(zeroRevisionBody.code, 'CLIENT_UPDATE_REQUIRED');
      assert.deepEqual(zeroRevisionBody.update_hint, { minimum_write_revision: 1, current_revision: 1, policy_path: '/v1/client-policy' });
      assert.equal(zeroRevisionNewKey.headers.get('set-cookie'), null);
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', zeroRevisionNewKey, zeroRevisionBody);
      const invalidExpiry = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-invalid-expiry-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '4', expiration_at: '2027-05-02T00:00:00Z', expiration_terms: '' }),
      });
      const invalidExpiryBody = await invalidExpiry.json() as { code: string };
      assert.equal(invalidExpiry.status, 422);
      assert.equal(invalidExpiryBody.code, 'VALIDATION_ERROR');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', invalidExpiry, invalidExpiryBody);
      const missingPassword = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-missing-password-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '4', participation_mode: 'PASSWORD', participation_password_change: { action: 'KEEP' } }),
      });
      const missingPasswordBody = await missingPassword.json() as { code: string };
      assert.equal(missingPassword.status, 422);
      assert.equal(missingPasswordBody.code, 'VALIDATION_ERROR');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', missingPassword, missingPasswordBody);
      const unexpectedQuery = await api.request(`/v1/events/${privateId}/settings?unexpected=1`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-query-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '4' }),
      });
      const unexpectedQueryBody = await unexpectedQuery.json() as { code: string };
      assert.equal(unexpectedQuery.status, 422);
      assert.equal(unexpectedQueryBody.code, 'VALIDATION_ERROR');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', unexpectedQuery, unexpectedQueryBody);
      await owner.query('UPDATE public.events SET first_charge_at=clock_timestamp() WHERE id=$1::uuid', [privateId]);
      const shortenedWindow = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-protected-window-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '4', charge_window: {
          starts_at: '2027-04-30T15:00:00.123100Z', ends_at: '2027-04-30T15:00:00.123899Z',
        } }),
      });
      const shortenedWindowBody = await shortenedWindow.json() as { code: string };
      assert.equal(shortenedWindow.status, 409);
      assert.equal(shortenedWindowBody.code, 'PROTECTED_POLICY_CHANGE');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', shortenedWindow, shortenedWindowBody);
      const staleBody = { ...updateBody, expected_version: '3' };
      const staleResponse = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-stale-001' },
        body: JSON.stringify(staleBody),
      });
      assert.equal(staleResponse.status, 409);
      const staleResponseBody = await staleResponse.json() as { code: string };
      assert.equal(staleResponseBody.code, 'VERSION_CONFLICT');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', staleResponse, staleResponseBody);
      const missingEventUpdate = await api.request('/v1/events/00000000-0000-4000-8000-000000000099/settings', {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-missing-001' },
        body: JSON.stringify(updateBody),
      });
      assert.equal(missingEventUpdate.status, 404);
      const missingEventUpdateBody = await missingEventUpdate.json();
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', missingEventUpdate, missingEventUpdateBody);
      await owner.query("UPDATE public.auth_contexts SET privileged_mfa_verified_at=clock_timestamp()-interval '6 minutes' WHERE account_id=$1", [ownerId]);
      const sessionBeforeMfaReject = await owner.query('SELECT "updatedAt","expiresAt" FROM auth.session WHERE id=$1', [ownerSession.session.id]);
      const expiredMfaBody = { ...updateBody, expected_version: '4' };
      const expiredMfaResponse = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-mfa-expired-001' },
        body: JSON.stringify(expiredMfaBody),
      });
      assert.equal(expiredMfaResponse.status, 403);
      const expiredMfaBodyResponse = await expiredMfaResponse.json() as { code: string };
      assert.equal(expiredMfaBodyResponse.code, 'MFA_REQUIRED');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', expiredMfaResponse, expiredMfaBodyResponse);
      const sessionAfterMfaReject = await owner.query('SELECT "updatedAt","expiresAt" FROM auth.session WHERE id=$1', [ownerSession.session.id]);
      assert.deepEqual(sessionAfterMfaReject.rows[0], sessionBeforeMfaReject.rows[0]);
      const replayAfterMfaExpiry = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'x-fespay-client-revision': '0' }, body: JSON.stringify(updateBody),
      });
      assert.equal(replayAfterMfaExpiry.status, 200);
      assert.equal((await replayAfterMfaExpiry.json() as { settings_id: string }).settings_id, updatedSettingsBody.settings_id);
      const invalidCreate = {
        name: '作成候補', description: '作成試験', organizer_name: '運営', venue: '会場',
        contact: { verified_email: 'public@example.test' }, hosting_window: window('2027-05-01T00:00:00.123456Z', '2027-05-02T00:00:00.123456Z'),
        terms_version: '1', accepted: true,
      };
      const createHeaders = {
        cookie: ownerCookie, origin: config.origin, 'content-type': 'application/json', 'x-csrf-token': contextBody.csrf_token,
        'idempotency-key': 'event-create-test-001', 'x-fespay-client-revision': '1',
      };
      const missingContactVerification = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'idempotency-key': 'event-create-unverified-contact-001',
      }, body: JSON.stringify({ ...invalidCreate, contact: { verified_email: 'unverified@example.test' } }) });
      assert.equal(missingContactVerification.status, 422);
      assert.equal((await missingContactVerification.json() as { code: string }).code, 'VALIDATION_ERROR');
      assert.equal((await owner.query("SELECT count(*) FROM public.events WHERE name='作成候補'")).rows[0].count, '0');
      const pendingContactVerification = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'idempotency-key': 'event-create-pending-contact-001',
      }, body: JSON.stringify({ ...invalidCreate, contact: { verified_email: 'pending@example.test' } }) });
      assert.equal(pendingContactVerification.status, 422);
      assert.equal((await pendingContactVerification.json() as { code: string }).code, 'VALIDATION_ERROR');
      const otherOwnersContact = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'idempotency-key': 'event-create-other-contact-owner-001',
      }, body: JSON.stringify({ ...invalidCreate, contact: { verified_email: 'other@example.test' } }) });
      assert.equal(otherOwnersContact.status, 422);
      assert.equal((await otherOwnersContact.json() as { code: string }).code, 'VALIDATION_ERROR');
      const createResponse = await api.request('/v1/events', { method: 'POST', headers: createHeaders, body: JSON.stringify(invalidCreate) });
      const createResponseBody = await createResponse.json() as Record<string, unknown>;
      assert.equal(createResponse.status, 201);
      assert.equal(createResponseBody.name, '作成候補');
      assert.equal(createResponseBody.lifecycle, 'DRAFT');
      assert.equal(createResponseBody.listed, false);
      assert.equal(createResponseBody.guide_public, false);
      assert.equal(createResponseBody.participation_mode, 'PUBLIC');
      assert.equal(createResponseBody.terms_version, '1');
      assert.equal(createResponseBody.participation_terms, currentTermsBody.participation_terms);
      assert.equal(createResponseBody.noindex, true);
      const createdEventId = createResponseBody.event_id as string;
      assert.match(createdEventId, /^[0-9a-f-]{36}$/i);
      recordWriteResponse('/v1/events', 'POST', createResponse, createResponseBody, invalidCreate);
      const createInvalidRevisions = ['bad', '-1', '1.5', '2147483648'];
      for (const [index, revision] of createInvalidRevisions.entries()) {
        const invalidRevision = await api.request('/v1/events', { method: 'POST', headers: {
          ...createHeaders, 'idempotency-key': `event-create-invalid-revision-${index}`, 'x-fespay-client-revision': revision,
        }, body: JSON.stringify(invalidCreate) });
        const invalidRevisionBody = await invalidRevision.json() as { code: string };
        assert.equal(invalidRevision.status, 422, `revision ${revision}`);
        assert.equal(invalidRevisionBody.code, 'VALIDATION_ERROR');
        assert.equal(invalidRevision.headers.get('set-cookie'), null);
        recordWriteResponse('/v1/events', 'POST', invalidRevision, invalidRevisionBody);
      }
      const createVersionZeroReplay = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'x-fespay-client-revision': '0',
      }, body: JSON.stringify(invalidCreate) });
      assert.equal(createVersionZeroReplay.status, 201);
      assert.equal((await createVersionZeroReplay.json() as { event_id: string }).event_id, createdEventId);
      const maximumRevisionCreateBody = { ...invalidCreate, name: '上限リビジョン作成' };
      const maximumRevisionCreate = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'idempotency-key': 'event-create-max-revision-001', 'x-fespay-client-revision': '2147483647',
      }, body: JSON.stringify(maximumRevisionCreateBody) });
      const maximumRevisionCreateResponse = await maximumRevisionCreate.json() as Record<string, unknown>;
      assert.equal(maximumRevisionCreate.status, 201);
      assert.equal(maximumRevisionCreateResponse.name, '上限リビジョン作成');
      recordWriteResponse('/v1/events', 'POST', maximumRevisionCreate, maximumRevisionCreateResponse, maximumRevisionCreateBody);
      for (const revision of createInvalidRevisions) {
        const createInvalidRevisionReplay = await api.request('/v1/events', { method: 'POST', headers: {
          ...createHeaders, 'x-fespay-client-revision': revision,
        }, body: JSON.stringify(invalidCreate) });
        const createInvalidRevisionReplayBody = await createInvalidRevisionReplay.json() as { code: string };
        assert.equal(createInvalidRevisionReplay.status, 422, `successful create replay revision ${revision}`);
        assert.equal(createInvalidRevisionReplayBody.code, 'VALIDATION_ERROR');
        assert.equal(createInvalidRevisionReplay.headers.get('set-cookie'), null);
        recordWriteResponse('/v1/events', 'POST', createInvalidRevisionReplay, createInvalidRevisionReplayBody);
      }
      const createMaximumRevisionReplay = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'x-fespay-client-revision': '2147483647',
      }, body: JSON.stringify(invalidCreate) });
      assert.equal(createMaximumRevisionReplay.status, 201);
      assert.equal((await createMaximumRevisionReplay.json() as { event_id: string }).event_id, createdEventId);
      const createdRows = await owner.query(
        `SELECT e.lifecycle,e.listed,e.guide_public,e.participation_mode,es.version::text AS settings_version,
                es.policy_version::text AS settings_policy_version,ep.policy_version::text AS terms_version,
                ep.terms,es.settings
           FROM public.events e JOIN public.event_settings es ON es.event_id=e.id
           JOIN public.event_policies ep ON ep.event_id=e.id AND ep.policy_version=es.policy_version
          WHERE e.id=$1::uuid`, [createdEventId]);
      assert.equal(createdRows.rowCount, 1);
      assert.equal(createdRows.rows[0].settings_version, '1');
      assert.equal(createdRows.rows[0].settings_policy_version, '1');
      assert.equal(createdRows.rows[0].terms_version, '1');
      assert.deepEqual(createdRows.rows[0].terms, {
        participation_terms: currentTermsBody.participation_terms, common_terms_version: '1',
      });
      assert.equal(createdRows.rows[0].settings.transfer_enabled, false);
      assert.equal(createdRows.rows[0].settings.cash_refund_enabled, true);
      assert.equal(createdRows.rows[0].settings.mobile_orders_enabled, false);
      assert.equal(createdRows.rows[0].settings.expiration_at, null);
      assert.equal(createdRows.rows[0].settings.cash_refund_window.ends_at, '2027-05-02T02:00:00.123456Z');
      assert.equal((createResponseBody.hosting_window as { starts_at: string }).starts_at, '2027-05-01T00:00:00.123456Z');
      assert.deepEqual(createdRows.rows[0].settings.features, {
        amount_input: 'REQUIRED', payment_a: 'REQUIRED', payment_b: 'REQUIRED',
        fixed_qr: 'PROHIBITED', products: 'PROHIBITED', inventory: 'PROHIBITED', orders: 'PROHIBITED',
        mobile_orders: 'PROHIBITED',
      });
      const createdSettings = await get(api, `/v1/events/${createdEventId}/settings`, new Headers({ cookie: ownerCookie }));
      assert.equal(createdSettings.response.status, 200);
      assert.equal((createdSettings.body as { version: string }).version, '1');
      assert.equal((createdSettings.body as { terms_version: string }).terms_version, '1');
      assert.equal((createdSettings.body as { participation_terms: string }).participation_terms, currentTermsBody.participation_terms);
      const createdGuide = await get(api, `/v1/events/${createdEventId}`, new Headers({ cookie: ownerCookie }));
      assert.equal(createdGuide.response.status, 200);
      assert.equal((createdGuide.body as { noindex: boolean }).noindex, true);
      assert.equal((createdGuide.body as { public_policy: { version: string } }).public_policy.version, '1');
      const createdList = await get(api, '/v1/events?name=%E4%BD%9C%E6%88%90%E5%80%99%E8%A3%9C');
      assert.equal(createdList.response.status, 200);
      assert.deepEqual((createdList.body as { items: unknown[] }).items, []);
      await owner.query('UPDATE public.events SET owner_account_id=$2 WHERE id=$1::uuid', [createdEventId, otherContactOwner]);
      const oldOwnerDraftReplay = await api.request('/v1/events', { method: 'POST', headers: createHeaders, body: JSON.stringify(invalidCreate) });
      assert.equal(oldOwnerDraftReplay.status, 404);
      assert.equal(oldOwnerDraftReplay.headers.get('set-cookie'), null);
      assert.equal((await oldOwnerDraftReplay.json() as { code: string }).code, 'RESOURCE_NOT_FOUND');
      await owner.query("UPDATE public.events SET lifecycle='PUBLISHED',listed=true,guide_public=true WHERE id=$1::uuid", [createdEventId]);
      const publicOldOwnerReplay = await api.request('/v1/events', { method: 'POST', headers: createHeaders, body: JSON.stringify(invalidCreate) });
      assert.equal(publicOldOwnerReplay.status, 201);
      assert.equal((await publicOldOwnerReplay.json() as { noindex: boolean }).noindex, false);
      await owner.query('UPDATE public.events SET guide_public=false WHERE id=$1::uuid', [createdEventId]);
      const privateOldOwnerReplay = await api.request('/v1/events', { method: 'POST', headers: createHeaders, body: JSON.stringify(invalidCreate) });
      assert.equal(privateOldOwnerReplay.status, 404);
      assert.equal(privateOldOwnerReplay.headers.get('set-cookie'), null);
      await owner.query("UPDATE public.events SET owner_account_id=$2,lifecycle='DRAFT',listed=false,guide_public=false WHERE id=$1::uuid", [createdEventId, ownerId]);
      assert.equal((await api.request('/v1/events', { method: 'POST', headers: createHeaders, body: JSON.stringify(invalidCreate) })).status, 201);
      assert.equal((await owner.query('SELECT count(*) FROM public.events WHERE id=$1::uuid', [createdEventId])).rows[0].count, '1');
      const replaySessionSignin = await call('sign-in/email', { email, password });
      const replaySessionCookie = replaySessionSignin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const replaySession = await auth.api.getSession({ headers: new Headers({ cookie: replaySessionCookie }) });
      assert.ok(replaySession);
      const replaySessionContext = await api.request('/v1/auth/context', { headers: { cookie: replaySessionCookie } });
      const replaySessionContextBody = await replaySessionContext.json() as { csrf_token: string };
      await owner.query('UPDATE auth.session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [replaySession.session.id]);
      const expiredCreateReplay = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, cookie: replaySessionCookie, 'x-csrf-token': replaySessionContextBody.csrf_token,
      }, body: JSON.stringify(invalidCreate) });
      assert.equal(expiredCreateReplay.status, 401);
      assert.equal(expiredCreateReplay.headers.get('set-cookie'), null);
      assert.equal((await expiredCreateReplay.json() as { code: string }).code, 'AUTH_REQUIRED');
      await owner.query('DELETE FROM auth.session WHERE id=$1', [replaySession.session.id]);
      const conflictingCreate = await api.request('/v1/events', { method: 'POST', headers: createHeaders,
        body: JSON.stringify({ ...invalidCreate, name: '別内容' }) });
      const conflictingCreateBody = await conflictingCreate.json();
      assert.equal(conflictingCreate.status, 409);
      assert.equal((conflictingCreateBody as { code: string }).code, 'IDEMPOTENCY_CONFLICT');
      recordWriteResponse('/v1/events', 'POST', conflictingCreate, conflictingCreateBody);
      const excessFractionCreate = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'idempotency-key': 'event-create-seven-fraction-001',
      }, body: JSON.stringify({ ...invalidCreate, hosting_window: window('2027-05-01T00:00:00.1234567Z', '2027-05-02T00:00:00.123456Z') }) });
      const excessFractionCreateBody = await excessFractionCreate.json();
      assert.equal(excessFractionCreate.status, 422);
      assert.equal((excessFractionCreateBody as { code: string }).code, 'VALIDATION_ERROR');
      recordWriteResponse('/v1/events', 'POST', excessFractionCreate, excessFractionCreateBody,
        { ...invalidCreate, hosting_window: window('2027-05-01T00:00:00.1234567Z', '2027-05-02T00:00:00.123456Z') }, false);
      const wrongTerms = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'idempotency-key': 'event-create-wrong-terms-001',
      }, body: JSON.stringify({ ...invalidCreate, terms_version: '2' }) });
      const wrongTermsBody = await wrongTerms.json();
      assert.equal(wrongTerms.status, 409);
      assert.equal((wrongTermsBody as { code: string }).code, 'TERMS_VERSION_MISMATCH');
      recordWriteResponse('/v1/events', 'POST', wrongTerms, wrongTermsBody);
      const unconfiguredApi = createApp(async () => {}, sessionApi, app, createPrivateEventAccess(sessionApi), config.secret,
        createEventSettingsAccess(sessionApi), createEventMutationAccess(sessionApi),
        { commonEventTerms: () => undefined, initialSettings: () => undefined });
      const unconfiguredCreate = await unconfiguredApi.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'idempotency-key': 'event-create-no-approved-source-001',
      }, body: JSON.stringify(invalidCreate) });
      const unconfiguredCreateBody = await unconfiguredCreate.json();
      assert.equal(unconfiguredCreate.status, 503);
      assert.equal((unconfiguredCreateBody as { code: string }).code, 'DEPENDENCY_UNAVAILABLE');
      assert.equal((await owner.query("SELECT count(*) FROM public.events WHERE name='作成候補'")).rows[0].count, '1');
      recordWriteResponse('/v1/events', 'POST', unconfiguredCreate, unconfiguredCreateBody);

      const createRequestHash = (await owner.query(
        "SELECT request_hash FROM public.idempotency_keys WHERE key='event-create-test-001'",
      )).rows[0].request_hash;
      const pendingCreateKey = 'event-create-pending-request-001';
      await owner.query(
        `INSERT INTO public.idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status)
         VALUES(gen_random_uuid(),'GLOBAL',NULL,$1,'createEvent',$2,$3,'PENDING')`,
        [ownerId,pendingCreateKey,createRequestHash],
      );
      const pendingCreate = await api.request('/v1/events', {
        method: 'POST', headers: { ...createHeaders, 'idempotency-key': pendingCreateKey, 'x-fespay-client-revision': '0' }, body: JSON.stringify(invalidCreate),
      });
      const pendingCreateBody = await pendingCreate.json() as { code: string; retryable: boolean };
      assert.equal(pendingCreate.status, 202);
      assert.equal(pendingCreateBody.code, 'REQUEST_IN_PROGRESS');
      assert.equal(pendingCreateBody.retryable, true);
      assert.equal(pendingCreate.headers.get('set-cookie'), null);
      recordWriteResponse('/v1/events', 'POST', pendingCreate, pendingCreateBody);
      const pendingCreateInvalidRevision = await api.request('/v1/events', {
        method: 'POST', headers: { ...createHeaders, 'idempotency-key': pendingCreateKey, 'x-fespay-client-revision': 'bad' },
        body: JSON.stringify(invalidCreate),
      });
      const pendingCreateInvalidRevisionBody = await pendingCreateInvalidRevision.json() as { code: string };
      assert.equal(pendingCreateInvalidRevision.status, 422);
      assert.equal(pendingCreateInvalidRevisionBody.code, 'VALIDATION_ERROR');
      recordWriteResponse('/v1/events', 'POST', pendingCreateInvalidRevision, pendingCreateInvalidRevisionBody);
      const pendingCreateChanged = await api.request('/v1/events', {
        method: 'POST', headers: { ...createHeaders, 'idempotency-key': pendingCreateKey },
        body: JSON.stringify({ ...invalidCreate, name: 'PENDING後の異なる要求' }),
      });
      assert.equal(pendingCreateChanged.status, 409);
      assert.equal((await pendingCreateChanged.json() as { code: string }).code, 'IDEMPOTENCY_CONFLICT');
      await owner.query('DELETE FROM public.idempotency_keys WHERE scope=\'GLOBAL\' AND actor_account_id=$1 AND key=$2', [ownerId,pendingCreateKey]);

      const concurrentCreateKey = 'event-create-concurrent-same-key-001';
      const concurrentCreate = () => api.request('/v1/events', {
        method: 'POST', headers: { ...createHeaders, 'idempotency-key': concurrentCreateKey }, body: JSON.stringify(invalidCreate),
      });
      const concurrentCreates = await Promise.all([concurrentCreate(), concurrentCreate()]);
      const concurrentCreateBodies = await Promise.all(concurrentCreates.map(response => response.json() as Promise<Record<string, unknown>>));
      assert.deepEqual(concurrentCreates.map(response => response.status), [201,201]);
      assert.equal(concurrentCreateBodies[0]?.event_id, concurrentCreateBodies[1]?.event_id);
      assert.equal((await owner.query('SELECT count(*) FROM public.idempotency_keys WHERE scope=\'GLOBAL\' AND actor_account_id=$1 AND key=$2', [ownerId,concurrentCreateKey])).rows[0].count, '1');
      assert.equal((await owner.query('SELECT count(*) FROM public.events WHERE id=$1::uuid', [concurrentCreateBodies[0]?.event_id])).rows[0].count, '1');
      for (const [index, response] of concurrentCreates.entries())
        recordWriteResponse('/v1/events', 'POST', response, concurrentCreateBodies[index]!);

      await owner.query('UPDATE public.auth_contexts SET privileged_mfa_verified_at=clock_timestamp() WHERE account_id=$1', [ownerId]);
      const draftUpdateBody = { ...updateBody, expected_version: '3' };
      const draftUpdateHeaders = { ...updateHeaders, 'idempotency-key': 'settings-update-concurrent-same-key-001' };
      const concurrentSettingsUpdate = () => api.request(`/v1/events/${draftId}/settings`, {
        method: 'PATCH', headers: draftUpdateHeaders, body: JSON.stringify(draftUpdateBody),
      });
      const concurrentSettingsResponses = await Promise.all([concurrentSettingsUpdate(), concurrentSettingsUpdate()]);
      const concurrentSettingsBodies = await Promise.all(concurrentSettingsResponses.map(response => response.json() as Promise<Record<string, unknown>>));
      assert.deepEqual(concurrentSettingsResponses.map(response => response.status), [200,200]);
      assert.equal(concurrentSettingsBodies[0]?.settings_id, concurrentSettingsBodies[1]?.settings_id);
      assert.equal((await owner.query('SELECT version::text FROM public.event_settings WHERE event_id=$1::uuid', [draftId])).rows[0].version, '4');
      assert.equal((await owner.query('SELECT count(*) FROM public.idempotency_keys WHERE event_id=$1::uuid AND key=$2', [draftId,draftUpdateHeaders['idempotency-key']])).rows[0].count, '1');
      for (const [index, response] of concurrentSettingsResponses.entries())
        recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', response, concurrentSettingsBodies[index]!);
      const unaccepted = await api.request('/v1/events', { method: 'POST', headers: {
        ...createHeaders, 'idempotency-key': 'event-create-unaccepted-001',
      }, body: JSON.stringify({ ...invalidCreate, accepted: false }) });
      const unacceptedBody = await unaccepted.json();
      assert.equal(unaccepted.status, 422);
      assert.equal((unacceptedBody as { code: string }).code, 'VALIDATION_ERROR');
      recordWriteResponse('/v1/events', 'POST', unaccepted, unacceptedBody);

      await owner.query(`CREATE FUNCTION public.fail_event_api_test_writes() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE event_name text;
        BEGIN
          IF TG_TABLE_NAME='events' THEN
            IF NEW.name='rollback_event_insert' THEN RAISE EXCEPTION 'injected event insert failure' USING ERRCODE='P0001'; END IF;
          ELSIF TG_TABLE_NAME IN ('event_policies','event_settings') THEN
            SELECT name INTO event_name FROM public.events WHERE id=NEW.event_id;
            IF TG_TABLE_NAME='event_policies' AND (event_name='rollback_policy_insert' OR NEW.terms->>'participation_terms'='rollback_policy_version') THEN
              RAISE EXCEPTION 'injected policy failure' USING ERRCODE='P0001';
            END IF;
            IF TG_TABLE_NAME='event_settings' AND ((TG_OP='INSERT' AND event_name='rollback_settings_insert') OR
              (TG_OP='UPDATE' AND NEW.settings->>'cash_refund_location'='rollback_settings_update')) THEN
              RAISE EXCEPTION 'injected settings failure' USING ERRCODE='P0001';
            END IF;
          ELSIF TG_TABLE_NAME='idempotency_keys' THEN
            SELECT name INTO event_name FROM public.events WHERE id=coalesce(NEW.event_id,NEW.result_resource_id);
            IF event_name='rollback_idempotency_insert' OR NEW.key='rollback_idempotency_update' THEN
              RAISE EXCEPTION 'injected idempotency failure' USING ERRCODE='P0001';
            END IF;
          ELSIF TG_TABLE_NAME='audit' THEN
            SELECT name INTO event_name FROM public.events WHERE id=NEW.event_id;
            IF event_name='rollback_audit_insert' OR NEW.reason='rollback_audit_update' THEN
              RAISE EXCEPTION 'injected audit failure' USING ERRCODE='P0001';
            END IF;
          END IF;
          RETURN NEW;
        END $$`);
      await owner.query('CREATE TRIGGER test_fail_event_insert BEFORE INSERT ON public.events FOR EACH ROW EXECUTE FUNCTION public.fail_event_api_test_writes()');
      await owner.query('CREATE TRIGGER test_fail_policy_write BEFORE INSERT ON public.event_policies FOR EACH ROW EXECUTE FUNCTION public.fail_event_api_test_writes()');
      await owner.query('CREATE TRIGGER test_fail_settings_write BEFORE INSERT OR UPDATE ON public.event_settings FOR EACH ROW EXECUTE FUNCTION public.fail_event_api_test_writes()');
      await owner.query('CREATE TRIGGER test_fail_idempotency_write BEFORE INSERT ON public.idempotency_keys FOR EACH ROW EXECUTE FUNCTION public.fail_event_api_test_writes()');
      await owner.query('CREATE TRIGGER test_fail_audit_write BEFORE INSERT ON public.audit FOR EACH ROW EXECUTE FUNCTION public.fail_event_api_test_writes()');

      for (const [name, suffix] of [
        ['rollback_event_insert', 'event'], ['rollback_policy_insert', 'policy'],
        ['rollback_settings_insert', 'settings'], ['rollback_idempotency_insert', 'idempotency'],
        ['rollback_audit_insert', 'audit'],
      ] as const) {
        const key = `rollback-create-${suffix}-001`;
        const response = await api.request('/v1/events', { method: 'POST', headers: {
          ...createHeaders, 'idempotency-key': key,
        }, body: JSON.stringify({ ...invalidCreate, name }) });
        const body = await response.json() as { code: string };
        assert.equal(response.status, 503, `${suffix} write failure must fail the request`);
        assert.equal(body.code, 'DB_UNAVAILABLE');
        assert.equal((await owner.query('SELECT count(*) FROM public.events WHERE name=$1', [name])).rows[0].count, '0');
        assert.equal((await owner.query('SELECT count(*) FROM public.idempotency_keys WHERE key=$1', [key])).rows[0].count, '0');
        recordWriteResponse('/v1/events', 'POST', response, body);
      }

      const updateFailureBase = {
        ...updateBody, expected_version: '1', participation_password_change: { action: 'CLEAR' },
      };
      await owner.query('UPDATE public.auth_contexts SET privileged_mfa_verified_at=clock_timestamp() WHERE account_id=$1', [ownerId]);
      for (const [key, body] of [
        ['rollback-update-settings-001', { ...updateFailureBase, cash_refund_location: 'rollback_settings_update' }],
        ['rollback-update-policy-001', { ...updateFailureBase, participation_terms: 'rollback_policy_version' }],
        ['rollback_idempotency_update', updateFailureBase],
        ['rollback-update-audit-001', { ...updateFailureBase, reason: 'rollback_audit_update' }],
      ] as const) {
        const response = await api.request(`/v1/events/${createdEventId}/settings`, { method: 'PATCH', headers: {
          ...updateHeaders, 'idempotency-key': key,
        }, body: JSON.stringify(body) });
        const responseBody = await response.json() as { code: string };
        assert.equal(response.status, 503, `failure injection ${key}: ${responseBody.code}`);
        assert.equal(responseBody.code, 'DB_UNAVAILABLE');
        const unchanged = await owner.query(
          `SELECT es.version::text,es.policy_version::text,es.settings,
                  es.financial_policy_version::text,
                  (SELECT count(*) FROM public.event_financial_policy_versions WHERE event_id=$1)::text AS financial_count,
                  (SELECT count(*) FROM public.event_policies WHERE event_id=$1::uuid)::text AS policy_count,
                  (SELECT count(*) FROM public.audit WHERE event_id=$1::uuid AND action='EVENT_SETTINGS_UPDATED')::text AS update_audit_count
             FROM public.event_settings es WHERE es.event_id=$1::uuid`, [createdEventId]);
        assert.equal(unchanged.rows[0].version, '1');
        assert.equal(unchanged.rows[0].policy_version, '1');
        assert.equal(unchanged.rows[0].policy_count, '1');
        assert.equal(unchanged.rows[0].financial_policy_version, '1');
        assert.equal(unchanged.rows[0].financial_count, '1');
        assert.equal(unchanged.rows[0].update_audit_count, '0');
        assert.deepEqual(unchanged.rows[0].settings, createdRows.rows[0].settings);
        assert.equal((await owner.query('SELECT count(*) FROM public.idempotency_keys WHERE key=$1', [key])).rows[0].count, '0');
        recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', response, responseBody);
      }
      await owner.query('DROP TRIGGER test_fail_event_insert ON public.events');
      await owner.query('DROP TRIGGER test_fail_policy_write ON public.event_policies');
      await owner.query('DROP TRIGGER test_fail_settings_write ON public.event_settings');
      await owner.query('DROP TRIGGER test_fail_idempotency_write ON public.idempotency_keys');
      await owner.query('DROP TRIGGER test_fail_audit_write ON public.audit');
      const retryAfterRollback = await api.request(`/v1/events/${createdEventId}/settings`, { method: 'PATCH', headers: {
        ...updateHeaders, 'idempotency-key': 'rollback_idempotency_update',
      }, body: JSON.stringify(updateFailureBase) });
      const retryAfterRollbackBody = await retryAfterRollback.json() as { version: string; terms_version: string };
      assert.equal(retryAfterRollback.status, 200);
      assert.equal(retryAfterRollbackBody.version, '2');
      assert.equal(retryAfterRollbackBody.terms_version, '2');
      const history = () => owner.query(
        `SELECT version::text, recorded_by, reason, conditions->>'cash_refund_location' AS location
           FROM public.event_financial_policy_versions WHERE event_id=$1 ORDER BY version::bigint`, [createdEventId]);
      const versions = (await history()).rows;
      assert.deepEqual(versions, [
        { version: '1', recorded_by: ownerId, reason: 'イベント作成', location: invalidCreate.venue },
        { version: '2', recorded_by: ownerId, reason: updateFailureBase.reason, location: updateFailureBase.cash_refund_location },
      ]);
      const termsOnly = { ...updateFailureBase, expected_version: '2', participation_terms: '参加条件の追記',
        charge_window: { ...updateFailureBase.charge_window, ends_at: '2027-04-30T15:00:00.1239Z' } };
      const changeTerms = () => api.request(`/v1/events/${createdEventId}/settings`, { method: 'PATCH',
        headers: { ...updateHeaders, 'idempotency-key': 'settings-terms-only-001' }, body: JSON.stringify(termsOnly) });
      for (let i = 0; i < 2; i++) {
        const response = await changeTerms();
        assert.equal(response.status, 200);
        assert.equal((await response.json()).terms_version, '3');
      }
      assert.deepEqual((await history()).rows, versions);
      const setExpiration = (expected: string, expiration: string) => api.request(`/v1/events/${createdEventId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'expiry-' + expected },
        body: JSON.stringify({ ...termsOnly, expected_version: expected, expiration_at: expiration, expiration_terms: '有効期限後に失効' }),
      });
      assert.equal((await setExpiration('3', '2027-05-05T00:00:00Z')).status, 200);
      await owner.query('UPDATE public.events SET first_charge_at=clock_timestamp() WHERE id=$1', [createdEventId]);
      const earlierExpiry = await setExpiration('4', '2027-05-04T00:00:00Z');
      assert.equal(earlierExpiry.status, 409);
      assert.equal((await earlierExpiry.json()).code, 'PROTECTED_POLICY_CHANGE');
      assert.equal((await history()).rowCount, 3);
      assert.deepEqual((await owner.query(
        `SELECT financial_policy_version::text,settings->>'expiration_at' AS expiry FROM event_settings WHERE event_id=$1`,
        [createdEventId])).rows, [{ financial_policy_version: '3', expiry: '2027-05-05T00:00:00Z' }]);


      assert.equal((await owner.query('SELECT count(*) FROM public.idempotency_keys WHERE key=$1', ['rollback_idempotency_update'])).rows[0].count, '1');
      contractRecords.push({ path: '/v1/events/{event_id}/settings', method: 'PATCH', status: retryAfterRollback.status,
        headers: { 'cache-control': retryAfterRollback.headers.get('cache-control'),
          'x-fespay-contract-revision': retryAfterRollback.headers.get('x-fespay-contract-revision'),
          'x-fespay-min-write-revision': retryAfterRollback.headers.get('x-fespay-min-write-revision') }, body: retryAfterRollbackBody });
      assert.equal((await get(api, `/v1/events/${privateId}/settings`)).response.status, 401);
      const participantEmail = 'participant@example.test';
      const participantPassword = randomBytes(24).toString('hex');
      assert.equal((await call('sign-up/email', { email: participantEmail, password: participantPassword, name: '参加者' })).status, 200);
      assert.ok((await auth.handler(new Request(delivered[1]!))).status < 400);
      const participantSignin = await call('sign-in/email', { email: participantEmail, password: participantPassword });
      const participantCookie = participantSignin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const participantSession = await auth.api.getSession({ headers: new Headers({ cookie: participantCookie }) });
      assert.ok(participantSession);
      const participantId = '00000000-0000-4000-8000-000000000041';
      await owner.query('INSERT INTO public.accounts(id,auth_user_ref) VALUES($1,$2)', [participantId, participantSession.user.id]);
      await owner.query(
        'INSERT INTO public.account_profiles(id,account_id,email,email_verified_at,display_name) VALUES(gen_random_uuid(),$1,$2,clock_timestamp(),$3)',
        [participantId, participantEmail, '参加者'],
      );
      await owner.query(
        'INSERT INTO public.memberships(id,event_id,account_id,accepted_policy_version,joined_at) VALUES(gen_random_uuid(),$1,$2,2,clock_timestamp())',
        [privateId, participantId],
      );
      const memberSettings = await get(api, `/v1/events/${privateId}/settings`, new Headers({ cookie: participantCookie }));
      assert.equal(memberSettings.response.status, 200);
      assert.equal((memberSettings.body as { participation_terms: string }).participation_terms, '更新後の試験用参加条件');
      await owner.query('DELETE FROM public.memberships WHERE event_id=$1 AND account_id=$2', [privateId, participantId]);
      const grantId = '00000000-0000-4000-8000-000000000042';
      await owner.query(
        'INSERT INTO public.grants(id,event_id,account_id,role,active,granted_by) VALUES($1,$2,$3,$5,true,$4)',
        [grantId, privateId, participantId, ownerId, 'EVENT_OPERATOR'],
      );
      await owner.query(
        'INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,permission) VALUES(gen_random_uuid(),$1,$2,$3,$4)',
        [privateId, grantId, participantId, 'READ_REPORT'],
      );
      const grantSettings = await get(api, `/v1/events/${privateId}/settings`, new Headers({ cookie: participantCookie }));
      assert.equal(grantSettings.response.status, 404);
      const participantContextResponse = await api.request('/v1/auth/context', { headers: { cookie: participantCookie } });
      const participantContext = await participantContextResponse.json() as { csrf_token: string };
      const participantSessionBeforeReject = await owner.query('SELECT "updatedAt","expiresAt" FROM auth.session WHERE id=$1', [participantSession.session.id]);
      const staffUpdate = await api.request(`/v1/events/${privateId}/settings`, {
        method: 'PATCH', headers: {
          cookie: participantCookie, origin: config.origin, 'content-type': 'application/json',
          'x-csrf-token': participantContext.csrf_token, 'idempotency-key': 'settings-update-staff-denied-001',
          'x-fespay-client-revision': '1',
        }, body: JSON.stringify({ ...updateBody, expected_version: '4' }),
      });
      const staffUpdateBody = await staffUpdate.json() as { code: string };
      assert.equal(staffUpdate.status, 404);
      assert.equal(staffUpdateBody.code, 'RESOURCE_NOT_FOUND');
      assert.equal(staffUpdate.headers.get('set-cookie'), null);
      const participantSessionAfterReject = await owner.query('SELECT "updatedAt","expiresAt" FROM auth.session WHERE id=$1', [participantSession.session.id]);
      assert.deepEqual(participantSessionAfterReject.rows[0], participantSessionBeforeReject.rows[0]);
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', staffUpdate, staffUpdateBody);
      const privateSettingsQuery = await get(api, `/v1/events/${privateId}/settings?debug=1`, new Headers({ cookie: ownerCookie }));
      assert.equal(privateSettingsQuery.response.status, 422);
      assert.equal((privateSettingsQuery.body as { code: string }).code, 'VALIDATION_ERROR');
      assert.equal((await get(api, '/v1/events/00000000-0000-4000-8000-000000000099/settings', new Headers({ cookie: ownerCookie }))).response.status, 404);

      const listed = await get(api, `/v1/events?${firstQuery}`);
      assert.equal(listed.response.status, 200);
      assert.equal(listed.response.headers.get('set-cookie'), null);
      assert.equal(listed.response.headers.get('cache-control'), 'no-store');
      assert.equal(listed.response.headers.get('x-fespay-contract-revision'), '1');
      assert.equal(listed.response.headers.get('x-fespay-min-write-revision'), '1');
      const first = listed.body as { items: Array<Record<string, unknown>>; next_cursor: string | null; checked_at: string };
      assert.equal(first.items.length, 1);
      assert.equal(first.items[0]?.event_id, publishedId);
      assert.equal(first.items[0]?.participation_mode, 'PASSWORD');
      assert.equal(first.items[0]?.noindex, false);
      assert.equal(first.items[0]?.organizer_name, '実行委員会');
      assert.equal(first.items[0]?.owner_account_id, undefined);
      assert.equal((first.items[0]?.public_policy as { version: string }).version, '3');
      assert.equal(first.items[0]?.terms_version, '2');
      assert.equal((first.items[0]?.public_policy as { charge_window: { starts_at: string; ends_at: string } }).charge_window.starts_at, '2027-04-30T15:00:00.123100Z');
      assert.equal((first.items[0]?.public_policy as { charge_window: { starts_at: string; ends_at: string } }).charge_window.ends_at, '2027-04-30T15:00:00.123900Z');
      assert.equal((first.items[0]?.public_policy as { payment_window: { starts_at: string; ends_at: string } }).payment_window.starts_at, '2027-05-01T00:00:00.1Z');
      assert.equal((first.items[0]?.public_policy as { payment_window: { starts_at: string; ends_at: string } }).payment_window.ends_at, '2027-05-01T00:00:00.1000001Z');
      assert.equal((first.items[0]?.public_policy as { transfer_window: { starts_at: string } }).transfer_window.starts_at, '2027-05-01T00:00:00Z');
      assert.equal((first.items[0]?.public_policy as { expiration_at: string }).expiration_at, '2027-05-04T00:00:00.123456Z');
      assert.equal((first.items[0]?.hosting_window as { starts_at: string; ends_at: string }).starts_at, '2027-04-30T15:00:00.123100Z');
      assert.equal((first.items[0]?.hosting_window as { starts_at: string; ends_at: string }).ends_at, '2027-04-30T15:00:00.123900Z');
      assert.deepEqual(Object.keys(first.items[0]!).sort(), [
        'event_id', 'name', 'description', 'organizer_name', 'venue', 'contact', 'hosting_window',
        'listed', 'guide_public', 'participation_mode', 'lifecycle', 'version', 'terms_version',
        'participation_terms', 'noindex', 'checked_at', 'public_policy',
      ].sort());
      assert.ok(first.next_cursor);
      const second = await get(api, `/v1/events?${firstQuery}&cursor=${encodeURIComponent(first.next_cursor)}`);
      assert.equal(second.response.status, 200);
      const secondBody = second.body as { items: Array<{ event_id: string }>; next_cursor: string | null };
      assert.equal(secondBody.items[0]?.event_id, futureId);
      assert.ok(secondBody.next_cursor);
      const third = await get(api, `/v1/events?${firstQuery}&cursor=${encodeURIComponent(secondBody.next_cursor)}`);
      assert.equal((third.body as { items: Array<{ event_id: string }> }).items[0]?.event_id, publicListedId);
      const cursorCodec = tokenCodec(config.secret);
      const firstCursorData = cursorCodec.read('public-events-cursor-v1', first.next_cursor) as { issuedAt: number; expires: number };
      assert.equal(firstCursorData.expires - firstCursorData.issuedAt, 30 * 60 * 1000);
      const withCursor = (query: string, cursor: string) => `/v1/events?${query}&cursor=${encodeURIComponent(cursor)}`;
      const changedFilters = await get(api, withCursor('name=%E5%AD%A6%E5%9C%92%E7%A5%AD&venue=%E5%88%A5%E4%BC%9A%E5%A0%B4&limit=1', first.next_cursor));
      assert.equal(changedFilters.response.status, 422);
      assert.equal((changedFilters.body as { code: string }).code, 'CURSOR_INVALID');
      const changedDate = await get(api, withCursor(`${firstQuery}&hosting_date=2027-05-01`, first.next_cursor));
      assert.equal(changedDate.response.status, 422);
      assert.equal((changedDate.body as { code: string }).code, 'CURSOR_INVALID');
      const [cursorPayload, cursorSignature] = first.next_cursor.split('.');
      const tamperedCursor = `${cursorPayload}.${cursorSignature[0] === 'A' ? 'B' : 'A'}${cursorSignature.slice(1)}`;
      const tampered = await get(api, withCursor(firstQuery, tamperedCursor));
      assert.equal(tampered.response.status, 422);
      assert.equal((tampered.body as { code: string }).code, 'CURSOR_INVALID');
      const cursorPosition = { startsAt: '2027-05-01T01:00:00.000000Z', eventId: publishedId };
      const cursorFilters = { name: '学園祭', venue: '中央広場', hostingDate: null };
      const expiredAt = Date.now() - 60_000;
      const expiredCursor = cursorCodec.sign('public-events-cursor-v1', {
        ...cursorFilters, ...cursorPosition, issuedAt: expiredAt - 30 * 60 * 1000, expires: expiredAt,
      });
      const expiredCursorResponse = await get(api, withCursor(firstQuery, expiredCursor));
      assert.equal(expiredCursorResponse.response.status, 422);
      assert.equal((expiredCursorResponse.body as { code: string }).code, 'CURSOR_INVALID');
      const wrongPurposeCursor = cursorCodec.sign('sessions-cursor-v1', {
        ...cursorFilters, ...cursorPosition, issuedAt: Date.now(), expires: Date.now() + 30 * 60 * 1000,
      });
      const wrongPurpose = await get(api, withCursor(firstQuery, wrongPurposeCursor));
      assert.equal(wrongPurpose.response.status, 422);
      assert.equal((wrongPurpose.body as { code: string }).code, 'CURSOR_INVALID');
      const tokyoDate = await get(api, '/v1/events?hosting_date=2027-05-01');
      assert.equal(tokyoDate.response.status, 200);
      assert.deepEqual(
        (tokyoDate.body as { items: Array<{ event_id: string }> }).items.map((item) => item.event_id),
        [publishedId],
      );
      assert.equal((await get(api, '/v1/events?limit=101')).response.status, 422);
      assert.equal((await get(api, '/v1/events?cursor=bad')).response.status, 422);
      const draftListed = await get(api, '/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD7');
      assert.deepEqual((draftListed.body as { items: unknown[] }).items, []);
      assert.equal((await get(api, `/v1/events/${draftId}`)).response.status, 404);
      const draftGuide = await get(api, `/v1/events/${draftId}`, new Headers({ cookie: ownerCookie }));
      assert.equal(draftGuide.response.status, 200);
      assert.equal(draftGuide.response.headers.get('x-robots-tag'), 'noindex');
      assert.equal((draftGuide.body as { noindex: boolean }).noindex, true);
      const unlisted = await get(api, `/v1/events/${unlistedId}`);
      assert.equal(unlisted.response.status, 200);
      assert.equal(unlisted.response.headers.get('x-robots-tag'), 'noindex');
      assert.equal(unlisted.response.headers.get('x-fespay-contract-revision'), '1');
      assert.equal((unlisted.body as { noindex: boolean }).noindex, true);
      const publicUnlisted = await get(api, `/v1/events/${publicUnlistedId}`);
      assert.equal((publicUnlisted.body as { participation_mode: string; noindex: boolean }).participation_mode, 'PUBLIC');
      assert.equal((publicUnlisted.body as { noindex: boolean }).noindex, true);
      assert.equal((publicUnlisted.body as { public_policy: { version: string } }).public_policy.version, '3');
      assert.equal((publicUnlisted.body as { terms_version: string }).terms_version, '2');
      const hiddenBeforeChange = await get(api, '/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD2');
      assert.deepEqual((hiddenBeforeChange.body as { items: unknown[] }).items, []);
      await owner.query('UPDATE public.events SET listed=true WHERE id=$1', [unlistedId]);
      const listedAfterChange = await get(api, '/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD2');
      assert.deepEqual((listedAfterChange.body as { items: Array<{ event_id: string }> }).items.map((item) => item.event_id), [unlistedId]);
      await owner.query('UPDATE public.events SET listed=false WHERE id=$1', [unlistedId]);
      const hiddenAfterChange = await get(api, '/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD2');
      assert.deepEqual((hiddenAfterChange.body as { items: unknown[] }).items, []);
      assert.equal((await get(api, `/v1/events/${privateId}`)).response.status, 404);
      assert.equal((await get(api, `/v1/events/${privateId}?limit=1`)).response.status, 404);
      assert.equal((await get(api, '/v1/events/00000000-0000-4000-8000-000000000099?limit=1')).response.status, 404);
      const publicDetailWithQuery = await get(api, `/v1/events/${publishedId}?limit=1`);
      assert.equal(publicDetailWithQuery.response.status, 422);
      assert.equal((publicDetailWithQuery.body as { code: string }).code, 'VALIDATION_ERROR');
      assert.equal((await get(api, `/v1/events/${publishedId}`)).response.headers.get('set-cookie'), null);
      const preciseDetail = await get(api, `/v1/events/${publishedId}`);
      assert.equal(preciseDetail.response.status, 200);
      assert.equal((preciseDetail.body as { public_policy: { charge_window: { starts_at: string; ends_at: string } } }).public_policy.charge_window.starts_at, '2027-04-30T15:00:00.123100Z');
      assert.equal((preciseDetail.body as { public_policy: { charge_window: { starts_at: string; ends_at: string } } }).public_policy.charge_window.ends_at, '2027-04-30T15:00:00.123900Z');
      await owner.query('UPDATE public.auth_contexts SET privileged_mfa_verified_at=clock_timestamp() WHERE account_id=$1', [ownerId]);
      const publishedUpdate = await api.request(`/v1/events/${publishedId}/settings`, {
        method: 'PATCH', headers: { ...updateHeaders, 'idempotency-key': 'settings-update-published-propagation-001' },
        body: JSON.stringify({ ...updateBody, expected_version: '3', participation_terms: '公開案内へ反映する試験条件' }),
      });
      assert.equal(publishedUpdate.status, 200);
      const publishedUpdateBody = await publishedUpdate.json() as Record<string, unknown>;
      assert.equal(publishedUpdateBody.version, '4');
      recordWriteResponse('/v1/events/{event_id}/settings', 'PATCH', publishedUpdate, publishedUpdateBody);
      const refreshedPublicGuide = await get(api, `/v1/events/${publishedId}`);
      assert.equal((refreshedPublicGuide.body as { terms_version: string }).terms_version, '3');
      assert.equal((refreshedPublicGuide.body as { participation_terms: string }).participation_terms, '公開案内へ反映する試験条件');
      assert.equal((refreshedPublicGuide.body as { public_policy: { version: string } }).public_policy.version, '4');
      const refreshedPublicList = await get(api, `/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD1&limit=1`);
      assert.equal((refreshedPublicList.body as { items: Array<{ terms_version: string; public_policy: { version: string } }> }).items[0]?.terms_version, '3');
      assert.equal((refreshedPublicList.body as { items: Array<{ terms_version: string; public_policy: { version: string } }> }).items[0]?.public_policy.version, '4');

      const privateAnonymous = await get(api, `/v1/events/${privateId}`);
      const nonexistentAnonymous = await get(api, '/v1/events/00000000-0000-4000-8000-000000000099');
      const errorSignature = (result: Awaited<ReturnType<typeof get>>) => {
        const { request_id: _requestId, ...body } = result.body as Record<string, unknown>;
        return {
          status: result.response.status,
          headers: {
            cacheControl: result.response.headers.get('cache-control'),
            contractRevision: result.response.headers.get('x-fespay-contract-revision'),
            minWriteRevision: result.response.headers.get('x-fespay-min-write-revision'),
            robots: result.response.headers.get('x-robots-tag'),
            setCookie: result.response.headers.get('set-cookie'),
            contentType: result.response.headers.get('content-type'),
          },
          body,
        };
      };
      assert.deepEqual(errorSignature(privateAnonymous), errorSignature(nonexistentAnonymous));
      const malformedCookie = await get(api, `/v1/events/${privateId}`, new Headers({
        cookie: `${SESSION_COOKIE}=first; ${SESSION_COOKIE}=second`,
      }));
      assert.deepEqual(errorSignature(malformedCookie), errorSignature(nonexistentAnonymous));

      const ownerSessionId = ownerSession.session.id;
      await owner.query(
        `UPDATE auth.session SET "createdAt"=clock_timestamp()-interval '10 days',
          "updatedAt"=clock_timestamp()-interval '6 days',
          "expiresAt"=clock_timestamp()+interval '1 day' WHERE id=$1`,
        [ownerSessionId],
      );
      const privateGuide = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.equal(privateGuide.response.status, 200);
      const refreshedCookie = privateGuide.response.headers.get('set-cookie') ?? '';
      assert.ok(refreshedCookie.includes(`${SESSION_COOKIE}=`));
      for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/'])
        assert.ok(refreshedCookie.toLowerCase().includes(attribute.toLowerCase()));
      assert.equal(privateGuide.response.headers.get('x-robots-tag'), 'noindex');
      assert.equal((privateGuide.body as { noindex: boolean }).noindex, true);
      assert.equal((privateGuide.body as Record<string, unknown>).owner_account_id, undefined);

      const sessionBeforeBadQuery = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0].updatedAt as Date;
      const ownerBadQuery = await get(api, `/v1/events/${privateId}?limit=1`, new Headers({ cookie: ownerCookie }));
      assert.equal(ownerBadQuery.response.status, 422);
      assert.equal((ownerBadQuery.body as { code: string }).code, 'VALIDATION_ERROR');
      assert.equal(ownerBadQuery.response.headers.get('set-cookie'), null);
      const sessionAfterBadQuery = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0].updatedAt as Date;
      assert.equal(sessionAfterBadQuery.getTime(), sessionBeforeBadQuery.getTime());
      const renewed = (await owner.query('SELECT "createdAt","updatedAt","expiresAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0];
      assert.ok(renewed.updatedAt.getTime() > Date.now() - 5000);
      assert.ok(Math.abs(renewed.expiresAt.getTime() - (renewed.updatedAt.getTime() + 7 * 86400000)) < 5000);
      const renewedMaxAge = Number(/Max-Age=(\d+)/.exec(refreshedCookie)?.[1]);
      assert.ok(renewedMaxAge >= 7 * 86400 - 10 && renewedMaxAge <= 7 * 86400);

      await owner.query(
        `UPDATE auth.session SET "createdAt"=clock_timestamp()-interval '29 days',
          "updatedAt"=clock_timestamp()-interval '1 day',
          "expiresAt"=clock_timestamp()+interval '6 days' WHERE id=$1`,
        [ownerSessionId],
      );
      const absoluteNear = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.equal(absoluteNear.response.status, 200);
      const absoluteSession = (await owner.query('SELECT "createdAt","updatedAt","expiresAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0];
      assert.ok(Math.abs(absoluteSession.expiresAt.getTime() - (absoluteSession.createdAt.getTime() + 30 * 86400000)) < 5000);
      const absoluteCookie = absoluteNear.response.headers.get('set-cookie') ?? '';
      const absoluteMaxAge = Number(/Max-Age=(\d+)/.exec(absoluteCookie)?.[1]);
      assert.ok(absoluteMaxAge > 0 && absoluteMaxAge < 2 * 86400);

      const ownerSessionBeforeUnverified = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0].updatedAt as Date;
      await owner.query('UPDATE auth."user" SET "emailVerified"=false WHERE id=$1', [ownerSession.user.id]);
      const unverifiedOwner = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.deepEqual(errorSignature(unverifiedOwner), errorSignature(nonexistentAnonymous));
      assert.equal(unverifiedOwner.response.headers.get('set-cookie'), null);
      await owner.query('UPDATE auth."user" SET "emailVerified"=true WHERE id=$1', [ownerSession.user.id]);
      const ownerSessionAfterUnverified = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [ownerSessionId])).rows[0].updatedAt as Date;
      assert.equal(ownerSessionAfterUnverified.getTime(), ownerSessionBeforeUnverified.getTime());

      const outsiderEmail = 'outsider@example.test';
      const outsiderPassword = randomBytes(24).toString('hex');
      const outsiderVerificationIndex = delivered.length;
      const outsiderSignup = await auth.handler(new Request(config.origin + '/api/auth/sign-up/email', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: config.origin },
        body: JSON.stringify({ email: outsiderEmail, password: outsiderPassword, name: 'Outsider' }),
      }));
      assert.equal(outsiderSignup.status, 200);
      const outsiderVerification = await auth.handler(new Request(delivered[outsiderVerificationIndex]!));
      assert.ok(outsiderVerification.status < 400);
      const outsiderSignin = await auth.handler(new Request(config.origin + '/api/auth/sign-in/email', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: config.origin },
        body: JSON.stringify({ email: outsiderEmail, password: outsiderPassword }),
      }));
      assert.equal(outsiderSignin.status, 200);
      const outsiderCookie = outsiderSignin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const outsiderSession = await auth.api.getSession({ headers: new Headers({ cookie: outsiderCookie }) });
      assert.ok(outsiderSession);
      const outsiderAccount = '00000000-0000-4000-8000-000000000038';
      await owner.query('INSERT INTO public.accounts(id,auth_user_ref) VALUES($1,$2)', [
        outsiderAccount, outsiderSession.user.id,
      ]);
      await owner.query(
        'INSERT INTO public.account_profiles(id,account_id,email,email_verified_at,display_name) VALUES(gen_random_uuid(),$1,$2,clock_timestamp(),$3)',
        [outsiderAccount, outsiderEmail, 'Fixture Outsider'],
      );
      const outsiderPrivate = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: outsiderCookie }));
      assert.deepEqual(errorSignature(outsiderPrivate), errorSignature(nonexistentAnonymous));
      const outsiderSettingsBefore = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [outsiderSession.session.id])).rows[0].updatedAt as Date;
      const outsiderSettings = await get(api, `/v1/events/${privateId}/settings`, new Headers({ cookie: outsiderCookie }));
      assert.equal(outsiderSettings.response.status, 404);
      assert.equal(outsiderSettings.response.headers.get('set-cookie'), null);
      const nonexistentSettings = await get(api, '/v1/events/00000000-0000-4000-8000-000000000099/settings', new Headers({ cookie: ownerCookie }));
      assert.deepEqual(errorSignature(outsiderSettings), errorSignature(nonexistentSettings));
      const outsiderSettingsAfter = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [outsiderSession.session.id])).rows[0].updatedAt as Date;
      assert.equal(outsiderSettingsAfter.getTime(), outsiderSettingsBefore.getTime());
      const outsiderSessionBefore = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [outsiderSession.session.id])).rows[0].updatedAt as Date;
      await owner.query('UPDATE auth.session SET "updatedAt"=clock_timestamp()-interval \'6 days\' WHERE id=$1', [outsiderSession.session.id]);
      assert.equal((await get(api, `/v1/events/${privateId}`, new Headers({ cookie: outsiderCookie }))).response.status, 404);
      const outsiderSessionAfter = (await owner.query('SELECT "updatedAt" FROM auth.session WHERE id=$1', [outsiderSession.session.id])).rows[0].updatedAt as Date;
      assert.ok(outsiderSessionAfter.getTime() < Date.now() - 5 * 86400000);
      assert.ok(outsiderSessionAfter.getTime() < outsiderSessionBefore.getTime());
      await owner.query('UPDATE public.accounts SET status=\'DELETED\' WHERE id=$1', [outsiderAccount]);
      const deletedOwner = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: outsiderCookie }));
      assert.deepEqual(errorSignature(deletedOwner), errorSignature(nonexistentAnonymous));

      await owner.query('UPDATE public.auth_contexts SET revoked_at=clock_timestamp() WHERE auth_session_ref=$1', [ownerSessionId]);
      const revokedOwner = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: ownerCookie }));
      assert.deepEqual(errorSignature(revokedOwner), errorSignature(nonexistentAnonymous));
      assert.equal(await owner.query('SELECT 1 FROM auth.session WHERE id=$1', [ownerSessionId]).then(result => result.rowCount), 0);
      const expiredSignin = await call('sign-in/email', { email, password });
      const expiredCookie = expiredSignin.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const expiredSession = await auth.api.getSession({ headers: new Headers({ cookie: expiredCookie }) });
      assert.ok(expiredSession);
      await owner.query('UPDATE auth.session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [expiredSession.session.id]);
      const expiredAccess = await get(api, `/v1/events/${privateId}`, new Headers({ cookie: expiredCookie }));
      assert.deepEqual(errorSignature(expiredAccess), errorSignature(nonexistentAnonymous));
      assert.equal(expiredAccess.response.headers.get('set-cookie'), null);

      const originalSettings = (await owner.query(
        'SELECT settings,financial_policy_version FROM public.event_settings WHERE event_id=$1', [publishedId])).rows[0];
      const invalidSettings = [
        { ...settings, charge_window: { starts_at: '2027-05-01', ends_at: '2027-05-03T00:00:00Z' } },
        { ...settings, charge_window: { starts_at: '2027-02-30T00:00:00Z', ends_at: '2027-03-01T00:00:00Z' } },
        { ...settings, charge_window: { starts_at: '2027-05-01T00:00:00+24:00', ends_at: '2027-05-02T00:00:00Z' } },
        { ...settings, charge_window: { starts_at: '2027-05-01T00:00:00.123900Z', ends_at: '2027-05-01T00:00:00.123100Z' } },
        { ...settings, charge_window: { starts_at: '2027-05-01T00:00:00.123100Z', ends_at: '2027-05-01T09:00:00.123100+09:00' } },
        { ...settings, charge_window: { starts_at: '2027-05-03T00:00:00Z', ends_at: '2027-05-01T00:00:00Z' } },
        { ...settings, expiration_at: '2027-02-30T00:00:00Z' },
      ];
      try {
        for (const [index, invalid] of invalidSettings.entries()) {
          const version = Number(originalSettings.financial_policy_version) + index + 1;
          await insertFinancialPolicy(owner, publishedId, ownerId, version, invalid);
          await owner.query('UPDATE public.event_settings SET settings=$1, financial_policy_version=$3 WHERE event_id=$2', [JSON.stringify(invalid), publishedId, version]);
          for (const path of ['/v1/events?name=%E5%AD%A6%E5%9C%92%E7%A5%AD1', `/v1/events/${publishedId}`]) {
            const badDate = await get(api, path);
            assert.equal(badDate.response.status, 503);
            assert.equal((badDate.body as { code: string }).code, 'DEPENDENCY_UNAVAILABLE');
          }
        }
      } finally {
        await owner.query('UPDATE public.event_settings SET settings=$1, financial_policy_version=$3 WHERE event_id=$2', [JSON.stringify(originalSettings.settings), publishedId, originalSettings.financial_policy_version]);
      }
      assert.equal((await get(api, '/v1/events/not-a-uuid')).response.status, 422);
      assert.equal((await get(api, '/v1/events/00000000-0000-4000-8000-000000000099')).response.status, 404);

      const localPython = fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url));
      const python = process.env.PYTHON ?? (await access(localPython).then(() => localPython, () => 'python3'));
      const validation = spawnSync(python, [fileURLToPath(new URL('./validate-responses.py', import.meta.url))], {
        input: JSON.stringify(contractRecords), encoding: 'utf8',
      });
      assert.equal(validation.status, 0, validation.stderr);
      t.diagnostic(validation.stdout.trim());
    });
  } finally { await app.end(); await owner.end(); await db.stop(); }
});
