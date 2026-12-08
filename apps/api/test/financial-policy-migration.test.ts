import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Pool } from 'pg';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { startDatabase } from './database.js';
import { financialSettings, insertFinancialPolicy } from './financial-policy-fixture.js';

const root = new URL('../../../', import.meta.url);

// Install the actual prior SQL and checksum records so the normal runner
// upgrades a populated 0009 database without needing a test-only runner flag.
async function installPriorSchema(owner: Pool) {
  const manifest: { id: string; file: string; sha256: string }[] =
    JSON.parse(await readFile(new URL('database/migrations/manifest.json', root), 'utf8'));
  const end = manifest.findIndex(m => m.id === '0010-financial-policy-history');
  assert.equal(manifest[end - 1]?.id, '0009-preauth-retirements');
  await owner.query(`CREATE SCHEMA fespay_meta;
    CREATE TABLE fespay_meta.migrations (id text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const migration of manifest.slice(0, end)) {
    await owner.query(await readFile(new URL(migration.file, root), 'utf8'));
    await owner.query('INSERT INTO fespay_meta.migrations(id,sha256) VALUES ($1,$2)', [migration.id, migration.sha256]);
  }
}

async function seedEvent(owner: Pool, actor: string, settings: object) {
  const event = randomUUID();
  await owner.query("INSERT INTO events(id, owner_account_id, name, starts_at, ends_at) VALUES ($1,$2,'テスト',now(),now()+interval '1 day')", [event, actor]);
  await owner.query("INSERT INTO event_policies(id,event_id,policy_version,terms,effective_at,created_by) VALUES(gen_random_uuid(),$1,1,'{}',now(),$2)", [event, actor]);
  await owner.query('INSERT INTO event_settings(id,event_id,policy_version,settings) VALUES(gen_random_uuid(),$1,1,$2)', [event, settings]);
  await owner.query('INSERT INTO memberships(id,event_id,account_id,accepted_policy_version,joined_at) VALUES(gen_random_uuid(),$1,$2,1,now())', [event, actor]);
  await owner.query('INSERT INTO wallets(id,event_id,account_id) VALUES(gen_random_uuid(),$1,$2)', [event, actor]);
  return event;
}

// undefined selects the old writer (or a new writer omitting the column).
async function postCharge(pool: Pool, event: string, actor: string, version?: number) {
  const client = await pool.connect();
  const id = randomUUID();
  const key = randomUUID();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
      VALUES ($1,'EVENT',$2,$3,'completeCharge',$4::uuid::text,decode(repeat('01',32),'hex'),'SUCCEEDED','CHARGE',$4::uuid)`, [key, event, actor, id]);
    const column = version === undefined ? '' : ',financial_policy_version';
    const value = version === undefined ? '' : ',$5';
    const args = version === undefined ? [id,event,actor,key] : [id,event,actor,key,version];
    await client.query(`INSERT INTO transactions(id,event_id,type,amount,actor_account_id,idempotency_id,origin_kind,origin_id,occurred_at${column})
      VALUES ($1,$2,'CHARGE',100,$3,$4,'CHARGE',$1,now()${value})`, args);
    const wallet = await client.query('UPDATE wallets SET available_amount=available_amount+100 WHERE event_id=$1 AND account_id=$2 RETURNING id', [event, actor]);
    await client.query(`INSERT INTO ledger_entries(id,event_id,transaction_id,account_code,wallet_id,amount) VALUES
      (gen_random_uuid(),$1,$2,'WALLET_AVAILABLE',$3,100),(gen_random_uuid(),$1,$2,'EVENT_CASH',NULL,-100)`, [event, id, wallet.rows[0].id]);
    await client.query('COMMIT');
    return id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

test('0010 preserves legacy charges and binds subsequent ledger postings to immutable financial policies', async () => {
  const db = await startDatabase();
  const owner = new Pool({ connectionString: db.adminUrl });
  const app = new Pool({ connectionString: db.appUrl });
  try {
    await installPriorSchema(owner);
    const actor = randomUUID();
    await owner.query('INSERT INTO accounts(id) VALUES ($1)', [actor]);
    const original = financialSettings({ starts_at: '2027-05-01T10:00:00Z', ends_at: '2027-05-01T18:00:00.1234567Z' });
    const event = await seedEvent(owner, actor, {
      ...original, unrelated: 'omit', cash_refund_contact: { ...original.cash_refund_contact, extra: 'omit' },
    });
    const partial = await seedEvent(owner, actor, { charge_window: original.charge_window });
    const legacy = await postCharge(owner, event, actor);
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);

    const baseline = await app.query('SELECT conditions, recorded_by FROM event_financial_policy_versions WHERE event_id=$1', [event]);
    assert.deepEqual(baseline.rows, [{ conditions: original, recorded_by: null }]);
    assert.deepEqual((await app.query('SELECT financial_policy_version::text AS version FROM event_settings WHERE event_id=$1', [event])).rows, [{ version: '1' }]);
    assert.deepEqual((await app.query('SELECT financial_policy_version AS version,settings FROM event_settings WHERE event_id=$1', [partial])).rows,
      [{ version: null, settings: { charge_window: original.charge_window } }]);

    const before = await postCharge(app, event, actor, 1);
    const extended = { ...original, cash_refund_window: { ...original.cash_refund_window, ends_at: '2027-05-01T20:00:00Z' } };
    await insertFinancialPolicy(app, event, actor, 2, extended);
    await assert.rejects(app.query('UPDATE event_settings SET settings=$2 WHERE event_id=$1', [event, extended]), { code: '23514' });
    await app.query('UPDATE event_settings SET settings=$2,financial_policy_version=2 WHERE event_id=$1', [event, extended]);
    const after = await postCharge(app, event, actor, 2);
    const history = await app.query(`SELECT t.id,t.financial_policy_version::text AS version,p.conditions #>> '{cash_refund_window,ends_at}' AS deadline
      FROM ledger_entries l JOIN transactions t ON (t.event_id,t.id)=(l.event_id,l.transaction_id)
      LEFT JOIN event_financial_policy_versions p ON (p.event_id,p.version)=(t.event_id,t.financial_policy_version)
      WHERE l.event_id=$1 AND l.account_code='WALLET_AVAILABLE' ORDER BY t.financial_policy_version NULLS FIRST`, [event]);
    assert.deepEqual(history.rows, [
      { id: legacy, version: null, deadline: null },
      { id: before, version: '1', deadline: original.cash_refund_window.ends_at },
      { id: after, version: '2', deadline: extended.cash_refund_window.ends_at },
    ]);

    await assert.rejects(postCharge(app, event, actor), { code: '23514' });
    await assert.rejects(postCharge(app, event, actor, 3), { code: '23503' });
    await assert.rejects(postCharge(app, partial, actor, 2), { code: '23503' });
    await assert.rejects(app.query('UPDATE event_settings SET settings=$2,financial_policy_version=2 WHERE event_id=$1', [partial, extended]), { code: '23503' });
    await assert.rejects(app.query('UPDATE event_settings SET financial_policy_version=NULL WHERE event_id=$1', [event]), { code: '23514' });
    await insertFinancialPolicy(app, partial, actor, 1, original);
    await app.query('UPDATE event_settings SET settings=$2,financial_policy_version=1 WHERE event_id=$1', [partial, original]);
    await assert.rejects(app.query("UPDATE event_financial_policy_versions SET reason='別の理由' WHERE event_id=$1", [event]), { code: '23514' });
    await assert.rejects(app.query('DELETE FROM event_financial_policy_versions WHERE event_id=$1', [event]), { code: '23514' });
    await assert.rejects(app.query(`INSERT INTO event_financial_policy_versions(event_id,version,conditions,reason)
      VALUES ($1,3,$2,'記録者なし')`, [event, original]), { code: '23514' });
    await assert.rejects(insertFinancialPolicy(app, event, actor, 3, { expiration_at: null }), { code: '23502' });
    await assert.rejects(app.query(`INSERT INTO event_financial_policy_versions(event_id,version,conditions,reason,recorded_by)
      VALUES ($1,3,$2,'余分な項目',$3)`, [event, { ...original, unrelated: 'omit' }, actor]), { code: '23514' });
    assert.equal((await app.query('SELECT count(*)::int AS n FROM transactions WHERE event_id=$1', [event])).rows[0].n, 3);
  } finally {
    await Promise.all([app.end(), owner.end()]);
    await db.stop();
  }
});
