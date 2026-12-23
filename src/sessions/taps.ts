// Taps: the note that a helper's run looks odd, given back to whoever started the helper. Shared by
// `antctl wait` (a task, goal or flow run), the daemon's wait, the banner and the message typed into
// a session's terminal: who is asking, which open taps they get, when a new wait counts as letting a
// helper be, and the words of a tap. Seeing a tap is no reaction; only a wait started after it is.
import { stripVTControlCharacters } from 'node:util';
import type { Caller } from '../cli/caller.js';
import type { Io } from '../cli/context.js';
import { shortId } from '../cli/ids.js';
import type { Ledger, OddTarget, SessionRow, Tap } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { lastText, nowText, readDoing } from '../runs/doing.js';

/** What a wait is for, by full id. */
export type TapTarget = { task: string } | { goal: string } | { flowRun: string };

/** The narrowest a tap's lines are cut to. */
const WIDTH = 80;

/**
 * Who is asking: the task of a run, a run that has none, a known open session, else a plain shell.
 * A desk run's calls are yours, so it counts as the session or shell it is.
 */
export function tapCaller(caller: Caller, session?: Pick<SessionRow, 'id'>): string {
  if (caller.kind === 'run' && caller.runKind !== 'desk') {
    return caller.task === null ? `run:${caller.run}` : `task:${caller.task}`;
  }
  return session ? `session:${session.id}` : 'shell';
}

/** Whether taps are told to `by` by name: a task or a session. */
const isTarget = (by: string): by is OddTarget => /^(task|session):/.test(by);

/**
 * The open taps to give `by` now, oldest first, never one it has seen: for a task or a session
 * every tap told to it, whatever it waits for; for a shell or a run without a task those of what it
 * waits for.
 */
export async function tapsFor(ledger: Ledger, by: string, target?: TapTarget): Promise<Tap[]> {
  let taps: Tap[] = [];
  if (isTarget(by)) taps = await ledger.openTaps({ to: by });
  else if (target && 'task' in target) taps = await ledger.openTaps({ tasks: [target.task] });
  else if (target && 'goal' in target) {
    const tasks = await ledger.tasks({ goal: target.goal });
    taps = await ledger.openTaps({ tasks: tasks.map((one) => one.id) });
  } else if (target) {
    taps = (await ledger.openTaps()).filter((one) => one.flowRun === target.flowRun);
  }
  return taps.filter((tap) => !tap.seen.some((one) => one.by === by));
}

/** The open taps told to `by` that it saw before `since` and hasn't let be. */
export async function toLeave(ledger: Ledger, by: string, since: string): Promise<string[]> {
  if (!isTarget(by)) return [];
  const taps = await ledger.openTaps({ to: by });
  return taps
    .filter((tap) => tap.seen.some((one) => one.by === by && one.at < since))
    .filter((tap) => !tap.left.some((one) => one.by === by))
    .map((tap) => tap.id);
}

/** A wait started at `since` lets be the helpers whose taps `by` had seen by then. */
export async function leaveSeen(ledger: Ledger, by: string, since: string): Promise<void> {
  await ledger.recordOddLeft(await toLeave(ledger, by, since), by);
}

/** The taps the session hasn't been shown, neither as the banner nor typed into its terminal. */
export async function untoldTaps(
  ledger: Ledger,
  session: string,
  taps: readonly Tap[],
): Promise<Tap[]> {
  const ids = taps.map((tap) => tap.id);
  const [typed, shown] = await Promise.all([
    ledger.toldRows(ids, 'delivered', session),
    ledger.toldRows(ids, 'seen', session),
  ]);
  return taps.filter((tap) => !typed.has(tap.id) && !shown.has(tap.id));
}

/** Text from an agent as one line, without control characters. */
const oneLine = (text: string): string =>
  stripVTControlCharacters(text)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** How long a command ran and how it ended, at the end of a `now` or `last` text. */
const TAIL = /(?:, \d+[hms](?: \d+[ms])?)?(?: \(and \d+ more\))?(?: \(failed\))?$/;

/** `text` cut to `room` characters, keeping `tail`, its end. */
function cut(text: string, room: number, tail = ''): string {
  if ([...text].length <= room) return text;
  const head = [...text.slice(0, text.length - tail.length)];
  return `${head.slice(0, Math.max(0, room - tail.length - 1)).join('')}…${tail}`;
}

/** What the helper does now, read fresh; else what it did when the tap was made. */
async function doingOf(
  home: string,
  tap: Tap,
): Promise<{ now: string | null; last: string | null }> {
  const doing = await readDoing(home, tap.run);
  const now = doing ? nowText(doing) : tap.now;
  const last = doing ? lastText(doing) : tap.last;
  return { now: now && oneLine(now), last: last && oneLine(last) };
}

/** The lines of one tap; `wait` is the id that waiting for again, to leave the helper be, names. */
export async function tapLines(
  home: string,
  tap: Tap,
  options: { wait: string; width?: number },
): Promise<string[]> {
  const width = Math.max(WIDTH, options.width ?? WIDTH);
  const task = shortId(tap.task);
  const head = `task ${task} is running: looks odd (`;
  const out = [`${head}${cut(oneLine(tap.title), width - head.length - 1)})`];
  const { now, last } = await doingOf(home, tap);
  for (const [label, text] of [
    ['  odd:   ', oneLine(tap.why)],
    ['  now:   ', now],
    ['  last:  ', last],
  ] as const) {
    if (!text) continue;
    const tail = label === '  odd:   ' ? '' : (TAIL.exec(text)?.[0] ?? '');
    out.push(`${label}${cut(text, width - label.length, tail)}`);
  }
  out.push(`  leave it:  ${COMMAND} wait ${shortId(options.wait)}`);
  const tell = `  tell it:   ${COMMAND} message --run ${shortId(tap.run)} "<text>"`;
  const when = '(it reads this when its turn ends)';
  if (tell.length + when.length < width) out.push(`${tell} ${when}`);
  else out.push(tell, `             ${when}`);
  out.push(`  stop it:   ${COMMAND} stop ${task}, then assign again with a better brief`);
  return out;
}

/** The lines of several taps, an empty line between; `wait` defaults to each tap's own task. */
export async function tapBlocks(
  home: string,
  taps: readonly Tap[],
  options: { wait?: string; width?: number } = {},
): Promise<string[]> {
  const out: string[] = [];
  for (const tap of taps) {
    if (out.length > 0) out.push('');
    out.push(...(await tapLines(home, tap, { ...options, wait: options.wait ?? tap.task })));
  }
  return out;
}

/** The taps as `wait --json` gives them, under `odd`. */
export async function tapsJson(
  home: string,
  taps: readonly Tap[],
): Promise<Record<string, unknown>[]> {
  return Promise.all(
    taps.map(async (tap) => ({
      task: tap.task,
      shortId: shortId(tap.task),
      run: tap.run,
      title: tap.title,
      case: tap.case,
      why: tap.why,
      ...(await doingOf(home, tap)),
      at: tap.at,
    })),
  );
}

/** How wide the caller's terminal is; 80 when that isn't known. */
export function outputWidth(io: Io): number {
  const columns = Number(io.env.COLUMNS) || (io.isTerminal ? process.stdout.columns : 0);
  return columns > WIDTH ? columns : WIDTH;
}

/** The words that head the taps told to a session, which isn't a question for the owner. */
function heading(taps: readonly Tap[]): string[] {
  return new Set(taps.map((tap) => tap.task)).size === 1
    ? [
        'a helper you started looks odd. You may leave it, tell it',
        'something, or stop it and start again, without asking the owner:',
      ]
    : [
        'helpers you started look odd. You may leave each, tell it',
        'something, or stop it and start again, without asking the owner:',
      ];
}

/** The taps as the message typed into a session's terminal; `alone` when nothing comes before. */
export async function tapMessage(
  home: string,
  taps: readonly Tap[],
  alone: boolean,
): Promise<string> {
  const [first, second] = heading(taps);
  const from = alone ? `This message comes from ${COMMAND}, not from the owner.\n` : '';
  const head = `${first!.charAt(0).toUpperCase()}${first!.slice(1)}`;
  return [`[${COMMAND}] ${from}${head}`, second, '', ...(await tapBlocks(home, taps))].join('\n');
}

/** The taps as the banner a command from a session prints, on stderr. */
export async function tapBanner(
  home: string,
  taps: readonly Tap[],
  width?: number,
): Promise<string> {
  const [first, second] = heading(taps);
  const blocks = await tapBlocks(home, taps, width === undefined ? {} : { width });
  return `${[`${COMMAND}: ${first}`, second, ...blocks].join('\n')}\n`;
}
