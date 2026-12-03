import type { Pool } from './db.js';
import { tx } from './db.js';
import { computeNextFire, dueDateOfCycle } from './schedule.js';
import { ProviderError, type Provider } from './provider.js';

/** A reminder this late is useless ("rent due in 3 days" sent 2 days late). Record it as missed. */
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const LEASE_SECONDS = 60;

export interface SchedulerResult { claimed: number; queued: number; missed: number; skippedPaid: number }

/**
 * SCHEDULER TICK — runs every ~30s, safe to run on N replicas at once.
 *
 * 1. Grab a batch of obligations whose next_fire_at <= now, using FOR UPDATE SKIP LOCKED
 *    so replicas never fight over the same rows.
 * 2. For each: enqueue a notification (unique idempotency key => no duplicates even if we crash
 *    after insert and re-run), unless that month is already paid.
 * 3. Roll next_fire_at forward to the following reminder. All in ONE transaction:
 *    either both happen or neither does.
 */
/** userId scopes a tick to one user — used only by the demo "time travel" endpoint. */
export async function runSchedulerTick(pool: Pool, now = new Date(), batchSize = 500, userId?: string): Promise<SchedulerResult> {
  const total: SchedulerResult = { claimed: 0, queued: 0, missed: 0, skippedPaid: 0 };
  for (;;) {
    const r = await tx(pool, async (c) => {
      const res: SchedulerResult = { claimed: 0, queued: 0, missed: 0, skippedPaid: 0 };
      const { rows } = await c.query(
        `SELECT o.id, o.user_id, o.due_day, o.remind_offsets, o.next_fire_at, o.next_cycle, o.next_offset,
                u.timezone, u.remind_hour, cy.status AS cycle_status
         FROM obligations o
         JOIN users u ON u.id = o.user_id
         LEFT JOIN obligation_cycles cy ON cy.obligation_id = o.id AND cy.cycle = o.next_cycle
         WHERE o.active AND o.deleted_at IS NULL AND o.next_fire_at <= $1
           AND ($3::uuid IS NULL OR o.user_id = $3)
         ORDER BY o.next_fire_at
         LIMIT $2
         FOR UPDATE OF o SKIP LOCKED`,
        [now, batchSize, userId ?? null],
      );
      res.claimed = rows.length;
      for (const o of rows) {
        if (o.cycle_status) {
          res.skippedPaid++;
        } else {
          const status = now.getTime() - o.next_fire_at.getTime() > STALE_AFTER_MS ? 'missed' : 'queued';
          const ins = await c.query(
            `INSERT INTO notifications (idempotency_key, user_id, obligation_id, cycle, offset_days, scheduled_for, status, next_attempt_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (idempotency_key) DO NOTHING`,
            [`${o.id}:${o.next_cycle}:${o.next_offset}`, o.user_id, o.id, o.next_cycle, o.next_offset, o.next_fire_at, status, now],
          );
          if (ins.rowCount) status === 'queued' ? res.queued++ : res.missed++;
        }
        const next = computeNextFire(
          { dueDay: o.due_day, remindOffsets: o.remind_offsets, timezone: o.timezone, remindHour: o.remind_hour },
          o.next_fire_at,
        );
        await c.query('UPDATE obligations SET next_fire_at=$2, next_cycle=$3, next_offset=$4 WHERE id=$1', [
          o.id, next.fireAt, next.cycle, next.offsetDays,
        ]);
      }
      return res;
    });
    total.claimed += r.claimed; total.queued += r.queued; total.missed += r.missed; total.skippedPaid += r.skippedPaid;
    if (r.claimed < batchSize) return total;
  }
}

export interface WorkerResult { sent: number; retried: number; failed: number; cancelled: number }

const formatINR = (minor: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(minor / 100);

/**
 * WORKER TICK — claims ready notifications with a lease, re-checks state, sends, records outcome.
 * In production the queue is SQS; here the notifications table doubles as the queue (outbox pattern).
 */
export async function runWorkerTick(pool: Pool, provider: Provider, now = new Date(), batchSize = 100, userId?: string): Promise<WorkerResult> {
  const res: WorkerResult = { sent: 0, retried: 0, failed: 0, cancelled: 0 };
  // Claim with a lease: if this worker dies mid-send, lease expires and another worker picks it up.
  const { rows: claimed } = await pool.query(
    `UPDATE notifications SET status='processing', lease_until = $1::timestamptz + make_interval(secs => $3),
       attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM notifications
       WHERE ((status = 'queued' AND next_attempt_at <= $1) OR (status = 'processing' AND lease_until < $1))
         AND ($4::uuid IS NULL OR user_id = $4)
       ORDER BY next_attempt_at LIMIT $2 FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [now, batchSize, LEASE_SECONDS, userId ?? null],
  );

  for (const n of claimed) {
    // Re-check at send time: user may have paid, paused, edited or deleted since we queued it.
    const { rows } = await pool.query(
      `SELECT o.label, o.payee_name, o.amount_minor, o.due_day, o.active, o.deleted_at,
              u.phone, u.channels, u.timezone, cy.status AS cycle_status
       FROM obligations o JOIN users u ON u.id = o.user_id
       LEFT JOIN obligation_cycles cy ON cy.obligation_id = o.id AND cy.cycle = $2
       WHERE o.id = $1`,
      [n.obligation_id, n.cycle],
    );
    const ctx = rows[0];
    if (!ctx || ctx.deleted_at || !ctx.active || ctx.cycle_status) {
      await pool.query(`UPDATE notifications SET status='cancelled', lease_until=NULL WHERE id=$1`, [n.id]);
      res.cancelled++;
      continue;
    }

    const due = dueDateOfCycle(n.cycle, ctx.due_day, ctx.timezone).toFormat('d LLL');
    const when = n.offset_days === 0 ? 'today' : `in ${n.offset_days} day${n.offset_days > 1 ? 's' : ''} (${due})`;
    const who = ctx.payee_name ? ` to ${ctx.payee_name}` : '';
    const text = `Reminder: ${ctx.label}${who} of ${formatINR(ctx.amount_minor)} is due ${when}.`;

    // Channel fallback: try user's channels in order (push -> whatsapp -> sms); first success wins.
    const errors: ProviderError[] = [];
    let sentOn: string | null = null;
    for (const channel of ctx.channels as string[]) {
      try {
        await provider.send({ channel, userId: n.user_id, phone: ctx.phone, text });
        sentOn = channel;
        break;
      } catch (e) {
        errors.push(e instanceof ProviderError ? e : new ProviderError(String((e as Error)?.message ?? e), true));
      }
    }

    if (sentOn) {
      await pool.query(`UPDATE notifications SET status='sent', channel=$2, sent_at=$3, lease_until=NULL, last_error=NULL, message=$4 WHERE id=$1`, [n.id, sentOn, now, text]);
      res.sent++;
      continue;
    }
    const lastError = errors.map((e) => e.message).join('; ').slice(0, 500);
    const retryable = errors.some((e) => e.transient) && n.attempts < MAX_ATTEMPTS;
    if (retryable) {
      // Exponential backoff with jitter: ~30s, 60s, 120s, 240s... avoids hammering a sick vendor.
      const delayMs = 30_000 * 2 ** (n.attempts - 1) * (0.8 + Math.random() * 0.4);
      await pool.query(
        `UPDATE notifications SET status='queued', next_attempt_at=$2, lease_until=NULL, last_error=$3 WHERE id=$1`,
        [n.id, new Date(now.getTime() + delayMs), lastError],
      );
      res.retried++;
    } else {
      // Dead letter: kept for alerting/ops replay.
      await pool.query(`UPDATE notifications SET status='failed', lease_until=NULL, last_error=$2 WHERE id=$1`, [n.id, lastError]);
      res.failed++;
    }
  }
  return res;
}
