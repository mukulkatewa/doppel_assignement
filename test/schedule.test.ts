import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeNextFire } from '../src/schedule.js';

const IST = { timezone: 'Asia/Kolkata', remindHour: 9 };

test('reminder 3 days before a 1st-of-month due date fires in the previous month', () => {
  const n = computeNextFire({ ...IST, dueDay: 1, remindOffsets: [3, 0] }, new Date('2026-12-03T00:00:00Z'));
  assert.equal(n.cycle, '2027-01');
  assert.equal(n.offsetDays, 3);
  assert.equal(n.fireAt.toISOString(), '2026-12-29T03:30:00.000Z'); // 09:00 IST
});

test('due day 31 clamps to the last day of February', () => {
  const n = computeNextFire({ ...IST, dueDay: 31, remindOffsets: [0] }, new Date('2027-02-01T00:00:00Z'));
  assert.equal(n.dueDate, '2027-02-28');
  assert.equal(n.cycle, '2027-02');
});

test('leap year: due day 30 -> Feb 29', () => {
  const n = computeNextFire({ ...IST, dueDay: 30, remindOffsets: [0] }, new Date('2028-02-01T00:00:00Z'));
  assert.equal(n.dueDate, '2028-02-29');
});

test('next fire is strictly after the given instant (no double fire)', () => {
  const rule = { ...IST, dueDay: 5, remindOffsets: [2, 0] };
  const first = computeNextFire(rule, new Date('2026-12-01T00:00:00Z'));
  assert.equal(first.dueDate, '2026-12-05');
  assert.equal(first.offsetDays, 2);
  const second = computeNextFire(rule, first.fireAt);
  assert.equal(second.offsetDays, 0);
  assert.equal(second.cycle, '2026-12');
  const third = computeNextFire(rule, second.fireAt);
  assert.equal(third.cycle, '2027-01');
});

test('DST: 9am local stays 9am local across the switch (New York)', () => {
  const rule = { timezone: 'America/New_York', remindHour: 9, dueDay: 10, remindOffsets: [0] };
  assert.equal(computeNextFire(rule, new Date('2027-01-01T00:00:00Z')).fireAt.toISOString(), '2027-01-10T14:00:00.000Z');
  assert.equal(computeNextFire(rule, new Date('2027-07-01T00:00:00Z')).fireAt.toISOString(), '2027-07-10T13:00:00.000Z');
});
