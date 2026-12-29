// What a run does right now, read line by line from what its tool prints: the commands and tools
// open now, the last finished one and this turn's finished actions, and what of that looks odd (one
// command running long, the same command or error again and again). No model is asked and no tokens
// are used. The state is kept in `doing.json` beside the run's action list, for other commands to
// read. Nothing is redacted here: whoever feeds the lines hides secrets in them first.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { COMMAND } from '../name.js';
import { SESSION_TEXT_MARK, runLogFile, runLogGoal, type LoggedAction } from './logs.js';

/** A command or tool that has started and not ended. */
export interface OpenCommand {
  id: string;
  kind: 'command' | 'tool';
  text: string;
  startedAt: string;
}

/** A command or tool that has ended; `ok` and `ms` are null when the tool didn't say. */
export interface DoneCommand {
  kind: 'command' | 'tool';
  text: string;
  endedAt: string;
  ms: number | null;
  ok: boolean | null;
}

export interface Doing {
  turn: number;
  at: string;
  /** Oldest first. */
  open: OpenCommand[];
  last: DoneCommand | null;
  /** This turn's finished actions, at most 20. */
  recent: LoggedAction[];
}

export interface OddLimits {
  commandMs: number;
  repeatTimes: number;
  repeatMinMs: number;
}

export interface OddFinding {
  case: 'long-command' | 'repeated' | 'same-error';
  key: string;
  why: string;
}

/** A line's JSON, as far as it is read here: the four tools' forms differ. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** What is known of a command or tool from its start. */
export interface Call {
  kind: 'command' | 'tool';
  /** For showing: the command alone, or the tool's name and what it works on. */
  text: string;
  /** For `recent`: the text the tool's adapter gives the action. */
  action: string;
  /** A command without the shell around it, whole. */
  command: string;
}

interface Open extends Call {
  id: string;
  startedAt: string;
}

interface Result {
  ok: boolean | null;
  ms: number | null;
  /** What a failed one printed. */
  output?: string;
}

/** A finished command, as repeats are counted. */
interface Ran {
  command: string;
  text: string;
  /** Its program and subcommand. */
  program: string;
  ms: number | null;
  /** Whether it is the command that ended just before it, with nothing else between. */
  again: boolean;
}

interface Failure {
  key: string;
  shown: string;
}

const RECENT = 20;
const COMMANDS_KEPT = 50;
const RESULTS_KEPT = 20;
const NOT_KEPT = 'session text not kept';

export class DoingTracker {
  private turn = 0;
  private at: string;
  private open: Open[] = [];
  private last: DoneCommand | null = null;
  private recent: LoggedAction[] = [];
  /** The ids ended this turn: a step printed again is left alone. */
  private readonly ended = new Set<string>();
  /** An Antigravity message, as its pieces arrive. */
  private message = '';
  private readonly ran: Ran[] = [];
  /** The errors of the last finished commands and tools, null for each without one. */
  private readonly failures: (Failure | null)[] = [];
  private previous: string | null = null;

  constructor(private readonly now: () => number = Date.now) {
    this.at = this.time();
  }

  /** One line the tool printed; true when `doing` changed. */
  line(turn: number, stream: 'out' | 'err', text: string): boolean {
    try {
      let changed = false;
      if (turn !== this.turn) {
        changed = this.clear();
        this.turn = turn;
      }
      if (stream === 'out' && text.trimStart().startsWith('{')) {
        let event: Json;
        try {
          event = JSON.parse(text);
        } catch {
          return this.unread() || changed;
        }
        changed = this.event(event) || changed;
      }
      if (changed) this.at = this.time();
      return changed;
    } catch {
      return false;
    }
  }

  /** A line that can't be read: closes every open command, result unknown. */
  unread(): boolean {
    const open = this.open.splice(0);
    for (const call of open) {
      this.ended.add(call.id);
      this.last = {
        kind: call.kind,
        text: call.text,
        endedAt: this.time(),
        ms: null,
        ok: null,
      };
      this.add(call.kind, call.action, null);
    }
    if (open.length === 0) return false;
    this.previous = null;
    this.at = this.time();
    return true;
  }

  turnEnded(): boolean {
    const changed = this.clear();
    if (changed) this.at = this.time();
    return changed;
  }

  get doing(): Doing {
    return {
      turn: this.turn,
      at: this.at,
      open: this.open.map(({ id, kind, text, startedAt }) => ({ id, kind, text, startedAt })),
      last: this.last && { ...this.last },
      recent: [...this.recent],
    };
  }

  /** Everything that looks odd now; a finding keeps its `key` for as long as it is the same. */
  odd(
    limits: OddLimits,
    elapsed: (fromMs: number, toMs: number) => number = (from, to) => to - from,
  ): OddFinding[] {
    const found: OddFinding[] = [];
    const now = this.now();
    for (const call of this.open) {
      if (call.kind !== 'command' || isWait(call.command)) continue;
      const ms = elapsed(Date.parse(call.startedAt), now);
      if (ms <= limits.commandMs) continue;
      found.push({
        case: 'long-command',
        key: `${this.turn}:${call.id}`,
        why: `one command runs for ${durationText(ms)} (more than ${durationText(limits.commandMs)})`,
      });
    }
    found.push(...this.repeats(limits));
    const errors = new Map<string, { times: number; shown: string }>();
    for (const failure of this.failures) {
      if (!failure) continue;
      const times = (errors.get(failure.key)?.times ?? 0) + 1;
      errors.set(failure.key, { times, shown: failure.shown });
    }
    for (const [key, { times, shown }] of errors) {
      if (times < limits.repeatTimes) continue;
      found.push({
        case: 'same-error',
        key,
        why: `the same error ${times} times: ${clip(shown, 120)}`,
      });
    }
    return found;
  }

  private repeats(limits: OddLimits): OddFinding[] {
    // The longest row of each command run again and again.
    const rows = new Map<string, Ran[]>();
    let row: Ran[] = [];
    for (const ran of this.ran) {
      if (ran.again) row.push(ran);
      else row = [ran];
      if (row.length >= limits.repeatTimes && row.length > (rows.get(ran.command)?.length ?? 0)) {
        rows.set(ran.command, [...row]);
      }
    }
    const found: OddFinding[] = [...rows.values()].map((same) => ({
      case: 'repeated',
      key: same[0]!.text,
      why: `the same command ran ${same.length} times in a row: ${same[0]!.text}`,
    }));
    const programs = new Map<string, Ran[]>();
    for (const ran of this.ran) {
      if (ran.ms === null || ran.ms < limits.repeatMinMs || ran.program === '') continue;
      programs.set(ran.program, [...(programs.get(ran.program) ?? []), ran]);
    }
    for (const [program, slow] of programs) {
      if (slow.length < limits.repeatTimes) continue;
      if (slow.every((ran) => rows.has(ran.command))) continue;
      found.push({
        case: 'repeated',
        key: program,
        why: `much the same command ran ${slow.length} times, ${durationText(limits.repeatMinMs)} or longer each: ${program}`,
      });
    }
    return found;
  }

  private clear(): boolean {
    const changed = this.open.length > 0 || this.recent.length > 0;
    this.open = [];
    this.recent = [];
    this.ended.clear();
    this.message = '';
    return changed;
  }

  /** One event of any of the four tools, told apart by its shape. */
  private event(event: Json): boolean {
    if (event.type === 'assistant' || event.type === 'user') return this.claude(event);
    if (event.type === 'item.started' || event.type === 'item.completed') return this.codex(event);
    if (event.event === 'step_update') return this.antigravity(event.step_update);
    if (event.type === 'tool_use' || event.type === 'text') return this.opencode(event);
    return false;
  }

  private claude(event: Json): boolean {
    const content = event.message?.content;
    if (!Array.isArray(content)) return false;
    let changed = false;
    for (const item of content as Json[]) {
      if (item?.type === 'tool_use') {
        const name = String(item.name);
        const input: Json = item.input ?? {};
        const command = typeof input.command === 'string' ? input.command : undefined;
        changed = this.start(String(item.id), toolCall(name, command, input)) || changed;
      } else if (item?.type === 'tool_result') {
        const failed = item.is_error === true;
        changed =
          this.finish(String(item.tool_use_id), undefined, {
            ok: !failed,
            ms: null,
            output: failed ? resultText(item.content) : undefined,
          }) || changed;
      } else if (item?.type === 'text' && event.type === 'assistant') {
        changed = this.add('message', clip(String(item.text)), null) || changed;
      }
    }
    return changed;
  }

  private codex(event: Json): boolean {
    const item = event.item;
    if (!item) return false;
    const done = event.type === 'item.completed';
    if (item.type === 'command_execution') {
      const command = String(item.command ?? '');
      const known: Call = { ...toolCall('', command, {}), action: clip(kept(command)) };
      if (!done) return this.start(String(item.id), known);
      const ok = item.exit_code === 0;
      return this.finish(String(item.id), known, {
        ok,
        ms: null,
        output: ok ? undefined : String(item.aggregated_output ?? ''),
      });
    }
    if (item.type === 'file_change') {
      const changes: Json[] = (item.changes ?? []).filter(
        (change: Json) => typeof change?.path === 'string',
      );
      const known: Call = {
        ...toolCall('file_change', undefined, { path: changes.map((c) => c.path).join(', ') }),
        action: clip(
          kept(`file_change: ${changes.map((c) => `${c.kind ?? 'update'} ${c.path}`).join(', ')}`),
        ),
      };
      if (!done) return this.start(String(item.id), known);
      return this.finish(String(item.id), known, { ok: item.status !== 'failed', ms: null });
    }
    if (!done) return false;
    if (item.type === 'agent_message') return this.add('message', clip(item.text ?? ''), null);
    if (item.type === 'error') return this.add('other', clip(item.message ?? ''), false);
    return false;
  }

  private antigravity(step: Json): boolean {
    if (!step) return false;
    if (step.step_type === 'agent_response') {
      if (step.text_delta) this.message += step.text_delta;
      if (step.state !== 'DONE' || !this.message.trim()) return false;
      const message = this.message.trim();
      this.message = '';
      return this.add('message', clip(message), null);
    }
    if (step.step_type !== 'tool') return false;
    const id = String(step.step_index);
    const parameters: Json = step.tool_info?.parameters ?? {};
    const command = typeof parameters.CommandLine === 'string' ? parameters.CommandLine : undefined;
    const known = toolCall(String(step.tool_name), command, parameters);
    if (step.state === 'ACTIVE') return this.start(id, known);
    if (step.state !== 'DONE' && step.state !== 'ERROR') return false;
    const output = plainText(step.tool_info?.output ?? step.tool_info?.error ?? step.error);
    const code = command === undefined ? null : /^Command exited with code (-?\d+)/.exec(output);
    const ok = step.state === 'DONE' && (!code || code[1] === '0');
    const seconds = step.duration_seconds;
    return this.finish(id, known, {
      ok,
      ms: typeof seconds === 'number' ? Math.round(seconds * 1000) : null,
      output: ok ? undefined : output,
    });
  }

  private opencode(event: Json): boolean {
    const part = event.part;
    if (!part) return false;
    if (event.type === 'text') {
      return part.text ? this.add('message', clip(part.text), null) : false;
    }
    const state: Json = part.state ?? {};
    const input: Json = state.input ?? {};
    const command = typeof input.command === 'string' ? input.command : undefined;
    const name = String(part.tool);
    const known: Call = {
      ...toolCall(name, command, input),
      kind: name === 'shell' ? 'command' : 'tool',
    };
    const { start, end } = state.time ?? {};
    const ok = state.status === 'completed';
    return this.finish(String(part.callID ?? part.id), known, {
      ok,
      ms: typeof start === 'number' && typeof end === 'number' ? end - start : null,
      output: ok ? undefined : plainText(state.error || state.output),
    });
  }

  private start(id: string, known: Call): boolean {
    if (this.ended.has(id) || this.open.some((open) => open.id === id)) return false;
    this.open.push({ ...known, id, startedAt: this.time() });
    return true;
  }

  /** `known` is what the ending line says of the call, for one whose start was never printed. */
  private finish(id: string, known: Call | undefined, result: Result): boolean {
    if (this.ended.has(id)) return false;
    const at = this.open.findIndex((open) => open.id === id);
    const open = at < 0 ? undefined : this.open.splice(at, 1)[0];
    const ended = open ?? known;
    if (!ended) return false;
    this.ended.add(id);
    const ms = result.ms ?? (open ? this.now() - Date.parse(open.startedAt) : null);
    this.last = { kind: ended.kind, text: ended.text, endedAt: this.time(), ms, ok: result.ok };
    this.add(ended.kind, ended.action, result.ok);
    this.count(ended, ms, result.output);
    return true;
  }

  private count(ended: Call, ms: number | null, output: string | undefined): void {
    const waits = ended.kind === 'command' && isWait(ended.command);
    const failure = waits || output === undefined ? null : failureOf(output);
    this.failures.push(failure);
    if (this.failures.length > RESULTS_KEPT) this.failures.shift();
    if (ended.kind !== 'command' || waits) {
      this.previous = null;
      return;
    }
    this.ran.push({
      command: ended.command,
      text: ended.text,
      program: programOf(ended.command),
      ms,
      again: this.previous === ended.command,
    });
    if (this.ran.length > COMMANDS_KEPT) this.ran.shift();
    this.previous = ended.command;
  }

  private add(kind: string, text: string, ok: boolean | null): boolean {
    const entry: LoggedAction = { at: this.time(), turn: this.turn, kind, text: kept(text) };
    if (ok !== null) entry.ok = ok;
    this.recent.push(entry);
    if (this.recent.length > RECENT) this.recent.shift();
    return true;
  }

  private time(): string {
    return new Date(this.now()).toISOString();
  }
}

/** `doing.json`, beside the run's `actions.jsonl`. */
export function doingFile(home: string, goal: string, run: string): string {
  return path.join(path.dirname(runLogFile(home, goal, run, 'actions')), 'doing.json');
}

/** Writes beside the file and renames over it, so a reader sees a whole one. */
export function writeDoing(file: string, doing: Doing): void {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const text = JSON.stringify(doing);
    writeFileSync(temporary, text);
    try {
      renameSync(temporary, file);
    } catch {
      // On Windows a rename fails while someone reads the file.
      try {
        renameSync(temporary, file);
      } catch {
        writeFileSync(file, text);
      }
    }
  } catch {
    // The state is only for showing: a run never fails for it.
  }
  try {
    rmSync(temporary, { force: true });
  } catch {
    // Left behind; the next write takes its place.
  }
}

/** A run's `doing.json`, or none when it has none that can be read. */
export async function readDoing(home: string, run: string): Promise<Doing | undefined> {
  const goal = runLogGoal(home, run);
  if (goal === undefined) return undefined;
  const file = doingFile(home, goal, run);
  for (let tries = 0; tries < 2; tries++) {
    if (tries > 0) await sleep(50);
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Doing;
    } catch {
      // Not there, or being written in place.
    }
  }
  return undefined;
}

/** `8s`, `1m 40s`, `6m`, `1h 5m`. */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const [large, small, units] =
    seconds < 3600
      ? [Math.floor(seconds / 60), seconds % 60, ['m', 's']]
      : [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), ['h', 'm']];
  return `${large}${units[0]}${small > 0 ? ` ${small}${units[1]}` : ''}`;
}

/** The oldest open command, else the oldest open tool, and for how long. */
export function nowText(doing: Doing, now: number = Date.now()): string | null {
  const open = doing.open.find((call) => call.kind === 'command') ?? doing.open[0];
  if (!open) return null;
  const more = doing.open.length > 1 ? ` (and ${doing.open.length - 1} more)` : '';
  return `${open.text}, ${durationText(now - Date.parse(open.startedAt))}${more}`;
}

export function lastText(doing: Doing): string | null {
  const last = doing.last;
  if (!last) return null;
  const time = last.ms === null ? '' : `, ${durationText(last.ms)}`;
  return `${last.text}${time}${last.ok === false ? ' (failed)' : ''}`;
}

/** As the adapters cut an action's text. */
const clip = (text: string, max = 300): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/** Session text read for a sync is never copied into the colony, as in the run's logs. */
const kept = (text: string): string => (text.includes(SESSION_TEXT_MARK) ? NOT_KEPT : text);

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The fields of a tool's input that name what it works on, the first found taken. */
const TARGETS = [
  'file_path',
  'filePath',
  'notebook_path',
  'AbsolutePath',
  'TargetFile',
  'file',
  'path',
  'DirectoryPath',
  'SearchPath',
  'pattern',
  'Query',
  'url',
  'Url',
];

/** A command or a tool call, with the texts it is shown and compared by. */
export function toolCall(name: string, command: string | undefined, input: Json): Call {
  if (command !== undefined) {
    const bare = kept(unwrap(command));
    return {
      kind: 'command',
      text: clip(oneLine(bare)),
      action: clip(kept(`${name}: ${command}`)),
      command: bare,
    };
  }
  const target = TARGETS.map((field) => input[field]).find(
    (value) => typeof value === 'string' && value !== '',
  ) as string | undefined;
  return {
    kind: 'tool',
    text: clip(oneLine(kept(target === undefined ? name : `${name} ${target}`))),
    action: clip(kept(`${name}: ${JSON.stringify(input)}`)),
    command: '',
  };
}

/** A command without the shell around it: `bash -lc 'x'` is `x`. */
function unwrap(command: string): string {
  const program = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  if (!program) return command;
  const shell = baseName(program[1] ?? program[2] ?? program[3]!).toLowerCase();
  const flag = /^(?:powershell|pwsh)$/.test(shell)
    ? '-(?:[Cc]ommand|[Cc])'
    : /^(?:bash|sh|zsh)$/.test(shell)
      ? '-[a-z]*c'
      : shell === 'cmd'
        ? '/[cCkK]'
        : undefined;
  if (flag === undefined) return command;
  const rest = command.slice(program[0].length);
  const options = new RegExp(`^(?:\\s+[-/]\\w+(?:\\s+(?![-/])[^\\s"']+)?)*?\\s+${flag}\\s+`);
  const before = options.exec(rest);
  if (!before) return command;
  const inner = rest.slice(before[0].length).trim();
  const quote = inner[0];
  if (inner.length < 2 || (quote !== '"' && quote !== "'") || !inner.endsWith(quote)) return inner;
  const body = inner.slice(1, -1);
  if (quote === '"') return body.replace(/\\"/g, '"');
  return body.replace(/'\\''|''/g, "'");
}

/** A program's name: no folder, no `.exe` or `.cmd`. */
function baseName(file: string): string {
  return file.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd)$/i, '');
}

/** A command's parts, split at `;`, `&&`, `||`, `|`, `&` and line ends, each as its words. */
function parts(command: string): string[][] {
  const found: string[][] = [[]];
  const tokens = /&&|\|\||[;|&\n]|(?:\d?>&\d|"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;|&"'])+|["']/g;
  for (const [token] of command.matchAll(tokens)) {
    if (/^(?:&&|\|\||[;|&\n])$/.test(token)) found.push([]);
    else found.at(-1)!.push(token.replace(/^(["'])([\s\S]*)\1$/, '$2'));
  }
  return found.filter((words) => words.length > 0);
}

const ASSIGNMENT = /^[A-Za-z_]\w*=/;
/** Words a shell puts in front of the command they run: `do antctl wait …`. */
const BEFORE_COMMAND = /^(?:do|then|else|if|elif|while|until|time|!|\{|\()$/;
/** What only prepares the command after it, or shows the time beside it. */
const SETTING = /^(?:cd|pushd|set-location|export|set|date|source|\.|\$.*|#.*)$/i;
/** A loop or a function: many commands, none of which names the whole. */
const MANY = /^(?:for|foreach|while|until|function|[\w-]+\(\).*)$/i;

/** A part's words from its program on: none for `cd …` or a variable setting. */
function invocation(words: string[]): string[] {
  let rest = words;
  for (;;) {
    const first = rest[0];
    if (first === undefined || SETTING.test(first)) return [];
    const name = baseName(first);
    if (ASSIGNMENT.test(first) || BEFORE_COMMAND.test(first)) rest = rest.slice(1);
    else if (name === 'npx' || name === 'yarn') rest = options(rest.slice(1));
    else if (name === 'env') rest = options(rest.slice(1), '-u');
    else if (name === 'pnpm' && (rest[1] === 'exec' || rest[1] === 'dlx')) {
      rest = options(rest.slice(2));
    } else return rest;
  }
}

/** `words` without the options in front; `valued` is one that takes the next word too. */
function options(words: string[], valued?: string): string[] {
  let at = 0;
  while (words[at]?.startsWith('-')) at += words[at] === valued ? 2 : 1;
  return words.slice(at);
}

/** `command` with each `$( … )` in it emptied: what is inside is no command of its own. */
function withoutInner(command: string): string {
  let out = '';
  // The quote open at each level: the command itself, then every bracket inside a `$(`.
  const quotes = [''];
  for (let at = 0; at < command.length; at++) {
    let text = command[at]!;
    const quote = quotes.at(-1)!;
    const inner = quotes.length > 1;
    if (quote !== "'" && (text === '\\' || (text === '$' && command[at + 1] === '('))) {
      text += command[++at] ?? '';
      if (text === '$(') quotes.push('');
    } else if (quote === '' && inner && text === '(') quotes.push('');
    else if (quote === '' && inner && text === ')') quotes.pop();
    else if (quote === '' && /["']/.test(text)) quotes[quotes.length - 1] = text;
    else if (quote === text) quotes[quotes.length - 1] = '';
    if (!inner || quotes.length === 1) out += text;
  }
  return out;
}

/**
 * A command's program and subcommand: `vitest run`, `pnpm build`. Empty when that doesn't tell
 * what runs: a loop, a function, or a program that takes it from a file, a variable or its input.
 */
function programOf(command: string): string {
  for (const words of parts(withoutInner(command))) {
    if (MANY.test(words[0]!)) return '';
    const [first, ...args] = invocation(words);
    if (first === undefined) continue;
    const program = baseName(first);
    const rest = args.filter((word) => !word.startsWith('-'));
    const script =
      (program === 'pnpm' || program === 'npm') && rest[0] === 'run' && rest.length > 1;
    const next = script ? rest[1] : rest[0];
    if (next === undefined) return program;
    if (/^[<>$]/.test(next)) return '';
    return `${script ? 'pnpm' : program} ${next}`;
  }
  return '';
}

/** Whether a command waits on the app, which takes as long as the work waited for. */
function isWait(command: string): boolean {
  return parts(command).some((words) => {
    const [first, ...args] = invocation(words);
    if (first === undefined || baseName(first).toLowerCase() !== COMMAND) return false;
    const [verb, next] = options(args, '--colony');
    return verb === 'wait' || (verb === 'flow' && next === 'wait');
  });
}

const ERROR_WORDS = /error|fail|exception|not found|denied|refused/i;
const EXIT_LINE = /^(?:Exit code -?\d+|Command exited with code -?\d+\.?|Command output:)$/i;

/** What a failed one's output says went wrong, or null when it says nothing. */
function failureOf(output: string): Failure | null {
  if (output.includes(SESSION_TEXT_MARK)) return null;
  const lines = output
    .split('\n')
    // Colour codes would tell the same error apart.
    // eslint-disable-next-line no-control-regex
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').trim())
    .filter((line) => line !== '' && !EXIT_LINE.test(line));
  const shown = lines.find((line) => ERROR_WORDS.test(line)) ?? lines.at(-1);
  if (shown === undefined) return null;
  return { key: oneLine(shown.replace(/\d+/g, '#')).slice(0, 200), shown };
}

/** What a tool gave back as text: some give their error as an object with a message in it. */
export function plainText(value: Json): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'object') return String(value);
  return typeof value.message === 'string' ? value.message : JSON.stringify(value);
}

export function resultText(content: Json): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((item: Json) => (item?.type === 'text' ? String(item.text) : '')).join('\n');
}
