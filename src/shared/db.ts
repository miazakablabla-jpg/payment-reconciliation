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
    query_timeout: 12_000,
    keepAlive: true,
    options: `-c search_path=${schema} -c lock_timeout=5000 -c statement_timeout=10000`,
  });
  pool.on('connect', (client) => client.on('error', () => {}));
  pool.on('error', (error) => console.error('Idle database connection failed:', describeError(error)));
  return pool;
}

export function isConnectionFatal(error: unknown): boolean {
  const severity = (error as { severity?: string } | null)?.severity;
  return severity === 'FATAL' || severity === 'PANIC';
}

export async function transaction<T>(
  pool: Pool,
  work: (client: Client) => Promise<T>,
  mode: 'READ WRITE' | 'ISOLATION LEVEL REPEATABLE READ READ ONLY' = 'READ WRITE',
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  let reportLoss = (_error: Error) => {};
  const connectionLost = new Promise<never>((_, reject) => {
    reportLoss = reject;
  });
  connectionLost.catch(() => {});
  const onLost = (error?: Error) => {
    broken ??= error ?? new Error('Database connection was closed');
    reportLoss(broken);
  };
  client.on('error', onLost);
  client.on('end', onLost);

  const execute = async () => {
    await client.query(`BEGIN ${mode}`);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  };
  try {
    return await Promise.race([execute(), connectionLost]);
  } catch (error) {
    if (isConnectionFatal(error)) onLost(error as Error);
    if (!broken) await Promise.race([client.query('ROLLBACK'), connectionLost]).catch(onLost);
    throw error;
  } finally {
    client.off('error', onLost);
    client.off('end', onLost);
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
