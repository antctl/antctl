// The local pipe's requests and replies (ADR-0012, ADR-0020): one JSON object per line, one request
// per connection, each with the interface version `v`. A request carries the caller's run token, and
// the serving process answers only a live token of a run it started; a call without a token from
// inside a run's process tree carries the run's id and its own pid instead, and the serving process
// answers only when that pid's parents hold the run's current agent process (P05 point 0.3). The pipe has a random name, so
// two serving processes never compete for one and a name can't be taken in advance.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as v from 'valibot';
import { PIPE_PREFIX } from '../name.js';
import { MAX_MESSAGE_BYTES, MAX_REPLY_BYTES, PIPE_INTERFACE } from './raw.js';

// The version and the limits live in `raw.ts`, which the thin client reads without valibot.
export { MAX_MESSAGE_BYTES, MAX_REPLY_BYTES, PIPE_INTERFACE };

const field = v.optional(v.string());

const ReportFieldsSchema = v.object({
  status: field,
  summary: field,
  outputs: field,
  unsure: field,
  next: field,
  waits_for: field,
  to: field,
  /** A flow step's answer and question (`report --answer`, `--ask`, P26 point 6). */
  answer: field,
  ask: field,
});

/**
 * caller → pipe: hand in the calling run's report, fields as given (checked by the server), with
 * the run's token, or from inside its process tree with its id and the caller's pid.
 */
export const ReportRequestSchema = v.union([
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('report'),
    token: v.string(),
    fields: ReportFieldsSchema,
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('report'),
    run: v.string(),
    pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
    fields: ReportFieldsSchema,
  }),
]);
export type ReportRequest = v.InferOutput<typeof ReportRequestSchema>;

/**
 * caller → pipe: raise a request for the calling run (FR-10.18, P06 point 0.11), addressed to `to`,
 * with the run's token or from inside its process tree; the run's turn ends on it.
 */
export const RaiseRequestSchema = v.union([
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('request'),
    token: v.string(),
    /** None: the agent that started the asker (P38 point 3). */
    to: v.optional(v.string()),
    question: v.string(),
    /** A sync's proposals (ADR-0034 point 9), checked by the ledger. */
    proposals: v.optional(v.unknown()),
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('request'),
    run: v.string(),
    pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
    to: v.optional(v.string()),
    question: v.string(),
    /** A sync's proposals (ADR-0034 point 9), checked by the ledger. */
    proposals: v.optional(v.unknown()),
  }),
]);
export type RaiseRequest = v.InferOutput<typeof RaiseRequestSchema>;

const mergeFields = {
  target: v.string(),
  commit: v.optional(v.string()),
  rules: v.optional(v.string()),
};

/**
 * caller → pipe: `antctl merge` for the calling run (FR-06.13, P08 point 0.12): the serving
 * process checks the run's agent may merge, and merges under the repository's merge lease.
 */
export const MergeCallSchema = v.union([
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('merge'),
    token: v.string(),
    ...mergeFields,
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('merge'),
    run: v.string(),
    pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
    ...mergeFields,
  }),
]);
export type MergeCall = v.InferOutput<typeof MergeCallSchema>;

/**
 * caller → the daemon's pipe: a command wrote something the daemon acts on, so it should act now
 * (P06 point 0.21). It carries nothing and changes nothing, so it needs no token.
 */
export const PokeSchema = v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('poke') });
export type Poke = v.InferOutput<typeof PokeSchema>;

/**
 * caller → the daemon's pipe: `antctl daemon stop` (FR-11.31). The command writes who asked
 * (`daemon.stop-asked`) first; the daemon answers, then stops as Ctrl+C stops it. Any other pipe
 * refuses it.
 */
export const StopSchema = v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('stop') });
export type Stop = v.InferOutput<typeof StopSchema>;

/**
 * caller → the daemon's pipe: is it there, and which build is it (P25). The thin client and the
 * liveness check send it; the reply is `pong`.
 */
export const PingSchema = v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('ping') });
export type Ping = v.InferOutput<typeof PingSchema>;

/**
 * caller → the daemon's pipe: run a read command in the daemon (P25), with the caller's folder,
 * environment and terminal. `token` is the calling run's, if it has one. `build` is the caller's
 * build id; a daemon of another build answers `fallback`. The daemon never runs a command that
 * isn't a read.
 */
export const CommandCallSchema = v.object({
  v: v.literal(PIPE_INTERFACE),
  type: v.literal('command'),
  argv: v.array(v.string()),
  cwd: v.string(),
  env: v.record(v.string(), v.string()),
  tty: v.object({
    stdout: v.boolean(),
    stderr: v.boolean(),
    columns: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  }),
  token: v.optional(v.string()),
  build: v.string(),
});
export type CommandCall = v.InferOutput<typeof CommandCallSchema>;

/**
 * caller → the daemon's pipe: `antctl wait` as a subscription (P25 point 5). It's answered when
 * `target` (a task or goal, by 6 or more characters of its id's end) is settled, or after
 * `timeoutMs` (0: no limit). `until` `final` waits for the target's end only; the default also
 * ends when a task needs someone.
 */
export const WaitCallSchema = v.object({
  v: v.literal(PIPE_INTERFACE),
  type: v.literal('wait'),
  target: v.string(),
  until: v.optional(v.picklist(['settled', 'final'])),
  timeoutMs: v.pipe(v.number(), v.minValue(0)),
  token: v.optional(v.string()),
  build: v.string(),
});
export type WaitCall = v.InferOutput<typeof WaitCallSchema>;

/** Anything a caller sends on the pipe. */
export const CallSchema = v.union([
  ReportRequestSchema,
  RaiseRequestSchema,
  MergeCallSchema,
  PokeSchema,
  StopSchema,
  PingSchema,
  CommandCallSchema,
  WaitCallSchema,
]);
export type Call = v.InferOutput<typeof CallSchema>;

/** pipe → caller: recorded, or refused with why (and each problem of an invalid report). */
export const PipeReplySchema = v.variant('ok', [
  v.object({
    v: v.literal(PIPE_INTERFACE),
    ok: v.literal(true),
    /** The calling run; none for a poke. */
    run: v.optional(v.string()),
    /** A report's task and status; a request's id. */
    task: v.optional(v.string()),
    status: v.optional(v.string()),
    request: v.optional(v.string()),
    /** What a merge did, in a line, and the commit handed in and the one the main branch is at. */
    text: v.optional(v.string()),
    commit: v.optional(v.string()),
    mergedAs: v.optional(v.string()),
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    ok: v.literal(false),
    refused: v.string(),
    problems: v.optional(v.array(v.string())),
  }),
]);
export type PipeReply = v.InferOutput<typeof PipeReplySchema>;

/**
 * daemon → caller: the answers to `ping`, `command` and `wait` (P25), each with `ok: true`. A
 * `fallback` says why the caller is to do the work itself; any other reply to these calls (a
 * refusal, nothing at all) means the same.
 */
export const DaemonReplySchema = v.variant('type', [
  v.object({
    v: v.literal(PIPE_INTERFACE),
    ok: v.literal(true),
    type: v.literal('command'),
    stdout: v.string(),
    stderr: v.string(),
    exitCode: v.pipe(v.number(), v.integer()),
    /** The call's folder may still be offered its first sync (`sync/offer.ts`). */
    offer: v.optional(v.boolean()),
    /** A question waits for the owner, so the caller's session may have to be told (`cli/banner.ts`). */
    waits: v.optional(v.boolean()),
    /** The check-up has suggestions, so the caller's session may be told (`checkup/session.ts`). */
    checkup: v.optional(v.boolean()),
  }),
  /**
   * The settled target: `result` is its task's or goal's result, `outcome` how it ended. With
   * `looks-odd` it isn't settled, and `odd` holds the taps the wait ended for.
   */
  v.object({
    v: v.literal(PIPE_INTERFACE),
    ok: v.literal(true),
    type: v.literal('wait'),
    kind: v.picklist(['task', 'goal']),
    result: v.unknown(),
    outcome: v.string(),
    odd: v.optional(v.array(v.unknown())),
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    ok: v.literal(true),
    type: v.literal('pong'),
    build: v.string(),
    pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    ok: v.literal(true),
    type: v.literal('fallback'),
    why: v.string(),
  }),
]);
export type DaemonReply = v.InferOutput<typeof DaemonReplySchema>;

export interface PipeAddress {
  /** What runs get in their environment. */
  address: string;
  /** The folder only you can open that holds the socket (off Windows); removed with the pipe. */
  dir?: string;
}

/**
 * A new pipe address: a named pipe on Windows (its default access list lets no other user send on
 * it), a socket in a new 0700 folder elsewhere (`$XDG_RUNTIME_DIR`, or the temp folder).
 */
export function newPipeAddress(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): PipeAddress {
  if (platform === 'win32') {
    return { address: `\\\\.\\pipe\\${PIPE_PREFIX}-${randomBytes(12).toString('hex')}` };
  }
  const dir = mkdtempSync(path.join(env.XDG_RUNTIME_DIR || tmpdir(), `${PIPE_PREFIX}-`));
  chmodSync(dir, 0o700);
  return { address: path.join(dir, 'pipe'), dir };
}

/**
 * A launcher's messages on the pipe (ADR-0020, FR-11.28; P06 point 0.13): one JSON object per line
 * on a connection that lasts the run's life, each with the interface version. The launcher says
 * `hello` with its one-time handle, then for each turn `started` (the agent's pid and start time),
 * each output `line` and `exited`. The serving process answers `welcome` (or refuses), and sends
 * `turn`, `stop` (the turn's tree), `ping` (the heartbeat) and `end`.
 */
export const LAUNCHER_LINE_BYTES = 64 * 1024 * 1024;

const turnNumber = v.pipe(v.number(), v.integer(), v.minValue(1));
const pid = v.pipe(v.number(), v.integer(), v.minValue(1));

export const LauncherSaysSchema = v.variant('type', [
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('hello'),
    handle: v.string(),
    pid,
    startedAt: v.number(),
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('started'),
    turn: turnNumber,
    pid,
    startedAt: v.number(),
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('line'),
    turn: turnNumber,
    stream: v.picklist(['out', 'err']),
    line: v.string(),
  }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('exited'),
    turn: turnNumber,
    code: v.nullable(v.number()),
    signal: v.nullable(v.string()),
    timedOut: v.boolean(),
    silent: v.boolean(),
    error: v.optional(v.string()),
    ms: v.number(),
  }),
  /** `take` was typed into the launcher's terminal (P07 point 0.8): the run is to be taken over. */
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('take') }),
]);
export type LauncherSays = v.InferOutput<typeof LauncherSaysSchema>;

/** The states a launcher in a terminal reports with OSC 7501 (P07 point 0.5). */
export const SHOWN_STATES = ['working', 'idle', 'done', 'error'] as const;
export type ShownState = (typeof SHOWN_STATES)[number];

export const ServerSaysSchema = v.variant('type', [
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('welcome'),
    run: v.string(),
    /** No heartbeat for this long, in awake time, and the launcher ends its agent and exits. */
    heartbeatTimeoutMs: v.pipe(v.number(), v.minValue(1)),
  }),
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('refused'), why: v.string() }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('turn'),
    turn: turnNumber,
    program: v.string(),
    args: v.array(v.string()),
    env: v.record(v.string(), v.string()),
    cwd: v.string(),
    stdin: v.string(),
    timeoutMs: v.pipe(v.number(), v.minValue(1)),
    startTimeoutMs: v.pipe(v.number(), v.minValue(1)),
    /** The tool's interactive mode attached to the launcher's terminal (a desk, P11 point 0.4). */
    attached: v.optional(v.boolean()),
    /**
     * Text the launcher prints to its terminal before an attached turn's tool starts: a desk's
     * "since you last looked" in the daemon's terminal (ADR-0020, P12 phase 2).
     */
    print: v.optional(v.string()),
  }),
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('stop'), turn: turnNumber }),
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('ping') }),
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('end') }),
  /**
   * Lines for a launcher in a terminal to print, already rendered and redacted, and the state it
   * reports to the terminal manager (P07 point 0.5).
   */
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('show'),
    lines: v.array(v.string()),
    status: v.optional(v.picklist(SHOWN_STATES)),
  }),
  /**
   * The run is over and its terminal is yours (P07 point 0.8): the launcher closes its pipe, prints
   * `before`, starts `command` (the tool's own interactive mode on the run's session) attached to
   * the terminal when there is one, prints `after` once it exits, and exits.
   */
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('takeover'),
    command: v.optional(
      v.object({
        program: v.string(),
        args: v.array(v.string()),
        env: v.record(v.string(), v.string()),
        cwd: v.string(),
      }),
    ),
    before: v.array(v.string()),
    after: v.array(v.string()),
  }),
]);
export type ServerSays = v.InferOutput<typeof ServerSaysSchema>;

/** Splits a socket's text into lines as chunks arrive. */
export class LineReader {
  private rest = '';
  constructor(
    private readonly emit: (line: string) => void,
    private readonly max: number = LAUNCHER_LINE_BYTES,
  ) {}
  /** False when a line grew past the limit. */
  push(chunk: string): boolean {
    const parts = (this.rest + chunk).split('\n');
    this.rest = parts.pop() ?? '';
    if (this.rest.length > this.max) return false;
    for (const part of parts) this.emit(part);
    return true;
  }
}

/**
 * A console's messages on the pipe (ADR-0032 point 2; P12 phase 1): one JSON object per line, each
 * with the interface version, on the daemon's pipe. A console's first line is `terminals` (the
 * list, answered once) or `attach` (a terminal and the console's size), with its run token if it
 * has one and its pid, from which the daemon tells whether it's inside a run. An attached console
 * then sends `input`, `resize` and `detach`. */
const terminalSize = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000));
const consoleCaller = { token: v.optional(v.string()), pid };

export const ConsoleCallSchema = v.variant('type', [
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('terminals'), ...consoleCaller }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('attach'),
    terminal: v.string(),
    cols: terminalSize,
    rows: terminalSize,
    ...consoleCaller,
  }),
]);
export type ConsoleCall = v.InferOutput<typeof ConsoleCallSchema>;

export const ConsoleSaysSchema = v.variant('type', [
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('input'), data: v.string() }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('resize'),
    cols: terminalSize,
    rows: terminalSize,
  }),
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('detach') }),
]);
export type ConsoleSays = v.InferOutput<typeof ConsoleSaysSchema>;

/** What a caller may do with a terminal: type into it, watch it, or neither. */
export const TERMINAL_ACCESS = ['type', 'watch', 'none'] as const;
export type TerminalAccess = (typeof TERMINAL_ACCESS)[number];

export const TerminalInfoSchema = v.object({
  id: v.string(),
  kind: v.picklist(['desk', 'run']),
  labels: v.record(v.string(), v.string()),
  program: v.string(),
  /** The program's pid; 0 until it has started (Windows tells it a moment later). */
  pid: v.pipe(v.number(), v.integer(), v.minValue(0)),
  startedAt: v.string(),
  cols: terminalSize,
  rows: terminalSize,
  attached: v.pipe(v.number(), v.integer(), v.minValue(0)),
  /** What this caller may do with it. */
  access: v.picklist(TERMINAL_ACCESS),
});
export type TerminalListing = v.InferOutput<typeof TerminalInfoSchema>;

const exitPart = v.nullable(v.number());

export const HostSaysSchema = v.variant('type', [
  /** The answer to `terminals`: whether the host is on (and why not), and its terminals. */
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('terminals'),
    on: v.boolean(),
    why: v.optional(v.string()),
    terminals: v.array(TerminalInfoSchema),
  }),
  /** Attached, to the terminal as listed; `screen` comes next. */
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('attached'),
    terminal: TerminalInfoSchema,
  }),
  /** The current screen and scrollback, serialized, at the terminal's size. */
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('screen'),
    data: v.string(),
    cols: terminalSize,
    rows: terminalSize,
  }),
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('output'), data: v.string() }),
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('resized'),
    cols: terminalSize,
    rows: terminalSize,
  }),
  /** An `input` or `resize` the terminal didn't take; the console stays attached. */
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('denied'), why: v.string() }),
  /** The program ended; the connection ends after this. */
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('exit'),
    code: exitPart,
    signal: exitPart,
  }),
  /**
   * The list or the attach was refused; the connection ends after this. A refusal
   * says how to fix it, and the exit code the command it was asked for exits with.
   */
  v.object({
    v: v.literal(PIPE_INTERFACE),
    type: v.literal('refused'),
    why: v.string(),
    fix: v.optional(v.string()),
    exit: v.optional(v.pipe(v.number(), v.integer())),
  }),
  /** The daemon let go of this console (it's stopping, or the console fell too far behind). */
  v.object({ v: v.literal(PIPE_INTERFACE), type: v.literal('closed'), why: v.string() }),
]);
export type HostSays = v.InferOutput<typeof HostSaysSchema>;
