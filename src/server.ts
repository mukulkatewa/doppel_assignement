import { readFileSync } from 'node:fs';
import { buildApp } from './app.js';
import { createPool } from './db.js';

// Local dev entry. On Vercel, ../server.ts is used and public/ is served by the CDN.
const pool = createPool();
const app = buildApp(pool, { logger: true, demo: process.env.DEMO_MODE !== '0' });
const indexHtml = () => readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
app.get('/', (_req, reply) => reply.type('text/html').send(indexHtml()));

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: '0.0.0.0' });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await app.close(); // stop taking new requests, finish in-flight ones
    await pool.end();
    process.exit(0);
  });
}
