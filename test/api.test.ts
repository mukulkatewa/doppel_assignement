import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { runSchedulerTick, runWorkerTick } from '../src/jobs.js';
import { ProviderError, type Message, type Provider } from '../src/provider.js';

const pool = createPool();
let clock = new Date('2026-12-03T00:00:00Z');
const app = buildApp(pool, { now: () => clock });

class FakeProvider implements Provider {
  sent: Message[] = [];
  failures: Record<string, 'transient' | 'permanent'> = {};
  async send(m: Message) {
    const f = this.failures[m.channel];
    if (f) throw new ProviderError(`${m.channel} down`, f === 'transient');
    this.sent.push(m);
  }
}

let userId = '';
const auth = () => ({ 'x-user-id': userId });

before(async () => {
  await pool.query(readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'));
  await pool.query('TRUNCATE users, obligations, obligation_cycles, notifications, idempotency_keys CASCADE');
  const res = await app.inject({
    method: 'POST', url: '/v1/users',
    payload: { name: 'Mukul', phone: '+919800000001', channels: ['push', 'whatsapp'] },
  });
  assert.equal(res.statusCode, 201);
  userId = res.json().id;
});

after(async () => {
  await app.close();
  await pool.end();
});

test('rejects requests without auth', async () => {
  const res = await app.inject({ method: 'GET', url: '/v1/obligations' });
  assert.equal(res.statusCode, 401);
  assert.equal(res.json().error.code, 'UNAUTHORIZED');
});

test('validation errors come back as 400 with field-level details', async () => {
  const res = await app.inject({
    method: 'POST', url: '/v1/obligations', headers: auth(),
    payload: { kind: 'chef', label: '', amount_minor: -5, due_day: 32, remind_offsets: [1, 1], extra: true },
  });
  assert.equal(res.statusCode, 400);
  const body = res.json();
  assert.equal(body.error.code, 'VALIDATION_FAILED');
  const paths = body.error.details.map((d: any) => d.path);
  for (const p of ['kind', 'label', 'amount_minor', 'due_day', 'remind_offsets']) assert.ok(paths.includes(p), `missing ${p}`);
});

test('malformed JSON gives a clean 400, not a 500', async () => {
  const res = await app.inject({
    method: 'POST', url: '/v1/obligations', headers: { ...auth(), 'content-type': 'application/json' }, payload: '{bad',
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'BAD_REQUEST');
});

test('full lifecycle: create -> schedule -> send -> mark paid -> no more reminders', async () => {
  const fake = new FakeProvider();

  // Create cook salary due on the 5th, remind 2 days before and on the day.
  const create = await app.inject({
    method: 'POST', url: '/v1/obligations', headers: { ...auth(), 'idempotency-key': 'create-cook-0001' },
    payload: { kind: 'cook', label: 'Cook salary', payee_name: 'Ramesh', amount_minor: 800000, due_day: 5, remind_offsets: [2, 0] },
  });
  assert.equal(create.statusCode, 201);
  const ob = create.json();
  assert.equal(ob.category, 'salary');
  assert.equal(ob.next_reminder.at, '2026-12-03T03:30:00.000Z'); // Dec 3, 09:00 IST

  // Retrying the same request with the same Idempotency-Key does not create a duplicate.
  const replay = await app.inject({
    method: 'POST', url: '/v1/obligations', headers: { ...auth(), 'idempotency-key': 'create-cook-0001' },
    payload: { kind: 'cook', label: 'Cook salary', payee_name: 'Ramesh', amount_minor: 800000, due_day: 5, remind_offsets: [2, 0] },
  });
  assert.equal(replay.headers['idempotent-replay'], 'true');
  assert.equal(replay.json().id, ob.id);
  const list = await app.inject({ method: 'GET', url: '/v1/obligations', headers: auth() });
  assert.equal(list.json().data.length, 1);

  // Before fire time: nothing happens.
  assert.equal((await runSchedulerTick(pool, new Date('2026-12-03T03:00:00Z'))).queued, 0);

  // At fire time: one reminder queued; running the tick again must not duplicate it.
  clock = new Date('2026-12-03T03:31:00Z');
  assert.equal((await runSchedulerTick(pool, clock)).queued, 1);
  assert.equal((await runSchedulerTick(pool, clock)).queued, 0);

  // Worker sends it. Push fails transiently -> falls back to WhatsApp.
  fake.failures.push = 'transient';
  const w = await runWorkerTick(pool, fake, clock);
  assert.equal(w.sent, 1);
  assert.equal(fake.sent[0]!.channel, 'whatsapp');
  assert.match(fake.sent[0]!.text, /Cook salary to Ramesh of ₹8,000(\.00)? is due in 2 days \(5 Dec\)/);

  // User pays the cook on the 4th -> the "due today" reminder on the 5th is skipped.
  const paid = await app.inject({
    method: 'PUT', url: `/v1/obligations/${ob.id}/cycles/2026-12`, headers: auth(), payload: { status: 'paid' },
  });
  assert.equal(paid.statusCode, 200);
  clock = new Date('2026-12-05T04:00:00Z');
  const t = await runSchedulerTick(pool, clock);
  assert.equal(t.skippedPaid, 1);
  assert.equal(t.queued, 0);

  // Dashboard shows it as paid.
  const dash = await app.inject({ method: 'GET', url: '/v1/cycles?month=2026-12', headers: auth() });
  assert.equal(dash.json().items[0].status, 'paid');
  assert.equal(dash.json().totals.paid_minor, 800000);

  // Next reminder has rolled to January.
  const after = await app.inject({ method: 'GET', url: `/v1/obligations/${ob.id}`, headers: auth() });
  assert.equal(after.json().next_reminder.cycle, '2027-01');
});

test('retries transient failures with backoff, dead-letters after permanent failure', async () => {
  const fake = new FakeProvider();
  clock = new Date('2026-12-08T00:00:00Z');
  const create = await app.inject({
    method: 'POST', url: '/v1/obligations', headers: auth(),
    payload: { kind: 'electricity', label: 'BESCOM bill', amount_minor: 250000, due_day: 10, remind_offsets: [0] },
  });
  const ob = create.json();
  assert.equal(ob.category, 'bill');
  clock = new Date('2026-12-10T03:31:00Z');
  await runSchedulerTick(pool, clock);

  fake.failures.push = 'transient';
  fake.failures.whatsapp = 'transient';
  assert.equal((await runWorkerTick(pool, fake, clock)).retried, 1);
  // Not retried immediately (backoff).
  assert.equal((await runWorkerTick(pool, fake, clock)).retried, 0);

  // Later, vendor returns a permanent error (e.g. user blocked the number) -> failed, no more retries.
  fake.failures.push = 'permanent';
  fake.failures.whatsapp = 'permanent';
  const later = new Date(clock.getTime() + 10 * 60_000);
  assert.equal((await runWorkerTick(pool, fake, later)).failed, 1);

  const hist = await app.inject({ method: 'GET', url: `/v1/obligations/${ob.id}/notifications`, headers: auth() });
  assert.equal(hist.json().data[0].status, 'failed');
  assert.equal(hist.json().data[0].attempts, 2);
});

test('optimistic locking: stale If-Match returns 412', async () => {
  const list = await app.inject({ method: 'GET', url: '/v1/obligations', headers: auth() });
  const ob = list.json().data[0];
  const ok = await app.inject({
    method: 'PATCH', url: `/v1/obligations/${ob.id}`, headers: { ...auth(), 'if-match': String(ob.version) },
    payload: { amount_minor: 900000 },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().version, ob.version + 1);
  const stale = await app.inject({
    method: 'PATCH', url: `/v1/obligations/${ob.id}`, headers: { ...auth(), 'if-match': String(ob.version) },
    payload: { amount_minor: 1000000 },
  });
  assert.equal(stale.statusCode, 412);
  assert.equal(stale.json().error.code, 'VERSION_MISMATCH');
});

test('pausing stops reminders; deleted / foreign obligations are 404', async () => {
  const list = await app.inject({ method: 'GET', url: '/v1/obligations', headers: auth() });
  const ob = list.json().data[0];
  const paused = await app.inject({ method: 'PATCH', url: `/v1/obligations/${ob.id}`, headers: auth(), payload: { active: false } });
  assert.equal(paused.json().next_reminder, null);

  const del = await app.inject({ method: 'DELETE', url: `/v1/obligations/${ob.id}`, headers: auth() });
  assert.equal(del.statusCode, 204);
  const get = await app.inject({ method: 'GET', url: `/v1/obligations/${ob.id}`, headers: auth() });
  assert.equal(get.statusCode, 404);

  // Another user can't see my obligation.
  const other = await app.inject({ method: 'POST', url: '/v1/users', payload: { name: 'Other', phone: '+919800000002' } });
  const peek = await app.inject({
    method: 'GET', url: `/v1/obligations/${list.json().data[1].id}`, headers: { 'x-user-id': other.json().id },
  });
  assert.equal(peek.statusCode, 404);

  const badId = await app.inject({ method: 'GET', url: '/v1/obligations/not-a-uuid', headers: auth() });
  assert.equal(badId.statusCode, 400);
});

test('duplicate phone on signup -> 409', async () => {
  const res = await app.inject({ method: 'POST', url: '/v1/users', payload: { name: 'Dup', phone: '+919800000001' } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error.code, 'PHONE_TAKEN');
});
