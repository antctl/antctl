// One run of a task, turn by turn (ADR-0017, ADR-0019, ADR-0020, ADR-0022, ADR-0025, ADR-0030): its
// pool checked first (none starts before a used-up pool's reset); the run's effort picked on its
// lane once, for every turn; before each turn a fresh token, the adapter's command checked for its
// "don't ask" flags, fresh config written and hashed, the setup checks, the environment built; then
// the turn, its log, the adapter's readers, and the run's end with exactly one reason, its usage
// row, what it means for its pool, and its lane paused after an adapter failure. The run records the
// command serving it and each turn's agent process as it starts; stopping the command kills the
// turn and ends the run `interrupted`, and so does a throw (FR-11.11, FR-09.10). Every kind of run
// goes this way: `check` tasks, and the task, process and wake runs `start.ts` sets up, which may
// resume an earlier run's session (FR-09.09), take messages that came meanwhile as their next turn
// (FR-10.15), and end `waiting` after a request, stopping a turn that goes on (P06 point 0.11). A
// setup that isn't only antctl's refuses the run (`refused`, FR-09.18).
import { wentToWriters } from '../lanes/review.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import {
  LimitSchema,
  ParsedTurnSchema,
  PermissionFlagsSchema,
  ReportTextSchema,
  ReviewResultSchema,
  SessionCheckSchema,
  ToolStepsSchema,
  TurnCommandSchema,
  UsageSchema,
  UserFilesSchema,
  type AfterTurnInput,
  type Base,
  type CommandOutput,
  type Limit,
  type ParsedTurn,
  type ReportedWindow,
  type ReviewResult,
  type OwnRun,
  type RunSpec,
  type ToolLevel,
  type ToolSteps,
  type TurnCommand,
  type TurnOutput,
  type Usage,
} from '../adapters/contract.js';
import { runNeeds, type PreparedNeeds } from '../abilities/turn-on.js';
import type { BrowserDriver } from '../browser/driver.js';
import type { BrowserTool, PinnedBrowser } from '../browser/pinned.js';
import type { RunCredentials } from '../credentials/run.js';
import type { CredentialValues } from '../credentials/values.js';
import { dontAskFault, NO_SESSION, takeOverCommandOf } from '../adapters/takeover.js';
import type { AgentRef } from '../agents/names.js';
import { runCaller, type RunIdentity, type RunKind } from '../cli/caller.js';
import { APP_DIR } from '../app.js';
import { AppError, RefusedError } from '../errors.js';
import { recordFolder } from '../history/recorder.js';
import { folderWrites } from '../history/writes.js';
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import { effortUsed, type Effort } from '../lanes/effort.js';
import { pauseForAdapter } from '../lanes/healing.js';
import {
  DAEMON_EVENTS,
  LIMIT_CHECK_WHY,
  QUOTA_EVENTS,
  WORK_EVENTS,
  type Ledger,
  type RunRow,
  type TaskRow,
} from '../ledger/ledger.js';
import { hiddenWords } from '../reports/saved.js';
import { storedForSending, storeWaitWhy } from './outgoing.js';
import type { EndReason, TaskState } from '../ledger/states.js';
import { layerLabel, type LoadedPart } from '../mods/loader.js';
import { webToolsOff } from '../mods/manifest.js';
import { COMMAND, PRODUCT_NAME, RUN_TOKEN_ENV } from '../name.js';
import { TERMINAL_FOOTER, handBackLines, renderAction, turnLine } from './render.js';
import { allowedEnvironment } from '../proc/env.js';
import type { ResolvedProgram } from '../proc/resolve.js';
import type { ProcessId } from '../proc/start-time.js';
import { runProgram } from '../proc/run.js';
import { readLanes } from '../lanes/lanes-file.js';
import { markLoggedOut } from '../lanes/logged-out.js';
import { ownWindows, repairWindows } from '../quota/own-windows.js';
import { afterPoolRun, emptyForPaidUse, openPool } from '../quota/pools.js';
import {
  REPORT_USAGE,
  STATUSES,
  fieldsFromText,
  reportFromText,
  type Report,
  type ReportStatus,
} from '../reports/report.js';
import { readAnswer } from '../flows/answer.js';
import { followUpPrompt } from '../flows/brief.js';
import type { SnapStep } from '../flows/engine.js';
import type { ReadOutput } from '../flows/answer.js';
import { flowTurn, installFlowLaneResolver } from '../flows/run.js';
import { repliesToScript } from '../flows/script/reply.js';
import type { OutputTypes } from '../reports/types.js';
import { AWAKE_TICK_MS, AwakeClock, AwakeDeadline, whenPassed } from '../proc/awake.js';
import type { Launcher, LaunchPlace } from '../runtime/native.js';
import { parentOfRun, sessionOfRun, spaceOfRun } from '../runtime/herdr/space.js';
import { NATIVE, type Handover, type LaunchRequest, type Runtime } from '../runtime/runtime.js';
import { nativeFallback } from '../runtime/select.js';
import type { Settings } from '../settings/settings.js';
import {
  MIN_HIDDEN_LENGTH,
  SECRET_PATTERNS,
  credentialPatterns,
  storedPatterns,
} from '../redact/patterns.js';
import { redactText } from '../redact/redact.js';
import type { CheckRan } from './command.js';
import { changedConfig, writeConfig, type ConfigFile } from './config.js';
import { buildRunEnvironment } from './env.js';
import { refuseWrites } from './bare.js';
import { BROKEN_WHY, RunStop, endTask, type LanePicker } from './end.js';
import { createRunDir, outputsDir, runDirs } from './folder.js';
import { hashFiles, noteToolFiles } from './guard.js';
import { launcherFiles, markRunnable } from './launcher.js';
import type { DoingTracker } from './doing.js';
import { RunLog } from './logs.js';
import { findNewestFiles, findSessionFiles, readSessionFiles } from './session-files.js';
import { reviewReply, saying, type Look } from '../review/builtin.js';
import { tokenForTurn } from './token.js';

/**
 * Extracts a short live progress line from one raw stream line of an agent tool (P18 phase 3,
 * R06 B4) so `LIVE` panes stream real-time activity during a turn instead of waiting until exit.
 */
function liveLineOf(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const msg = parsed.message as { content?: unknown } | undefined;
      if (parsed.type === 'assistant' && Array.isArray(msg?.content)) {
        for (const block of msg.content as Record<string, unknown>[]) {
          if (block.type === 'tool_use' && typeof block.name === 'string') {
            const input = block.input as Record<string, unknown> | undefined;
            const detail =
              typeof input?.command === 'string'
                ? input.command
                : typeof input?.file_path === 'string'
                  ? input.file_path
                  : typeof input?.path === 'string'
                    ? input.path
                    : typeof input?.pattern === 'string'
                      ? input.pattern
                      : '';
            const clipped = detail.replace(/\s+/g, ' ').slice(0, 100);
            return `• ${block.name}${clipped ? `: ${clipped}` : ''}`;
          }
          if (block.type === 'text' && typeof block.text === 'string') {
            const first = block.text.trim().split(/\r?\n/)[0]?.slice(0, 120);
            if (first) return `» ${first}`;
          }
        }
        return undefined;
      }
      const item = parsed.item as Record<string, unknown> | undefined;
      if (item && typeof item.type === 'string') {
        const text =
          typeof item.command === 'string'
            ? item.command
            : typeof item.text === 'string'
              ? item.text
              : '';
        const clipped = text.replace(/\s+/g, ' ').slice(0, 100);
        if (clipped) return `• ${item.type}: ${clipped}`;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return trimmed.slice(0, 120);
}

/** How a run's reports are taken in. */
export interface OpenOptions {
  outputTypes?: OutputTypes;
  /**
   * Asked of a report that says done, once a run (P71): why it is sent back at hand-in, before it is
   * stored, so the agent corrects it in the same turn; undefined when nothing is wrong with it.
   */
  sendBack?: (report: Report) => Promise<string | undefined>;
  /** A report that says done isn't stored yet: the job's check runs first (P71), then the runner stores it. */
  hold?: boolean;
}

/** Receives `antctl report` calls for the runs this process serves (ADR-0012): the local pipe. */
export interface ReportReceiver {
  /** The address runs get in their environment. */
  readonly address: string;
  /**
   * Accepts calls carrying `token` as `identity`'s, until it's closed; its reports are read against
   * `outputTypes`, the built-in ones when none are given (FR-10.10).
   */
  open(token: string, identity: RunIdentity, options?: OpenOptions): void;
  close(token: string): void;
  /** The report a run handed in with the command, if it did. */
  received(run: string): Report | undefined;
  /** Resolves once a report the run was handing in as its turn ended is taken in or refused. */
  settled?(run: string): Promise<void>;
  /** True while that report is held: taken in, and not stored (`OpenOptions.hold`). */
  held?(run: string): boolean;
  /** Forgets a held report, so the run can hand in another: its check failed (P71). */
  reopen?(run: string): void;
  /** The request a run raised with the command, if it did (P06 point 0.11): its turn ends. */
  requested?(run: string): string | undefined;
  /**
   * Starts the run's launcher on this pipe (ADR-0020, P06 point 0.13): as this process's child, or
   * where `place` says (a terminal, ADR-0019); its turns go through it.
   */
  launch(run: string, place?: LaunchPlace): Promise<Launcher>;
  /**
   * Calls `listener` once when the run raises its request (P06 point 0.11), so a turn still going
   * is stopped after a while; returns a function that stops listening.
   */
  whenRequested?(run: string, listener: () => void): () => void;
}

/** The logs' folders of runs that serve no goal: a test task, a wake run outside goals, an ask. */
const OUTSIDE_GOALS: ReadonlySet<string> = new Set(['check', 'inbox', 'desk']);

/** How long a turn may go on after its request, in awake time (P06 point 0.11, ADR-0024). */
export const REQUEST_STOP_MS = 60_000;

/** What a run needs from the harness. */
export interface RunnerDeps {
  home: string;
  /** Your home folder, where the tools stop looking for instruction files. */
  homedir: string;
  /** Your environment; runs get the allow-listed part of it. */
  env: NodeJS.ProcessEnv;
  settings: Settings;
  /** Writes as the harness (`core`). */
  ledger: Ledger;
  host: ModHost;
  receiver: ReportReceiver;
  /** Right before each start, after the config is written and hashed. For tests. */
  beforeStart?: (dirs: ReturnType<typeof runDirs>) => Promise<void> | void;
  /** A line for you, e.g. that your tool files changed. */
  notice?: (line: string) => void;
  /** The time now, in ms, for the pool's reset (ADR-0030); for tests. */
  clock?: () => number;
  /**
   * Aborted when the command serving the runs is stopped (Ctrl+C, SIGTERM): the turn's process
   * tree is killed and the run ends `interrupted` (FR-11.11).
   */
  signal?: AbortSignal | undefined;
  /** How long a turn may go on after its request (`REQUEST_STOP_MS`); for tests. */
  requestStopMs?: number;
  /** Finds a lane a task can use now after `out-of-quota` or `adapter-failure` (FR-13.10). */
  pickLane?: LanePicker;
  /** The daemon's stuck watcher, told of each turn's process, output, refusals and the end. */
  watch?: RunWatch | undefined;
  /**
   * The runtime the run starts in (ADR-0019, P07 point 0.3), picked once at its start by whoever
   * starts it; native when none is given.
   */
  runtime?: Runtime | undefined;
  /**
   * The serving process's own native runtime (the daemon's, with the terminals it hosts), which a
   * run Herdr doesn't answer falls back to; the one with no terminal host when none is given.
   */
  native?: Runtime | undefined;
  /**
   * The serving process's credential values (ADR-0012 §1): read again at each start when a name
   * changed, given to the runs that hold them, and hidden in everything written. None: no run
   * holding a credential starts.
   */
  credentials?: CredentialValues | undefined;
  /** Told of the run as soon as it is recorded, so an error after that is known to be its own. */
  recorded?: ((run: RunRow) => void) | undefined;
  /** The pinned browser (ADR-0016 point 2); the app's own when absent. Tests give a fake. */
  browser?: BrowserTool | undefined;
  /** Drives the pinned browser for task copies (ADR-0016 point 4); tests give a fake. */
  browserDriver?: ((browser: PinnedBrowser) => BrowserDriver) | undefined;
}

/**
 * What the stuck watcher hears of a run (ADR-0021, FR-11.22): it lives in the daemon's own process,
 * never in the modification host, so a reload never pauses it.
 */
export interface RunWatch {
  /** The run's log is open: `tracker` holds what the run does, as its lines arrive. */
  follows(run: RunRow, tracker: DoingTracker): void;
  /** A turn's agent process started under the run's launcher. */
  started(run: RunRow, turn: number, agent: ProcessId, launcher: ProcessId): void;
  /** A line of the turn's output: an action. */
  line(run: string, line: string): void;
  /** A turn ended, with the refusals the adapter read from it. */
  turnEnded(run: RunRow, turn: number, refusals: readonly string[]): Promise<void>;
  /** The run ended (its launcher and tree gone), with its reason and the end's detail. */
  ended(run: RunRow, reason: EndReason, detail: Record<string, unknown>): Promise<void>;
}

/** What a turn's prompt was (FR-11.24). */
export type PromptKind = 'brief' | 'resume' | 'redo' | 'message' | 'extra';

export interface LaneInfo {
  name: string;
  tool: string;
  model: string;
  pool: string;
  /** The effort levels the lane offers (FR-08.24); none ignores the run's effort. */
  efforts?: readonly Effort[];
}

export interface RunRequest {
  /** Its task; none for a `wake` run (ADR-0023 point 6). */
  task: TaskRow | null;
  kind: RunKind;
  /** The run's agent (ADR-0023); none for a test task. */
  agent?: AgentRef;
  lane: LaneInfo;
  /** The lane's adapter, and the program its `detect` names. */
  part: LoadedPart;
  program: ResolvedProgram;
  /** Why this lane (FR-09.09). */
  why: string;
  /** On a fallback: the lanes tried before it and why each was skipped (FR-13.10). */
  skipped?: readonly { lane: string; why: string }[] | undefined;
  /**
   * The effort asked for (FR-08.23); the settings' default when absent. A test task asks for
   * `CHECK_EFFORT`. A run on a fallback lane asks for the same level again, mapped to that lane.
   */
  effort?: Effort;
  /** The first turn's prompt. */
  prompt: string;
  /** The start-up context (ADR-0008). */
  context: string;
  /**
   * The goal the run serves; `check` for a test task, `inbox` for a wake run outside any goal and
   * `desk` for an ask (its logs' folder).
   */
  goal: string;
  /** A desk run that is one `antctl ask` turn (P11 point 0.5). */
  ask?: boolean;
  /** Its folder's key when it isn't its task's: a run without a task (the limit check) names its own, a UUID. */
  folder?: string;
  /** The turn's time limit, when not the settings' (a test task's is shorter). */
  timeoutMs?: number;
  /** Runs once the run has its report, before it ends: e.g. a test's extra turn. */
  afterReport?: (deliver: (message: string) => Promise<TurnRecord>) => Promise<void>;
  /** The output types its report is read against (FR-10.10); the built-in ones when none. */
  outputTypes?: OutputTypes;
  /** It may go on for money once its plan is used up (`paid_use`); false when absent. */
  paidUse?: boolean | undefined;
  /** What of your setup it gets (`own_setup`), for the adapter; none of it when absent. */
  own?: OwnRun | undefined;
  /** A built-in review: who looks, and how its answer is read. */
  look?: Look | undefined;
  /** The tool's own reviewer looks (not antctl's review text). */
  review?: boolean | undefined;
  /** It can reach things outside the machine through your servers or accounts. */
  ownOutside?: boolean | undefined;
  /** Its abilities' needs (P08 point 0.4), turned on through the adapter; none is no abilities. */
  needs?: PreparedNeeds;
  /** The credentials it was given (P08 point 0.7), in its environment every turn; none is none. */
  credentials?: RunCredentials;
  /**
   * Its working folder when it isn't the task folder's `work/`: a worktree (P08 point 0.8), its
   * project's own folder when it has no worktree (DESIGN A3, P16 phase 2), or an ask's space.
   */
  cwd?: string;
  /** An ask's space (P12 phase 2): the folder it was run in, recorded on its run. */
  space?: string;
  /** Variables the harness sets for it besides the base list (P08 points 0.8–0.9). */
  env?: Record<string, string>;
  /** Your variables that your own tool servers name; hidden in its log. */
  ownVariables?: Record<string, string>;
  /**
   * As it ends, once its launcher and agent are gone and before its end is written and its
   * leftovers are looked at: e.g. the recipe's `[servers] stop` (ADR-0013 §7). What it returns goes
   * on the `run.ended` row.
   */
  atEnd?: (ended: {
    run: RunRow;
    turns: number;
    reason: EndReason;
  }) => Promise<Record<string, unknown>>;
  /**
   * Asked of a run (not a flow step) whose turn ended normally with no report (P19 point 10): what
   * it left behind, in a sentence naming its commit and changed files, or undefined when it left
   * nothing. With it, the harness writes the report ("report written by antctl") instead of asking
   * for a second turn.
   */
  workSeen?: (run: RunRow, turns: number) => Promise<string | undefined>;
  /**
   * Looks at a report that says done before the run ends with it (P71; not a flow step's): the files
   * it names that aren't there, and the job's own check. The agent hears of each once, in the same
   * conversation; after that the run ends with what was found.
   */
  doneLook?: {
    missing: (run: RunRow, report: Report) => Promise<string[]>;
    check?: {
      command: string;
      run: (
        cwd: string,
        signal: AbortSignal,
        onStart: (pid: number, startedAt: number) => void,
      ) => Promise<CheckRan>;
    };
  };
  /**
   * After each turn's process has ended, before its output is read: e.g. a look at the project's
   * folder the run works in, for file history. A throw is ignored.
   */
  afterTurn?: (run: RunRow, turn: number) => Promise<void>;
  /** Right after the run started, before its first turn: e.g. what its context loaded. */
  started?: (run: RunRow) => Promise<void>;
  /**
   * The run resumes an earlier run's session (FR-09.09, P06 point 0.22): its first turn is that
   * session's next, with `message`, and its usage starts from the session's last totals (R02 C8).
   */
  resume?: {
    session: string;
    message: string;
    totals?: Record<string, number> | null;
    /** The whole first prompt, for when the session is gone and the run starts fresh. */
    prompt?: string;
  };
  /**
   * Asked after a turn that ended without a report or a request: the messages for the run that
   * came meanwhile (FR-10.15), as its next turn's text; none, and the run goes on as before.
   */
  nextMessage?: () => Promise<string | undefined>;
  /** Its fullest reply comes back with the outcome (P57), and is kept with a task's run's end (P55). */
  readReply?: boolean;
  /**
   * Once its launcher has connected, before the first turn: e.g. a wake run's goal claim, held by
   * the launcher (P06 point 0.17). A throw ends the run `interrupted`.
   */
  launched?: (run: RunRow, launcher: ProcessId) => Promise<void>;
  /**
   * The tool level and base the run uses (P22), already clamped by the adapter's `trim()` where it
   * was started, with `honoured` saying whether each request was honoured. `baseBody` is the slim
   * prompt (or a `--base` file's text) that goes before the start-up context when `base` is `slim`.
   * Absent for a main session, a check or a wake run: the tool's own base and tools.
   */
  tools?: ToolLevel;
  base?: Base;
  baseBody?: string;
  honoured?: { base: boolean; tools: boolean };
  /**
   * For a flow step's run (P26 point 3): its entry and step. The turn's reply is read for the step's
   * answer and outputs (`readAnswer`) instead of the STATUS report; a missing or ambiguous answer
   * gets one follow-up in the same session, then the run ends `stuck` (an error of the step).
   */
  flow?: { entry: string; step: SnapStep };
}

/** One turn as the runner saw it. */
export interface TurnRecord {
  turn: number;
  output: TurnOutput;
  parsed: ParsedTurn;
}

export interface RunOutcome {
  run: RunRow;
  reason: EndReason;
  /** The task's state after the run; none for a run without a task. */
  taskState: TaskState | null;
  report?: { report: Report; via: 'command' | 'output' };
  /** Why the run ended other than with a report, in words. */
  why?: string;
  /** What a failure pointed at, from the adapter's reader. */
  failure?: 'adapter' | 'login' | 'other';
  limit?: Limit;
  usage?: NonNullable<Usage>;
  /** Its fullest reply, when the request asked for it (`readReply`). */
  reply?: string;
  session?: string;
  /** An adapter failure paused the lane now (FR-08.19). */
  paused?: boolean;
  /** The tool's own setting variables of the last turn, for cleanup's commands. */
  toolEnv: Record<string, string>;
  spec: RunSpec;
  turns: number;
  /** The last turn's output, for a taskless run's answer (`antctl ask`, P11 point 0.5). */
  output?: TurnOutput;
  /**
   * The last turn's actions as the adapter parsed them, one line each as its action list shows
   * them (redacted), for `antctl ask --json` and the console's drawn main session (P12 phase 5).
   */
  shown?: string[];
  /** What was thrown while the run went on; the run still ended (`interrupted`, unless it had). */
  error?: unknown;
}

/** How much of a check's output its agent and its assigner see: the end of it. */
const CHECK_TAIL_CHARS = 3000;

/** How a report is handed in again, at `level`. */
const reportAgain = (level: ToolLevel): string =>
  level === 'full' || level === 'shell'
    ? `Then hand in your whole report again with \`${REPORT_USAGE}\`.`
    : 'Then end your reply with your whole report block again.';

/** Sent back once: a report says done and names files that aren't there (P71 point 1). */
export function missingPrompt(missing: readonly string[], level: ToolLevel = 'full'): string {
  return [
    `Your report says done, but ${missing.length === 1 ? 'this file' : 'these files'} it names under OUTPUTS ${missing.length === 1 ? "doesn't" : "don't"} exist: ${missing.join(', ')}.`,
    'Make what is missing, or correct the path, or leave it out and say in the summary why, e.g. that you deleted it.',
    reportAgain(level),
  ].join('\n');
}

/** Sent back once: the job's check failed (P71 point 3). */
export function checkPrompt(
  command: string,
  code: number,
  tail: string,
  level: ToolLevel = 'full',
  failedLine?: string,
): string {
  return [
    `Your report says done, but this job's check failed: \`${command}\` ended with exit code ${code}.${failedLine === undefined ? '' : ` Its ${failedLine}.`} The end of its output:`,
    '',
    tail.trim() === '' ? '(it printed nothing)' : tail.trim(),
    '',
    "Fix the cause, not the check. If it fails for a reason that isn't yours, say so in the summary.",
    reportAgain(level),
  ].join('\n');
}

/** Asked of a run whose turn ended without a report (ADR-0025 point 3). */
export function redoPrompt(level: ToolLevel = 'full'): string {
  // Without a shell (P22) the command can't run: the reply's last block is the report.
  if (level !== 'shell' && level !== 'full') {
    return (
      'Your turn ended without a report. End your reply with the report block ' +
      '(STATUS, SUMMARY, OUTPUTS, UNSURE, NEXT), or report STATUS blocked or needs-decision with your question in UNSURE.'
    );
  }
  return (
    `Your turn ended without a report. Hand it in now by running \`${REPORT_USAGE}\`, ` +
    'or report STATUS blocked or needs-decision with your question in UNSURE.'
  );
}

/**
 * A failure that points at the adapter (FR-08.18): its own call failed. A call cut off with the
 * modification host isn't one, nor one its adapter says lacks something outside it (ADR-0010).
 */
function adapterFault(error: unknown): error is HostCallError {
  return error instanceof HostCallError && error.code !== 'cut-off' && error.code !== 'unavailable';
}

/** The size of a file in bytes, 0 when it isn't there (a flow step's file output). */
function fileSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** The most of a reply kept with a run's end. */
const REPLY_CHARS = 60_000;

/** Adds `usage` to the run's total so far. */
function addUsage(
  total: NonNullable<Usage> | undefined,
  turn: NonNullable<Usage>,
): NonNullable<Usage> {
  if (!total) return { ...turn, amounts: { ...turn.amounts } };
  const amounts = { ...total.amounts };
  for (const [key, value] of Object.entries(turn.amounts))
    amounts[key] = (amounts[key] ?? 0) + value;
  const merged: NonNullable<Usage> = {
    unit: total.unit === 'tokens' || turn.unit === 'tokens' ? 'tokens' : 'runs',
    source: total.source === 'reported' && turn.source === 'reported' ? 'reported' : 'estimated',
    amounts,
  };
  const totals = turn.totals ?? total.totals;
  if (totals) merged.totals = totals;
  const windows: ReportedWindow[] | undefined = turn.windows ?? total.windows;
  if (windows) merged.windows = windows;
  if (turn.context !== undefined) merged.context = turn.context;
  return merged;
}

/** A session's running totals moved on by a turn's `amounts`. */
function moveTotals(
  totals: Record<string, number> | null,
  amounts: Record<string, number>,
): Record<string, number> {
  const moved = { ...totals };
  for (const [key, value] of Object.entries(amounts)) moved[key] = (moved[key] ?? 0) + value;
  return moved;
}

/** The expression of an adapter's `paid_marker`; none when it says none or a broken one. */
function markerOf(source: string | undefined): RegExp | undefined {
  if (source === undefined) return undefined;
  try {
    return new RegExp(source);
  } catch {
    return undefined;
  }
}

/** What a run on paid use cost, as far as its tool says. */
function paidCost(usage: NonNullable<Usage> | undefined): string {
  const cost = usage?.source === 'reported' ? usage.amounts.cost_usd : undefined;
  return cost === undefined
    ? "the tool didn't say what it cost"
    : `the tool puts the whole run at $${cost.toFixed(2)}, and not which part of it was paid`;
}

/** An estimate from the turn's own input and output sizes (ADR-0030 point 1): ~4 characters a token. */
function estimate(stdin: string, output: TurnOutput): NonNullable<Usage> {
  return {
    unit: 'tokens',
    source: 'estimated',
    amounts: {
      input: Math.ceil(stdin.length / 4),
      output: Math.ceil(output.stdout.length / 4),
    },
  };
}

/**
 * Runs `request`'s task once, turn by turn, until the run ends. Once started, the run always ends
 * with one reason (FR-09.10): a throw ends it `interrupted`, its token with it, and the outcome
 * still comes back, with the error, so its folder and session can be cleaned up.
 */
export async function runTask(deps: RunnerDeps, request: RunRequest): Promise<RunOutcome> {
  const { ledger, host, settings, receiver } = deps;
  const { task, lane, part, program } = request;
  /** Changes to native when Herdr doesn't answer the run's start. */
  let runtime = deps.runtime ?? NATIVE;
  /** Why it changed, for the run's record. */
  let runtimeWhy: string | undefined;
  const taskId = task?.id ?? null;
  // A run's folder is its task's; a run without a task gets one of its own.
  const colonyKey = request.folder ?? task?.id ?? randomUUID();
  // No run starts on a pool before its reset; after it, this run may be the pool's probe.
  const gate = await openPool(deps, lane, part, program, request.paidUse);
  if (!gate.open) {
    throw new RefusedError(`lane ${lane.name} can't run: ${gate.why}`, {
      fix: 'wait for the reset, or use a lane in another pool',
    });
  }
  createRunDir(deps.home, colonyKey);
  const dirs = runDirs(deps.home, colonyKey);
  /** Where the tool works: a worktree, its project's folder, or the task folder's `work/`. */
  const workDir = request.cwd ?? dirs.work;
  // A goal's task gets its outputs folder at its first run (P11 point 0.8); a test task doesn't.
  const outputs = task && task.goal !== null ? outputsDir(deps.home, task.id) : undefined;
  if (outputs) mkdirSync(outputs, { recursive: true });
  const asked = request.effort ?? settings.runs.effort;
  const used = effortUsed(asked, lane.efforts);
  // A run that read outside content writes `external` rows (ADR-0018, P08 point 0.5): it had web
  // or the browser, or its tool can't turn its own web tools off.
  const needs = request.needs?.needs;
  const external =
    needs?.web === true ||
    needs?.browser === true ||
    request.ownOutside === true ||
    !webToolsOff(part.manifest);
  // What changed before the run started isn't taken as made while it was live (FR-12.11).
  await recordFolder(ledger, deps.home);
  const run = await ledger.startRun({
    ...(taskId === null ? {} : { task: taskId }),
    lane: lane.name,
    kind: request.kind,
    ...(request.agent ? { agent: request.agent } : {}),
    pipe: receiver.address,
    why: request.why,
    ...(request.skipped?.length ? { skipped: request.skipped } : {}),
    effort: asked,
    ...(used ? { effortUsed: used } : {}),
    // A probing pool's one run takes its gate with its start (FR-13.18).
    ...(gate.probe ? { probe: lane.pool } : {}),
    runtime: runtime.name,
    ...(external ? { external: true } : {}),
    ...(request.ask ? { ask: true } : {}),
    // What the run used and whether the tool honoured what was asked (P22).
    ...(request.tools ? { tools: request.tools } : {}),
    ...(request.base ? { base: request.base } : {}),
    ...(request.honoured ? { honoured: request.honoured } : {}),
    cwd: workDir,
    ...(request.space === undefined ? {} : { space: request.space }),
    // Each credential given is a use, recorded by name (ADR-0012 §7, FR-07.11).
    ...(request.credentials?.given.length
      ? { credentials: request.credentials.given.map((one) => one.name) }
      : {}),
  });
  deps.recorded?.(run);
  /** The credentials' variables, as the environment builder takes them. */
  const credentialEnv = {
    credentials: Object.fromEntries(
      (request.credentials?.given ?? []).map((one) => [one.env, one.value]),
    ),
    credentialNames: request.credentials?.known ?? [],
    harness: { ...request.ownVariables, ...request.env },
    outputs,
  };
  // The owner's own "don't ask" flags, read once: the same on every turn of the run.
  const dontAskFlags = await ledger.toolFlags(lane.tool);
  const spec: RunSpec = {
    run: run.id,
    task: taskId ?? '',
    kind: request.kind,
    lane: lane.name,
    model: lane.model,
    ...(used ? { effort: used } : {}),
    dir: dirs.dir,
    cwd: workDir,
    context: dirs.context,
    contextText: request.context,
    prompt: request.prompt,
    uuid: randomUUID(),
    turn: 1,
    platform: process.platform,
    // The same three on every turn, resume and redo turns too, since `spec` is the run's one spec (P22).
    ...(request.tools ? { tools: request.tools } : {}),
    ...(request.base ? { base: request.base } : {}),
    ...(request.base === 'slim' && request.baseBody !== undefined
      ? { baseText: `${request.baseBody}\n\n${request.context}` }
      : {}),
    ...(request.own ? { own: request.own } : {}),
    ...(request.review ? { review: true } : {}),
    ...(dontAskFlags === undefined ? {} : { dontAskFlags }),
    // Its abilities' tool servers, placeholders filled now its folder is known (P08 point 0.4).
    ...(request.needs
      ? {
          needs: runNeeds(request.needs, {
            node: process.execPath,
            app: path.resolve(APP_DIR),
            task_folder: dirs.dir,
            browser_profile: path.join(deps.home, 'browser', '_tmp', colonyKey),
          }),
        }
      : {}),
  };
  const outcome: Omit<RunOutcome, 'run' | 'reason' | 'taskState'> = {
    toolEnv: {},
    spec,
    turns: 0,
  };
  // A resumed session is this run's from its start (FR-09.09).
  const resumed = request.resume;
  if (resumed) {
    outcome.session = resumed.session;
    spec.session = resumed.session;
  }
  let usageRecorded = false;
  /** Set when an error of antctl's own ends the run. */
  let broke = false;
  /** The stored passwords hidden in what was sent to the agent (P78). */
  let hidden = 0;
  /** The run's launcher, started with its first turn. */
  let launcher: Launcher | undefined;
  /**
   * Its terminal, once `take` was typed into it (P07 point 0.8): the run stops as a stop by
   * `stop <task>` would, and its terminal is handed over instead of ended.
   */
  let takenIn: string | undefined;
  const takeStop = new AbortController();
  /** The command's stop (FR-11.11), a stop asked for (FR-11.26), or a take-over. */
  const signal = deps.signal ? AbortSignal.any([deps.signal, takeStop.signal]) : takeStop.signal;

  /** The stop asked for this run, when `stop` or a goal's cancel stopped it (FR-11.26). */
  const stopAsked = (): RunStop | undefined =>
    signal.aborted && signal.reason instanceof RunStop ? signal.reason : undefined;
  /** Why a run ends when the command serving it is stopped (FR-11.11), or its stop. */
  const stopped = (): string =>
    stopAsked()?.why ??
    `${COMMAND} was stopped (${String(signal.reason ?? 'a signal')}) while it ran`;
  /** The end reason of a stopped run: `interrupted`, unless a stop names another. */
  const stopReason = (): EndReason => stopAsked()?.reason ?? 'interrupted';

  /**
   * What a terminal taken over gets (P07 point 0.8): the adapter's `interactiveCommand` on the run's
   * session, in the run's environment without its token, and how to hand the task back; with no
   * session or no take-over command, only why the run was stopped and nothing opens.
   */
  const handover = async (): Promise<Handover> => {
    const after = handBackLines(taskId);
    const session = outcome.session;
    const none = (why: string): Handover => ({
      before: [`── the run is stopped, but nothing opens here: ${why}`],
      after,
    });
    if (session === undefined) return none(`${lane.tool} had no session yet`);
    const found = await takeOverCommandOf(host, part, { ...spec, session }, session);
    if ('none' in found) {
      return none(
        `${lane.tool} can't be taken over (${found.none}); resume session ${session} yourself`,
      );
    }
    let env: Record<string, string>;
    try {
      env = buildRunEnvironment({
        base: settings.runs.baseEnvironment,
        env: deps.env,
        token: '',
        home: deps.home,
        pipe: receiver.address,
        bin: dirs.bin,
        adapter: found.command.env,
        ...credentialEnv,
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return none(`${lane.tool} can't be taken over: ${error.message}`);
    }
    // The run is over: its token goes, and the session is yours.
    delete env[RUN_TOKEN_ENV];
    return {
      command: {
        program: program.program,
        args: [...program.prefix, ...found.command.args],
        env,
        cwd: workDir,
      },
      before: [
        `── taken over: ${lane.tool} opens session ${session} here, in its "don't ask" mode`,
      ],
      after: ['', ...after],
    };
  };

  /** What a flow step's turn gave, until it is recorded. */
  let flowOutputs: ReadOutput[] = [];
  /** Records it, before the run's end moves the flow run on, so the next step's `gets` find it. */
  const recordOutputs = async (): Promise<void> => {
    const outputs = flowOutputs;
    flowOutputs = [];
    if (!request.flow || outputs.length === 0) return;
    await ledger.recordFlowOutputs(
      request.flow.entry,
      outputs.map((output) =>
        output.kind === 'file'
          ? {
              name: output.name,
              kind: 'file' as const,
              value: path.resolve(workDir, output.value),
              bytes: fileSize(path.resolve(workDir, output.value)),
            }
          : { name: output.name, kind: 'text' as const, value: output.value },
      ),
    );
  };
  /** The helpers it waits for with its turn over (P57). */
  let rests: string[] = [];
  /** The plan was used up and it went on for money, allowed or not. */
  let onPaid: { resetAt?: string | undefined } | undefined;
  /** It was stopped in a turn because it may not spend. */
  const paidStop = new AbortController();
  /** A line that says the turn is on paid use, when this run may not spend and the tool says so. */
  const says = part.manifest.sections.adapter as
    { paid_marker?: string; prints_at_end?: boolean } | undefined;
  const paidMarker = request.paidUse === true ? undefined : markerOf(says?.paid_marker);
  /** Its tool prints only when it is done, so only the turn's time limit counts. */
  const printsAtEnd = says?.prints_at_end === true;

  /** What the look at a report that says done found (P71), kept with the run's end. */
  const found: {
    missing?: string[];
    checked?: 'passed' | 'failed';
    check?: string;
    check_why?: string;
    check_tail?: string;
  } = {};
  const sentBack = { files: false, check: false };
  /**
   * Looks at `report` before the run ends with it (P71): the message to send back, or undefined when
   * the run may end. `again` says whether the agent can still take one.
   */
  const lookAtDone = async (report: Report, again: boolean): Promise<string | undefined> => {
    const look = request.doneLook;
    if (!look || report.status !== 'done' || signal.aborted) return undefined;
    // Only what this report names counts, not what an earlier one that was sent back did.
    delete found.missing;
    const missing = await look.missing(run, report);
    if (missing.length > 0) {
      if (again && !sentBack.files) {
        sentBack.files = true;
        return missingPrompt(missing, spec.tools);
      }
      found.missing = missing;
    }
    if (!look.check) return undefined;
    const { command } = look.check;
    launcher?.show([`── check: ${command}`]);
    // Recorded as an agent's process is, so a check whose daemon is gone can be stopped (FR-11.12).
    let recording: Promise<unknown> | undefined;
    const ran = await look.check.run(workDir, signal, (pid, startedAt) => {
      recording = ledger
        .recordProcess(run.id, outcome.turns, { pid, startedAt })
        .catch(() => undefined);
    });
    await recording;
    if (signal.aborted) return undefined;
    const passed = ran.code === 0;
    const why = ran.timedOut
      ? 'it ran past its time limit and was stopped'
      : ran.code === undefined
        ? (ran.error ?? 'it ended without an exit code')
        : (ran.failedLine ?? `exit code ${ran.code}`);
    launcher?.show([`── check ${passed ? 'passed' : `failed: ${why}`}`]);
    const tail = redactText(ran.output, [
      ...credentialPatterns(ledger.hiddenValues()),
      ...SECRET_PATTERNS,
    ]).value.slice(-CHECK_TAIL_CHARS);
    if (!passed && again && !sentBack.check && !ran.timedOut && ran.code !== undefined) {
      sentBack.check = true;
      delete found.missing;
      return checkPrompt(command, ran.code, tail, spec.tools, ran.failedLine);
    }
    found.checked = passed ? 'passed' : 'failed';
    found.check = command;
    if (!passed) Object.assign(found, { check_why: why, check_tail: tail });
    return undefined;
  };

  /** The windows of `all` that are the run's pool's, one on the wrong pool put right first. */
  const runWindows = async (all: ReportedWindow[]): Promise<ReportedWindow[]> => {
    try {
      await repairWindows({ ledger, home: deps.home }, lane.tool, all);
      return ownWindows((await readLanes(deps.home)).file, lane.pool, all);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return all;
    }
  };

  /** Ends the run with `reason`, records its usage, and returns the outcome. */
  const end = async (
    reason: EndReason,
    detail: Record<string, unknown> = {},
  ): Promise<RunOutcome> => {
    // A stop ends the run `interrupted`: a failure or a silence it caused isn't the tool's.
    if (signal.aborted && (reason === 'adapter-failure' || reason === 'stuck')) {
      reason = stopReason();
      outcome.why = stopped();
      delete outcome.failure;
    }
    // The launcher goes first, and its agent's tree with it; a terminal says how the run ended. A
    // terminal taken over by hand is handed over instead (P07 point 0.8), before the run's end is
    // written, so nothing that cleans up terminals takes it for a stray.
    if (launcher) {
      if (takenIn !== undefined && reason === 'stopped' && runtime.takeOver) {
        detail = { ...detail, taken: takenIn };
        launcher.show([`── run ended: stopped, taken over in this terminal`]);
        await runtime.takeOver(launcher, await handover());
      } else {
        launcher.show([`── run ended: ${reason}`], reason === 'report' ? 'done' : 'error');
        await runtime.stop(launcher);
      }
    }
    await ledger.revokeTokens(run.id, `run ended: ${reason}`);
    if (request.atEnd) {
      try {
        detail = { ...detail, ...(await request.atEnd({ run, turns: outcome.turns, reason })) };
      } catch (error) {
        detail = { ...detail, at_end: error instanceof Error ? error.message : String(error) };
      }
    }
    const usage = outcome.usage;
    if (!usageRecorded) {
      await ledger.append({
        type: QUOTA_EVENTS.usage,
        body: {
          run: run.id,
          task: taskId,
          lane: lane.name,
          pool: lane.pool,
          goal: OUTSIDE_GOALS.has(request.goal) ? null : request.goal,
          effort_used: used ?? null,
          unit: usage?.unit ?? 'runs',
          source: usage?.source ?? 'estimated',
          amounts: usage?.amounts ?? { runs: 1 },
          ...(usage?.windows ? { windows: await runWindows(usage.windows) } : {}),
          ...(usage?.totals ? { totals: usage.totals } : {}),
          ...(usage?.context === undefined ? {} : { context: usage.context }),
        },
      });
      usageRecorded = true;
    }
    // Before the task moves, so whatever starts next sees the lanes are off.
    if (outcome.failure === 'login') {
      try {
        await markLoggedOut({ ledger, home: deps.home }, lane.name, part);
      } catch (error) {
        deps.notice?.(
          `note: marking ${lane.tool} logged out failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const after = await endTask(ledger, run, reason, {
      loggedOut: outcome.failure === 'login',
      report: outcome.report?.report,
      interruptionsInARow: settings.runs.interruptionsInARow,
      stop: stopAsked()?.stop,
      rests: reason === 'waiting' && rests.length > 0,
      checkFailed: found.checked === 'failed',
      broke,
      ...(deps.pickLane ? { pickLane: deps.pickLane } : {}),
    });
    const body: Record<string, unknown> = { ...detail, ...(reason === 'report' ? found : {}) };
    if (hidden > 0) {
      body.hidden_values = hidden;
      deps.notice?.(`note: run ${run.id.slice(-8)}: ${hiddenWords(hidden)}`);
    }
    if (runtimeWhy !== undefined) body.runtime_why = runtimeWhy;
    if (outcome.why !== undefined) body.why = outcome.why;
    if (taskId !== null && outcome.reply) body.reply = outcome.reply.slice(0, REPLY_CHARS);
    if (outcome.failure !== undefined) body.failure = outcome.failure;
    // A flow step's outputs, before the end that moves the flow run on (P26 point 5).
    if (reason === 'report') await recordOutputs();
    // A run without a task (a wake run) moves none (ADR-0022).
    await ledger.endRun(run.id, {
      reason,
      ...(after ? { task: after } : {}),
      ...(after === 'blocked' && rests.length > 0
        ? { waits: { kind: 'helpers', value: rests.join(',') } }
        : {}),
      detail: body,
    });
    // Work this run gave out that waits for its decision climbs one level once the run is over
    // (issues 1, 9; P38): only what this run's task started, since the agent's other runs may still
    // decide on theirs. A wake run's, once none of the agent's runs is live. A task that goes to a
    // process nothing wakes does the same at once.
    try {
      if (request.agent && request.agent !== 'bare') {
        if (taskId !== null) {
          if (after !== 'blocked') await ledger.passUpStuckChildren(request.agent, taskId);
        } else if (!(await ledger.runningRuns()).some((other) => other.agent === request.agent)) {
          await ledger.passUpStuckChildren(request.agent);
        }
      }
      if (after === 'awaiting-assigner' && taskId !== null) {
        const assigner = (await ledger.task(taskId))?.assigner;
        if (
          assigner?.startsWith('process:') &&
          !(await ledger.runningRuns()).some((other) => other.agent === assigner)
        ) {
          await ledger.passUpStuckChildren(assigner);
        }
      }
    } catch (error) {
      deps.notice?.(
        `note: passing stuck tasks up failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await deps.watch?.ended((await ledger.run(run.id))!, reason, body);
    // Its terminal goes once its task is final (P07 point 0.7); a failure there doesn't fail the run.
    if (runtime.release) {
      try {
        await runtime.release(ledger, (await ledger.run(run.id))!, deps.home);
      } catch (error) {
        deps.notice?.(
          `note: run ${run.id.slice(-8)}'s terminal wasn't removed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const taskState = after ?? null;
    // Its plan counts as empty from here, also after a report: the next turn would cost money.
    if (onPaid) {
      const empty = await emptyForPaidUse(deps, lane, onPaid, run.id);
      if (request.paidUse !== true && !empty.again) {
        await ledger.recordDaemon(
          DAEMON_EVENTS.alert,
          {
            why: `${lane.name}'s plan is used up and the company would go on for money, which nobody allowed (paid_use): pool ${lane.pool} counts as empty until ${empty.until}. Run ${run.id.slice(-8)} was on paid use: ${paidCost(outcome.usage)}`,
          },
          'alert',
        );
      }
    }
    await afterPoolRun(deps, lane, {
      paid: onPaid,
      run: run.id,
      reason,
      limit: outcome.limit,
      windows: usage?.windows ? await runWindows(usage.windows) : undefined,
      probe: gate.probe,
    });
    // Healing (FR-08.19): a failure pointing at the adapter pauses the lane until a test passes.
    if (reason === 'adapter-failure') {
      outcome.paused =
        (await pauseForAdapter(ledger, deps.home, lane.name, run.id, outcome.why ?? reason))
          .length > 0;
    }
    return { ...outcome, run: (await ledger.run(run.id))!, reason, taskState };
  };

  try {
    if (resumed) await ledger.setRunSession(run.id, resumed.session);
    await request.started?.(run);
    return await turns();
  } catch (error) {
    if (launcher) await runtime.stop(launcher).catch(() => undefined);
    // Whatever was thrown, the run doesn't stay `running` (FR-09.10, ADR-0022).
    const current = await ledger.run(run.id);
    // A stop asked for wins over the error it may have caused (P78 R6).
    const asked = (await ledger.pendingStops()).find((one) => one.run === run.id);
    if (asked && !signal.aborted) {
      takeStop.abort(new RunStop(asked.reason, asked.why, asked.stop));
    }
    if (current?.state === 'running') {
      const message = error instanceof Error ? error.message : String(error);
      delete outcome.failure;
      try {
        // A report already handed in ends the run by it: the job isn't run a second time (P78 R6).
        if (stopAsked()) {
          outcome.why = stopped();
          return { ...(await end(stopReason())), error };
        }
        const stored = taskId === null ? undefined : await ledger.report(run.id);
        if (stored) {
          outcome.report ??= {
            report: { status: stored.status as ReportStatus, outputs: stored.outputs } as Report,
            via: 'command',
          };
          // A check that hadn't passed yet hasn't passed.
          const check = request.doneLook?.check;
          if (check && found.checked !== 'passed' && stored.status === 'done') {
            found.checked = 'failed';
            found.check = check.command;
            found.check_why = `it wasn't finished: ${message}`;
          }
          outcome.why = `its report was in when an error in ${COMMAND} came: ${message}`;
          return { ...(await end('report')), error };
        }
        if (signal.aborted) {
          // The command serving it was stopped: not an error of this run's own.
          outcome.why = stopped();
          return { ...(await end('interrupted')), error };
        }
        outcome.why = `${BROKEN_WHY}: ${message}`;
        broke = true;
        return { ...(await end('interrupted')), error };
      } catch {
        throw error;
      }
    }
    if (!current?.endReason) throw error;
    // It had ended; the throw came after.
    const taskState =
      taskId === null ? null : ((await ledger.task(taskId))?.state ?? 'awaiting-assigner');
    return { ...outcome, run: current, reason: current.endReason, taskState, error };
  }

  /** The run's turns, until one ends it. */
  async function turns(): Promise<RunOutcome> {
    const log = new RunLog({ home: deps.home, goal: request.goal, run: run.id });
    // Every known credential value, not only the run's own (ADR-0012 §6).
    log.hideCredentials(ledger.hiddenValues());
    for (const [name, value] of Object.entries(request.ownVariables ?? {})) {
      // A path or an address isn't hidden, only what its name says is a secret.
      const secret = /key|token|secret|pass|pwd|auth|cred|(^|_)pat($|_)/i.test(name);
      if (secret && value.length >= MIN_HIDDEN_LENGTH) log.hide(name, value);
    }
    deps.watch?.follows(run, log.tracker);
    const yours = allowedEnvironment(settings.runs.baseEnvironment, deps.env);
    // A resumed session counts from its last totals, so this run counts only its own (R02 C8).
    let previousTotals: Record<string, number> | null = resumed?.totals ?? null;
    // A flow step gets exactly one follow-up when its answer is missing or ambiguous (P26 point 6a).
    let redos = request.flow ? 1 : settings.runs.reportRedos;
    let lastOutput: TurnOutput | undefined;
    const flow = request.flow;
    if (flow) installFlowLaneResolver(deps.home);
    /** Why the last flow turn gave no answer, for its follow-up. */
    let flowProblem:
      | {
          why: 'missing' | 'ambiguous' | 'unaskable' | 'shape';
          ambiguous?: string[];
          detail?: string;
        }
      | undefined;

    /** One turn: `turn` 1 starts the session, later ones resume it with `message`. */
    const turnOnce = async (
      message?: string,
      kind: PromptKind = message === undefined ? 'brief' : 'message',
    ): Promise<TurnRecord | { refused: EndReason; why: string }> => {
      if (signal.aborted) return { refused: stopReason(), why: stopped() };
      const turn = outcome.turns + 1;
      spec.turn = turn;
      const identity: RunIdentity = {
        run: run.id,
        task: taskId,
        runKind: request.kind,
        turn,
        agent: request.agent ?? null,
        ...(external ? { external: true } : {}),
      };
      const call = <S extends v.GenericSchema>(
        fn: string,
        args: unknown[],
        schema: S,
      ): Promise<v.InferOutput<S>> => callChecked(host, part, fn, args, schema);
      // Every text for the model has the stored passwords hidden (P78); unchanged text stays as it
      // is, byte for byte, so the tool's cache still holds it.
      const sending = await storedForSending(deps.credentials, ledger);
      // A limit check's one word is antctl's own text.
      if ('why' in sending && request.why !== LIMIT_CHECK_WHY && request.kind !== 'check') {
        return { refused: 'revoked', why: storeWaitWhy(sending.why) };
      }
      const patterns = storedPatterns('why' in sending ? [] : sending.hidden);
      const hide = (text: string): string => redactText(text, patterns).value;
      const count = (text: string): void => {
        for (const one of redactText(text, patterns).redactions) hidden += one.count;
      };
      if (turn === 1) count(request.context);
      count(message ?? spec.prompt);
      spec.contextText = hide(request.context);
      if (spec.baseText !== undefined) spec.baseText = hide(spec.baseText);
      spec.prompt = hide(spec.prompt);
      if (message !== undefined) message = hide(message);
      if (message !== undefined && outcome.session === undefined) {
        return { refused: 'adapter-failure', why: NO_SESSION };
      }
      let command: TurnCommand;
      let flags: string[];
      try {
        command =
          message === undefined
            ? await call('startCommand', [spec], TurnCommandSchema)
            : await call('resumeCommand', [spec, outcome.session, message], TurnCommandSchema);
        flags = await call('permissionFlags', [], PermissionFlagsSchema);
      } catch (error) {
        if (!adapterFault(error)) throw error;
        return { refused: 'adapter-failure', why: error.message };
      }
      // Below `full` the adapter keeps the run from asking by its own means (P22), e.g. Codex's
      // sandbox with approval_policy never, so the flags in force must be there only at `full`.
      const atFull = spec.tools === undefined || spec.tools === 'full';
      const fault = dontAskFault(command.args, flags, spec.dontAskFlags, lane.tool, atFull);
      if (fault !== undefined) return { refused: 'adapter-failure', why: fault };
      if (command.session !== undefined && outcome.session === undefined) {
        outcome.session = command.session;
        spec.session = command.session;
        await ledger.setRunSession(run.id, command.session);
      }
      try {
        const userFiles = await call('userFiles', [], UserFilesSchema);
        const changed = await noteToolFiles(ledger, lane.tool, await hashFiles(userFiles, yours));
        if (changed.length > 0) {
          deps.notice?.(
            `note: your ${lane.tool} files changed since its last run: ${changed.join(', ')}`,
          );
        }
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
      }
      const files: ConfigFile[] = [
        { path: 'context.md', content: spec.contextText },
        ...launcherFiles(),
        ...(command.files ?? []),
      ];
      const written = await writeConfig(dirs.dir, files);
      markRunnable(dirs.bin);
      const { token } = await tokenForTurn(ledger, identity);
      log.hide('run-token', token);
      let env: Record<string, string>;
      try {
        env = buildRunEnvironment({
          base: settings.runs.baseEnvironment,
          env: deps.env,
          token,
          home: deps.home,
          pipe: receiver.address,
          bin: dirs.bin,
          adapter: command.env,
          notFromStore: command.notFromStore,
          ...(taskId === null ? {} : { task: taskId }),
          ...credentialEnv,
        });
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return { refused: 'adapter-failure', why: error.message };
      }
      outcome.toolEnv = { ...(command.env ?? {}) };
      await deps.beforeStart?.(dirs);
      const changed = await changedConfig(written);
      if (changed.length > 0) {
        await ledger.append({
          type: 'run.config-changed',
          body: { run: run.id, ...(taskId === null ? {} : { task: taskId }), turn, files: changed },
        });
        return {
          refused: 'refused',
          why: `config changed after ${COMMAND} wrote it: ${changed.join(', ')}`,
        };
      }
      // Your colony's state as the turn starts, so what changes during it is found at its end and
      // counted by the turn's actions (ADR-0029 point 3, P05 point 0.14).
      await recordFolder(ledger, deps.home);
      if (!launcher) {
        const launch: LaunchRequest = {
          run,
          cwd: workDir,
          goal: OUTSIDE_GOALS.has(request.goal) ? null : request.goal,
          home: deps.home,
          space: runtime.name === NATIVE.name ? null : await spaceOfRun(ledger, run, request.goal),
          parent: runtime.name === NATIVE.name ? null : await parentOfRun(ledger, run),
          session:
            runtime.name === NATIVE.name ? null : await sessionOfRun(ledger, run, request.goal),
        };
        try {
          launcher = await runtime.start(receiver, launch);
        } catch (error) {
          runtimeWhy = nativeFallback(settings.runtime, error);
          if (runtimeWhy === undefined || signal.aborted) throw error;
          runtime = deps.native ?? NATIVE;
          run.runtime = runtime.name; // as its row will say, for whoever holds it
          await ledger.append({
            type: WORK_EVENTS.runRuntime,
            body: {
              run: run.id,
              ...(taskId === null ? {} : { task: taskId }),
              runtime: runtime.name,
              why: runtimeWhy,
            },
          });
          deps.notice?.(`note: run ${run.id.slice(-8)}: ${runtimeWhy}`);
          launcher = await runtime.start(receiver, launch);
        }
        const terminal = launcher.place.terminal;
        if (terminal) {
          await ledger.recordTerminal(run.id, { runtime: runtime.name, ...terminal });
          // `take` typed into it stops the run like `stop <task>`, its task to its assigner; keys in
          // a terminal can come from anyone, so the stop is the harness's (P07 point 0.8).
          launcher.onTake = () => {
            if (signal.aborted) return;
            takenIn = terminal.address;
            takeStop.abort(
              new RunStop('stopped', `taken over in terminal ${terminal.address}`, 'task'),
            );
          };
        }
        // A terminal's header (P07 point 0.5): who, which task, where, and how to reach it.
        // Only show `type take` in interactive terminal managers, never in read-only native panes (R06 m1).
        launcher.show([
          `${PRODUCT_NAME} run ${run.id.slice(-8)}: ${request.agent ?? request.kind}${taskId === null ? '' : `, task ${taskId.slice(-8)}`}, lane ${lane.name}, effort ${used ?? asked}, runtime ${runtime.name}`,
          ...(runtime.name === NATIVE.name ? [] : [TERMINAL_FOOTER]),
        ]);
        await request.launched?.(run, launcher.process);
      }
      const under = launcher;
      receiver.open(token, identity, {
        ...(request.outputTypes ? { outputTypes: request.outputTypes } : {}),
        ...(request.doneLook
          ? {
              hold: request.doneLook.check !== undefined,
              sendBack: async (report: Report) => {
                if (sentBack.files) return undefined;
                const missing = await request.doneLook!.missing(run, report);
                if (missing.length === 0) return undefined;
                sentBack.files = true;
                return missingPrompt(missing, spec.tools);
              },
            }
          : {}),
      });
      // A turn still going ${REQUEST_STOP_MS / 1000} s (awake) after its request is stopped, and the
      // run still ends `waiting` (P06 point 0.11).
      const afterRequest = new AbortController();
      let cancelStop: (() => void) | undefined;
      const unlisten = receiver.whenRequested?.(run.id, () => {
        cancelStop = whenPassed(
          new AwakeDeadline(new AwakeClock(), deps.requestStopMs ?? REQUEST_STOP_MS),
          () => afterRequest.abort('request'),
          Math.min(AWAKE_TICK_MS, deps.requestStopMs ?? REQUEST_STOP_MS),
        );
      });
      const turnSignal = AbortSignal.any([signal, afterRequest.signal, paidStop.signal]);
      const timeoutMs = request.timeoutMs ?? settings.runs.turnTimeoutMs;
      let output: TurnOutput;
      let pidInfo: { pid?: number; startedAt?: number; ms: number };
      let recording: Promise<unknown> | undefined;
      under.show([turnLine(turn, `started (${kind})`)], 'working');
      try {
        const result = await runtime.deliver(under, {
          program: program.program,
          args: [...program.prefix, ...command.args],
          env,
          cwd: workDir,
          stdin: command.stdin,
          timeoutMs,
          // Past the turn's own limit, it never comes first.
          startTimeoutMs: settings.runs.startTimeoutMs + (printsAtEnd ? timeoutMs : 0),
          onLine: (stream, line) => {
            log.line(turn, stream, line);
            deps.watch?.line(run.id, line);
            if (stream === 'out' && paidMarker?.test(line)) paidStop.abort('paid use');
            if (stream === 'out') {
              const live = liveLineOf(line);
              if (live) under.show([live], 'working');
            }
          },
          // Recorded as it starts, so a run whose command is gone can be stopped (FR-11.12).
          onStart: (pid, startedAt) => {
            recording = ledger.recordProcess(run.id, turn, { pid, startedAt }, under.process);
            recording.catch(() => undefined);
            deps.watch?.started(run, turn, { pid, startedAt }, under.process);
          },
          signal: turnSignal,
        });
        await recording;
        output = {
          stdout: result.stdout,
          stderr: result.stderr,
          code: result.code,
          signal: result.signal,
          timedOut: result.timedOut,
          ...(result.error === undefined ? {} : { error: result.error }),
        };
        pidInfo = result;
        if (result.lost) {
          outcome.turns = turn;
          lastOutput = output;
          return {
            refused: 'interrupted',
            why: 'its launcher went away during the turn, and its agent with it',
          };
        }
        if (result.silent) {
          outcome.turns = turn;
          lastOutput = output;
          const hint =
            layerLabel(part.layer) === 'built-in'
              ? ''
              : '; if it prints only when it is done, set `prints_at_end = true` under [adapter] in its adapter.toml';
          return {
            refused: 'adapter-failure',
            why: `the tool printed nothing within ${settings.runs.startTimeoutMs / 1000} s and was stopped${hint}`,
          };
        }
      } finally {
        receiver.close(token);
        unlisten?.();
        cancelStop?.();
      }
      await receiver.settled?.(run.id);
      outcome.turns = turn;
      lastOutput = output;
      outcome.output = output;
      if (request.afterTurn) await request.afterTurn(run, turn).catch(() => undefined);
      let parsed: ParsedTurn = { actions: [], refusals: [] };
      try {
        parsed = await call('parseTurn', [output], ParsedTurnSchema);
      } catch (error) {
        if (!adapterFault(error)) throw error;
        parsed.failure = { kind: 'adapter', message: error.message };
      }
      const shown = parsed.actions.map((action) => renderAction(log.action(turn, action)));
      outcome.shown = shown;
      // After the actions are logged, so none is ever missing from both files.
      log.turnEnded();
      const writes = folderWrites(
        parsed.actions.flatMap((action) => action.writes ?? []),
        workDir,
        deps.home,
      );
      const turnEnded = receiver.received(run.id)
        ? 'report'
        : receiver.requested?.(run.id) !== undefined
          ? 'request'
          : output.timedOut
            ? 'time limit'
            : output.error !== undefined
              ? 'not started'
              : `no report (exit ${output.code ?? output.signal ?? 'none'})`;
      await ledger.append({
        type: 'run.turn',
        body: {
          run: run.id,
          ...(taskId === null ? {} : { task: taskId }),
          turn,
          command: [program.program, ...program.prefix, ...command.args],
          pid: pidInfo.pid ?? null,
          started_at: pidInfo.startedAt ? new Date(pidInfo.startedAt).toISOString() : null,
          ms: pidInfo.ms,
          exit: output.code,
          timed_out: output.timedOut,
          actions: parsed.actions.length,
          writes,
          refusals: parsed.refusals,
          ...(output.error ? { error: output.error } : {}),
          // Every prompt and how the turn ended (FR-11.24).
          prompt_kind: kind,
          prompt: message ?? spec.prompt,
          ended: turnEnded,
        },
      });
      under.show([...shown, turnLine(turn, `ended: ${turnEnded}`)], 'idle');
      await deps.watch?.turnEnded(run, turn, parsed.refusals);
      if (parsed.session !== undefined && outcome.session === undefined) {
        outcome.session = parsed.session;
        spec.session = parsed.session;
        await ledger.setRunSession(run.id, parsed.session);
      }
      // What changed in your colony during the turn: the run's where its actions show the write.
      const recorded = await recordFolder(ledger, deps.home);
      // A bare lane writes nothing into a person's folder (FR-09.20): such a write is undone.
      if (request.agent === 'bare')
        await refuseWrites(ledger, deps.home, run.id, recorded.recorded);
      // A resume of a session that isn't there ran nothing: no usage to count.
      if (parsed.sessionGone) return { turn, output, parsed };
      // Usage, with what the adapter reads after the turn (ADR-0030).
      let usage: Usage = null;
      try {
        const steps = await call('afterTurn', [spec], ToolStepsSchema);
        const after = await readToolSteps(steps, spec, { ...yours, ...outcome.toolEnv }, program);
        usage = await call('parseUsage', [output, after, previousTotals], UsageSchema);
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
        // Said, not dropped: what the adapter asked to read, or what it made of it, was refused.
        const line = `what the tool kept of the turn couldn't be read, so its usage is estimated: ${error.message}`;
        log.line(turn, 'err', `${COMMAND}: ${line}`);
        deps.notice?.(`note: run ${run.id.slice(-8)}: ${line}`);
      }
      const counted = usage ?? estimate(command.stdin, output);
      // The running totals move on with every turn, so the next turn's difference counts only
      // itself: to the tool's own totals, or by the estimate when its usage couldn't be read
      // (ADR-0030 point 1).
      if (counted.totals) previousTotals = counted.totals;
      else if (!usage) previousTotals = moveTotals(previousTotals, counted.amounts);
      outcome.usage = addUsage(outcome.usage, counted);
      return { turn, output, parsed };
    };

    /** A later turn of the same session, with `text` as its message (the runtime's `deliver`). */
    const deliver = async (text: string): Promise<TurnRecord> => {
      const result = await turnOnce(text, 'extra');
      if ('refused' in result) throw new AppError(`the next turn didn't start: ${result.why}`);
      return result;
    };

    /** The reply's text as the adapter reads it, or none. */
    const replyOf = async (output: TurnOutput): Promise<string | null> => {
      try {
        return (await callChecked(host, part, 'parseReport', [output], ReportTextSchema)).text;
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
        return null;
      }
    };

    /** The answer of a reviewer antctl reads itself, from what the tool kept of the turn. */
    const reviewOf = async (output: TurnOutput, look: Look): Promise<string> => {
      let found: ReviewResult = null;
      try {
        const steps = await callChecked(host, part, 'afterTurn', [spec], ToolStepsSchema);
        const env = { ...yours, ...outcome.toolEnv };
        const after = await readToolSteps(steps, spec, env, program);
        found = await callChecked(host, part, 'reviewResult', [output, after], ReviewResultSchema);
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
      }
      return reviewReply(found, look, workDir);
    };

    /** The reply as the rest of the run reads it: a built-in review's says who looked. */
    const textOf = async (output: TurnOutput): Promise<string | null> => {
      const look = request.look;
      if (look === undefined) return replyOf(output);
      const text = look.reads ? await reviewOf(output, look) : await replyOf(output);
      return text === null || text.trim() === '' ? text : saying(text, look);
    };

    /**
     * A flow step's turn read (P26 points 3 and 6): the answer from the command or the reply's block,
     * stored as the run's report with its answer, its outputs kept for the run's end. Undefined (with
     * `flowProblem` set) when the turn gave no answer I can read.
     */
    const flowEnd = async (
      output: TurnOutput,
      handed?: Report,
      /** True when the turn finished normally, so a missing answer may be implied (P27 point 4). */
      finished = false,
    ): Promise<RunOutcome | undefined> => {
      const text = await textOf(output);
      let turn = flowTurn(text, flow!.step, handed);
      // A one-answer step whose reply has no ANSWER line at all takes its one answer, with no
      // follow-up. A line naming something not allowed, or two answers, is still a problem.
      let implied = false;
      // A script's agent has its own reading, which knows a reply with no answer in it (P74).
      const only =
        flow!.step.answers.length === 1 && !repliesToScript(flow!.step)
          ? flow!.step.answers[0]
          : undefined;
      if (
        turn.problem?.why === 'missing' &&
        finished &&
        only !== undefined &&
        handed?.answer === undefined &&
        text !== null &&
        text.trim() !== '' &&
        !readAnswer(text, flow!.step).written
      ) {
        const closed = text.replace(/\s*\n\s*```\s*$/, '');
        turn = flowTurn(`${closed}\nANSWER: ${only}`, flow!.step, handed);
        implied = turn.problem === undefined && turn.report !== undefined;
      }
      if (turn.problem !== undefined || turn.report === undefined) {
        flowProblem = turn.problem ?? { why: 'missing' };
        return undefined;
      }
      flowProblem = undefined;
      flowOutputs = turn.outputs;
      let report = implied ? { ...turn.report, implied: true } : turn.report;
      const identity: RunIdentity = {
        run: run.id,
        task: taskId,
        runKind: request.kind,
        turn: outcome.turns,
        agent: request.agent ?? null,
        ...(external ? { external: true } : {}),
      };
      try {
        // Before the report: with the helper gone in between, a stored report means the step is done.
        if (report.status === 'done') await recordOutputs();
        // The command's own report was stored when it was handed in; only the reply's is stored here.
        if (!turn.fromCommand) await recordReport(ledger, identity, report, 'output');
      } catch (error) {
        // A question to someone who can't be asked gets the follow-up first (P27 point 4); after it,
        // it's an error of the step, said in its report.
        if (!(error instanceof AppError)) throw error;
        flowOutputs = [];
        if (!turn.fromCommand && redos > 0) {
          flowProblem = { why: 'unaskable', detail: error.message };
          return undefined;
        }
        report = {
          status: 'failed',
          summary: `its question couldn't be asked: ${error.message}`,
          outputs: [],
          unsure: 'none',
          next: 'none',
          answer: report.answer ?? 'needs-decision',
        };
        await recordReport(ledger, identity, report, 'output');
      }
      outcome.report = { report, via: turn.fromCommand ? 'command' : 'output' };
      if (request.afterReport) await request.afterReport(deliver);
      return end('report');
    };

    let message: string | undefined = resumed?.message;
    let kind: PromptKind = resumed ? 'resume' : 'brief';
    /** It started fresh once because its session was gone; never twice. */
    let startedFresh = false;
    /** The same run starts once more, with a fresh session and the whole brief. */
    const startFresh = (turn: number): void => {
      startedFresh = true;
      const line = 'its earlier session is gone, so it starts fresh';
      log.line(turn, 'err', `${COMMAND}: ${line}`);
      launcher?.show([`── ${line}`]);
      deps.notice?.(`note: run ${run.id.slice(-8)}: ${line}`);
      delete outcome.session;
      delete spec.session;
      spec.uuid = randomUUID();
      spec.prompt = resumed?.prompt ?? request.prompt;
      previousTotals = null;
      message = undefined;
      kind = 'brief';
    };
    /** Whether the tool would silently make a new session in place of the one to go on in. */
    const sessionLost = async (session: string): Promise<boolean> => {
      try {
        const check = await callChecked(
          host,
          part,
          'sessionCheck',
          [spec, session],
          SessionCheckSchema,
        );
        const steps = { commands: [check.command] };
        const { outputs } = await readToolSteps(steps, spec, yours, program);
        const said = outputs[check.command.id];
        return `${said?.stdout ?? ''}\n${said?.stderr ?? ''}`.includes(check.gone);
      } catch (error) {
        // Its adapter has no such check: the tool says so itself, or nobody can tell.
        if (error instanceof HostCallError) return false;
        throw error;
      }
    };
    if (resumed && (await sessionLost(resumed.session))) startFresh(1);
    for (;;) {
      const result = await turnOnce(message, kind);
      kind = 'message';
      if ('refused' in result) {
        outcome.why = result.why;
        if (result.refused === 'adapter-failure') outcome.failure = 'adapter';
        return end(result.refused);
      }
      const { output, parsed } = result;
      // The fullest reply: one asked again for its report may answer with only that.
      if (request.readReply) {
        const text = (await textOf(output)) ?? '';
        if (text.length > (outcome.reply ?? '').length) outcome.reply = text;
      }
      // The session it resumed isn't there, e.g. its run was cut off before the tool saved it.
      if (parsed.sessionGone && message !== undefined && !startedFresh && !signal.aborted) {
        startFresh(result.turn);
        continue;
      }
      // A limit error, and whether the turn went on for money (R18): the plan is empty then.
      let limit: Limit = { limited: false };
      try {
        limit = await callChecked(host, part, 'isLimitError', [output], LimitSchema);
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
      }
      if (limit.paid || paidStop.signal.aborted) onPaid = { resetAt: limit.resetAt };
      /** It may not take another turn: that one would cost money. */
      const spent = onPaid !== undefined && request.paidUse !== true;
      const outOfPlan = (): Promise<RunOutcome> => {
        outcome.limit = { ...limit, limited: true };
        outcome.why = `its plan is used up and it would go on for money, which isn't allowed for it (paid_use); ${paidCost(outcome.usage)}`;
        return end('out-of-quota');
      };
      // 1. A report handed in with the command ends the run, whatever came after it.
      const handedIn = receiver.received(run.id);
      const again =
        !spent &&
        !signal.aborted &&
        output.error === undefined &&
        !output.timedOut &&
        parsed.failure === undefined;
      if (handedIn && !flow) {
        const held = receiver.held?.(run.id) === true;
        // One that is stored already stays the run's: only a held one can be handed in again.
        const back = await lookAtDone(handedIn, again && held);
        if (back !== undefined) {
          receiver.reopen!(run.id);
          message = back;
          continue;
        }
        if (held) {
          // Stopped while its check ran: it ends stopped, as nobody knows how the check would go.
          if (signal.aborted) {
            outcome.why = stopped();
            return end(stopReason());
          }
          await recordReport(
            ledger,
            {
              run: run.id,
              task: taskId,
              runKind: request.kind,
              turn: outcome.turns,
              agent: request.agent ?? null,
              ...(external ? { external: true } : {}),
            },
            handedIn,
            'command',
          );
        }
        outcome.report = { report: handedIn, via: 'command' };
        if (request.afterReport) await request.afterReport(deliver);
        return end('report');
      }
      // A request ends the run `waiting` (ADR-0024): its answer starts the task's next run.
      const asked = receiver.requested?.(run.id);
      if (asked !== undefined) {
        outcome.why = `it raised request ${asked} and waits for the answer`;
        return end('waiting');
      }
      // It waits for its helpers with its turn over (P57): news of one starts its next run.
      rests = await ledger.restsOf(run.id);
      if (rests.length > 0) {
        outcome.why = `it waits for ${rests.length === 1 ? 'its helper' : `its ${rests.length} helpers`}`;
        return end('waiting');
      }
      // A flow step's answer, from the command (it wins) or the reply's block (P26 point 6).
      let flowTried = false;
      if (flow && handedIn?.answer !== undefined) {
        flowTried = true;
        const done = await flowEnd(output, handedIn);
        if (done) return done;
      }
      // 2. Stopped with the command, or the tool didn't start, or the turn ran out of time.
      if (signal.aborted) {
        outcome.why = stopped();
        return end(stopReason());
      }
      if (output.error !== undefined) {
        outcome.why = `the tool didn't start: ${output.error}`;
        outcome.failure = 'adapter';
        return end('adapter-failure');
      }
      if (output.timedOut) {
        // Stuck (ADR-0021, ADR-0022): it also catches a run that spins without going quiet.
        const limitMs = request.timeoutMs ?? settings.runs.turnTimeoutMs;
        outcome.why = `the turn ran past its time limit (${Math.round(limitMs / 1000)} s) and was stopped with everything it started`;
        return end('stuck', { stuck: 'time-limit' });
      }
      // Stopped in its turn because it may not spend; the files it changed stay.
      if (paidStop.signal.aborted) return outOfPlan();
      // 3. A limit error puts the run out of quota (ADR-0030 point 5).
      if (limit.limited) {
        outcome.limit = limit;
        outcome.why = limit.message ?? 'the tool hit its limit';
        return end('out-of-quota');
      }
      // 4. A failure that points at the adapter, or at the login.
      if (parsed.failure?.kind === 'adapter') {
        outcome.failure = 'adapter';
        outcome.why = parsed.failure.message;
        return end('adapter-failure');
      }
      if (parsed.failure?.kind === 'login') {
        outcome.failure = 'login';
        outcome.why = `not logged in: ${parsed.failure.message}`;
        return end('interrupted');
      }
      // A wake run hands in no report: its turn ending is its end (P06 point 0.17).
      if (taskId === null) {
        if (parsed.failure) {
          outcome.failure = parsed.failure.kind;
          outcome.why = parsed.failure.message;
          return end('interrupted');
        }
        const next = spent ? undefined : await request.nextMessage?.();
        if (next !== undefined) {
          message = next;
          continue;
        }
        return end('finished');
      }
      // 5. No command: a report in the last output (the fallback, ADR-0025 point 2). A flow step's
      // reply is read for its answer block instead.
      if (flow && !flowTried) {
        const done = await flowEnd(output, handedIn, parsed.failure === undefined);
        if (done) return done;
      }
      const printed = flow ? undefined : reportFromText(await textOf(output), request.outputTypes);
      if (printed) {
        const back = await lookAtDone(printed, again);
        if (back !== undefined) {
          message = back;
          continue;
        }
        if (signal.aborted) {
          outcome.why = stopped();
          return end(stopReason());
        }
        await recordReport(
          ledger,
          {
            run: run.id,
            task: taskId,
            runKind: request.kind,
            turn: outcome.turns,
            agent: request.agent ?? null,
            ...(external ? { external: true } : {}),
          },
          printed,
          'output',
        );
        outcome.report = { report: printed, via: 'output' };
        if (request.afterReport) await request.afterReport(deliver);
        return end('report');
      }
      if (parsed.failure) {
        outcome.failure = parsed.failure.kind;
        outcome.why = parsed.failure.message;
        return end('interrupted');
      }
      // A message for the run that came meanwhile is its next turn (FR-10.15).
      const next = spent ? undefined : await request.nextMessage?.();
      if (next !== undefined) {
        message = next;
        continue;
      }
      // 6. No report, but the turn finished normally and left work (a commit or changed files):
      // antctl writes the report from that work, no second turn (P19 point 10). Never for a flow
      // step, a failed or errored turn, or one with no reply and no work.
      if (!flow && request.workSeen && ((await textOf(output)) ?? '').trim() !== '') {
        const seen = await request.workSeen(run, outcome.turns);
        if (seen !== undefined) {
          // A STATUS the agent printed in a block that failed the check still counts: a printed
          // `partial` is never turned into `done` by the work seen (issue 2).
          const said = fieldsFromText((await textOf(output)) ?? '')
            ?.status?.trim()
            .toLowerCase();
          const kept = (STATUSES as readonly string[]).includes(said ?? '')
            ? (said as Report['status'])
            : 'done';
          const written: Report = {
            status: kept === 'needs-decision' ? 'partial' : kept,
            summary: seen,
            outputs: [],
            unsure: 'none',
            next: 'none',
            by: COMMAND,
          };
          const back = await lookAtDone(written, again);
          if (back !== undefined) {
            message = back;
            continue;
          }
          if (signal.aborted) {
            outcome.why = stopped();
            return end(stopReason());
          }
          await recordReport(
            ledger,
            {
              run: run.id,
              task: taskId,
              runKind: request.kind,
              turn: outcome.turns,
              agent: request.agent ?? null,
              ...(external ? { external: true } : {}),
            },
            written,
            'output',
          );
          outcome.report = { report: written, via: 'output' };
          if (request.afterReport) await request.afterReport(deliver);
          return end('report');
        }
      }
      // 7. Still none: asked once more (`report_redos`), then stuck with the raw output kept.
      if (spent) return outOfPlan();
      if (redos > 0) {
        redos--;
        message = flow
          ? followUpPrompt(
              flow.step,
              flowProblem?.why ?? 'missing',
              flowProblem?.ambiguous,
              flowProblem?.detail,
            )
          : redoPrompt(spec.tools);
        kind = 'redo';
        continue;
      }
      outcome.why = flow
        ? `no answer I can read after the follow-up (${flowProblem?.why ?? 'missing'}); it's an error of step ${flow.step.id}`
        : 'no valid report after asking again';
      const raw = await ledger.putBlob(
        `${lastOutput?.stdout ?? ''}\n--- stderr ---\n${lastOutput?.stderr ?? ''}`,
      );
      return end('stuck', { output: raw.hash, stuck: 'question' });
    }
  }
}

/**
 * Runs a tool's steps (`afterTurn`'s, or an interactive session's `sessionRecord`, P11 point 0.6) and
 * reads the session files they name, for the usage readers.
 */
export async function readToolSteps(
  steps: ToolSteps,
  spec: RunSpec,
  env: Record<string, string>,
  program: ResolvedProgram,
): Promise<AfterTurnInput> {
  const outputs: Record<string, CommandOutput> = {};
  for (const command of steps.commands ?? []) {
    outputs[command.id] = await runProgram({
      program: program.program,
      args: [...program.prefix, ...command.args],
      env: { ...env, ...(command.env ?? {}) },
      cwd: spec.cwd,
      ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
      timeoutMs: Math.round((command.timeoutSeconds ?? 30) * 1000),
    });
  }
  const specs = steps.files ?? [];
  const found = findSessionFiles(specs, spec.session, env);
  // Files that don't carry the session's id in their names: the newest, where the adapter asks.
  const rest = findNewestFiles(specs, env).filter(
    (one) => !found.some((other) => other.file === one.file),
  );
  const files = await readSessionFiles([...found, ...rest]);
  return { outputs, files };
}

/** Stores a report as the run's own (ADR-0023): redacted, origin `agent`, about its own task only. */
export async function recordReport(
  ledger: Ledger,
  identity: RunIdentity,
  report: Report,
  via: 'command' | 'output',
): Promise<void> {
  const { waitsFor, to, ...fields } = report;
  // A review's report says which task it reviews and, when it is, that it was same-vendor
  // (ADR-0015 point 4).
  const created =
    identity.task === null
      ? undefined
      : ((await ledger.taskCreated(identity.task))?.body as Record<string, unknown> | undefined);
  const review =
    typeof created?.reviews === 'string'
      ? {
          reviews: created.reviews,
          ...(created.same_vendor === true || (await wentToWriters(ledger, identity.task!))
            ? { same_vendor: true }
            : {}),
        }
      : {};
  await ledger.as(runCaller(identity)).append({
    type: WORK_EVENTS.report,
    body: {
      run: identity.run,
      task: identity.task,
      via,
      ...review,
      ...fields,
      ...(waitsFor ? { waits_for: waitsFor } : {}),
      ...(to ? { to } : {}),
    },
  });
}
