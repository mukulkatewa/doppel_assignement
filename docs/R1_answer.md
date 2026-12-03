# Monthly Payment Reminders for 1M Users – Mukul Katewa

**Live demo:** https://doppel-reminders.vercel.app  
**Code:** https://github.com/mukulkatewa/doppel_assignement

**The idea in one line:** a user adds their monthly payments once (cook, cleaner, driver, dog-walker, rent, electricity). We remind them a few days before each due date, and the reminders stop as soon as they mark it paid.

**Scale check:** 1M users × ~5 payments = **5M rows**, which is small for one Postgres database. About 10M reminders a month. The real challenge is the **spike**: most salaries and rent are due on the 1st, and everyone wants the reminder at 9 AM, so **~2M reminders want to go out in the same minute**. The design is built around that.

[Architecture diagram]

---

## 1. CRUD: how data is stored and managed

Four tables: **users** (phone, timezone, reminder time, channels), **obligations** (one row per monthly payment: type, amount, due day 1–31, payee, which days before to remind), **obligation_cycles** (a row when a month is marked paid/skipped; no row = pending) and **notifications** (every reminder and its outcome).

- **One table for all payment types.** A cook's salary and the electricity bill behave the same way: an amount due on a day every month.
- **Money in paise (integers)**, never decimals. **Soft delete** keeps history.
- **A version number on each row**, so if the same payment is edited on two phones, the older save is rejected rather than overwriting the newer one.

## 2. APIs and the reason for each

| API | Why |
|---|---|
| `POST /v1/obligations` | Add a payment. Takes an **Idempotency-Key** so a retry on a bad mobile network doesn't create a duplicate. |
| `GET /v1/obligations` | List payments, with cursor pagination. |
| `PATCH /v1/obligations/:id` | Edit amount, day or reminder days, or pause. Reminders are rescheduled automatically. |
| `DELETE /v1/obligations/:id` | Remove. Pending reminders are cancelled. |
| `PUT /v1/obligations/:id/cycles/2026-12` | **Mark paid / skipped** for a month. PUT because tapping it twice is harmless. Stops the rest of that month's reminders. |
| `GET /v1/cycles?month=2026-12` | Home screen: what's due, paid and overdue this month, plus totals. |
| `GET /v1/notifications` | Reminder history, which is also useful for support. |
| `PATCH /v1/me` | Change timezone or reminder time. Reschedules all of the user's reminders. |

Every request is scoped to the logged-in user (phone OTP → JWT). Asking for someone else's data returns "not found".

## 3. Services used and why

- **Postgres** (AWS RDS / Neon): the data is relational, and I need transactions, so "send this reminder" and "set the next reminder time" happen together or not at all. 5M rows is easy.
- **Queue: AWS SQS + dead-letter queue**: absorbs the 9 AM spike of ~2M messages, so senders work through it at a steady rate. It has built-in retries and keeps failed messages for inspection. Kafka would be overkill here.
- **Redis**: rate limiting, OTPs, and per-vendor send limits.
- **Vendors:** FCM push (free) → WhatsApp via Gupshup/Meta (Indians read WhatsApp) → MSG91 SMS (handles India's DLT rules).
- **Containers (ECS/K8s)**: API, scheduler and senders scale separately. Senders scale with the queue.
- **Monitoring:** Grafana + Sentry. The key alert is "reminders are running late".
- **Demo:** Vercel + Neon Postgres + Vercel Schedules, running the same code.

## 4. How the scheduling works

**What I avoided:** a cron job per user (millions of jobs), or a timer per reminder in an outside service (two copies of the truth that drift apart whenever a user edits or pays).

**What I did:** each payment row stores **only its next reminder time** (`next_fire_at`), with an index on it.

Every 30 seconds the scheduler:
1. Picks up payments whose reminder time has passed, using `FOR UPDATE SKIP LOCKED`, so several schedulers can run side by side without picking the same row.
2. Skips any payment already marked paid this month.
3. Puts a reminder in the queue with a **unique key (payment + month + days-before)**, which makes a duplicate reminder impossible.
4. Calculates the next reminder time and saves it, **in the same transaction**. A crash halfway changes nothing, and the row is picked up again.

**Senders** take reminders from the queue, **re-check the database right before sending** (in case the user just paid, paused or deleted), and then send.

**Date edge cases:** the 31st becomes the 28th/29th in February. 9 AM is in the **user's** timezone, including daylight saving. "3 days before the 1st" fires in the previous month. A reminder more than 6 hours late is marked "missed", not sent.

**The 9 AM spike:** spread sends over 9:00–9:30 (~1,100 messages/sec), and merge a user's reminders into **one daily message** (about 3× fewer, and cheaper).

## 5. Validations and error handling

**Input checks on every API:** the amount must be positive and under a sane cap. Due day 1–31. At most 3 reminder days, each 0–7. The payment type must be from the allowed list. Phone in international format, with a valid timezone. Unknown fields are rejected. Max 50 payments per user.

**One error format everywhere:** `{ code, message, details per field, request_id }`, with clear status codes: **400** bad input, **401** not logged in, **404** not found, **409** duplicate, **412** edited elsewhere, **422** limit reached, **503** database busy (retry). The user never sees a stack trace, and the request_id lets support trace any problem.

**Delivery failures:**
- Temporary vendor errors are retried with growing gaps (30s, 1m, 2m…), up to 5 times.
- If push fails, it **falls back to WhatsApp, then SMS**.
- Permanent failures go to the **dead-letter queue** for alerts and replay.
- If a sender crashes, its claim expires and another sender picks the reminder up.

---

**What's built and live:** the full API, scheduler and sender, a web UI, and 13 automated tests covering date edge cases and the full flow (add → remind → mark paid → reminders stop). In the demo, **"Jump to next reminder"** runs the real scheduler at a future time, so you can see reminders fire without waiting for the 1st.

**Next steps:** phone OTP login, real WhatsApp/SMS vendors, a **UPI "Pay now" link** inside the reminder so paying takes one tap, and auto-marking paid from UPI confirmations.
