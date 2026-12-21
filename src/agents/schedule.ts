// A process's schedule (P05 point 0.5, FR-01.08): five-field cron in local time, minute, hour, day
// of the month, month and day of the week: its form checked, and its next time worked out for the
// daemon (P06 phase 11).

interface Field {
  name: string;
  min: number;
  max: number;
  /** Names allowed for values, lowercase, from `min`. */
  names?: readonly string[];
}

const FIELDS: readonly Field[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of the month', min: 1, max: 31 },
  {
    name: 'month',
    min: 1,
    max: 12,
    names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'],
  },
  // 0 and 7 are both Sunday.
  {
    name: 'day of the week',
    min: 0,
    max: 7,
    names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
  },
];

/** A value of `field`: a number in its range, or one of its names. */
function value(text: string, field: Field): number | undefined {
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n >= field.min && n <= field.max ? n : undefined;
  }
  const at = field.names?.indexOf(text.toLowerCase()) ?? -1;
  return at < 0 ? undefined : field.min + at;
}

/** Why one comma-separated item of `field` is wrong, or undefined. */
function itemProblem(item: string, field: Field): string | undefined {
  const [range, step, extra] = item.split('/');
  if (extra !== undefined || range === undefined || range === '')
    return `"${item}" isn't a ${field.name}`;
  if (step !== undefined && !/^[1-9]\d*$/.test(step)) {
    return `"${item}" has a bad step: it's a whole number from 1`;
  }
  if (range === '*') return undefined;
  const [from, to, more] = range.split('-');
  if (more !== undefined) return `"${item}" isn't a ${field.name}`;
  const start = value(from ?? '', field);
  if (start === undefined) {
    return `"${from}" isn't a ${field.name} (${field.min} to ${field.max}${field.names ? ', or a name' : ''})`;
  }
  if (to === undefined) {
    return step === undefined ? undefined : `"${item}" has a step without a range`;
  }
  const end = value(to, field);
  if (end === undefined) {
    return `"${to}" isn't a ${field.name} (${field.min} to ${field.max}${field.names ? ', or a name' : ''})`;
  }
  return end < start ? `"${range}" runs backwards` : undefined;
}

/**
 * Why `text` isn't a five-field cron schedule, or undefined when it is. Each field is `*`, a value,
 * a range `a-b`, any of them with a step `/n`, or a comma-separated list of those; months and days
 * of the week may be named (`jan`, `mon`).
 */
export function scheduleProblem(text: string): string | undefined {
  if (typeof text !== 'string') return 'a schedule is text, e.g. "0 7 * * 1-5"';
  const parts = text.trim().split(/\s+/);
  if (parts.length !== FIELDS.length || parts[0] === '') {
    return `a schedule has ${FIELDS.length} fields (minute, hour, day of the month, month, day of the week), e.g. "0 7 * * 1-5"`;
  }
  for (const [i, part] of parts.entries()) {
    const field = FIELDS[i]!;
    for (const item of part.split(',')) {
      const problem = itemProblem(item, field);
      if (problem) return `${field.name}: ${problem}`;
    }
  }
  return undefined;
}

/** A schedule's fields as sets of the values they allow. */
export interface ParsedSchedule {
  minutes: number[];
  hours: number[];
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** Whether the day of the month or the day of the week is `*` (then both must match). */
  anyDay: boolean;
}

/** The values one field allows. */
function expand(part: string, field: Field): Set<number> {
  const out = new Set<number>();
  for (const item of part.split(',')) {
    const [range = '*', stepText] = item.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    let from = field.min;
    let to = field.max;
    if (range !== '*') {
      const [start, end] = range.split('-');
      from = value(start ?? '', field)!;
      to = end === undefined ? (stepText === undefined ? from : field.max) : value(end, field)!;
    }
    for (let n = from; n <= to; n += step) out.add(n);
  }
  return out;
}

/** Parses a five-field schedule; throws with why when it isn't one (`scheduleProblem`). */
export function parseSchedule(text: string): ParsedSchedule {
  const problem = scheduleProblem(text);
  if (problem) throw new Error(problem);
  const parts = text.trim().split(/\s+/);
  const sets = parts.map((part, i) => expand(part, FIELDS[i]!));
  const weekdays = new Set([...sets[4]!].map((day) => day % 7));
  return {
    minutes: [...sets[0]!].sort((a, b) => a - b),
    hours: [...sets[1]!].sort((a, b) => a - b),
    days: sets[2]!,
    months: sets[3]!,
    weekdays,
    anyDay: parts[2]!.startsWith('*') || parts[4]!.startsWith('*'),
  };
}

/** The days a schedule's next time is looked for in, at most. */
const SEARCH_DAYS = 366 * 8;

/**
 * The schedule's first time after `after`, in local time (FR-01.08, P06 phase 11), or undefined
 * when there's none within eight years (e.g. 30 February). Wall-clock times: a time a
 * daylight-saving change skips comes once, as late as the jump (02:30 at 03:30), and a time that
 * happens twice comes once, the first time. When both the day of the month and the day of the week are
 * restricted, either one matching is enough, as in cron.
 */
export function nextTime(schedule: string | ParsedSchedule, after: Date): Date | undefined {
  const s = typeof schedule === 'string' ? parseSchedule(schedule) : schedule;
  const start = after.getTime();
  const base = new Date(after.getFullYear(), after.getMonth(), after.getDate(), 12);
  for (let offset = 0; offset <= SEARCH_DAYS; offset++) {
    // Noon, so a change of offset at midnight never moves the day.
    const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, 12);
    const [y, m, d] = [day.getFullYear(), day.getMonth(), day.getDate()];
    if (!s.months.has(m + 1)) continue;
    const dom = s.days.has(d);
    const dow = s.weekdays.has(day.getDay());
    if (s.anyDay ? !(dom && dow) : !(dom || dow)) continue;
    for (const hour of s.hours) {
      for (const minute of s.minutes) {
        const at = new Date(y, m, d, hour, minute, 0, 0);
        if (at.getTime() > start) return at;
      }
    }
  }
  return undefined;
}
