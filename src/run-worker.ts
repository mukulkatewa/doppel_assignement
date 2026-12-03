import { createPool } from './db.js';
import { runWorkerTick } from './jobs.js';
import { ConsoleProvider } from './provider.js';

const pool = createPool();
const provider = new ConsoleProvider();
const intervalMs = Number(process.env.WORKER_INTERVAL_MS ?? 2_000);
let stopping = false;

process.on('SIGTERM', () => (stopping = true));
process.on('SIGINT', () => (stopping = true));

while (!stopping) {
  try {
    const r = await runWorkerTick(pool, provider);
    if (r.sent + r.retried + r.failed + r.cancelled) console.log('worker tick', r);
  } catch (err) {
    console.error('worker tick failed; leases will expire and be retried', err);
  }
  await new Promise((res) => setTimeout(res, intervalMs));
}
await pool.end();
