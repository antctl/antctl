// A run's records in `ledger/logs/<goal>/<run>/` (ADR-0019, FR-12.19): the full log of every line
// the tool printed (`full.jsonl`, kept 30 days) and the short list of its actions (`actions.jsonl`,
// kept). Everything goes through redaction first: the secret patterns and the exact values this
// process knows, such as the run's live tokens (ADR-0012). A test task has no goal, so its runs go
// in `check/`.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { LEDGER_DIR } from '../home/home.js';
import { COMMAND } from '../name.js';
import {
  MIN_HIDDEN_LENGTH,
  SECRET_PATTERNS,
  valuePatterns,
  writtenForms,
  type HiddenValue,
  type SecretPattern,
} from '../redact/patterns.js';
import { hideCutEnd, mapStrings, redactJson, redactText } from '../redact/redact.js';
import { DoingTracker, writeDoing } from './doing.js';

/**
 * What starts each line `antctl sync --show` prints (ADR-0034 point 6): a line of the tool's
 * output holding it is kept as "session text not kept", in the full log and the action list, so a
 * session read for a sync is never copied into the colony.
 */
export const SESSION_TEXT_MARK = `[${COMMAND}:session]`;
const NOT_KEPT = 'session text not kept';

export interface RunLogOptions {
  home: string;
  /** The goal's id, or `check` for a test task. */
  goal: string;
  run: string;
}

export class RunLog {
  readonly dir: string;
  /** What the run does right now, fed with each line after redaction. */
  readonly tracker = new DoingTracker();
  private readonly secrets: { name: string; value: string }[] = [];
  private credentials: readonly HiddenValue[] = [];
  /** Every known value, in each way it can be written. */
  private known: readonly HiddenValue[] = [];
  private patterns: readonly SecretPattern[] = SECRET_PATTERNS;

  constructor(options: RunLogOptions) {
    this.dir = path.join(options.home, LEDGER_DIR, 'logs', options.goal, options.run);
    mkdirSync(this.dir, { recursive: true });
  }

  get full(): string {
    return path.join(this.dir, 'full.jsonl');
  }

  get actions(): string {
    return path.join(this.dir, 'actions.jsonl');
  }

  /** Hides `value` from here on, as `[redacted:<name>]`. */
  hide(name: string, value: string): void {
    this.secrets.push({ name, value });
    this.update();
  }

  /** Hides every known credential value from here on (ADR-0012 §6), as the ledger does. */
  hideCredentials(values: readonly HiddenValue[]): void {
    this.credentials = values;
    this.update();
  }

  private update(): void {
    this.known = writtenForms([
      ...this.secrets,
      ...this.credentials.filter(({ value }) => value.length >= MIN_HIDDEN_LENGTH),
    ]);
    this.patterns = [...valuePatterns(this.known), ...SECRET_PATTERNS];
  }

  /** `text` with every known secret hidden. */
  redact(text: string): string {
    return redactText(text, this.patterns).value;
  }

  /** One line the tool printed, with the turn it came from. */
  line(turn: number, stream: 'out' | 'err', text: string): void {
    const line = text.includes(SESSION_TEXT_MARK) ? NOT_KEPT : this.redactLine(text);
    this.append(this.full, { at: new Date().toISOString(), turn, stream, line });
    // A line that isn't kept may be a command's end, which would never be seen otherwise.
    this.track(() =>
      line === NOT_KEPT ? this.tracker.unread() : this.tracker.line(turn, stream, line),
    );
  }

  /**
   * A printed line with its secrets hidden, as printed when it holds none. A JSON line is searched
   * in its texts as they read, however they are escaped, and written again if one holds a secret.
   */
  private redactLine(text: string): string {
    try {
      const { value, redactions } = redactJson(JSON.parse(text) as unknown, this.patterns);
      // The line itself is searched too, for what is no text in it, such as a number.
      return this.redact(redactions.length > 0 ? JSON.stringify(value) : text);
    } catch {
      return this.redact(text);
    }
  }

  /** `value` with secrets hidden in every text of it, also one that is cut short. */
  private redactCut<T>(value: T): T {
    const cut = mapStrings(value, (text) => hideCutEnd(text, this.known));
    return redactJson(cut, this.patterns).value;
  }

  /** A turn ended: nothing of it is open or recent any more. Its actions are logged first. */
  turnEnded(): void {
    this.track(() => {
      this.tracker.turnEnded();
      return true;
    });
  }

  /** Writes `doing.json` when `change` says the state changed. */
  private track(change: () => boolean): void {
    try {
      if (!change()) return;
      // Hidden again: a message can arrive in pieces, and a secret in it show only once it is whole,
      // or cut short.
      writeDoing(path.join(this.dir, 'doing.json'), this.redactCut(this.tracker.doing));
    } catch {
      // The state is only for watching: a run never fails for it.
    }
  }

  /** The turn's actions, read by the adapter; returns the action as logged, redacted. */
  action(turn: number, action: Record<string, unknown>): LoggedAction {
    const kept = Object.fromEntries(
      Object.entries(action).map(([key, value]) => [
        key,
        JSON.stringify(value)?.includes(SESSION_TEXT_MARK) ? NOT_KEPT : value,
      ]),
    );
    // Adapters cut a long text before it gets here.
    const entry = { at: new Date().toISOString(), turn, ...this.redactCut(kept) } as LoggedAction;
    this.append(this.actions, entry);
    return entry;
  }

  private append(file: string, entry: Record<string, unknown>): void {
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
  }
}

/** One action as `actions.jsonl` holds it: when, its turn, and the adapter's fields. */
export interface LoggedAction {
  at: string;
  turn: number;
  kind?: string;
  text?: string;
  ok?: boolean;
  [key: string]: unknown;
}

/** Which of a run's logs: its actions, or every line the tool printed. */
export type RunLogKind = 'actions' | 'full';

/** A run's log file in the ledger. */
export function runLogFile(home: string, goal: string, run: string, kind: RunLogKind): string {
  return path.join(home, LEDGER_DIR, 'logs', goal, run, `${kind}.jsonl`);
}

/**
 * The folder under `ledger/logs/` that holds `run`'s logs (its goal, `check` or `inbox`), or none
 * while the run has written none.
 */
export function runLogGoal(home: string, run: string): string | undefined {
  const logs = path.join(home, LEDGER_DIR, 'logs');
  if (!existsSync(logs)) return undefined;
  for (const entry of readdirSync(logs, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(path.join(logs, entry.name, run))) return entry.name;
  }
  return undefined;
}

/**
 * A run's log entries from line `from` on, as stored. A line that isn't JSON (one being written)
 * is left for the next read.
 */
export function readRunLog(
  home: string,
  goal: string,
  run: string,
  kind: RunLogKind,
  from = 0,
): { entries: Record<string, unknown>[]; next: number } {
  const file = runLogFile(home, goal, run, kind);
  if (!existsSync(file)) return { entries: [], next: from };
  const lines = readFileSync(file, 'utf8').split('\n');
  const entries: Record<string, unknown>[] = [];
  let next = from;
  for (let at = from; at < lines.length; at++) {
    const line = lines[at]!;
    if (line === '') continue;
    try {
      entries.push(JSON.parse(line) as Record<string, unknown>);
      next = at + 1;
    } catch {
      break;
    }
  }
  return { entries, next };
}

/**
 * A run's actions from its log in the ledger (ADR-0019 `logs`, P07 point 0.5), from line `from` on:
 * the same in both runtimes, already redacted.
 */
export function readRunActions(
  home: string,
  goal: string,
  run: string,
  from = 0,
): { actions: LoggedAction[]; next: number } {
  const { entries, next } = readRunLog(home, goal, run, 'actions', from);
  return { actions: entries as LoggedAction[], next };
}
