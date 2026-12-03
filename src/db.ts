import pg from 'pg';

// bigint (int8) comes back as string by default; our amounts fit safely in a JS number.
pg.types.setTypeParser(20, (v) => Number(v));

export type Pool = pg.Pool;
export type Client = pg.PoolClient;

const LOCAL_URL = 'postgres://doppel:doppel@localhost:5544/doppel';

export function createPool(): pg.Pool {
  const url = process.env.DATABASE_URL ?? process.env.POSTGRES_URL;
  if (!url && process.env.VERCEL) {
    // Fail loudly instead of hanging on a localhost connection that will never succeed in the cloud.
    console.error('DATABASE_URL is not set: every DB call will fail with 503 until a database is connected');
  }
  return new pg.Pool({
    connectionString: url ?? (process.env.VERCEL ? 'postgres://unset@127.0.0.1:1/unset' : LOCAL_URL),
    max: Number(process.env.DB_POOL_SIZE ?? (process.env.VERCEL ? 5 : 10)),
    // Never let a request hang on the database: fail fast, return 503, let the client retry.
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    idleTimeoutMillis: 10_000,
  });
}

export async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
