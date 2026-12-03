-- Users: one row per account. Timezone + remind_hour drive WHEN reminders fire.
CREATE TABLE IF NOT EXISTS users (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  phone        text NOT NULL UNIQUE,
  timezone     text NOT NULL DEFAULT 'Asia/Kolkata',
  remind_hour  smallint NOT NULL DEFAULT 9 CHECK (remind_hour BETWEEN 0 AND 23),
  channels     text[] NOT NULL DEFAULT '{push}',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Obligations: a recurring monthly payment (cook salary, rent, electricity...).
-- next_fire_at / next_cycle / next_offset = the ONE upcoming reminder for this row.
-- We never materialise future reminders; the scheduler rolls this pointer forward.
CREATE TABLE IF NOT EXISTS obligations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id),
  kind            text NOT NULL,
  category        text NOT NULL CHECK (category IN ('salary', 'bill', 'other')),
  label           text NOT NULL,
  payee_name      text,
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0),   -- paise, never floats for money
  currency        char(3) NOT NULL DEFAULT 'INR',
  due_day         smallint NOT NULL CHECK (due_day BETWEEN 1 AND 31),
  remind_offsets  smallint[] NOT NULL,                          -- days before due, e.g. {3,0}
  active          boolean NOT NULL DEFAULT true,
  next_fire_at    timestamptz,
  next_cycle      text,                                         -- 'YYYY-MM'
  next_offset     smallint,
  version         int NOT NULL DEFAULT 1,                       -- optimistic locking (If-Match)
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz
);
CREATE INDEX IF NOT EXISTS obligations_user_idx
  ON obligations (user_id, created_at, id) WHERE deleted_at IS NULL;
-- The scheduler's hot path: "what is due now?" Partial index keeps it small.
CREATE INDEX IF NOT EXISTS obligations_due_idx
  ON obligations (next_fire_at) WHERE active AND deleted_at IS NULL;

-- One row per (obligation, month) once the user marks it paid/skipped.
-- Absence of a row = still pending.
CREATE TABLE IF NOT EXISTS obligation_cycles (
  obligation_id  uuid NOT NULL REFERENCES obligations(id),
  cycle          text NOT NULL,
  status         text NOT NULL CHECK (status IN ('paid', 'skipped')),
  amount_minor   bigint,
  marked_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (obligation_id, cycle)
);

-- Notifications: audit log + (locally) the delivery queue / outbox.
-- idempotency_key = obligation:cycle:offset -> a reminder can never be created twice.
CREATE TABLE IF NOT EXISTS notifications (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text NOT NULL UNIQUE,
  user_id          uuid NOT NULL REFERENCES users(id),
  obligation_id    uuid NOT NULL REFERENCES obligations(id),
  cycle            text NOT NULL,
  offset_days      smallint NOT NULL,
  scheduled_for    timestamptz NOT NULL,
  status           text NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued', 'processing', 'sent', 'failed', 'cancelled', 'missed')),
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  lease_until      timestamptz,
  channel          text,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz
);
CREATE INDEX IF NOT EXISTS notifications_ready_idx
  ON notifications (next_attempt_at) WHERE status IN ('queued', 'processing');
CREATE INDEX IF NOT EXISTS notifications_obligation_idx
  ON notifications (obligation_id, cycle);

-- Idempotency-Key support for POST (mobile clients retry on flaky networks).
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id      uuid NOT NULL,
  key          text NOT NULL,
  status_code  int NOT NULL,
  response     jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

-- v2: keep the exact text we delivered (support/debugging + in-app inbox).
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS message text;
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, scheduled_for DESC);
