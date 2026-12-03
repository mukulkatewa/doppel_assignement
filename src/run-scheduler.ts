import { createPool } from './db.js';
import { runSchedulerTick } from './jobs.js';

const pool = createPool();
const intervalMs = Number(process.env.SCHEDULER_INTERVAL_MS ?? 30_000);
let stopping = false;

process.on('SIGTERM', () => (stopping = true));
process.on('SIGINT', () => (stopping = true));

while (!stopping) {
  try {
    const r = await runSchedulerTick(pool);
    if (r.claimed) console.log('scheduler tick', r);
  } catch (err) {
    console.error('scheduler tick failed; will retry next tick', err); // nothing lost: rows stay due
  }
  await new Promise((res) => setTimeout(res, intervalMs));
}
await pool.end();
