// Private function, invoked only by Vercel Schedules (no public URL, no secret to manage).
// Runs one scheduler pass + drains the worker queue. Both are idempotent, so overlapping or
// duplicate runs are safe (SKIP LOCKED + unique idempotency key + leases).
import { handleSchedule } from '@vercel/schedules';
import { createPool } from '../src/db.js';
import { runSchedulerTick, runWorkerTick } from '../src/jobs.js';
import { ConsoleProvider } from '../src/provider.js';

const pool = createPool();
const provider = new ConsoleProvider(0);

export const POST = handleSchedule(async (meta) => {
  const started = Date.now();
  const scheduler = await runSchedulerTick(pool);
  const worker = { sent: 0, retried: 0, failed: 0, cancelled: 0 };
  // Drain until empty or we near the time budget.
  while (Date.now() - started < 240_000) {
    const r = await runWorkerTick(pool, provider);
    worker.sent += r.sent; worker.retried += r.retried; worker.failed += r.failed; worker.cancelled += r.cancelled;
    if (r.sent + r.retried + r.failed + r.cancelled === 0) break;
  }
  console.log(JSON.stringify({ msg: 'tick', executionId: meta.executionId, scheduler, worker, ms: Date.now() - started }));
});
