import type { PoolClient } from 'pg';

export type DatabaseInstant = Readonly<{
  now: Date;
  instant: string;
}>;

// Read after acquiring the required locks, on every attempt. Only instant retains microseconds.
export async function readDatabaseInstant(client: PoolClient): Promise<DatabaseInstant> {
  const { rows } = await client.query<DatabaseInstant>(
    `SELECT now, to_char(now AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS instant
       FROM clock_timestamp() AS now`,
  );
  return rows[0];
}
