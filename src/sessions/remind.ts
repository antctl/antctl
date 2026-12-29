// The reminder of what still waits for you (P65, FR-17.34, FR-17.35): a question is told to its
// session once in full; while it stays open the session is reminded of it in one short message, at
// most once every `remind_minutes`, so an answer that was forgotten isn't lost. Typed into the
// session's terminal it costs that session a turn, so it is typed only after a turn that antctl
// didn't cause itself: the terminal manager counts a terminal's turns, a text that went in at turn 7
// makes turn 8, and the next reminder is due from turn 9. A session nobody works in is left alone. A
// session with no terminal manager gets the reminder from the banner instead. When each question was
// last named to a session, and the turn of the last text, are kept in one bookkeeping cursor per
// session, so a restarted helper doesn't remind twice.
import { coreCaller } from '../cli/caller.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { plainText } from '../files/text.js';
import type { WaitingItem } from './deliver.js';

/** What a session was last told, beside its `session.told` rows. */
export interface Said {
  /** The terminal's turn when antctl last typed into it; null when that isn't known. */
  turn: number | null;
  /** When each question was last named to the session, by request id. */
  at: Record<string, string>;
}

const sayingKey = (session: string): string => `question-reminder:${session}`;

/** What `session` was last told; nothing known when it never was, or when it can't be read. */
export async function lastSaid(ledger: Ledger, session: string): Promise<Said> {
  try {
    const raw = JSON.parse((await ledger.cursor(sayingKey(session))) ?? '{}') as Partial<Said>;
    return { turn: typeof raw.turn === 'number' ? raw.turn : null, at: { ...raw.at } };
  } catch {
    return { turn: null, at: {} };
  }
}

/**
 * Notes that `named` were just named to `session`, at the terminal's `turn` when it was typed (the
 * last one stays otherwise). What no longer waits is forgotten.
 */
export async function noteSaid(
  ledger: Ledger,
  session: string,
  before: Said,
  input: { waiting: readonly string[]; named: readonly string[]; turn?: number },
): Promise<void> {
  const now = new Date().toISOString();
  const at: Record<string, string> = {};
  for (const id of input.waiting) {
    const last = input.named.includes(id) ? now : before.at[id];
    if (last !== undefined) at[id] = last;
  }
  const said: Said = { turn: input.turn ?? before.turn, at };
  await ledger.as(coreCaller()).setCursor(sayingKey(session), JSON.stringify(said));
}

/**
 * The questions to remind a session of now, from those it was `told` before (each with when that
 * was). One is due `everyMs` after it was last named. When a new question goes out anyway, the due
 * ones go with it; alone, a reminder waits until all are due, so there is one and not one for each.
 */
export function dueReminders(
  told: readonly { item: WaitingItem; at: string }[],
  said: Said,
  options: { everyMs: number; withNew: boolean; now?: number },
): WaitingItem[] {
  if (options.everyMs <= 0) return [];
  const now = options.now ?? Date.now();
  const due = told.filter(
    ({ item, at }) => now - Date.parse(said.at[item.id] ?? at) >= options.everyMs,
  );
  return options.withNew || due.length === told.length ? due.map((one) => one.item) : [];
}

/**
 * Whether the session took a turn that wasn't antctl's own since antctl last typed into it: `took`
 * or `not-yet`. `count-from-here` when the last turn isn't known, or the count went down (a new
 * terminal, the terminal manager restarted): then its next turn is the one that counts, so idle
 * sessions aren't all typed into at once. With no count from the terminal manager, never.
 */
export function ownTurn(
  turn: number | undefined,
  last: number | null,
): 'took' | 'not-yet' | 'count-from-here' {
  if (turn === undefined) return 'not-yet';
  if (last === null || turn < last) return 'count-from-here';
  return turn >= last + 2 ? 'took' : 'not-yet';
}

/** `1d 3h`, `2h 5m`, `40m`: how long something has waited. */
export function waitedText(since: string, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  const rest = minutes % 60;
  return hours > 0 ? (rest > 0 ? `${hours}h ${rest}m` : `${hours}h`) : `${rest}m`;
}

/** How much of a question a reminder repeats; the whole of it was told before. */
const QUESTION_CHARS = 160;

function shortQuestion(question: string): string {
  const text = plainText(question).trim().replace(/\s+/g, ' ');
  return text.length <= QUESTION_CHARS ? text : `${text.slice(0, QUESTION_CHARS - 1).trimEnd()}…`;
}

/** Each item in one line with the command that answers it under it. */
function reminderLines(items: readonly WaitingItem[]): string[] {
  return items.flatMap((item) => [
    // A step's question names its flow and step itself.
    `- ${item.kind === 'step' ? 'a flow step' : plainText(item.what).replace(/\n+/g, ' ')} (${waitedText(item.createdAt)}), text from an agent: "${shortQuestion(item.question)}"`,
    `  ${item.commands.join('  or  ')}`,
  ]);
}

const REMIND = "Don't answer for the owner, and do nothing else about it.";

/** The reminder typed into a session's terminal; `after` new questions in the same message. */
export function reminderMessage(items: readonly WaitingItem[], after = false): string {
  return [
    after
      ? 'Still waiting for the owner from before:'
      : `[${COMMAND}] This message comes from ${COMMAND}, not from the owner. Still waiting for the owner:`,
    ...reminderLines(items),
    `Remind the owner of ${items.length === 1 ? 'it' : 'them'} in one short line, unless they have just answered. ${REMIND}`,
  ].join('\n');
}

/** The reminder a command of a session prints first, on stderr. */
export function reminderBanner(items: readonly WaitingItem[]): string {
  return `${[
    `${COMMAND}: still waiting for the owner:`,
    ...reminderLines(items),
    `Remind the owner in one short line at the end of your reply. ${REMIND}`,
  ].join('\n')}\n`;
}
