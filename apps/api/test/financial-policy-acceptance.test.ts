// Cross-PR acceptance: #52 supplies event settings and #49 supplies charges.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { createAuth } from '../src/auth.js';
import { readConfig } from '../src/config.js';
import { createEventMutationAccess, createEventSettingsAccess, createPrivateEventAccess } from '../src/event-auth.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { createSessionApi } from '../src/session-api.js';
import { startDatabase } from './database.js';

// Queue two independent HTTP requests behind the event lock and observe both
// waiters in PostgreSQL before releasing them in their arrival order.
async function raceOnEvent(db: Pool, event: string, first: () => Promise<Response>, second: () => Promise<Response>) {
  const gate = await db.connect();
  const pending: Promise<Response>[] = [];
  try {
    await gate.query('BEGIN');
    const id = (await gate.query('SELECT pg_backend_pid() AS pid FROM events WHERE id=$1 FOR UPDATE', [event])).rows[0].pid;
    for (const request of [first, second]) {
      pending.push(request());
      let count = 0;
      const deadline = Date.now() + 5000;
      while (count < pending.length && Date.now() < deadline) {
        count = (await db.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname=current_database() AND usename='fespay_app' AND query LIKE '%FROM public.events%FOR UPDATE%'
              AND cardinality(pg_blocking_pids(pid)) > 0 AND ($1=ANY(pg_blocking_pids(pid))
                  OR EXISTS (SELECT 1 FROM unnest(pg_blocking_pids(pid)) b WHERE $1=ANY(pg_blocking_pids(b))))`, [id])).rows[0].n;
        if (count < pending.length) await setTimeout(10);
      }
      assert.equal(count, pending.length, 'each request must reach the event row lock before release');
    }
  } finally {
    await gate.query('ROLLBACK');
    gate.release();
    await Promise.allSettled(pending);
  }
  return Promise.all(pending);
}

test('AT-019 charge transactions retain the refund terms used at completion in either event lock order', async () => {
  const db = await startDatabase();
  const admin = new Pool({ connectionString: db.adminUrl });
  const pool = new Pool({ connectionString: db.appUrl });
  try {
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    const config = readConfig({ APP_ORIGIN: 'https://fespay.test', DATABASE_URL: db.appUrl,
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'), GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test-only' });
    let identity = '';
    const sessions = createSessionApi(config, createAuth(config, pool), pool, async () => ({
      sub: identity, name: identity, email: identity + '@example.invalid',
    }));
    const api = createApp(async () => {}, sessions, pool, createPrivateEventAccess(sessions), config.secret,
      createEventSettingsAccess(sessions), createEventMutationAccess(sessions));
    async function login(name: string) {
      identity = name;
      const context = await api.request('/v1/auth/context');
      const headers = { cookie: context.headers.getSetCookie()[0].split(';')[0], origin: config.origin,
        'content-type': 'application/json', 'x-fespay-client-revision': '1', 'x-csrf-token': (await context.json()).csrf_token };
      const start = await api.request('/v1/auth/google/start', { method: 'POST', headers,
        body: JSON.stringify({ intent: 'LOGIN', return_path: '/account' }) });
      assert.equal(start.status, 200);
      const state = new URL((await start.json()).authorization_url).searchParams.get('state')!;
      const callback = await api.request('/v1/auth/google/callback?' + new URLSearchParams({ code: 'test', state }), { headers });
      assert.equal(callback.status, 302);
      headers.cookie = callback.headers.getSetCookie()[0].split(';')[0];
      headers['x-csrf-token'] = (await (await api.request('/v1/auth/context', { headers })).json()).csrf_token;
      const session = await api.request('/v1/auth/session', { headers });
      const id = (await session.json()).account.account_id;
      await admin.query(`UPDATE auth_contexts SET business_mfa_verified_at=now(),privileged_mfa_verified_at=now(),
                             last_business_activity_at=now() WHERE account_id=$1`, [id]);
      return { id, headers };
    }
    const owner = await login('organizer');
    const cashier = await login('cashier');
    const write = async (actor: typeof owner, method: string, path: string, body: object, key: string = randomUUID()) =>
      api.request('/v1/events' + path, { method, headers: { ...actor.headers, 'idempotency-key': key }, body: JSON.stringify(body) });
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const hostingWindow = { starts_at: new Date(Date.now() - 86400000).toISOString(), ends_at: tomorrow + 'T07:00:00Z' };
    const created = await write(owner, 'POST', '', { name: '条件履歴', description: '', organizer_name: '運営', venue: '受付',
      contact: { https_url: 'https://example.test/refunds' }, hosting_window: hostingWindow, terms_version: '1', accepted: true });
    assert.equal(created.status, 201);
    const event = (await created.json()).event_id;
    // Publication, membership and reception-token issuance are separate features.
    const visitor = randomUUID();
    const grant = randomUUID();
    await admin.query("UPDATE events SET lifecycle='RUNNING' WHERE id=$1", [event]);
    await admin.query('INSERT INTO accounts(id) VALUES($1)', [visitor]);
    await admin.query("INSERT INTO account_profiles(id,account_id,email,display_name) VALUES(gen_random_uuid(),$1,'v@example.invalid','Visitor')", [visitor]);
    await admin.query("INSERT INTO memberships(id,event_id,account_id,status,accepted_policy_version,joined_at) VALUES(gen_random_uuid(),$1,$2,'ACTIVE',1,now())", [event, visitor]);
    await admin.query('INSERT INTO wallets(id,event_id,account_id) VALUES(gen_random_uuid(),$1,$2)', [event, visitor]);
    await admin.query("INSERT INTO grants(id,event_id,account_id,role,granted_by) VALUES($1,$2,$3,'EVENT_OPERATOR',$4)", [grant, event, cashier.id, owner.id]);
    await admin.query("INSERT INTO grant_permissions(id,event_id,grant_id,account_id,permission) VALUES(gen_random_uuid(),$1,$2,$3,'CHARGE')", [event, grant, cashier.id]);
    await admin.query("INSERT INTO service_control(id,status) VALUES(gen_random_uuid(),'ENABLED')");
    async function prepare() {
      const token = randomBytes(32).toString('base64url');
      await admin.query(`INSERT INTO tokens(id,event_id,purpose,subject_account_id,token_hash,expires_at)
                         VALUES(gen_random_uuid(),$1,'RECEPTION',$2,$3,now()+interval '5 minutes')`,
        [event, visitor, createHash('sha256').update(token).digest()]);
      const response = await write(cashier, 'POST', '/' + event + '/charges', { identity_token: token, amount: '500' });
      assert.equal(response.status, 201);
      const prepared = await response.json();
      const key = randomUUID();
      return () => write(cashier, 'POST', '/' + event + '/charges/' + prepared.charge_id + '/complete',
        { expected_version: prepared.version, amount: '500', cash_received_confirmed: true }, key);
    }
    const path = '/' + event + '/settings';
    const current = await api.request('/v1/events' + path, { headers: owner.headers });
    assert.equal(current.status, 200);
    const { settings_id, event_id, terms_version, version, first_charge_at, checked_at, ...conditions } = await current.json();
    const endAt = (hour: string) => ({ ...conditions.cash_refund_window, ends_at: tomorrow + 'T' + hour + ':00:00Z' });
    assert.equal(conditions.cash_refund_window.ends_at, endAt('09').ends_at);
    const patch = (expected: string, changes: object, key: string = randomUUID()) => write(owner, 'PATCH', path,
      { ...conditions, expected_version: expected, participation_password_change: { action: 'CLEAR' }, reason: '条件変更', ...changes }, key);
    const completeA = await prepare();
    const [a, shortened] = await raceOnEvent(admin, event, completeA, () => patch('1', { cash_refund_window: endAt('08') }));
    assert.equal(a.status, 200);
    const transactionA = (await a.json()).transaction_id;
    assert.equal(shortened.status, 409);
    assert.equal((await shortened.json()).code, 'PROTECTED_POLICY_CHANGE');
    const completeB = await prepare();
    const extensionKey = randomUUID();
    const extend = () => patch('1', { cash_refund_window: endAt('11') }, extensionKey);
    const [extended, b] = await raceOnEvent(admin, event, extend, completeB);
    assert.equal(extended.status, 200);
    assert.equal(b.status, 200);
    const transactionB = (await b.json()).transaction_id;
    assert.notEqual(transactionA, transactionB);
    assert.equal((await extend()).status, 200);
    assert.equal((await (await completeA()).json()).transaction_id, transactionA);
    assert.equal((await (await completeB()).json()).transaction_id, transactionB);
    const later = await patch('2', { cash_refund_window: endAt('12') });
    assert.equal(later.status, 200);
    for (const change of [{ cash_refund_enabled: false }, { cash_refund_window: endAt('10') },
      { expiration_at: tomorrow + 'T15:00:00Z', expiration_terms: '期限後に失効' }]) {
      const refused = await patch('3', { cash_refund_window: endAt('12'), ...change });
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).code, 'PROTECTED_POLICY_CHANGE');
    }
    const applied = await admin.query(
      `SELECT t.id,t.financial_policy_version::text AS version,p.conditions #>> '{cash_refund_window,ends_at}' AS deadline,
              count(l.id)::int AS entries FROM transactions t JOIN ledger_entries l ON l.transaction_id=t.id
         JOIN event_financial_policy_versions p ON (p.event_id,p.version)=(t.event_id,t.financial_policy_version)
        WHERE t.id=ANY($1::uuid[]) GROUP BY t.id,p.conditions ORDER BY t.financial_policy_version`, [[transactionA, transactionB]]);
    assert.deepEqual(applied.rows, [
      { id: transactionA, version: '1', deadline: endAt('09').ends_at, entries: 2 },
      { id: transactionB, version: '2', deadline: endAt('11').ends_at, entries: 2 },
    ]);
    assert.deepEqual((await admin.query('SELECT version::text FROM event_financial_policy_versions WHERE event_id=$1 ORDER BY version::bigint', [event])).rows,
      [{ version: '1' }, { version: '2' }, { version: '3' }]);
    assert.deepEqual((await admin.query('SELECT version::text,financial_policy_version::text FROM event_settings WHERE event_id=$1', [event])).rows,
      [{ version: '3', financial_policy_version: '3' }]);
    assert.equal((await admin.query('SELECT available_amount::text FROM wallets WHERE event_id=$1 AND account_id=$2', [event, visitor])).rows[0].available_amount, '1000');
  } finally {
    await pool.end();
    await admin.end();
    await db.stop();
  }
});
