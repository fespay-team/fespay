import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Pool } from 'pg';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { startDatabase } from './database.js';
import { financialSettings, insertFinancialPolicy } from './financial-policy-fixture.js';

const root = new URL('../../../', import.meta.url);

async function installPriorSchema(owner: Pool) {
  const manifest: { id: string; file: string; sha256: string }[] =
    JSON.parse(await readFile(new URL('database/migrations/manifest.json', root), 'utf8'));
  const end = manifest.findIndex(migration => migration.id === '0012-membership-participation-state');
  assert.ok(end > 0);
  assert.equal(manifest[end - 1]?.id, '0011-product-catalog-indexes');
  await owner.query(`CREATE SCHEMA fespay_meta;
    CREATE TABLE fespay_meta.migrations (id text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const migration of manifest.slice(0, end)) {
    await owner.query(await readFile(new URL(migration.file, root), 'utf8'));
    await owner.query('INSERT INTO fespay_meta.migrations(id,sha256) VALUES ($1,$2)', [migration.id, migration.sha256]);
  }
}

async function seedBase(owner: Pool) {
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const eventId = randomUUID();
  await owner.query('INSERT INTO accounts(id) VALUES ($1),($2)', [ownerId, memberId]);
  await owner.query(
    `INSERT INTO events(id,owner_account_id,name,starts_at,ends_at)
     VALUES($1,$2,'migration test',clock_timestamp(),clock_timestamp()+interval '1 day')`,
    [eventId, ownerId],
  );
  await owner.query(
    `INSERT INTO event_policies(id,event_id,policy_version,terms,effective_at,created_by)
     VALUES(gen_random_uuid(),$1,1,'{}',clock_timestamp(),$2)`, [eventId, ownerId],
  );
  const window = {
    starts_at: new Date(Date.now() - 3600000).toISOString(),
    ends_at: new Date(Date.now() + 86400000).toISOString(),
  };
  const conditions = financialSettings(window);
  await insertFinancialPolicy(owner, eventId, ownerId, 1, conditions);
  await owner.query(
    `INSERT INTO event_settings(id,event_id,policy_version,settings,financial_policy_version)
     VALUES(gen_random_uuid(),$1,1,$2,1)`, [eventId, conditions],
  );
  const joinedAt = new Date('2026-11-20T03:04:05.123Z');
  const membershipId = randomUUID();
  await owner.query(
    `INSERT INTO memberships(id,event_id,account_id,accepted_policy_version,joined_at)
     VALUES($1,$2,$3,1,$4)`, [membershipId, eventId, memberId, joinedAt],
  );
  return { ownerId, memberId, eventId, membershipId, joinedAt };
}

async function seedCharge(owner: Pool, eventId: string, actorId: string, accountId: string) {
  const transactionId = randomUUID();
  const idempotencyId = randomUUID();
  await owner.query('BEGIN');
  try {
    await owner.query(
      `INSERT INTO idempotency_keys(id,scope,event_id,actor_account_id,operation,key,request_hash,status,result_kind,result_resource_id)
       VALUES($1,'EVENT',$2,$3,'completeCharge',$4,decode(repeat('01',32),'hex'),'SUCCEEDED','CHARGE',$5)`,
      [idempotencyId, eventId, actorId, randomUUID(), transactionId],
    );
    await owner.query(
      `INSERT INTO transactions(id,event_id,type,amount,actor_account_id,idempotency_id,origin_kind,origin_id,occurred_at,financial_policy_version)
       VALUES($1,$2,'CHARGE',250,$3,$4,'CHARGE',$1,clock_timestamp(),1)`,
      [transactionId, eventId, actorId, idempotencyId],
    );
    const wallet = await owner.query('SELECT id FROM wallets WHERE event_id=$1 AND account_id=$2', [eventId, accountId]);
    assert.equal(wallet.rowCount, 1);
    await owner.query(
      `INSERT INTO ledger_entries(id,event_id,transaction_id,account_code,wallet_id,amount)
       VALUES(gen_random_uuid(),$1,$2,'WALLET_AVAILABLE',$3,250),
             (gen_random_uuid(),$1,$2,'EVENT_CASH',NULL,-250)`,
      [eventId, transactionId, wallet.rows[0].id],
    );
    await owner.query('UPDATE wallets SET available_amount=250 WHERE event_id=$1 AND account_id=$2', [eventId, accountId]);
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
  return transactionId;
}

test('0012 backfills only unambiguous participants and preserves existing wallet/grant/audit state', { timeout: 180000 }, async () => {
  const database = await startDatabase();
  const owner = new Pool({ connectionString: database.adminUrl });
  try {
    await installPriorSchema(owner);
    const state = await seedBase(owner);
    const walletId = randomUUID();
    await owner.query(
      'INSERT INTO wallets(id,event_id,account_id) VALUES($1,$2,$3)', [walletId, state.eventId, state.memberId],
    );
    const transactionId = await seedCharge(owner, state.eventId, state.ownerId, state.memberId);
    await owner.query(
      `INSERT INTO grants(id,event_id,account_id,role,granted_by)
       VALUES(gen_random_uuid(),$1,$2,'EVENT_OPERATOR',$3)`, [state.eventId, state.memberId, state.ownerId],
    );
    const requestId = randomUUID();
    await owner.query(
      `INSERT INTO audit(id,event_id,actor_account_id,action,target_type,target_id,request_id)
       VALUES(gen_random_uuid(),$1,$2,'migrationFixture','MEMBERSHIP',$3,$4)`,
      [state.eventId, state.ownerId, state.membershipId, requestId],
    );

    await applyDevelopmentMigrations(database.adminUrl, database.appPassword, true);
    await applyDevelopmentMigrations(database.adminUrl, database.appPassword, true);

    const migrated = await owner.query(
      `SELECT participant_joined_at,joined_at FROM memberships WHERE id=$1`, [state.membershipId],
    );
    assert.equal(migrated.rows[0].participant_joined_at.getTime(), state.joinedAt.getTime());
    assert.equal(migrated.rows[0].joined_at.getTime(), state.joinedAt.getTime());
    assert.deepEqual((await owner.query(
      `SELECT data_type,is_nullable,column_default FROM information_schema.columns
       WHERE table_schema='public' AND table_name='memberships' AND column_name='participant_joined_at'`,
    )).rows, [{ data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null }]);
    assert.deepEqual((await owner.query(
      'SELECT id,available_amount::text,held_amount::text,refund_only_amount::text FROM wallets WHERE id=$1', [walletId],
    )).rows, [{ id: walletId, available_amount: '250', held_amount: '0', refund_only_amount: '0' }]);
    assert.deepEqual((await owner.query(
      'SELECT role,active FROM grants WHERE event_id=$1 AND account_id=$2', [state.eventId, state.memberId],
    )).rows, [{ role: 'EVENT_OPERATOR', active: true }]);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM audit WHERE request_id=$1', [requestId])).rows[0].count, 1);
    assert.deepEqual((await owner.query(
      'SELECT id,amount::text,type FROM transactions WHERE event_id=$1', [state.eventId],
    )).rows, [{ id: transactionId, amount: '250', type: 'CHARGE' }]);
    assert.equal((await owner.query(
      'SELECT count(*)::int AS count FROM ledger_entries WHERE event_id=$1 AND transaction_id=$2', [state.eventId, transactionId],
    )).rows[0].count, 2);
    assert.equal((await owner.query(
      `SELECT count(*)::int AS count FROM fespay_meta.migrations WHERE id='0012-membership-participation-state'`,
    )).rows[0].count, 1);
  } finally {
    await owner.end();
    await database.stop();
  }
});

test('0012 refuses ambiguous walletless legacy memberships atomically', { timeout: 180000 }, async () => {
  const database = await startDatabase();
  const owner = new Pool({ connectionString: database.adminUrl });
  try {
    await installPriorSchema(owner);
    const state = await seedBase(owner);
    await assert.rejects(
      applyDevelopmentMigrations(database.adminUrl, database.appPassword, true),
      /migration failed|23514|Cannot infer general participation/i,
    );
    const column = await owner.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema='public' AND table_name='memberships' AND column_name='participant_joined_at'`,
    );
    assert.equal(column.rowCount, 0);
    assert.deepEqual((await owner.query(
      'SELECT id,accepted_policy_version::text,joined_at FROM memberships WHERE id=$1', [state.membershipId],
    )).rows, [{ id: state.membershipId, accepted_policy_version: '1', joined_at: state.joinedAt }]);
    assert.equal((await owner.query(
      `SELECT count(*)::int AS count FROM fespay_meta.migrations WHERE id='0012-membership-participation-state'`,
    )).rows[0].count, 0);
  } finally {
    await owner.end();
    await database.stop();
  }
});
