// P06 phase 11: a process's schedule (FR-01.08, FR-11.19): the next time of a five-field cron in
// local time, across daylight-saving changes, and the forms it takes.
import { afterEach, describe, expect, it } from 'vitest';
import { nextTime, parseSchedule } from '../src/agents/schedule.js';

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

/** The local wall time of `date`, as `YYYY-MM-DD HH:MM`. */
function wall(date: Date | undefined): string {
  if (!date) return 'none';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

describe('the next time of a schedule (FR-01.08)', () => {
  it('works out minutes, hours, steps, ranges, lists and names in local time', () => {
    const from = new Date(2026, 11, 10, 9, 17, 30);
    expect(wall(nextTime('0 * * * *', from))).toBe('2026-12-10 10:00');
    expect(wall(nextTime('*/15 * * * *', from))).toBe('2026-12-10 09:30');
    expect(wall(nextTime('0 7 * * 1-5', from))).toBe('2026-12-11 07:00');
    // 12 December 2026 is a Saturday.
    expect(wall(nextTime('30 8 * * sat,sun', from))).toBe('2026-12-12 08:30');
    expect(wall(nextTime('0 0 1 jan *', from))).toBe('2027-01-01 00:00');
    expect(wall(nextTime('5 4 29 2 *', from))).toBe('2028-02-29 04:05');
    expect(nextTime('0 0 30 2 *', from)).toBeUndefined();
    // A time equal to `after` isn't after it.
    expect(wall(nextTime('17 9 * * *', new Date(2026, 11, 10, 9, 17)))).toBe('2026-12-11 09:17');
  });

  it('takes either day when both the day of the month and of the week are set, as cron does', () => {
    // The 15th, or any Monday: 14 December 2026 is a Monday.
    expect(wall(nextTime('0 12 15 * 1', new Date(2026, 11, 10)))).toBe('2026-12-14 12:00');
    // 7 is Sunday too.
    expect(parseSchedule('0 0 * * 7').weekdays.has(0)).toBe(true);
  });

  it('fires once at each wall time across daylight-saving changes', () => {
    process.env.TZ = 'America/New_York';
    // 8 March 2026: 02:00 jumps to 03:00. A 02:30 time comes once, at 03:30.
    const spring = nextTime('30 2 * * *', new Date(2026, 2, 8, 0, 0));
    expect(spring?.toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(wall(nextTime('30 2 * * *', spring!))).toBe('2026-03-09 02:30');
    // Hourly across the jump: 01:00, then 03:00, an hour of real time apart.
    const one = nextTime('0 * * * *', new Date(2026, 2, 8, 0, 30))!;
    const next = nextTime('0 * * * *', one)!;
    expect(next.getTime() - one.getTime()).toBe(60 * 60_000);
    // 1 November 2026: 01:00–02:00 happens twice; 01:30 fires once, the first time.
    const first = nextTime('30 1 * * *', new Date(2026, 10, 1, 0, 0))!;
    expect(first.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(wall(nextTime('30 1 * * *', first))).toBe('2026-11-02 01:30');
  });
});
