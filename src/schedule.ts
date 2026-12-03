import { DateTime } from 'luxon';

/**
 * Pure scheduling maths. No DB, no clock: easy to test, easy to reason about.
 *
 * A rule says: "due on day D of every month, remind me N days before (and on the day),
 * at H o'clock in MY timezone". We only ever compute the NEXT reminder after a point in time.
 */
export interface ScheduleRule {
  dueDay: number;          // 1..31
  remindOffsets: number[]; // days before due, e.g. [3, 0]
  timezone: string;        // IANA, e.g. Asia/Kolkata
  remindHour: number;      // 0..23 local
}

export interface NextFire {
  fireAt: Date;      // UTC instant
  cycle: string;     // 'YYYY-MM' — which month's payment this reminder is about
  offsetDays: number;
  dueDate: string;   // 'YYYY-MM-DD' local
}

/** Day 31 in February becomes Feb 28/29. Day 30 in April stays 30. */
export function dueDateFor(monthStart: DateTime, dueDay: number): DateTime {
  return monthStart.set({ day: Math.min(dueDay, monthStart.daysInMonth!) });
}

export function computeNextFire(rule: ScheduleRule, after: Date): NextFire {
  const afterLocal = DateTime.fromJSDate(after, { zone: rule.timezone });
  // Offsets go up to 7 days, so a reminder for NEXT month's due date can fire in THIS month
  // (e.g. due on the 1st, remind 3 days before). Start one month back to be safe.
  let month = afterLocal.startOf('month').minus({ months: 1 });
  const offsets = [...rule.remindOffsets].sort((a, b) => b - a); // earliest reminder first

  for (let i = 0; i < 4; i++, month = month.plus({ months: 1 })) {
    const due = dueDateFor(month, rule.dueDay);
    for (const offset of offsets) {
      // Luxon resolves DST gaps/overlaps for us when setting a local wall-clock hour.
      const fire = due
        .minus({ days: offset })
        .set({ hour: rule.remindHour, minute: 0, second: 0, millisecond: 0 });
      if (fire > afterLocal) {
        return {
          fireAt: fire.toUTC().toJSDate(),
          cycle: month.toFormat('yyyy-MM'),
          offsetDays: offset,
          dueDate: due.toISODate()!,
        };
      }
    }
  }
  throw new Error('computeNextFire: no fire time found (should be unreachable)');
}

/** Due date of a given 'YYYY-MM' cycle in the user's timezone. */
export function dueDateOfCycle(cycle: string, dueDay: number, timezone: string): DateTime {
  const monthStart = DateTime.fromFormat(cycle, 'yyyy-MM', { zone: timezone });
  return dueDateFor(monthStart, dueDay);
}

export function currentCycle(now: Date, timezone: string): string {
  return DateTime.fromJSDate(now, { zone: timezone }).toFormat('yyyy-MM');
}
