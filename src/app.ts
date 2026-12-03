import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import type { Pool } from './db.js';
import { tx } from './db.js';
import { AppError, notFound, unauthorized } from './errors.js';
import { computeNextFire, currentCycle, dueDateOfCycle } from './schedule.js';
import { runSchedulerTick, runWorkerTick } from './jobs.js';
import { ConsoleProvider, type Provider } from './provider.js';
import {
  categoryOf,
  createObligationSchema,
  createUserSchema,
  cycleParam,
  idParam,
  listQuery,
  markCycleSchema,
  updateObligationSchema,
  updateUserSchema,
} from './validation.js';

const MAX_OBLIGATIONS_PER_USER = 50;

type UserRow = { id: string; name: string; phone: string; timezone: string; remind_hour: number; channels: string[] };

const toUser = (u: any) => ({
  id: u.id, name: u.name, phone: u.phone, timezone: u.timezone,
  remind_hour: u.remind_hour, channels: u.channels, created_at: u.created_at,
});

const toObligation = (o: any) => ({
  id: o.id, kind: o.kind, category: o.category, label: o.label, payee_name: o.payee_name,
  amount_minor: o.amount_minor, currency: o.currency, due_day: o.due_day,
  remind_offsets: o.remind_offsets, active: o.active, version: o.version,
  next_reminder: o.next_fire_at
    ? { at: o.next_fire_at, cycle: o.next_cycle, days_before_due: o.next_offset }
    : null,
  created_at: o.created_at, updated_at: o.updated_at,
});

function nextFireColumns(o: { due_day: number; remind_offsets: number[]; active: boolean }, user: UserRow, now: Date) {
  if (!o.active) return { next_fire_at: null, next_cycle: null, next_offset: null };
  const n = computeNextFire(
    { dueDay: o.due_day, remindOffsets: o.remind_offsets, timezone: user.timezone, remindHour: user.remind_hour },
    now,
  );
  return { next_fire_at: n.fireAt, next_cycle: n.cycle, next_offset: n.offsetDays };
}

const encodeCursor = (createdAt: Date, id: string) =>
  Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
function decodeCursor(cursor: string): [string, string] {
  const [ts, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!ts || !id || Number.isNaN(Date.parse(ts)) || !z.uuid().safeParse(id).success) {
    throw new AppError(400, 'INVALID_CURSOR', 'cursor is malformed');
  }
  return [ts, id];
}

export interface AppOptions {
  now?: () => Date;
  logger?: boolean;
  /** Enables /v1/demo/* (one-click demo account + time travel). On for the public demo. */
  demo?: boolean;
  provider?: Provider;
}

const DEMO_SEED = [
  { kind: 'cook', label: 'Cook salary', payee_name: 'Ramesh', amount_minor: 800000, due_day: 1, remind_offsets: [3, 0] },
  { kind: 'cleaner', label: 'Cleaner salary', payee_name: 'Sunita', amount_minor: 450000, due_day: 1, remind_offsets: [3, 0] },
  { kind: 'driver', label: 'Driver salary', payee_name: 'Vikram', amount_minor: 1800000, due_day: 5, remind_offsets: [2, 0] },
  { kind: 'dog_walker', label: 'Dog walker', payee_name: 'Arjun', amount_minor: 300000, due_day: 7, remind_offsets: [1] },
  { kind: 'rent', label: 'House rent', payee_name: 'Mr. Sharma (landlord)', amount_minor: 3500000, due_day: 3, remind_offsets: [5, 1, 0] },
  { kind: 'electricity', label: 'Electricity bill', payee_name: 'BESCOM', amount_minor: 280000, due_day: 15, remind_offsets: [3, 0] },
] as const;

export function buildApp(pool: Pool, opts: AppOptions = {}): FastifyInstance {
  const provider = opts.provider ?? new ConsoleProvider(0);
  const now = opts.now ?? (() => new Date());
  const app = Fastify({ logger: opts.logger ?? false, genReqId: () => crypto.randomUUID() });

  // ---------- error handling: one consistent shape, never leak internals ----------
  app.setErrorHandler((err: any, req, reply) => {
    const requestId = req.id;
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Request validation failed',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          request_id: requestId,
        },
      });
    }
    if (err instanceof AppError) {
      return reply.status(err.status).send({
        error: { code: err.code, message: err.message, details: err.details, request_id: requestId },
      });
    }
    if (err.code === '23505') {
      return reply.status(409).send({ error: { code: 'CONFLICT', message: 'Resource already exists', request_id: requestId } });
    }
    // Database unreachable / timing out => 503 so clients know to retry, never a hang.
    if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', '57P01', '57014'].includes(err.code) ||
        /timeout|Connection terminated/i.test(String(err.message))) {
      req.log.error({ err }, 'database unavailable');
      return reply.status(503).header('retry-after', '5').send({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'Database is temporarily unavailable. Try again in a few seconds.', request_id: requestId },
      });
    }
    if (typeof err.statusCode === 'number' && err.statusCode < 500) {
      // Fastify-level client errors: malformed JSON, wrong content-type, body too large...
      return reply.status(err.statusCode).send({ error: { code: 'BAD_REQUEST', message: err.message, request_id: requestId } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong', request_id: requestId } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: `${req.method} ${req.url} does not exist`, request_id: req.id } }),
  );

  // ---------- auth (stand-in) ----------
  // In production this is a JWT issued after phone-OTP login, verified at the gateway/here.
  // For the demo, the caller passes X-User-Id.
  async function authUser(req: FastifyRequest): Promise<UserRow> {
    const id = req.headers['x-user-id'];
    if (typeof id !== 'string' || !z.uuid().safeParse(id).success) throw unauthorized();
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
    if (!rows[0]) throw unauthorized();
    return rows[0];
  }

  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  // ---------- users ----------
  app.post('/v1/users', async (req, reply) => {
    const body = createUserSchema.parse(req.body);
    const { rows } = await pool.query(
      `INSERT INTO users (name, phone, timezone, remind_hour, channels) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (phone) DO NOTHING RETURNING *`,
      [body.name, body.phone, body.timezone, body.remind_hour, body.channels],
    );
    if (!rows[0]) throw new AppError(409, 'PHONE_TAKEN', 'An account with this phone already exists');
    return reply.status(201).send(toUser(rows[0]));
  });

  app.get('/v1/me', async (req) => toUser(await authUser(req)));

  app.patch('/v1/me', async (req) => {
    const user = await authUser(req);
    const body = updateUserSchema.parse(req.body);
    return tx(pool, async (c) => {
      const { rows } = await c.query(
        `UPDATE users SET name = COALESCE($2, name), timezone = COALESCE($3, timezone),
           remind_hour = COALESCE($4, remind_hour), channels = COALESCE($5, channels), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [user.id, body.name ?? null, body.timezone ?? null, body.remind_hour ?? null, body.channels ?? null],
      );
      const updated: UserRow = rows[0];
      // Timezone / hour changed => every obligation's next reminder moves. Recompute in the same tx.
      if (body.timezone || body.remind_hour !== undefined) {
        const obs = await c.query(
          'SELECT id, due_day, remind_offsets, active FROM obligations WHERE user_id = $1 AND deleted_at IS NULL FOR UPDATE',
          [user.id],
        );
        for (const o of obs.rows) {
          const n = nextFireColumns(o, updated, now());
          await c.query('UPDATE obligations SET next_fire_at=$2, next_cycle=$3, next_offset=$4 WHERE id=$1', [
            o.id, n.next_fire_at, n.next_cycle, n.next_offset,
          ]);
        }
      }
      return toUser(updated);
    });
  });

  // ---------- obligations (the core CRUD) ----------
  app.post('/v1/obligations', async (req, reply) => {
    const user = await authUser(req);
    const body = createObligationSchema.parse(req.body);
    const idemKey = req.headers['idempotency-key'];
    if (idemKey !== undefined && (typeof idemKey !== 'string' || idemKey.length < 8 || idemKey.length > 100)) {
      throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8-100 chars');
    }

    // Replay: same key => same response, no duplicate row. Mobile clients retry a lot.
    if (idemKey) {
      const prev = await pool.query('SELECT status_code, response FROM idempotency_keys WHERE user_id=$1 AND key=$2', [user.id, idemKey]);
      if (prev.rows[0]) return reply.status(prev.rows[0].status_code).header('idempotent-replay', 'true').send(prev.rows[0].response);
    }

    const result = await tx(pool, async (c) => {
      // Lock the user row so two concurrent creates can't both slip under the limit.
      await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id]);
      const count = await c.query('SELECT count(*)::int AS n FROM obligations WHERE user_id=$1 AND deleted_at IS NULL', [user.id]);
      if (count.rows[0].n >= MAX_OBLIGATIONS_PER_USER) {
        throw new AppError(422, 'LIMIT_REACHED', `You can have at most ${MAX_OBLIGATIONS_PER_USER} reminders`);
      }
      const n = nextFireColumns({ ...body, active: true }, user, now());
      const { rows } = await c.query(
        `INSERT INTO obligations (user_id, kind, category, label, payee_name, amount_minor, currency, due_day,
           remind_offsets, next_fire_at, next_cycle, next_offset)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [user.id, body.kind, categoryOf(body.kind), body.label, body.payee_name ?? null, body.amount_minor,
         body.currency, body.due_day, body.remind_offsets, n.next_fire_at, n.next_cycle, n.next_offset],
      );
      const response = toObligation(rows[0]);
      if (idemKey) {
        await c.query('INSERT INTO idempotency_keys (user_id, key, status_code, response) VALUES ($1,$2,201,$3)', [
          user.id, idemKey, JSON.stringify(response),
        ]);
      }
      return response;
    });
    return reply.status(201).send(result);
  });

  app.get('/v1/obligations', async (req) => {
    const user = await authUser(req);
    const q = listQuery.parse(req.query);
    const params: unknown[] = [user.id, q.limit + 1];
    let where = 'user_id = $1 AND deleted_at IS NULL';
    if (q.cursor) {
      const [ts, id] = decodeCursor(q.cursor);
      params.push(ts, id);
      where += ' AND (created_at, id) > ($3::timestamptz, $4::uuid)';
    }
    const { rows } = await pool.query(
      `SELECT * FROM obligations WHERE ${where} ORDER BY created_at, id LIMIT $2`,
      params,
    );
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      data: page.map(toObligation),
      next_cursor: rows.length > q.limit && last ? encodeCursor(last.created_at, last.id) : null,
    };
  });

  async function loadObligation(userId: string, id: string, c: { query: Pool['query'] } = pool, lock = false) {
    const { rows } = await c.query(
      `SELECT * FROM obligations WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
      [id, userId],
    );
    if (!rows[0]) throw notFound('Obligation'); // also covers "belongs to someone else" — don't leak existence
    return rows[0];
  }

  app.get('/v1/obligations/:id', async (req) => {
    const user = await authUser(req);
    const { id } = idParam.parse(req.params);
    return toObligation(await loadObligation(user.id, id));
  });

  app.patch('/v1/obligations/:id', async (req) => {
    const user = await authUser(req);
    const { id } = idParam.parse(req.params);
    const body = updateObligationSchema.parse(req.body);
    const ifMatch = req.headers['if-match'];
    const expectedVersion = ifMatch === undefined ? undefined : Number(String(ifMatch).replace(/"/g, ''));
    if (expectedVersion !== undefined && !Number.isInteger(expectedVersion)) {
      throw new AppError(400, 'INVALID_IF_MATCH', 'If-Match must be the obligation version number');
    }

    return tx(pool, async (c) => {
      const cur = await loadObligation(user.id, id, c, true);
      if (expectedVersion !== undefined && cur.version !== expectedVersion) {
        throw new AppError(412, 'VERSION_MISMATCH', 'Obligation was changed elsewhere; refetch and retry', {
          current_version: cur.version,
        });
      }
      const merged = { ...cur, ...body };
      if (body.kind) merged.category = categoryOf(body.kind);
      const scheduleChanged = body.due_day !== undefined || body.remind_offsets !== undefined || body.active !== undefined;
      const n = scheduleChanged
        ? nextFireColumns(merged, user, now())
        : { next_fire_at: cur.next_fire_at, next_cycle: cur.next_cycle, next_offset: cur.next_offset };
      const { rows } = await c.query(
        `UPDATE obligations SET kind=$2, category=$3, label=$4, payee_name=$5, amount_minor=$6, due_day=$7,
           remind_offsets=$8, active=$9, next_fire_at=$10, next_cycle=$11, next_offset=$12,
           version = version + 1, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id, merged.kind, merged.category, merged.label, merged.payee_name, merged.amount_minor, merged.due_day,
         merged.remind_offsets, merged.active, n.next_fire_at, n.next_cycle, n.next_offset],
      );
      return toObligation(rows[0]);
    });
  });

  app.delete('/v1/obligations/:id', async (req, reply) => {
    const user = await authUser(req);
    const { id } = idParam.parse(req.params);
    await tx(pool, async (c) => {
      await loadObligation(user.id, id, c, true);
      // Soft delete keeps payment history/audit; scheduler's partial index ignores it immediately.
      await c.query('UPDATE obligations SET deleted_at = now(), next_fire_at = NULL, updated_at = now() WHERE id = $1', [id]);
      await c.query(`UPDATE notifications SET status='cancelled' WHERE obligation_id=$1 AND status='queued'`, [id]);
    });
    return reply.status(204).send();
  });

  // ---------- monthly cycles: "I paid the cook for December" ----------
  // PUT because it's naturally idempotent: marking paid twice is the same as once.
  app.put('/v1/obligations/:id/cycles/:cycle', async (req) => {
    const user = await authUser(req);
    const params = req.params as { id: string; cycle: string };
    const { id } = idParam.parse({ id: params.id });
    const cycle = cycleParam.parse(params.cycle);
    const body = markCycleSchema.parse(req.body);
    return tx(pool, async (c) => {
      const ob = await loadObligation(user.id, id, c, true);
      const { rows } = await c.query(
        `INSERT INTO obligation_cycles (obligation_id, cycle, status, amount_minor) VALUES ($1,$2,$3,$4)
         ON CONFLICT (obligation_id, cycle) DO UPDATE SET status = EXCLUDED.status,
           amount_minor = EXCLUDED.amount_minor, marked_at = now()
         RETURNING *`,
        [id, cycle, body.status, body.amount_minor ?? ob.amount_minor],
      );
      // Paid => stop nagging. Anything already queued for this month is cancelled.
      await c.query(`UPDATE notifications SET status='cancelled' WHERE obligation_id=$1 AND cycle=$2 AND status='queued'`, [id, cycle]);
      return rows[0];
    });
  });

  app.delete('/v1/obligations/:id/cycles/:cycle', async (req, reply) => {
    const user = await authUser(req);
    const params = req.params as { id: string; cycle: string };
    const { id } = idParam.parse({ id: params.id });
    const cycle = cycleParam.parse(params.cycle);
    await loadObligation(user.id, id);
    await pool.query('DELETE FROM obligation_cycles WHERE obligation_id=$1 AND cycle=$2', [id, cycle]);
    return reply.status(204).send();
  });

  // ---------- dashboard: what's due this month and what's paid ----------
  app.get('/v1/cycles', async (req) => {
    const user = await authUser(req);
    const q = z.strictObject({ month: cycleParam.optional() }).parse(req.query);
    const month = q.month ?? currentCycle(now(), user.timezone);
    const { rows } = await pool.query(
      `SELECT o.*, c.status AS cycle_status, c.amount_minor AS paid_amount, c.marked_at
       FROM obligations o LEFT JOIN obligation_cycles c ON c.obligation_id = o.id AND c.cycle = $2
       WHERE o.user_id = $1 AND o.deleted_at IS NULL ORDER BY o.due_day, o.label`,
      [user.id, month],
    );
    const todayLocal = currentCycle(now(), user.timezone) === month ? now() : null;
    const items = rows.map((o) => {
      const due = dueDateOfCycle(month, o.due_day, user.timezone);
      let status: string = o.cycle_status ?? 'pending';
      if (status === 'pending' && due.endOf('day').toJSDate() < now()) {
        // Added after this month's due date => we can't know, don't nag with a fake "overdue".
        status = due.endOf('day').toJSDate() < o.created_at ? 'not_tracked' : 'overdue';
      }
      return {
        obligation_id: o.id, label: o.label, kind: o.kind, category: o.category,
        amount_minor: o.amount_minor, due_date: due.toISODate(), status,
        paid_amount_minor: o.paid_amount ?? null, marked_at: o.marked_at ?? null,
      };
    });
    const sum = (f: (i: (typeof items)[number]) => boolean) =>
      items.filter(f).reduce((s, i) => s + i.amount_minor, 0);
    return {
      month,
      is_current_month: todayLocal !== null,
      totals: {
        due_minor: sum((i) => i.status === 'pending' || i.status === 'overdue'),
        paid_minor: sum((i) => i.status === 'paid'),
      },
      items,
    };
  });

  app.get('/v1/obligations/:id/notifications', async (req) => {
    const user = await authUser(req);
    const { id } = idParam.parse(req.params);
    await loadObligation(user.id, id);
    const { rows } = await pool.query(
      `SELECT id, cycle, offset_days, scheduled_for, status, attempts, channel, last_error, sent_at
       FROM notifications WHERE obligation_id = $1 ORDER BY scheduled_for DESC LIMIT 50`,
      [id],
    );
    return { data: rows };
  });

  // ---------- inbox: every reminder we sent this user ----------
  app.get('/v1/notifications', async (req) => {
    const user = await authUser(req);
    const { rows } = await pool.query(
      `SELECT n.id, n.obligation_id, o.label, o.kind, n.cycle, n.offset_days, n.scheduled_for, n.status,
              n.attempts, n.channel, n.message, n.last_error, n.sent_at
       FROM notifications n JOIN obligations o ON o.id = n.obligation_id
       WHERE n.user_id = $1 ORDER BY n.scheduled_for DESC, n.created_at DESC LIMIT 100`,
      [user.id],
    );
    return { data: rows };
  });

  if (opts.demo) {
    // One click => a fresh account pre-filled with the 6 typical monthly payments.
    app.post('/v1/demo/session', async (req, reply) => {
      const body = z.strictObject({ timezone: z.string().optional() }).optional().parse(req.body ?? undefined);
      const tz = body?.timezone && createUserSchema.shape.timezone.safeParse(body.timezone).success ? body.timezone : 'Asia/Kolkata';
      const phone = '+9190' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
      const user = await tx(pool, async (c) => {
        const { rows } = await c.query(
          `INSERT INTO users (name, phone, timezone, remind_hour, channels) VALUES ('Demo user', $1, $2, 9, '{push,whatsapp}') RETURNING *`,
          [phone, tz],
        );
        const u: UserRow = rows[0];
        for (const o of DEMO_SEED) {
          const n = nextFireColumns({ due_day: o.due_day, remind_offsets: [...o.remind_offsets], active: true }, u, now());
          await c.query(
            `INSERT INTO obligations (user_id, kind, category, label, payee_name, amount_minor, due_day, remind_offsets,
               next_fire_at, next_cycle, next_offset) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [u.id, o.kind, categoryOf(o.kind), o.label, o.payee_name, o.amount_minor, o.due_day, [...o.remind_offsets],
             n.next_fire_at, n.next_cycle, n.next_offset],
          );
        }
        return u;
      });
      return reply.status(201).send(toUser(user));
    });

    // "Time travel": run the REAL scheduler + worker as if it were `at`, scoped to this user only,
    // so a reviewer can see reminders fire without waiting for the 1st of the month.
    app.post('/v1/demo/tick', async (req) => {
      const user = await authUser(req);
      const body = z.strictObject({ at: z.iso.datetime({ offset: true }) }).parse(req.body);
      const at = new Date(body.at);
      const max = now().getTime() + 400 * 86_400_000;
      if (at.getTime() > max) throw new AppError(400, 'OUT_OF_RANGE', 'at must be within ~13 months from now');
      const scheduler = await runSchedulerTick(pool, at, 500, user.id);
      const worker = await runWorkerTick(pool, provider, at, 100, user.id);
      return { at, scheduler, worker };
    });
  }

  return app;
}
