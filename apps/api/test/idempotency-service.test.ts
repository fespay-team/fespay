import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool, type PoolClient } from 'pg';
import {
  claim,
  markRejected,
  markSucceeded,
  type ClaimInput,
} from '../src/idempotency-service.js';
import { ApiError } from '../src/http-input.js';
import { applyDevelopmentMigrations } from '../src/migrations.js';
import { startDatabase } from './database.js';

function makeInput(overrides: Partial<ClaimInput> = {}): ClaimInput {
  return {
    scope: 'EVENT',
    eventId: randomUUID(),
    actorAccountId: randomUUID(),
    operation: 'testOperation',
    key: randomUUID(),
    requestHash: Buffer.alloc(32, 1),
    ...overrides,
  };
}

async function claimAndCommit(pool: Pool, input: ClaimInput) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const record = await claim(client, input);
    await client.query('COMMIT');
    return record;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function applyStateChange(pool: Pool, action: (client: PoolClient) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await action(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

test('idempotency service validates and persists scoped claims and state changes', { timeout: 120000 }, async (t) => {
  const db = await startDatabase();
  const owner = new Pool({ connectionString: db.adminUrl });
  const pool = new Pool({ connectionString: db.appUrl });
  const actorAccountId = randomUUID();
  const eventId = randomUUID();
  const otherEventId = randomUUID();

  try {
    await applyDevelopmentMigrations(db.adminUrl, db.appPassword, true);
    await owner.query('INSERT INTO public.accounts(id) VALUES($1)', [actorAccountId]);
    await owner.query(
      `INSERT INTO public.events(id,owner_account_id,name,starts_at,ends_at)
       VALUES($1,$2,'Idempotency test',$3,$4),($5,$2,'Idempotency test other event',$3,$4)`,
      [eventId, actorAccountId, new Date('2030-01-01T00:00:00Z'), new Date('2030-01-02T00:00:00Z'), otherEventId],
    );

    await t.test('invalid inputs return VALIDATION_ERROR before querying the database', async () => {
      let queryCount = 0;
      const client = {
        query: async () => {
          queryCount++;
          return { rows: [] };
        },
      } as unknown as PoolClient;
      const cases = [
        makeInput({ scope: 'EVENT', eventId: null }),
        makeInput({ scope: 'GLOBAL', eventId: randomUUID() }),
        makeInput({ requestHash: Buffer.alloc(31) }),
      ];

      for (const input of cases) {
        await assert.rejects(claim(client, input), (error: unknown) =>
          error instanceof ApiError && error.code === 'VALIDATION_ERROR' && error.status === 422,
        );
      }
      assert.equal(queryCount, 0);
    });

    await t.test('EVENT claim creates a PENDING row and same-hash replay returns saved state', async () => {
      const input = makeInput({ actorAccountId, eventId });
      const first = await claimAndCommit(pool, input);
      const stored = (await owner.query(
        `SELECT id,request_hash,status,result_kind,result_resource_id,rejection_code
         FROM public.idempotency_keys WHERE id=$1`,
        [first.id],
      )).rows[0];

      assert.equal(first.status, 'PENDING');
      assert.equal(stored.id, first.id);
      assert.deepEqual(stored.request_hash, input.requestHash);
      assert.equal(stored.status, 'PENDING');
      assert.equal(stored.result_kind, null);
      assert.equal(stored.result_resource_id, null);
      assert.equal(stored.rejection_code, null);

      await owner.query(
        `UPDATE public.idempotency_keys
         SET status='SUCCEEDED',result_kind='CHARGE',result_resource_id=$2
         WHERE id=$1`,
        [first.id, randomUUID()],
      );
      const replay = await claimAndCommit(pool, input);
      assert.equal(replay.id, first.id);
      assert.equal(replay.status, 'SUCCEEDED');
      assert.equal(replay.resultKind, 'CHARGE');
      assert.ok(replay.resultResourceId);
      assert.equal(replay.rejectionCode, null);

      await assert.rejects(
        claimAndCommit(pool, { ...input, requestHash: Buffer.alloc(32, 2) }),
        (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_CONFLICT' && error.status === 409,
      );
    });

    await t.test('EVENT scope permits the same actor, operation, and key in a different event', async () => {
      const shared = makeInput({ actorAccountId, eventId, key: randomUUID() });
      const first = await claimAndCommit(pool, shared);
      const second = await claimAndCommit(pool, { ...shared, eventId: otherEventId });

      assert.notEqual(first.id, second.id);
      assert.equal(Number((await owner.query(
        `SELECT count(*) FROM public.idempotency_keys
         WHERE scope='EVENT' AND actor_account_id=$1 AND operation=$2 AND key=$3`,
        [shared.actorAccountId, shared.operation, shared.key],
      )).rows[0].count), 2);
    });

    await t.test('GLOBAL claim has a null event and enforces same-key hash conflicts', async () => {
      const input = makeInput({ scope: 'GLOBAL', eventId: null, actorAccountId });
      const first = await claimAndCommit(pool, input);
      const stored = (await owner.query(
        'SELECT event_id,status FROM public.idempotency_keys WHERE id=$1',
        [first.id],
      )).rows[0];
      assert.equal(first.status, 'PENDING');
      assert.equal(stored.event_id, null);
      assert.equal(stored.status, 'PENDING');

      const replay = await claimAndCommit(pool, input);
      assert.equal(replay.id, first.id);
      await assert.rejects(
        claimAndCommit(pool, { ...input, requestHash: Buffer.alloc(32, 3) }),
        (error: unknown) => error instanceof ApiError && error.code === 'IDEMPOTENCY_CONFLICT' && error.status === 409,
      );
    });

    await t.test('EVENT and GLOBAL partial unique indexes are independent', async () => {
      const key = randomUUID();
      const eventInput = makeInput({ actorAccountId, eventId, key });
      const globalInput = makeInput({ scope: 'GLOBAL', eventId: null, actorAccountId, key, operation: eventInput.operation });

      const eventRecord = await claimAndCommit(pool, eventInput);
      const globalRecord = await claimAndCommit(pool, globalInput);
      assert.notEqual(eventRecord.id, globalRecord.id);
    });

    await t.test('markSucceeded stores its result and timestamp', async () => {
      const pending = await claimAndCommit(pool, makeInput({ actorAccountId, eventId }));
      const updatedAt = new Date('2031-02-03T04:05:06.789Z');
      const resultResourceId = randomUUID();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await markSucceeded(client, {
          id: pending.id,
          resultKind: 'CHARGE',
          resultResourceId,
          updatedAt,
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      await applyStateChange(pool, (client) => markSucceeded(client, {
        id: pending.id,
        resultKind: 'CHARGE',
        resultResourceId,
        updatedAt,
      }));
      const stored = (await owner.query(
        'SELECT status,result_kind,result_resource_id,updated_at FROM public.idempotency_keys WHERE id=$1',
        [pending.id],
      )).rows[0];
      assert.equal(stored.status, 'SUCCEEDED');
      assert.equal(stored.result_kind, 'CHARGE');
      assert.equal(stored.result_resource_id, resultResourceId);
      assert.equal(stored.updated_at.getTime(), updatedAt.getTime());
    });

    await t.test('markRejected stores its rejection code and timestamp', async () => {
      const pending = await claimAndCommit(pool, makeInput({ actorAccountId, eventId }));
      const updatedAt = new Date('2031-03-04T05:06:07.890Z');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await markRejected(client, {
          id: pending.id,
          rejectionCode: 'TOKEN_EXPIRED',
          updatedAt,
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      await applyStateChange(pool, (client) => markRejected(client, {
        id: pending.id,
        rejectionCode: 'TOKEN_EXPIRED',
        updatedAt,
      }));
      const stored = (await owner.query(
        'SELECT status,rejection_code,updated_at FROM public.idempotency_keys WHERE id=$1',
        [pending.id],
      )).rows[0];
      assert.equal(stored.status, 'REJECTED');
      assert.equal(stored.rejection_code, 'TOKEN_EXPIRED');
      assert.equal(stored.updated_at.getTime(), updatedAt.getTime());
    });

    await t.test('markSucceeded does not overwrite a different succeeded result', async () => {
      const pending = await claimAndCommit(pool, makeInput({ actorAccountId, eventId }));
      const originalResourceId = randomUUID();
      await applyStateChange(pool, (client) => markSucceeded(client, {
        id: pending.id,
        resultKind: 'CHARGE',
        resultResourceId: originalResourceId,
        updatedAt: new Date('2031-04-05T06:07:08.000Z'),
      }));
      await assert.rejects(applyStateChange(pool, (client) => markSucceeded(client, {
        id: pending.id,
        resultKind: 'TRANSFER',
        resultResourceId: randomUUID(),
        updatedAt: new Date('2031-04-06T06:07:08.000Z'),
      })), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_STATE' && error.status === 409);

      const stored = (await owner.query(
        'SELECT status,result_kind,result_resource_id FROM public.idempotency_keys WHERE id=$1',
        [pending.id],
      )).rows[0];
      assert.equal(stored.status, 'SUCCEEDED');
      assert.equal(stored.result_kind, 'CHARGE');
      assert.equal(stored.result_resource_id, originalResourceId);
    });

    await t.test('markRejected does not overwrite a succeeded result', async () => {
      const pending = await claimAndCommit(pool, makeInput({ actorAccountId, eventId }));
      const resultResourceId = randomUUID();
      await applyStateChange(pool, (client) => markSucceeded(client, {
        id: pending.id,
        resultKind: 'CHARGE',
        resultResourceId,
        updatedAt: new Date('2031-04-07T06:07:08.000Z'),
      }));
      await assert.rejects(applyStateChange(pool, (client) => markRejected(client, {
        id: pending.id,
        rejectionCode: 'TOKEN_EXPIRED',
        updatedAt: new Date('2031-04-08T06:07:08.000Z'),
      })), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_STATE' && error.status === 409);

      const stored = (await owner.query(
        'SELECT status,result_kind,result_resource_id,rejection_code FROM public.idempotency_keys WHERE id=$1',
        [pending.id],
      )).rows[0];
      assert.equal(stored.status, 'SUCCEEDED');
      assert.equal(stored.result_kind, 'CHARGE');
      assert.equal(stored.result_resource_id, resultResourceId);
      assert.equal(stored.rejection_code, null);
    });

    await t.test('markSucceeded does not overwrite a rejected record', async () => {
      const pending = await claimAndCommit(pool, makeInput({ actorAccountId, eventId }));
      await applyStateChange(pool, (client) => markRejected(client, {
        id: pending.id,
        rejectionCode: 'TOKEN_EXPIRED',
        updatedAt: new Date('2031-04-09T06:07:08.000Z'),
      }));
      await assert.rejects(applyStateChange(pool, (client) => markSucceeded(client, {
        id: pending.id,
        resultKind: 'CHARGE',
        resultResourceId: randomUUID(),
        updatedAt: new Date('2031-04-10T06:07:08.000Z'),
      })), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_STATE' && error.status === 409);

      const stored = (await owner.query(
        'SELECT status,result_kind,result_resource_id,rejection_code FROM public.idempotency_keys WHERE id=$1',
        [pending.id],
      )).rows[0];
      assert.equal(stored.status, 'REJECTED');
      assert.equal(stored.result_kind, null);
      assert.equal(stored.result_resource_id, null);
      assert.equal(stored.rejection_code, 'TOKEN_EXPIRED');
    });

    await t.test('markRejected does not overwrite a different rejection code', async () => {
      const pending = await claimAndCommit(pool, makeInput({ actorAccountId, eventId }));
      await applyStateChange(pool, (client) => markRejected(client, {
        id: pending.id,
        rejectionCode: 'TOKEN_EXPIRED',
        updatedAt: new Date('2031-04-11T06:07:08.000Z'),
      }));
      await assert.rejects(applyStateChange(pool, (client) => markRejected(client, {
        id: pending.id,
        rejectionCode: 'INVALID_STATE',
        updatedAt: new Date('2031-04-12T06:07:08.000Z'),
      })), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_STATE' && error.status === 409);

      const stored = (await owner.query(
        'SELECT status,rejection_code FROM public.idempotency_keys WHERE id=$1',
        [pending.id],
      )).rows[0];
      assert.equal(stored.status, 'REJECTED');
      assert.equal(stored.rejection_code, 'TOKEN_EXPIRED');
    });

    await t.test('zero-row state updates reject missing ids and return an error for mismatched terminal results', async () => {
      const missingClient = {
        query: async () => ({ rows: [], rowCount: 0 }),
      } as unknown as PoolClient;
      await assert.rejects(markSucceeded(missingClient, {
        id: randomUUID(),
        resultKind: 'CHARGE',
        resultResourceId: randomUUID(),
        updatedAt: new Date(),
      }), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_STATE' && error.status === 409);
      await assert.rejects(markRejected(missingClient, {
        id: randomUUID(),
        rejectionCode: 'TOKEN_EXPIRED',
        updatedAt: new Date(),
      }), (error: unknown) => error instanceof ApiError && error.code === 'INVALID_STATE' && error.status === 409);
    });

    await t.test('query rejection propagates and an empty SELECT result maps to DB_UNAVAILABLE', async () => {
      const failure = new Error('query failed');
      const rejectingClient = {
        query: async () => { throw failure; },
      } as unknown as PoolClient;
      await assert.rejects(claim(rejectingClient, makeInput()), (error: unknown) => error === failure);

      let calls = 0;
      const emptyClient = {
        query: async () => {
          calls++;
          return { rows: [] };
        },
      } as unknown as PoolClient;
      await assert.rejects(claim(emptyClient, makeInput()), (error: unknown) =>
        error instanceof ApiError && error.code === 'DB_UNAVAILABLE' && error.status === 503,
      );
      assert.equal(calls, 2);
    });

    await t.test('concurrent same-key claims wait on the unique conflict and return one row', async () => {
      const firstPool = new Pool({ connectionString: db.appUrl, max: 1 });
      const secondPool = new Pool({ connectionString: db.appUrl, max: 1 });
      let firstClient: PoolClient | undefined;
      let secondClient: PoolClient | undefined;
      let secondSettled: Promise<void> | undefined;
      const firstApplication = `idempotency-first-${randomUUID()}`;
      const secondApplication = `idempotency-second-${randomUUID()}`;
      const input = makeInput({ actorAccountId, eventId });

      try {
        firstClient = await firstPool.connect();
        secondClient = await secondPool.connect();
        await firstClient.query('SELECT set_config($1, $2, false)', ['application_name', firstApplication]);
        await secondClient.query('SELECT set_config($1, $2, false)', ['application_name', secondApplication]);
        await firstClient.query('BEGIN');
        await secondClient.query('BEGIN');

        const first = await claim(firstClient, input);
        const pendingSecond = claim(secondClient, input);
        secondSettled = pendingSecond.then(() => undefined, () => undefined);
        const deadline = Date.now() + 10000;
        let waiting = false;
        while (Date.now() < deadline) {
          const activity = await owner.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE application_name=$1 AND wait_event_type='Lock'
               AND query ILIKE '%INSERT INTO public.idempotency_keys%'`,
            [secondApplication],
          );
          if (activity.rowCount) {
            waiting = true;
            break;
          }
          await delay(25);
        }
        assert.equal(waiting, true, 'second claim should be waiting on the unique-key conflict');

        await firstClient.query('COMMIT');
        const second = await pendingSecond;
        await secondClient.query('COMMIT');
        assert.equal(second.id, first.id);
        assert.equal(second.status, 'PENDING');
        assert.equal(Number((await owner.query(
          `SELECT count(*) FROM public.idempotency_keys
           WHERE scope='EVENT' AND event_id=$1 AND actor_account_id=$2 AND operation=$3 AND key=$4`,
          [input.eventId, input.actorAccountId, input.operation, input.key],
        )).rows[0].count), 1);
      } finally {
        try {
          await firstClient?.query('ROLLBACK').catch(() => {});
        } finally {
          try {
            await secondSettled;
          } finally {
            try {
              await secondClient?.query('ROLLBACK').catch(() => {});
            } finally {
              try {
                firstClient?.release();
              } finally {
                try {
                  secondClient?.release();
                } finally {
                  await Promise.allSettled([firstPool.end(), secondPool.end()]);
                }
              }
            }
          }
        }
      }
    });
  } finally {
    try {
      await pool.end();
    } finally {
      try {
        await owner.end();
      } finally {
        await db.stop();
      }
    }
  }
});
