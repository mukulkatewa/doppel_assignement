// Vercel entrypoint. Vercel detects Fastify from this import and serves the default export.
// Local dev uses src/server.ts (which calls listen); both build the same app.
import 'fastify';
import { buildApp } from './src/app.js';
import { createPool } from './src/db.js';

const app = buildApp(createPool(), { demo: process.env.DEMO_MODE !== '0' });
await app.ready();

export default app;
