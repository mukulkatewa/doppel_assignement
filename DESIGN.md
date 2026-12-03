# Monthly Payment Reminders at 1M Users

**Problem:** remind people to pay their cook, cleaner, driver and dog-walker every month, and to pay rent and electricity. Do it for 1 million users.

I've written up the design below and also built and deployed a working version.

- **Live demo:** https://doppel-reminders.vercel.app (click "Try it with sample payments", then "Jump to next reminder")
- **Code:** https://github.com/mukulkatewa/doppel_assignement
- **Architecture diagram:** `docs/architecture.excalidraw` (open at excalidraw.com)

---

## 1. First, what are we really building?

The reminders are not the hard part. The hard part is **sending the right reminder, once, at the right local time, and stopping once the user has paid.**

So I care about four things:

1. **Correct timing.** "Salary due on the 31st" has to work in February. 9 AM has to mean 9 AM for the user, not for the server.
2. **No duplicates and no spam.** A crash or retry must never send "pay your cook" twice. Once the user marks the month as paid, the nagging stops.
3. **Spiky load.** Almost every salary and rent payment falls on the 1st–5th of the month, and everyone wants the reminder at about 9 AM. The design has to cope with that spike, not just the average.
4. **Boring, cheap infra.** Startup stage. A small team should be able to run it.

---

## 2. Back-of-the-envelope numbers

| What | Estimate |
|---|---|
| Users | 1M |
| Obligations per user (cook, cleaner, driver, dog-walker, rent, electricity) | ~5 → **5M rows** |
| Reminders per obligation per month | ~2 (e.g. 3 days before + on the day) → **~10M reminders/month** |
| Average | ~330K/day, ~4/sec. Trivial. |
| **Real peak** | ~40% of obligations are due on the 1st, and IST users mostly pick 9 AM, so about **2M reminders want to go out in the same minute** |
| API traffic | ~10% DAU = 100K users × ~20 calls ≈ 2M req/day ≈ 25 rps avg, a few hundred rps peak |

**Takeaway:** the database size is small (5M rows is nothing for Postgres) and API traffic is light. **The only real scaling problem is the 9 AM spike on the 1st.** Most of the design is about that.

---

## 3. High-level design

```
   Mobile app
       │  HTTPS (JWT after phone OTP)
       ▼
 ┌──────────────┐      ┌─────────────────────────────┐
 │   API (N)    │─────▶│ Postgres (primary + replica)│
 │  stateless   │      │ users, obligations, cycles, │
 └──────────────┘      │ notifications               │
                       └─────────────────────────────┘
                          ▲                     │
           every 30s:     │                     │ outbox
           "what's due?"  │                     ▼
                 ┌────────────────┐      ┌────────────┐
                 │ Scheduler (N)  │─────▶│  Queue     │ (SQS in prod)
                 │ SKIP LOCKED    │      │ + DLQ      │
                 └────────────────┘      └────────────┘
                                               │
                                               ▼
                                     ┌───────────────────┐
                                     │ Notification      │──▶ FCM / APNs (push)
                                     │ workers (autoscale│──▶ WhatsApp (Gupshup/Meta)
                                     │ on queue depth)   │──▶ SMS (MSG91, DLT)
                                     └───────────────────┘──▶ Email (SES)
```

There are three deployables, and each one scales on its own:

- **API**: CRUD and the dashboard. Stateless, sits behind a load balancer.
- **Scheduler**: works out what's due and enqueues it. Light on CPU. 2–4 replicas, mostly for redundancy.
- **Workers**: actually send the messages. This is where the 9 AM spike lands, so they autoscale on queue depth.

---

## 4. How the scheduling actually works (the core of it)

### Approaches I rejected

| Approach | Why not |
|---|---|
| A cron job per user/reminder | 10M cron entries. Nobody can operate that. |
| Push a delayed message into the queue for every future reminder | Every edit, payment, pause, delete or timezone change means finding and cancelling messages in the queue. SQS delay also maxes out at 15 minutes. |
| EventBridge Scheduler / Cloud Tasks with one schedule per reminder | It works, but now there are two sources of truth (our DB and AWS), with no transaction across them. A user changing timezone means rewriting 5 external schedules. Paying more for more consistency bugs. |
| Scan every user every minute | 5M rows every minute just to find a few hundred. Wasteful. |

### What I chose: a "next fire time" pointer per obligation

Every obligation row keeps **only its next reminder**: `next_fire_at`, `next_cycle` (which month) and `next_offset` (how many days before the due date). There's a partial index on `next_fire_at` covering only active, non-deleted rows.

Every 30 seconds each scheduler replica does this, **in one transaction**:

```sql
SELECT ... FROM obligations
WHERE active AND deleted_at IS NULL AND next_fire_at <= now()
ORDER BY next_fire_at LIMIT 500
FOR UPDATE SKIP LOCKED;
```

Then, for each row:

1. If that month is already marked **paid/skipped**, don't send anything.
2. Otherwise insert a notification with `idempotency_key = obligation_id:cycle:offset` (a UNIQUE column), using `ON CONFLICT DO NOTHING`.
3. Work out the following reminder and move `next_fire_at` forward.

Commit, and grab the next batch.

**Why this works:**
- **Single source of truth.** Editing, pausing or changing timezone just recomputes one column, inside the same transaction as the edit.
- **Horizontally safe.** `SKIP LOCKED` means 4 scheduler replicas never pick up the same row and never wait on each other.
- **Crash safe.** If a scheduler dies mid-batch, the transaction rolls back and the rows are still due, so the next tick picks them up.
- **No duplicates.** Even if something re-runs, the unique key on the notification blocks a second insert.
- **Cheap.** The index only touches rows that are actually due.

### The date maths (`src/schedule.ts`, a pure function with unit tests)

`computeNextFire(rule, after)` returns the first reminder strictly after `after`:

- Due day 31 in a 30-day month → the 30th. In February → the 28th or 29th.
- "3 days before the 1st" fires on the 28th/29th/30th of the **previous** month, and is still tagged as next month's cycle.
- All maths runs in the **user's timezone** (stored on the user) using Luxon, so DST is handled. 9 AM stays 9 AM local.
- "Strictly after" means feeding in the last fire time can never return the same reminder again.

### Edge cases

| Case | What happens |
|---|---|
| User pays early | `PUT /cycles/2026-12 {status: paid}` cancels queued reminders for that month, and the scheduler skips the rest. |
| User edits after a reminder was queued | The worker **re-reads state at send time**. If the obligation was paid, paused or deleted, the reminder is cancelled. If the amount changed, the message uses the new amount. |
| User changes timezone or reminder hour | `next_fire_at` is recomputed for all their obligations in the same transaction. |
| Scheduler down for hours | It catches up when it comes back. Reminders more than 6h late are recorded as `missed`, not sent, because "rent due in 3 days" arriving 2 days late is worse than nothing. |
| Obligation added after this month's due date | The dashboard shows `not_tracked`, not a fake "overdue". |

### Handling the 9 AM spike (2M messages)

- The **queue absorbs it**, and workers drain it at whatever rate the vendors allow.
- **Jitter:** spread sends over 9:00–9:30 by `hash(user_id) % 30` minutes. 2M / 1800s ≈ **1,100 msgs/sec**, which 10–20 workers handle easily.
- **Daily digest (product + cost win):** if a user has 4 things due this week, send one message ("Cook ₹8,000, Driver ₹15,000, Rent ₹35,000 due this week"), not 4. This cuts message volume roughly 3×, and WhatsApp charges per message.
- Vendor rate limits are enforced per channel with a token bucket in Redis.

*(Jitter and digest are in the design but not in the demo code. The demo sends one message per reminder.)*

---

## 5. Data model (CRUD)

```
users                (id, name, phone UNIQUE, timezone, remind_hour, channels[])
obligations          (id, user_id, kind, category, label, payee_name,
                      amount_minor BIGINT, currency, due_day 1-31, remind_offsets[],
                      active, version, next_fire_at, next_cycle, next_offset,
                      created_at, updated_at, deleted_at)
obligation_cycles    (obligation_id, cycle 'YYYY-MM', status paid|skipped, amount_minor)  PK(obligation_id, cycle)
notifications        (id, idempotency_key UNIQUE, obligation_id, cycle, offset_days, scheduled_for,
                      status queued|processing|sent|failed|cancelled|missed, attempts, next_attempt_at,
                      lease_until, channel, last_error)
idempotency_keys     (user_id, key, status_code, response)  PK(user_id, key)
```

The decisions that matter:

- **One generic `obligations` table, with `kind` as an enum** (cook, cleaner, driver, dog_walker, rent, electricity, other). No table per type. A salary and a bill behave the same way: an amount due on a day each month. `category` (salary/bill) is **derived from kind on the server**, so the client can't send a contradictory pair.
- **Money is stored as `BIGINT` paise**, never as a float.
- **`obligation_cycles` stores only what the user did.** No row means pending. We don't pre-create 12 rows per year per obligation. That gives payment history for free ("did I pay the driver in October?").
- **Soft delete** (`deleted_at`) keeps history and audit. The scheduler's partial index ignores deleted rows immediately.
- **`version` column** for optimistic locking (the same user editing on two phones).
- **Scale:** `notifications` grows by ~10M rows/month, so in prod it's **range-partitioned by month**, and partitions older than 90 days are dropped or archived to S3. Everything else is small.
- **If it ever outgrows one Postgres:** shard by `user_id`. Every query is already scoped to a single user, and the scheduler runs per shard.

---

## 6. APIs

REST, versioned under `/v1`, JSON, one error shape everywhere.

| Method | Path | What / why |
|---|---|---|
| POST | `/v1/users` | Sign up (in prod this sits behind phone OTP). 409 if the phone exists. |
| GET / PATCH | `/v1/me` | Profile, timezone, reminder hour, channels. Changing tz/hour reschedules everything. |
| POST | `/v1/obligations` | Create a reminder. Supports an **`Idempotency-Key`** header: mobile networks are flaky and the app retries, so a retry returns the original response and doesn't create a second "cook salary". |
| GET | `/v1/obligations?limit=&cursor=` | List. **Cursor pagination** on `(created_at, id)`, which is stable under inserts. Offset pagination isn't. |
| GET | `/v1/obligations/:id` | Read one, including when the next reminder fires. |
| PATCH | `/v1/obligations/:id` | Partial update (amount, day, offsets, pause via `active:false`). Supports **`If-Match: <version>`** → 412 if someone else changed it first. |
| DELETE | `/v1/obligations/:id` | Soft delete, and cancels queued reminders. 204. |
| PUT | `/v1/obligations/:id/cycles/:YYYY-MM` | Mark a month **paid** or **skipped**. `PUT` because it's naturally idempotent: tapping "paid" twice is harmless. |
| DELETE | `/v1/obligations/:id/cycles/:YYYY-MM` | Undo "paid" (fat-finger tap). |
| GET | `/v1/cycles?month=YYYY-MM` | **The home screen:** everything due this month with status pending/paid/overdue, plus totals. |
| GET | `/v1/obligations/:id/notifications` | Reminder history. Useful for support ("I never got the reminder"). |
| GET | `/health` | For the load balancer. |

**Why these and not more:** the user's mental model is "my monthly payments" and "this month, what's done". The API mirrors that. "Mark as paid" is the most important action in the app, so it gets its own clean idempotent endpoint, and in prod it's also a **button right on the notification** (WhatsApp quick-reply or push action) that calls this same endpoint.

**Auth:** phone OTP → short-lived JWT plus a refresh token. Every query is scoped by `user_id` from the token. Asking for someone else's obligation returns **404, not 403**, so we don't leak that it exists. *(The demo uses an `X-User-Id` header as a stand-in.)*

---

## 7. Validations and error handling

### Input validation (Zod schemas, at the edge of every endpoint)

| Field | Rule | Why |
|---|---|---|
| `kind` | enum | No free-text categories to clean up later |
| `label` | 1–60 chars, trimmed | Fits in a notification |
| `amount_minor` | positive integer, max ₹1 crore | Integer paise only. The cap catches extra-zero typos. |
| `due_day` | integer 1–31 | 29–31 are allowed and clamped per month, not rejected |
| `remind_offsets` | 1–3 unique values, each 0–7 days | Stops spammy configs |
| `phone` | E.164 | Needed for SMS/WhatsApp |
| `timezone` | valid IANA zone | Bad tz = reminders at 3 AM |
| `remind_hour` | 0–23 | |
| `channels` | non-empty, unique, from {push, whatsapp, sms, email} | |
| `cycle` | `YYYY-MM` | |
| ids | UUID | A bad id returns 400, not a DB error that surfaces as a 500 |
| Bodies | **strict**: unknown fields are rejected | Catches client bugs and typos early |
| Business rule | max 50 obligations per user (checked under a row lock) | Abuse/cost guard |

### One error shape

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Request validation failed",
             "details": [{ "path": "due_day", "message": "Too big: expected number to be <=31" }],
             "request_id": "…" } }
```

| Code | HTTP | When |
|---|---|---|
| `VALIDATION_FAILED` | 400 | Schema failed. Lists every bad field at once, not just the first. |
| `BAD_REQUEST` | 400 | Malformed JSON, wrong content type |
| `UNAUTHORIZED` | 401 | Missing or invalid token |
| `NOT_FOUND` | 404 | Doesn't exist **or isn't yours** |
| `PHONE_TAKEN` / `CONFLICT` | 409 | Uniqueness |
| `VERSION_MISMATCH` | 412 | Stale `If-Match` |
| `LIMIT_REACHED` | 422 | Business rule |
| `INTERNAL` | 500 | Logged with the request_id. No stack trace goes to the client. |

The `request_id` is returned on every error and is present in every log line, so support can trace "it failed for me" end to end.

### Delivery failures (where most real-world errors happen)

| Failure | Handling |
|---|---|
| Vendor timeout / 429 / 5xx (transient) | Retry with **exponential backoff + jitter** (30s, 60s, 120s…), max 5 attempts |
| Bad device token / blocked number (permanent) | No retry. Clean up the token. |
| One channel down | **Fall back** to the user's next channel: push → WhatsApp → SMS |
| Retries exhausted | Status `failed` = **dead letter**. Alert, and ops can replay. |
| Worker crashes mid-send | The claim is a **lease** (`lease_until`). It expires and another worker picks the message up. |
| Scheduler crashes | Transaction rolls back and rows are still due. Nothing is lost. |
| Vendor fully down | Circuit breaker per vendor (prod) so we stop hammering it and fall back immediately |

**Honest trade-off:** delivery is **at-least-once**. If a worker sends and then dies before recording "sent", the lease expires and the message can go out twice. For a payment *reminder*, one rare duplicate beats a missed reminder. Where the vendor supports an idempotency key (most do), we pass ours and close even that gap.

---

## 8. Services and why

| Need | Choice | Why this and not something else |
|---|---|---|
| Primary DB | **Postgres** (RDS/Aurora) | Relational data with real relationships. Transactions make "enqueue + move pointer" atomic, and `SKIP LOCKED` gives a work queue for free. 5M rows is small. DynamoDB can do it, but "what's due across all users right now" needs a time-keyed GSI that becomes a hot partition at 9 AM. |
| Queue | **SQS + DLQ** | Buffers the 2M spike, visibility timeout = lease, built-in DLQ, zero ops. Kafka is overkill: we don't need ordering or replay streams. The scheduler writes to an outbox table in the same transaction and a relay pushes to SQS, so no reminder is lost between the DB and the queue. *(The demo uses the outbox table directly as the queue.)* |
| Cache / rate limits | **Redis** (ElastiCache) | API rate limiting per user/IP, OTP storage, per-vendor send token buckets |
| Push | **FCM** (+ APNs via FCM) | Free, standard |
| WhatsApp | **Meta Cloud API** or **Gupshup** | In India, people actually read WhatsApp. Needs pre-approved templates. Supports quick-reply "Mark paid". |
| SMS | **MSG91** | DLT registration is mandatory in India, and MSG91 handles it. Last-resort channel because it costs money. |
| Email | **SES** | Cheap, for monthly summaries |
| Auth | Phone OTP (MSG91/Firebase Auth) → JWT | Phone is the natural identity for this audience |
| Compute | **Containers on ECS Fargate / K8s** | API, scheduler and workers scale independently. Workers autoscale on queue depth. |
| Observability | **OpenTelemetry → Grafana/Datadog, Sentry** | See the metrics below |

**The metrics I'd alert on:**
- **Scheduler lag** = `now − min(next_fire_at)` of due rows. Over 5 minutes means reminders are going out late. This is the #1 health signal.
- Queue depth and age of the oldest message
- Send success rate per channel/vendor, and DLQ count
- API p95 latency and 5xx rate

---

## 9. What I built (and what's stubbed)

**Built and tested** (`npm test`, 13 tests passing against real Postgres):
- Full CRUD API with validation, idempotency keys, optimistic locking, cursor pagination, soft delete, ownership checks
- Monthly cycles (mark paid/skipped/undo) plus the dashboard endpoint
- Scheduler with `SKIP LOCKED`, idempotent enqueue, paid-month skip, stale → `missed`
- Worker with leases, re-check at send time, channel fallback, exponential backoff, dead-lettering
- Pure date maths with tests for month-end clamping, leap years, previous-month offsets, DST and no-double-fire

**How the live demo runs (Vercel):**
- The same Fastify app is deployed as a Vercel Function; the UI (`public/index.html`) is served from the CDN.
- Postgres is Neon (via the Vercel Marketplace), using the pooled connection string.
- **Vercel Schedules** invokes a private function (`api/tick.ts`) every 15 minutes that runs one scheduler pass and drains the worker queue. In production at 1M users this would be a long-running scheduler + SQS + autoscaled workers, as described above. The code paths are identical; only the trigger differs.
- **Time travel:** nobody reviewing this will wait until the 1st, so demo accounts get a `POST /v1/demo/tick` that runs the real scheduler and worker at a simulated time, **scoped to that one user**, so it can't affect anyone else's reminders.

**Stubbed or not done (and what I'd do next):**
1. Auth is an `X-User-Id` header. Next: OTP → JWT.
2. Notification vendors are a console logger. Swap in FCM/WhatsApp/MSG91 behind the same `Provider` interface.
3. The queue is the Postgres outbox table. In prod, a relay pushes to SQS.
4. Jitter + daily digest, Redis rate limiting, monthly partitioning of `notifications`.
5. **Product ideas:** a **UPI "Pay now" deep link** in the reminder (`upi://pay?pa=…&am=8000`), so the reminder is one tap from done. Auto-mark paid via UPI callbacks or SMS parsing (with consent). Salary ledger with advances and deductions for household staff.
