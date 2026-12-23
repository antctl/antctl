// How a job starts, in the words of the Setup screen (P56): its schedule and events, short for the
// list and in full for its page, and its next and last time. Pure: nothing here reads or writes.
import { parseSchedule } from '../agents/schedule.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Words for the same thing at two lengths: in the list, and on its page. */
export interface TwoWays {
  short: string;
  long: string;
}

const two = (n: number): string => String(n).padStart(2, '0');
const andList = (words: string[]): string =>
  words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

/** The step of a field written as `*` + `/n`; none for any other form. */
const everyOf = (field: string): number | undefined => {
  const n = /^\*\/(\d+)$/.exec(field)?.[1];
  return n === undefined ? undefined : Number(n);
};

/** A schedule in words: `daily 07:00`, `every day at 07:00`; an unusual one as it is written. */
export function scheduleWords(cron: string): TwoWays {
  const other = { short: 'on a schedule', long: `on the schedule "${cron.trim()}"` };
  let s: ReturnType<typeof parseSchedule>;
  try {
    s = parseSchedule(cron);
  } catch {
    return other;
  }
  const [minute = '', hour = '', day = '', month = '', weekday = ''] = cron.trim().split(/\s+/);
  if (month !== '*') return other;
  const anyDate = day === '*' && weekday === '*';
  const minutes = everyOf(minute);
  if (anyDate && hour === '*' && (minutes !== undefined || minute === '*')) {
    const n = minutes ?? 1;
    return n === 1
      ? { short: 'every minute', long: 'every minute' }
      : { short: `every ${n} min`, long: `every ${n} minutes` };
  }
  if (s.minutes.length !== 1) return other;
  const at = two(s.minutes[0]!);
  const hours = everyOf(hour);
  if (anyDate && (hours !== undefined || hour === '*')) {
    const n = hours ?? 1;
    const past = at === '00' ? '' : ` at ${s.minutes[0]} past`;
    return n === 1
      ? { short: 'every hour', long: `every hour${past}` }
      : { short: `every ${n} h`, long: `every ${n} hours${past}` };
  }
  if (s.hours.length > 3) return other;
  const times = s.hours.map((h) => `${two(h)}:${at}`);
  const when = times.length === 1 ? times[0]! : `${times.length}× a day`;
  const long = (days: string): string => `${days} at ${andList(times)}`;
  if (anyDate) return { short: `daily ${when}`, long: long('every day') };
  if (day === '*') {
    const days = [...s.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    if (days.join() === '1,2,3,4,5')
      return { short: `Mon–Fri ${when}`, long: long('Monday to Friday') };
    if (days.length > 3)
      return { short: 'on a schedule', long: long(andList(days.map((d) => DAYS[d]!))) };
    const names = days.map((d) => DAYS[d]!);
    return {
      short: `${names.map((name) => name.slice(0, 3)).join(', ')} ${when}`,
      long: long(`every ${andList(names)}`),
    };
  }
  if (weekday === '*' && s.days.size === 1) {
    const [date] = s.days;
    return { short: 'monthly', long: long(`on day ${date} of every month`) };
  }
  return other;
}

const EVENTS: Readonly<Record<string, TwoWays>> = {
  'repo.commit': { short: 'on a commit', long: 'when a commit is made' },
  'task.done': { short: 'on a done task', long: 'when a task is done' },
  'task.failed': { short: 'on a failure', long: 'when a task fails' },
  'goal.done': { short: 'on a done goal', long: 'when a goal is done' },
};

export const eventWords = (type: string): TwoWays =>
  EVENTS[type] ?? { short: `on ${type}`, long: `when ${type} happens` };

/** What starts a job, from its `[when]`. */
export function startWords(when: {
  schedule?: string | undefined;
  events?: string[] | undefined;
  messages?: boolean | undefined;
}): TwoWays {
  const ways = [
    ...(when.schedule === undefined ? [] : [scheduleWords(when.schedule)]),
    ...(when.events ?? []).map(eventWords),
  ];
  const asked = { short: 'when asked', long: 'when someone asks it' };
  if (ways.length === 0)
    return when.messages === true ? asked : { short: 'never', long: 'nothing starts it' };
  const all = when.messages === true ? [...ways, asked] : ways;
  return { short: ways[0]!.short, long: all.map((one) => one.long).join(', or ') };
}

/** `today at 07:00`, `tomorrow, Wed Dec 23 at 07:00`, `Fri Dec 25 at 07:00`; local. */
export function atText(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = `${two(at.getHours())}:${two(at.getMinutes())}`;
  const noon = (d: Date): number =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime();
  const days = Math.round((noon(at) - noon(now)) / 86_400_000);
  if (days === 0) return `today at ${time}`;
  const date = `${weekdayText(at)}${at.getFullYear() === now.getFullYear() ? '' : ` ${at.getFullYear()}`}`;
  if (days === 1) return `tomorrow, ${date} at ${time}`;
  if (days === -1) return `yesterday at ${time}`;
  return `${date} at ${time}`;
}

/** `Tue Dec 29`, local. */
export const weekdayText = (at: Date): string =>
  `${DAYS[at.getDay()]!.slice(0, 3)} ${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
