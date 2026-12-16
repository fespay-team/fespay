import { createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { ApiError } from './http-input.js';

export async function inTransaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect().catch(() => { throw new ApiError('DB_UNAVAILABLE', 503, true); });
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    if (error instanceof ApiError) throw error;
    throw new ApiError('DB_UNAVAILABLE', 503, true);
  } finally { db.release(); }
}

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError('VALIDATION_ERROR', 422);
  return parsed.data;
}

export const keyed = (secret: string, ...parts: string[]) =>
  createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url');

export class RateLimit extends ApiError {
  constructor(readonly seconds: number) { super('RATE_LIMITED', 429, true); }
}

// Call inside the operation's transaction. Return the error so failed proofs can commit their counter.
export async function attempt(db: PoolClient, key: string, max: number, window: number, pause: number, spacing = 0) {
  // A concurrent login can delete the counter while we wait. Lock or recreate it in one statement.
  const { rows: [row] } = await db.query(
    `INSERT INTO auth.attempt_limits(key) VALUES ($1)
     ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key
     RETURNING attempts, expires_at, clock_timestamp() AS now`,
    [key],
  );
  const now: number = row.now.getTime();
  const previous: Date[] = row.attempts;
  if (previous.length >= max && row.expires_at.getTime() > now)
    return new RateLimit(Math.ceil((row.expires_at.getTime() - now) / 1000));
  const times = previous.filter(t => t.getTime() > now - window);
  const earliest = (times.at(-1)?.getTime() ?? 0) + spacing;
  if (earliest > now) return new RateLimit(Math.ceil((earliest - now) / 1000));
  times.push(new Date(now));
  const expires = times.length >= max ? (pause ? now + pause : times[0].getTime() + window) : now + window;
  await db.query('UPDATE auth.attempt_limits SET attempts=$2,expires_at=$3 WHERE key=$1', [key, times, new Date(expires)]);
  return null;
}
