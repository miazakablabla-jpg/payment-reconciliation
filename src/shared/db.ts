import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { describeError } from './errors.ts';

pg.types.setTypeParser(pg.types.builtins.INT8, (value) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Unsafe integer from database: ${value}`);
  return parsed;
});

export type Pool = pg.Pool;
export type Client = pg.PoolClient;
export type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

export function createPool(databaseUrl: string, schema: string, max: number): Pool {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max,
    connectionTimeoutMillis: 5_000,
    options: `-c search_path=${schema} -c lock_timeout=10000 -c statement_timeout=30000`,
  });
  pool.on('error', (error) => console.error('Idle database connection failed:', describeError(error)));
  return pool;
}

export async function transaction<T>(
  pool: Pool,
  work: (client: Client) => Promise<T>,
  mode: 'READ WRITE' | 'ISOLATION LEVEL REPEATABLE READ READ ONLY' = 'READ WRITE',
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query(`BEGIN ${mode}`);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: Error) => {
      broken = rollbackError;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

export function snapshot<T>(pool: Pool, work: (client: Client) => Promise<T>): Promise<T> {
  return transaction(pool, work, 'ISOLATION LEVEL REPEATABLE READ READ ONLY');
}

export async function migrate(pool: Pool, schema: string, file: URL): Promise<void> {
  const sql = await readFile(file, 'utf8');
  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`migrate:${schema}`]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await client.query(sql);
  });
}
