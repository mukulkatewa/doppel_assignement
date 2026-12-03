// Vercel entrypoint. Vercel detects Fastify from this import and wraps app.listen().
// Local dev uses src/server.ts; both build the same app via buildApp().
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { buildApp } from './src/app.js';
import { createPool } from './src/db.js';

void Fastify; // framework import is how Vercel detects the entrypoint
const pool = createPool();
const app = buildApp(pool, { demo: process.env.DEMO_MODE !== '0' });

// Apply the (idempotent) schema once per cold start, under an advisory lock so concurrent
// cold starts don't race. If it fails (e.g. DB down) we retry on the next request.
let schemaReady: Promise<void> | null = null;
function ensureSchema(): Promise<void> {
  schemaReady ??= (async () => {
    const sql = readFileSync(new URL('./src/schema.sql', import.meta.url), 'utf8');
    const c = await pool.connect();
    try {
      await c.query('SELECT pg_advisory_lock(424242)');
      await c.query(sql);
    } finally {
      await c.query('SELECT pg_advisory_unlock(424242)').catch(() => {});
      c.release();
    }
  })().catch((err) => { schemaReady = null; throw err; });
  return schemaReady;
}
app.addHook('onRequest', async (req) => {
  if (req.url.startsWith('/v1') || req.url.startsWith('/health')) await ensureSchema();
});

let indexHtml: string | undefined;
app.get('/', (_req, reply) => {
  indexHtml ??= readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
  return reply.type('text/html; charset=utf-8').header('cache-control', 'public, max-age=60').send(indexHtml);
});

// Not awaited on purpose: Vercel's Fastify shim intercepts listen(); awaiting it at module
// top level deadlocks module initialisation (requests hang with no response).
void app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });
