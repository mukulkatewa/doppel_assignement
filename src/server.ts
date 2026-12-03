import { buildApp } from './app.js';
import { createPool } from './db.js';

const pool = createPool();
const app = buildApp(pool, { logger: true });
const port = Number(process.env.PORT ?? 3000);

await app.listen({ port, host: '0.0.0.0' });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await app.close(); // stop taking new requests, finish in-flight ones
    await pool.end();
    process.exit(0);
  });
}
