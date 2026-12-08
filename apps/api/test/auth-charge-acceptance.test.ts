// Cross-PR test. Run against the combined authentication and charge API branches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { Pool } from 'pg';
import { createSessionApi } from '../src/session-api.js';
import { createAuth } from '../src/auth.js';
import { readConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { financialSettings, insertFinancialPolicy } from './financial-policy-fixture.js';
import { startDatabase } from './database.js';

test('AT-006 Google operator must complete business MFA before a charge', async () => {
  const db = await startDatabase(),
    pool = new Pool({ connectionString: db.appUrl });
  try {
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    const config = readConfig({
      APP_ORIGIN: 'https://fespay.test',
      DATABASE_URL: db.appUrl,
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      GOOGLE_CLIENT_ID: 'test',
      GOOGLE_CLIENT_SECRET: 'test-only',
    });
    let identity = 'operator';
    const provider = async () => ({
      sub: 'test-google-' + identity,
      name: identity,
      email: identity + '@example.invalid',
    });
    const api = createApp(
      async () => {},
      createSessionApi(config, createAuth(config, pool), pool, provider),
    );
    const getContext = async (cookie = '') => {
      const r = await api.request('/v1/auth/context', { headers: { cookie } });
      return {
        cookie: cookie || r.headers.getSetCookie()[0].split(';')[0],
        origin: config.origin,
        'content-type': 'application/json',
        'X-FesPay-Client-Revision': '1',
        'X-CSRF-Token': (await r.json()).csrf_token,
      };
    };
    let headers = await getContext();
    const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
      api.request('/v1/' + path, {
        method: 'POST',
        headers: { ...headers, ...extra },
        body: JSON.stringify(body),
      });
    async function google(intent: string) {
      const start = await post('auth/google/start', { intent, return_path: '/account' });
      assert.equal(start.status, 200);
      const f = await start.json(),
        state = new URL(f.authorization_url).searchParams.get('state')!;
      const r = await api.request(
        '/v1/auth/google/callback?' + new URLSearchParams({ code: 'test', state }),
        { headers },
      );
      assert.equal(r.status, 302);
      return { id: f.flow_id, response: r };
    }
    headers = await getContext(
      (await google('LOGIN')).response.headers.getSetCookie()[0].split(';')[0],
    );
    const operator = (await (await api.request('/v1/auth/session', { headers })).json()).account
      .account_id;
    const event = randomUUID(),
      grant = randomUUID(),
      operatorHeaders = headers;
    async function newDevice() {
      headers = await getContext();
      headers = await getContext(
        (await google('LOGIN')).response.headers.getSetCookie()[0].split(';')[0],
      );
      return headers;
    }
    identity = 'visitor';
    const firstDevice = await newDevice();
    const target = (await (await api.request('/v1/auth/session', { headers })).json()).account
      .account_id;
    identity = 'operator';
    headers = operatorHeaders;
    await pool.query(
      "INSERT INTO public.events(id,owner_account_id,name,lifecycle,starts_at,ends_at) VALUES($1,$2,'試験','RUNNING',now()-interval '1 day',now()+interval '1 day')",
      [event, target],
    );
    await pool.query(
      "INSERT INTO public.event_policies(id,event_id,policy_version,terms,effective_at,created_by) VALUES(gen_random_uuid(),$1,1,'{}',now()-interval '1 day',$2)",
      [event, target],
    );
    const settings = financialSettings({
      starts_at: new Date(Date.now() - 3600000).toISOString(),
      ends_at: new Date(Date.now() + 3600000).toISOString(),
    });
    await insertFinancialPolicy(pool, event, target, 1, settings);
    await pool.query(
      'INSERT INTO public.event_settings(id,event_id,policy_version,settings,financial_policy_version) VALUES(gen_random_uuid(),$1,1,$2,1)',
      [event, JSON.stringify(settings)],
    );
    await pool.query(
      "INSERT INTO public.memberships(id,event_id,account_id,status,accepted_policy_version,joined_at) VALUES(gen_random_uuid(),$1,$2,'ACTIVE',1,now())",
      [event, target],
    );
    await pool.query(
      'INSERT INTO public.wallets(id,event_id,account_id) VALUES(gen_random_uuid(),$1,$2)',
      [event, target],
    );
    await pool.query(
      "INSERT INTO public.grants(id,event_id,account_id,role,active,granted_by) VALUES($1,$2,$3,'EVENT_OPERATOR',true,$4)",
      [grant, event, operator, target],
    );
    await pool.query(
      "INSERT INTO public.grant_permissions(id,event_id,grant_id,account_id,permission) VALUES(gen_random_uuid(),$1,$2,$3,'CHARGE')",
      [event, grant, operator],
    );
    await pool.query(
      "INSERT INTO public.service_control(id,status) VALUES(gen_random_uuid(),'ENABLED')",
    );
    async function charge() {
      const token = randomBytes(32).toString('base64url');
      await pool.query(
        "INSERT INTO public.tokens(id,event_id,purpose,subject_account_id,token_hash,expires_at) VALUES(gen_random_uuid(),$1,'RECEPTION',$2,$3,now()+interval '10 minutes')",
        [event, target, createHash('sha256').update(token).digest()],
      );
      return post(
        'events/' + event + '/charges',
        { identity_token: token, amount: '1500' },
        { 'Idempotency-Key': randomUUID() },
      );
    }
    const before = await charge();
    assert.equal(before.status, 403, 'This test requires the charge API from PR #49');
    assert.equal((await before.json()).code, 'MFA_REQUIRED');
    assert.equal(
      (await pool.query('SELECT id FROM cash_operations WHERE event_id=$1', [event])).rowCount,
      0,
    );
    assert.equal(
      (
        await post('auth/reauthentications/google', {
          verified_flow_id: (await google('REAUTHENTICATE')).id,
        })
      ).status,
      200,
    );
    const enroll = await (await post('auth/mfa/enrollments', {})).json();
    const otp = createOTP(
      new TextDecoder().decode(
        base32.decode(new URL(enroll.otpauth_uri).searchParams.get('secret')!),
      ),
    );
    const step = Math.floor(Date.now() / 30000);
    assert.equal(
      (
        await post('auth/mfa/enrollments/confirm', {
          enrollment_id: enroll.enrollment_id,
          code: await otp.hotp(step),
        })
      ).status,
      200,
    );
    assert.equal(
      (await post('auth/mfa/verifications/totp', { code: await otp.hotp(step + 1) })).status,
      200,
    );
    const after = await charge();
    assert.equal(after.status, 201);
    const prepared = await after.json();
    assert.equal(prepared.status, 'PREPARED');
    const complete = await post(
      'events/' + event + '/charges/' + prepared.charge_id + '/complete',
      { expected_version: prepared.version, amount: '1500', cash_received_confirmed: true },
      { 'Idempotency-Key': randomUUID() },
    );
    assert.equal(complete.status, 200);
    const transaction = (await complete.json()).transaction_id;
    await pool.query(
      "UPDATE public.auth_contexts SET last_business_activity_at=now()-interval '31 minutes' WHERE account_id=$1",
      [operator],
    );
    assert.equal((await charge()).status, 403);
    await post('auth/sessions/revoke', { scope: 'ALL' });
    assert.equal((await charge()).status, 401);
    identity = 'visitor';
    const nextDevice = await newDevice();
    const path = '/v1/events/' + event + '/wallet';
    const wallets: string[] = [];
    for (const device of [firstDevice, nextDevice]) {
      const w = await api.request(path, { headers: device });
      assert.equal(w.status, 200);
      const result = await w.json();
      wallets.push(result.wallet_id);
      assert.equal(result.available_amount, '1500');
      const history = await api.request(path + '/activity', { headers: device });
      assert.equal(history.status, 200);
      assert.equal((await history.json()).items[0].transaction_id, transaction);
    }
    assert.equal(wallets[0], wallets[1]);
    const reauth = await google('REAUTHENTICATE');
    assert.equal(
      (await post('auth/reauthentications/google', { verified_flow_id: reauth.id })).status,
      200,
    );
    const deletion = await post('accounts/me/deletion', { confirmed: true, reason: '試験' });
    assert.equal(deletion.status, 409);
    const { blockers } = await deletion.json();
    assert.ok(
      blockers.some(
        (item: { code: string; resource_id: string }) =>
          item.code === 'WALLET_UNRESOLVED' && item.resource_id === wallets[0],
      ),
    );
    await post('auth/sessions/revoke', { scope: 'ALL' });
    for (const device of [firstDevice, nextDevice])
      assert.equal((await api.request(path, { headers: device })).status, 401);
  } finally {
    await pool.end();
    await db.stop();
  }
});
