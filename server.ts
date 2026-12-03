// Vercel entrypoint. Vercel detects Fastify from this import and wraps app.listen().
// Local dev uses src/server.ts; both build the same app via buildApp().
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { buildApp } from './src/app.js';
import { createPool } from './src/db.js';

void Fastify; // framework import is how Vercel detects the entrypoint
const app = buildApp(createPool(), { demo: process.env.DEMO_MODE !== '0' });

let indexHtml: string | undefined;
app.get('/', (_req, reply) => {
  indexHtml ??= readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
  return reply.type('text/html; charset=utf-8').header('cache-control', 'public, max-age=60').send(indexHtml);
});

// Not awaited on purpose: Vercel's Fastify shim intercepts listen(); awaiting it at module
// top level deadlocks module initialisation (requests hang with no response).
void app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' });
