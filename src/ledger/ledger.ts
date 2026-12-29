// The ledger: the only code with SQL (ADR-0028, FR-12.05). Its API is async although node:sqlite is
// synchronous, so a later broker process only replaces this module's insides.
import type { Proposal } from '../sync/proposals.js';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  AGENT_KINDS,
  agentRef,
  badName,
  isAgentRef,
  parseAgentRef,
  type AgentKind,
  type AgentRef,
  type CreatorRef,
} from '../agents/names.js';
import {
  RUN_KINDS,
  actorOf,
  coreCaller,
  isIssuedCaller,
  localCaller,
  runCaller,
  type Caller,
  type RunIdentity,
  type RunKind,
} from '../cli/caller.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import {
  errorMove,
  firstMove,
  nextMove,
  timeoutMove,
  type AnswerSource,
  type EntryView,
  type FlowSnapshot,
  type Move,
  type SnapStep,
} from '../flows/engine.js';
import type { ScriptCall } from '../flows/script/calls.js';
import { isEffort, type Effort } from '../lanes/effort.js';
import type { ToolCap } from '../lanes/lanes-file.js';
import { COMMAND } from '../name.js';
import {
  START_TIME_TOLERANCE_MS,
  isAlive,
  ownStartTime,
  type ProcessId,
} from '../proc/start-time.js';
import type { ProcessInfo } from '../proc/tree.js';
import {
  SECRET_PATTERNS,
  credentialPatterns,
  type HiddenValue,
  type SecretPattern,
} from '../redact/patterns.js';
import { redactJson, redactText, type Redaction } from '../redact/redact.js';
import type { ReportOutput } from '../reports/report.js';
import {
  KEEP_SNAPSHOTS,
  backupsDir,
  findSnapshot,
  localDate,
  localStamp,
  pruneSnapshots,
  restoreTables,
  scrubSnapshots,
  snapshotFiles,
  snapshotSchema,
  takeSnapshot,
  vacuum,
  type CacheBlank,
} from './backups.js';
import { GENESIS_HASH, canonicalJson, chainHash, sha256, storedRowDigest } from './canonical.js';
import { checkPage, type RawRow } from './chain-page.js';
import {
  CHAIN_EVENTS,
  MAX_ACCEPTED,
  checkChains,
  firstProblem,
  isScrubbedBody,
  keptDigest,
  scrubbedBody,
  type ChainProblem,
  type ChainReport,
} from './chain.js';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  LATEST_SCHEMA,
  Db,
  loadMigrations,
  schemaVersion,
  type Migration,
} from './db.js';
import { uuidv7 } from './ids.js';
import {
  CHECK_KIND,
  FINAL_TASK_STATES,
  PRIORITIES,
  allowedMove,
  badKind,
  findWaitLoop,
  goalState,
  isFinalTask,
  type ClosedGoal,
  type EndReason,
  type Entity,
  type GoalState,
  type Priority,
  type RunState,
  type TaskKind,
  type TaskState,
} from './states.js';
import { loadSqlite } from './sqlite.js';

export { DEFAULT_BUSY_TIMEOUT_MS } from './db.js';
export { CHAIN_EVENTS, type ChainProblem, type ChainReport } from './chain.js';
export { KEEP_SNAPSHOTS } from './backups.js';

/** The event type of a recorded file change (ADR-0029). */
export const FILE_CHANGED = 'file.changed';

/** The cursor holding when file history last looked at your whole folder (ADR-0029 point 3). */
const FILE_SCAN_CURSOR = 'file-history.scan';

/** A lane's states (FR-08.08). Only `ready` lanes get work. */
export const LANE_STATES = ['ready', 'disabled', 'out-of-quota', 'paused', 'capped'] as const;
export type LaneState = (typeof LANE_STATES)[number];

/** The event type of a lane's state change (FR-08.08). */
export const LANE_STATE = 'lane.state';

/** The event type of a change to a tool's cap (FR-08.27): who set it, the cap and the one before. */
export const LANE_CAP = 'lane.cap';

/**
 * Who paused a lane (FR-08.08): you with `antctl lane pause`, or the harness after an adapter
 * failure (ADR-0017). Separate facts: one never clears the other.
 */
export const LANE_PAUSES = ['you', 'adapter'] as const;
export type LanePause = (typeof LANE_PAUSES)[number];

/** A lane's current state, from the cache of its latest `lane.state` row. */
/** A lane's pool's quota, as a fact of the lane (FR-08.08, FR-13.04). */
export const LANE_QUOTAS = ['fine', 'out', 'probing'] as const;
export type LaneQuota = (typeof LANE_QUOTAS)[number];

/**
 * The facts a lane's state is worked out from (FR-08.08, R02 B7), each kept apart so one never
 * overwrites another: installed and logged in (unknown until doctor looks), its pool's quota, and
 * the two pauses.
 */
export interface LaneFacts {
  installed: boolean | null;
  quota: LaneQuota;
  /** For a pool that's out: when it's expected back (ADR-0030 point 5). */
  until: string | null;
  pauses: LanePause[];
  /** Above its tool's cap (FR-08.27); false when left out. */
  capped?: boolean;
}

/**
 * A lane's state from its facts (FR-08.08): `paused` while a pause holds; `disabled` when its tool
 * isn't installed or logged in; `capped` while it's above its tool's cap (FR-08.27); `out-of-quota`
 * while its pool is out; else `ready` once doctor found its tool (a `probing` pool lets its one run
 * through), `disabled` until then.
 */
export function laneStateOf(facts: LaneFacts): LaneState {
  if (facts.pauses.length > 0) return 'paused';
  if (facts.installed === false) return 'disabled';
  if (facts.capped === true) return 'capped';
  if (facts.quota === 'out') return 'out-of-quota';
  // A lane doctor hasn't looked at gets no work until it has (FR-08.08).
  return facts.installed === true ? 'ready' : 'disabled';
}

/** The facts after a `lane.state` row, from those before it (a row from before keeps only its state). */
export function laneFactsAfter(
  before: LaneFacts | undefined,
  row: Pick<HistoryRow, 'actor' | 'body'>,
): LaneFacts {
  const body = row.body as Record<string, unknown>;
  const facts: LaneFacts = before
    ? { ...before, pauses: [...before.pauses] }
    : { installed: null, quota: 'fine', until: null, pauses: [] };
  if (typeof body.quota === 'string') {
    facts.installed = typeof body.installed === 'boolean' ? body.installed : null;
    facts.quota = (LANE_QUOTAS as readonly string[]).includes(body.quota)
      ? (body.quota as LaneQuota)
      : 'fine';
    facts.until = typeof body.until === 'string' ? body.until : null;
    facts.pauses = lanePauses(row);
    facts.capped = body.capped === true;
    return facts;
  }
  switch (body.state) {
    case 'ready':
      return { installed: true, quota: 'fine', until: null, pauses: [] };
    case 'disabled':
      return { ...facts, installed: false, pauses: [] };
    case 'out-of-quota':
      return {
        ...facts,
        quota: 'out',
        until: typeof body.until === 'string' ? body.until : null,
        pauses: [],
      };
    default:
      return { ...facts, pauses: lanePauses(row) };
  }
}

export interface LaneStateRow extends LaneFacts {
  lane: string;
  /** Worked out from its facts. */
  state: LaneState;
  /** Who set it (ADR-0006). */
  actor: string;
  at: string;
  historyId: string;
  /** For `out-of-quota`: when its pool is expected back (ADR-0030 point 5). */
  until: string | null;
  /** The pauses holding on it; none unless it's `paused`. */
  pauses: LanePause[];
}

/**
 * A change to a lane's facts. `state` is the short form: `ready` means installed with its pool
 * fine, `disabled` not installed, `out-of-quota` its pool out (with `until`), `paused` a pause.
 */
export interface LaneStateChange {
  lane: string;
  state?: LaneState;
  /** Installed and logged in, as doctor found it. */
  installed?: boolean;
  /** Its pool's quota. */
  quota?: LaneQuota;
  reason?: string;
  /** Leave the lane alone when it's in one of these states now. */
  unless?: readonly LaneState[];
  /** Change it only when it's in one of these states now (no state counts as none of them). */
  only?: readonly LaneState[];
  /** For `out-of-quota`: the expected reset time (ISO-8601). */
  until?: string;
  /** A pause it adds; by default an adapter failure's when `run` is given, else yours. */
  pause?: LanePause;
  /** For a pause after an adapter failure: the run that failed (ADR-0017). */
  run?: string;
  /** Above its tool's cap, or no longer (FR-08.27). */
  capped?: boolean;
  /**
   * For any other state: the pauses it clears. A lane stays paused while a pause it doesn't clear
   * holds, so a lane you paused stays paused until `lane resume` (FR-08.08).
   */
  clears?: readonly LanePause[];
}

/** The pauses holding after a `lane.state` row (FR-08.08). */
export function lanePauses(row: Pick<HistoryRow, 'actor' | 'body'>): LanePause[] {
  const body = row.body as { state?: unknown; pauses?: unknown } | null;
  if (body?.state !== 'paused') return [];
  if (Array.isArray(body.pauses)) {
    return LANE_PAUSES.filter((pause) => (body.pauses as unknown[]).includes(pause));
  }
  // A row from before the pauses were kept apart: the harness paused only after an adapter failure.
  return [row.actor === 'core' ? 'adapter' : 'you'];
}

/** The event types of tasks, runs and their transitions (ADR-0022). */
export const WORK_EVENTS = {
  taskCreated: 'task.created',
  runStarted: 'run.started',
  runSession: 'run.session',
  runRuntime: 'run.runtime-changed',
  runEnded: 'run.ended',
  transition: 'transition',
  refusedTransition: 'transition.refused',
  tokenIssued: 'token.issued',
  tokenRevoked: 'token.revoked',
  tokenRefused: 'token.refused',
  runRefused: 'run.refused',
  report: 'run.report',
  /** A turn's agent process as it starts: its pid and start time (ADR-0020). */
  runProcess: 'run.process',
  /** A task's owner, lane or effort changed by its assigner or you (FR-09.08, FR-09.26). */
  taskMoved: 'task.moved',
  /** What a `blocked` task waits for (FR-09.27). */
  taskWaits: 'task.waits',
  /** A live run to be stopped by whoever serves it (P06 point 0.21): the daemon acts on it. */
  runStop: 'run.stop',
  /** A task's brief as sent, redacted (FR-10.06); a new version is a new row. */
  taskBrief: 'task.brief',
  /**
   * What a run's start-up context loaded (P06 point 0.22): each file's layer, path and hash, and the
   * brief's hash, so the next run knows whether to resume; whether it resumed, and from which run.
   */
  runContext: 'run.context',
  /** A bare run's write in a person's folder, undone (FR-09.20). */
  writeRefused: 'run.write-refused',
  /** `antctl stop --all` (FR-11.27): no run starts until it's lifted. */
  holdSet: 'hold.set',
  holdLifted: 'hold.lifted',
  /**
   * The stuck watcher's cases (ADR-0021, FR-11.22): a run that waits for input, ends its turn with
   * a question instead of a report, goes quiet too long, or runs past its turn's time limit.
   */
  runStuck: 'run.stuck',
  /** Refusals the adapter read from a turn's output (FR-11.22). */
  runRefusal: 'run.refusal',
  /** A run's processes still alive after it ended (P06 phase 12). */
  runLeftovers: 'run.leftovers',
  /** A run's terminal under a terminal manager, once it started: its address and name (ADR-0019). */
  runTerminal: 'run.terminal',
  /** A launcher refused at its pipe: its handle unknown, used already or late (P07 point 0.4). */
  launchRefused: 'launcher.refused',
  /**
   * This folder's terminals a command's look at leftovers ended or removed (FR-11.12, P07 point
   * 0.7); the daemon's own are on its `daemon.reconciled` row.
   */
  terminalsCleared: 'terminals.cleared',
  /** A run that looks odd (a tap), then whom it was told to, who saw it and who let it be. */
  runOdd: 'run.odd',
  runOddTold: 'run.odd-told',
  runOddSeen: 'run.odd-seen',
  runOddLeft: 'run.odd-left',
} as const;

/**
 * The main session's rows (FR-12.22, P11 point 0.2): `desk.looked` each time a desk opens or
 * `desk --print` runs as you, with the place history had reached, the cursor of "since you last
 * looked".
 */
export const DESK_EVENTS = { looked: 'desk.looked' } as const;

/** How a run looks odd. */
export type OddCase = 'long-command' | 'repeated' | 'same-error' | 'over-time';

/** One place a tap can go to, by full id. */
export type OddTarget = `task:${string}` | `session:${string}` | 'you';

/** The note that a helper's run looks odd, sent to whoever started it. */
export interface Tap {
  /** The id of its `run.odd` history row. */
  id: string;
  run: string;
  task: string;
  /** The helper task's title. */
  title: string;
  case: OddCase;
  key: string;
  why: string;
  /** What it did when noticed. */
  now: string | null;
  last: string | null;
  at: string;
  /** The flow run the helper is a step of, if it is one. */
  flowRun: string | null;
  /** Who is above the helper, nearest first, always ending in `you`. */
  way: OddTarget[];
  /** Oldest first. */
  told: { to: OddTarget; at: string }[];
  /** `by`: an OddTarget, `shell` or `run:<id>`. */
  seen: { by: string; at: string }[];
  left: { by: string; at: string }[];
}

/** What the stuck watcher noticed (ADR-0021). */
export type StuckCase = 'waits-for-input' | 'question' | 'quiet' | 'time-limit';

/**
 * The daemon's own rows (ADR-0026, FR-11.07–FR-11.12): it started (its pid, start time and the
 * random name of its pipe, ADR-0012 §6), it stopped, and what its startup reconciliation found
 * and did, case by case.
 */
export const DAEMON_EVENTS = {
  started: 'daemon.started',
  stopped: 'daemon.stopped',
  reconciled: 'daemon.reconciled',
  /** Something you're told by the daemon (e.g. a broken checksum chain), with why. */
  alert: 'daemon.alert',
  /**
   * `antctl daemon stop` (FR-11.31): who asked the daemon with this pid to stop, written by the
   * caller before it tells the daemon; the daemon's `daemon.stopped` row names it.
   */
  stopAsked: 'daemon.stop-asked',
} as const;

/**
 * Pausing a person or process (FR-11.32): `agent.paused` by anyone, `agent.resumed` by anyone for
 * an agent's pause and by you for yours. A paused agent gets no new runs; its running run ends
 * normally. Its state is worked out from these rows.
 */
export const PAUSE_EVENTS = {
  paused: 'agent.paused',
  resumed: 'agent.resumed',
} as const;

/** Who paused a person or process, when, and why (FR-11.32). */
export interface AgentPause {
  by: string;
  at: string;
  why?: string;
}

/** The daemon holding this folder's lease (FR-11.09), and the pipe its `daemon.started` row names. */
export interface DaemonInfo {
  holder: ProcessId;
  since: string;
  /** Its pipe; none when its row is missing. */
  pipe: string | null;
}

/** A `stop --all` hold in force (FR-11.27): who set it and when. */
export interface Hold {
  by: string;
  at: string;
}

/** A `run.stop` row whose run is still running (P06 point 0.21): what the daemon acts on. */
export interface PendingStop {
  run: string;
  task: string | null;
  reason: 'stopped' | 'cancelled';
  /** For `stopped`: `stop <task>` (or a retire) or `stop --all`. */
  stop: 'task' | 'all' | undefined;
  why: string;
}

/**
 * Goals (FR-09.01, FR-09.14, FR-09.22): created with their text, project, priority, planner and
 * creator; a new priority or planner. Closing one is a goal `transition` (ADR-0022).
 */
export const GOAL_EVENTS = {
  created: 'goal.created',
  priority: 'goal.priority',
  planner: 'goal.planner',
} as const;

/**
 * A goal's plan (FR-09.02, ADR-0022 point 9): each version a row with the file's full text, who
 * wrote it and why, each key's task, and the keys it added and dropped.
 */
export const PLAN_EVENTS = {
  version: 'plan.version',
} as const;

/**
 * Flows (core-design section 5, P26 point 2): a flow file's version, a flow run's start, each entry
 * of a step with its task, each answer (once per entry), each output, live edits, the run's state
 * (`running`, `held`, `draining`, `ended`) and warnings. `side` and `driver` are defined for steps
 * 9 and 10 and not written yet. The flow tables are rebuilt from them (`rebuildFlowsInside`);
 * `flow_cost` is rebuilt with the usage caches.
 */
export const FLOW_EVENTS = {
  version: 'flow.version',
  started: 'flow.started',
  entry: 'flow.entry',
  answer: 'flow.answer',
  output: 'flow.output',
  edit: 'flow.edit',
  state: 'flow.state',
  warn: 'flow.warn',
  side: 'flow.side',
  driver: 'flow.driver',
  /** A schedule's start that failed (P63). */
  notStarted: 'flow.not-started',
  /** What a script's lead did while you were away, told in one line (P74). */
  told: 'flow.told',
} as const;

/** What a request to you for a flow's `you` step, or a held flow, is for (`purpose`). */
export const FLOW_YOU_PURPOSE = 'flow-you';
export const FLOW_HOLD_PURPOSE = 'flow-hold';

/** The run a `flow:<run>` assigner names; undefined for any other assigner. */
export function flowOfAssigner(assigner: string): string | undefined {
  return assigner.startsWith('flow:') && assigner.length > 5 ? assigner.slice(5) : undefined;
}

/** A flow run's states (core-design section 5). */
export const FLOW_STATES = ['starting', 'running', 'held', 'draining', 'ended'] as const;
export type FlowState = (typeof FLOW_STATES)[number];

/** A flow run as the cache holds it. */
export interface FlowRunRow {
  id: string;
  /** Its goal, in flow mode. */
  goal: string;
  flow: string;
  /** The hash of the version it runs on. */
  version: string;
  /** A version hash live edits leave alone; none when not pinned. */
  pin: string | null;
  input: string;
  inputKind: 'text' | 'file';
  project: string | null;
  state: FlowState;
  why: string;
  startedBy: string;
  startedAt: string;
  endedAt: string | null;
  /** `script`: its steps are the calls a script makes (P74); `harness`: its file lists them. */
  driver: string;
  /** How often its plan was changed while it ran (P74). */
  epoch: number;
  /** The entry of the run that started it as a part; none for a run of its own. */
  parentEntry: string | null;
}

/** What a script's run was started with, besides its script (P74). */
export interface ScriptOptions {
  /** Agents and commands of it at work at once; 0 for no limit. */
  atOnce: number;
  /** A command run when the script is done: it belongs to the run, so no script can drop it. */
  check?: string;
  /** The tokens after which no new agent of the run starts and it is held (`--budget`). */
  budget?: number;
  /** Whether its agents may have its plan changed while it runs, and who decides on that. */
  mayChange?: boolean;
  lead?: string;
  /** An agent gave the script with its start: its calls can't add to what a job gets of your own setup. */
  byAgent?: true;
  /** The parts the script and its agents were told of, as they were at the start. */
  parts?: unknown[];
}

/** One call of a script's run as the ledger holds it: its latest entry (a try after an error is a new one). */
export interface ScriptCallRow {
  entry: string;
  task: string;
  step: string;
  call: ScriptCall;
  /** How often the plan had been changed when it was made. */
  epoch: number;
  seq: number;
  /** Its answer; none while it is at work. */
  answer: string | null;
  source: string | null;
  raw: string;
  answeredSeq: number | null;
}

/** Everything the script's driver needs of a run (P74). */
export interface ScriptState {
  run: FlowRunRow;
  source: string;
  options: ScriptOptions;
  calls: ScriptCallRow[];
  outputs: FlowOutputRow[];
  /** What was decided on its plan while it ran, in order. */
  edits: { seq: number; at: string; by: string; patch: Record<string, unknown> }[];
}

/** An entry of a flow run, with its answer when it has one. */
export interface FlowEntryRow {
  id: string;
  run: string;
  step: string;
  pass: number;
  n: number;
  task: string;
  fromEntry: string;
  via: string;
  /** Its errors so far (`on_error` counts only these). */
  errors: number;
  /** When its step's `timeout` runs out; none without one. */
  dueAt: string | null;
  createdAt: string;
  seq: number;
  answer: string | null;
  source: AnswerSource | null;
  answeredAt: string | null;
  /** What a script's call is known by, and the turn of its conversation before this one (P74). */
  callId: string;
  carriedFrom: string;
  /** Answers that came after the first one and were ignored. */
  late: number;
  /** True when a one-answer step's reply named no answer and its only answer was taken (P27 point 4). */
  implied: boolean;
}

/** One output of a flow run's step. */
export interface FlowOutputRow {
  run: string;
  seq: number;
  name: string;
  entry: string;
  kind: 'text' | 'file';
  /** The text, or the file's path. */
  value: string;
  bytes: number;
}

export interface FlowCostRow {
  run: string;
  money: number;
  tokens: number;
  quota: number;
  warned: boolean;
}

export interface FlowVersionRow {
  flow: string;
  hash: string;
  source: string;
  recordedAt: string;
  valid: boolean;
}

/** A run's `--budget`: what was given, where it stands after any `go`, and the tokens used. */
export interface ScriptBudget {
  /** The run at the top, which the budget belongs to. */
  run: string;
  budget: number;
  limit: number;
  used: number;
}

/** A flow run (`?`) and the runs that are parts of it, however deep, each with its goal. */
const FLOW_TREE = `WITH RECURSIVE tree(id, goal) AS (
  SELECT id, goal FROM flow_runs WHERE id = ?
  UNION SELECT r.id, r.goal FROM flow_runs r
    JOIN flow_entries e ON e.id = r.parent_entry JOIN tree ON e.run = tree.id)`;

/** An entry whose `timeout` has run out (the daemon's cycle acts on it). */
export interface DueEntry {
  entry: string;
  run: string;
  task: string;
  step: string;
  dueAt: string;
}

/** Where a flow's steps take their lane from, for an actor whose lane isn't in the flow file. */
export type FlowLaneResolver = (owner: `person:${string}` | `process:${string}`) => string | null;

/** The flow module (parser and checker), loaded when a flow is first used: ordinary commands don't pay for it. */
let flowVersionModule: typeof import('../flows/version.js') | undefined;
const flowSnapshots = new Map<string, FlowSnapshot>();

/**
 * Inboxes, messages and requests (ADR-0024, ADR-0026; P06 points 0.9–0.12): anything for someone
 * is an `inbox.item` about the row it concerns; messages, requests and their answers and
 * withdrawals, escalations and outcomes are rows of their own; a retire passes on items, requests
 * and assignments.
 */
export const INBOX_EVENTS = {
  item: 'inbox.item',
  itemPassed: 'inbox.passed',
  message: 'message.sent',
  requestRaised: 'request.raised',
  requestAnswered: 'request.answered',
  requestWithdrawn: 'request.withdrawn',
  requestPassed: 'request.passed',
  /** A question passed up to the next agent's parent, or to the main session (P38 point 3). */
  requestUp: 'request.up',
  escalation: 'task.escalated',
  /** What became of an `in-review` task's output (e.g. a pull request `merged`), written as `core`. */
  outcome: 'task.outcome',
  /** A task's assigner passes on, when its assigner is retired (FR-14.10). */
  assignerPassed: 'task.assigner',
  /** An item handed out too often without being handled (FR-10.15): its sender is told. */
  failed: 'inbox.failed',
  /** A message that reached a run after it ended went on to its task's next run or its recipient (P33). */
  passedOn: 'inbox.passed_on',
} as const;

/**
 * The agent sessions that call antctl from outside every run (P38 point 1): one `session.started`
 * row when a session is first seen in a folder, `session.main` when it becomes the folder's main
 * session (the first live one, or by a takeover), and `session.ended` when it is over. Written as
 * the harness; `sessions` is a cache of them. `session.terminal` records the terminal it runs in
 * when a call finds it was not recorded, and `session.told` what the session was told (P42 point
 * 4): request ids, `delivered` into its terminal or `seen` as the banner.
 */
export const SESSION_EVENTS = {
  started: 'session.started',
  main: 'session.main',
  ended: 'session.ended',
  terminal: 'session.terminal',
  told: 'session.told',
  /** The session called antctl just now (P46 point 1): its last activity. */
  active: 'session.active',
  /** The session's name, from the terminal manager (P46 point 4). */
  name: 'session.name',
  /** A question sent to a session that isn't the one its work came from, and kept there (P46 point 2). */
  routed: 'session.routed',
  /** The session left antctl without closing (P48 point 6): it stops counting as an open session. */
  left: 'session.left',
  /** A left session is back (P48 point 6). */
  joined: 'session.joined',
} as const;

/**
 * Persons that stay on (P57): `kept.on` opens a kept conversation of a person in a goal, or outside
 * every goal, or wakes a sleeping one; `kept.run` names the run that goes on in it, whose session is
 * the conversation's; `kept.slept` lets it take nothing until it's on again; `kept.off` ends it.
 * Which ones there are is read from these rows (`Ledger.kept`).
 */
export const KEPT_EVENTS = {
  on: 'kept.on',
  run: 'kept.run',
  /** Its next turn starts a new session, from the handover note it carries. */
  renewed: 'kept.renewed',
  /** It was due to look around by itself, or for work, with what was found. */
  checked: 'kept.checked',
  slept: 'kept.slept',
  off: 'kept.off',
  /** Two that only talked were put to sleep, and who turned them on is asked (P57). */
  talked: 'kept.talked',
} as const;

/** A run ends its turn and waits for news of its helpers (P57): written by the run itself. */
export const RUN_RESTS = 'run.rests';

/** A job of the backlog was put first (P55). */
export const BACKLOG_FIRST = 'backlog.first';

/** What a person that is on does by itself (P57); with none of it, it only waits. */
export interface KeptCheck {
  /** How often it looks around (ms), and at what. */
  every?: number;
  what?: string;
  /** A command that says whether there's anything new: exit 0 is yes. */
  if?: string;
  /** It goes on finding work, until it used `budget` tokens in a day. */
  findWork?: boolean;
  budget?: number;
}

/** A kept conversation: a person that is on, or sleeps, in a goal or outside every goal. */
export interface KeptRow {
  id: string;
  agent: AgentRef;
  goal: string | null;
  project: string | null;
  state: 'on' | 'sleeping';
  /** It ends when its goal does, or only when someone turns it off. */
  until: 'goal' | 'off';
  /** Who turned it on, and when. */
  by: string;
  since: string;
  /** The runs that went on in it, oldest first. */
  runs: string[];
  /** What it does by itself. */
  check?: KeptCheck;
  /** When it was last due by itself, and whether there was something. */
  checked?: { at: string; kind: 'check' | 'work'; found: boolean };
  /** Its last renewal: after `run` a new session starts, from `note`. */
  renewed?: { run: string; why: string; note: string; at: string };
}

/** How an item reached a session (P42 point 4). */
export type ToldHow = 'delivered' | 'seen';

/**
 * Processes firing (ADR-0026; FR-01.08, FR-11.19; P06 point 0.18): each firing (a schedule, an
 * event or a message) is a `process.fired` row; one its `skip_if` check stopped is
 * `process.skipped` and starts no run; any other is a task under the process's goal.
 */
export const PROCESS_EVENTS = {
  fired: 'process.fired',
  skipped: 'process.skipped',
  /** One that couldn't fire, told once a reason. */
  notFired: 'process.not-fired',
} as const;

/**
 * Triggers (ADR-0026; FR-11.16, FR-11.29; P06 point 0.19): an event a modification trigger
 * returned, validated and written by the daemon, its payload `external`; a trigger that failed,
 * told to you once per failing stretch.
 */
export const TRIGGER_EVENTS = {
  event: 'trigger.event',
  failed: 'trigger.failed',
} as const;

/**
 * Steps after events (ADR-0011, FR-04.18; P11 point 0.13): a notice a step gave you. A step's own
 * events are rows of type `hook.<name>.<what>`; its messages are `message.sent` rows. Every row a
 * step's actions write carries the step as its actor, `mod:hooks/<name>`.
 */
export const HOOK_EVENTS = { notice: 'hook.notice' } as const;

/** The start of every actor a step after events writes as (ADR-0010 point 5). */
export const HOOK_ACTOR_PREFIX = 'mod:hooks/';

/** One thing a step after events returned, checked (P11 point 0.13). */
export type HookAction =
  | { type: 'message'; to: string; text: string; goal?: string | undefined }
  | { type: 'notice'; text: string }
  | { type: 'event'; what: string; payload?: unknown; goal?: string | undefined };

/** What an inbox item is (ADR-0024). */
export const ITEM_KINDS = [
  'message',
  'request',
  'answer',
  'report',
  'escalation',
  'alert',
  'notice',
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

/** Who an inbox item is for: you, a person or a process. */
export type Recipient = 'you' | `${AgentKind}:${string}`;

/** An item's delivery state (bookkeeping, ADR-0024); none recorded is `pending`. */
export const ITEM_STATES = ['pending', 'delivered', 'consumed', 'failed'] as const;
export type ItemState = (typeof ITEM_STATES)[number];

/** How an item goes with a task or a run (`inbox.route`, `inbox.to_run`). */
interface ItemRoute {
  route: 'task' | 'run';
  toRun?: string;
}

/** An inbox item as the cache and bookkeeping hold it. */
export interface InboxItem {
  id: string;
  recipient: Recipient;
  goal: string | null;
  task: string | null;
  kind: ItemKind;
  priority: Priority;
  /** The history row it's about. */
  about: string;
  /** Who it's from: you, an agent, `core`, or a run with no agent. */
  sender: string;
  /** The run that wrote what it's about; an item from its recipient's own run wakes no one. */
  byRun: string | null;
  /**
   * `task`: it goes with its task's live or next run (FR-10.15); `run`: it goes to the run in
   * `toRun`, and once that run has ended, to its task's next run (FR-10.27, ADR-0024).
   */
  route: 'task' | 'run' | null;
  /** The run it is for, when routed `run`. */
  toRun: string | null;
  request: string | null;
  createdAt: string;
  state: ItemState;
  attempts: number;
  run: string | null;
  dismissedAt: string | null;
}

/** What `sendToRuns` did: its message and, per run, the item written (FR-10.27, P33). */
export interface SentToRuns {
  /** None when no run was left to send to (nothing was written). */
  message: string | null;
  items: {
    run: string;
    item: string;
    route: 'task' | 'run' | null;
    /** The run had ended: its copy went to its task's next run or to its recipient. */
    passedOn: boolean;
    to: Recipient;
    task: string | null;
    agent: AgentRef | null;
  }[];
  /** The sending run, left out because a run doesn't message itself. */
  skipped: string[];
}

export const REQUEST_STATES = ['open', 'answered', 'withdrawn'] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

/** A request (FR-10.18–FR-10.24), its question and answer read from its rows. */
export interface RequestRow {
  id: string;
  asker: string;
  addressee: Recipient;
  goal: string | null;
  task: string | null;
  run: string | null;
  /** The task it asks (P38): the one that started the asker; none for you or a person by name. */
  toTask: string | null;
  /** The tasks it passed through on the way up, the asker's first. */
  chain: string[];
  /** The session a question for you was sent to when its own was gone, and stays with (P46 point 2). */
  routedTo: string | null;
  priority: Priority;
  state: RequestState;
  question: string;
  answer: string | null;
  answeredBy: string | null;
  why: string | null;
  createdAt: string;
  updatedAt: string;
}

const PRIORITY_RANK = "CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END";

/** The cursors of limit checks that said nothing new: `limits:<pool>:<via>` (ADR-0030 point 13). */
const LIMITS_CURSOR = 'limits:';

/** Two reset times this close are one: a tool works it out from now, so it moves by a little. */
const SAME_RESET_MS = 2 * 60_000;

/**
 * True when a reported window says what is stored: the same share, period and reset. While nothing
 * of a window is used its reset is only "a period from now", which says nothing new.
 */
function sameWindowReport(now: PoolWindowRow, window: Record<string, unknown>): boolean {
  if (window.used !== now.used) return false;
  if ((window.period ?? null) !== now.period || (window.minutes ?? null) !== now.minutes) {
    return false;
  }
  if (now.used === 0) return true;
  const resets = typeof window.resetsAt === 'string' ? window.resetsAt : null;
  if (resets === null || now.resetsAt === null) return resets === now.resetsAt;
  return Math.abs(Date.parse(resets) - Date.parse(now.resetsAt)) <= SAME_RESET_MS;
}

/** The `why` of a limit check's one-word turn (ADR-0030 point 13), which tells it from other runs. */
export const LIMIT_CHECK_WHY = 'limit check';

/** The event types of usage and quota pools (ADR-0030). */
export const QUOTA_EVENTS = {
  /** One per run: its lane, pool, effort used, amounts and the window shares reported. */
  usage: 'run.usage',
  /** A pool ran out: a limit error put it out until its reset (point 5). */
  threshold: 'quota.threshold',
  /** A check for a pool's reset that found it still out (point 6). */
  check: 'quota.check',
  /** A pool is back: its check passed (point 6). */
  reset: 'quota.reset',
  /** An out pool's reset passed, or its check found quota back: one run may go (FR-13.18). */
  probing: 'quota.probing',
  /** A pool dropped back below its spare threshold (point 7, FR-13.09). */
  freed: 'quota.freed',
  /** A window's share moved with the tokens behind it, and the pool's solve after it (point 4). */
  observation: 'quota.observation',
  /** A learned window size, lane weight or window written into lanes.toml (point 4). */
  learned: 'quota.learned',
  /** A check of a tool's limits on its own, with the window shares it reported, if any (P32). */
  report: 'quota.report',
  /** Windows that are another pool's, taken out of this one: their numbers stop counting. */
  disowned: 'quota.disowned',
} as const;

/** A pool's quota state (ADR-0030): `out` until its reset, or `ready`. */
export const POOL_STATES = ['out', 'probing', 'ready'] as const;
export type PoolState = (typeof POOL_STATES)[number];

/** A pool's state as the cache holds it; a pool that never ran out has none. */
export interface PoolStateRow {
  pool: string;
  state: PoolState;
  /** For `out`: its expected reset (ISO-8601). */
  until: string | null;
  /** Checks for its reset that failed since it ran out, for the back-off (point 6). */
  attempts: number;
  at: string;
  /** For `probing`: the run that took its gate with its start, until it ends (FR-13.18). */
  probeRun: string | null;
}

/** A pool's window as its agent tool last reported it (ADR-0030 point 4). */
export interface PoolWindowRow {
  pool: string;
  name: string;
  period: string | null;
  minutes: number | null;
  /** Share used, 0 to 1. */
  used: number;
  resetsAt: string | null;
  /** When it was reported. */
  at: string;
}

/** A run's usage as the cache holds it (ADR-0030 point 1). */
export interface UsageRow {
  run: string;
  /** None for a run without a task (a `wake` run). */
  task: string | null;
  lane: string;
  pool: string;
  goal: string | null;
  /** The effort level the run used; none on a lane without levels. */
  effortUsed: Effort | null;
  unit: 'tokens' | 'runs';
  source: 'reported' | 'estimated';
  amounts: Record<string, number>;
  at: string;
}

/** A pool's state to set, with its event and its lanes' states, in one transaction. */
export interface PoolChange {
  pool: string;
  /** `quota.threshold` or `quota.check` for `out`, `quota.probing`, `quota.reset` for `ready`. */
  event: (typeof QUOTA_EVENTS)['threshold' | 'check' | 'reset' | 'probing'];
  state: PoolState;
  /**
   * The pool's lanes: `out` sets each `out-of-quota` (a paused or disabled one keeps its state),
   * `ready` sets each `out-of-quota` one back to `ready`.
   */
  lanes: readonly string[];
  /** For `out`. */
  until?: string;
  attempts?: number;
  /** More about it, stored on the event (e.g. the run, the message, the window shares). */
  detail?: Record<string, unknown>;
}

/** The event types about who is calling (ADR-0023 §4, FR-03.21–FR-03.23). */
export const CALL_EVENTS = {
  /** A call without a token from inside a run's process tree, taken as that run's (point 0.2). */
  attributed: 'call.attributed',
  /** A command only you can run, refused to a run (FR-12.28). */
  refused: 'command.refused',
  /** The typed confirmation, refused (ADR-0009 §8). */
  confirmRefused: 'confirm.refused',
} as const;

/**
 * The agent and project registry (FR-14.06, FR-14.12, FR-15.19): who created or retired each
 * person and process, and who added each project, changed its folder or removed it. A person's or
 * process's name is never used twice; a removed project's name can be added again.
 */
export const REGISTRY_EVENTS = {
  personCreated: 'person.created',
  processCreated: 'process.created',
  personRetired: 'person.retired',
  processRetired: 'process.retired',
  projectAdded: 'project.added',
  projectChanged: 'project.changed',
  projectRemoved: 'project.removed',
} as const;

/**
 * Limits (FR-03.04, FR-03.14, ADR-0009 §1; P05 points 0.8–0.10): each change a row with its target
 * (`person:<name>`, `process:<name>` or `project:<name>`), key, value and setter, read back on
 * every read and checked against its digest and link; refusals; and a readable copy that differs
 * from the ledger.
 */
export const LIMIT_EVENTS = {
  set: 'limit.set',
  removed: 'limit.removed',
  refused: 'limit.refused',
  /** A retired setter's limit passing to its creator, or up the chain, or you (P05 point 0.13). */
  passed: 'limit.passed',
  /** A readable copy in a settings file that differs from the ledger (FR-03.04, FR-12.17). */
  mismatch: 'agent.mismatch',
} as const;

/**
 * The "don't ask" flags you set for an agent tool (`lane flags`): each set or reset as a row with
 * the tool, read back on every read and checked like a limit row. Only you write them, after the
 * typed confirmation; a session acting for you doesn't.
 */
export const TOOL_FLAG_EVENTS = {
  set: 'tool.flags-set',
  reset: 'tool.flags-reset',
} as const;

const TOOL_FLAG_TYPES: ReadonlySet<string> = new Set(Object.values(TOOL_FLAG_EVENTS));

/**
 * Grants (FR-03.18–FR-03.20, ADR-0012 §3; P05 point 0.11): each given or taken back as a row with
 * the agent, its kind (`credential`, `site` or `as`), its name and who gave it, read back on every
 * read and checked like a limit row; refusals; and a retired giver's grants passing on.
 */
export const GRANT_EVENTS = {
  given: 'grant.given',
  revoked: 'grant.revoked',
  refused: 'grant.refused',
  passed: 'grant.passed',
} as const;

/**
 * A credential's value stored with `antctl credential set` (FR-07.04, ADR-0012 §2, P08 point
 * 0.6): its name, the store and the variable it's passed under, never the value, so the ledger
 * knows every name.
 */
export const CREDENTIAL_EVENTS = {
  set: 'credential.set',
  /** A task kept `queued` because the password store can't be read (told to its assigner once). */
  wait: 'task.password-wait',
} as const;

/**
 * Disk cleanup and budgets (ADR-0013 §8–9, FR-06.08; P08 point 0.10): what the cleanup job removed,
 * a worktree it couldn't remove (told to a person with `disk-cleanup` in that project, else you),
 * and a task kept `queued` because a disk budget is used up (told to its assigner once).
 */
/**
 * A task's copy of the browser profile (ADR-0016 points 4–5): made and trimmed to its granted
 * sites, trimmed again after a revoke, deleted for a cookie the trim left; and a site's login kept
 * from a task's copy into the main profile.
 */
export const BROWSER_EVENTS = {
  copied: 'browser.copied',
  trimmed: 'browser.trimmed',
  refused: 'browser.copy-refused',
  kept: 'browser.login-kept',
} as const;

export const DISK_EVENTS = {
  cleaned: 'disk.cleaned',
  stuck: 'disk.stuck',
  wait: 'task.disk-wait',
  /**
   * A run's project folder whose copy into file history's store would go over the disk budget: its
   * changes are listed, not copied (P16 phase 2). You're told.
   */
  notCopied: 'disk.history-not-copied',
} as const;

/**
 * Merging (ADR-0014, FR-06.13, FR-06.14; P08 point 0.12): a merge made, refused (with the host's or
 * the harness's reason, and who asked), handed to you as a request, or stopped by a conflict, which
 * is an event for the task's assigner.
 */
export const MERGE_EVENTS = {
  merged: 'merge.done',
  refused: 'merge.refused',
  handed: 'merge.handed',
  conflict: 'merge.conflict',
  undone: 'merge.undone',
} as const;

/**
 * A task's worktree (ADR-0013 §1–3, FR-06.01–FR-06.03; P08 point 0.8): made at a run's start,
 * handed to another task with its uncommitted changes, and removed. The `worktrees` cache is
 * rebuilt from them.
 */
export const WORKTREE_EVENTS = {
  created: 'worktree.created',
  handover: 'worktree.handover',
  removed: 'worktree.removed',
} as const;

/** A worktree as the cache holds it. */
export interface WorktreeRow {
  /** Its folder in yours, forward slashes: `work/<project>/t/<id8>` or `work/<project>/<person>`. */
  path: string;
  project: string;
  /** A task's own, or a person's reused one (`mine`). */
  kind: 'task' | 'person';
  /** The agent it was made for. */
  agent: string | null;
  /** The task it belongs to now: its maker, or the one it was handed over to. */
  task: string | null;
  branch: string;
  /** The commit it was made from (or last switched to a new branch from). */
  base: string | null;
  /** The project's repository it's a worktree of. */
  repo: string;
  createdAt: string;
  /** When it was removed; none while it's there. */
  removedAt: string | null;
}

/**
 * Modifications that aren't loaded (FR-04.20, FR-04.21, ADR-0010 points 2 and 4; P05 point 0.15):
 * a part named like a core command, or one a run of an agent with `can_create_mods = false` last
 * changed, addressed (`to`) to whoever set that limit, or to you. A part switched off
 * (FR-04.16, ADR-0010 point 8; P11 point 0.12): `mod.rolled-back` with why and its errors, until a
 * change to its files, its maker told.
 */
export const MOD_EVENTS = {
  refused: 'mod.refused',
  rolledBack: 'mod.rolled-back',
} as const;

/**
 * After an update (FR-04.10, FR-16.06, ADR-0010 point 10, ADR-0031 point 5; P11 point 0.18): the
 * first command that opens the ledger after the app's version changed writes `app.version` as
 * `core`, with the version, a hash per built-in part and each example's version, and what changed
 * for you since the previous one.
 */
export const APP_EVENTS = { version: 'app.version' } as const;

/**
 * Lessons (FR-02.03, FR-02.04, FR-12.02; P09 phase 1): a lesson written with `antctl lesson
 * add`, with its id, file, person, task, run, project tag and origin, written as the caller; and a
 * `lesson` command refused (exit 3). A proposal (P09 phase 3): `lesson.proposed`, then the move
 * into `team/knowledge/` (`lesson.shared`, at once or on a `share` answer) or a request raised by
 * `core`. Your review (phase 4): `lesson.reviewed`, keeping, editing, dropping or promoting it. The
 * `lessons` cache is rebuilt from them.
 */
export const LESSON_EVENTS = {
  added: 'lesson.added',
  refused: 'lesson.refused',
  proposed: 'lesson.proposed',
  shared: 'lesson.shared',
  reviewed: 'lesson.reviewed',
} as const;

/**
 * The scorecard's rows (ADR-0030 point 11, FR-13.15, FR-13.16; P10 points 0.10–0.13): your
 * rating of a task with `antctl rate`, yours only, a later one replacing an earlier one (the
 * `ratings` cache holds the latest); and a kind the scorecard added to or removed from a lane's
 * strengths, with the numbers behind it.
 */
export const SCORE_EVENTS = {
  rated: 'task.rated',
  laneLearned: 'lane.learned',
} as const;

/** Your yes, no or undo to a suggestion of the check-up; a no holds while `sig` is the same. */
export const CHECKUP_EVENTS = { answered: 'checkup.answered' } as const;

/** One entry of a flow of steps with its answer, as the check-up measures it. */
export interface StepJob {
  entry: string;
  run: string;
  flow: string;
  step: string;
  /** The entry it came from; empty for the first. */
  fromEntry: string;
  answer: string;
  /** How the answer came: `report`, `exit`, `timeout`, `error`, `move` or `reserved`. */
  source: string;
  at: string;
  rating: Rating | null;
  /** The runs of its task, oldest first, each with what says how it went. */
  runs: { lane: string; failedReport: boolean; checked: 'passed' | 'failed' | null }[];
}

/** Your rating of a task (FR-13.15). */
export const RATINGS = ['good', 'bad'] as const;
export type Rating = (typeof RATINGS)[number];

/**
 * A final task as the scorecard counts it (ADR-0030 point 11, P10 point 0.10): under the lane,
 * person and effort of the run that ended it (the effort used, else the one asked, on a lane with
 * no levels), with its kind, goal and project, your rating, and the numbers of its runs.
 */
export interface ScoreFact {
  task: string;
  kind: string | null;
  state: TaskState;
  goal: string | null;
  project: string | null;
  /** When it became final. */
  at: string;
  lane: string;
  /** The ending run's agent: `person:<name>`, `process:<name>` or `bare`. */
  person: string;
  effort: Effort | null;
  rating: Rating | null;
  /** Its runs' `failed` reports. */
  failed: number;
  /** Reviews of it (`--reviews` tasks) whose outputs asked for changes. */
  changes: number;
  /** Turns that asked a run again for a valid report. */
  redos: number;
  stuck: number;
  interrupted: number;
  /** Its runs' turns' time, in ms. */
  ms: number;
  /** Whether its last run's work was checked (P71 point 6); null for a flow's step, which has its flow's. */
  checked?: 'passed' | 'failed' | 'none' | null;
  /** Its last run's agent handed in no report, and antctl wrote it. */
  noReport?: boolean;
  /** Its last run's report names a file that wasn't there. */
  missing?: boolean;
  /** Its runs' usage, each with its lane for the weight. */
  usage: Pick<UsageRow, 'lane' | 'unit' | 'amounts'>[];
}

/** What a lesson proposal's request is for (ADR-0024), and the answers it takes (FR-02.07). */
export const LESSON_PROPOSAL = 'lesson-proposal';
export const PROPOSAL_ANSWERS = ['share', 'keep', 'drop'] as const;
export type ProposalAnswer = (typeof PROPOSAL_ANSWERS)[number];

/** A lesson's file moving (a share or a promotion): its new path, written already, and who moved it. */
export interface LessonMove {
  path: string;
  movedFrom: string;
  /** `you` or a person's name. */
  by: string;
}

/** What you did with a lesson in `antctl review` (FR-02.10; P09 point 0.7). */
export const REVIEW_ACTIONS = ['keep', 'edit', 'drop', 'promote'] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

/** A lesson as the cache holds it (P09 phase 1). */
export interface LessonRow {
  /** Its UUIDv7, kept wherever it moves. */
  id: string;
  /** Its file in your colony, forward slashes. */
  path: string;
  person: string;
  status: 'unreviewed' | 'reviewed';
  /** The origin of the row that wrote it; `lessonOrigin` reads the one that counts. */
  origin: Origin;
  project: string | null;
  task: string | null;
  run: string | null;
  title: string;
  addedAt: string;
  /** When its file was found deleted; none while it's there. */
  goneAt: string | null;
}

/** A lesson to record: what `antctl lesson add` wrote. */
export interface NewLesson {
  id: string;
  path: string;
  person: string;
  title: string;
  status: 'unreviewed' | 'reviewed';
  project?: string | undefined;
  /** The calling run's task, when it has one. */
  task?: string | undefined;
}

/**
 * The rows a restore keeps when they were written after its snapshot (FR-03.17, FR-12.26; P05
 * point 0.12): limits, grants and the registry they refer to. A scrub can't blank them.
 */
const KEPT_BY_RESTORE: readonly string[] = [
  ...Object.values(REGISTRY_EVENTS),
  LIMIT_EVENTS.set,
  LIMIT_EVENTS.removed,
  LIMIT_EVENTS.passed,
  GRANT_EVENTS.given,
  GRANT_EVENTS.revoked,
  GRANT_EVENTS.passed,
  CREDENTIAL_EVENTS.set,
  ...Object.values(TOOL_FLAG_EVENTS),
];

/** A restore's copy of a kept row carries the original's id, actor and time in `restored`. */
export interface RestoredFrom {
  id: string;
  actor: string;
  at: string;
}

/** The original of a row a restore copied, if it is such a copy. */
export function restoredFrom(row: { body: unknown }): RestoredFrom | undefined {
  const restored = (row.body as { restored?: unknown } | null)?.restored;
  if (typeof restored !== 'object' || restored === null) return undefined;
  const { id, actor, at } = restored as Record<string, unknown>;
  return typeof id === 'string' && typeof actor === 'string' && typeof at === 'string'
    ? { id, actor, at }
    : undefined;
}

/** When a row was first written: a restore's copy keeps its original's time. */
export function writtenAt(row: { at: string; body: unknown }): string {
  return restoredFrom(row)?.at ?? row.at;
}

/** What a break in the checksum chain means for one row read on its own. */
const ROW_PROBLEMS: Readonly<Record<ChainProblem['kind'], string>> = {
  changed: "doesn't match its checksum",
  link: "doesn't follow from the row before it",
  missing: 'follows a row that is gone',
};

const CREATED: Record<AgentKind, string> = {
  person: REGISTRY_EVENTS.personCreated,
  process: REGISTRY_EVENTS.processCreated,
};
const RETIRED: Record<AgentKind, string> = {
  person: REGISTRY_EVENTS.personRetired,
  process: REGISTRY_EVENTS.processRetired,
};

/**
 * The rows only the harness writes, through the ledger's own methods: a run writes none of them
 * itself, whatever its kind. Every other row a run writes is about its own run (and its own task,
 * when it has one); agent commands carry their own rules on top (ADR-0023 point 6).
 */
const HARNESS_ONLY: ReadonlySet<string> = new Set([
  ...Object.values(WORK_EVENTS).filter((type) => type !== WORK_EVENTS.report),
  ...Object.values(GOAL_EVENTS),
  ...Object.values(DAEMON_EVENTS),
  ...Object.values(PLAN_EVENTS),
  ...Object.values(FLOW_EVENTS),
  ...Object.values(INBOX_EVENTS),
  ...Object.values(SESSION_EVENTS),
  KEPT_EVENTS.run,
  KEPT_EVENTS.renewed,
  KEPT_EVENTS.checked,
  KEPT_EVENTS.talked,
  ...Object.values(PROCESS_EVENTS),
  ...Object.values(TRIGGER_EVENTS),
  ...Object.values(QUOTA_EVENTS),
  ...Object.values(REGISTRY_EVENTS),
  ...Object.values(CALL_EVENTS),
  ...Object.values(LIMIT_EVENTS),
  ...Object.values(TOOL_FLAG_EVENTS),
  ...Object.values(GRANT_EVENTS),
  ...Object.values(CREDENTIAL_EVENTS),
  ...Object.values(DISK_EVENTS),
  ...Object.values(BROWSER_EVENTS),
  ...Object.values(MERGE_EVENTS),
  ...Object.values(MOD_EVENTS),
  ...Object.values(APP_EVENTS),
  ...Object.values(LESSON_EVENTS),
  ...Object.values(SCORE_EVENTS),
  LANE_STATE,
  LANE_CAP,
  FILE_CHANGED,
  'run.turn',
  'run.config-changed',
]);

/**
 * Rows a scrub can't blank: every field is kept, since limits, grants and the creation tree refer
 * to them (P05 point 0.12).
 */
const KEEPS_ALL: ReadonlySet<string> = new Set(KEPT_BY_RESTORE);

/** The fields of a pool's event a scrub keeps: all but the limit error's message. */
const POOL_KEEPS = [
  'pool',
  'state',
  'until',
  'attempts',
  'lanes',
  'via',
  'run',
  'lane',
  'reached',
  'reason',
  'reset_from',
  'shares',
  'windows',
  'window',
  'percent',
  'threshold',
];

/**
 * What a scrub keeps of a row, by its type (FR-12.15): the fields state is rebuilt from (ids,
 * states, end reasons, causes, pauses, processes) and the ids that tie it to other rows. Every
 * other field is text, which a scrub blanks; a row of a type not listed is all text.
 */
const SCRUB_KEEPS: Readonly<Record<string, readonly string[]>> = {
  [CHECKUP_EVENTS.answered]: ['id', 'answer', 'kind', 'sig'],
  [WORK_EVENTS.taskCreated]: [
    'task',
    'kind',
    'lane',
    'goal',
    'project',
    'owner',
    'assigner',
    'parent',
    // Who started it (P38): the main session, or the task whose run started it.
    'session',
    'started_by',
    'chain',
    'effort',
    'waits_for',
    'quiet_minutes',
    'expect_minutes',
    'key',
    'fresh',
    'backlog',
    'worktree',
    'reviews',
    'same_vendor',
    'fallback_any_vendor',
    'fallback',
    'lane_named',
    'paid_use',
    'own_setup',
    'review',
    // The tool level and base the task asked for (P22); the base file's path stays text.
    'tools',
    'base',
    // A flow's entry task points at its entry (P26).
    'flow_entry',
  ],
  [FLOW_EVENTS.version]: ['flow', 'hash', 'valid'],
  [FLOW_EVENTS.started]: [
    'run',
    'goal',
    'flow',
    'version',
    'pin',
    'input_kind',
    'started_by',
    'state',
    'driver',
    'parent_entry',
    // Where the run hangs in a folder's tree (P40 point 7): the main session, or the task whose run started it.
    'session',
    'from_task',
    // The folder's commit and changed files when the run started (P42 point 7).
    'changes_base',
  ],
  [FLOW_EVENTS.entry]: [
    'run',
    'entry',
    'step',
    'pass',
    'n',
    'task',
    'from_entry',
    'via',
    'branch',
    'fork',
    'retry',
    'carried_from',
    'due_at',
    'retried',
    'errors',
  ],
  [FLOW_EVENTS.answer]: ['run', 'entry', 'answer', 'source', 'late', 'by', 'implied'],
  [FLOW_EVENTS.output]: ['run', 'entry', 'name', 'kind', 'bytes'],
  [FLOW_EVENTS.edit]: ['run', 'by'],
  [FLOW_EVENTS.state]: ['run', 'state', 'why', 'by'],
  [FLOW_EVENTS.warn]: ['run', 'what'],
  [FLOW_EVENTS.side]: ['run'],
  [FLOW_EVENTS.driver]: ['run', 'driver', 'epoch', 'version'],
  [FLOW_EVENTS.notStarted]: ['flow', 'why'],
  [PROCESS_EVENTS.notFired]: ['process', 'why'],
  [FLOW_EVENTS.told]: ['flow', 'run', 'why'],
  [RUN_RESTS]: ['run', 'task', 'on'],
  [BACKLOG_FIRST]: ['task', 'by'],
  [KEPT_EVENTS.on]: ['kept', 'agent', 'goal', 'project', 'until', 'by'],
  [KEPT_EVENTS.run]: ['kept', 'run', 'by'],
  [KEPT_EVENTS.renewed]: ['kept', 'agent', 'run', 'why', 'note'],
  [KEPT_EVENTS.checked]: ['kept', 'agent', 'kind', 'found', 'text'],
  [KEPT_EVENTS.slept]: ['kept', 'agent', 'by'],
  [KEPT_EVENTS.off]: ['kept', 'agent', 'by', 'why'],
  [KEPT_EVENTS.talked]: ['agents', 'messages', 'goal', 'why'],
  [WORKTREE_EVENTS.created]: ['path', 'project', 'kind', 'agent', 'task', 'branch', 'base', 'repo'],
  [WORKTREE_EVENTS.handover]: ['path', 'from', 'to', 'branch', 'base', 'why'],
  [WORKTREE_EVENTS.removed]: ['path', 'task', 'why'],
  [LESSON_EVENTS.added]: ['id', 'path', 'person', 'status', 'task', 'run', 'project', 'origin'],
  [LESSON_EVENTS.refused]: ['by', 'run', 'task', 'command', 'person', 'project'],
  [LESSON_EVENTS.proposed]: ['id', 'path', 'person', 'route', 'to', 'request', 'run', 'task'],
  [LESSON_EVENTS.shared]: ['id', 'path', 'moved_from', 'shared_by', 'request', 'run', 'task'],
  [LESSON_EVENTS.reviewed]: ['id', 'path', 'action', 'to', 'moved_from', 'by'],
  [SCORE_EVENTS.rated]: ['task', 'rating', 'by'],
  [SCORE_EVENTS.laneLearned]: [
    'lane',
    'key',
    'kind',
    'change',
    'tasks',
    'passed',
    'rate',
    'since',
    'value',
    'previous',
  ],
  // The scorecard reads a turn's time and whether it asked again for a report (P10 point 0.10).
  'run.turn': ['run', 'task', 'turn', 'ms', 'prompt_kind'],
  [DISK_EVENTS.cleaned]: ['worktrees', 'browser', 'output', 'pruned', 'freed'],
  [BROWSER_EVENTS.copied]: ['task', 'sites', 'cleared', 'bytes', 'ms'],
  [BROWSER_EVENTS.trimmed]: ['task', 'sites', 'removed', 'cleared'],
  [BROWSER_EVENTS.refused]: ['task', 'left'],
  [BROWSER_EVENTS.kept]: ['task', 'site', 'cookies', 'origins', 'by'],
  [DISK_EVENTS.stuck]: ['path', 'project', 'task', 'to', 'tries'],
  [DISK_EVENTS.wait]: ['task', 'budget', 'used', 'on'],
  [CREDENTIAL_EVENTS.wait]: ['task'],
  [DISK_EVENTS.notCopied]: ['task', 'run', 'project', 'budget'],
  [MERGE_EVENTS.merged]: ['task', 'by', 'route', 'pr', 'commit', 'merged_as', 'main', 'method'],
  [MERGE_EVENTS.refused]: ['task', 'target', 'by', 'commit', 'pr'],
  [MERGE_EVENTS.handed]: ['task', 'request'],
  [MERGE_EVENTS.conflict]: ['task', 'by', 'commit', 'main'],
  [MERGE_EVENTS.undone]: ['task', 'by', 'commit', 'reverted_as', 'main'],
  [WORK_EVENTS.taskMoved]: ['task', 'owner', 'lane', 'effort', 'by'],
  [DESK_EVENTS.looked]: ['place', 'run', 'lane'],
  [WORK_EVENTS.taskWaits]: ['task', 'run', 'kind', 'value'],
  [WORK_EVENTS.taskBrief]: ['task'],
  [WORK_EVENTS.runStop]: ['run', 'task', 'reason', 'stop', 'by'],
  [WORK_EVENTS.runContext]: [
    'run',
    'task',
    'files',
    'brief_hash',
    'resumed_from',
    'session',
    'abilities',
    'size',
    'items',
  ],
  [WORK_EVENTS.writeRefused]: ['run', 'files'],
  [WORK_EVENTS.runOdd]: ['run', 'task', 'case'],
  [WORK_EVENTS.runOddTold]: ['run', 'task', 'tap', 'to'],
  [WORK_EVENTS.runOddSeen]: ['run', 'task', 'tap', 'by'],
  [WORK_EVENTS.runOddLeft]: ['run', 'task', 'tap', 'by'],
  [WORK_EVENTS.runStuck]: ['run', 'task', 'case', 'quiet_ms', 'threshold_ms', 'stopped'],
  [WORK_EVENTS.runRefusal]: ['run', 'task', 'turn'],
  [WORK_EVENTS.runLeftovers]: ['run', 'task', 'processes'],
  [WORK_EVENTS.holdSet]: ['by'],
  [WORK_EVENTS.holdLifted]: ['by', 'set_by'],
  [DAEMON_EVENTS.started]: ['pid', 'started_at', 'pipe', 'version'],
  [DAEMON_EVENTS.stopped]: ['pid', 'why'],
  [DAEMON_EVENTS.alert]: ['why'],
  [DAEMON_EVENTS.reconciled]: [
    'runs',
    'processes',
    'terminals',
    'leases',
    'pruned',
    'pending',
    'chain',
    'snapshot',
    'previous',
  ],
  [GOAL_EVENTS.created]: [
    'goal',
    'project',
    'priority',
    'planner',
    'creator',
    'process',
    'mode',
    'one_off',
    'flow',
  ],
  [PROCESS_EVENTS.fired]: [
    'firing',
    'process',
    'cause',
    'due',
    'type',
    'about',
    'trigger',
    'event_task',
    'event_goal',
    'schedule',
    'item',
    'items',
    'task',
    'goal',
    'check',
  ],
  [PROCESS_EVENTS.skipped]: ['firing', 'process', 'check'],
  [TRIGGER_EVENTS.event]: ['event', 'trigger', 'type', 'goal'],
  [MOD_EVENTS.rolledBack]: ['part', 'kind', 'name', 'layer', 'version', 'maker', 'strikes'],
  [APP_EVENTS.version]: [
    'version',
    'previous',
    'parts',
    'examples',
    'changed',
    'examples_changed',
    'overrides',
    'copies',
  ],
  [TRIGGER_EVENTS.failed]: ['trigger', 'failures'],
  [GOAL_EVENTS.priority]: ['goal', 'priority', 'previous'],
  [GOAL_EVENTS.planner]: ['goal', 'planner', 'previous'],
  [PLAN_EVENTS.version]: ['goal', 'version', 'by', 'tasks', 'added', 'dropped'],
  [WORK_EVENTS.transition]: ['entity', 'id', 'from', 'to', 'cause', 'wait'],
  [WORK_EVENTS.refusedTransition]: ['entity', 'id', 'from', 'to', 'cause'],
  [WORK_EVENTS.runStarted]: [
    'run',
    'task',
    'lane',
    'kind',
    'effort',
    'effort_used',
    'holder',
    'agent',
    'pipe',
    'probe',
    'runtime',
    'external',
    'credentials',
    'ask',
    'cwd',
    'space',
    'tools',
    'base',
  ],
  [WORK_EVENTS.runSession]: ['run', 'task', 'session'],
  [WORK_EVENTS.runRuntime]: ['run', 'task', 'runtime', 'why'],
  [WORK_EVENTS.launchRefused]: ['hash', 'run', 'pid'],
  [WORK_EVENTS.terminalsCleared]: ['terminals', 'by'],
  [WORK_EVENTS.runTerminal]: ['run', 'task', 'runtime', 'address', 'name'],
  [WORK_EVENTS.runEnded]: [
    'run',
    'task',
    'reason',
    'failure',
    'output',
    'commit_output',
    'checked',
  ],
  [WORK_EVENTS.runProcess]: ['run', 'task', 'turn', 'pid', 'started_at', 'launcher'],
  [WORK_EVENTS.tokenIssued]: ['hash', 'run', 'task', 'turn', 'agent'],
  [WORK_EVENTS.tokenRevoked]: ['hash', 'run', 'task'],
  [WORK_EVENTS.tokenRefused]: ['hash'],
  [WORK_EVENTS.runRefused]: ['run', 'task'],
  [WORK_EVENTS.report]: [
    'run',
    'task',
    'status',
    'via',
    'waits_for',
    'to',
    'reviews',
    'same_vendor',
    // The answer a flow step's report gave (P26).
    'answer',
    'implied',
    // `antctl` when the harness wrote the report from the run's work (P19 point 10).
    'by',
  ],
  [INBOX_EVENTS.item]: [
    'item',
    'to',
    'goal',
    'task',
    'kind',
    'priority',
    'about',
    'from',
    'run',
    'route',
    'to_run',
    'request',
  ],
  [INBOX_EVENTS.itemPassed]: ['item', 'to', 'previous'],
  [INBOX_EVENTS.message]: [
    'message',
    'from',
    'to',
    'goal',
    'task',
    'door',
    'caller_class',
    'priority',
    'run',
  ],
  [INBOX_EVENTS.requestRaised]: [
    'request',
    'from',
    'to',
    'goal',
    'task',
    'run',
    'priority',
    'via',
    'purpose',
    'lanes',
  ],
  [INBOX_EVENTS.requestAnswered]: ['request', 'by'],
  [INBOX_EVENTS.requestWithdrawn]: ['request'],
  [INBOX_EVENTS.requestPassed]: ['request', 'to', 'previous'],
  [INBOX_EVENTS.escalation]: ['escalation', 'task', 'goal', 'from', 'to', 'run'],
  [INBOX_EVENTS.outcome]: ['task', 'outcome'],
  [INBOX_EVENTS.assignerPassed]: ['task', 'assigner', 'previous'],
  [INBOX_EVENTS.failed]: ['item', 'to', 'attempts'],
  [INBOX_EVENTS.passedOn]: ['item', 'message', 'run', 'task', 'to'],
  [QUOTA_EVENTS.usage]: [
    'run',
    'task',
    'lane',
    'pool',
    'goal',
    'effort_used',
    'unit',
    'source',
    'amounts',
    'windows',
    'totals',
  ],
  [QUOTA_EVENTS.threshold]: POOL_KEEPS,
  [QUOTA_EVENTS.check]: POOL_KEEPS,
  [QUOTA_EVENTS.probing]: POOL_KEEPS,
  [QUOTA_EVENTS.reset]: POOL_KEEPS,
  [QUOTA_EVENTS.freed]: POOL_KEEPS,
  [QUOTA_EVENTS.observation]: [
    'pool',
    'window',
    'kind',
    'from',
    'to',
    'delta',
    'tokens',
    'run',
    'solution',
    'outliers',
    'left_out',
    'cache_read_weight',
  ],
  [QUOTA_EVENTS.learned]: ['pool', 'lane', 'window', 'key', 'value', 'previous', 'observations'],
  [QUOTA_EVENTS.report]: ['pool', 'tool', 'via', 'windows', 'failed', 'told'],
  [QUOTA_EVENTS.disowned]: ['pool', 'windows'],
  [LANE_CAP]: ['tool', 'cap', 'previous'],
  [LANE_STATE]: [
    'lane',
    'state',
    'previous',
    'until',
    'pauses',
    'cause',
    'run',
    'installed',
    'quota',
    'capped',
  ],
  [FILE_CHANGED]: [
    'path',
    'change',
    'hash',
    'content',
    'previous',
    'kept',
    'undo_of',
    'claims',
    'runs',
    'shared',
    'runs_live',
    'store',
  ],
};

/** The fields that name a blob holding a row's text: a file version, a run's raw output. */
const TEXT_BLOBS = ['content', 'output'] as const;

/**
 * The cache columns a row's text reaches, blanked as a rebuild from its scrubbed body leaves them:
 * a task's title, a report's text and outputs (FR-12.15). For snapshots, which may have an older
 * schema than this app's, so they aren't rebuilt with its code.
 */
function cacheBlanks(row: HistoryRow): CacheBlank[] {
  const body = (row.body ?? {}) as Record<string, unknown>;
  if (row.type === GOAL_EVENTS.created && typeof body.goal === 'string') {
    return [
      { table: 'goals', sql: "UPDATE goals SET text = '' WHERE id = ?", params: [body.goal] },
    ];
  }
  if (row.type === WORK_EVENTS.taskCreated && typeof body.task === 'string') {
    return [
      { table: 'tasks', sql: "UPDATE tasks SET title = '' WHERE id = ?", params: [body.task] },
    ];
  }
  if (row.type === FLOW_EVENTS.version && typeof body.hash === 'string') {
    return [
      {
        table: 'flow_versions',
        sql: "UPDATE flow_versions SET blob = '' WHERE flow = ? AND hash = ?",
        params: [String(body.flow), body.hash],
      },
    ];
  }
  if (row.type === FLOW_EVENTS.started && typeof body.run === 'string') {
    return [
      {
        table: 'flow_runs',
        sql: "UPDATE flow_runs SET input = '' WHERE id = ?",
        params: [body.run],
      },
    ];
  }
  if (row.type === FLOW_EVENTS.answer && typeof body.entry === 'string') {
    return [
      {
        table: 'flow_answers',
        sql: "UPDATE flow_answers SET raw = '' WHERE entry = ? AND history_id = ?",
        params: [body.entry, row.id],
      },
    ];
  }
  if (row.type === FLOW_EVENTS.output && typeof body.run === 'string') {
    return [
      {
        table: 'flow_outputs',
        sql: "UPDATE flow_outputs SET value = '' WHERE history_id = ?",
        params: [row.id],
      },
    ];
  }
  if (row.type === WORK_EVENTS.report && typeof body.run === 'string') {
    const params = [body.run, row.id];
    return [
      {
        table: 'report_outputs',
        sql: 'DELETE FROM report_outputs WHERE run IN (SELECT run FROM reports WHERE run = ? AND history_id = ?)',
        params,
      },
      {
        table: 'reports',
        sql: 'UPDATE reports SET summary = NULL, unsure = NULL, next = NULL WHERE run = ? AND history_id = ?',
        params,
      },
    ];
  }
  return [];
}

/**
 * The order a rebuild replays history in: each machine's chain by seq, never by time, so a clock
 * that stepped back can't reorder a chain (ADR-0028).
 */
const CHAIN_ORDER = 'ORDER BY machine, seq';

/**
 * A task's owner for its whole life (FR-09.08): a person, a process (its firings) or a bare lane.
 */
export type TaskOwner = `person:${string}` | `process:${string}` | `bare:${string}`;

/**
 * What a `blocked` task waits for (FR-09.27): a task, a request, a message from someone, a time, or
 * news of its helpers (P57; `value` lists them, `task:<id>,flow:<id>`).
 */
export interface BlockedOn {
  kind: 'task' | 'request' | 'message' | 'time' | 'helpers';
  value: string;
}

/** A task as the cache holds it. */
export interface TaskRow {
  id: string;
  /** A free label (ADR-0022 point 8); `check` for a test task; none when its assigner gave none. */
  kind: TaskKind | null;
  lane: string | null;
  title: string;
  /**
   * Who gave it (ADR-0022): `you`, `person:<name>` or `process:<name>`; a test task's is the actor
   * that created it.
   */
  assigner: string;
  state: TaskState;
  createdAt: string;
  updatedAt: string;
  /** Its goal; none for a test task. */
  goal: string | null;
  project: string | null;
  owner: TaskOwner | null;
  /** The task it's part of (`antctl assign --part-of`). */
  parent: string | null;
  /** The main session it was started from, when it came from outside every run (P38). */
  session: string | null;
  /** The task whose run started it, when it came from a run (P38); none for rows from before. */
  startedBy: string | null;
  /** The agents who assigned it and its ancestors, and its ancestors' owners (FR-09.07). */
  chain: string[];
  effort: Effort | null;
  /** The tasks it waits for (FR-09.04). */
  waitsFor: string[];
  quietMinutes: number | null;
  /** Its key in its goal's plan, for a plan's task. */
  key: string | null;
  blockedOn: BlockedOn | null;
  /** For a flow's entry task: its entry (`tasks.flow_entry`); none for any other task. */
  flowEntry: string | null;
}

/** An outside agent session as the cache holds it (P38 point 1). */
export interface SessionRow {
  id: string;
  /** How the same session is recognised again: `<tool>:<process id or session id>`. */
  key: string;
  folder: string;
  /** The agent tool: `claude`, `codex`, ... or `shell` when none is known. */
  tool: string;
  pid: number | null;
  /** The terminal it runs in, in a terminal manager (P42 point 4); none outside one. */
  terminal: string | null;
  /** The folder's main session; no longer used (P46 point 1: every session is its own). */
  main: boolean;
  startedAt: string;
  endedAt: string | null;
  /** When it last called antctl (P46 point 1); its start before it did. */
  lastActiveAt: string;
  /** Its title from the terminal manager, cleaned (P46 point 4); none until one was read. */
  name: string | null;
  /** When it left antctl without closing (P48 point 6); none while it counts. */
  leftAt: string | null;
}

/** A goal as the cache holds it, with its state worked out (FR-09.12). */
export interface GoalRow {
  id: string;
  text: string;
  project: string | null;
  priority: Priority;
  /** Who plans it (FR-09.22): `you` or `person:<name>`. */
  planner: CreatorRef;
  creator: CreatorRef;
  state: GoalState;
  createdAt: string;
  updatedAt: string;
  /** The process whose own goal it is (FR-11.19), and its mode; none for any other goal. */
  process: string | null;
  processMode: 'once' | 'ongoing' | null;
  /** The flow run this goal is in flow mode for (P26); none for any other goal. */
  flow: string | null;
}

export interface NewGoal {
  text: string;
  project?: string | null | undefined;
  priority?: Priority | undefined;
  /** `you` or `person:<name>`; the creator by default. */
  planner?: CreatorRef | undefined;
  /** A one-off goal for one task given without a goal (FR-09.30): `done` when its task is final. */
  oneOff?: boolean | undefined;
}

/** A task of a goal to create (FR-09.02, FR-09.06). */
export interface NewGoalTask {
  /** Its plan key, unique in the batch; other tasks in the same batch name it in `waitsFor`. */
  key?: string | undefined;
  goal: string;
  title: string;
  kind?: string | undefined;
  owner: TaskOwner;
  lane: string;
  effort?: Effort | undefined;
  parent?: string | undefined;
  /** The main session it is started from (P38); a run's caller records its own task instead. */
  session?: string | undefined;
  chain?: readonly string[] | undefined;
  /** Task ids, or keys of tasks in the same batch. */
  waitsFor?: readonly string[] | undefined;
  quietMinutes?: number | undefined;
  /** The minutes it is expected to take. */
  expectMinutes?: number | undefined;
  /** The command antctl runs when its agent says done (`assign --check`, P71). */
  check?: string | undefined;
  /** Its goal's project unless given. */
  project?: string | null | undefined;
  /** More about it, stored on its `task.created` row (redacted). */
  detail?: Record<string, unknown> | undefined;
  /** Its brief as written (FR-10.06), stored as a `task.brief` row with it. */
  brief?: string | undefined;
}

/** A new version of a goal's plan, as `antctl plan` worked it out (ADR-0022 point 9). */
export interface NewPlanVersion {
  goal: string;
  /** The plan file's text. */
  text: string;
  why?: string | undefined;
  /** Each entry by its key, as compared between versions. */
  entries: Record<string, string>;
  /** The keys whose task stays, with its id. */
  keep: Record<string, string>;
  /** The tasks to drop, in the order to drop them, and their keys. */
  drop: string[];
  dropKeys: string[];
  /** The tasks to create; their waits name keys of this list or task ids. */
  create: NewGoalTask[];
}

/** A run's start-up context as `latestContext` gives it. */
export interface LatestContext {
  run: string;
  at: string;
  size: { chars: number; tokens: number };
  files: { path: string; from: string; layer: number; chars?: number }[];
}

/** A version of a goal's plan as its row holds it. */
export interface PlanVersion {
  goal: string;
  version: number;
  text: string;
  why: string | null;
  /** Who wrote it: `you` or the agent. */
  by: string;
  /** Each key's task. */
  tasks: Record<string, string>;
  /** Each key's entry, as compared between versions. */
  entries: Record<string, string>;
  added: string[];
  dropped: string[];
  at: string;
  row: string;
}

/** A new task checked and stamped, before it's written. */
interface PreparedTask {
  id: string;
  created: PreparedEvent;
  queued: PreparedEvent;
  waits: string[];
}

/** The assigner's (or your) decision on a task (FR-09.26). */
export const TASK_CHOICES = ['retry', 'accept', 'fail', 'drop'] as const;
export type TaskChoice = (typeof TASK_CHOICES)[number];

/** Which decisions each state takes (ADR-0022). */
export const CHOICES_IN: Partial<Record<TaskState, readonly TaskChoice[]>> = {
  'awaiting-assigner': ['retry', 'accept', 'fail', 'drop'],
  blocked: ['retry', 'drop'],
  'in-review': ['retry'],
};

/** A task that never ran is dropped in one step: `drop` also works in these states (P50). */
const DROP_IN: readonly TaskState[] = ['queued', 'waiting-quota'];

/** The decisions a task in `state` takes. */
function choicesNow(state: TaskState): readonly TaskChoice[] {
  return CHOICES_IN[state] ?? (DROP_IN.includes(state) ? ['drop'] : []);
}

const CHOICE_STATE: Record<TaskChoice, TaskState> = {
  retry: 'queued',
  accept: 'done',
  fail: 'failed',
  drop: 'dropped',
};

/** True when a run of `agent` may claim a task owned by `owner` (FR-09.08). */
export function ownsTask(owner: TaskOwner, agent: AgentRef | null | undefined): boolean {
  if (agent === null || agent === undefined) return false;
  return owner.startsWith('bare:') ? agent === 'bare' : owner === agent;
}

function isTaskOwner(value: unknown): value is TaskOwner {
  return (
    typeof value === 'string' && (/^bare:.+$/.test(value) || parseAgentRef(value) !== undefined)
  );
}

/** The longest note an answer to a flow's step takes. */
const FLOW_NOTE_CHARS = 2000;

const FINAL_TASKS_SQL = FINAL_TASK_STATES.map((state) => `'${state}'`).join(', ');

/**
 * SQL for an item (table alias `a`) that still goes with a run or a task (P33 point 1, ADR-0024):
 * routed `task` for a task not final, or routed `run` for a run that is live or one that has
 * ended with its task open. The one place that decides it, so every reader agrees: an item that
 * isn't one of these is read like an unrouted item.
 */
function withRunSql(a: string): string {
  return `((${a}.route = 'task' AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = ${a}.task
      AND t.state NOT IN (${FINAL_TASKS_SQL})))
    OR (${a}.route = 'run' AND EXISTS (SELECT 1 FROM runs r LEFT JOIN tasks t ON t.id = r.task
      WHERE r.id = ${a}.to_run AND (r.state = 'running'
        OR (t.id IS NOT NULL AND t.state NOT IN (${FINAL_TASKS_SQL}))))))`;
}

/**
 * SQL for an item (table alias `a`) that tells a person how a task it started went: the task's
 * report, or the notice that it ended short (`awaiting-assigner`: stopped, failed). Not one that
 * goes with a run (`--task`).
 */
function helperEndSql(a: string): string {
  return `(${a}.route IS NULL AND ${a}.recipient LIKE 'person:%' AND (${a}.kind = 'report'
    OR (${a}.kind = 'notice' AND EXISTS (SELECT 1 FROM history h WHERE h.id = ${a}.about
      AND h.type = '${WORK_EVENTS.transition}'
      AND json_extract(h.body, '$.to') = 'awaiting-assigner'))))`;
}

/** A run as the cache holds it. */
export interface RunRow {
  id: string;
  /** None for a `wake` or `desk` run. */
  task: string | null;
  lane: string;
  kind: RunKind;
  /** Its agent; none for a `check` or `desk` run (ADR-0023). */
  agent: AgentRef | null;
  /** The local pipe serving its calls (ADR-0012), when it has one. */
  pipe: string | null;
  state: RunState;
  endReason: EndReason | null;
  session: string | null;
  /** The effort asked for, and the level used on its lane (none when the lane lists none). */
  effort: Effort | null;
  effortUsed: Effort | null;
  startedAt: string;
  endedAt: string | null;
  /** The command serving the run (ADR-0020); none on a run started before it was recorded. */
  holder: ProcessId | null;
  /** Its latest turn's agent process, from when the turn started; none before the first. */
  process: ProcessId | null;
  /** The launcher its agents run under (ADR-0020); none before the first turn, or without one. */
  launcher: ProcessId | null;
  /** The runtime it was started in (ADR-0019); none on a run from before it was recorded. */
  runtime: string | null;
  /** Its writing counts as outside content (ADR-0018, P08 point 0.5). */
  external: boolean;
  /** The credentials it was given, by name (ADR-0012 §7, FR-07.11); none for most runs. */
  credentials: string[];
  /** Under a terminal manager, its terminal's address and name, once it started. */
  terminal: string | null;
  terminalName: string | null;
  /** A desk run that is one `antctl ask` turn (P11 point 0.5). */
  ask: boolean;
  /** A desk's space (P12 point 0.4): the folder it was opened in; none on other runs. */
  space: string | null;
}

/** A person or process as the registry holds it (FR-14.06, FR-14.12). */
export interface AgentRow {
  name: string;
  kind: AgentKind;
  /** `person:<name>` or `process:<name>`. */
  ref: `${AgentKind}:${string}`;
  /** Who created it: an agent, or you. */
  creator: CreatorRef;
  /** The actor of its `created` row: the creating run, or `local`. */
  actor: string;
  createdAt: string;
  retiredAt: string | null;
  /** The actor of its `retired` row. */
  retiredBy: string | null;
}

/** A project as the registry holds it (FR-15.19). */
export interface ProjectRow {
  name: string;
  /** The project's folder, when it has one. */
  path: string | null;
  /** Who added it: an agent, or you. */
  creator: CreatorRef;
  actor: string;
  addedAt: string;
}

/** A run's report as the cache holds it (ADR-0025), redacted; its outputs are rows of their own. */
export interface StoredReport {
  run: string;
  task: string;
  status: string | null;
  summary: string | null;
  outputs: ReportOutput[];
  unsure: string | null;
  next: string | null;
  /** `command` for `antctl report`, `output` for a report read from the run's output. */
  via: string | null;
  at: string;
  /** For a flow step's report: the answer it gave (P26); none otherwise. */
  answer?: string | null;
  /** `antctl` when the harness wrote this report from the run's work, not the agent (P19 point 10). */
  by?: typeof COMMAND;
  /**
   * The files the run changed in its project's folder without a worktree, added by the harness
   * at the run's end (P16 phase 2); none for a run that worked elsewhere.
   */
  files?: RunFile[];
}

/** One output of a report, as `antctl outputs` lists it (FR-12.18). */
export interface OutputRow {
  type: string;
  value: string;
  run: string;
  task: string;
  goal: string | null;
  project: string | null;
  /** When its report was handed in. */
  at: string;
  /** Its report row's origin (ADR-0018): `agent`, or `external` after outside content. */
  origin: Origin;
}

export interface NewTask {
  kind: TaskKind;
  title: string;
  /** The lane it's for, when it's tied to one (a check task tests one lane). */
  lane?: string;
}

export interface NewRun {
  /** Its task; a `wake` or `desk` run has none, every other kind one. */
  task?: string;
  lane: string;
  kind: RunKind;
  /**
   * Its agent: a person's for a `task` (or `bare`) or `wake` run, a process's for a `process`
   * run, none for a `check` or `desk` run (ADR-0023 point 6).
   */
  agent?: AgentRef;
  /** The local pipe serving its calls (P05 point 0.3); a pipe name isn't a secret. */
  pipe?: string;
  /** Why this lane was chosen (FR-09.09). */
  why: string;
  /** The effort asked for (FR-08.23). */
  effort: Effort;
  /** The level used on the lane (FR-08.24); absent when the lane lists none. */
  effortUsed?: Effort;
  /** The command serving the run (ADR-0020): this process by default. */
  holder?: ProcessId;
  /** The pool whose gate the run takes, as its probe (FR-13.18): refused when it's taken. */
  probe?: string;
  /** The runtime it starts in (ADR-0019, P07 point 0.3). */
  runtime?: string;
  /** Its writing counts as outside content (ADR-0018, P08 point 0.5). */
  external?: boolean;
  /** The credentials it was given, by name: their use (ADR-0012 §7, FR-07.11). */
  credentials?: readonly string[];
  /** On a fallback: each lane tried before it and why it was skipped (FR-13.10, FR-13.11). */
  skipped?: readonly { lane: string; why: string }[];
  /** A desk run that is one `antctl ask` turn (P11 point 0.5). */
  ask?: boolean;
  /** The folder its tool works in, which its outputs are resolved against (P11 point 0.8). */
  cwd?: string;
  /** A desk's space (P12 point 0.4): the folder `desk` or `ask` was run in. */
  space?: string;
  /** The tool level and base the run used (P22); absent for a run that took the tool's own. */
  tools?: string;
  base?: string;
  /** Whether the tool honoured what was asked of its base and its tools (P22). */
  honoured?: { base: boolean; tools: boolean };
}

export interface RunEnd {
  reason: EndReason;
  /** The task's state after it, checked against ADR-0022's table; left as it is when absent. */
  task?: TaskState | undefined;
  /** For a task going to `blocked`: what it waits for (a `task.waits` row). */
  waits?: BlockedOn | undefined;
  /** More about the end, stored on the `run.ended` row (redacted). */
  detail?: Record<string, unknown>;
  /**
   * For a flow's `command` run (P26 point 7): the command's exit code, which the step's `exit` map
   * turns into the answer; and the tail of its redacted output, kept as the answer's `raw`. The
   * entry's task should end `awaiting-assigner`: the ledger settles it from the answer.
   */
  exit?: number | undefined;
  tail?: string | undefined;
}

/** Where a row's content came from (ADR-0018). */
export type Origin = 'you' | 'local' | 'outside' | 'agent' | 'core' | 'external';

/** What a caller writes: the module adds who, where, when and the checksums. */
export interface HistoryEvent {
  /** e.g. `goal.created`, `file.changed` (ADR-0011). */
  type: string;
  /** A JSON object; redacted before it's stored. */
  body: Record<string, unknown>;
  /** The project the row belongs to, if any (ADR-0018). */
  project?: string | null | undefined;
}

export interface HistoryRow {
  id: string;
  machine: string;
  seq: number;
  type: string;
  at: string;
  actor: string;
  origin: Origin;
  project: string | null;
  body: unknown;
  digest: string;
  hash: string;
}

export interface HistoryFilter {
  type?: string | undefined;
  /** Only rows of one of these types. */
  types?: readonly string[] | undefined;
  actor?: string | undefined;
  /** Rows at or after this time (ISO-8601). */
  since?: string | undefined;
  /** Only the latest rows, still listed oldest first. */
  limit?: number | undefined;
}

export interface Appended {
  row: HistoryRow;
  /** Secrets hidden in the body before it was stored. */
  redactions: Redaction[];
}

export interface StoredBlob {
  hash: string;
  size: number;
  redactions: Redaction[];
}

/** What `verify` found (ADR-0028 "The checksum chain"). */
export interface VerifyResult {
  ok: boolean;
  chains: ChainReport[];
  /** The first break nobody accepted: the row `verify` names. */
  firstBad?: ChainProblem;
  /** The checkpoint row written after a passing check, unless nothing was new since the last one. */
  checkpoint?: HistoryRow;
}

export interface Reanchored {
  row: HistoryRow;
  /** The breaks this re-anchor accepted. */
  accepted: ChainProblem[];
}

export interface Scrubbed {
  /** The scrub row. */
  row: HistoryRow;
  /** The row whose text was blanked. */
  target: HistoryRow;
  /** Its fields blanked; the others were kept, for state to be rebuilt from. */
  blanked: string[];
  /** Blobs blanked with it (a file version, a run's raw output). */
  blobs: string[];
  /** Snapshots in `ledger/backups/` where the same row was scrubbed. */
  snapshots: string[];
  /** False when another process kept the write-ahead log from being emptied just now. */
  walCleared: boolean;
  /**
   * False when another connection held the ledger, so it wasn't vacuumed: pages freed before the
   * scrub may still hold old copies of the text.
   */
  vacuumed: boolean;
  /** Snapshots scrubbed that another connection held, so they weren't vacuumed. */
  snapshotsNotVacuumed: string[];
}

/** A file's latest recorded state (the `file_latest` cache, ADR-0029). */
export interface FileLatest {
  path: string;
  /** sha256 of the file's bytes on disk; null once it's deleted. */
  hash: string | null;
  historyId: string;
  /** Size and modified time when it was last seen, to skip reading it when they're the same. */
  size: number | null;
  mtimeMs: number | null;
  /** When its latest version was recorded. */
  updatedAt: string;
}

/** A file change to record, found by the recorder or made by an undo. */
export interface FileChange {
  /** Relative to your colony, with forward slashes. */
  path: string;
  /** sha256 of the file's bytes on disk; null when the file is gone. */
  hash: string | null;
  /** Its text, stored redacted; null when it's gone, or isn't text (then no content is kept). */
  text: string | null;
  stat?: { size: number; mtimeMs: number } | null;
  /** The change this one undoes, by its row number. */
  undoOf?: number;
  /**
   * The runs whose action lists show the write (ADR-0029 point 3): the change is the first one's,
   * and shared with the rest. Only the harness's recorder gives it.
   */
  runs?: readonly { run: string; turn: number }[];
  /**
   * For a change no run accounts for (`outside`): the runs other than a `desk` live between the
   * file's last recorded version and when the change was found (FR-12.11).
   */
  runsLive?: readonly string[];
  /** The project the change belongs to (ADR-0018 point 1): a lesson's tag, for one. */
  project?: string;
  /**
   * The `outside` change this one claims for `runs` (by its row number): recorded mid-turn,
   * before the turn's action list showed the write (ADR-0029 point 3). Same content.
   */
  claims?: number;
  /** What the change is, when the caller knows better than the cache (a project folder's file). */
  kind?: FileChangeKind;
  /**
   * For a file in a project folder without version control (DESIGN A3, P16 phase 2): its versions
   * before and after the change in your colony's store, `history/blobs/`, by hash; null where
   * there's no file, false where it wasn't copied (over the size cap or the disk budget).
   */
  store?: { before: string | null | false; after: string | null | false };
}

/** A turn's writes, from its `run.turn` row (P05 point 0.14). */
export interface TurnWrites {
  run: string;
  turn: number;
  /** When the turn's agent process started, and when the turn ended (ms). */
  start: number;
  end: number;
  /** The files its actions show it writing, relative to your colony. */
  writes: string[];
}

/** Who last changed a file, for the start-up context's precedence (FR-01.11, ADR-0018 point 1). */
export interface FileAuthor {
  /** `yours`: you, through `antctl` or by hand while no run was live; `learned`: anything else. */
  text: 'yours' | 'learned';
  actor: string;
  origin: Origin;
  at: string;
  /** The row of that change. */
  row: string;
  /** The runs it counts as, when it's a run's (ADR-0029 point 3); several when shared. */
  runs: string[];
  /** The project label of that change's row (ADR-0018 point 1), if any. */
  project?: string;
}

export type FileChangeKind = 'created' | 'changed' | 'deleted';

/** A file a run changed in its project's folder, as its end lists it (P16 phase 2). */
export interface RunFile {
  /** Relative to the project's folder, with forward slashes. */
  path: string;
  change: FileChangeKind;
  /** False when its earlier content wasn't copied, so it can't be undone. */
  undoable: boolean;
}

export interface RecordedFile {
  path: string;
  change: FileChangeKind;
  row: HistoryRow;
  /** Secrets hidden in the stored version (FR-12.13). */
  redactions: Redaction[];
}

export interface Snapshot {
  name: string;
  file: string;
  /** False when today's snapshot was already there and was kept. */
  taken: boolean;
  /** Older snapshots removed to keep the last 14. */
  removed: string[];
}

export interface Restored {
  snapshot: string;
  /** The kept copy of the database that was replaced, in `ledger/backups/`. */
  replaced: string;
  /** History rows restored. */
  rows: number;
  /** The restored row. */
  row: HistoryRow;
  /** Limit, grant and registry rows written after the snapshot, copied into the restored ledger. */
  kept: number;
  reanchored: Reanchored;
}

/** A lease and who holds it (ADR-0028). */
export interface Lease {
  name: string;
  holder: ProcessId;
  takenAt: string;
  renewedAt: string;
}

export type TakeResult =
  { taken: true; lease: Lease; freedFrom?: ProcessId } | { taken: false; lease: Lease };

/** The leases this plan uses (may change). */
export const LEASES = {
  /** One daemon per folder (FR-11.09). */
  daemon: 'daemon',
  fileHistory: 'file-history',
  restore: 'ledger-restore',
} as const;

export interface LedgerOptions {
  /** Who is writing, from the caller resolver (ADR-0023). Required. */
  caller: Caller;
  /** Create the file when it's missing (only `init` and tests do). */
  create?: boolean;
  /**
   * Open only to look: an older schema isn't migrated. For `doctor`, which changes nothing but lane
   * states and unconfirmed lanes (FR-15.13), and for the read commands (P20 phase 2), which also
   * write no `call.attributed` row for a call attributed by its process tree.
   */
  inspect?: boolean;
  /** Writes no `call.attributed` row for a call attributed by its process tree: the banner's look, before the command's own open writes it (P46). */
  quietAttribution?: boolean;
  busyTimeoutMs?: number;
  /** The owner's display name recorded in a new ledger; the OS user name by default (ADR-0006). */
  owner?: string;
  migrationsDir?: string;
  /** Where slow transactions and busy retries go; `ledger/logs/ledger.log` by default. */
  log?: (line: string) => void;
  /** How a lease holder's liveness is judged; real process checks by default. */
  isAlive?: (holder: ProcessId) => Promise<boolean>;
  /** Runs inside every write transaction. For tests. */
  insideWrite?: (label: string) => void;
  /**
   * This process's chain of parents, read only when a call without a token comes while a run is
   * `running` (P05 point 0.2); the real one by default.
   */
  processChain?: (() => Promise<ProcessInfo[]>) | undefined;
}

/** How a call without a token was attributed when the ledger opened (P05 point 0.2). */
export interface Attribution {
  /** False when no run was `running`, so no parent was read. */
  walked: boolean;
  /** How long reading the parent chain took. */
  ms?: number;
  /** The run whose agent process is among the parents, when one is. */
  run?: string;
}

/** The ledger's schema version against the newest this app knows (ADR-0028). */
export interface SchemaState {
  version: number;
  latest: number;
}

interface Shared {
  file: string;
  machine: string;
  schema: SchemaState;
  isAlive: (holder: ProcessId) => Promise<boolean>;
  /** Set when a call without a token was attributed as the ledger opened. */
  attribution?: Attribution;
  /** The credential values this process knows, hidden in everything it writes (ADR-0012 §6). */
  hidden?: { values: readonly HiddenValue[]; patterns: readonly SecretPattern[] };
}

const EVENT_TYPE = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/;
const EVENT_FIELDS = new Set(['type', 'body', 'project']);
const IDENTITY_FIELDS = new Set(['actor', 'origin', 'machine']);
/** Event types only the ledger itself writes: checkpoints, re-anchors, scrubs, restores. */
const OWN_EVENT_PREFIX = 'ledger.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMPTY_HASH = sha256('');

/** A history event ready to insert: stamped, redacted and canonical, all before the transaction. */
interface PreparedEvent {
  type: string;
  actor: string;
  origin: Origin;
  project: string | null;
  bodyText: string;
  redactions: Redaction[];
}

function checkCaller(caller: unknown): Caller {
  if (!isIssuedCaller(caller)) {
    throw new RefusedError("the ledger won't write without the caller's identity", {
      fix: 'get it from the caller resolver; who wrote a row never comes from an argument (ADR-0023)',
    });
  }
  return caller;
}

/** Actor and origin from the caller's identity (ADR-0006, ADR-0018). */
function stamp(caller: Caller): { actor: string; origin: Origin } {
  switch (caller.kind) {
    case 'local':
      return { actor: 'local', origin: 'local' };
    case 'owner':
      // Your own confirmed words (ADR-0018 `you`).
      return { actor: actorOf(caller), origin: 'you' };
    case 'core':
      return { actor: 'core', origin: 'core' };
    case 'outside':
      return { actor: 'outside', origin: 'outside' };
    case 'run':
      // An agent's own words; a run that read outside content is `external` (ADR-0018, P08 0.5).
      return { actor: actorOf(caller), origin: caller.external === true ? 'external' : 'agent' };
    case 'token':
      throw new RefusedError(
        "a run token is checked when the ledger opens; it can't write as it is",
      );
  }
}

/** The origin of the rows `caller` writes (ADR-0018): `external` for a run that read outside content. */
export function callerOrigin(caller: Caller): Origin {
  return stamp(caller).origin;
}

/** The hash stored for a run token; the token itself never is (ADR-0023). */
export function tokenHash(token: string): string {
  return sha256(token);
}

/** A JSON list of strings from a cache column; empty when it isn't one. */
function stringList(text: unknown): string[] {
  if (typeof text !== 'string') return [];
  try {
    const list: unknown = JSON.parse(text);
    return Array.isArray(list)
      ? list.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function blockedOn(text: unknown): BlockedOn | null {
  if (typeof text !== 'string') return null;
  try {
    const value = JSON.parse(text) as Partial<BlockedOn> | null;
    return value && typeof value.kind === 'string' && typeof value.value === 'string'
      ? { kind: value.kind, value: value.value }
      : null;
  } catch {
    return null;
  }
}

function toSession(raw: Record<string, unknown>): SessionRow {
  return {
    id: String(raw.id),
    key: String(raw.key),
    folder: String(raw.folder),
    tool: String(raw.tool),
    pid: typeof raw.pid === 'number' ? raw.pid : null,
    terminal: typeof raw.terminal === 'string' ? raw.terminal : null,
    main: raw.main === 1,
    startedAt: String(raw.started_at),
    endedAt: typeof raw.ended_at === 'string' ? raw.ended_at : null,
    lastActiveAt:
      typeof raw.last_active_at === 'string' ? raw.last_active_at : String(raw.started_at),
    name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : null,
    leftAt: typeof raw.left_at === 'string' ? raw.left_at : null,
  };
}

function toTask(raw: Record<string, unknown>): TaskRow {
  const text = (key: string): string | null =>
    typeof raw[key] === 'string' ? (raw[key] as string) : null;
  return {
    id: String(raw.id),
    kind: text('kind'),
    lane: text('lane'),
    title: String(raw.title),
    assigner: String(raw.assigner),
    state: String(raw.state) as TaskState,
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
    goal: text('goal'),
    project: text('project'),
    owner: isTaskOwner(raw.owner) ? raw.owner : null,
    parent: text('parent'),
    session: text('session'),
    startedBy: text('started_by'),
    chain: stringList(raw.chain),
    effort: isEffort(raw.effort) ? raw.effort : null,
    waitsFor: stringList(raw.waits_for),
    quietMinutes: typeof raw.quiet_minutes === 'number' ? raw.quiet_minutes : null,
    key: text('plan_key'),
    blockedOn: blockedOn(raw.blocked_on),
    flowEntry: typeof raw.flow_entry === 'string' && raw.flow_entry !== '' ? raw.flow_entry : null,
  };
}

/** Where a flow step's person or process takes its lane from when the flow file names none. */
let flowLaneResolver: FlowLaneResolver | undefined;
export function setFlowLaneResolver(resolver: FlowLaneResolver | undefined): void {
  flowLaneResolver = resolver;
}

/** Whether a flow run takes a step's answer: a script's agents go on while it is held (P74). */
function flowTakesAnswers(run: FlowRunRow): boolean {
  return run.state === 'running' || (run.driver === 'script' && run.state === 'held');
}

/** The end of an id, as commands take it. */
const shortRef = (id: string): string => id.slice(-8);

/** A command step's answer from its exit code: the step's `exit` map, else 0 pass, 1 fail, other error. */
function exitAnswer(step: SnapStep, code: number): string {
  const mapped = step.exit[String(code)] ?? step.exit.other;
  if (mapped !== undefined) return mapped;
  return code === 0 ? 'pass' : code === 1 ? 'fail' : 'error';
}

function toFlowRun(raw: Record<string, unknown>): FlowRunRow {
  return {
    id: String(raw.id),
    goal: String(raw.goal),
    flow: String(raw.flow),
    version: String(raw.version),
    pin: typeof raw.pin === 'string' && raw.pin !== '' ? raw.pin : null,
    input: String(raw.input ?? ''),
    inputKind: raw.input_kind === 'file' ? 'file' : 'text',
    project: typeof raw.project === 'string' ? raw.project : null,
    state: String(raw.state) as FlowState,
    why: String(raw.why ?? ''),
    startedBy: String(raw.started_by),
    startedAt: String(raw.started_at),
    endedAt: typeof raw.ended_at === 'string' ? raw.ended_at : null,
    driver: String(raw.driver ?? 'harness'),
    epoch: Number(raw.epoch ?? 0),
    parentEntry:
      typeof raw.parent_entry === 'string' && raw.parent_entry !== '' ? raw.parent_entry : null,
  };
}

function toFlowEntry(raw: Record<string, unknown>): FlowEntryRow {
  return {
    id: String(raw.id),
    run: String(raw.run),
    step: String(raw.step),
    pass: Number(raw.pass),
    n: Number(raw.n),
    task: String(raw.task),
    fromEntry: String(raw.from_entry),
    via: String(raw.via),
    errors: Number(raw.retry),
    dueAt: typeof raw.due_at === 'string' ? raw.due_at : null,
    createdAt: String(raw.created_at),
    seq: Number(raw.seq),
    answer: typeof raw.answer === 'string' ? raw.answer : null,
    source: typeof raw.source === 'string' ? (raw.source as AnswerSource) : null,
    answeredAt: typeof raw.answered_at === 'string' ? raw.answered_at : null,
    callId: String(raw.branch ?? ''),
    carriedFrom: String(raw.carried_from ?? ''),
    late: Number(raw.late ?? 0),
    implied: Number(raw.implied ?? 0) === 1,
  };
}

function toFlowOutput(raw: Record<string, unknown>): FlowOutputRow {
  return {
    run: String(raw.run),
    seq: Number(raw.seq),
    name: String(raw.name),
    entry: String(raw.entry),
    kind: raw.kind === 'file' ? 'file' : 'text',
    value: String(raw.value),
    bytes: Number(raw.bytes),
  };
}

function toFlowVersion(raw: Record<string, unknown>): FlowVersionRow {
  return {
    flow: String(raw.flow),
    hash: String(raw.hash),
    source: String(raw.blob),
    recordedAt: String(raw.recorded_at),
    valid: Number(raw.valid) === 1,
  };
}

function toItem(raw: Record<string, unknown>): InboxItem {
  const text = (key: string): string | null =>
    typeof raw[key] === 'string' ? (raw[key] as string) : null;
  return {
    id: String(raw.id),
    recipient: String(raw.recipient) as Recipient,
    goal: text('goal'),
    task: text('task'),
    kind: String(raw.kind) as ItemKind,
    priority: String(raw.priority) as Priority,
    about: String(raw.about),
    sender: String(raw.sender),
    byRun: text('by_run'),
    route: raw.route === 'task' || raw.route === 'run' ? raw.route : null,
    toRun: text('to_run'),
    request: text('request'),
    createdAt: String(raw.created_at),
    state: (text('state') ?? 'pending') as ItemState,
    attempts: typeof raw.attempts === 'number' ? raw.attempts : 0,
    run: text('run'),
    dismissedAt: text('dismissed_at'),
  };
}

function toGoal(raw: Record<string, unknown>, tasks: readonly TaskState[]): GoalRow {
  const closed = raw.closed === 'done' || raw.closed === 'cancelled' ? raw.closed : null;
  return {
    id: String(raw.id),
    text: String(raw.text),
    project: typeof raw.project === 'string' ? raw.project : null,
    priority: String(raw.priority) as Priority,
    planner: String(raw.planner) as CreatorRef,
    creator: String(raw.creator) as CreatorRef,
    state: goalState(closed, tasks),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
    process: typeof raw.process === 'string' ? raw.process : null,
    processMode:
      raw.process_mode === 'once' || raw.process_mode === 'ongoing' ? raw.process_mode : null,
    flow: typeof raw.flow_run === 'string' && raw.flow_run !== '' ? raw.flow_run : null,
  };
}

function toRun(raw: Record<string, unknown>): RunRow {
  return {
    id: String(raw.id),
    task: typeof raw.task === 'string' ? raw.task : null,
    lane: String(raw.lane),
    kind: String(raw.kind) as RunKind,
    agent: isAgentRef(raw.agent) ? raw.agent : null,
    pipe: typeof raw.pipe === 'string' ? raw.pipe : null,
    state: String(raw.state) as RunState,
    endReason: raw.end_reason === null ? null : (String(raw.end_reason) as EndReason),
    session: raw.session === null ? null : String(raw.session),
    effort: isEffort(raw.effort) ? raw.effort : null,
    effortUsed: isEffort(raw.effort_used) ? raw.effort_used : null,
    startedAt: String(raw.started_at),
    endedAt: raw.ended_at === null ? null : String(raw.ended_at),
    holder: processOf(raw.holder_pid, raw.holder_started_at),
    process: processOf(raw.pid, raw.pid_started_at),
    launcher: processOf(raw.launcher_pid, raw.launcher_started_at),
    runtime: typeof raw.runtime === 'string' ? raw.runtime : null,
    terminal: typeof raw.terminal === 'string' ? raw.terminal : null,
    terminalName: typeof raw.terminal_name === 'string' ? raw.terminal_name : null,
    external: raw.external === 1,
    credentials: namesOf(raw.credentials),
    ask: raw.ask === 1,
    space: typeof raw.space === 'string' ? raw.space : null,
  };
}

/** A JSON list of names as a cache column holds it; none when it's empty or not a list. */
function namesOf(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((one): one is string => typeof one === 'string') : [];
  } catch {
    return [];
  }
}

/** A usage cache row as a `UsageRow`. */
function toUsage(raw: Record<string, unknown>): UsageRow {
  let amounts: Record<string, number> = {};
  try {
    amounts = JSON.parse(String(raw.amounts)) as Record<string, number>;
  } catch {
    // A cache row is rebuilt from history; a broken one shows no amounts.
  }
  return {
    run: String(raw.run),
    task: typeof raw.task === 'string' ? raw.task : null,
    lane: String(raw.lane),
    pool: String(raw.pool),
    goal: typeof raw.goal === 'string' ? raw.goal : null,
    effortUsed: isEffort(raw.effort_used) ? raw.effort_used : null,
    unit: raw.unit === 'tokens' ? 'tokens' : 'runs',
    source: raw.source === 'reported' ? 'reported' : 'estimated',
    amounts,
    at: String(raw.at),
  };
}

function toAgent(raw: Record<string, unknown>): AgentRow {
  const kind = String(raw.kind) as AgentKind;
  const name = String(raw.name);
  return {
    name,
    kind,
    ref: agentRef(kind, name),
    creator: String(raw.creator) as CreatorRef,
    actor: String(raw.actor),
    createdAt: String(raw.created_at),
    retiredAt: typeof raw.retired_at === 'string' ? raw.retired_at : null,
    retiredBy: typeof raw.retired_by === 'string' ? raw.retired_by : null,
  };
}

/** A folder as projects compare them: resolved, without case on Windows. */
function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Up to 5 tasks' short ids, with how many more there are. */
function shortIds(ids: readonly string[]): string {
  const shown = ids.slice(0, 5).map((id) => id.slice(-8));
  return ids.length > 5 ? `${shown.join(', ')} and ${ids.length - 5} more` : shown.join(', ');
}

function toProject(raw: Record<string, unknown>): ProjectRow {
  return {
    name: String(raw.name),
    path: typeof raw.path === 'string' ? raw.path : null,
    creator: String(raw.creator) as CreatorRef,
    actor: String(raw.actor),
    addedAt: String(raw.added_at),
  };
}

function toLesson(raw: Record<string, unknown>): LessonRow {
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return {
    id: String(raw.id),
    path: String(raw.path),
    person: String(raw.person),
    status: raw.status === 'reviewed' ? 'reviewed' : 'unreviewed',
    origin: String(raw.origin) as Origin,
    project: text(raw.project),
    task: text(raw.task),
    run: text(raw.run),
    title: String(raw.title),
    addedAt: String(raw.added_at),
    goneAt: text(raw.gone_at),
  };
}

/** A process from a cache row's pid and start time (ISO-8601); null when either is missing. */
function processOf(pid: unknown, startedAt: unknown): ProcessId | null {
  if (typeof pid !== 'number' && typeof pid !== 'bigint') return null;
  const time = typeof startedAt === 'string' ? Date.parse(startedAt) : Number.NaN;
  return Number.isFinite(time) ? { pid: Number(pid), startedAt: time } : null;
}

/** A run's task as a row body holds it: absent when it has none. */
function taskOf(run: { task: string | null }): { task?: string } {
  return run.task === null ? {} : { task: run.task };
}

/** Which runs have a task, and whose agent each kind names (ADR-0023 point 6, FR-09.24). */
function checkNewRun(input: NewRun): void {
  if (!(RUN_KINDS as readonly string[]).includes(input.kind)) {
    throw new AppError(`bad run kind ${JSON.stringify(input.kind)}`);
  }
  const taskless = input.kind === 'wake' || input.kind === 'desk';
  if (taskless && input.task !== undefined) {
    throw new AppError(`a ${input.kind} run has no task`);
  }
  if (!taskless && (typeof input.task !== 'string' || input.task === '')) {
    throw new AppError(`a ${input.kind} run needs its task`);
  }
  if (input.agent !== undefined && !isAgentRef(input.agent)) {
    throw new AppError(`bad agent ${JSON.stringify(input.agent)}`);
  }
  const kind = input.agent === undefined ? undefined : parseAgentRef(input.agent)?.kind;
  const fits: Record<RunKind, boolean> = {
    check: input.agent === undefined,
    desk: input.agent === undefined,
    wake: kind === 'person',
    process: kind === 'process',
    task: input.agent === 'bare' || kind === 'person',
    // A flow's `cmd` step: the daemon's own run, a bare one on the lane `cmd/local` (P26 point 7).
    command: input.agent === 'bare',
  };
  if (!fits[input.kind]) {
    throw new AppError(
      `a ${input.kind} run can't have ${input.agent === undefined ? 'no agent' : `the agent ${input.agent}`}`,
    );
  }
}

/** The pause a `paused` change adds: as given, else an adapter failure's when it names a run. */
function pauseOf(change: LaneStateChange): LanePause {
  return change.pause ?? (change.run === undefined ? 'you' : 'adapter');
}

/** The facts a `lane_states` cache row holds. */
function cachedFacts(raw: Record<string, unknown>): LaneFacts {
  return {
    installed:
      raw.installed === null || raw.installed === undefined ? null : Boolean(Number(raw.installed)),
    quota: (LANE_QUOTAS as readonly unknown[]).includes(raw.quota)
      ? (raw.quota as LaneQuota)
      : 'fine',
    until: typeof raw.until === 'string' ? raw.until : null,
    pauses: LANE_PAUSES.filter((pause) =>
      Boolean(Number(pause === 'you' ? raw.paused_by_you : raw.paused_by_adapter)),
    ),
    capped: Boolean(Number(raw.capped ?? 0)),
  };
}

/** The facts after `change`, from those before it. */
function changedFacts(before: LaneFacts, change: LaneStateChange): LaneFacts {
  const facts: LaneFacts = { ...before, pauses: [...before.pauses] };
  switch (change.state) {
    case 'ready':
      facts.installed = true;
      facts.quota = 'fine';
      facts.until = null;
      break;
    case 'disabled':
      facts.installed = false;
      break;
    case 'out-of-quota':
      facts.quota = 'out';
      facts.until = change.until ?? null;
      break;
    default:
      break;
  }
  if (change.installed !== undefined) facts.installed = change.installed;
  if (change.capped !== undefined) facts.capped = change.capped;
  if (change.quota !== undefined) {
    facts.quota = change.quota;
    facts.until = change.quota === 'out' ? (change.until ?? null) : null;
  }
  // Each pause is its own fact: a pause adds one, `clears` takes away only those it names.
  const pause =
    change.state === 'paused' || change.pause !== undefined ? pauseOf(change) : undefined;
  facts.pauses = LANE_PAUSES.filter((p) =>
    p === pause ? true : facts.pauses.includes(p) && !change.clears?.includes(p),
  );
  return facts;
}

/** A process as a history body holds it: its pid and start time (ISO-8601). */
function processBody(running: ProcessId): { pid: number; started_at: string } {
  return { pid: running.pid, started_at: new Date(running.startedAt).toISOString() };
}

/** A refused transition, found inside a write and recorded after it rolled back. */
class Refusal {
  constructor(
    readonly body: Record<string, unknown>,
    readonly message: string,
  ) {}
}

function checkEvent(event: HistoryEvent, own: boolean): void {
  for (const key of Object.keys(event)) {
    if (IDENTITY_FIELDS.has(key)) {
      throw new RefusedError(`a history event can't set "${key}"`, {
        fix: "it comes from the caller's identity (ADR-0023)",
      });
    }
    if (!EVENT_FIELDS.has(key)) throw new AppError(`unknown history event field "${key}"`);
  }
  if (typeof event.type !== 'string' || !EVENT_TYPE.test(event.type)) {
    throw new AppError(`bad event type ${JSON.stringify(event.type)}`, {
      fix: 'use lowercase words joined by dots, e.g. goal.created',
    });
  }
  if (!own && event.type.startsWith(OWN_EVENT_PREFIX)) {
    throw new RefusedError(`only the ledger itself writes ${event.type} rows`);
  }
  if (typeof event.body !== 'object' || event.body === null || Array.isArray(event.body)) {
    throw new AppError(`the body of a ${event.type} event must be a JSON object`);
  }
  if (event.project !== undefined && event.project !== null) {
    if (typeof event.project !== 'string' || event.project === '') {
      throw new AppError(`bad project ${JSON.stringify(event.project)}`);
    }
  }
}

function toRow(raw: Record<string, unknown>): HistoryRow {
  return {
    id: String(raw.id),
    machine: String(raw.machine),
    seq: Number(raw.seq),
    type: String(raw.type),
    at: String(raw.at),
    actor: String(raw.actor),
    origin: String(raw.origin) as Origin,
    project: raw.project === null ? null : String(raw.project),
    body: JSON.parse(String(raw.body)) as unknown,
    digest: String(raw.digest),
    hash: String(raw.hash),
  };
}

function toWorktree(raw: Record<string, unknown>): WorktreeRow {
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return {
    path: String(raw.path),
    project: String(raw.project),
    kind: raw.kind === 'person' ? 'person' : 'task',
    agent: text(raw.agent),
    task: text(raw.task),
    branch: String(raw.branch),
    base: text(raw.base),
    repo: String(raw.repo),
    createdAt: String(raw.created_at),
    removedAt: text(raw.removed_at),
  };
}

function toLease(raw: Record<string, unknown>): Lease {
  return {
    name: String(raw.name),
    holder: { pid: Number(raw.holder_pid), startedAt: Date.parse(String(raw.holder_started_at)) },
    takenAt: String(raw.taken_at),
    renewedAt: String(raw.renewed_at),
  };
}

function checkHolder(holder: ProcessId): ProcessId {
  if (!Number.isSafeInteger(holder.pid) || holder.pid <= 0 || !Number.isFinite(holder.startedAt)) {
    throw new AppError(`bad lease holder ${JSON.stringify(holder)}`);
  }
  return { pid: holder.pid, startedAt: Math.round(holder.startedAt) };
}

function checkLeaseName(name: string): void {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._:/-]*$/.test(name)) {
    throw new AppError(`bad lease name ${JSON.stringify(name)}`);
  }
}

export class Ledger {
  /** Set while a step's actions are written: every row then carries the step (P11 point 0.13). */
  private stepWriting: { actor: string; origin: Origin } | undefined;

  private constructor(
    private readonly db: Db,
    private readonly shared: Shared,
    private readonly caller: Caller,
  ) {}

  /** Opens (and migrates) the ledger at `file`. Internal: use `openLedger`. */
  static async open(file: string, options: LedgerOptions): Promise<Ledger> {
    const caller = checkCaller(options.caller);
    if (!options.create && !existsSync(file)) {
      throw new AppError(`no ledger at ${file}`, { fix: `run \`${COMMAND} init\`` });
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    const log = options.log ?? defaultLog(file);
    const { DatabaseSync } = await loadSqlite();
    const sql = new DatabaseSync(file, { timeout: busyTimeoutMs });
    try {
      const mode = sql.prepare('PRAGMA journal_mode = WAL').get();
      if (mode?.journal_mode !== 'wal') {
        throw new AppError(`the ledger at ${file} can't use WAL mode`, {
          fix: 'keep your colony on a local disk',
        });
      }
      sql.exec('PRAGMA synchronous = FULL');
      // Some Node versions ignore the constructor option without a word (P01 check 0.1).
      if (sql.prepare('PRAGMA busy_timeout').get()?.timeout !== busyTimeoutMs) {
        sql.exec(`PRAGMA busy_timeout = ${Math.round(busyTimeoutMs)}`);
      }
      const db = new Db(sql, {
        busyTimeoutMs,
        log,
        clock: () => performance.now(),
        insideWrite: options.insideWrite,
      });
      // The migration files are read only when the stored version isn't `LATEST_SCHEMA`; a test's
      // own migrations folder has its own latest, so it always reads them.
      const schema = migrate(db, () => loadMigrations(options.migrationsDir), {
        owner: options.owner ?? userInfo().username,
        apply: options.inspect !== true,
        ...(options.migrationsDir === undefined ? { known: LATEST_SCHEMA } : {}),
      });
      db.ready = true;
      const machine = sql.prepare("SELECT value FROM meta WHERE key = 'machine_id'").get()?.value;
      if (typeof machine !== 'string')
        throw new AppError(`the ledger at ${file} has no machine ID`);
      const ledger = new Ledger(
        db,
        { file, machine, schema, isAlive: options.isAlive ?? isAlive },
        caller,
      );
      if (caller.kind === 'local' && caller.unchecked) {
        return await ledger.attribute(options);
      }
      if (caller.kind !== 'token') return ledger;
      // A run's token becomes the run's identity, or is refused: never taken as you (ADR-0023).
      const identity = await ledger.verifyToken(caller.token);
      // A `desk` acts as you, with its run beside your rows for its usage (ADR-0023 point 4).
      if (identity?.runKind === 'desk') return ledger.as(localCaller(identity.run));
      if (identity) return ledger.as(runCaller(identity));
      await ledger.as(coreCaller()).append({
        type: WORK_EVENTS.tokenRefused,
        body: { hash: tokenHash(caller.token).slice(0, 12), why: 'unknown or revoked' },
      });
      throw new RefusedError(`the run token in ${COMMAND}'s environment isn't valid`, {
        fix: "it's unknown, or its run's turn is over; a run gets a new one each turn",
      });
    } catch (error) {
      sql.close();
      throw error;
    }
  }

  get file(): string {
    return this.shared.file;
  }

  /** The schema version, and the newest this app knows; older only when opened to inspect. */
  get schema(): SchemaState {
    return { ...this.shared.schema };
  }

  /** This machine's stable ID (ADR-0006). */
  get machine(): string {
    return this.shared.machine;
  }

  /**
   * Who this ledger writes as, as it verified the caller when it opened: a run token is its run's
   * identity by now, never the token's own claim (ADR-0023).
   */
  get verifiedCaller(): Caller {
    return this.caller;
  }

  /** How a call without a token was attributed when this ledger opened; undefined otherwise. */
  get attribution(): Attribution | undefined {
    return this.shared.attribution ? { ...this.shared.attribution } : undefined;
  }

  /**
   * A call without a token (P05 point 0.2, ADR-0023 §4): yours, unless its chain of parents holds
   * the latest agent process of a run that is `running`, which makes it that run's call, as if it
   * carried the token, recorded as `call.attributed`. The chain is read only while some run is
   * `running`; a `desk`'s tree is yours.
   */
  private async attribute(options: LedgerOptions): Promise<Ledger> {
    const you = this.as(localCaller());
    // A ledger without the runs' agents and processes (an older schema) has no run to match.
    const columns = new Set(
      this.db
        .prepare("SELECT name FROM pragma_table_info('runs')")
        .all()
        .map((raw) => String(raw.name)),
    );
    const running =
      this.shared.schema.version < this.shared.schema.latest ||
      !columns.has('pid') ||
      !columns.has('agent')
        ? []
        : (await this.runningRuns()).filter(
            // A read walks only for a non-desk run: a desk's tree is yours, and a read writes no
            // row for it (P20 phase 2).
            (run) =>
              (run.process !== null || run.launcher !== null) &&
              (options.inspect !== true || run.kind !== 'desk'),
          );
    if (running.length === 0) {
      this.shared.attribution = { walked: false };
      return you;
    }
    const started = performance.now();
    let chain: ProcessInfo[];
    try {
      // The process table code loads only when a walk happens (P20 phase 2).
      chain = await (options.processChain ?? (await import('../proc/tree.js')).ownProcessChain)();
    } catch (error) {
      // In plain words: the program and query that failed help no one reading it (R05 M5).
      throw new AppError(
        "couldn't tell whether this command comes from a running agent: the list of processes didn't come back",
        { fix: 'try again in a moment', cause: error },
      );
    }
    const ms = Math.round(performance.now() - started);
    // Its agent or, between and under its turns, its launcher (ADR-0020).
    const run = running.find((candidate) =>
      chain.some((parent) =>
        [candidate.process, candidate.launcher].some(
          (known) =>
            known !== null &&
            parent.pid === known.pid &&
            Math.abs(parent.startedAt - known.startedAt) <= START_TIME_TOLERANCE_MS,
        ),
      ),
    );
    this.shared.attribution = { walked: true, ms, ...(run ? { run: run.id } : {}) };
    if (!run) return you;
    if (run.kind === 'desk') return this.as(localCaller(run.id));
    const turn = Number(
      this.db.prepare('SELECT max(turn) AS turn FROM run_tokens WHERE run = ?').get(run.id)?.turn ??
        0,
    );
    const identity: RunIdentity = {
      run: run.id,
      task: run.task,
      runKind: run.kind,
      turn,
      agent: run.agent,
      ...(run.external ? { external: true } : {}),
    };
    if (options.inspect !== true && options.quietAttribution !== true) {
      const prepared = this.prepareEvent(
        {
          type: CALL_EVENTS.attributed,
          body: { run: run.id, ...taskOf(run), pid: process.pid, by: 'process tree', ms },
        },
        false,
        coreCaller(),
      );
      this.db.write('record attributed call', () => this.insertRow(prepared));
    }
    return this.as(runCaller(identity));
  }

  /**
   * Commands only you can run (FR-03.23, FR-12.28): refused to any run, with its token or from
   * inside its process tree, with exit code 3, and recorded as `command.refused`. A `desk` acts
   * as you, so it passes.
   */
  onlyYou(command: string): void {
    const caller = this.caller;
    if (caller.kind !== 'run') return;
    const why = `only you can run \`${COMMAND} ${command}\`, not a ${caller.runKind} run`;
    const prepared = this.prepareEvent(
      {
        type: CALL_EVENTS.refused,
        body: {
          run: caller.run,
          ...(caller.task === null ? {} : { task: caller.task }),
          command,
          why,
        },
      },
      false,
      coreCaller(),
    );
    this.db.write('record refused command', () => this.insertRow(prepared));
    throw new RefusedError(why, { fix: 'run it yourself, from your own terminal' });
  }

  /** The same ledger, writing as another identity from the caller resolver. */
  as(caller: Caller): Ledger {
    return new Ledger(this.db, this.shared, checkCaller(caller));
  }

  /**
   * Hides `values` from here on in every row, blob and file version written through this
   * connection, whoever writes (ADR-0012 §6, FR-07.10): the serving process's known credential
   * values, or those a CLI read itself. They replace the ones hidden before.
   */
  hideValues(values: readonly HiddenValue[]): void {
    this.shared.hidden = {
      values: [...values],
      patterns: [...credentialPatterns(values), ...SECRET_PATTERNS],
    };
  }

  /** The credential values hidden in what this connection writes, by name. */
  hiddenValues(): readonly HiddenValue[] {
    return this.shared.hidden?.values ?? [];
  }

  /** What redaction looks for: the hidden values, then the secret patterns. */
  private patterns(): readonly SecretPattern[] {
    return this.shared.hidden?.patterns ?? SECRET_PATTERNS;
  }

  /** Busy retries and slow transactions on this connection so far. */
  stats(): { busyRetries: number; slowTransactions: number } {
    return { busyRetries: this.db.busyRetries, slowTransactions: this.db.slowTransactions };
  }

  /**
   * True the first time `key` is asked for in this colony, and records it so no later call is: a
   * notice shown once (P19 point 8), kept in the ledger's meta table so the colony gains no folder.
   */
  async firstTime(key: string): Promise<boolean> {
    return this.db.write('note a notice shown', () => {
      const result = this.db
        .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING')
        .run(`noticed_${key}`, new Date().toISOString());
      return Number(result.changes) > 0;
    });
  }

  async meta(): Promise<Record<string, string>> {
    const rows = this.db.prepare('SELECT key, value FROM meta ORDER BY key').all();
    return Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]));
  }

  /**
   * Appends one history row (an event, ADR-0011). Actor, machine and origin come from the
   * caller's identity; the body is redacted, then digested and chained (ADR-0028). Everything but
   * the insert is done before the write transaction, so the lock is held as briefly as it can be.
   */
  async append(event: HistoryEvent): Promise<Appended> {
    this.checkRunScope(event);
    if (TOOL_FLAG_TYPES.has(event.type)) {
      throw new RefusedError(`only \`${COMMAND} lane flags\` writes ${event.type} rows`);
    }
    const prepared = this.prepareEvent(
      event.type === WORK_EVENTS.report ? this.resolveReport(event) : event,
      false,
    );
    const row = this.db.write(`append ${event.type}`, () => {
      // In the same transaction as the insert, so another process can't store one in between.
      if (event.type === WORK_EVENTS.report) this.checkOneReport(event);
      const row = this.insertRow(prepared);
      // A report's or a usage row's cache rows are written with it, from the redacted body, and
      // what the report says for someone (P06 point 0.10).
      if (row.type === WORK_EVENTS.report) {
        this.replayWork(row);
        this.afterReportInside(row);
      }
      if (row.type === QUOTA_EVENTS.usage) this.replayQuota(row);
      if (row.type === WORK_EVENTS.runRuntime) this.replayWork(row);
      return row;
    });
    return { row, redactions: prepared.redactions };
  }

  /**
   * Checks the checksum chain from the last checkpoint, or in `full`, and writes a new checkpoint
   * when it passes, unless `checkpoint` is false (ADR-0028). The daemon calls this each cycle
   * later; `doctor` checks in full and writes nothing (FR-15.13).
   */
  async verify(options: { full?: boolean; checkpoint?: boolean } = {}): Promise<VerifyResult> {
    const chains = await checkChains(this.db, { full: options.full === true });
    const firstBad = firstProblem(chains, this.machine);
    if (firstBad) return { ok: false, chains, firstBad };
    const result: VerifyResult = { ok: true, chains };
    const own = chains.find((chain) => chain.machine === this.machine);
    if (options.checkpoint !== false && own?.last && own.lastType !== CHAIN_EVENTS.checkpoint) {
      const checkpoint = this.prepareEvent(
        { type: CHAIN_EVENTS.checkpoint, body: { rows: own.rows, last: own.last } },
        true,
        coreCaller(),
      );
      result.checkpoint = this.db.write('append checkpoint', () => this.insertRow(checkpoint));
    }
    return result;
  }

  /**
   * Accepts the ledger as it is now as a new start (FR-12.16): a row with who did it and why, the
   * breaks it accepts, and the chain's row count and last row, so it also serves as a checkpoint.
   */
  async reanchor(reason: string): Promise<Reanchored> {
    this.onlyYou('ledger reanchor');
    const chains = await checkChains(this.db, { full: true });
    const problems = chains.flatMap((chain) => chain.problems);
    const own = chains.find((chain) => chain.machine === this.machine);
    const accepted = problems.slice(0, MAX_ACCEPTED);
    const body: Record<string, unknown> = {
      reason,
      rows: own?.rows ?? 0,
      last: own?.last ?? null,
      accepted,
    };
    if (problems.length > accepted.length) body.all = true;
    const prepared = this.prepareEvent({ type: CHAIN_EVENTS.reanchored, body }, true);
    const row = this.db.write('append re-anchor', () => this.insertRow(prepared));
    return { row, accepted: problems };
  }

  /**
   * The row `ref` names: `#12` or `12` is this machine's row 12, or a row ID. Undefined if there's
   * no such row.
   */
  async row(ref: string): Promise<HistoryRow | undefined> {
    const text = ref.trim();
    const seq = /^#?(\d+)$/.exec(text);
    let raw: Record<string, unknown> | undefined;
    if (seq) {
      raw = this.db
        .prepare('SELECT * FROM history WHERE machine = ? AND seq = ?')
        .get(this.machine, Number(seq[1]));
    } else if (UUID.test(text.toLowerCase())) {
      raw = this.db.prepare('SELECT * FROM history WHERE id = ?').get(text.toLowerCase());
    } else {
      throw new UsageError(`bad row "${ref}"`, {
        fix: 'give a row number such as #12, or a row ID',
      });
    }
    return raw ? toRow(raw) : undefined;
  }

  /**
   * Blanks a row's text and keeps its digest, so the chain still checks: the fields state is
   * rebuilt from stay, so `ledger rebuild` gives the same state after it, and the scrub row
   * records their digest for `verify`. Writes a scrub row; blanks the file version or raw output
   * it holds, if any; rebuilds the caches the row feeds, so its text leaves them too; vacuums the
   * ledger, so no page freed before keeps an old copy; and does the same in every snapshot. A row
   * with no text is refused (FR-12.15).
   */
  async scrub(ref: string): Promise<Scrubbed> {
    this.onlyYou('ledger scrub');
    const target = await this.row(ref);
    if (!target) throw new AppError(`there's no row ${ref} in the ledger`);
    if (target.type.startsWith(OWN_EVENT_PREFIX)) {
      throw new RefusedError(`row #${target.seq} is a ${target.type} row, which holds no content`, {
        fix: 'scrub the row that holds the secret',
      });
    }
    const original = String(
      this.db.prepare('SELECT body FROM history WHERE id = ?').get(target.id)?.body,
    );
    if (isScrubbedBody(original)) throw new AppError(`row #${target.seq} is already scrubbed`);
    const body = (target.body ?? {}) as Record<string, unknown>;
    const keeps = KEEPS_ALL.has(target.type) ? Object.keys(body) : (SCRUB_KEEPS[target.type] ?? []);
    const kept = Object.fromEntries(Object.entries(body).filter(([key]) => keeps.includes(key)));
    const blanked = Object.keys(body).filter((key) => !keeps.includes(key));
    const blobs = TEXT_BLOBS.map((key) => body[key]).filter(
      (hash): hash is string =>
        typeof hash === 'string' &&
        this.db.prepare("SELECT 1 FROM blobs WHERE hash = ? AND content <> ''").get(hash) !==
          undefined,
    );
    if (blanked.length === 0 && blobs.length === 0) {
      throw new RefusedError(
        `row #${target.seq} (${target.type}) holds no text: it keeps only what state is rebuilt from`,
        { fix: 'scrub the row that holds the secret' },
      );
    }
    const prepared = this.prepareEvent(
      {
        type: CHAIN_EVENTS.scrubbed,
        body: {
          row: target.id,
          seq: target.seq,
          machine: target.machine,
          type: target.type,
          blanked,
          kept: keptDigest(kept),
          blobs,
        },
      },
      true,
    );
    const secureDelete = Number(this.db.prepare('PRAGMA secure_delete').get()?.secure_delete);
    // Freed space is zeroed, so the old content doesn't linger in the file's free pages.
    this.db.sql.exec('PRAGMA secure_delete = ON');
    let row: HistoryRow;
    try {
      row = this.db.write(`scrub #${target.seq}`, () => {
        const scrub = this.insertRow(prepared);
        const updated = this.db
          .prepare('UPDATE history SET body = ? WHERE id = ? AND body = ?')
          .run(scrubbedBody(scrub.id, kept), target.id, original);
        if (updated.changes !== 1) {
          throw new AppError(`row #${target.seq} changed while it was being scrubbed`, {
            fix: 'try again',
          });
        }
        for (const hash of blobs) {
          this.db.prepare("UPDATE blobs SET content = '', size = 0 WHERE hash = ?").run(hash);
        }
        // The caches the row feeds are rebuilt from the scrubbed history, so its text leaves them
        // too, and the pages they free are zeroed with the rest.
        this.rebuildCachesOf(target.type);
        return scrub;
      });
    } finally {
      this.db.sql.exec(`PRAGMA secure_delete = ${secureDelete === 1 ? 'ON' : 'OFF'}`);
    }
    // Pages freed before the scrub, by a rebuild or a restore, may still hold old copies of its
    // text: the file is rewritten without them, unless another connection holds it now.
    const vacuumed = vacuum(this.db.sql);
    // The old page images stay in the write-ahead log until it's checkpointed and emptied.
    const checkpoint = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    const walCleared = Number(checkpoint?.busy) === 0;
    const { changed, notVacuumed } = await scrubSnapshots(this.shared.file, {
      rowId: target.id,
      body: scrubbedBody(row.id, kept),
      blobs,
      caches: cacheBlanks(target),
    });
    return {
      row,
      target,
      blanked,
      blobs,
      snapshots: changed,
      walCleared,
      vacuumed,
      snapshotsNotVacuumed: notVacuumed,
    };
  }

  /** History rows, oldest first, filtered by type, actor and time. */
  async history(filter: HistoryFilter = {}): Promise<HistoryRow[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.type !== undefined) {
      where.push('type = ?');
      params.push(filter.type);
    }
    if (filter.types !== undefined) {
      where.push(`type IN (${filter.types.map(() => '?').join(', ')})`);
      params.push(...filter.types);
    }
    if (filter.actor !== undefined) {
      where.push('actor = ?');
      params.push(filter.actor);
    }
    if (filter.since !== undefined) {
      where.push('at >= ?');
      params.push(new Date(filter.since).toISOString());
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = filter.limit;
    if (limit === undefined) {
      return this.db
        .prepare(`SELECT * FROM history ${clause} ORDER BY at, machine, seq`)
        .all(...params)
        .map(toRow);
    }
    if (!Number.isSafeInteger(limit) || limit < 0) throw new AppError(`bad limit ${limit}`);
    return this.db
      .prepare(`SELECT * FROM history ${clause} ORDER BY at DESC, machine DESC, seq DESC LIMIT ?`)
      .all(...params, limit)
      .map(toRow)
      .reverse();
  }

  /** Stores content once per hash, redacted first (ADR-0029, ADR-0012). */
  async putBlob(content: string): Promise<StoredBlob> {
    if (typeof content !== 'string') throw new AppError('a blob must be text');
    const { value, redactions } = redactText(content, this.patterns());
    const hash = sha256(value);
    const size = Buffer.byteLength(value, 'utf8');
    this.db.write('put blob', () => {
      this.db
        .prepare(
          'INSERT INTO blobs (hash, content, size, stored_at) VALUES (?, ?, ?, ?) ON CONFLICT (hash) DO NOTHING',
        )
        .run(hash, value, size, new Date().toISOString());
    });
    return { hash, size, redactions };
  }

  /** A blob's content; null when it was scrubbed, undefined when there's none. */
  async getBlob(hash: string): Promise<string | null | undefined> {
    const row = this.db.prepare('SELECT content FROM blobs WHERE hash = ?').get(hash);
    if (!row) return undefined;
    const content = String(row.content);
    return content === '' && hash !== EMPTY_HASH ? null : content;
  }

  /** The lease `name`, if someone holds it. */
  async lease(name: string): Promise<Lease | undefined> {
    checkLeaseName(name);
    const row = this.db.prepare('SELECT * FROM leases WHERE name = ?').get(name);
    return row ? toLease(row) : undefined;
  }

  /**
   * Takes the lease `name` for `holder` (this process by default; the daemon names the agent
   * processes it spawns). A live holder keeps it; a dead one's is freed at once (ADR-0028).
   */
  async takeLease(name: string, options: { holder?: ProcessId } = {}): Promise<TakeResult> {
    checkLeaseName(name);
    const holder = checkHolder(options.holder ?? { pid: process.pid, startedAt: ownStartTime() });
    for (let attempt = 0; attempt < 5; attempt++) {
      const taken = this.db.write(`take lease ${name}`, () => this.insertLease(name, holder));
      if (taken) return { taken: true, lease: taken };
      const current = await this.lease(name);
      if (!current) continue; // released in between
      // Judged outside any transaction: the check may spawn a process (P01 check 0.4).
      if (await this.shared.isAlive(current.holder)) return { taken: false, lease: current };
      const replaced = this.db.write(`free lease ${name}`, () => {
        const freed = this.db
          .prepare('DELETE FROM leases WHERE name = ? AND holder_pid = ? AND holder_started_at = ?')
          .run(name, current.holder.pid, new Date(current.holder.startedAt).toISOString());
        return freed.changes === 0 ? undefined : this.insertLease(name, holder);
      });
      if (replaced) return { taken: true, lease: replaced, freedFrom: current.holder };
    }
    throw new AppError(`couldn't take the lease ${name}: it kept changing hands`, {
      fix: 'try again',
    });
  }

  /** Marks the lease as still in use by `holder`. False if `holder` doesn't hold it. */
  async renewLease(name: string, options: { holder?: ProcessId } = {}): Promise<boolean> {
    checkLeaseName(name);
    const holder = checkHolder(options.holder ?? { pid: process.pid, startedAt: ownStartTime() });
    return this.db.write(`renew lease ${name}`, () => {
      const result = this.db
        .prepare(
          'UPDATE leases SET renewed_at = ? WHERE name = ? AND holder_pid = ? AND holder_started_at = ?',
        )
        .run(new Date().toISOString(), name, holder.pid, new Date(holder.startedAt).toISOString());
      return result.changes > 0;
    });
  }

  /** Releases the lease if `holder` (this process by default) holds it. */
  async releaseLease(name: string, options: { holder?: ProcessId } = {}): Promise<boolean> {
    checkLeaseName(name);
    const holder = checkHolder(options.holder ?? { pid: process.pid, startedAt: ownStartTime() });
    return this.db.write(`release lease ${name}`, () => {
      const result = this.db
        .prepare('DELETE FROM leases WHERE name = ? AND holder_pid = ? AND holder_started_at = ?')
        .run(name, holder.pid, new Date(holder.startedAt).toISOString());
      return result.changes > 0;
    });
  }

  async close(): Promise<void> {
    if (this.db.sql.isOpen) this.db.sql.close();
  }

  /** Every file's latest recorded state, by path (ADR-0029). */
  async fileLatest(): Promise<Map<string, FileLatest>> {
    const rows = this.db.prepare('SELECT * FROM file_latest').all();
    return new Map(
      rows.map((raw) => [
        String(raw.path),
        {
          path: String(raw.path),
          hash: raw.hash === null ? null : String(raw.hash),
          historyId: String(raw.history_id),
          size: raw.size === null ? null : Number(raw.size),
          mtimeMs: raw.mtime_ms === null ? null : Number(raw.mtime_ms),
          updatedAt: String(raw.updated_at),
        },
      ]),
    );
  }

  /**
   * Records file changes as history rows (ADR-0029): the new version and the one before it are
   * stored in `blobs`, redacted first, and `file_latest` follows. One transaction for all of them;
   * the caller holds the file-history lease.
   */
  async recordFiles(changes: FileChange[]): Promise<RecordedFile[]> {
    this.guardRun('record file changes');
    if (
      changes.some((change) => change.runs?.length) &&
      this.caller.kind !== 'core' &&
      this.caller.kind !== 'outside'
    ) {
      throw new RefusedError("only the harness's recorder records a change as a run's");
    }
    const prepared = changes.map((change) => {
      const redacted = change.text === null ? undefined : redactText(change.text, this.patterns());
      return {
        change,
        redactions: redacted?.redactions ?? [],
        blob: redacted && {
          value: redacted.value,
          hash: sha256(redacted.value),
          size: Buffer.byteLength(redacted.value, 'utf8'),
        },
      };
    });
    return this.db.write(`record ${changes.length} file change(s)`, () =>
      prepared.map(({ change, redactions, blob }) => {
        const latest = this.db
          .prepare('SELECT hash, history_id FROM file_latest WHERE path = ?')
          .get(change.path);
        let previous: string | null = null;
        if (latest?.hash !== null && latest !== undefined) {
          const body = this.db
            .prepare('SELECT body FROM history WHERE id = ?')
            .get(String(latest.history_id))?.body;
          const content = body === undefined ? undefined : JSON.parse(String(body)).content;
          previous = typeof content === 'string' ? content : null;
        }
        const kind: FileChangeKind =
          change.kind ??
          (change.hash === null
            ? 'deleted'
            : latest === undefined || latest.hash === null
              ? 'created'
              : 'changed');
        if (blob) {
          this.db
            .prepare(
              'INSERT INTO blobs (hash, content, size, stored_at) VALUES (?, ?, ?, ?) ON CONFLICT (hash) DO NOTHING',
            )
            .run(blob.hash, blob.value, blob.size, new Date().toISOString());
        }
        const body: Record<string, unknown> = {
          path: change.path,
          change: kind,
          hash: change.hash,
          content: blob?.hash ?? null,
          previous,
        };
        if (change.store) body.store = change.store;
        else if (change.hash !== null && !blob) body.kept = false;
        if (change.undoOf !== undefined) body.undo_of = change.undoOf;
        if (change.claims !== undefined) body.claims = change.claims;
        // A run's change is stamped as that run's (ADR-0029 point 3); shared, it names every run.
        let caller = this.caller;
        const runs = change.runs ?? [];
        if (runs.length > 0) {
          const first = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runs[0]!.run);
          if (!first) throw new AppError(`no run ${runs[0]!.run} to record a change under`);
          const run = toRun(first);
          caller = runCaller({
            run: run.id,
            task: run.task,
            runKind: run.kind,
            turn: runs[0]!.turn,
            agent: run.agent,
            ...(run.external ? { external: true } : {}),
          });
          body.runs = runs.map((one) => one.run);
          if (runs.length > 1) body.shared = true;
        } else if (change.runsLive !== undefined) {
          body.runs_live = [...change.runsLive];
        }
        const row = this.insertRow(
          this.prepareEvent(
            {
              type: FILE_CHANGED,
              body,
              ...(change.project === undefined ? {} : { project: change.project }),
            },
            true,
            caller,
          ),
        );
        this.db
          .prepare(
            `INSERT INTO file_latest (path, hash, history_id, updated_at, size, mtime_ms)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (path) DO UPDATE SET hash = excluded.hash, history_id = excluded.history_id,
               updated_at = excluded.updated_at, size = excluded.size, mtime_ms = excluded.mtime_ms`,
          )
          .run(
            change.path,
            change.hash,
            row.id,
            row.at,
            change.stat?.size ?? null,
            change.stat?.mtimeMs ?? null,
          );
        this.lessonFileChanged(change.path, kind, row.at);
        return { path: change.path, change: kind, row, redactions };
      }),
    );
  }

  /** Remembers files' sizes and modified times whose content didn't change (a cache only). */
  async updateFileStats(stats: { path: string; size: number; mtimeMs: number }[]): Promise<void> {
    if (stats.length === 0) return;
    this.db.write('update file stats', () => {
      for (const stat of stats) {
        this.db
          .prepare('UPDATE file_latest SET size = ?, mtime_ms = ? WHERE path = ?')
          .run(stat.size, stat.mtimeMs, stat.path);
      }
    });
  }

  /** The contents in file history's store that a change names, before it or after it. */
  async storedVersions(): Promise<Set<string>> {
    const rows = this.db
      .prepare(
        `SELECT json_extract(body, '$.store.before') AS was, json_extract(body, '$.store.after') AS became
         FROM history WHERE type = ? AND json_extract(body, '$.store') IS NOT NULL`,
      )
      .all(FILE_CHANGED);
    const named = rows.flatMap((row) => [row.was, row.became]);
    return new Set(named.filter((hash): hash is string => typeof hash === 'string'));
  }

  /** A file's recorded changes, oldest first. */
  async fileChanges(file: string): Promise<HistoryRow[]> {
    return this.db
      .prepare(
        `SELECT * FROM history WHERE type = ? AND json_extract(body, '$.path') = ?
         ORDER BY at, machine, seq`,
      )
      .all(FILE_CHANGED, file)
      .map(toRow);
  }

  /**
   * The file changes a run made (`antctl history --run`, DESIGN A6): the rows that count as its,
   * alone or shared, oldest first.
   */
  async runFileChanges(run: string): Promise<HistoryRow[]> {
    return this.db
      .prepare(
        `SELECT * FROM history WHERE type = ?
           AND EXISTS (SELECT 1 FROM json_each(body, '$.runs') WHERE value = ?)
         ORDER BY at, machine, seq`,
      )
      .all(FILE_CHANGED, run)
      .map(toRow);
  }

  /** A run's turns and how many of them were a redo (a flow step's follow-up), from its `run.turn` rows (P27 point 1). */
  async runTurns(run: string): Promise<{ turns: number; followUps: number }> {
    // Only the rows of its own time are read: a flow's page asks this for every step.
    const row = this.db.prepare('SELECT started_at, ended_at FROM runs WHERE id = ?').get(run);
    const since = String(row?.started_at ?? '');
    const until =
      typeof row?.ended_at === 'string'
        ? new Date(Date.parse(row.ended_at) + 60_000).toISOString()
        : '9';
    const raw = this.db
      .prepare(
        `SELECT count(*) AS turns,
                coalesce(SUM(CASE WHEN json_extract(body, '$.prompt_kind') = 'redo' THEN 1 ELSE 0 END), 0) AS redos
         FROM history WHERE type = 'run.turn' AND at >= ? AND at <= ? AND json_extract(body, '$.run') = ?`,
      )
      .get(since, until, run);
    return { turns: Number(raw?.turns ?? 0), followUps: Number(raw?.redos ?? 0) };
  }

  /** The tool actions a run's turns made, summed from its `run.turn` rows (each is a model call and a re-read of the whole context). */
  async runActions(run: string): Promise<number> {
    const raw = this.db
      .prepare(
        `SELECT coalesce(SUM(json_extract(body, '$.actions')), 0) AS actions
         FROM history WHERE type = 'run.turn' AND json_extract(body, '$.run') = ?`,
      )
      .get(run);
    return Number(raw?.actions ?? 0);
  }

  /**
   * A run's end row's body. The run's own row holds its end's time, so the row is found by type and
   * time (the index there is), not among every run's end; a run with no row at that time is
   * searched for.
   */
  private runEndRow(run: string): Record<string, unknown> | undefined {
    const raw =
      this.db
        .prepare(
          `SELECT body FROM history WHERE type = ?
             AND at = (SELECT ended_at FROM runs WHERE id = ?)
             AND json_extract(body, '$.run') = ?
           ORDER BY at DESC LIMIT 1`,
        )
        .get(WORK_EVENTS.runEnded, run, run) ??
      this.db
        .prepare(
          `SELECT body FROM history WHERE type = ? AND json_extract(body, '$.run') = ?
           ORDER BY at DESC LIMIT 1`,
        )
        .get(WORK_EVENTS.runEnded, run);
    return raw ? (JSON.parse(String(raw.body)) as Record<string, unknown>) : undefined;
  }

  /** A run's end row as recorded, e.g. what was checked (P71); undefined before the run ended. */
  async runEndBody(run: string): Promise<Record<string, unknown> | undefined> {
    return this.runEndRow(run);
  }

  /**
   * What a run's end row says: why it ended as it did, and the hash of the raw output a stuck run
   * kept (P27 point 2); undefined before the run ended.
   */
  async runEnding(run: string): Promise<{ why: string | null; output: string | null } | undefined> {
    const body = this.runEndRow(run) as { why?: unknown; output?: unknown } | undefined;
    if (!body) return undefined;
    return {
      why: typeof body.why === 'string' ? body.why : null,
      output: typeof body.output === 'string' ? body.output : null,
    };
  }

  /**
   * The files a run changed in its project's folder, as the harness added them to its end
   * (P16 phase 2): undefined for a run that worked in no such folder.
   */
  async runFiles(run: string): Promise<RunFile[] | undefined> {
    const files = (this.runEndRow(run) as { files?: unknown } | undefined)?.files;
    if (!Array.isArray(files)) return undefined;
    return files.filter(
      (file): file is RunFile =>
        typeof file === 'object' &&
        file !== null &&
        typeof (file as RunFile).path === 'string' &&
        typeof (file as RunFile).change === 'string',
    );
  }

  /**
   * Who last changed `file` (FR-01.11, ADR-0018 point 1): your text when it was you (`you`,
   * `local`), or `outside` with no run other than a `desk` live while it was made (a row written
   * before that origin, or without the list, counts as none); learned text otherwise. Undefined for
   * a file never recorded, or deleted.
   */
  async fileAuthor(file: string): Promise<FileAuthor | undefined> {
    const latest = this.db
      .prepare('SELECT history_id, hash FROM file_latest WHERE path = ?')
      .get(file);
    if (!latest || latest.hash === null) return undefined;
    const raw = this.db
      .prepare('SELECT * FROM history WHERE id = ?')
      .get(String(latest.history_id));
    if (!raw) return undefined;
    const row = toRow(raw);
    const body = (row.body ?? {}) as { runs_live?: unknown; runs?: unknown };
    const live = Array.isArray(body.runs_live) ? body.runs_live.length : 0;
    const runs = Array.isArray(body.runs)
      ? body.runs.filter((one): one is string => typeof one === 'string')
      : [];
    const yours =
      row.origin === 'you' ||
      row.origin === 'local' ||
      ((row.origin === 'outside' || row.actor === 'outside') && live === 0);
    return {
      text: yours ? 'yours' : 'learned',
      actor: row.actor,
      origin: row.origin,
      at: row.at,
      row: row.id,
      runs,
      ...(row.project ? { project: row.project } : {}),
    };
  }

  /**
   * The writes of the turns that ended at or after `since` (ISO-8601), from their `run.turn`
   * rows (P05 point 0.14), oldest first; turns that show none are left out.
   */
  async turnWrites(since: string): Promise<TurnWrites[]> {
    const out: TurnWrites[] = [];
    for (const row of await this.history({ type: 'run.turn', since })) {
      const body = (row.body ?? {}) as Record<string, unknown>;
      const writes = Array.isArray(body.writes)
        ? body.writes.filter((one): one is string => typeof one === 'string')
        : [];
      if (writes.length === 0 || typeof body.run !== 'string') continue;
      const end = Date.parse(row.at);
      const started = typeof body.started_at === 'string' ? Date.parse(body.started_at) : NaN;
      const ms = typeof body.ms === 'number' ? body.ms : 0;
      out.push({
        run: body.run,
        turn: typeof body.turn === 'number' ? body.turn : 0,
        start: Number.isFinite(started) ? started : end - ms,
        end,
        writes,
      });
    }
    return out;
  }

  /**
   * The runs other than a `desk` live at some time between `from` and `to` (ISO-8601), by id
   * (FR-12.11): started by `to`, and running still or ended at or after `from`.
   */
  async runsLive(from: string, to: string): Promise<string[]> {
    return this.db
      .prepare(
        `SELECT id FROM runs WHERE kind <> 'desk' AND started_at <= ?
           AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at, id`,
      )
      .all(to, from)
      .map((raw) => String(raw.id));
  }

  /** When file history last looked at your whole folder (ISO-8601); undefined before it did. */
  async fileScanAt(): Promise<string | undefined> {
    const raw = this.db
      .prepare('SELECT position FROM cursors WHERE name = ?')
      .get(FILE_SCAN_CURSOR);
    return raw ? String(raw.position) : undefined;
  }

  /** Remembers when file history looked at your whole folder (bookkeeping, not a history row). */
  async setFileScanAt(at: string): Promise<void> {
    this.guardRun('record file changes');
    this.db.write('remember the file scan', () => {
      this.db
        .prepare(
          `INSERT INTO cursors (name, position, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at`,
        )
        .run(FILE_SCAN_CURSOR, at, new Date().toISOString());
    });
  }

  /** Every lane's current state, by lane name (FR-08.08). */
  async laneStates(): Promise<Map<string, LaneStateRow>> {
    const rows = this.db.prepare('SELECT * FROM lane_states ORDER BY lane').all();
    return new Map(
      rows.map((raw) => {
        const row: LaneStateRow = {
          lane: String(raw.lane),
          state: String(raw.state) as LaneState,
          actor: String(raw.actor),
          at: String(raw.updated_at),
          historyId: String(raw.history_id),
          ...cachedFacts(raw),
        };
        return [row.lane, row];
      }),
    );
  }

  /**
   * Sets lanes' states as the caller, in one transaction: a `lane.state` history row for each
   * lane whose state or pauses change, with the state before it, and the cache with it. A lane
   * already in the state, or in one of its `unless` states, is left alone; so is a paused lane
   * whose pauses the change doesn't clear. Returns the rows written.
   */
  async setLaneStates(changes: readonly LaneStateChange[]): Promise<HistoryRow[]> {
    this.guardRun('change a lane');
    for (const change of changes) {
      if (
        change.state !== undefined &&
        !(LANE_STATES as readonly string[]).includes(change.state)
      ) {
        throw new AppError(`bad lane state ${JSON.stringify(change.state)}`);
      }
      if (
        change.quota !== undefined &&
        !(LANE_QUOTAS as readonly string[]).includes(change.quota)
      ) {
        throw new AppError(`bad lane quota ${JSON.stringify(change.quota)}`);
      }
      if (typeof change.lane !== 'string' || change.lane === '') {
        throw new AppError(`bad lane name ${JSON.stringify(change.lane)}`);
      }
      if (
        (change.state === 'paused' || change.pause !== undefined) &&
        pauseOf(change) === 'adapter' &&
        !change.run
      ) {
        throw new AppError(`a pause after an adapter failure names its run (lane ${change.lane})`);
      }
    }
    if (changes.length === 0) return [];
    return this.db.write(`set ${changes.length} lane state(s)`, () => {
      const written: HistoryRow[] = [];
      for (const change of changes) {
        const row = this.laneStateInside(change);
        if (row) written.push(row);
      }
      return written;
    });
  }

  /**
   * Records a change to `tool`'s cap (FR-08.27), which lives in lanes.toml, with who made it, and
   * sets the `capped` fact of each of its lanes as `capped` says, in one transaction. A run can't,
   * like a lane's pause. Returns the cap's row.
   */
  async recordToolCap(change: {
    tool: string;
    cap: ToolCap;
    previous: ToolCap;
    capped: readonly string[];
    uncapped: readonly string[];
  }): Promise<HistoryRow> {
    this.guardRun('change a lane');
    if (typeof change.tool !== 'string' || change.tool === '') {
      throw new AppError(`bad tool name ${JSON.stringify(change.tool)}`);
    }
    // Loaded here, so a command that never changes a cap doesn't load the lanes file code (P20 phase 2).
    const { TOOL_CAPS } = await import('../lanes/lanes-file.js');
    if (!(TOOL_CAPS as readonly string[]).includes(change.cap))
      throw new AppError(`bad cap ${JSON.stringify(change.cap)}`);
    const prepared = this.prepareEvent(
      {
        type: LANE_CAP,
        body: { tool: change.tool, cap: change.cap, previous: change.previous },
      },
      false,
    );
    const reason = `${COMMAND} lane cap ${change.tool} ${change.cap}`;
    return this.db.write(`cap ${change.tool} at ${change.cap}`, () => {
      const row = this.insertRow(prepared);
      for (const lane of change.capped) this.laneStateInside({ lane, capped: true, reason });
      for (const lane of change.uncapped) this.laneStateInside({ lane, capped: false, reason });
      return row;
    });
  }

  /**
   * Sets a pool's quota state (ADR-0030 points 5 and 6): its event, the pool's cache and its lanes'
   * states, in one transaction. Returns the event's row.
   */
  async setPool(change: PoolChange): Promise<HistoryRow> {
    this.guardRun('change a pool');
    if (typeof change.pool !== 'string' || change.pool === '') {
      throw new AppError(`bad pool name ${JSON.stringify(change.pool)}`);
    }
    if (!(POOL_STATES as readonly string[]).includes(change.state)) {
      throw new AppError(`bad pool state ${JSON.stringify(change.state)}`);
    }
    const out = change.state === 'out';
    // (`probing` and `ready` carry no reset time.)
    const body: Record<string, unknown> = {
      ...change.detail,
      pool: change.pool,
      state: change.state,
      until: out ? (change.until ?? null) : null,
      // A probing pool keeps the count of failed checks, for the next back-off step (ADR-0030).
      attempts: out || change.state === 'probing' ? (change.attempts ?? 0) : 0,
      lanes: [...change.lanes],
    };
    const prepared = this.prepareEvent({ type: change.event, body }, false);
    return this.db.write(`set pool ${change.pool} ${change.state}`, () => {
      const row = this.insertRow(prepared);
      this.replayQuota(row);
      const reason = `${change.event} of pool ${change.pool}`;
      // The pool's quota is a fact of each of its lanes, apart from the others (FR-08.08).
      for (const lane of change.lanes) {
        this.laneStateInside({
          lane,
          quota: out ? 'out' : change.state === 'probing' ? 'probing' : 'fine',
          reason,
          ...(out && change.until !== undefined ? { until: change.until } : {}),
        });
      }
      return row;
    });
  }

  /**
   * Records a check of a tool's limits made on its own (P32, ADR-0030 point 13): the window shares
   * it reported on `pool`, which replace the pool's windows of those names, and when it was made,
   * so the next check waits its interval whether this one found windows or not. `failed` says why
   * it found none; `told: false` says a turn check found the tool tells none in a turn. One that
   * says nothing new writes no row (it returns none): only the report's time moves, in a cursor.
   */
  async reportWindows(report: {
    pool: string;
    tool: string;
    via: 'report' | 'files' | 'turn';
    windows: readonly Record<string, unknown>[];
    failed?: string;
    told?: boolean;
  }): Promise<HistoryRow | undefined> {
    this.guardRun('record a limit check');
    const cursor = `${LIMITS_CURSOR}${report.pool}:${report.via}`;
    const prepared = this.prepareEvent(
      {
        type: QUOTA_EVENTS.report,
        body: {
          pool: report.pool,
          tool: report.tool,
          via: report.via,
          windows: [...report.windows],
          ...(report.failed === undefined ? {} : { failed: report.failed }),
          ...(report.told === undefined ? {} : { told: report.told }),
        },
      },
      false,
    );
    return this.db.write(`report limits of pool ${report.pool}`, () => {
      if (this.nothingNew(report)) {
        const at = new Date().toISOString();
        this.db
          .prepare(
            `INSERT INTO cursors (name, position, updated_at) VALUES (?, ?, ?)
             ON CONFLICT (name) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at`,
          )
          .run(cursor, JSON.stringify({ at, windows: report.windows }), at);
        return undefined;
      }
      const row = this.insertRow(prepared);
      this.replayQuota(row);
      return row;
    });
  }

  /** Takes windows that are another pool's out of `pool`'s numbers, as the harness. */
  async disownWindows(pool: string, windows: readonly string[]): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness disowns windows');
    const prepared = this.prepareEvent(
      { type: QUOTA_EVENTS.disowned, body: { pool, windows: [...windows] } },
      false,
    );
    this.db.write(`disown windows of pool ${pool}`, () => {
      this.replayQuota(this.insertRow(prepared));
    });
  }

  /**
   * True when a limit check says what the last one of its kind said, and the pool's windows still
   * stand as it reports them. Inside a write.
   */
  private nothingNew(report: {
    pool: string;
    via: string;
    windows: readonly Record<string, unknown>[];
    failed?: string;
    told?: boolean;
  }): boolean {
    const raw = this.db
      .prepare(
        `SELECT body FROM history WHERE type = ? AND json_extract(body, '$.pool') = ?
           AND json_extract(body, '$.via') = ? ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(QUOTA_EVENTS.report, report.pool, report.via);
    if (!raw) return false;
    const last = JSON.parse(String(raw.body)) as Record<string, unknown>;
    if (last.failed !== report.failed || last.told !== report.told) return false;
    const before = Array.isArray(last.windows) ? last.windows : [];
    if (before.length !== report.windows.length) return false;
    const stored = this.poolWindowsNow().get(report.pool) ?? [];
    return report.windows.every((window) => {
      const now = stored.find((one) => one.name === window.name);
      return now !== undefined && sameWindowReport(now, window);
    });
  }

  /** When a limit check of `via` that said nothing new was last made on `pool`, if one was. */
  async limitCheckRepeatedAt(pool: string, via: 'report' | 'turn'): Promise<string | undefined> {
    const position = await this.cursor(`${LIMITS_CURSOR}${pool}:${via}`);
    return position === undefined ? undefined : (JSON.parse(position) as { at: string }).at;
  }

  /** Every pool's quota state, by pool name; a pool that never ran out has none. */
  async poolStates(): Promise<Map<string, PoolStateRow>> {
    const rows = this.db.prepare('SELECT * FROM pool_states ORDER BY pool').all();
    return new Map(
      rows.map((raw) => [
        String(raw.pool),
        {
          pool: String(raw.pool),
          state: String(raw.state) as PoolState,
          until: typeof raw.until === 'string' ? raw.until : null,
          attempts: Number(raw.attempts),
          at: String(raw.at),
          probeRun: typeof raw.probe_run === 'string' ? raw.probe_run : null,
        },
      ]),
    );
  }

  /**
   * Which side of its spare threshold `pool` was last recorded on (ADR-0030 point 7): `above` after a
   * `quota.threshold` row with `reason = "spare"`, `below` after `quota.freed`; none before either.
   */
  async lastCrossing(pool: string): Promise<'above' | 'below' | undefined> {
    const raw = this.db
      .prepare(
        `SELECT type FROM history WHERE type IN (?, ?) AND json_extract(body, '$.pool') = ?
           AND (type = ? OR json_extract(body, '$.reason') = 'spare')
         ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(QUOTA_EVENTS.threshold, QUOTA_EVENTS.freed, pool, QUOTA_EVENTS.freed);
    if (!raw) return undefined;
    return raw.type === QUOTA_EVENTS.freed ? 'below' : 'above';
  }

  /**
   * The history rows of `types` about `pool`, oldest first: those at or after `since`, or only the
   * latest `limit` (ADR-0030 point 4: a window's reports, a pool's observations).
   */
  async poolRows(
    pool: string,
    types: readonly string[],
    options: { since?: string; limit?: number } = {},
  ): Promise<HistoryRow[]> {
    if (types.length === 0) return [];
    const params: (string | number)[] = [...types, pool];
    let where = `type IN (${types.map(() => '?').join(', ')}) AND json_extract(body, '$.pool') = ?`;
    if (options.since !== undefined) {
      where += ' AND at >= ?';
      params.push(options.since);
    }
    let sql = `SELECT * FROM history WHERE ${where} ORDER BY at DESC, machine DESC, seq DESC`;
    if (options.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }
    return this.db
      .prepare(sql)
      .all(...params)
      .map(toRow)
      .reverse();
  }

  /** The windows each pool's agent tool last reported, by pool, each pool's by name. */
  async poolWindows(): Promise<Map<string, PoolWindowRow[]>> {
    return this.poolWindowsNow();
  }

  private poolWindowsNow(): Map<string, PoolWindowRow[]> {
    const pools = new Map<string, PoolWindowRow[]>();
    for (const raw of this.db.prepare('SELECT * FROM pool_windows ORDER BY pool, name').all()) {
      const row: PoolWindowRow = {
        pool: String(raw.pool),
        name: String(raw.name),
        period: typeof raw.period === 'string' ? raw.period : null,
        minutes: typeof raw.minutes === 'number' ? raw.minutes : null,
        used: Number(raw.used),
        resetsAt: typeof raw.resets_at === 'string' ? raw.resets_at : null,
        at: String(raw.at),
      };
      pools.set(row.pool, [...(pools.get(row.pool) ?? []), row]);
    }
    // A later check that said the same: the report is as fresh as that check.
    for (const raw of this.db
      .prepare('SELECT name, position FROM cursors WHERE substr(name, 1, ?) = ?')
      .all(LIMITS_CURSOR.length, LIMITS_CURSOR)) {
      const name = String(raw.name).slice(LIMITS_CURSOR.length);
      const repeat = JSON.parse(String(raw.position)) as {
        at: string;
        windows: Record<string, unknown>[];
      };
      for (const row of pools.get(name.slice(0, name.lastIndexOf(':'))) ?? []) {
        const window = repeat.windows.find((one) => one.name === row.name);
        if (!window || repeat.at <= row.at) continue;
        row.at = repeat.at;
        row.resetsAt = typeof window.resetsAt === 'string' ? window.resetsAt : null;
      }
    }
    return pools;
  }

  /** A run's usage; undefined before the run ended. */
  async usage(run: string): Promise<UsageRow | undefined> {
    const raw = this.db.prepare('SELECT * FROM usage WHERE run = ?').get(run);
    return raw ? toUsage(raw) : undefined;
  }

  /**
   * The usage recorded on `pool` at or after `since` (ISO-8601), oldest first, each with its run's
   * agent and its task's project (FR-03.09, FR-03.15, FR-03.24): what a `budget` check counts.
   */
  async usageIn(
    pool: string,
    since: string,
  ): Promise<
    (UsageRow & {
      agent: AgentRef | null;
      project: string | null;
      /** When its run started; its usage is recorded at the run's end. */
      startedAt: string | null;
    })[]
  > {
    return this.db
      .prepare(
        `SELECT usage.*, runs.agent AS run_agent, runs.started_at AS run_started,
           tasks.project AS task_project
         FROM usage LEFT JOIN runs ON runs.id = usage.run
         LEFT JOIN tasks ON tasks.id = usage.task
         WHERE usage.pool = ? AND usage.at >= ? ORDER BY usage.at, usage.run`,
      )
      .all(pool, since)
      .map((raw) => ({
        ...toUsage(raw),
        startedAt: typeof raw.run_started === 'string' ? raw.run_started : null,
        agent: isAgentRef(raw.run_agent) ? raw.run_agent : null,
        project: typeof raw.task_project === 'string' ? raw.task_project : null,
      }));
  }

  /**
   * Every run's usage recorded at or after `since` (ISO-8601), oldest first, with its run's agent
   * and kind, and its task's kind and project (else its goal's): what `antctl stats --cost`
   * shows (FR-13.17). A wake run's goal is the goal of the events it handled.
   */
  async usageSince(since: string): Promise<
    (UsageRow & {
      agent: AgentRef | null;
      runKind: RunKind | null;
      taskKind: string | null;
      project: string | null;
    })[]
  > {
    return this.db
      .prepare(
        `SELECT usage.*, runs.agent AS run_agent, runs.kind AS run_kind, tasks.kind AS task_kind,
                COALESCE(tasks.project, goals.project) AS usage_project
         FROM usage LEFT JOIN runs ON runs.id = usage.run
         LEFT JOIN tasks ON tasks.id = usage.task LEFT JOIN goals ON goals.id = usage.goal
         WHERE usage.at >= ? ORDER BY usage.at, usage.run`,
      )
      .all(since)
      .map((raw) => ({
        ...toUsage(raw),
        agent: isAgentRef(raw.run_agent) ? raw.run_agent : null,
        runKind: typeof raw.run_kind === 'string' ? (raw.run_kind as RunKind) : null,
        taskKind: typeof raw.task_kind === 'string' ? raw.task_kind : null,
        project: typeof raw.usage_project === 'string' ? raw.usage_project : null,
      }));
  }

  /** Rebuilds the lane-state cache from history (FR-08.08). */
  async rebuildLaneStates(): Promise<void> {
    this.guardRun('rebuild the ledger');
    this.db.write('rebuild lane states', () => this.rebuildLaneStatesInside());
  }

  private rebuildLaneStatesInside(): void {
    this.db.sql.exec('DELETE FROM lane_states');
    const facts = new Map<string, LaneFacts>();
    for (const raw of this.db
      .prepare(`SELECT * FROM history WHERE type = ? ${CHAIN_ORDER}`)
      .all(LANE_STATE)) {
      const row = toRow(raw);
      const body = row.body as { lane?: unknown; state?: unknown };
      if (typeof body.lane !== 'string') continue;
      if (!(LANE_STATES as readonly unknown[]).includes(body.state)) continue;
      const after = laneFactsAfter(facts.get(body.lane), row);
      facts.set(body.lane, after);
      this.writeLaneState(row, body.lane, after);
    }
  }

  /** Writes a lane's cache row from its latest `lane.state` row. Inside a write. */
  private writeLaneState(row: HistoryRow, lane: string, facts: LaneFacts): void {
    this.db
      .prepare(
        `INSERT INTO lane_states (lane, state, history_id, actor, updated_at, until, paused_by_you, paused_by_adapter, installed, quota, capped)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (lane) DO UPDATE SET state = excluded.state, history_id = excluded.history_id,
           actor = excluded.actor, updated_at = excluded.updated_at, until = excluded.until,
           paused_by_you = excluded.paused_by_you, paused_by_adapter = excluded.paused_by_adapter,
           installed = excluded.installed, quota = excluded.quota, capped = excluded.capped`,
      )
      .run(
        lane,
        laneStateOf(facts),
        row.id,
        row.actor,
        row.at,
        facts.until,
        facts.pauses.includes('you') ? 1 : 0,
        facts.pauses.includes('adapter') ? 1 : 0,
        facts.installed === null ? null : facts.installed ? 1 : 0,
        facts.quota,
        facts.capped === true ? 1 : 0,
      );
  }

  /** Creates a task (`task.created`, then its move to `queued`) as the caller, its assigner. */
  async createTask(input: NewTask): Promise<TaskRow> {
    this.guardRun('create a task');
    const id = uuidv7();
    const body: Record<string, unknown> = { task: id, kind: input.kind, title: input.title };
    if (input.lane !== undefined) body.lane = input.lane;
    const created = this.prepareEvent({ type: WORK_EVENTS.taskCreated, body }, false);
    const moved = this.prepareEvent(
      {
        type: WORK_EVENTS.transition,
        body: { entity: 'task', id, from: null, to: 'queued', cause: 'created' },
      },
      false,
    );
    this.db.write('create task', () => {
      const row = this.insertRow(created);
      const move = this.insertRow(moved);
      this.db
        .prepare(
          `INSERT INTO tasks (id, kind, lane, title, assigner, state, created_at, updated_at, history_id)
           VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
        )
        .run(id, input.kind, input.lane ?? null, input.title, row.actor, row.at, move.at, move.id);
    });
    return (await this.task(id))!;
  }

  async task(id: string): Promise<TaskRow | undefined> {
    const raw = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return raw ? toTask(raw) : undefined;
  }

  /** Tasks, newest first; only `kind`'s, or only `goal`'s, when given. */
  async tasks(filter: { kind?: TaskKind; goal?: string; limit?: number } = {}): Promise<TaskRow[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.kind !== undefined) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.goal !== undefined) {
      where.push('goal = ?');
      params.push(filter.goal);
    }
    return this.db
      .prepare(
        `SELECT * FROM tasks ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, filter.limit ?? -1)
      .map(toTask);
  }

  /**
   * The ids of `table`'s rows ending with `end` (P06 point 0.1), at most 10, so a command can tell
   * a unique end from an ambiguous one.
   */
  async idsEndingWith(
    table: 'tasks' | 'goals' | 'requests' | 'inbox' | 'lessons' | 'runs',
    end: string,
  ): Promise<string[]> {
    if (!/^[0-9a-f-]+$/.test(end)) return [];
    return this.db
      .prepare(`SELECT id FROM ${table} WHERE substr(id, -?) = ? ORDER BY id LIMIT 10`)
      .all(end.length, end)
      .map((raw) => String(raw.id));
  }

  /**
   * Creates a goal (FR-09.01) as the caller, its creator: you or an agent. Its planner is the
   * creator unless `planner` names you or a current person (FR-09.22); its project must have been
   * added. A planner other than its creator gets a notice of the new goal, which wakes a person.
   */
  async createGoal(input: NewGoal): Promise<GoalRow> {
    const creator = this.creatorRef('create a goal');
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (text === '') throw new UsageError('a goal needs its text');
    const priority = input.priority ?? 'normal';
    if (!(PRIORITIES as readonly string[]).includes(priority)) {
      throw new UsageError(`a priority is one of ${PRIORITIES.join(', ')}`);
    }
    const planner = input.planner ?? creator;
    const project = input.project ?? null;
    const id = uuidv7();
    const prepared = this.prepareEvent(
      {
        type: GOAL_EVENTS.created,
        body: {
          goal: id,
          text,
          project,
          priority,
          planner,
          creator,
          ...(input.oneOff === true ? { one_off: true } : {}),
        },
        project,
      },
      false,
    );
    this.db.write('create goal', () => {
      if (
        project !== null &&
        !this.db.prepare('SELECT 1 AS found FROM projects WHERE name = ?').get(project)
      ) {
        throw new RefusedError(`there's no project "${project}"`, {
          fix: `add it with \`${COMMAND} project add ${project}\``,
        });
      }
      this.checkPlannerInside(planner);
      const row = this.insertRow(prepared);
      this.replayWork(row);
      // The planner is woken for its goal's events, the goal's creation first (FR-09.22,
      // FR-09.25; DESIGN A5), unless it created the goal itself.
      if (planner !== creator) {
        this.itemInside({
          to: planner as Recipient,
          kind: 'notice',
          about: row,
          from: creator,
          goal: id,
          task: null,
        });
      }
    });
    return this.goalInside(id)!;
  }

  async goal(id: string): Promise<GoalRow | undefined> {
    return this.goalInside(id);
  }

  /** Every goal, oldest first, each with its state worked out. */
  async goals(): Promise<GoalRow[]> {
    const raws = this.db.prepare('SELECT * FROM goals ORDER BY created_at, id').all();
    // Every goal's task states in one read.
    const states = new Map<string, TaskState[]>();
    for (const raw of this.db
      .prepare('SELECT goal, state FROM tasks WHERE goal IS NOT NULL')
      .all()) {
      const goal = String(raw.goal);
      const of = states.get(goal);
      if (of) of.push(String(raw.state) as TaskState);
      else states.set(goal, [String(raw.state) as TaskState]);
    }
    return raws.map((raw) => toGoal(raw, states.get(String(raw.id)) ?? []));
  }

  /**
   * Sets a goal's priority (FR-09.14): its creator's, else yours only (P06 point 0.2), recorded
   * when refused.
   */
  async setGoalPriority(id: string, priority: Priority): Promise<GoalRow> {
    if (!(PRIORITIES as readonly string[]).includes(priority)) {
      throw new UsageError(`a priority is one of ${PRIORITIES.join(', ')}`);
    }
    const goal = this.openGoal(id);
    if (this.callerRef() !== goal.creator) this.onlyYou(`goal ${id} priority`);
    if (goal.priority === priority) return goal;
    const prepared = this.prepareEvent(
      { type: GOAL_EVENTS.priority, body: { goal: id, priority, previous: goal.priority } },
      false,
    );
    this.db.write('set goal priority', () => this.replayWork(this.insertRow(prepared)));
    return this.goalInside(id)!;
  }

  /**
   * Gives a goal another planner: you or a current person. Yours, its planner's or the harness's
   * (a retire's hand-over).
   */
  async setGoalPlanner(id: string, planner: CreatorRef): Promise<GoalRow> {
    const goal = this.openGoal(id);
    const by = this.callerRef();
    if (this.caller.kind !== 'core' && by !== 'you' && by !== goal.planner) {
      this.refuseCommand(
        `goal ${id} planner`,
        `only the goal's planner (${goal.planner}) or you can`,
      );
    }
    if (goal.planner === planner) return goal;
    const prepared = this.prepareEvent(
      { type: GOAL_EVENTS.planner, body: { goal: id, planner, previous: goal.planner } },
      false,
    );
    this.db.write('set goal planner', () => {
      this.checkPlannerInside(planner);
      this.replayWork(this.insertRow(prepared));
    });
    return this.goalInside(id)!;
  }

  /**
   * Closes a goal (FR-09.12, P06 point 0.2). `done`: by its planner or you, refused while a task
   * of it is open. `cancelled`: by its planner, its creator or you; its open tasks are cancelled,
   * except those with a live run, for which a `run.stop` row asks whoever serves the run to end it
   * `cancelled`; its claim is released. The flows that are parts of its flow are cancelled with it.
   * All in one transaction.
   */
  async closeGoal(
    id: string,
    to: ClosedGoal,
    why?: string,
  ): Promise<{ goal: GoalRow; cancelled: string[]; stopping: string[] }> {
    const goal = this.openGoal(id);
    const by = this.callerRef();
    const allowed =
      this.caller.kind === 'core' ||
      by === 'you' ||
      by === goal.planner ||
      (to === 'cancelled' && by === goal.creator);
    if (!allowed) {
      const who = to === 'done' ? `its planner (${goal.planner})` : `its planner or its creator`;
      this.refuseCommand(
        `goal ${id} ${to === 'done' ? 'done' : 'cancel'}`,
        `only ${who} or you can ${to === 'done' ? 'close' : 'cancel'} goal ${id}`,
      );
    }
    const cancelled: string[] = [];
    const stopping: string[] = [];
    await this.flowReady();
    await this.writeOrRefuse(`close goal ${id}`, () => {
      // A flow goal closed from outside ends its flow run first, so no cancelled task moves it on.
      // Its parts come after it: one that ended first would answer a step of a run still going.
      const parts = to === 'cancelled' ? this.flowPartGoalsInside(id) : [];
      for (const each of [id, ...parts]) {
        this.flowEndOfGoalInside(each, `goal ${to === 'done' ? 'done' : 'cancelled'}`);
      }
      const open = [id, ...parts]
        .flatMap((each) =>
          this.db
            .prepare('SELECT id, state FROM tasks WHERE goal = ? ORDER BY created_at, id')
            .all(each),
        )
        .filter((raw) => !isFinalTask(String(raw.state)));
      if (to === 'done' && open.length > 0) {
        return new Refusal(
          { entity: 'goal', id, from: goal.state, to, cause: 'goal done' },
          `goal ${id} has ${open.length} open task${open.length === 1 ? '' : 's'}; it can be done once none is open`,
        );
      }
      for (const raw of open) {
        const task = String(raw.id);
        const live = this.db
          .prepare("SELECT id FROM runs WHERE task = ? AND state = 'running'")
          .all(task);
        if (live.length > 0) {
          for (const run of live) {
            this.insertRow(
              this.prepareEvent(
                {
                  type: WORK_EVENTS.runStop,
                  body: {
                    run: String(run.id),
                    task,
                    reason: 'cancelled',
                    why: 'its goal was cancelled',
                  },
                },
                false,
              ),
            );
          }
          stopping.push(task);
          continue;
        }
        const moved = this.moveInside('task', task, 'cancelled', 'goal cancelled', {
          cascade: false,
        });
        if (moved instanceof Refusal) return moved;
        cancelled.push(task);
      }
      const close = (each: string): HistoryRow | Refusal => {
        const cause = to === 'done' ? 'goal done' : 'goal cancelled';
        const row = this.moveInside('goal', each, to, cause, { why });
        if (row instanceof Refusal) return row;
        this.withdrawInside('goal', each, `goal ${each} is ${to}`);
        if (to === 'cancelled')
          this.db.prepare('DELETE FROM leases WHERE name = ?').run(`goal:${each}`);
        return row;
      };
      for (const each of parts) {
        const closed = close(each);
        if (closed instanceof Refusal) return closed;
      }
      return close(id);
    });
    return { goal: this.goalInside(id)!, cancelled, stopping };
  }

  /**
   * Creates tasks of goals (FR-09.02, FR-09.06), in one transaction, each queued: assigned by the
   * caller, or, for you or the harness, by `assigner` (a plan's tasks are its planner's). Waits
   * name task ids or keys of the batch; a wait that makes a loop, or names a task that's gone or
   * can't be done any more, is refused (FR-09.04).
   */
  async addTasks(
    inputs: readonly NewGoalTask[],
    options: { assigner?: CreatorRef } = {},
  ): Promise<TaskRow[]> {
    const prepared = this.prepareTasks(inputs, options);
    this.db.write('add tasks', () => this.insertTasksInside(inputs, prepared));
    return prepared.map(({ id }) =>
      toTask(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)!),
    );
  }

  /**
   * Writes a new version of a goal's plan (FR-09.02; ADR-0022 point 9) in one transaction: the
   * tasks it drops (each left out or changed before it had a run), the tasks it creates, assigned
   * by `assigner`, and the `plan.version` row with the file's text, who wrote it, why, and each
   * key's task. Refused while the goal is closed or another run holds its claim.
   */
  async writePlan(input: NewPlanVersion): Promise<PlanVersion> {
    const goal = this.openGoal(input.goal);
    const claim = await this.goalClaimedByOther(input.goal);
    if (claim) {
      throw new RefusedError(
        `goal ${input.goal} is claimed by another run (pid ${claim.holder.pid}); a plan can't change under it`,
        { fix: 'try again when that run has ended' },
      );
    }
    const prepared = this.prepareTasks(input.create, { assigner: goal.planner });
    const by = this.callerRef() ?? actorOf(this.caller);
    const created = new Map(
      input.create.map((task, n) => [task.key ?? prepared[n]!.id, prepared[n]!.id]),
    );
    const tasks = { ...input.keep, ...Object.fromEntries(created) };
    let version = 0;
    this.db.write(`plan goal ${input.goal}`, () => {
      version = this.planVersionsInside(input.goal).length + 1;
      for (const task of input.drop) {
        const moved = this.moveInside(
          'task',
          task,
          'dropped',
          `left out of plan version ${version}`,
        );
        if (moved instanceof Refusal) throw new RefusedError(moved.message);
      }
      this.insertTasksInside(input.create, prepared);
      const row = this.insertRow(
        this.prepareEvent(
          {
            type: PLAN_EVENTS.version,
            body: {
              goal: input.goal,
              version,
              text: input.text,
              ...(input.why === undefined ? {} : { why: input.why }),
              by,
              tasks,
              entries: input.entries,
              added: [...created.keys()],
              dropped: input.dropKeys,
            },
          },
          false,
        ),
      );
      this.db.prepare('UPDATE goals SET updated_at = ? WHERE id = ?').run(row.at, input.goal);
    });
    return this.planVersionsInside(input.goal).find((one) => one.version === version)!;
  }

  /** A goal's plan versions, oldest first (FR-09.02): earlier ones stay readable. */
  async planVersions(goal: string): Promise<PlanVersion[]> {
    return this.planVersionsInside(goal);
  }

  /** Each planned goal's latest plan version number, all in one read. */
  async latestPlanVersions(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const raw of this.db
      .prepare(
        `SELECT json_extract(body, '$.goal') AS goal, json_extract(body, '$.version') AS version
         FROM history WHERE type = ? ${CHAIN_ORDER}`,
      )
      .all(PLAN_EVENTS.version)) {
      out.set(String(raw.goal), Number(raw.version));
    }
    return out;
  }

  private planVersionsInside(goal: string): PlanVersion[] {
    return this.db
      .prepare(
        `SELECT * FROM history WHERE type = ? AND json_extract(body, '$.goal') = ? ${CHAIN_ORDER}`,
      )
      .all(PLAN_EVENTS.version, goal)
      .map(toRow)
      .map((row) => {
        const body = (row.body ?? {}) as Record<string, unknown>;
        const record = (value: unknown): Record<string, string> =>
          typeof value === 'object' && value !== null
            ? Object.fromEntries(
                Object.entries(value).filter(
                  (entry): entry is [string, string] => typeof entry[1] === 'string',
                ),
              )
            : {};
        return {
          goal,
          version: Number(body.version),
          text: typeof body.text === 'string' ? body.text : '',
          why: typeof body.why === 'string' ? body.why : null,
          by: typeof body.by === 'string' ? body.by : row.actor,
          tasks: record(body.tasks),
          entries: record(body.entries),
          added: stringList(JSON.stringify(body.added ?? [])),
          dropped: stringList(JSON.stringify(body.dropped ?? [])),
          at: row.at,
          row: row.id,
        };
      });
  }

  /**
   * The lease on a goal's claim (`goal:<id>`, ADR-0028) when a live holder other than the
   * caller's own run holds it; undefined otherwise.
   */
  async goalClaimedByOther(goal: string): Promise<Lease | undefined> {
    const lease = await this.lease(`goal:${goal}`);
    if (!lease || !(await this.shared.isAlive(lease.holder))) return undefined;
    const caller = this.caller;
    if (caller.kind === 'run') {
      const own = await this.run(caller.run);
      // The wake run's claim is held by its launcher (P06 point 0.17).
      const holders = [own?.holder, own?.process, own?.launcher].filter(
        (one) => one !== null && one !== undefined,
      );
      if (
        holders.some(
          (holder) =>
            holder.pid === lease.holder.pid &&
            Math.abs(holder.startedAt - lease.holder.startedAt) <= START_TIME_TOLERANCE_MS,
        )
      ) {
        return undefined;
      }
    }
    return lease;
  }

  /** Records a command refused to its caller (`command.refused`, as `core`), with why. */
  async recordCommandRefusal(body: Record<string, unknown>): Promise<HistoryRow> {
    return this.recordRefusal(CALL_EVENTS.refused, body);
  }

  /** Checks and stamps a batch of new tasks; nothing is written yet. */
  private prepareTasks(
    inputs: readonly NewGoalTask[],
    options: { assigner?: CreatorRef },
  ): PreparedTask[] {
    // A bare run assigns for its own task's assigner (P38 point 2), which `options` names.
    const bareRun = this.caller.kind === 'run' && this.caller.agent === 'bare';
    const by =
      this.caller.kind === 'core' || bareRun ? undefined : this.creatorRef('assign a task');
    const assigner = options.assigner ?? by;
    const startedBy =
      this.caller.kind === 'run' && this.caller.task !== null ? this.caller.task : undefined;
    if (assigner === undefined) throw new AppError('a task needs its assigner');
    if (by !== undefined && by !== 'you' && assigner !== by) {
      throw new RefusedError(`a run assigns as its own agent (${by}), not as ${assigner}`);
    }
    const ids = new Map<string, string>();
    for (const input of inputs) {
      const key = input.key ?? uuidv7();
      if (ids.has(key)) throw new UsageError(`the key "${key}" is used twice`);
      ids.set(key, uuidv7());
    }
    const prepared: PreparedTask[] = [];
    const waits = new Map<string, string[]>();
    inputs.forEach((input, n) => {
      const id = [...ids.values()][n]!;
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (title === '') throw new UsageError('a task needs its text');
      if (input.kind !== undefined) {
        const bad = badKind(input.kind);
        if (bad) throw new UsageError(`can't give a task the kind "${input.kind}": ${bad}`);
      }
      if (!isTaskOwner(input.owner))
        throw new UsageError(`bad owner ${JSON.stringify(input.owner)}`);
      if (typeof input.lane !== 'string' || input.lane === '') {
        throw new UsageError('a task needs its lane');
      }
      if (input.effort !== undefined && !isEffort(input.effort)) {
        throw new UsageError(`bad effort ${JSON.stringify(input.effort)}`);
      }
      if (
        input.quietMinutes !== undefined &&
        (!Number.isFinite(input.quietMinutes) || input.quietMinutes <= 0)
      ) {
        throw new UsageError('quiet minutes must be more than 0');
      }
      if (
        input.expectMinutes !== undefined &&
        (!Number.isFinite(input.expectMinutes) || input.expectMinutes <= 0)
      ) {
        throw new UsageError('expected minutes must be more than 0');
      }
      const waitsFor = (input.waitsFor ?? []).map((wait) => ids.get(wait) ?? wait);
      waits.set(id, waitsFor);
      const body: Record<string, unknown> = {
        task: id,
        goal: input.goal,
        title,
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        lane: input.lane,
        owner: input.owner,
        assigner,
        ...(input.parent === undefined ? {} : { parent: input.parent }),
        // Who started it (P38): the task whose run calls, else the main session it comes from.
        ...(startedBy === undefined
          ? input.session === undefined
            ? {}
            : { session: input.session }
          : { started_by: startedBy }),
        chain: [...(input.chain ?? [])],
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        waits_for: waitsFor,
        ...(input.quietMinutes === undefined ? {} : { quiet_minutes: input.quietMinutes }),
        ...(input.expectMinutes === undefined ? {} : { expect_minutes: input.expectMinutes }),
        ...(input.check === undefined ? {} : { check: input.check }),
        ...(input.key === undefined ? {} : { key: input.key }),
        ...(input.detail ?? {}),
      };
      prepared.push({
        id,
        created: this.prepareEvent({ type: WORK_EVENTS.taskCreated, body }, false),
        queued: this.prepareEvent(
          {
            type: WORK_EVENTS.transition,
            body: { entity: 'task', id, from: null, to: 'queued', cause: 'created' },
          },
          false,
        ),
        waits: waitsFor,
      });
    });
    const loop = findWaitLoop(waits);
    if (loop) {
      const names = new Map([...ids].map(([key, id]) => [id, key]));
      throw new RefusedError(
        `those waits make a loop: ${loop.map((id) => names.get(id) ?? id).join(' waits for ')}`,
        { fix: 'a task can wait only for tasks that never wait for it (FR-09.04)' },
      );
    }
    return prepared;
  }

  /** Writes a prepared batch of tasks with their caches. Inside a write. */
  private insertTasksInside(inputs: readonly NewGoalTask[], prepared: PreparedTask[]): void {
    {
      inputs.forEach((input, n) => {
        const { created, queued, waits: taskWaits } = prepared[n]!;
        const goal = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(input.goal);
        if (!goal) throw new AppError(`there's no goal ${input.goal}`);
        if (goal.closed !== null) {
          throw new RefusedError(
            `goal ${input.goal} is ${String(goal.closed)}; it takes no new task`,
          );
        }
        this.checkOwnerInside(input.owner);
        for (const wait of taskWaits) {
          if (prepared.some((other) => other.id === wait)) continue;
          const other = this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(wait);
          if (!other) throw new RefusedError(`there's no task ${wait} to wait for`);
          if (isFinalTask(String(other.state)) && other.state !== 'done') {
            throw new RefusedError(
              `task ${wait} ended ${String(other.state)}; nothing can wait for it`,
            );
          }
        }
        if (input.parent !== undefined) {
          const parent = this.db.prepare('SELECT goal FROM tasks WHERE id = ?').get(input.parent);
          if (!parent) throw new RefusedError(`there's no task ${input.parent}`);
        }
        const project =
          input.project === undefined
            ? typeof goal.project === 'string'
              ? goal.project
              : null
            : input.project;
        // The project is a fact of the row (ADR-0018), set here once the goal is read.
        const row = this.insertRow({ ...created, project });
        this.replayWork(row);
        if (input.brief !== undefined) {
          this.insertRow({ ...this.briefEvent(prepared[n]!.id, input.brief), project });
        }
        this.replayWork(this.insertRow(queued));
      });
    }
  }

  /**
   * The assigner's, or your, decision on a task (FR-09.26): `retry` (a new run, on another lane or
   * effort when given), `accept`, `fail` or `drop`, in the states ADR-0022 allows. From anyone else
   * it's refused and recorded.
   */
  async decideTask(
    id: string,
    choice: TaskChoice,
    options: { lane?: string; effort?: Effort; why?: string } = {},
  ): Promise<TaskRow> {
    const task = await this.task(id);
    if (!task) throw new AppError(`there's no task ${id}`);
    if (!(TASK_CHOICES as readonly string[]).includes(choice)) {
      throw new UsageError(`a decision is one of ${TASK_CHOICES.join(', ')}`);
    }
    const by = this.callerRef();
    if (this.caller.kind !== 'core' && by !== 'you' && by !== task.assigner) {
      this.refuseCommand(
        `task ${id} ${choice}`,
        `only the task's assigner (${task.assigner}) or you can decide on task ${id}`,
      );
    }
    await this.flowReady();
    const moving = options.lane !== undefined || options.effort !== undefined;
    if (moving && choice !== 'retry') {
      throw new UsageError('a lane or an effort goes with `retry` only');
    }
    if (options.effort !== undefined && !isEffort(options.effort)) {
      throw new UsageError(`bad effort ${JSON.stringify(options.effort)}`);
    }
    const lane = options.lane ?? task.lane;
    const effort = options.effort ?? task.effort;
    const changed = lane !== task.lane || effort !== task.effort;
    const moved = changed
      ? this.prepareEvent(
          {
            type: WORK_EVENTS.taskMoved,
            body: {
              task: id,
              ...(task.owner ? { owner: task.owner } : {}),
              ...(lane ? { lane } : {}),
              ...(effort ? { effort } : {}),
              by: by ?? actorOf(this.caller),
              ...(options.why === undefined ? {} : { why: options.why }),
            },
          },
          false,
        )
      : undefined;
    await this.writeOrRefuse(`task ${id} ${choice}`, () => {
      const state = String(this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(id)?.state);
      const takes = choicesNow(state as TaskState);
      if (!takes.includes(choice)) {
        return new Refusal(
          { entity: 'task', id, from: state, to: CHOICE_STATE[choice], cause: `task ${choice}` },
          takes.length > 0
            ? `task ${id} is ${state}; it takes ${takes.join(' or ')}, not ${choice}`
            : `task ${id} is ${state}; no decision works on it`,
        );
      }
      if (moved) this.replayWork(this.insertRow(moved));
      const result = this.moveInside('task', id, CHOICE_STATE[choice], `task ${choice}`, {
        why: options.why,
      });
      if (!(result instanceof Refusal)) this.dismissStuckReportsInside(id);
      return result;
    });
    return (await this.task(id))!;
  }

  /**
   * Moves a task to another owner, lane or effort (FR-09.08; P06 point 0.4): by its assigner or
   * you, while it isn't `running` and isn't final, with its new brief; anyone else is refused and
   * recorded. Its state stays; its assigner decides what follows (`antctl task`).
   */
  async moveTaskTo(
    id: string,
    to: {
      owner: TaskOwner;
      lane: string;
      effort?: Effort | undefined;
      why?: string | undefined;
      /** Whether the assigner picked the lane (P44 point 4). */
      lanePicked?: boolean | undefined;
    },
    brief?: string,
  ): Promise<TaskRow> {
    const task = await this.task(id);
    if (!task) throw new AppError(`there's no task ${id}`);
    const command = `assign --task ${id}`;
    const by = this.callerRef();
    if (this.caller.kind !== 'core' && by !== 'you' && by !== task.assigner) {
      this.refuseCommand(
        command,
        `only the task's assigner (${task.assigner}) or you can move task ${id}`,
      );
    }
    if (task.owner === null || task.goal === null) {
      throw new RefusedError(`task ${id} is a test task; it has no owner to change`);
    }
    if (!isTaskOwner(to.owner)) throw new UsageError(`bad owner ${JSON.stringify(to.owner)}`);
    if (to.effort !== undefined && !isEffort(to.effort)) {
      throw new UsageError(`bad effort ${JSON.stringify(to.effort)}`);
    }
    const moved = this.prepareEvent(
      {
        type: WORK_EVENTS.taskMoved,
        body: {
          task: id,
          owner: to.owner,
          lane: to.lane,
          ...(to.effort === undefined ? {} : { effort: to.effort }),
          by: by ?? actorOf(this.caller),
          ...(to.why === undefined ? {} : { why: to.why }),
          ...(to.lanePicked === undefined ? {} : { lane_picked: to.lanePicked }),
        },
        project: task.project,
      },
      false,
    );
    let refused: string | undefined;
    this.db.write(`move task ${id}`, () => {
      const state = String(this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(id)?.state);
      if (state === 'running' || isFinalTask(state)) {
        refused = `task ${id} is ${state}; only a task that isn't running or final can be moved`;
        return;
      }
      this.checkOwnerInside(to.owner);
      this.replayWork(this.insertRow(moved));
      if (brief !== undefined) {
        this.insertRow({ ...this.briefEvent(id, brief), project: task.project });
      }
      this.dismissStuckReportsInside(id);
    });
    if (refused !== undefined) this.refuseCommand(command, refused);
    return (await this.task(id))!;
  }

  /**
   * Moves a person's tasks to its new lane in a handoff (FR-09.19, P11 point 0.7), as the caller,
   * who `handoff` has already checked: one `task.moved` row each, in one transaction, for each of
   * `tasks` that is still the person's and isn't final. A running task moves too: its run goes on
   * where it is, and its next run starts on the new lane. Returns the ids moved.
   */
  async handOffTasks(person: string, lane: string, tasks: readonly string[]): Promise<string[]> {
    const owner = `person:${person}`;
    const by = this.callerRef() ?? actorOf(this.caller);
    const moved: string[] = [];
    this.db.write(`hand off ${person}`, () => {
      for (const id of tasks) {
        const row = this.db.prepare('SELECT state, owner, project FROM tasks WHERE id = ?').get(id);
        if (!row || row.owner !== owner || isFinalTask(String(row.state))) continue;
        const event = this.prepareEvent(
          {
            type: WORK_EVENTS.taskMoved,
            body: { task: id, owner, lane, by, why: `handoff of ${person} to ${lane}` },
            project: row.project === null ? null : String(row.project),
          },
          false,
        );
        this.replayWork(this.insertRow(event));
        moved.push(id);
      }
    });
    return moved;
  }

  /** A `task.brief` row for `task`, stamped as the caller. */
  private briefEvent(task: string, text: string): PreparedEvent {
    return this.prepareEvent({ type: WORK_EVENTS.taskBrief, body: { task, text } }, false);
  }

  /** A task's `task.created` row: what its assigner gave, its brief's parts among it. */
  async taskCreated(task: string): Promise<HistoryRow | undefined> {
    const raw = this.db
      .prepare(`SELECT * FROM history WHERE type = ? AND json_extract(body, '$.task') = ? LIMIT 1`)
      .get(WORK_EVENTS.taskCreated, task);
    return raw ? toRow(raw) : undefined;
  }

  /**
   * Whether the task's assigner picked its lane (P44 point 4): the latest move that says so, else
   * its creation's record; a task that records nothing counts as picked, so the assigner's own
   * `allowed_lanes` keep holding for it.
   */
  async taskLanePicked(task: string): Promise<boolean> {
    const moved = this.db
      .prepare(
        `SELECT json_extract(body, '$.lane_picked') AS picked FROM history
         WHERE type = ? AND json_extract(body, '$.task') = ?
           AND json_extract(body, '$.lane_picked') IS NOT NULL
         ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(WORK_EVENTS.taskMoved, task);
    if (moved) return Number(moved.picked) === 1;
    const created = (await this.taskCreated(task))?.body as Record<string, unknown> | undefined;
    return created?.lane_picked !== false;
  }

  /** A task's latest brief as stored (redacted, FR-10.06), or undefined when it has none. */
  async brief(task: string): Promise<{ text: string; at: string; row: string } | undefined> {
    const raw = this.db
      .prepare(
        `SELECT * FROM history WHERE type = ? AND json_extract(body, '$.task') = ?
         ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(WORK_EVENTS.taskBrief, task);
    if (!raw) return undefined;
    const row = toRow(raw);
    const text = (row.body as { text?: unknown }).text;
    return { text: typeof text === 'string' ? text : '', at: row.at, row: row.id };
  }

  /**
   * Sends a message (FR-10.15, FR-10.16; ADR-0024): the `message.sent` row with its sender, caller
   * class, front door and priority, and the recipient's inbox item, in one transaction. One naming
   * an open task its recipient owns goes with that task's live or next run; any other waits in the
   * recipient's inbox. A task `blocked` on a message from this sender to its owner is queued.
   */
  async sendMessage(input: {
    to: Recipient;
    text: string;
    goal?: string | undefined;
    task?: string | undefined;
  }): Promise<{ message: string; item: InboxItem }> {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (text === '') throw new UsageError('a message needs its text');
    const from = this.senderRef();
    const task = input.task === undefined ? undefined : await this.task(input.task);
    if (input.task !== undefined && !task) throw new AppError(`there's no task ${input.task}`);
    const goal = input.goal ?? task?.goal ?? undefined;
    if (goal !== undefined && !this.goalInside(goal)) throw new AppError(`there's no goal ${goal}`);
    const route =
      task && task.owner === input.to && !isFinalTask(task.state) ? ('task' as const) : null;
    const message = uuidv7();
    const caller = this.caller;
    let item = '';
    this.db.write('send message', () => {
      this.checkRecipientInside(input.to);
      const sent = this.insertRow(
        this.prepareEvent(
          {
            type: INBOX_EVENTS.message,
            body: {
              message,
              from,
              to: input.to,
              text,
              ...(goal === undefined ? {} : { goal }),
              ...(task ? { task: task.id } : {}),
              door: 'cli',
              caller_class:
                caller.kind === 'run' ? 'run' : caller.kind === 'owner' ? 'owner' : 'local',
              priority: this.priorityInside(goal ?? null),
              ...(caller.kind === 'run' ? { run: caller.run } : {}),
            },
            project: task?.project ?? null,
          },
          false,
        ),
      );
      item = this.itemInside({
        to: input.to,
        kind: 'message',
        about: sent,
        from,
        goal: goal ?? null,
        task: task?.id ?? null,
        ...(route ? { route } : {}),
      });
      this.arrivedInside({ kind: 'message', value: from }, input.to);
    });
    return { message, item: (await this.inboxItem(item))! };
  }

  /**
   * Sends a message to exact runs (FR-10.27, P33 point 2; ADR-0024): `runs` by full or short id, or
   * `all` the live task, wake and process runs, narrowed by goal, person or project. One
   * `message.sent` row and, per run, its own item with its own delivery state, in one transaction:
   * a live run takes it as soon as its turn ends; a `desk` run's goes to you; one for an ended run
   * goes to its task's next run, or to its recipient when it has no open task, and is `passedOn`.
   * An unknown or ambiguous id, or a `check` or `command` run, refuses the whole message and writes
   * nothing. The sending run is skipped; with no run left nothing is written (`message` is null).
   */
  async sendToRuns(input: {
    runs?: readonly string[] | undefined;
    all?: { goal?: string | undefined; person?: string | undefined; project?: string | undefined };
    text: string;
  }): Promise<SentToRuns> {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (text === '') throw new UsageError('a message needs its text');
    const caller = this.caller;
    const own = caller.kind === 'run' ? caller.run : undefined;
    let targets: RunRow[] = [];
    if (input.runs !== undefined) {
      const seen = new Set<string>();
      for (const given of input.runs) {
        const end = given.trim().toLowerCase();
        if (end.length < 6) {
          throw new UsageError(`give at least 6 characters of a run's id, not "${given}"`);
        }
        const ids = await this.idsEndingWith('runs', end);
        if (ids.length === 0) throw new AppError(`there's no run ${given}`);
        if (ids.length > 1) {
          throw new UsageError(`"${given}" ends more than one run: ${ids.join(', ')}`, {
            fix: 'give more of the id',
          });
        }
        const run = (await this.run(ids[0]!))!;
        if (run.kind === 'check' || run.kind === 'command') {
          throw new AppError(`run ${given} is a ${run.kind} run, which takes no messages`);
        }
        if (!seen.has(run.id)) targets.push(run);
        seen.add(run.id);
      }
    } else {
      const filter = input.all ?? {};
      const wakes = new Map((await this.liveWakes()).map((wake) => [wake.run, wake.goal]));
      for (const run of await this.runningRuns()) {
        if (run.kind !== 'task' && run.kind !== 'wake' && run.kind !== 'process') continue;
        const task = run.task === null ? undefined : await this.task(run.task);
        const goalId = run.kind === 'wake' ? (wakes.get(run.id) ?? null) : (task?.goal ?? null);
        if (filter.goal !== undefined && goalId !== filter.goal) continue;
        if (
          filter.person !== undefined &&
          run.agent !== filter.person &&
          (run.agent === null || parseAgentRef(run.agent)?.name !== filter.person)
        ) {
          continue;
        }
        if (filter.project !== undefined) {
          const project =
            run.kind === 'wake'
              ? goalId === null
                ? undefined
                : (await this.goal(goalId))?.project
              : task?.project;
          if (project !== filter.project) continue;
        }
        targets.push(run);
      }
    }
    const skipped = targets.filter((run) => run.id === own).map((run) => run.id);
    targets = targets.filter((run) => run.id !== own);
    if (targets.length === 0) return { message: null, items: [], skipped };
    const message = uuidv7();
    const from = this.senderRef();
    const items: SentToRuns['items'] = [];
    this.db.write('send message to runs', () => {
      const sent = this.insertRow(
        this.prepareEvent(
          {
            type: INBOX_EVENTS.message,
            body: {
              message,
              from,
              to: targets.map((run) => run.id),
              text,
              door: 'cli',
              caller_class:
                caller.kind === 'run' ? 'run' : caller.kind === 'owner' ? 'owner' : 'local',
              priority: 'normal',
              ...(caller.kind === 'run' ? { run: caller.run } : {}),
            },
            project: null,
          },
          false,
        ),
      );
      for (const run of targets) {
        const task = run.task === null ? undefined : this.taskInside(run.task);
        // Read again inside the write: an end that committed first never saw this item.
        const live =
          this.db.prepare('SELECT state FROM runs WHERE id = ?').get(run.id)?.state === 'running';
        const open = task !== undefined && !isFinalTask(task.state);
        // A bare lane has no recipient: its task's assigner stands for it (a flow's is no one).
        const assigner: Recipient =
          (task === undefined ? undefined : this.assignerRecipient(task.assigner)) ?? 'you';
        const person: Recipient =
          run.agent !== null && run.agent !== 'bare' ? (run.agent as Recipient) : assigner;
        let to: Recipient = person;
        let route: 'task' | 'run' | undefined;
        if (run.kind === 'desk') {
          to = 'you';
        } else if (live) {
          route = 'run';
        } else if (open) {
          const owner = task!.owner;
          to = owner !== null && parseAgentRef(owner) ? (owner as Recipient) : assigner;
          route = 'task';
        }
        const item = this.itemInside({
          to,
          kind: 'message',
          about: sent,
          from,
          goal: task?.goal ?? this.wakeGoalInside(run.id),
          task: task?.id ?? null,
          ...(route ? { route } : {}),
          ...(route === 'run' ? { toRun: run.id } : {}),
        });
        this.arrivedInside({ kind: 'message', value: from }, to);
        items.push({
          run: run.id,
          item,
          route: route ?? null,
          passedOn: !live && run.kind !== 'desk',
          to,
          task: task?.id ?? null,
          agent: run.agent,
        });
      }
    });
    return { message, items, skipped };
  }

  /** A task as the cache holds it. Inside a write. */
  private taskInside(id: string): TaskRow | undefined {
    const raw = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return raw ? toTask(raw) : undefined;
  }

  /** The goal a wake run serves, as its latest `run.context` row says; none when it isn't recorded. */
  private wakeGoalInside(run: string): string | null {
    const raw = this.db
      .prepare(
        `SELECT json_extract(h.body, '$.goal') AS goal FROM history h WHERE h.type = ?
         AND json_extract(h.body, '$.run') = ? ORDER BY h.seq DESC LIMIT 1`,
      )
      .get(WORK_EVENTS.runContext, run);
    return typeof raw?.goal === 'string' ? raw.goal : null;
  }

  /**
   * Raises a request (FR-10.18, FR-10.24; ADR-0024): addressed by name to you or a current person,
   * from the caller, with its run and task when it's a run's. The addressee's inbox item goes with
   * it. A run's turn ends on it (the serving process sees to that); a request you raise ends nothing.
   * With no `to` it asks the agent that started the asker, or the main session at the top (P38
   * point 3): it reaches that agent's live run as its next turn, or waits for its next one.
   */
  async raiseRequest(input: {
    to?: string | undefined;
    question: string;
    goal?: string | undefined;
    /** A sync's proposals (FR-14.16, ADR-0034 point 9): to you only, answered all, none or numbers. */
    proposals?: unknown;
  }): Promise<RequestRow> {
    let question = typeof input.question === 'string' ? input.question.trim() : '';
    if (question === '') throw new UsageError('a request needs its question');
    let proposals: Proposal[] | undefined;
    // The proposals code (and its schema library) loads only for a request that has proposals.
    const sync = input.proposals === undefined ? undefined : await import('../sync/proposals.js');
    if (sync !== undefined) {
      if (input.to !== 'you') throw new UsageError('proposals are a request to you');
      const { parseProposals, proposalsQuestion } = sync;
      try {
        proposals = parseProposals(input.proposals);
      } catch (error) {
        throw new UsageError(error instanceof Error ? error.message : String(error));
      }
      question = proposalsQuestion(question, proposals);
    }
    let id = '';
    const caller = this.caller;
    const task = caller.kind === 'run' && caller.task !== null ? caller.task : undefined;
    this.db.write('raise request', () => {
      const up = input.to === undefined ? this.askUpInside() : undefined;
      const to = up ? up.to : this.addresseeInside(input.to!);
      id = this.raiseRequestInside({
        to,
        question,
        ...(up?.toTask === undefined ? {} : { toTask: up.toTask }),
        ...(up?.route === undefined ? {} : { route: up.route }),
        ...(task === undefined ? {} : { task }),
        ...(input.goal === undefined ? {} : { goal: input.goal }),
        via: 'command',
        ...(proposals === undefined ? {} : { purpose: sync!.SYNC_PROPOSALS, proposals }),
      });
    });
    return (await this.request(id))!;
  }

  /**
   * Answers a request (FR-10.19, FR-10.23; FR-03.23): by its addressee only, and one addressed to
   * you only by you; anyone else is refused and recorded. The answer is kept for the task's next
   * run, which is queued once none of its requests is open; a task `blocked` on the request is
   * queued; an asker with no task gets the answer in its inbox.
   */
  async answerRequest(
    id: string,
    answer: string,
    why?: string,
    share?: LessonMove,
    command: 'decide' | 'answer' = 'decide',
    note?: string,
  ): Promise<RequestRow> {
    const text = typeof answer === 'string' ? answer.trim() : '';
    if (text === '') throw new UsageError('an answer needs its text');
    const request = await this.mayAnswer(id, command);
    const by = this.callerRef();
    // A lesson proposal (FR-02.07): `share` moves its file, written by the caller already.
    const purpose = this.requestPurposeInside(id);
    if (purpose.purpose === FLOW_YOU_PURPOSE) await this.flowReady();
    let lessonShared: PreparedEvent | undefined;
    if (purpose.purpose === LESSON_PROPOSAL) {
      if (!(PROPOSAL_ANSWERS as readonly string[]).includes(text)) {
        throw new UsageError(`a lesson proposal is answered share, keep or drop, not "${text}"`);
      }
      if ((text === 'share') !== (share !== undefined)) {
        throw new AppError(`a lesson moves only on a share: answer it with \`${COMMAND} decide\``);
      }
      if (share) {
        lessonShared = this.prepareEvent(
          {
            type: LESSON_EVENTS.shared,
            body: {
              id: purpose.lesson,
              path: share.path,
              moved_from: share.movedFrom,
              shared_by: share.by,
              request: id,
              ...this.runFields(),
            },
            project: this.lessonProjectInside(purpose.lesson ?? ''),
          },
          false,
        );
      }
    } else if (share) {
      throw new AppError(`request ${id} isn't a lesson proposal`);
    }
    const answered = this.prepareEvent(
      {
        type: INBOX_EVENTS.requestAnswered,
        body: {
          request: id,
          answer: text,
          ...(why === undefined ? {} : { why }),
          by: by ?? actorOf(this.caller),
        },
      },
      false,
    );
    this.db.write(`answer request ${id}`, () => {
      const state = this.db.prepare('SELECT state FROM requests WHERE id = ?').get(id)?.state;
      if (state !== 'open') throw new RefusedError(`request ${id} is ${String(state)} already`);
      const row = this.insertRow(answered);
      this.replayWork(row);
      this.settleItemsInside('request = ?', [id]);
      if (lessonShared) this.replayLesson(this.insertRow(lessonShared));
      this.laneAnswerInside(id, text);
      if (request.task !== null && purpose.purpose === FLOW_YOU_PURPOSE) {
        // A flow's `you` step: `decide` answers it as `flow answer` does (P26 point 8).
        this.flowYouAnswerInside(request.task, text, by ?? actorOf(this.caller), note);
      } else if (request.task !== null) {
        const task = this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(request.task);
        if (task?.state === 'waiting-decision' && !this.openRequestInside(request.task)) {
          this.moveInside('task', request.task, 'queued', 'request answered');
        }
      } else if (request.asker === 'you' || parseAgentRef(request.asker)) {
        this.itemInside({
          to: request.asker as Recipient,
          kind: 'answer',
          about: row,
          from: by ?? actorOf(this.caller),
          goal: request.goal,
          task: null,
          request: id,
        });
      }
      this.arrivedInside({ kind: 'request', value: id });
    });
    return (await this.request(id))!;
  }

  /**
   * Checks that the caller may answer request `id` now (FR-10.23, FR-03.23): it's open, and the
   * caller is its addressee (you only for yours); a refusal is recorded. Returns the request.
   */
  async mayAnswer(id: string, command: 'decide' | 'answer' = 'decide'): Promise<RequestRow> {
    const request = await this.request(id);
    if (!request) throw new AppError(`there's no request ${id}`);
    if (request.toTask !== null) {
      // A question to the agent that started the asker (P38 point 3): that agent's run answers it,
      // or you, from the main session.
      const caller = this.caller;
      const mine = caller.kind === 'run' && caller.task === request.toTask;
      if (caller.kind !== 'core' && this.callerRef() !== 'you' && !mine) {
        this.refuseCommand(
          `${command} ${id}`,
          `request ${id} is a question for task ${request.toTask}'s agent; only it, or you, can answer`,
        );
      }
    } else {
      if (request.addressee === 'you') this.onlyYou(`${command} ${id}`);
      const by = this.callerRef();
      if (this.caller.kind !== 'core' && by !== request.addressee) {
        this.refuseCommand(
          `${command} ${id}`,
          `request ${id} is addressed to ${request.addressee}; only it can answer`,
        );
      }
    }
    if (request.state !== 'open') {
      throw new RefusedError(`request ${id} is ${request.state}; only an open one is answered`);
    }
    return request;
  }

  /**
   * Passes a question up (P38 point 3): the answerer re-asks it of its own parent, or of the main
   * session at the top, the question and its asker unchanged, and the answerer's task added to the
   * request's chain. The asker keeps waiting. Returns the request and who has it now.
   */
  async passRequestUp(
    id: string,
  ): Promise<{ request: RequestRow; to: Recipient; toTask?: string }> {
    const request = await this.mayAnswer(id, 'answer');
    if (request.toTask === null) {
      throw new RefusedError(`request ${id} is for you; there is nobody above it to pass it to`, {
        fix: `answer it with \`${COMMAND} answer ${id.slice(-8)} "<answer>"\``,
      });
    }
    const here = request.toTask;
    let target: { to: Recipient; toTask?: string; route?: ItemRoute } = { to: 'you' };
    this.db.write(`pass request ${id} up`, () => {
      const state = this.db.prepare('SELECT state FROM requests WHERE id = ?').get(id)?.state;
      if (state !== 'open') throw new RefusedError(`request ${id} is ${String(state)} already`);
      target = this.upFromInside(here);
      const row = this.insertRow(
        this.prepareEvent(
          {
            type: INBOX_EVENTS.requestUp,
            body: {
              request: id,
              to: target.to,
              ...(target.toTask === undefined ? {} : { to_task: target.toTask }),
              chain: [...request.chain, here],
              by: this.callerRef() ?? actorOf(this.caller),
            },
          },
          false,
          coreCaller(),
        ),
      );
      this.replayWork(row);
      this.settleItemsInside('request = ?', [id]);
      const raised = this.db
        .prepare('SELECT history_id FROM requests WHERE id = ?')
        .get(id)?.history_id;
      const about = this.db.prepare('SELECT * FROM history WHERE id = ?').get(String(raised));
      if (about) {
        this.itemInside({
          to: target.to,
          kind: 'request',
          about: toRow(about),
          from: this.senderRef(),
          goal: request.goal,
          task: target.toTask ?? request.task,
          request: id,
          ...(target.route ? { route: target.route.route } : {}),
          ...(target.route?.toRun ? { toRun: target.route.toRun } : {}),
        });
      }
    });
    return {
      request: (await this.request(id))!,
      to: target.to,
      ...(target.toTask === undefined ? {} : { toTask: target.toTask }),
    };
  }

  /**
   * The open questions for the main session (P38 point 3): addressed to you, to no task, and (P42
   * point 5) those asked of a task that has ended since, which nobody is left to answer.
   */
  async mainQuestions(): Promise<RequestRow[]> {
    const open = await this.requests({ addressee: 'you', state: 'open' });
    const out: RequestRow[] = [];
    for (const request of open) {
      if (request.toTask === null) out.push(request);
      else {
        const above = await this.task(request.toTask);
        if (!above || isFinalTask(above.state)) out.push(request);
      }
    }
    return out;
  }

  /** A sync's proposals request's proposals (ADR-0034 point 10); none for any other request. */
  async requestProposals(id: string): Promise<Proposal[] | undefined> {
    const raw = this.db
      .prepare('SELECT h.body FROM requests r JOIN history h ON h.id = r.history_id WHERE r.id = ?')
      .get(id);
    const body = (raw ? JSON.parse(String(raw.body)) : {}) as Record<string, unknown>;
    const { SYNC_PROPOSALS, parseProposals } = await import('../sync/proposals.js');
    if (body.purpose !== SYNC_PROPOSALS) return undefined;
    return parseProposals(body.proposals);
  }

  /** What the harness raised request `id` for, if anything: e.g. a lesson proposal and its lesson. */
  async requestPurpose(id: string): Promise<{ purpose?: string; lesson?: string }> {
    return this.requestPurposeInside(id);
  }

  private requestPurposeInside(id: string): { purpose?: string; lesson?: string } {
    const raw = this.db
      .prepare('SELECT h.body FROM requests r JOIN history h ON h.id = r.history_id WHERE r.id = ?')
      .get(id);
    const body = (raw ? JSON.parse(String(raw.body)) : {}) as Record<string, unknown>;
    return {
      ...(typeof body.purpose === 'string' ? { purpose: body.purpose } : {}),
      ...(typeof body.lesson === 'string' ? { lesson: body.lesson } : {}),
    };
  }

  /** A run caller's run and task, for a row's body; nothing for anyone else. */
  private runFields(): Record<string, string> {
    const caller = this.caller;
    if (caller.kind !== 'run') return {};
    return { run: caller.run, ...(caller.task === null ? {} : { task: caller.task }) };
  }

  /** A lesson's project tag, as a row's project label. */
  private lessonProjectInside(id: string): string | null {
    const raw = this.db.prepare('SELECT project FROM lessons WHERE id = ?').get(id);
    return typeof raw?.project === 'string' ? raw.project : null;
  }

  /**
   * Acts on your answer to an urgent task's lane question (FR-13.13, P06 point 0.23): `use <lane>`
   * puts the task on that lane (one it listed) and queues it, within every other check at its
   * start; `wait` keeps it waiting for quota. Inside a write.
   */
  private laneAnswerInside(request: string, answer: string): void {
    const raw = this.db
      .prepare('SELECT h.body FROM requests r JOIN history h ON h.id = r.history_id WHERE r.id = ?')
      .get(request);
    const body = (raw ? JSON.parse(String(raw.body)) : {}) as Record<string, unknown>;
    if (body.purpose !== 'quota-lane' || typeof body.task !== 'string') return;
    const use = /^use\s+(\S+)\s*$/i.exec(answer);
    if (!use) {
      if (/^wait\s*$/i.test(answer)) return;
      throw new UsageError(`answer "wait" or "use <lane>", not "${answer}"`);
    }
    const lane = use[1]!;
    const lanes = Array.isArray(body.lanes) ? (body.lanes as unknown[]) : [];
    if (!lanes.includes(lane)) {
      throw new UsageError(
        `lane ${lane} isn't one the request listed (${lanes.join(', ') || 'none'})`,
      );
    }
    const task = body.task;
    const state = this.db.prepare('SELECT state, project FROM tasks WHERE id = ?').get(task);
    if (state?.state !== 'waiting-quota') return;
    this.replayWork(
      this.insertRow(
        this.prepareEvent(
          {
            type: WORK_EVENTS.taskMoved,
            body: { task, lane, by: 'you', why: `your answer to request ${request}` },
            project: typeof state.project === 'string' ? state.project : null,
          },
          false,
        ),
      ),
    );
    this.moveInside('task', task, 'queued', 'lane chosen', { why: `use ${lane}` });
  }

  /**
   * Escalates a problem (FR-09.21): from a run, to its task's assigner, or to you for a run with
   * no task; an `escalation` item. From outside every run it's refused.
   */
  async escalate(text: string): Promise<InboxItem> {
    const caller = this.caller;
    if (caller.kind !== 'run') {
      throw new RefusedError(
        `\`${COMMAND} escalate\` hands an agent's problem to its task's assigner, and this call comes from outside every run`,
      );
    }
    const body = typeof text === 'string' ? text.trim() : '';
    if (body === '') throw new UsageError('say what the problem is');
    const task = caller.task === null ? undefined : await this.task(caller.task);
    const to: Recipient =
      task && (task.assigner === 'you' || parseAgentRef(task.assigner))
        ? (task.assigner as Recipient)
        : 'you';
    const from = this.senderRef();
    const id = uuidv7();
    let item = '';
    this.db.write('escalate', () => {
      const row = this.insertRow(
        this.prepareEvent(
          {
            type: INBOX_EVENTS.escalation,
            body: {
              escalation: id,
              ...(task ? { task: task.id, ...(task.goal ? { goal: task.goal } : {}) } : {}),
              from,
              to,
              text: body,
              run: caller.run,
            },
            project: task?.project ?? null,
          },
          false,
        ),
      );
      item = this.itemInside({
        to,
        kind: 'escalation',
        about: row,
        from,
        goal: task?.goal ?? null,
        task: task?.id ?? null,
      });
    });
    return (await this.inboxItem(item))!;
  }

  /**
   * Records what became of a task's output (P06 point 0.12, FR-09.29), as the harness: `merged`
   * makes an `in-review` task `done`, `closed` makes it `dropped`; any other outcome, or one for a
   * task not in review, wakes its assigner and starts nothing.
   */
  async recordOutcome(
    task: string,
    outcome: string,
    detail: Record<string, unknown> = {},
  ): Promise<TaskRow> {
    if (this.caller.kind !== 'core') {
      throw new RefusedError('only the harness records an outcome, from what a trigger read');
    }
    const current = await this.task(task);
    if (!current) throw new AppError(`there's no task ${task}`);
    if (typeof outcome !== 'string' || outcome.trim() === '') {
      throw new UsageError('an outcome needs its label');
    }
    await this.flowReady();
    const prepared = this.prepareEvent(
      { type: INBOX_EVENTS.outcome, body: { ...detail, task, outcome }, project: current.project },
      false,
    );
    this.db.write(`record outcome of ${task}`, () => {
      const row = this.insertRow(prepared);
      const state = this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(task)?.state;
      const to = outcome === 'merged' ? 'done' : outcome === 'closed' ? 'dropped' : undefined;
      if (state === 'in-review' && to !== undefined) {
        this.moveInside('task', task, to, `outcome ${outcome}`);
      } else if (current.goal !== null) {
        const to = this.assignerRecipient(current.assigner);
        if (to !== undefined) {
          this.itemInside({
            to,
            kind: 'notice',
            about: row,
            from: 'core',
            goal: current.goal,
            task,
          });
        }
      }
    });
    return (await this.task(task))!;
  }

  // ---------------------------------------------------------------------------------------------
  // Sessions (P38 point 1): the agent sessions that call antctl from outside every run. History is
  // the truth (`session.*` rows, written as the harness); `sessions` is their cache.
  // ---------------------------------------------------------------------------------------------

  /** Sessions, newest first; those of `folder` or those not ended when given. */
  async sessions(filter: { folder?: string; live?: boolean } = {}): Promise<SessionRow[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.folder !== undefined) {
      where.push('folder = ?');
      params.push(filter.folder);
    }
    if (filter.live) where.push('ended_at IS NULL');
    return this.db
      .prepare(
        `SELECT * FROM sessions ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, id DESC`,
      )
      .all(...params)
      .map(toSession);
  }

  /** A session by id. */
  async session(id: string): Promise<SessionRow | undefined> {
    const raw = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return raw ? toSession(raw) : undefined;
  }

  /**
   * Records a session first seen in `folder` (`session.started`), as the harness; `main` when no
   * live main session holds the folder (the caller decided).
   */
  async startSession(input: {
    key: string;
    folder: string;
    tool: string;
    pid: number | null;
    /** No longer used: every session is its own (P46 point 1). */
    main?: boolean;
    /** The terminal it runs in, in a terminal manager (P42 point 4). */
    terminal?: string | null | undefined;
  }): Promise<SessionRow> {
    const id = uuidv7();
    const prepared = this.prepareEvent(
      {
        type: SESSION_EVENTS.started,
        body: {
          session: id,
          key: input.key,
          folder: input.folder,
          tool: input.tool,
          ...(input.pid === null ? {} : { pid: input.pid }),
          ...(input.terminal ? { terminal: input.terminal } : {}),
          main: input.main === true,
        },
      },
      false,
      coreCaller(),
    );
    this.db.write('record session', () => {
      const row = this.insertRow(prepared);
      this.replayWork(row);
      // A new main session is the only one of its folder.
      if (input.main) {
        this.db
          .prepare('UPDATE sessions SET main = 0 WHERE folder = ? AND id <> ?')
          .run(input.folder, id);
      }
    });
    return (await this.session(id))!;
  }

  /** Makes a session its folder's main session (`session.main`); the old one stays recorded. */
  async makeMainSession(id: string): Promise<void> {
    const session = await this.session(id);
    if (!session) throw new AppError(`there's no session ${id}`);
    const prepared = this.prepareEvent(
      { type: SESSION_EVENTS.main, body: { session: id, folder: session.folder } },
      false,
      coreCaller(),
    );
    this.db.write('make main session', () => this.replayWork(this.insertRow(prepared)));
  }

  /** Records that a session called antctl now (`session.active`, P46 point 1). */
  async touchSession(id: string): Promise<void> {
    const prepared = this.prepareEvent(
      { type: SESSION_EVENTS.active, body: { session: id } },
      false,
      coreCaller(),
    );
    this.db.write('record session activity', () => this.replayWork(this.insertRow(prepared)));
  }

  /** Records a session's name (`session.name`, P46 point 4); the caller writes it only when it changed. */
  async setSessionName(id: string, name: string): Promise<void> {
    const prepared = this.prepareEvent(
      { type: SESSION_EVENTS.name, body: { session: id, name } },
      false,
      coreCaller(),
    );
    this.db.write('record session name', () => this.replayWork(this.insertRow(prepared)));
  }

  /**
   * Sends questions to a session and keeps them there (`session.routed`, P46 point 2): one row per
   * request, all in one write.
   */
  async routeRequests(session: string, requests: readonly string[]): Promise<void> {
    if (requests.length === 0) return;
    const prepared = requests.map((request) =>
      this.prepareEvent(
        { type: SESSION_EVENTS.routed, body: { session, request } },
        false,
        coreCaller(),
      ),
    );
    this.db.write('route requests', () => {
      for (const one of prepared) this.replayWork(this.insertRow(one));
    });
  }

  /** Records the terminal a session runs in (`session.terminal`), when it wasn't recorded (P42 point 4). */
  async setSessionTerminal(id: string, terminal: string): Promise<void> {
    const prepared = this.prepareEvent(
      { type: SESSION_EVENTS.terminal, body: { session: id, terminal } },
      false,
      coreCaller(),
    );
    this.db.write('record session terminal', () => this.replayWork(this.insertRow(prepared)));
  }

  /**
   * Records that `session` was told `items` (request ids) as `how` (`session.told`, P42 point 4):
   * typed into its terminal (`delivered`) or printed to it as the banner (`seen`). One row for the
   * whole delivery; what the session was told before stays.
   */
  async recordTold(session: string, items: readonly string[], how: ToldHow): Promise<void> {
    if (items.length === 0) return;
    const prepared = this.prepareEvent(
      { type: SESSION_EVENTS.told, body: { session, items: [...items], how } },
      false,
      coreCaller(),
    );
    this.db.write('record told', () => this.replayWork(this.insertRow(prepared)));
  }

  /**
   * When each of `items` (request ids) was typed into a session's terminal (P42 point 4): the
   * session `session`, or the open main session of any folder when none is given (a takeover's new
   * main session is told again, so only its own rows count). An item not told is not in the map.
   */
  async toldAt(items: readonly string[], session?: string): Promise<Map<string, string>> {
    return this.toldRows(items, 'delivered', session);
  }

  /** When each of `items` was told to `session` as `how`, by item. */
  async toldRows(
    items: readonly string[],
    how: ToldHow,
    session?: string,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (items.length === 0) return out;
    const marks = items.map(() => '?').join(', ');
    const sql =
      session === undefined
        ? `SELECT t.item, min(t.at) AS at FROM session_told t JOIN sessions s ON s.id = t.session
            WHERE t.how = ? AND s.ended_at IS NULL AND t.item IN (${marks}) GROUP BY t.item`
        : `SELECT item, min(at) AS at FROM session_told WHERE how = ? AND session = ? AND item IN (${marks}) GROUP BY item`;
    const params = session === undefined ? [how, ...items] : [how, session, ...items];
    for (const raw of this.db.prepare(sql).all(...params)) {
      out.set(String(raw.item), String(raw.at));
    }
    return out;
  }

  /** Records that a session is over (`session.ended`), with why: `closed` or `taken over`. */
  async endSession(id: string, why: 'closed' | 'taken over'): Promise<void> {
    const prepared = this.prepareEvent(
      { type: SESSION_EVENTS.ended, body: { session: id, why } },
      false,
      coreCaller(),
    );
    this.db.write('end session', () => this.replayWork(this.insertRow(prepared)));
  }

  /** Records that a session left antctl (`session.left`, P48 point 6); it stays recorded, and open as a process. */
  async leaveSession(id: string): Promise<void> {
    const prepared = this.prepareEvent(
      { type: SESSION_EVENTS.left, body: { session: id } },
      false,
      coreCaller(),
    );
    this.db.write('session leaves', () => this.replayWork(this.insertRow(prepared)));
  }

  /** Records that a left session is back (`session.joined`, P48 point 6). */
  async joinSession(id: string): Promise<void> {
    const prepared = this.prepareEvent(
      { type: SESSION_EVENTS.joined, body: { session: id } },
      false,
      coreCaller(),
    );
    this.db.write('session joins', () => this.replayWork(this.insertRow(prepared)));
  }

  /** A request by id. */
  async request(id: string): Promise<RequestRow | undefined> {
    const raw = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
    return raw ? this.toRequest(raw) : undefined;
  }

  /** Requests, newest first: a task's, an addressee's, or those in a state. */
  async requests(
    filter: { task?: string; addressee?: string; state?: RequestState } = {},
  ): Promise<RequestRow[]> {
    const where: string[] = [];
    const params: string[] = [];
    for (const [column, value] of [
      ['task', filter.task],
      ['addressee', filter.addressee],
      ['state', filter.state],
    ] as const) {
      if (value === undefined) continue;
      where.push(`${column} = ?`);
      params.push(value);
    }
    return this.db
      .prepare(
        `SELECT * FROM requests ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`,
      )
      .all(...params)
      .map((raw) => this.toRequest(raw));
  }

  /**
   * The answers a task's next run is given (FR-10.19): its requests answered since its last run
   * started, oldest first.
   */
  async answersFor(task: string): Promise<RequestRow[]> {
    const last = this.db
      .prepare('SELECT max(started_at) AS at FROM runs WHERE task = ?')
      .get(task)?.at;
    return (await this.requests({ task, state: 'answered' }))
      .filter((request) => typeof last !== 'string' || request.updatedAt >= last)
      .reverse();
  }

  /** An inbox item by id. */
  async inboxItem(id: string): Promise<InboxItem | undefined> {
    const raw = this.db
      .prepare(
        'SELECT i.*, s.state, s.attempts, s.run, s.dismissed_at FROM inbox i LEFT JOIN inbox_state s ON s.item = i.id WHERE i.id = ?',
      )
      .get(id);
    return raw ? toItem(raw) : undefined;
  }

  /**
   * An inbox (FR-12.20, FR-10.21): `recipient`'s items not dismissed, urgent first, then by time.
   * Yours stay until answered or dismissed: a request only while it's open. An agent's are those
   * not yet consumed or failed. Yours leave out what is still going to a live run or an open task
   * and what a run consumed (P33 point 1): such an item shows only once it's passed on to you.
   */
  async inbox(recipient: Recipient): Promise<InboxItem[]> {
    const agent = recipient !== 'you';
    return this.db
      .prepare(
        `SELECT i.*, s.state, s.attempts, s.run, s.dismissed_at FROM inbox i
         LEFT JOIN inbox_state s ON s.item = i.id
         LEFT JOIN requests r ON r.id = i.request AND i.kind = 'request'
         WHERE i.recipient = ? AND s.dismissed_at IS NULL
           AND (i.kind <> 'request' OR r.state IS NULL OR r.state = 'open')
           ${
             agent
               ? "AND coalesce(s.state, 'pending') IN ('pending', 'delivered')"
               : `AND NOT (i.route IS NOT NULL AND (coalesce(s.state, 'pending') = 'consumed'
                    OR ${withRunSql('i')}))`
           }
         ORDER BY ${PRIORITY_RANK.replace('priority', 'i.priority')}, i.created_at, i.id`,
      )
      .all(recipient)
      .map(toItem);
  }

  /**
   * The items waiting for a task's run (FR-10.15): routed `task`, for the task's owner, and those
   * routed to one of its runs that has ended while the task is open (P33 point 1), not yet handed
   * to a run or put back after one, oldest first.
   */
  async itemsForTask(task: string): Promise<InboxItem[]> {
    return this.db
      .prepare(
        `SELECT i.*, s.state, s.attempts, s.run, s.dismissed_at FROM inbox i
         LEFT JOIN inbox_state s ON s.item = i.id
         WHERE i.task = ? AND s.dismissed_at IS NULL
           AND coalesce(s.state, 'pending') = 'pending'
           AND (i.route = 'task' OR (i.route = 'run' AND EXISTS (
             SELECT 1 FROM runs r JOIN tasks t ON t.id = r.task
             WHERE r.id = i.to_run AND r.state = 'ended' AND t.state NOT IN (${FINAL_TASKS_SQL}))))
         ORDER BY i.created_at, i.id`,
      )
      .all(task)
      .map(toItem);
  }

  /**
   * The items waiting for a run (FR-10.27, P33): routed `run` to it, not yet handed to a run or
   * put back after one, oldest first. Read while the run is live; once it ends, its task's next
   * run (`itemsForTask`) or its recipient's wake takes them.
   */
  async itemsForRun(run: string): Promise<InboxItem[]> {
    return this.db
      .prepare(
        `SELECT i.*, s.state, s.attempts, s.run, s.dismissed_at FROM inbox i
         LEFT JOIN inbox_state s ON s.item = i.id
         WHERE i.route = 'run' AND i.to_run = ? AND s.dismissed_at IS NULL
           AND coalesce(s.state, 'pending') = 'pending'
         ORDER BY i.created_at, i.id`,
      )
      .all(run)
      .map(toItem);
  }

  /**
   * True while a pending item still goes with a run or a task (P33 point 1): its run is live, or
   * ended with its task open. The daemon's readers skip such items; once it's false, the item is
   * read like an unrouted one and wakes its recipient.
   */
  async itemGoesWithRun(item: string): Promise<boolean> {
    return (
      this.db
        .prepare(`SELECT 1 AS found FROM inbox i WHERE i.id = ? AND ${withRunSql('i')}`)
        .get(item) !== undefined
    );
  }

  /**
   * True while a helper's report or end waits for the run that started the helper (`startedBy`,
   * else `parent`): a run of the recipient on that task is live, or ended short of a report and
   * the task is queued to go on. That run gets it from `antctl wait`, so it wakes nobody.
   */
  async itemWaitsForStarter(item: string): Promise<boolean> {
    return (
      this.db
        .prepare(
          `SELECT 1 AS found FROM inbox i
           JOIN tasks t ON t.id = i.task
           JOIN tasks p ON p.id = coalesce(t.started_by, t.parent)
           JOIN runs r ON r.task = p.id AND r.agent = i.recipient
           WHERE i.id = ? AND ${helperEndSql('i')} AND (r.state = 'running'
             OR (p.state = 'blocked' AND p.owner = i.recipient
               AND json_extract(p.blocked_on, '$.kind') = 'helpers')
             OR (p.state = 'queued' AND p.owner = i.recipient AND r.end_reason <> 'report'
               AND r.id = (SELECT id FROM runs WHERE task = p.id
                 ORDER BY started_at DESC, id DESC LIMIT 1)))
           LIMIT 1`,
        )
        .get(item) !== undefined
    );
  }

  /**
   * Persons' and processes' items not yet handed to a run, or put back after one (ADR-0024, P06
   * point 0.9), not dismissed, oldest first: what the daemon wakes its recipients for.
   */
  async pendingItems(): Promise<InboxItem[]> {
    return this.db
      .prepare(
        `SELECT i.*, s.state, s.attempts, s.run, s.dismissed_at FROM inbox i
         LEFT JOIN inbox_state s ON s.item = i.id
         WHERE i.recipient <> 'you' AND s.dismissed_at IS NULL
           AND coalesce(s.state, 'pending') = 'pending'
         ORDER BY i.created_at, i.id`,
      )
      .all()
      .map(toItem);
  }

  /**
   * Marks items handled with no run (P06 point 0.9), as the harness: an item its recipient's own
   * run wrote, which never wakes that recipient.
   */
  async consumeItems(items: readonly string[]): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness settles items');
    if (items.length === 0) return;
    this.db.write(`consume ${items.length} item(s)`, () => {
      const placeholders = items.map(() => '?').join(', ');
      this.settleItemsInside(`id IN (${placeholders})`, [...items]);
    });
  }

  /**
   * An item handed out `[messages] delivery_attempts` times without being consumed is `failed`
   * (FR-10.15, P06 point 0.9), as the harness: an `inbox.failed` row, and a `notice` for its sender
   * (you, for one the harness sent).
   */
  async failItem(item: InboxItem, why: string): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness fails a delivery');
    this.db.write(`fail item ${item.id}`, () => {
      this.db
        .prepare(
          `INSERT INTO inbox_state (item, state, attempts, updated_at) VALUES (?, 'failed', ?, ?)
           ON CONFLICT (item) DO UPDATE SET state = 'failed', updated_at = excluded.updated_at`,
        )
        .run(item.id, item.attempts, new Date().toISOString());
      const row = this.insertRow(
        this.prepareEvent(
          {
            type: INBOX_EVENTS.failed,
            body: { item: item.id, to: item.recipient, attempts: item.attempts, why },
          },
          false,
        ),
      );
      const sender = item.sender === 'you' || parseAgentRef(item.sender) ? item.sender : 'you';
      this.itemInside({
        to: sender as Recipient,
        kind: 'notice',
        about: row,
        from: 'core',
        goal: item.goal,
        task: item.task,
      });
    });
  }

  /**
   * The live wake runs (P06 point 0.17): each run's person and the goal it serves, as its
   * `run.context` row says (none for events outside any goal); `known` is false until that row is
   * written.
   */
  async liveWakes(): Promise<
    { run: string; agent: string | null; goal: string | null; known: boolean }[]
  > {
    return this.db
      .prepare(
        `SELECT r.id, r.agent, (SELECT h.body FROM history h WHERE h.type = ?
           AND json_extract(h.body, '$.run') = r.id ORDER BY h.seq DESC LIMIT 1) AS context
         FROM runs r WHERE r.state = 'running' AND r.kind = 'wake' ORDER BY r.started_at`,
      )
      .all(WORK_EVENTS.runContext)
      .map((raw) => {
        const context =
          typeof raw.context === 'string'
            ? (JSON.parse(raw.context) as { goal?: unknown })
            : undefined;
        return {
          run: String(raw.id),
          agent: typeof raw.agent === 'string' ? raw.agent : null,
          goal: typeof context?.goal === 'string' ? context.goal : null,
          known: context !== undefined,
        };
      });
  }

  /**
   * Hands items to a run (ADR-0024, P06 point 0.9), as the harness: each `delivered` to it, its
   * attempts counted. The run's end settles them (`endRun`).
   */
  async deliverItems(run: string, items: readonly string[]): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness delivers items');
    if (items.length === 0) return;
    const now = new Date().toISOString();
    this.db.write(`deliver ${items.length} item(s)`, () => {
      for (const item of items) {
        this.db
          .prepare(
            `INSERT INTO inbox_state (item, state, attempts, run, updated_at) VALUES (?, 'delivered', 1, ?, ?)
             ON CONFLICT (item) DO UPDATE SET state = 'delivered', attempts = attempts + 1,
               run = excluded.run, updated_at = excluded.updated_at`,
          )
          .run(item, run, now);
      }
    });
  }

  /**
   * The items a run took settle with its end (P06 point 0.9): `consumed` when it ended `report`,
   * `finished` or `waiting`, else back to `pending` for the next run. Inside a write.
   */
  private settleDeliveredInside(run: string, reason: EndReason): void {
    const state = reason === 'report' || reason === 'finished' || reason === 'waiting';
    this.db
      .prepare(
        `UPDATE inbox_state SET state = ?, updated_at = ? WHERE run = ? AND state = 'delivered'`,
      )
      .run(state ? 'consumed' : 'pending', new Date().toISOString(), run);
  }

  /** Tasks in `states`, the longest unchanged first. */
  async tasksIn(states: readonly TaskState[]): Promise<TaskRow[]> {
    if (states.length === 0) return [];
    return this.db
      .prepare(
        `SELECT * FROM tasks WHERE state IN (${states.map(() => '?').join(', ')}) ORDER BY updated_at, id`,
      )
      .all(...states)
      .map(toTask);
  }

  /**
   * The runs started at or after `since` (ISO-8601) from any process, oldest first, that count
   * toward their agent tool's start rate (FR-11.05): not a flow's `cmd` step, a limit check or a
   * run refused at its start.
   */
  async runStartsSince(since: string): Promise<{ lane: string; at: string }[]> {
    return this.db
      .prepare(
        `SELECT r.lane, r.started_at AS at FROM runs r LEFT JOIN history h ON h.id = r.history_id
         WHERE r.started_at >= ? AND r.kind <> 'command' AND coalesce(r.end_reason, '') <> 'refused'
           AND coalesce(json_extract(h.body, '$.why'), '') <> ?
         ORDER BY r.started_at`,
      )
      .all(since, LIMIT_CHECK_WHY)
      .map((raw) => ({ lane: String(raw.lane), at: String(raw.at) }));
  }

  /** Why each run that ended at or after `since` without finishing its work ended, with its lane. */
  async runFailuresSince(since: string): Promise<{ lane: string; why: string }[]> {
    return this.db
      .prepare(
        `SELECT r.lane, json_extract(h.body, '$.why') AS why
         FROM history h JOIN runs r ON r.id = json_extract(h.body, '$.run')
         WHERE h.type = ? AND h.at >= ? AND r.end_reason NOT IN ('report', 'finished')
           AND json_extract(h.body, '$.why') IS NOT NULL`,
      )
      .all(WORK_EVENTS.runEnded, since)
      .map((raw) => ({ lane: String(raw.lane), why: String(raw.why) }));
  }

  /** Each goal's last run start (ADR-0027's queue order: goals take turns). */
  async goalLastStarts(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const raw of this.db
      .prepare(
        `SELECT t.goal AS goal, max(r.started_at) AS at FROM runs r JOIN tasks t ON t.id = r.task
         WHERE t.goal IS NOT NULL GROUP BY t.goal`,
      )
      .all()) {
      out.set(String(raw.goal), String(raw.at));
    }
    return out;
  }

  /** The `stop --all` hold in force, as who set it, if any (FR-11.27). */
  async holdActive(): Promise<string | undefined> {
    const raw = this.db
      .prepare(
        `SELECT type, body FROM history WHERE type IN (?, ?) ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(WORK_EVENTS.holdSet, WORK_EVENTS.holdLifted);
    if (raw?.type !== WORK_EVENTS.holdSet) return undefined;
    const by = (JSON.parse(String(raw.body)) as { by?: unknown }).by;
    return `${COMMAND} stop --all by ${typeof by === 'string' ? by : 'someone'}`;
  }

  /** The `stop --all` hold in force, if any (FR-11.27): who set it and when. */
  async hold(): Promise<Hold | undefined> {
    const raw = this.db
      .prepare(
        `SELECT type, body, at FROM history WHERE type IN (?, ?) ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(WORK_EVENTS.holdSet, WORK_EVENTS.holdLifted);
    if (raw?.type !== WORK_EVENTS.holdSet) return undefined;
    const by = (JSON.parse(String(raw.body)) as { by?: unknown }).by;
    return { by: typeof by === 'string' ? by : 'someone', at: String(raw.at) };
  }

  /**
   * `antctl stop --all` (FR-11.27, P06 point 0.21): a `hold.set` row, by anyone; the daemon
   * stops every live run of a person or process and starts none until the hold is lifted. A hold
   * already in force is left as it is.
   */
  async setHold(why?: string): Promise<{ hold: Hold; already: boolean }> {
    const current = await this.hold();
    if (current) return { hold: current, already: true };
    const by = this.callerRef() ?? actorOf(this.caller);
    const prepared = this.prepareEvent(
      { type: WORK_EVENTS.holdSet, body: { by, ...(why ? { why } : {}) } },
      false,
    );
    const row = this.db.write('set the stop --all hold', () => this.insertRow(prepared));
    return { hold: { by, at: row.at }, already: false };
  }

  /**
   * `antctl resume` (FR-11.27, FR-03.23): lifts the hold; one you set is lifted only by you,
   * an agent's by anyone. Undefined when no hold is in force.
   */
  async liftHold(why?: string): Promise<Hold | undefined> {
    const current = await this.hold();
    if (!current) return undefined;
    if (current.by === 'you') this.onlyYou('resume');
    const by = this.callerRef() ?? actorOf(this.caller);
    const prepared = this.prepareEvent(
      {
        type: WORK_EVENTS.holdLifted,
        body: { by, set_by: current.by, ...(why ? { why } : {}) },
      },
      false,
    );
    this.db.write('lift the stop --all hold', () => this.insertRow(prepared));
    return current;
  }

  /** The paused persons and processes by ref (FR-11.32): who paused each, when and why. */
  async pauses(): Promise<Map<string, AgentPause>> {
    const out = new Map<string, AgentPause>();
    for (const raw of this.db
      .prepare('SELECT type, body, at FROM history WHERE type IN (?, ?) ORDER BY rowid')
      .all(PAUSE_EVENTS.paused, PAUSE_EVENTS.resumed)) {
      const body = JSON.parse(String(raw.body)) as { agent?: unknown; by?: unknown; why?: unknown };
      if (typeof body.agent !== 'string') continue;
      if (raw.type === PAUSE_EVENTS.resumed) {
        out.delete(body.agent);
        continue;
      }
      out.set(body.agent, {
        by: typeof body.by === 'string' ? body.by : 'someone',
        at: String(raw.at),
        ...(typeof body.why === 'string' ? { why: body.why } : {}),
      });
    }
    return out;
  }

  /** The backlog's jobs (P55), and those put first: the higher, the later it was put there. */
  async backlog(): Promise<{ tasks: TaskRow[]; first: Map<string, number> }> {
    const tasks: TaskRow[] = [];
    for (const raw of this.db
      .prepare(
        `SELECT json_extract(body, '$.task') AS id FROM history
         WHERE type = ? AND json_extract(body, '$.backlog') IS NOT NULL ORDER BY rowid`,
      )
      .all(WORK_EVENTS.taskCreated)) {
      const task = await this.task(String(raw.id));
      if (task) tasks.push(task);
    }
    const first = new Map(
      this.db
        .prepare(
          `SELECT json_extract(body, '$.task') AS id, max(rowid) AS at FROM history
           WHERE type = ? GROUP BY id`,
        )
        .all(BACKLOG_FIRST)
        .map((raw) => [String(raw.id), Number(raw.at)] as const),
    );
    return { tasks, first };
  }

  /** Puts a job of the backlog first. */
  async backlogFirst(task: string): Promise<void> {
    await this.append({
      type: BACKLOG_FIRST,
      body: { task, by: this.callerRef() ?? actorOf(this.caller) },
    });
  }

  /** What a run said it waits for with its turn's end (P57); empty when it didn't. */
  async restsOf(run: string): Promise<string[]> {
    const raw = this.db
      .prepare(
        `SELECT json_extract(body, '$.on') AS waits FROM history
         WHERE type = ? AND json_extract(body, '$.run') = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(RUN_RESTS, run);
    return raw ? (JSON.parse(String(raw.waits)) as string[]) : [];
  }

  /** Records that the calling run ends its turn and waits for `on`. */
  async rest(on: readonly string[]): Promise<void> {
    const caller = this.caller;
    if (caller.kind !== 'run' || caller.task === null) {
      throw new UsageError('only an agent with a task ends its turn to wait');
    }
    await this.append({
      type: RUN_RESTS,
      body: { run: caller.run, task: caller.task, on: [...on] },
    });
  }

  /** The kept conversations that are on or sleep, the longest on first (P57). */
  async kept(): Promise<KeptRow[]> {
    const out = new Map<string, KeptRow>();
    for (const raw of this.db
      .prepare(
        `SELECT type, body, at FROM history WHERE type >= 'kept.' AND type < 'kept/' ORDER BY rowid`,
      )
      .all()) {
      const body = JSON.parse(String(raw.body)) as Record<string, unknown>;
      const id = String(body.kept);
      const row = out.get(id);
      if (raw.type === KEPT_EVENTS.on) {
        const until = body.until === 'goal' ? 'goal' : 'off';
        const check = body.check as KeptCheck | undefined;
        if (row) Object.assign(row, { state: 'on', until, check });
        else {
          out.set(id, {
            id,
            agent: String(body.agent) as AgentRef,
            goal: typeof body.goal === 'string' ? body.goal : null,
            project: typeof body.project === 'string' ? body.project : null,
            state: 'on',
            until,
            by: String(body.by),
            since: String(raw.at),
            runs: [],
            ...(check ? { check } : {}),
          });
        }
      } else if (raw.type === KEPT_EVENTS.off) out.delete(id);
      else if (row && raw.type === KEPT_EVENTS.slept) row.state = 'sleeping';
      else if (row && raw.type === KEPT_EVENTS.run) row.runs.push(String(body.run));
      else if (row && raw.type === KEPT_EVENTS.checked) {
        const kind = body.kind === 'work' ? 'work' : 'check';
        row.checked = { at: String(raw.at), kind, found: body.found === true };
      } else if (row && raw.type === KEPT_EVENTS.renewed) {
        const text = (key: string): string => (typeof body[key] === 'string' ? body[key] : '');
        const at = String(raw.at);
        row.renewed = { run: text('run'), why: text('why'), note: text('note'), at };
      }
    }
    return [...out.values()];
  }

  /**
   * The kept conversation that what comes for `agent` about `goal` goes to: the one of that goal;
   * for something about no goal the one outside goals, else the only one there is.
   */
  async keptFor(agent: string, goal: string | null): Promise<KeptRow | undefined> {
    const mine = (await this.kept()).filter((one) => one.agent === agent);
    const exact = mine.find((one) => one.goal === goal);
    if (exact || goal !== null) return exact;
    return mine.length === 1 ? mine[0] : undefined;
  }

  /** The kept conversations that were turned off, with their runs, for their cleanup. */
  async keptOff(): Promise<{ id: string; runs: string[] }[]> {
    return this.db
      .prepare(
        `SELECT json_extract(body, '$.kept') AS id, (SELECT json_group_array(json_extract(r.body, '$.run'))
           FROM history r WHERE r.type = ? AND json_extract(r.body, '$.kept') = json_extract(h.body, '$.kept')) AS runs
         FROM history h WHERE h.type = ?`,
      )
      .all(KEPT_EVENTS.run, KEPT_EVENTS.off)
      .map((raw) => ({ id: String(raw.id), runs: JSON.parse(String(raw.runs)) as string[] }));
  }

  /** True when `goal` was made for one task given without a goal (FR-09.30). */
  async oneOffGoal(goal: string): Promise<boolean> {
    return this.oneOffGoalInside(goal);
  }

  /** Turns a person on in `goal`, or outside goals: a new kept conversation, or the sleeping one. */
  async turnOn(input: {
    agent: AgentRef;
    goal: string | null;
    project: string | null;
    until: KeptRow['until'];
    /** What it does by itself; as it was when absent, nothing for null. */
    check?: KeptCheck | null;
  }): Promise<{ kept: KeptRow; was: 'new' | 'sleeping' | 'on' }> {
    const found = (await this.kept()).find(
      (one) => one.agent === input.agent && one.goal === input.goal,
    );
    // One that stays until it's turned off isn't ended by a goal later.
    const until = found?.until === 'off' ? 'off' : input.until;
    const { check: asked, ...place } = input;
    const check = asked === undefined ? found?.check : (asked ?? undefined);
    const same = JSON.stringify(check) === JSON.stringify(found?.check);
    if (found?.state === 'on' && found.until === until && same) return { kept: found, was: 'on' };
    const id = found?.id ?? uuidv7();
    const body = { kept: id, ...place, until, ...(check ? { check } : {}) };
    await this.keptRow(KEPT_EVENTS.on, body, `turn on ${input.agent}`);
    const kept = (await this.kept()).find((one) => one.id === id)!;
    return { kept, was: found?.state ?? 'new' };
  }

  /** A run's fullest reply, for a run whose reply is its result (P55, `antctl ask`). */
  async replyOf(run: string): Promise<string | undefined> {
    const raw = this.db
      .prepare(
        `SELECT json_extract(body, '$.reply') AS reply FROM history
         WHERE type = ? AND json_extract(body, '$.run') = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(WORK_EVENTS.runEnded, run);
    return typeof raw?.reply === 'string' ? raw.reply : undefined;
  }

  /** How big a run's conversation was at its end, in tokens, when its tool tells (P57). */
  async contextOf(run: string): Promise<number | undefined> {
    const raw = this.db
      .prepare(
        `SELECT json_extract(h.body, '$.context') AS context FROM usage u
         JOIN history h ON h.id = u.history_id WHERE u.run = ?`,
      )
      .get(run);
    return typeof raw?.context === 'number' ? raw.context : undefined;
  }

  /** The last messages to and from `agent` about `goal` (none: outside goals) after `since`. */
  async messagesOf(
    agent: string,
    goal: string | null,
    since: string,
    most: number,
  ): Promise<{ at: string; from: string; to: string; text: string }[]> {
    return this.db
      .prepare(
        `SELECT at, json_extract(body, '$.from') AS sender, json_extract(body, '$.to') AS recipient,
           json_extract(body, '$.text') AS text FROM history
         WHERE type = ? AND at >= ? AND ? IN (json_extract(body, '$.from'), json_extract(body, '$.to'))
           AND json_extract(body, '$.goal') IS ? ORDER BY rowid DESC LIMIT ?`,
      )
      .all(INBOX_EVENTS.message, since, agent, goal, most)
      .map((raw) => ({
        at: String(raw.at),
        from: String(raw.sender),
        to: String(raw.recipient),
        text: String(raw.text),
      }))
      .reverse();
  }

  /** True when `agent` did something after `since`: wrote a file, gave work, reported or wrote to someone. */
  async didSince(agent: string, since: string): Promise<boolean> {
    return (
      this.db
        .prepare(
          `SELECT 1 AS found FROM history h WHERE h.at > ? AND (
             (h.type = '${WORK_EVENTS.taskCreated}' AND json_extract(h.body, '$.assigner') = ?)
             OR (h.type = '${INBOX_EVENTS.message}' AND json_extract(h.body, '$.from') = ?)
             OR (h.type IN ('${WORK_EVENTS.report}', 'run.turn')
               AND (h.type <> 'run.turn' OR json_array_length(h.body, '$.writes') > 0)
               AND (SELECT agent FROM runs WHERE id = json_extract(h.body, '$.run')) = ?)) LIMIT 1`,
        )
        .get(since, agent, agent, agent) !== undefined
    );
  }

  /**
   * How many messages two agents sent each other since either last did something else (P57): was
   * turned on, handed in a report, gave out a task, or changed a file.
   */
  async talkOf(a: string, b: string): Promise<number> {
    const did = this.db
      .prepare(
        `SELECT max(h.rowid) AS at FROM history h WHERE
           (h.type = '${KEPT_EVENTS.on}' AND json_extract(h.body, '$.agent') IN (?, ?))
           OR (h.type = '${WORK_EVENTS.taskCreated}' AND json_extract(h.body, '$.assigner') IN (?, ?))
           OR (h.type IN ('${WORK_EVENTS.report}', 'run.turn')
             AND (h.type <> 'run.turn' OR json_array_length(h.body, '$.writes') > 0)
             AND (SELECT agent FROM runs WHERE id = json_extract(h.body, '$.run')) IN (?, ?))`,
      )
      .get(a, b, a, b, a, b);
    const raw = this.db
      .prepare(
        `SELECT count(*) AS n FROM history WHERE type = ? AND rowid > ?
         AND ((json_extract(body, '$.from') = ? AND json_extract(body, '$.to') = ?)
           OR (json_extract(body, '$.from') = ? AND json_extract(body, '$.to') = ?))`,
      )
      .get(INBOX_EVENTS.message, Number(did?.at ?? 0), a, b, b, a);
    return Number(raw?.n ?? 0);
  }

  /** Lets a kept conversation sleep: it stays, and takes nothing until it's on again. */
  async sleepKept(kept: KeptRow): Promise<void> {
    await this.keptRow(KEPT_EVENTS.slept, { kept: kept.id, agent: kept.agent }, 'sleep');
  }

  /** Ends a kept conversation; the person, its memory and its rules stay. */
  async turnOff(kept: KeptRow, why: string): Promise<void> {
    await this.keptRow(KEPT_EVENTS.off, { kept: kept.id, agent: kept.agent, why }, 'turn off');
  }

  /** Records that `run` goes on in a kept conversation. */
  async keptRun(kept: KeptRow, run: string): Promise<void> {
    await this.keptRow(KEPT_EVENTS.run, { kept: kept.id, run }, 'kept run');
  }

  private async keptRow(type: string, body: Record<string, unknown>, what: string): Promise<void> {
    const by = this.callerRef() ?? actorOf(this.caller);
    const prepared = this.prepareEvent({ type, body: { ...body, by } }, false);
    this.db.write(what, () => this.insertRow(prepared));
  }

  /**
   * `antctl pause <agent>` (FR-11.32), by anyone: an `agent.paused` row; the daemon starts no
   * new run of it until it's resumed. A pause already in force is left as it is.
   */
  async pauseAgent(
    ref: AgentRef,
    why?: string,
  ): Promise<{ pause: AgentPause; already: boolean; row?: HistoryRow }> {
    const current = (await this.pauses()).get(ref);
    if (current) return { pause: current, already: true };
    const by = this.callerRef() ?? actorOf(this.caller);
    const prepared = this.prepareEvent(
      { type: PAUSE_EVENTS.paused, body: { agent: ref, by, ...(why ? { why } : {}) } },
      false,
    );
    const row = this.db.write(`pause ${ref}`, () => this.insertRow(prepared));
    return { pause: { by, at: row.at, ...(why ? { why } : {}) }, already: false, row };
  }

  /**
   * `antctl resume <agent>` (FR-11.32, FR-03.23): an `agent.resumed` row; a pause you set is
   * lifted only by you, an agent's by anyone. Undefined when it isn't paused.
   */
  async resumeAgent(
    ref: AgentRef,
    why?: string,
  ): Promise<{ pause: AgentPause; row: HistoryRow } | undefined> {
    const current = (await this.pauses()).get(ref);
    if (!current) return undefined;
    if (current.by === 'you') this.onlyYou(`resume ${ref.slice(ref.indexOf(':') + 1)}`);
    const by = this.callerRef() ?? actorOf(this.caller);
    const prepared = this.prepareEvent(
      {
        type: PAUSE_EVENTS.resumed,
        body: { agent: ref, by, paused_by: current.by, ...(why ? { why } : {}) },
      },
      false,
    );
    const row = this.db.write(`resume ${ref}`, () => this.insertRow(prepared));
    return { pause: current, row };
  }

  /**
   * A firing of process `name` that's running or waiting to start (FR-11.33): its task `queued`,
   * `waiting-quota` or `running`, the latest one; undefined when there's none.
   */
  async processFiringLive(name: string): Promise<{ task: string; state: TaskState } | undefined> {
    const raw = this.db
      .prepare(
        `SELECT id, state FROM tasks WHERE owner = ? AND state IN ('queued', 'waiting-quota', 'running')
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(`process:${name}`);
    return raw ? { task: String(raw.id), state: raw.state as TaskState } : undefined;
  }

  /**
   * `antctl daemon stop` (FR-11.31), by anyone: a `daemon.stop-asked` row naming the daemon's pid,
   * written before the daemon is told, so its stop says who asked.
   */
  async askDaemonStop(pid: number, why?: string): Promise<HistoryRow> {
    const by = this.callerRef() ?? actorOf(this.caller);
    const prepared = this.prepareEvent(
      { type: DAEMON_EVENTS.stopAsked, body: { pid, by, ...(why ? { why } : {}) } },
      false,
    );
    return this.db.write('ask the daemon to stop', () => this.insertRow(prepared));
  }

  /** The latest stop asked of the daemon with `pid` at or after `since` (ISO-8601), if any. */
  async stopAsked(
    pid: number,
    since: string,
  ): Promise<{ by: string; why?: string; at: string } | undefined> {
    const raw = this.db
      .prepare(
        `SELECT body, at FROM history WHERE type = ? AND json_extract(body, '$.pid') = ? AND at >= ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(DAEMON_EVENTS.stopAsked, pid, since);
    if (!raw) return undefined;
    const body = JSON.parse(String(raw.body)) as { by?: unknown; why?: unknown };
    return {
      by: typeof body.by === 'string' ? body.by : 'someone',
      at: String(raw.at),
      ...(typeof body.why === 'string' ? { why: body.why } : {}),
    };
  }

  /**
   * `antctl stop <task>` (FR-11.26, P06 point 0.21), by anyone: a `run.stop` row for its live
   * run, which the daemon ends `stopped`; a task with no live run that's waiting to start goes to
   * its assigner at once. A flow's step goes to no one: its flow run holds (`flowStoppedInside`).
   * Returns the runs to stop, or the task's new state.
   */
  async stopTask(id: string, why?: string): Promise<{ runs: string[]; state?: TaskState }> {
    const task = await this.task(id);
    if (!task) throw new UsageError(`there's no task ${id}`);
    const by = this.callerRef() ?? actorOf(this.caller);
    const because = why ?? `stopped by ${by}`;
    await this.flowReady();
    const runs: string[] = [];
    let state: TaskState | undefined;
    await this.writeOrRefuse(`stop task ${id}`, () => {
      const live = this.db
        .prepare("SELECT id FROM runs WHERE task = ? AND state = 'running' ORDER BY started_at")
        .all(id)
        .map((raw) => String(raw.id));
      if (live.length === 0) {
        const current = this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(id)?.state;
        // A job blocked on its parts (stopped first by `stop`) goes to its assigner too.
        const job =
          current === 'blocked' &&
          this.db
            .prepare('SELECT 1 FROM tasks WHERE parent = ? OR started_by = ? LIMIT 1')
            .get(id, id) !== undefined;
        // A task whose run ended on a question it asked is stopped too, its question withdrawn
        // (P38 point 8: a stopped branch leaves no question open).
        const asking = current === 'waiting-decision';
        if (current !== 'queued' && current !== 'waiting-quota' && !job && !asking) {
          return new Refusal(
            { entity: 'task', id, from: String(current), to: 'awaiting-assigner', cause: 'stop' },
            `task ${id} has no live run to stop, and isn't waiting to start (it's ${String(current)}): nothing runs; \`${COMMAND} task ${id.slice(-8)} accept|retry|drop\` decides on it`,
          );
        }
        state = 'awaiting-assigner';
        if (asking) this.withdrawInside('task', id, because);
        return this.moveInside('task', id, 'awaiting-assigner', 'stop', { why: because });
      }
      let row: HistoryRow | undefined;
      for (const run of live) {
        row = this.insertRow(
          this.prepareEvent(
            {
              type: WORK_EVENTS.runStop,
              body: { run, task: id, reason: 'stopped', stop: 'task', by, why: because },
              project: task.project,
            },
            false,
          ),
        );
        runs.push(run);
      }
      return row!;
    });
    // Read again: a flow's step is dropped in the same write as its flow run is held.
    if (state) state = (await this.task(id))!.state;
    return { runs, ...(state ? { state } : {}) };
  }

  /** The `run.stop` rows of runs still running, oldest first (P06 point 0.21). */
  async pendingStops(): Promise<PendingStop[]> {
    return this.db
      .prepare(
        `SELECT h.body FROM history h JOIN runs r ON r.id = json_extract(h.body, '$.run')
         WHERE h.type = ? AND r.state = 'running' ORDER BY h.seq`,
      )
      .all(WORK_EVENTS.runStop)
      .map((raw) => {
        const body = JSON.parse(String(raw.body)) as Record<string, unknown>;
        const text = (key: string): string | undefined =>
          typeof body[key] === 'string' ? body[key] : undefined;
        return {
          run: text('run')!,
          task: text('task') ?? null,
          reason: text('reason') === 'cancelled' ? 'cancelled' : 'stopped',
          stop: text('stop') === 'all' ? 'all' : text('stop') === 'task' ? 'task' : undefined,
          why: text('why') ?? 'a stop was asked for',
        };
      });
  }

  /** The daemon holding this folder's lease, if any, with its pipe; liveness isn't checked. */
  async daemon(): Promise<DaemonInfo | undefined> {
    const lease = await this.lease(LEASES.daemon);
    if (!lease) return undefined;
    const raw = this.db
      .prepare(
        `SELECT body FROM history WHERE type = ? AND json_extract(body, '$.pid') = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(DAEMON_EVENTS.started, lease.holder.pid);
    const pipe = raw ? (JSON.parse(String(raw.body)) as { pipe?: unknown }).pipe : undefined;
    return {
      holder: lease.holder,
      since: lease.takenAt,
      pipe: typeof pipe === 'string' ? pipe : null,
    };
  }

  /** The last daemon that started here, from its `daemon.started` row. */
  async lastDaemonStart(): Promise<{ pid: number; pipe: string | null; at: string } | undefined> {
    const raw = this.db
      .prepare('SELECT body, at FROM history WHERE type = ? ORDER BY seq DESC LIMIT 1')
      .get(DAEMON_EVENTS.started);
    if (!raw) return undefined;
    const body = JSON.parse(String(raw.body)) as { pid?: unknown; pipe?: unknown };
    return {
      pid: Number(body.pid),
      pipe: typeof body.pipe === 'string' ? body.pipe : null,
      at: String(raw.at),
    };
  }

  /**
   * The credentials `agent`'s runs were given, each with its last use (ADR-0012 §7, FR-07.11):
   * the run and when it started, newest first.
   */
  async credentialUses(agent: string): Promise<{ name: string; run: string; at: string }[]> {
    return (await this.credentialUsesOf([agent])).get(agent)!;
  }

  /** `credentialUses` of each of `agents` (one with none has an empty list), all in one read. */
  async credentialUsesOf(
    agents: readonly string[],
  ): Promise<Map<string, { name: string; run: string; at: string }[]>> {
    const last = new Map(
      agents.map((agent) => [agent, new Map<string, { name: string; run: string; at: string }>()]),
    );
    for (const raw of this.db
      .prepare(
        `SELECT agent, id, credentials, started_at FROM runs
         WHERE agent IN (SELECT value FROM json_each(?)) AND credentials IS NOT NULL
         ORDER BY started_at, id`,
      )
      .all(JSON.stringify(agents))) {
      const mine = last.get(String(raw.agent))!;
      for (const name of namesOf(raw.credentials)) {
        mine.set(name, { name, run: String(raw.id), at: String(raw.started_at) });
      }
    }
    return new Map(
      [...last].map(([agent, uses]) => [
        agent,
        [...uses.values()].sort((a, b) => b.at.localeCompare(a.at) || a.name.localeCompare(b.name)),
      ]),
    );
  }

  /**
   * Records a worktree's making, hand-over or removal (ADR-0013 §2, P08 point 0.8), as the harness,
   * with the `worktrees` cache in the same write.
   */
  async recordWorktree(
    type: (typeof WORKTREE_EVENTS)[keyof typeof WORKTREE_EVENTS],
    body: Record<string, unknown>,
  ): Promise<HistoryRow> {
    this.guardRun('record a worktree');
    if (this.caller.kind !== 'core') {
      throw new RefusedError(`only the harness records worktrees, not ${actorOf(this.caller)}`);
    }
    if (typeof body.path !== 'string') throw new AppError('a worktree row needs its path');
    const prepared = this.prepareEvent({ type, body }, false);
    return this.db.write(`record ${type}`, () => {
      const row = this.insertRow(prepared);
      this.replayWorktree(row);
      return row;
    });
  }

  /**
   * Records a row only the harness writes (P08 phases 7–9), with an inbox item when `tell` names
   * who is told: a recipient, or `assigner` for the assigner of the task the body names.
   */
  async recordHarness(
    type: string,
    body: Record<string, unknown>,
    options: {
      project?: string | null;
      tell?: Recipient | 'assigner';
      kind?: ItemKind;
      external?: boolean;
      /** The goal the item is about, when the row names no task. */
      goal?: string | null;
    } = {},
  ): Promise<HistoryRow> {
    if (this.caller.kind !== 'core') throw new RefusedError(`only the harness records ${type}`);
    const taskId = typeof body.task === 'string' ? body.task : null;
    const task =
      taskId === null
        ? undefined
        : this.db.prepare('SELECT goal, assigner, project FROM tasks WHERE id = ?').get(taskId);
    const prepared = this.prepareEvent(
      {
        type,
        body,
        project:
          options.project ?? (typeof task?.project === 'string' ? String(task.project) : null),
      },
      false,
    );
    return this.db.write(`record ${type}`, () => {
      const row = this.insertRow(options.external ? { ...prepared, origin: 'external' } : prepared);
      const to =
        options.tell === 'assigner'
          ? task
            ? this.assignerRecipient(String(task.assigner))
            : undefined
          : options.tell;
      if (to !== undefined) {
        this.itemInside({
          to,
          kind: options.kind ?? 'notice',
          about: row,
          from: 'core',
          goal: typeof task?.goal === 'string' ? task.goal : (options.goal ?? null),
          task: task ? taskId : null,
        });
      }
      return row;
    });
  }

  /**
   * Hands something to you as a request about a task (ADR-0014 §1–2: a merge only you can make), as
   * the harness; its id.
   */
  async handToYou(input: { task: string; question: string; purpose: string }): Promise<string> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness hands this to you');
    let id = '';
    this.db.write(`hand ${input.purpose} of ${input.task} to you`, () => {
      id = this.raiseRequestInside({
        to: 'you',
        question: input.question,
        task: input.task,
        via: 'core',
        purpose: input.purpose,
      });
    });
    return id;
  }

  /** The worktree at `path` (forward slashes, in your colony), removed or not. */
  async worktree(path: string): Promise<WorktreeRow | undefined> {
    const raw = this.db.prepare('SELECT * FROM worktrees WHERE path = ?').get(path);
    return raw ? toWorktree(raw) : undefined;
  }

  /** The worktree `task` works in now, if it has one that's there. */
  async worktreeOf(task: string): Promise<WorktreeRow | undefined> {
    const raw = this.db
      .prepare(
        'SELECT * FROM worktrees WHERE task = ? AND removed_at IS NULL ORDER BY created_at DESC',
      )
      .get(task);
    return raw ? toWorktree(raw) : undefined;
  }

  /** Every worktree that's there (`all`: the removed ones too), oldest first. */
  async worktrees(options: { all?: boolean } = {}): Promise<WorktreeRow[]> {
    return this.db
      .prepare(
        `SELECT * FROM worktrees ${options.all ? '' : 'WHERE removed_at IS NULL'} ORDER BY created_at, path`,
      )
      .all()
      .map(toWorktree);
  }

  /** Rebuilds the `worktrees` cache from history (ADR-0028). */
  async rebuildWorktrees(): Promise<void> {
    this.guardRun('rebuild the ledger');
    this.db.write('rebuild worktrees', () => this.rebuildWorktreesInside());
  }

  private rebuildWorktreesInside(): void {
    this.db.sql.exec('DELETE FROM worktrees;');
    const types = Object.values(WORKTREE_EVENTS);
    const rows = this.db
      .prepare(
        `SELECT * FROM history WHERE type IN (${types.map(() => '?').join(', ')}) ${CHAIN_ORDER}`,
      )
      .all(...types)
      .map(toRow);
    for (const row of rows) this.replayWorktree(row);
  }

  /** Applies one `worktree.*` row to the cache. Inside a write. */
  private replayWorktree(row: HistoryRow): void {
    const body = row.body as Record<string, unknown>;
    const text = (key: string): string | null =>
      typeof body[key] === 'string' ? (body[key] as string) : null;
    switch (row.type) {
      case WORKTREE_EVENTS.created:
        this.db
          .prepare(
            `INSERT OR REPLACE INTO worktrees (path, project, kind, agent, task, branch, base, repo, created_at, removed_at, history_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(
            text('path'),
            text('project') ?? '',
            text('kind') ?? 'task',
            text('agent'),
            text('task'),
            text('branch') ?? '',
            text('base'),
            text('repo') ?? '',
            row.at,
            row.id,
          );
        break;
      case WORKTREE_EVENTS.handover:
        this.db
          .prepare(
            `UPDATE worktrees SET task = ?, branch = coalesce(?, branch), base = coalesce(?, base),
               history_id = ? WHERE path = ?`,
          )
          .run(text('to'), text('branch'), text('base'), row.id, text('path'));
        break;
      case WORKTREE_EVENTS.removed:
        this.db
          .prepare('UPDATE worktrees SET removed_at = ?, history_id = ? WHERE path = ?')
          .run(row.at, row.id, text('path'));
        break;
    }
  }

  /** Runs a serving process started, by its pipe's name (ADR-0012 §6). */
  async runsServedBy(pipe: string): Promise<RunRow[]> {
    return this.db
      .prepare('SELECT * FROM runs WHERE pipe = ? ORDER BY started_at, id')
      .all(pipe)
      .map(toRun);
  }

  /**
   * Records one of the daemon's own rows (ADR-0026), as the harness; with `tell`, you get an item
   * about it (e.g. a broken checksum chain).
   */
  async recordDaemon(
    type: (typeof DAEMON_EVENTS)[keyof typeof DAEMON_EVENTS],
    body: Record<string, unknown>,
    tell?: 'alert' | 'notice',
  ): Promise<HistoryRow> {
    if (this.caller.kind !== 'core')
      throw new RefusedError("only the harness writes the daemon's rows");
    const prepared = this.prepareEvent({ type, body }, false);
    return this.db.write(`record ${type}`, () => {
      const row = this.insertRow(prepared);
      if (tell) {
        this.itemInside({
          to: 'you',
          kind: tell,
          about: row,
          from: 'core',
          goal: null,
          task: null,
        });
      }
      return row;
    });
  }

  /** Every lease held now (ADR-0028). */
  async leases(): Promise<Lease[]> {
    return this.db.prepare('SELECT * FROM leases ORDER BY name').all().map(toLease);
  }

  /** True when `holder` is alive, as leases judge it (ADR-0028). */
  holderAlive(holder: ProcessId): Promise<boolean> {
    return this.shared.isAlive(holder);
  }

  /** Frees the lease `name` from `holder` (a dead one, ADR-0028), as the harness. */
  async freeLease(name: string, holder: ProcessId): Promise<boolean> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness frees leases');
    return this.releaseLease(name, { holder });
  }

  /**
   * Queues the `blocked` tasks whose time has come (FR-09.27, P06 point 0.12), as the harness;
   * returns them.
   */
  async arriveTimes(now: string): Promise<string[]> {
    if (this.caller.kind !== 'core')
      throw new RefusedError('only the harness queues tasks by time');
    const due = this.db
      .prepare(
        `SELECT id FROM tasks WHERE state = 'blocked' AND json_extract(blocked_on, '$.kind') = 'time'
         AND json_extract(blocked_on, '$.value') <= ? ORDER BY id`,
      )
      .all(now)
      .map((raw) => String(raw.id));
    if (due.length === 0) return [];
    this.db.write('queue tasks whose time came', () => {
      for (const task of due) this.moveInside('task', task, 'queued', 'time arrived');
    });
    return due;
  }

  /**
   * Puts a queued task in `waiting-quota` (FR-13.12, FR-13.19), as the harness, with why; with
   * `alert`, its assigner gets an `alert` item (a budget wait, FR-03.09).
   */
  async waitForQuota(
    task: string,
    why: string,
    alert: boolean,
    wait?: Record<string, unknown>,
  ): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness puts a task to wait');
    this.db.write(`task ${task} waits for quota`, () => {
      const moved = this.moveInside('task', task, 'waiting-quota', 'no quota', { why, wait });
      if (moved instanceof Refusal || !alert) return;
      const raw = this.db.prepare('SELECT assigner, goal FROM tasks WHERE id = ?').get(task);
      if (typeof raw?.goal !== 'string') return;
      const to = this.assignerRecipient(String(raw.assigner));
      if (to === undefined) return;
      this.itemInside({
        to,
        kind: 'alert',
        about: moved,
        from: 'core',
        goal: raw.goal,
        task,
      });
    });
  }

  /**
   * Why `task` last went to `waiting-quota` and what it waits for (FR-13.12, P10 point 0.9), from
   * the move's row; undefined when it never did.
   */
  async quotaWait(
    task: string,
  ): Promise<{ why: string | null; wait: Record<string, unknown>; at: string } | undefined> {
    const raw = this.db
      .prepare(
        `SELECT body, at FROM history WHERE type = ? AND json_extract(body, '$.entity') = 'task'
           AND json_extract(body, '$.id') = ? AND json_extract(body, '$.to') = 'waiting-quota'
         ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(WORK_EVENTS.transition, task);
    if (!raw) return undefined;
    const body = JSON.parse(String(raw.body)) as { why?: unknown; wait?: unknown };
    return {
      why: typeof body.why === 'string' ? body.why : null,
      wait:
        typeof body.wait === 'object' && body.wait !== null
          ? (body.wait as Record<string, unknown>)
          : {},
      at: String(raw.at),
    };
  }

  /**
   * Asks you which ready lane below its tier an urgent task waiting for quota may use (FR-13.13,
   * P06 point 0.23), as the harness: once per stretch of waiting, so none when it has asked since
   * the task last went to `waiting-quota`, answered or not.
   */
  async askForLane(task: string, lanes: readonly string[]): Promise<string | undefined> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness asks this');
    let id: string | undefined;
    this.db.write(`ask for a lane for ${task}`, () => {
      const since = this.db
        .prepare(
          `SELECT at FROM history WHERE type = ? AND json_extract(body, '$.entity') = 'task'
             AND json_extract(body, '$.id') = ? AND json_extract(body, '$.to') = 'waiting-quota'
           ORDER BY at DESC, seq DESC LIMIT 1`,
        )
        .get(WORK_EVENTS.transition, task)?.at;
      const asked = this.db
        .prepare(
          `SELECT r.id FROM requests r JOIN history h ON h.id = r.history_id
           WHERE r.task = ? AND json_extract(h.body, '$.purpose') = 'quota-lane'
             AND (r.state = 'open' OR h.at >= ?)`,
        )
        .get(task, typeof since === 'string' ? since : '');
      if (asked) return;
      const question =
        lanes.length === 0
          ? `Urgent task ${task} has no lane with quota left, and no ready lane below its tier. Answer "wait".`
          : `Urgent task ${task} has no lane with quota left. Keep it waiting ("wait"), or use a weaker ready lane: ${lanes.map((lane) => `"use ${lane}"`).join(', ')}.`;
      id = this.raiseRequestInside({
        to: 'you',
        question,
        task,
        via: 'core',
        purpose: 'quota-lane',
        lanes,
      });
    });
    return id;
  }

  /**
   * Reports' outputs (FR-12.18, P11 point 0.8), newest report first, each with its report's task,
   * goal, project, run, time and origin; filtered by task, goal and type, at most `limit`.
   */
  async outputRows(
    filter: { task?: string; goal?: string; type?: string; limit?: number } = {},
  ): Promise<OutputRow[]> {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.task !== undefined) {
      where.push('r.task = ?');
      params.push(filter.task);
    }
    if (filter.goal !== undefined) {
      where.push('t.goal = ?');
      params.push(filter.goal);
    }
    if (filter.type !== undefined) {
      where.push('o.type = ?');
      params.push(filter.type);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = filter.limit === undefined ? '' : 'LIMIT ?';
    if (filter.limit !== undefined) params.push(filter.limit);
    return this.db
      .prepare(
        `SELECT o.type, o.value, o.n, r.run, r.task, r.at, t.goal, t.project, h.origin
         FROM report_outputs o
         JOIN reports r ON r.run = o.run
         LEFT JOIN tasks t ON t.id = r.task
         LEFT JOIN history h ON h.id = r.history_id
         ${clause}
         ORDER BY r.at DESC, r.run DESC, o.n ${limit}`,
      )
      .all(...params)
      .map((raw) => ({
        type: String(raw.type),
        value: String(raw.value),
        run: String(raw.run),
        task: String(raw.task),
        goal: raw.goal === null ? null : String(raw.goal),
        project: raw.project === null ? null : String(raw.project),
        at: String(raw.at),
        origin: (raw.origin ?? 'agent') as Origin,
      }));
  }

  /** The folder a run's tool worked in, from its `run.started` row (P11 point 0.8). */
  async runCwd(run: string): Promise<string | undefined> {
    const raw = this.db
      .prepare(
        `SELECT json_extract(body, '$.cwd') AS cwd FROM history WHERE type = ? AND json_extract(body, '$.run') = ?
         LIMIT 1`,
      )
      .get(WORK_EVENTS.runStarted, run);
    return typeof raw?.cwd === 'string' ? raw.cwd : undefined;
  }

  /** The tool level a run used and whether its tool honoured it, from its `run.started` row (P50). */
  async runTools(run: string): Promise<{ tools: string; honoured: boolean } | undefined> {
    const raw = this.db
      .prepare(
        `SELECT json_extract(body, '$.tools') AS tools, json_extract(body, '$.honoured.tools') AS honoured
         FROM history WHERE type = ? AND json_extract(body, '$.run') = ? LIMIT 1`,
      )
      .get(WORK_EVENTS.runStarted, run);
    return typeof raw?.tools === 'string'
      ? { tools: raw.tools, honoured: raw.honoured !== 0 }
      : undefined;
  }

  /** What a run's start-up context loaded (its `run.context` row), if it's recorded. */
  /** Why a run got its model, as its start says it. */
  async runWhy(run: string): Promise<string | undefined> {
    const raw = this.db
      .prepare(
        `SELECT json_extract(body, '$.why') AS why FROM history
         WHERE type = ? AND json_extract(body, '$.run') = ? LIMIT 1`,
      )
      .get(WORK_EVENTS.runStarted, run);
    return typeof raw?.why === 'string' ? raw.why : undefined;
  }

  async runContext(run: string): Promise<Record<string, unknown> | undefined> {
    const raw = this.db
      .prepare(
        `SELECT body FROM history WHERE type = ? AND json_extract(body, '$.run') = ?
         ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(WORK_EVENTS.runContext, run);
    return raw ? (JSON.parse(String(raw.body)) as Record<string, unknown>) : undefined;
  }

  /**
   * The latest start-up context of a run of `agent` (ADR-0008 point 8, P09 point 0.11): its run,
   * when, its size and its files (with their characters, when the row has them).
   */
  async latestContext(agent: string): Promise<LatestContext | undefined> {
    return (await this.latestContexts([agent])).get(agent);
  }

  /** The latest start-up context of each of `agents` that has one, all in one read. */
  async latestContexts(agents: readonly string[]): Promise<Map<string, LatestContext>> {
    // The names go as one JSON value, so their number meets no limit on a statement's variables.
    const raws = this.db
      .prepare(
        `SELECT agent, at, body FROM (
           SELECT r.agent AS agent, h.at AS at, h.body AS body,
             ROW_NUMBER() OVER (PARTITION BY r.agent ORDER BY h.at DESC, h.seq DESC) AS n
           FROM history h JOIN runs r ON r.id = json_extract(h.body, '$.run')
           WHERE h.type = ? AND r.agent IN (SELECT value FROM json_each(?))
         ) WHERE n = 1`,
      )
      .all(WORK_EVENTS.runContext, JSON.stringify(agents));
    return new Map(raws.map((raw) => [String(raw.agent), this.startContext(raw)]));
  }

  private startContext(raw: Record<string, unknown>): LatestContext {
    const body = JSON.parse(String(raw.body)) as Record<string, unknown>;
    const size = (body.size ?? {}) as { chars?: unknown; tokens?: unknown };
    const files = Array.isArray(body.files) ? body.files : [];
    return {
      run: String(body.run),
      at: String(raw.at),
      size: {
        chars: typeof size.chars === 'number' ? size.chars : 0,
        tokens: typeof size.tokens === 'number' ? size.tokens : 0,
      },
      files: files
        .filter(
          (file): file is Record<string, unknown> =>
            typeof file === 'object' &&
            file !== null &&
            typeof file.path === 'string' &&
            // Only listed, not loaded.
            file.listed !== true,
        )
        .map((file) => ({
          path: String(file.path),
          from: typeof file.from === 'string' ? file.from : 'folder',
          layer: typeof file.layer === 'number' ? file.layer : 0,
          ...(typeof file.chars === 'number' ? { chars: file.chars } : {}),
        })),
    };
  }

  /**
   * The totals of a run's session as the newest usage row that has them recorded them (ADR-0030
   * point 1), if any: another run may have gone on in it since, and a stopped one records none.
   */
  async usageTotals(run: string): Promise<Record<string, number> | null> {
    const raw = this.db
      .prepare(
        `SELECT h.body FROM usage u JOIN history h ON h.id = u.history_id
         WHERE (u.run = ? OR u.run IN (
             SELECT id FROM runs WHERE session = (SELECT session FROM runs WHERE id = ?)))
           AND json_extract(h.body, '$.totals') IS NOT NULL
         ORDER BY h.id DESC LIMIT 1`,
      )
      .get(run, run);
    if (!raw) return null;
    const totals = (JSON.parse(String(raw.body)) as { totals?: unknown }).totals;
    if (typeof totals !== 'object' || totals === null) return null;
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(totals)) {
      if (typeof value === 'number') out[key] = value;
    }
    return out;
  }

  /**
   * Dismisses an item from its recipient's inbox (ADR-0024): any but an open request, by its
   * recipient; bookkeeping hides it and its history row stays.
   */
  /** A bookkeeping cursor's position (ADR-0026): a check's or a trigger's saved state, a scan's place. */
  async cursor(name: string): Promise<string | undefined> {
    const raw = this.db.prepare('SELECT position FROM cursors WHERE name = ?').get(name);
    return raw ? String(raw.position) : undefined;
  }

  /** Moves a bookkeeping cursor, as the harness (not a history row). */
  async setCursor(name: string, position: string): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness moves a cursor');
    this.db.write(`move cursor ${name}`, () => {
      this.db
        .prepare(
          `INSERT INTO cursors (name, position, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at`,
        )
        .run(name, position, new Date().toISOString());
    });
  }

  /** Where history ends now, as a place to scan from (the rows' insert order). */
  async historyEnd(): Promise<number> {
    const raw = this.db.prepare('SELECT max(rowid) AS last FROM history').get();
    return raw && typeof raw.last === 'number' ? raw.last : 0;
  }

  /** The id of the history row at `place`; undefined when none is there. */
  async rowIdAt(place: number): Promise<string | undefined> {
    const raw = this.db.prepare('SELECT id FROM history WHERE rowid = ?').get(place);
    return raw === undefined ? undefined : String(raw.id);
  }

  /**
   * The rows of `types` written after the place `after` (from `historyEnd`), in the order they
   * were written, at most `limit` (-1 for all), each with its place.
   */
  async rowsAfter(
    types: readonly string[],
    after: number,
    limit = 500,
  ): Promise<{ place: number; row: HistoryRow }[]> {
    if (types.length === 0) return [];
    return this.db
      .prepare(
        `SELECT rowid AS place, * FROM history WHERE rowid > ? AND type IN (${types.map(() => '?').join(', ')})
         ORDER BY rowid LIMIT ?`,
      )
      .all(after, ...types, limit)
      .map((raw) => ({ place: Number(raw.place), row: toRow(raw) }));
  }

  /**
   * The desk runs (`antctl desk` and `ask`, P11 points 0.4 and 0.5), newest first; on `lane`
   * only when it's given, and in `space` only when it's given (P12 point 0.4).
   */
  async deskRuns(lane?: string, space?: string): Promise<RunRow[]> {
    const lanes = lane === undefined ? [] : [lane];
    const spaces = space === undefined ? [] : [space];
    return this.db
      .prepare(
        `SELECT * FROM runs WHERE kind = 'desk' ${lane === undefined ? '' : 'AND lane = ?'}
         ${space === undefined ? '' : 'AND space = ?'} ORDER BY started_at DESC, id DESC`,
      )
      .all(...lanes, ...spaces)
      .map(toRun);
  }

  /**
   * The folder's spaces (FR-17.11, P12 point 0.4): each path a desk or ask ran in, the last used
   * first, with the lane of its last session and when that was used last (its end, or its start
   * while it runs), and its desk runs still running (asks left out), for whoever asks to check
   * their holders.
   */
  async spaces(): Promise<{ space: string; lane: string; lastUsed: string; running: RunRow[] }[]> {
    const last = this.db
      .prepare(
        `SELECT space, lane, MAX(COALESCE(ended_at, started_at)) AS used FROM runs
         WHERE kind = 'desk' AND space IS NOT NULL GROUP BY space ORDER BY used DESC, space`,
      )
      .all();
    const running = this.db
      .prepare(
        `SELECT * FROM runs WHERE kind = 'desk' AND space IS NOT NULL AND state = 'running'
         AND ask = 0 ORDER BY started_at, id`,
      )
      .all()
      .map(toRun);
    return last.map((raw) => ({
      space: String(raw.space),
      lane: String(raw.lane),
      lastUsed: String(raw.used),
      running: running.filter((run) => run.space === raw.space),
    }));
  }

  /** Every row written after the place `after` (from `historyEnd`), in order, at most `limit`. */
  async historyAfter(after: number, limit = 5000): Promise<{ place: number; row: HistoryRow }[]> {
    return this.db
      .prepare('SELECT rowid AS place, * FROM history WHERE rowid > ? ORDER BY rowid LIMIT ?')
      .all(after, limit)
      .map((raw) => ({ place: Number(raw.place), row: toRow(raw) }));
  }

  /**
   * The rows of `types` written after the place `after`, up to `until`, in order; of more than
   * `limit`, the newest.
   */
  async historyOfAfter(
    types: readonly string[],
    after: number,
    until: number,
    limit = 5000,
  ): Promise<HistoryRow[]> {
    // `+type`: by place, so only what was written since is read, not every row of those types.
    return this.db
      .prepare(
        `SELECT * FROM history
         WHERE rowid > ? AND rowid <= ? AND +type IN (SELECT value FROM json_each(?))
         ORDER BY rowid DESC LIMIT ?`,
      )
      .all(after, until, JSON.stringify(types), limit)
      .map(toRow)
      .reverse();
  }

  /** How many rows not of `type` were written after the place `after`, up to `until`. */
  async countAfter(after: number, until: number, type: string): Promise<number> {
    const raw = this.db
      .prepare('SELECT count(*) AS n FROM history WHERE rowid > ? AND rowid <= ? AND +type <> ?')
      .get(after, until, type);
    return Number(raw?.n);
  }

  /** Where you last looked (FR-12.22): the latest `desk.looked` row's place and time. */
  async lastLooked(): Promise<{ place: number; at: string } | undefined> {
    const row = (await this.history({ type: DESK_EVENTS.looked, limit: 1 }))[0];
    const place = (row?.body as { place?: unknown } | undefined)?.place;
    return row && typeof place === 'number' ? { place, at: row.at } : undefined;
  }

  /**
   * Moves the cursor of "since you last looked" to `place` (FR-12.22, P11 point 0.2): yours, a
   * desk's included, only; a run's look moves nothing.
   */
  async markLooked(
    place: number,
    desk?: { run: string; lane: string },
  ): Promise<HistoryRow | undefined> {
    if (this.caller.kind !== 'local' && this.caller.kind !== 'owner') return undefined;
    return (
      await this.append({
        type: DESK_EVENTS.looked,
        body: { place, ...(desk ? { run: desk.run, lane: desk.lane } : {}) },
      })
    ).row;
  }

  /** A process's own goal (FR-11.19): its open one, else its latest. */
  async processGoal(process: string): Promise<GoalRow | undefined> {
    const raw = this.db
      .prepare(
        `SELECT * FROM goals WHERE process = ?
         ORDER BY CASE WHEN closed IS NULL THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT 1`,
      )
      .get(process);
    return raw ? toGoal(raw, this.goalTaskStates(String(raw.id))) : undefined;
  }

  /**
   * Makes a process's own goal (FR-11.19, P06 point 0.18), as the harness: created by the process,
   * planned by its `report_to`, in its project, standing for an `ongoing` process.
   */
  async createProcessGoal(input: {
    process: string;
    mode: 'once' | 'ongoing';
    planner: CreatorRef;
    project: string | null;
    text: string;
  }): Promise<GoalRow> {
    if (this.caller.kind !== 'core')
      throw new RefusedError("only the harness makes a process's goal");
    const id = uuidv7();
    const prepared = this.prepareEvent(
      {
        type: GOAL_EVENTS.created,
        body: {
          goal: id,
          text: input.text,
          project: input.project,
          priority: 'normal',
          planner: input.planner,
          creator: agentRef('process', input.process),
          process: input.process,
          mode: input.mode,
        },
        project: input.project,
      },
      false,
    );
    this.db.write(`make process ${input.process}'s goal`, () => {
      this.checkPlannerInside(input.planner);
      this.replayWork(this.insertRow(prepared));
    });
    return this.goalInside(id)!;
  }

  /** A process's latest firing, of `cause` when given. */
  async lastFiring(process: string, cause?: string): Promise<HistoryRow | undefined> {
    const raw = this.db
      .prepare(
        `SELECT * FROM history WHERE type = ? AND json_extract(body, '$.process') = ?
           AND (? IS NULL OR json_extract(body, '$.cause') = ?)
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(PROCESS_EVENTS.fired, process, cause ?? null, cause ?? null);
    return raw ? toRow(raw) : undefined;
  }

  /**
   * What's new since a process's last firing, for the built-in `no-new-events` check (FR-14.11,
   * ADR-0026; P11 point 0.17): the history rows written after it, but its own runs' rows (by the
   * process or a run of it, or about its goals, tasks, runs and their requests) and the harness's
   * bookkeeping (`daemon.*`, `token.*`, `call.attributed`, quota observations and the other
   * `quota.*` rows, the chain's `ledger.*`, lane states, the tool files' hashes, your desk's
   * cursor, and skipped firings). `since` is null when it hasn't fired. Counts at most `limit`
   * rows past the firing.
   */
  async eventsSinceFiring(
    process: string,
    limit = 5000,
  ): Promise<{ since: string | null; count: number; types: string[] }> {
    const last = this.db
      .prepare(
        `SELECT rowid AS place, at FROM history WHERE type = ? AND json_extract(body, '$.process') = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(PROCESS_EVENTS.fired, process);
    if (!last) return { since: null, count: 0, types: [] };
    const { TOOL_FILES } = await import('../runs/guard.js');
    const ref = `process:${process}`;
    const ids = (sql: string, ...params: string[]): string[] =>
      this.db
        .prepare(sql)
        .all(...params)
        .map((raw) => String(raw.id));
    const goals = ids('SELECT id FROM goals WHERE process = ?', process);
    const marks = (list: string[]): string => list.map(() => '?').join(', ') || 'NULL';
    const tasks = ids(
      `SELECT id FROM tasks WHERE owner = ? OR goal IN (${marks(goals)})`,
      ref,
      ...goals,
    );
    const runs = ids(
      `SELECT id FROM runs WHERE agent = ? OR task IN (${marks(tasks)})`,
      ref,
      ...tasks,
    );
    const requests = ids(`SELECT id FROM requests WHERE task IN (${marks(tasks)})`, ...tasks);
    const own = new Set([...goals, ...tasks, ...runs, ...requests]);
    const actors = new Set([ref, ...runs.map((run) => `run:${run}`)]);
    const bookkeeping = (type: string, body: Record<string, unknown>): boolean =>
      /^(daemon|token|quota|ledger)\./.test(type) ||
      [
        CALL_EVENTS.attributed,
        LANE_STATE,
        SCORE_EVENTS.laneLearned,
        DESK_EVENTS.looked,
        TOOL_FILES,
      ].includes(type) ||
      type === PROCESS_EVENTS.skipped ||
      (type === PROCESS_EVENTS.fired &&
        (body.check as { result?: unknown } | undefined)?.result === 'skip');
    const keys = ['goal', 'task', 'run', 'request', 'id'];
    let count = 0;
    const types = new Set<string>();
    for (const raw of this.db
      .prepare('SELECT type, actor, body FROM history WHERE rowid > ? ORDER BY rowid LIMIT ?')
      .all(Number(last.place), limit)) {
      const type = String(raw.type);
      const body = JSON.parse(String(raw.body)) as Record<string, unknown>;
      if (bookkeeping(type, body) || actors.has(String(raw.actor))) continue;
      if (keys.some((key) => typeof body[key] === 'string' && own.has(body[key]))) continue;
      count++;
      types.add(type);
    }
    return { since: String(last.at), count, types: [...types] };
  }

  /**
   * True while a firing of the process's schedule still waits to start (FR-01.08): its task is
   * `queued` or `waiting-quota` and has had no run, so the schedule adds no firing.
   */
  async scheduleFiringWaits(process: string): Promise<boolean> {
    const last = await this.lastFiring(process, 'schedule');
    const task = (last?.body as { task?: unknown } | undefined)?.task;
    if (typeof task !== 'string') return false;
    const raw = this.db
      .prepare(
        `SELECT t.state, (SELECT count(*) FROM runs r WHERE r.task = t.id) AS runs
         FROM tasks t WHERE t.id = ?`,
      )
      .get(task);
    return (
      raw !== undefined &&
      (raw.state === 'queued' || raw.state === 'waiting-quota') &&
      Number(raw.runs) === 0
    );
  }

  /**
   * Records a firing (ADR-0026, FR-01.08, P06 point 0.18), as the harness, in one transaction: the
   * `process.fired` row with its cause; then a `process.skipped` row when its `skip_if` check held,
   * else its task under the process's goal, assigned by `report_to`, with its brief. The items it
   * took (a message, and items that ride with it) are consumed.
   */
  async recordFiring(input: {
    process: string;
    cause: 'schedule' | 'event' | 'message' | 'command';
    detail: Record<string, unknown>;
    check?: Record<string, unknown> | undefined;
    skipped?: string | undefined;
    items: readonly string[];
    task?: NewGoalTask | undefined;
    assigner?: CreatorRef | undefined;
  }): Promise<{ firing: string; task?: TaskRow }> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness fires a process');
    const firing = uuidv7();
    const prepared =
      input.skipped === undefined && input.task
        ? this.prepareTasks([input.task], { assigner: input.assigner ?? 'you' })
        : [];
    const taskId = prepared[0]?.id;
    this.db.write(`fire process ${input.process}`, () => {
      this.insertRow(
        this.prepareEvent(
          {
            type: PROCESS_EVENTS.fired,
            body: {
              firing,
              process: input.process,
              cause: input.cause,
              ...input.detail,
              ...(input.items.length > 0 ? { items: [...input.items] } : {}),
              ...(input.check ? { check: input.check } : {}),
              ...(taskId === undefined ? {} : { task: taskId, goal: input.task!.goal }),
            },
            project: input.task?.project ?? null,
          },
          false,
        ),
      );
      if (input.skipped !== undefined) {
        this.insertRow(
          this.prepareEvent(
            {
              type: PROCESS_EVENTS.skipped,
              body: {
                firing,
                process: input.process,
                check: input.check?.name ?? null,
                why: input.skipped,
              },
            },
            false,
          ),
        );
      } else if (input.task) {
        this.insertTasksInside([input.task], prepared);
      }
      if (input.items.length > 0) {
        this.settleItemsInside(`id IN (${input.items.map(() => '?').join(', ')})`, [
          ...input.items,
        ]);
      }
    });
    return taskId === undefined ? { firing } : { firing, task: (await this.task(taskId))! };
  }

  /**
   * Writes an event a trigger returned (ADR-0026, FR-11.16), as the harness: validated by the
   * daemon, with the trigger it came from; a modification trigger's payload is `external`. A
   * built-in trigger's event linked to a task (`tell`, P08 point 0.11) wakes the task's assigner.
   */
  async recordTriggerEvent(input: {
    trigger: string;
    type: string;
    goal?: string | undefined;
    project?: string | undefined;
    payload: unknown;
    external: boolean;
    tell?: string | undefined;
    /** The part whose action it is, `mod:<kind>/<name>` (ADR-0010 point 5): the row's actor. */
    actor?: string | undefined;
  }): Promise<HistoryRow> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness writes events');
    if (input.actor !== undefined && !/^mod:[a-z-]+\/\S+$/u.test(input.actor)) {
      throw new AppError(`bad actor ${input.actor}`);
    }
    const told =
      input.tell === undefined
        ? undefined
        : this.db.prepare('SELECT id, goal, assigner FROM tasks WHERE id = ?').get(input.tell);
    const prepared = this.prepareEvent(
      {
        type: TRIGGER_EVENTS.event,
        body: {
          event: uuidv7(),
          trigger: input.trigger,
          type: input.type,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          payload: input.payload ?? null,
        },
        project: input.project ?? null,
      },
      false,
    );
    return this.db.write(`record ${input.trigger}'s event`, () => {
      const row = this.insertRow({
        ...prepared,
        ...(input.external ? { origin: 'external' as const } : {}),
        ...(input.actor === undefined ? {} : { actor: input.actor }),
      });
      const toldTo = told ? this.assignerRecipient(String(told.assigner)) : undefined;
      if (told && typeof told.goal === 'string' && toldTo !== undefined) {
        this.itemInside({
          to: toldTo,
          kind: 'notice',
          about: row,
          from: 'core',
          goal: told.goal,
          task: String(told.id),
        });
      }
      return row;
    });
  }

  /**
   * Writes what a step after events returned (ADR-0011, FR-04.18; P11 point 0.13), as the harness,
   * in one transaction: each row, and every row that follows from it (an inbox item, a blocked task
   * queued), carries the step as its actor (`mod:hooks/<name>`), so no step is fed them. A message
   * goes to you or a current person or process, a notice to you, an event is a
   * `hook.<name>.<what>` row. `external` makes them outside content (a step of yours may read the
   * network). Throws, writing nothing, when one can't be written.
   */
  async recordHookActions(
    step: { name: string; project: string | null; about: string; external: boolean },
    actions: readonly HookAction[],
  ): Promise<HistoryRow[]> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness writes for a step');
    const actor = `${HOOK_ACTOR_PREFIX}${step.name}`;
    const origin: Origin = step.external ? 'external' : 'core';
    const recipients = new Map<string, Recipient>();
    for (const action of actions) {
      if (action.type !== 'message') continue;
      const to = action.to;
      if (to === 'you' || parseAgentRef(to)) {
        recipients.set(to, to as Recipient);
        continue;
      }
      const agent = await this.agent(to);
      if (!agent) throw new RefusedError(`there's no ${to} to send to`);
      recipients.set(to, agentRef(agent.kind, agent.name) as Recipient);
    }
    const prepared = (type: string, body: Record<string, unknown>, project: string | null) =>
      this.prepareEvent({ type, body, project }, false, coreCaller());
    return this.db.write(`record step ${step.name}'s actions`, () => {
      this.stepWriting = { actor, origin };
      try {
        const rows: HistoryRow[] = [];
        for (const action of actions) {
          const goal = action.type === 'notice' ? undefined : action.goal;
          if (goal !== undefined && !this.goalInside(goal))
            throw new AppError(`there's no goal ${goal}`);
          if (action.type === 'message') {
            const to = recipients.get(action.to)!;
            this.checkRecipientInside(to);
            const row = this.insertRow(
              prepared(
                INBOX_EVENTS.message,
                {
                  message: uuidv7(),
                  from: actor,
                  to,
                  text: action.text,
                  ...(goal === undefined ? {} : { goal }),
                  door: 'hook',
                  about: step.about,
                  priority: this.priorityInside(goal ?? null),
                },
                step.project,
              ),
            );
            this.itemInside({
              to,
              kind: 'message',
              about: row,
              from: actor,
              goal: goal ?? null,
              task: null,
            });
            this.arrivedInside({ kind: 'message', value: actor }, to);
            rows.push(row);
          } else if (action.type === 'notice') {
            const row = this.insertRow(
              prepared(
                HOOK_EVENTS.notice,
                { hook: step.name, text: action.text, about: step.about },
                step.project,
              ),
            );
            this.itemInside({
              to: 'you',
              kind: 'notice',
              about: row,
              from: actor,
              goal: null,
              task: null,
            });
            rows.push(row);
          } else {
            rows.push(
              this.insertRow(
                prepared(
                  `hook.${step.name}.${action.what}`,
                  {
                    hook: step.name,
                    about: step.about,
                    ...(goal === undefined ? {} : { goal }),
                    payload: action.payload ?? null,
                  },
                  step.project,
                ),
              ),
            );
          }
        }
        return rows;
      } finally {
        this.stepWriting = undefined;
      }
    });
  }

  /** A trigger failing (FR-11.29): a `trigger.failed` row and an alert for you, as the harness. */
  async recordTriggerFailure(input: {
    trigger: string;
    why: string;
    failures: number;
  }): Promise<HistoryRow> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness records a trigger');
    return this.db.write(`record ${input.trigger} failing`, () => {
      const row = this.insertRow(
        this.prepareEvent(
          {
            type: TRIGGER_EVENTS.failed,
            body: { trigger: input.trigger, why: input.why, failures: input.failures },
          },
          false,
        ),
      );
      this.itemInside({
        to: 'you',
        kind: 'alert',
        about: row,
        from: 'core',
        goal: null,
        task: null,
      });
      return row;
    });
  }

  /**
   * Records what the stuck watcher noticed (ADR-0021, FR-11.22), as the harness: a `run.stuck` row
   * and an alert for the run's task's assigner (you, for a run with no task).
   */
  async recordStuck(input: {
    run: string;
    case: StuckCase;
    why: string;
    detail?: Record<string, unknown>;
  }): Promise<HistoryRow> {
    return this.alertAbout(input.run, 'alert', WORK_EVENTS.runStuck, {
      case: input.case,
      why: input.why,
      ...input.detail,
    });
  }

  /** Refusals the adapter read (FR-11.22): a `run.refusal` row and an alert for the assigner. */
  async recordRunRefusal(input: {
    run: string;
    turn: number;
    refusals: readonly string[];
  }): Promise<HistoryRow> {
    return this.alertAbout(input.run, 'alert', WORK_EVENTS.runRefusal, {
      turn: input.turn,
      refusals: [...input.refusals],
      why: `the agent was refused ${input.refusals.length === 1 ? 'an action' : `${input.refusals.length} actions`}: ${input.refusals.join('; ')}`,
    });
  }

  /** A run's descendants alive after it ended (P06 phase 12): a row and a notice for you. */
  async recordLeftovers(input: {
    run: string;
    processes: readonly { pid: number; startedAt: number }[];
  }): Promise<HistoryRow> {
    return this.alertAbout(
      input.run,
      'notice',
      WORK_EVENTS.runLeftovers,
      {
        processes: input.processes.map((one) => ({
          pid: one.pid,
          started_at: new Date(one.startedAt).toISOString(),
        })),
        why: `run ${input.run} ended with ${input.processes.length} process(es) it started still running: pid ${input.processes.map((one) => one.pid).join(', ')}`,
      },
      'you',
    );
  }

  /**
   * Records that a run looks odd, as the harness: one tap per run, case and key, so a second call
   * gives the first one's id. No inbox item: one could wake a person in a paid run.
   */
  async recordOdd(input: {
    run: string;
    case: OddCase;
    key: string;
    why: string;
    now?: string | null;
    last?: string | null;
  }): Promise<{ id: string; fresh: boolean }> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness writes about a run');
    const run = await this.run(input.run);
    if (!run) throw new AppError(`there's no run ${input.run}`);
    if (run.task === null) throw new AppError(`run ${input.run} has no task`);
    const project = (await this.task(run.task))?.project ?? null;
    const prepared = this.prepareEvent(
      {
        type: WORK_EVENTS.runOdd,
        body: {
          run: run.id,
          task: run.task,
          case: input.case,
          key: input.key,
          why: input.why,
          now: input.now ?? null,
          last: input.last ?? null,
        },
        project,
      },
      false,
    );
    // Compared as stored: the key is redacted like every text.
    const { key } = JSON.parse(prepared.bodyText) as { key: string };
    return this.db.write(`record an odd run ${run.id}`, () => {
      const same = this.db
        .prepare(
          `SELECT id FROM history WHERE type = ? AND at >= ? AND json_extract(body, '$.run') = ?
             AND json_extract(body, '$.case') = ? AND json_extract(body, '$.key') = ? LIMIT 1`,
        )
        .get(WORK_EVENTS.runOdd, run.startedAt, run.id, input.case, key);
      if (same) return { id: String(same.id), fresh: false };
      return { id: this.insertRow(prepared).id, fresh: true };
    });
  }

  /**
   * Records that a tap was told to `to`, as the harness; told to you, it is also an alert in your
   * inbox. The same tap told to the same target again writes nothing.
   */
  async recordOddTold(tap: string, to: OddTarget): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness writes about a run');
    const about = this.oddRow(tap);
    const task = await this.task(about.task);
    const title = (task?.title ?? '').split('\n')[0]!;
    const prepared = this.prepareEvent(
      {
        type: WORK_EVENTS.runOddTold,
        body: {
          run: about.run,
          task: about.task,
          tap,
          to,
          ...(to === 'you'
            ? { why: `task ${about.task.slice(-8)} (${title}) looks odd: ${about.why}` }
            : {}),
        },
        project: task?.project ?? null,
      },
      false,
    );
    this.db.write(`record told of odd run ${about.run}`, () => {
      const same = this.db
        .prepare(
          `SELECT 1 AS found FROM history WHERE type = ? AND at >= ?
             AND json_extract(body, '$.tap') = ? AND json_extract(body, '$.to') = ? LIMIT 1`,
        )
        .get(WORK_EVENTS.runOddTold, about.at, tap, to);
      if (same) return;
      const row = this.insertRow(prepared);
      if (to !== 'you') return;
      this.itemInside({
        to,
        kind: 'alert',
        about: row,
        from: 'core',
        goal: task?.goal ?? null,
        task: about.task,
      });
    });
  }

  /** Records that `by` has seen these taps; again for the same tap and `by` writes nothing. */
  async recordOddSeen(taps: readonly string[], by: string): Promise<void> {
    this.recordOddBy(WORK_EVENTS.runOddSeen, taps, by);
  }

  /** Records that `by` lets the runs of these taps be; again writes nothing. */
  async recordOddLeft(taps: readonly string[], by: string): Promise<void> {
    this.recordOddBy(WORK_EVENTS.runOddLeft, taps, by);
  }

  /** One row per tap, which any caller may write. */
  private recordOddBy(type: string, taps: readonly string[], by: string): void {
    if (taps.length === 0) return;
    const rows = [...new Set(taps)].map((tap) => {
      const about = this.oddRow(tap);
      const prepared = this.prepareEvent(
        { type, body: { run: about.run, task: about.task, tap, by }, project: about.project },
        false,
        coreCaller(),
      );
      return { tap, at: about.at, prepared };
    });
    this.db.write(`record ${type}`, () => {
      const same = this.db.prepare(
        `SELECT 1 AS found FROM history WHERE type = ? AND at >= ?
           AND json_extract(body, '$.tap') = ? AND json_extract(body, '$.by') = ? LIMIT 1`,
      );
      for (const one of rows) {
        if (!same.get(type, one.at, one.tap, by)) this.insertRow(one.prepared);
      }
    });
  }

  /** A tap's own `run.odd` row. */
  private oddRow(tap: string): {
    run: string;
    task: string;
    why: string;
    at: string;
    project: string | null;
  } {
    const raw = this.db
      .prepare('SELECT * FROM history WHERE id = ? AND type = ?')
      .get(tap, WORK_EVENTS.runOdd);
    if (!raw) throw new AppError(`there's no tap ${tap}`);
    const row = toRow(raw);
    const body = row.body as { run: string; task: string; why?: unknown };
    return {
      run: body.run,
      task: body.task,
      why: typeof body.why === 'string' ? body.why : '',
      at: row.at,
      project: row.project,
    };
  }

  /** Taps whose run is `running` now, oldest first. */
  async openTaps(filter: { to?: OddTarget; tasks?: readonly string[] } = {}): Promise<Tap[]> {
    // Waiting commands call this every few seconds: only the running runs' rows are read.
    const running = await this.runningRuns();
    if (running.length === 0) return [];
    const types = [
      WORK_EVENTS.runOdd,
      WORK_EVENTS.runOddTold,
      WORK_EVENTS.runOddSeen,
      WORK_EVENTS.runOddLeft,
    ];
    const rows = this.db
      .prepare(
        `SELECT * FROM history WHERE type IN (${types.map(() => '?').join(',')}) AND at >= ?
           AND json_extract(body, '$.run') IN (${running.map(() => '?').join(',')})
         ORDER BY at, seq`,
      )
      .all(...types, running[0]!.startedAt, ...running.map((run) => run.id))
      .map(toRow);
    const taps = new Map<string, Omit<Tap, 'title' | 'flowRun' | 'way'>>();
    const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
    for (const row of rows) {
      const body = row.body as Record<string, unknown>;
      if (row.type === WORK_EVENTS.runOdd) {
        taps.set(row.id, {
          id: row.id,
          run: String(body.run),
          task: String(body.task),
          case: body.case as OddCase,
          key: text(body.key) ?? '',
          why: text(body.why) ?? '',
          now: text(body.now),
          last: text(body.last),
          at: row.at,
          told: [],
          seen: [],
          left: [],
        });
        continue;
      }
      const tap = taps.get(String(body.tap));
      if (!tap) continue;
      if (row.type === WORK_EVENTS.runOddTold) {
        tap.told.push({ to: body.to as OddTarget, at: row.at });
      } else {
        const list = row.type === WORK_EVENTS.runOddSeen ? tap.seen : tap.left;
        list.push({ by: String(body.by), at: row.at });
      }
    }
    const out: Tap[] = [];
    for (const tap of taps.values()) {
      if (filter.to !== undefined && !tap.told.some((one) => one.to === filter.to)) continue;
      if (filter.tasks !== undefined && !filter.tasks.includes(tap.task)) continue;
      out.push({
        ...tap,
        title: (await this.task(tap.task))?.title ?? '',
        flowRun: (await this.flowEntryOfTask(tap.task))?.run ?? null,
        way: await this.wayUp(tap.task),
      });
    }
    return out;
  }

  /**
   * Whether someone the tap was told to has reacted since: left the run be, or written to it (a
   * task by one of its runs; a session or you from outside every run).
   */
  async oddReacted(tap: Tap): Promise<boolean> {
    if (tap.told.length === 0) return false;
    const since = tap.told.map((one) => one.at).sort()[0]!;
    const rows = this.db
      .prepare('SELECT * FROM history WHERE type IN (?, ?) AND at >= ? ORDER BY at, seq')
      .all(WORK_EVENTS.runOddLeft, INBOX_EVENTS.message, since)
      .map(toRow);
    const taskOfRun = this.db.prepare('SELECT task FROM runs WHERE id = ?');
    return rows.some((row) => {
      const body = row.body as Record<string, unknown>;
      const told = tap.told.filter((one) => row.at >= one.at);
      if (row.type === WORK_EVENTS.runOddLeft) {
        return body.tap === tap.id && told.some((one) => one.to === body.by);
      }
      const reaches =
        body.task === tap.task || (Array.isArray(body.to) && body.to.includes(tap.run));
      if (!reaches) return false;
      if (typeof body.run !== 'string') return told.some((one) => !one.to.startsWith('task:'));
      const sender = taskOfRun.get(body.run)?.task;
      return told.some((one) => one.to === `task:${String(sender)}`);
    });
  }

  /** The tasks in `startedBy ?? parent` order above `task`, across flows, then its session, then 'you'. */
  async wayUp(task: string): Promise<OddTarget[]> {
    const way: OddTarget[] = [];
    const seen = new Set<string>([task]);
    let at = await this.task(task);
    while (at) {
      let session = at.session;
      let up = at.startedBy ?? at.parent;
      if (at.flowEntry !== null) {
        // A flow's step goes on to what its flow run hangs from.
        const run = (await this.flowEntry(at.flowEntry))?.run;
        if (run !== undefined) {
          const from = this.db
            .prepare('SELECT parent_entry FROM flow_runs WHERE id = ?')
            .get(run)?.parent_entry;
          const entry =
            typeof from === 'string' && from !== '' ? await this.flowEntry(from) : undefined;
          const hang = this.flowHangInside(run);
          up = entry?.task ?? hang.task ?? null;
          session = up === null ? (hang.session ?? null) : null;
        }
      }
      if (session !== null) {
        way.push(`session:${session}`);
        break;
      }
      if (up === null || seen.has(up)) break;
      seen.add(up);
      at = await this.task(up);
      if (at && (at.flowEntry === null || this.agentStep(at.id))) way.push(`task:${at.id}`);
    }
    way.push('you');
    return way;
  }

  /** Whether a flow step's task has an agent to tell: its latest run exists and is no command. */
  private agentStep(task: string): boolean {
    const raw = this.db
      .prepare('SELECT kind FROM runs WHERE task = ? ORDER BY started_at DESC, id DESC LIMIT 1')
      .get(task);
    return raw !== undefined && raw.kind !== 'command';
  }

  /** The command `assign --check` gave the task (P71), fixed when it was given out; none otherwise. */
  async checkCommand(task: string): Promise<string | undefined> {
    const body = (await this.taskCreated(task))?.body as Record<string, unknown> | undefined;
    return typeof body?.check === 'string' ? body.check : undefined;
  }

  /** The minutes `assign --expect` gave the task; null when none. */
  async expectMinutes(task: string): Promise<number | null> {
    const body = (await this.taskCreated(task))?.body as Record<string, unknown> | undefined;
    return typeof body?.expect_minutes === 'number' ? body.expect_minutes : null;
  }

  /**
   * Ms of the last run that ended with a report of each ended helper started by the same task as
   * `task`, with the same owner; [] for a flow step or a task no task started.
   */
  async siblingTimes(task: string): Promise<number[]> {
    const own = await this.task(task);
    const by = own?.startedBy ?? own?.parent ?? null;
    if (!own || own.flowEntry !== null || by === null) return [];
    const siblings = (await this.tasks()).filter(
      (one) =>
        one.id !== own.id &&
        one.flowEntry === null &&
        one.owner === own.owner &&
        (one.startedBy ?? one.parent) === by,
    );
    const runs = this.db.prepare(
      'SELECT state, end_reason, started_at, ended_at FROM runs WHERE task = ? ORDER BY ended_at DESC',
    );
    const out: number[] = [];
    for (const sibling of siblings) {
      const all = runs.all(sibling.id);
      if (all.some((run) => run.state === 'running')) continue;
      // A run stopped or cut off says nothing of how long such a job takes.
      const last = all.find((run) => run.end_reason === 'report');
      if (last) out.push(Date.parse(String(last.ended_at)) - Date.parse(String(last.started_at)));
    }
    return out;
  }

  /** A row about a run, and an item about it for its task's assigner (or `to`), in one write. */
  private alertAbout(
    run: string,
    kind: ItemKind,
    type: string,
    body: Record<string, unknown>,
    to?: Recipient,
  ): Promise<HistoryRow> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness writes about a run');
    const raw = this.db.prepare('SELECT task FROM runs WHERE id = ?').get(run);
    if (!raw) throw new AppError(`there's no run ${run}`);
    const task =
      typeof raw.task === 'string'
        ? this.db.prepare('SELECT goal, assigner, project FROM tasks WHERE id = ?').get(raw.task)
        : undefined;
    const taskId = typeof raw.task === 'string' ? raw.task : null;
    return Promise.resolve(
      this.db.write(`record ${type} for run ${run}`, () => {
        const row = this.insertRow(
          this.prepareEvent(
            {
              type,
              body: { run, ...(taskId === null ? {} : { task: taskId }), ...body },
              project: typeof task?.project === 'string' ? task.project : null,
            },
            false,
          ),
        );
        const target = to ?? (task ? this.assignerRecipient(String(task.assigner)) : 'you');
        if (target !== undefined) {
          this.itemInside({
            to: target,
            kind,
            about: row,
            from: 'core',
            goal: typeof task?.goal === 'string' ? task.goal : null,
            task: taskId,
          });
        }
        return row;
      }),
    );
  }

  /**
   * A decision on a task (retry, accept, fail, drop) or a move to another owner answers its
   * `blocked` and `waiting` reports, so they leave the inbox by themselves. Inside a write.
   */
  private dismissStuckReportsInside(task: string): void {
    const now = new Date().toISOString();
    const stale = this.db
      .prepare(
        `SELECT i.id FROM inbox i
         LEFT JOIN inbox_state s ON s.item = i.id
         JOIN history h ON h.id = i.about
         WHERE i.task = ? AND i.kind = 'report' AND s.dismissed_at IS NULL
           AND json_extract(h.body, '$.status') IN ('blocked', 'waiting')`,
      )
      .all(task);
    for (const raw of stale) {
      this.db
        .prepare(
          `INSERT INTO inbox_state (item, state, updated_at, dismissed_at) VALUES (?, 'pending', ?, ?)
           ON CONFLICT (item) DO UPDATE SET dismissed_at = excluded.dismissed_at, updated_at = excluded.updated_at`,
        )
        .run(String(raw.id), now, now);
    }
  }

  async dismissItem(id: string): Promise<InboxItem> {
    const item = await this.inboxItem(id);
    if (!item) throw new AppError(`there's no inbox item ${id}`);
    const by = this.callerRef();
    if (by !== item.recipient) {
      this.refuseCommand(`inbox dismiss ${id}`, `item ${id} is in ${item.recipient}'s inbox`);
    }
    if (item.kind === 'request' && item.request !== null) {
      const state = (await this.request(item.request))?.state;
      if (state === 'open') {
        throw new RefusedError(
          `item ${id} is an open request; answer it with \`${COMMAND} decide\``,
        );
      }
    }
    this.db.write('dismiss item', () => {
      this.db
        .prepare(
          `INSERT INTO inbox_state (item, state, updated_at, dismissed_at) VALUES (?, 'pending', ?, ?)
           ON CONFLICT (item) DO UPDATE SET dismissed_at = excluded.dismissed_at, updated_at = excluded.updated_at`,
        )
        .run(id, new Date().toISOString(), new Date().toISOString());
    });
    return (await this.inboxItem(id))!;
  }

  /**
   * The tasks `agent` assigned that wait in `awaiting-assigner` for it, when it can't decide on them
   * (its run ended, or it's a process nothing wakes): the decision passes up to you, with an
   * escalation item that names the stuck task and the choices. As the harness. Returns the task ids.
   */
  /**
   * The agents and processes with work waiting on their decision (`awaiting-assigner`) while none of
   * their runs is live: a process at once (nothing wakes it, unless its task that gave the work out
   * waits for exactly this helper or is queued to go on), a person after `graceMs` (its wake may still
   * come). The daemon passes their stuck tasks up to you (issues 1, 9). A task of a flow run
   * that hasn't ended is the flow's to decide, never passed up.
   */
  async orphanedAssigners(graceMs: number): Promise<string[]> {
    const before = new Date(Date.now() - graceMs).toISOString();
    return this.db
      .prepare(
        `SELECT DISTINCT t.assigner AS assigner FROM tasks t
         WHERE t.state = 'awaiting-assigner' AND t.assigner IS NOT NULL AND t.assigner <> 'you'
           AND (t.assigner LIKE 'process:%' OR t.updated_at < ?)
           AND NOT EXISTS (SELECT 1 FROM flow_runs f
             WHERE t.assigner = 'flow:' || f.id AND f.state <> 'ended')
           AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent = t.assigner AND r.state = 'running')
           AND NOT EXISTS (SELECT 1 FROM tasks p
             WHERE t.assigner LIKE 'process:%' AND p.id = COALESCE(t.started_by, t.parent)
               AND p.owner = t.assigner
               AND (p.state IN ('queued', 'waiting-quota') OR (p.state = 'blocked'
                 AND json_extract(p.blocked_on, '$.kind') = 'helpers'
                 AND instr(json_extract(p.blocked_on, '$.value'), t.id) > 0)))`,
      )
      .all(before)
      .map((row) => String(row.assigner));
  }

  /**
   * The decision on `agent`'s stuck tasks climbs one level (P38: questions climb the tree): each goes
   * to whoever gave out the task that started it (the starter's starter), and to you only at the
   * top. With `fromTask`, only the tasks that task started: the agent's other runs may still decide
   * on theirs. A person it goes to is woken by the escalation item; if that one can't decide either,
   * it climbs again later.
   */
  async passUpStuckChildren(agent: string, fromTask?: string): Promise<string[]> {
    this.guardRun('pass work up');
    const passed: string[] = [];
    this.db.write(`pass up ${agent}'s stuck tasks`, () => {
      const stuck =
        fromTask === undefined
          ? this.db
              .prepare(
                "SELECT id, title, goal, project, started_by, parent FROM tasks WHERE assigner = ? AND state = 'awaiting-assigner' ORDER BY created_at, id",
              )
              .all(agent)
          : this.db
              .prepare(
                "SELECT id, title, goal, project, started_by, parent FROM tasks WHERE assigner = ? AND state = 'awaiting-assigner' AND (started_by = ? OR parent = ?) ORDER BY created_at, id",
              )
              .all(agent, fromTask, fromTask);
      for (const raw of stuck) {
        const task = String(raw.id);
        const short = task.slice(-8);
        // One level up: the assigner of the task that started it, when that's a current agent.
        const starter =
          typeof raw.started_by === 'string'
            ? raw.started_by
            : typeof raw.parent === 'string'
              ? raw.parent
              : null;
        const above =
          starter === null
            ? undefined
            : this.db.prepare('SELECT assigner FROM tasks WHERE id = ?').get(starter)?.assigner;
        const ref = typeof above === 'string' && above !== agent ? parseAgentRef(above) : undefined;
        const live = ref
          ? this.db
              .prepare('SELECT 1 FROM agents WHERE kind = ? AND name = ? AND retired_at IS NULL')
              .get(ref.kind, ref.name)
          : undefined;
        // Under a stopped flow step nothing wakes anyone: it's yours.
        const to = (live && !this.underStoppedStepInside(task) ? above : 'you') as Recipient;
        const moved = this.insertRow(
          this.prepareEvent(
            { type: INBOX_EVENTS.assignerPassed, body: { task, assigner: to, previous: agent } },
            false,
          ),
        );
        this.replayWork(moved);
        this.settleItemsInside("task = ? AND recipient = ? AND kind = 'report'", [task, agent]);
        const yours = to === 'you' ? "it's yours now" : `it's ${to}'s to decide now`;
        const text =
          `task ${short} (${String(raw.title)}) stopped short and ${agent}, which gave it out, can't decide on it ` +
          `(its run is over); ${yours}: accept it, retry it or drop it with \`${COMMAND} task ${short} accept|retry|drop\``;
        const row = this.insertRow(
          this.prepareEvent(
            {
              type: INBOX_EVENTS.escalation,
              body: {
                escalation: uuidv7(),
                task,
                ...(typeof raw.goal === 'string' ? { goal: raw.goal } : {}),
                from: agent,
                to,
                text,
              },
              project: typeof raw.project === 'string' ? raw.project : null,
            },
            false,
          ),
        );
        this.itemInside({
          to,
          kind: 'escalation',
          about: row,
          from: agent,
          goal: typeof raw.goal === 'string' ? raw.goal : null,
          task,
        });
        passed.push(task);
      }
    });
    return passed;
  }

  /**
   * What a retired agent had passes on (FR-14.10, P06 point 0.24), as the harness, in one
   * transaction: its open tasks' live runs are asked to stop (`stopped`), and its queued or blocked
   * tasks go to `awaiting-assigner` (a process's queued firings are dropped); the tasks it assigned,
   * the goals it plans, the requests to it and its items not yet handled pass to `heir`.
   */
  async handOverWork(agent: `${AgentKind}:${string}`, heir: CreatorRef): Promise<string[]> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness hands over work');
    const lines: string[] = [];
    const planner: CreatorRef = heir === 'you' || heir.startsWith('person:') ? heir : 'you';
    const addressee = planner as 'you' | `person:${string}`;
    const write = (type: string, body: Record<string, unknown>): HistoryRow => {
      const row = this.insertRow(this.prepareEvent({ type, body }, false));
      this.replayWork(row);
      return row;
    };
    const isProcess = agent.startsWith('process:');
    this.db.write(`hand over ${agent}`, () => {
      for (const raw of this.db
        .prepare('SELECT id, state FROM tasks WHERE assigner = ? ORDER BY created_at, id')
        .all(agent)) {
        if (isFinalTask(String(raw.state))) continue;
        write(INBOX_EVENTS.assignerPassed, {
          task: String(raw.id),
          assigner: heir,
          previous: agent,
        });
        lines.push(`task ${String(raw.id)} it assigned passes to ${heir}`);
      }
      for (const raw of this.db
        .prepare('SELECT id, state FROM tasks WHERE owner = ? ORDER BY created_at, id')
        .all(agent)) {
        const task = String(raw.id);
        const state = String(raw.state);
        if (isFinalTask(state)) continue;
        const live = this.db
          .prepare("SELECT id FROM runs WHERE task = ? AND state = 'running'")
          .all(task);
        if (live.length > 0) {
          for (const run of live) {
            write(WORK_EVENTS.runStop, {
              run: String(run.id),
              task,
              reason: 'stopped',
              stop: 'task',
              why: `${agent}, its owner, was retired`,
            });
          }
          lines.push(`task ${task}'s run is stopped: its owner was retired`);
        } else if (isProcess && state === 'queued') {
          this.moveInside('task', task, 'dropped', 'process retired');
          lines.push(`firing ${task} of the retired process is dropped`);
        } else if (state === 'queued' || state === 'blocked') {
          this.moveInside('task', task, 'awaiting-assigner', 'owner retired', {
            why: `${agent}, its owner, was retired`,
          });
          lines.push(`task ${task} goes back to its assigner`);
        }
      }
      for (const raw of this.db
        .prepare('SELECT id FROM goals WHERE planner = ? AND closed IS NULL ORDER BY created_at')
        .all(agent)) {
        write(GOAL_EVENTS.planner, { goal: String(raw.id), planner, previous: agent });
        lines.push(`goal ${String(raw.id)} it plans passes to ${planner}`);
      }
      for (const raw of this.db
        .prepare(
          "SELECT id FROM requests WHERE addressee = ? AND state = 'open' ORDER BY created_at",
        )
        .all(agent)) {
        const request = String(raw.id);
        const row = write(INBOX_EVENTS.requestPassed, { request, to: addressee, previous: agent });
        const was = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(request)!;
        this.settleItemsInside('request = ? AND recipient = ?', [request, agent]);
        this.itemInside({
          to: addressee,
          kind: 'request',
          about: row,
          from: String(was.asker),
          goal: typeof was.goal === 'string' ? was.goal : null,
          task: typeof was.task === 'string' ? was.task : null,
          request,
        });
        lines.push(`request ${request} to it passes to ${addressee}`);
      }
      for (const raw of this.db
        .prepare(
          `SELECT i.id FROM inbox i LEFT JOIN inbox_state s ON s.item = i.id
           WHERE i.recipient = ? AND i.kind <> 'request' AND s.dismissed_at IS NULL
             AND coalesce(s.state, 'pending') IN ('pending', 'delivered') ORDER BY i.created_at`,
        )
        .all(agent)) {
        write(INBOX_EVENTS.itemPassed, { item: String(raw.id), to: heir, previous: agent });
        this.db.prepare('DELETE FROM inbox_state WHERE item = ?').run(String(raw.id));
        lines.push(`inbox item ${String(raw.id)} passes to ${heir}`);
      }
    });
    return lines;
  }

  private toRequest(raw: Record<string, unknown>): RequestRow {
    const text = (key: string): string | null =>
      typeof raw[key] === 'string' ? (raw[key] as string) : null;
    const body = (id: string | null): Record<string, unknown> => {
      if (id === null) return {};
      const row = this.db.prepare('SELECT body FROM history WHERE id = ?').get(id);
      return row ? (JSON.parse(String(row.body)) as Record<string, unknown>) : {};
    };
    const raised = body(text('history_id'));
    const answered = body(text('answer_row'));
    return {
      id: String(raw.id),
      asker: String(raw.asker),
      addressee: String(raw.addressee) as RequestRow['addressee'],
      goal: text('goal'),
      task: text('task'),
      run: text('run'),
      toTask: text('to_task'),
      chain: stringList(raw.chain),
      routedTo: text('routed_to'),
      priority: String(raw.priority) as Priority,
      state: String(raw.state) as RequestState,
      question: typeof raised.question === 'string' ? raised.question : '',
      answer: typeof answered.answer === 'string' ? answered.answer : null,
      answeredBy: text('answered_by'),
      why: typeof answered.why === 'string' ? answered.why : null,
      createdAt: String(raw.created_at),
      updatedAt: String(raw.updated_at),
    };
  }

  /** Who the caller is as a sender: you, its agent, or its actor (a bare run, the harness). */
  private senderRef(): string {
    return this.callerRef() ?? actorOf(this.caller);
  }

  /** A goal's priority, `normal` without one (ADR-0024). */
  private priorityInside(goal: string | null): Priority {
    if (goal === null) return 'normal';
    const raw = this.db.prepare('SELECT priority FROM goals WHERE id = ?').get(goal);
    return raw ? (String(raw.priority) as Priority) : 'normal';
  }

  /**
   * A task's assigner as a recipient: you or the agent; anything else (a test task's) is you. A
   * flow's `flow:<run>` assigner is the engine: no one, so nothing is told to a person or your
   * inbox (P26 point 3); the engine acts on the entry's end itself.
   */
  private assignerRecipient(assigner: string): Recipient | undefined {
    if (flowOfAssigner(assigner) !== undefined) return undefined;
    return assigner === 'you' || parseAgentRef(assigner) ? (assigner as Recipient) : 'you';
  }

  /** A message's recipient is you or a current person or process. Inside a write. */
  private checkRecipientInside(to: string): void {
    if (to === 'you') return;
    const ref = parseAgentRef(to);
    const agent = ref ? this.agentInside(ref.name) : undefined;
    if (!ref || !agent || agent.kind !== ref.kind) {
      throw new RefusedError(`there's no ${ref ? `${ref.kind} ${ref.name}` : to} to send to`);
    }
    if (agent.retiredAt !== null) throw new RefusedError(`${to} is retired`);
  }

  /** A request's addressee by name: you, or a current person (FR-10.24). Inside a write. */
  private addresseeInside(name: string): 'you' | `person:${string}` {
    if (name === 'you') return 'you';
    const ref = parseAgentRef(name) ?? { kind: 'person' as const, name };
    const agent = this.agentInside(ref.name);
    if (!agent || agent.kind !== 'person' || ref.kind !== 'person') {
      throw new RefusedError(`a request goes to you or a person; there's no person ${ref.name}`);
    }
    if (agent.retiredAt !== null) throw new RefusedError(`person ${ref.name} is retired`);
    return `person:${ref.name}`;
  }

  /**
   * Who a question from the calling run goes to when it names no one (P38 point 3): the task that
   * started the run's task, skipping those already over, else the main session. Inside a write.
   */
  private askUpInside(): { to: Recipient; toTask?: string; route?: ItemRoute } {
    const caller = this.caller;
    if (caller.kind !== 'run' || caller.task === null) {
      throw new RefusedError(
        `a question with no addressee goes to the agent that started yours, and this call comes from no task's run`,
        { fix: `ask the owner with \`${COMMAND} request you "<question>"\`` },
      );
    }
    return this.upFromInside(caller.task);
  }

  /** The next live task above `task` (what started it), or the main session at the top. Inside a write. */
  private upFromInside(task: string): { to: Recipient; toTask?: string; route?: ItemRoute } {
    const seen = new Set([task]);
    let at = this.taskInside(task);
    for (;;) {
      const next: string | null = at?.startedBy ?? at?.parent ?? null;
      if (next === null || seen.has(next)) return { to: 'you' };
      seen.add(next);
      at = this.taskInside(next);
      if (!at) return { to: 'you' };
      if (isFinalTask(at.state)) continue;
      const live = this.db
        .prepare(
          "SELECT id FROM runs WHERE task = ? AND state = 'running' ORDER BY started_at DESC",
        )
        .get(at.id);
      const owner = at.owner;
      const to: Recipient =
        owner !== null && parseAgentRef(owner)
          ? (owner as Recipient)
          : (this.assignerRecipient(at.assigner) ?? 'you');
      return {
        to,
        toTask: at.id,
        route: live ? { route: 'run', toRun: String(live.id) } : { route: 'task' },
      };
    }
  }

  /** Writes a request and its addressee's inbox item; returns its id. Inside a write. */
  private raiseRequestInside(input: {
    to: Recipient;
    /** The task it asks and how its item goes (P38 point 3); none for you or a person by name. */
    toTask?: string;
    route?: ItemRoute;
    question: string;
    task?: string;
    goal?: string;
    via: 'command' | 'report' | 'core';
    /** What the harness asks (`quota-lane`, FR-13.13), so the answer acts on it. */
    purpose?: string;
    lanes?: readonly string[];
    /** A lesson proposal's lesson and proposer (FR-02.07). */
    lesson?: { id: string; proposer: string; run?: string };
    /** A sync's proposals (ADR-0034 point 9). */
    proposals?: readonly Proposal[];
  }): string {
    const caller = this.caller;
    const task =
      input.task === undefined
        ? undefined
        : this.db.prepare('SELECT goal, project FROM tasks WHERE id = ?').get(input.task);
    const goal = input.goal ?? (typeof task?.goal === 'string' ? task.goal : undefined);
    if (goal !== undefined && !this.goalInside(goal)) throw new AppError(`there's no goal ${goal}`);
    const id = uuidv7();
    const from = this.senderRef();
    // A run holding a browser copy asks you: the way into its copy comes with it (ADR-0016 point 5).
    const copied =
      input.to === 'you' &&
      input.task !== undefined &&
      caller.kind === 'run' &&
      this.db
        .prepare(
          "SELECT 1 AS found FROM history WHERE type = ? AND json_extract(body, '$.task') = ? LIMIT 1",
        )
        .get(BROWSER_EVENTS.copied, input.task) !== undefined;
    const question = copied
      ? `${input.question}\n\nTo log in or finish it by hand in the task's own browser: \`${COMMAND} browser open --task ${input.task!.slice(-8)} [site]\`.`
      : input.question;
    const row = this.insertRow(
      this.prepareEvent(
        {
          type: INBOX_EVENTS.requestRaised,
          body: {
            request: id,
            from,
            to: input.to,
            question,
            ...(goal === undefined ? {} : { goal }),
            ...(input.task === undefined ? {} : { task: input.task }),
            ...(input.toTask === undefined ? {} : { to_task: input.toTask }),
            ...(caller.kind === 'run' ? { run: caller.run } : {}),
            priority: this.priorityInside(goal ?? null),
            via: input.via,
            ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
            ...(input.lanes === undefined ? {} : { lanes: [...input.lanes] }),
            ...(input.proposals === undefined ? {} : { proposals: [...input.proposals] }),
            ...(input.lesson === undefined
              ? {}
              : {
                  lesson: input.lesson.id,
                  proposer: input.lesson.proposer,
                  ...(input.lesson.run === undefined ? {} : { proposer_run: input.lesson.run }),
                }),
          },
          project: typeof task?.project === 'string' ? task.project : null,
        },
        false,
      ),
    );
    this.replayWork(row);
    this.itemInside({
      to: input.to,
      kind: 'request',
      about: row,
      from,
      goal: goal ?? null,
      task: input.toTask ?? input.task ?? null,
      request: id,
      ...(input.route ? { route: input.route.route } : {}),
      ...(input.route?.toRun ? { toRun: input.route.toRun } : {}),
    });
    return id;
  }

  /** True while a request of `task` is open. Inside a write. */
  private openRequestInside(task: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 AS found FROM requests WHERE task = ? AND state = 'open' LIMIT 1")
        .get(task) !== undefined
    );
  }

  /**
   * Writes an inbox item for `to` about `about` (ADR-0024, ADR-0026), as the harness, its priority
   * its goal's; returns its id. An item from its recipient's own run is marked so it wakes no one.
   * Inside a write.
   */
  private itemInside(input: {
    to: Recipient;
    kind: ItemKind;
    about: HistoryRow;
    from: string;
    goal: string | null;
    task: string | null;
    route?: 'task' | 'run';
    /** The run an item routed `run` is for (P33). */
    toRun?: string;
    request?: string;
  }): string {
    const id = uuidv7();
    const caller = this.caller;
    const row = this.insertRow(
      this.prepareEvent(
        {
          type: INBOX_EVENTS.item,
          body: {
            item: id,
            to: input.to,
            ...(input.goal === null ? {} : { goal: input.goal }),
            ...(input.task === null ? {} : { task: input.task }),
            kind: input.kind,
            priority: this.priorityInside(input.goal),
            about: input.about.id,
            from: input.from,
            ...(caller.kind === 'run' ? { run: caller.run } : {}),
            ...(input.route ? { route: input.route } : {}),
            ...(input.toRun ? { to_run: input.toRun } : {}),
            ...(input.request ? { request: input.request } : {}),
          },
          project: input.about.project,
        },
        false,
        coreCaller(),
      ),
    );
    this.replayWork(row);
    return id;
  }

  /** Marks the items matching `where` as handled (consumed). Inside a write. */
  private settleItemsInside(where: string, params: string[]): void {
    const now = new Date().toISOString();
    for (const raw of this.db.prepare(`SELECT id FROM inbox WHERE ${where}`).all(...params)) {
      this.db
        .prepare(
          `INSERT INTO inbox_state (item, state, updated_at) VALUES (?, 'consumed', ?)
           ON CONFLICT (item) DO UPDATE SET state = 'consumed', updated_at = excluded.updated_at`,
        )
        .run(String(raw.id), now);
    }
  }

  /**
   * Something a `blocked` task may wait for arrived (FR-09.27, ADR-0025 point 5): each task blocked
   * on it is queued; for a message, only a task its recipient owns. Inside a write.
   */
  private arrivedInside(what: BlockedOn, owner?: string): void {
    const blocked = this.db
      .prepare(
        `SELECT id, owner FROM tasks WHERE state = 'blocked'
         AND json_extract(blocked_on, '$.kind') = ? AND json_extract(blocked_on, '$.value') = ?
         ORDER BY id`,
      )
      .all(what.kind, what.value);
    for (const raw of blocked) {
      if (what.kind === 'message' && raw.owner !== owner) continue;
      this.moveInside('task', String(raw.id), 'queued', `${what.kind} arrived`);
    }
  }

  /** Withdraws the open requests of a task or a goal that became final (FR-10.22). Inside a write. */
  private withdrawInside(column: 'task' | 'goal', id: string, why: string): void {
    for (const raw of this.db
      .prepare(`SELECT id FROM requests WHERE ${column} = ? AND state = 'open' ORDER BY id`)
      .all(id)) {
      this.withdrawRequestInside(String(raw.id), why);
    }
  }

  /** Withdraws one open request, as the harness, and settles its items. Inside a write. */
  private withdrawRequestInside(request: string, why: string): void {
    this.replayWork(
      this.insertRow(
        this.prepareEvent(
          { type: INBOX_EVENTS.requestWithdrawn, body: { request, why } },
          false,
          coreCaller(),
        ),
      ),
    );
    this.settleItemsInside('request = ?', [request]);
  }

  /**
   * What a report says for someone (ADR-0025, ADR-0026; P06 points 0.10 and 0.12), in its
   * transaction: a `needs-decision` report raises a request to whoever it names, else the task's
   * assigner; the report is an item for the assigner, except a process's plain `done` with nothing
   * next (FR-01.13), or one whose request already went to the assigner.
   */
  private afterReportInside(row: HistoryRow): void {
    const body = row.body as Record<string, unknown>;
    if (typeof body.task !== 'string') return;
    const task = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(body.task);
    if (!task || typeof task.goal !== 'string') return;
    // A flow's entry has no assigner to tell: its report is the engine's (P26 point 3).
    const assigner = this.assignerRecipient(String(task.assigner));
    let requestTo: string | undefined;
    if (body.status === 'needs-decision') {
      const unsure = typeof body.unsure === 'string' ? body.unsure.trim() : '';
      const question =
        /^none\.?$/i.test(unsure) || unsure === '' ? String(body.summary ?? '') : unsure;
      const to =
        typeof body.to === 'string'
          ? (body.to as 'you' | `person:${string}`)
          : assigner === 'you' || assigner?.startsWith('person:')
            ? (assigner as 'you' | `person:${string}`)
            : 'you';
      this.raiseRequestInside({ to, question, task: body.task, via: 'report' });
      requestTo = to;
    }
    const next = typeof body.next === 'string' ? body.next.trim() : '';
    const plain =
      String(task.owner ?? '').startsWith('process:') &&
      body.status === 'done' &&
      (next === '' || /^none\.?$/i.test(next));
    if (plain || assigner === undefined || requestTo === assigner) return;
    this.itemInside({
      to: assigner,
      kind: 'report',
      about: row,
      from: String(task.owner ?? row.actor),
      goal: task.goal,
      task: body.task,
    });
  }

  /**
   * A report's `--to` and `--waits-for` as the ledger keeps them (ADR-0025 point 5): a person as
   * `person:<name>`; a task or request by the unique end of its id; a message's sender as you or an
   * agent. Refused, so the agent can fix it in the same turn, when one names nothing there is.
   */
  private resolveReport(event: HistoryEvent): HistoryEvent {
    const body = { ...event.body };
    if (typeof body.to === 'string') {
      body.to = this.addresseeInside(body.to);
    }
    const waits = body.waits_for as Partial<BlockedOn> | undefined;
    if (waits && typeof waits.value === 'string') {
      const value = waits.value.trim();
      const byEnd = (table: 'tasks' | 'requests'): string => {
        const ids = this.db
          .prepare(
            `SELECT id FROM ${table} WHERE id = ? OR (length(?) >= 6 AND substr(id, -length(?)) = ?) LIMIT 2`,
          )
          .all(value, value, value, value)
          .map((raw) => String(raw.id));
        if (ids.length !== 1) {
          throw new RefusedError(
            `--waits-for ${waits.kind} ${value}: ${ids.length === 0 ? 'there is none' : 'that ends more than one; give more of the id'}`,
          );
        }
        return ids[0]!;
      };
      let resolved = value;
      if (waits.kind === 'task') resolved = byEnd('tasks');
      else if (waits.kind === 'request') resolved = byEnd('requests');
      else if (waits.kind === 'message' && value !== 'you') {
        const ref = parseAgentRef(value) ?? { kind: 'person' as const, name: value };
        const agent = this.agentInside(ref.name);
        if (!agent)
          throw new RefusedError(
            `--waits-for message ${value}: there's no person or process ${ref.name}`,
          );
        resolved = agentRef(agent.kind, agent.name);
      }
      body.waits_for = { kind: waits.kind, value: resolved };
    }
    return { ...event, body };
  }

  /** Per lane and effort asked, how many of a task's runs reported `failed` (FR-13.02). */
  async failedReportsAt(
    task: string,
  ): Promise<{ lane: string; effort: Effort | null; count: number }[]> {
    return this.db
      .prepare(
        `SELECT r.lane, r.effort, COUNT(*) AS n FROM runs r JOIN reports p ON p.run = r.id
         WHERE r.task = ? AND p.status = 'failed' GROUP BY r.lane, r.effort ORDER BY r.lane, r.effort`,
      )
      .all(task)
      .map((raw) => ({
        lane: String(raw.lane),
        effort: typeof raw.effort === 'string' ? (raw.effort as Effort) : null,
        count: Number(raw.n),
      }));
  }

  /** Per lane, how many of a task's runs reported `failed` (FR-13.02). */
  async failedReports(task: string): Promise<Map<string, number>> {
    const rows = this.db
      .prepare(
        `SELECT r.lane, COUNT(*) AS n FROM runs r JOIN reports p ON p.run = r.id
         WHERE r.task = ? AND p.status = 'failed' GROUP BY r.lane ORDER BY r.lane`,
      )
      .all(task);
    return new Map(rows.map((raw) => [String(raw.lane), Number(raw.n)]));
  }

  /**
   * Records your rating of a task (FR-13.15, P10 point 0.13): yours only (refused to a run, and
   * recorded); a later rating replaces an earlier one. A task not yet final is rated now and
   * counted once it's final.
   */
  async rateTask(input: {
    task: string;
    rating: Rating;
    why?: string | undefined;
  }): Promise<HistoryRow> {
    this.onlyYou('rate');
    if (!(RATINGS as readonly string[]).includes(input.rating)) {
      throw new UsageError(`a rating is good or bad, not "${input.rating}"`);
    }
    const task = await this.task(input.task);
    if (!task) throw new AppError(`there's no task ${input.task}`);
    const previous = await this.rating(task.id);
    const prepared = this.prepareEvent(
      {
        type: SCORE_EVENTS.rated,
        body: {
          task: task.id,
          rating: input.rating,
          by: 'you',
          ...(previous ? { previous: previous.rating } : {}),
          ...(input.why === undefined ? {} : { why: input.why }),
        },
        project: task.project,
      },
      false,
    );
    let row: HistoryRow | undefined;
    this.db.write(`rate ${task.id}`, () => {
      row = this.insertRow(prepared);
      this.replayRating(row);
    });
    return row!;
  }

  /** A task's latest rating, if you rated it. */
  async rating(
    task: string,
  ): Promise<{ rating: Rating; why: string | null; at: string } | undefined> {
    const raw = this.db.prepare('SELECT * FROM ratings WHERE task = ?').get(task);
    if (!raw) return undefined;
    return {
      rating: String(raw.rating) as Rating,
      why: typeof raw.why === 'string' ? raw.why : null,
      at: String(raw.at),
    };
  }

  private replayRating(row: HistoryRow): void {
    const body = row.body as Record<string, unknown>;
    if (typeof body.task !== 'string') return;
    if (body.rating !== 'good' && body.rating !== 'bad') return;
    this.db
      .prepare(
        'INSERT OR REPLACE INTO ratings (task, rating, why, at, history_id) VALUES (?, ?, ?, ?, ?)',
      )
      .run(body.task, body.rating, typeof body.why === 'string' ? body.why : null, row.at, row.id);
  }

  /** Rebuilds the ratings cache from the `task.rated` rows (P10 phase 4). */
  async rebuildRatings(): Promise<void> {
    this.guardRun('rebuild the ledger');
    this.db.write('rebuild ratings', () => this.rebuildRatingsInside());
  }

  private rebuildRatingsInside(): void {
    // A ledger opened with older migrations (a test's) has no ratings yet.
    if (!this.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'ratings'").get())
      return;
    this.db.sql.exec('DELETE FROM ratings;');
    const rows = this.db
      .prepare(`SELECT * FROM history WHERE type = ? ${CHAIN_ORDER}`)
      .all(SCORE_EVENTS.rated)
      .map(toRow);
    for (const row of rows) this.replayRating(row);
  }

  /**
   * The final tasks the scorecard counts (ADR-0030 point 11, P10 point 0.10): every final task
   * with at least one run, test tasks left out, that became final at or after `since` (ISO-8601),
   * oldest first; each under the run that ended it (its latest), with its numbers. Plain queries
   * over the caches and the turn rows; no model.
   */
  async scoreFacts(options: { since?: string } = {}): Promise<ScoreFact[]> {
    const finals = FINAL_TASK_STATES.map(() => '?').join(', ');
    const since = options.since ?? '';
    const tasks = this.db
      .prepare(
        `SELECT t.id, t.kind, t.state, t.goal, t.project, t.updated_at, t.flow_entry,
                r.id AS run_id, r.lane AS run_lane, r.agent AS run_agent, r.effort AS run_effort,
                r.effort_used AS run_effort_used, g.rating
         FROM tasks t
         JOIN runs r ON r.id = (SELECT id FROM runs WHERE task = t.id ORDER BY started_at DESC, id DESC LIMIT 1)
         LEFT JOIN ratings g ON g.task = t.id
         WHERE t.state IN (${finals}) AND (t.kind IS NULL OR t.kind != ?) AND t.updated_at >= ?
         ORDER BY t.updated_at, t.id`,
      )
      .all(...FINAL_TASK_STATES, CHECK_KIND, since);
    if (tasks.length === 0) return [];
    const count = (sql: string): Map<string, number> =>
      new Map(
        this.db
          .prepare(sql)
          .all()
          .map((raw) => [String(raw.task), Number(raw.n)]),
      );
    const failed = count(
      `SELECT r.task, COUNT(*) AS n FROM runs r JOIN reports p ON p.run = r.id
       WHERE p.status = 'failed' GROUP BY r.task`,
    );
    const ends = (reason: EndReason): Map<string, number> =>
      count(`SELECT task, COUNT(*) AS n FROM runs WHERE end_reason = '${reason}' GROUP BY task`);
    const stuck = ends('stuck');
    const interrupted = ends('interrupted');
    // A review asked for changes: a `review <sha> changes-requested` output of a review's run.
    const changes = count(
      `SELECT json_extract(h.body, '$.reviews') AS task, COUNT(*) AS n
       FROM history h JOIN runs r ON r.task = json_extract(h.body, '$.task')
       JOIN report_outputs o ON o.run = r.id
       WHERE h.type = '${WORK_EVENTS.taskCreated}' AND json_extract(h.body, '$.reviews') IS NOT NULL
         AND o.type = 'review' AND o.value LIKE '%changes-requested'
       GROUP BY json_extract(h.body, '$.reviews')`,
    );
    const turns = new Map<string, { redos: number; ms: number }>();
    for (const raw of this.db
      .prepare(
        `SELECT json_extract(body, '$.task') AS task,
                SUM(CASE WHEN json_extract(body, '$.prompt_kind') = 'redo' THEN 1 ELSE 0 END) AS redos,
                SUM(COALESCE(json_extract(body, '$.ms'), 0)) AS ms
         FROM history WHERE type = 'run.turn' AND json_extract(body, '$.task') IS NOT NULL
         GROUP BY json_extract(body, '$.task')`,
      )
      .all()) {
      turns.set(String(raw.task), { redos: Number(raw.redos), ms: Number(raw.ms) });
    }
    // What each run's end says of a check and of missing files, and the reports antctl wrote (P71).
    const ends71 = new Map<string, { checked: unknown; missing: boolean }>();
    for (const raw of this.db
      .prepare(
        `SELECT json_extract(body, '$.run') AS run, json_extract(body, '$.checked') AS checked,
                json_extract(body, '$.missing') AS missing
         FROM history WHERE type = '${WORK_EVENTS.runEnded}'
           AND (json_extract(body, '$.checked') IS NOT NULL OR json_extract(body, '$.missing') IS NOT NULL)`,
      )
      .all()) {
      ends71.set(String(raw.run), { checked: raw.checked, missing: raw.missing !== null });
    }
    const written = new Set(
      this.db
        .prepare(
          `SELECT json_extract(body, '$.run') AS run FROM history
           WHERE type = '${WORK_EVENTS.report}' AND json_extract(body, '$.by') IS NOT NULL`,
        )
        .all()
        .map((raw) => String(raw.run)),
    );
    const usage = new Map<string, Pick<UsageRow, 'lane' | 'unit' | 'amounts'>[]>();
    for (const raw of this.db
      .prepare('SELECT * FROM usage WHERE task IS NOT NULL ORDER BY at, run')
      .all()) {
      const row = toUsage(raw);
      const list = usage.get(row.task!) ?? [];
      list.push({ lane: row.lane, unit: row.unit, amounts: row.amounts });
      usage.set(row.task!, list);
    }
    return tasks.map((raw) => {
      const id = String(raw.id);
      const end = ends71.get(String(raw.run_id));
      const effort = isEffort(raw.run_effort_used)
        ? raw.run_effort_used
        : isEffort(raw.run_effort)
          ? raw.run_effort
          : null;
      return {
        task: id,
        kind: typeof raw.kind === 'string' ? raw.kind : null,
        state: String(raw.state) as TaskState,
        goal: typeof raw.goal === 'string' ? raw.goal : null,
        project: typeof raw.project === 'string' ? raw.project : null,
        at: String(raw.updated_at),
        lane: String(raw.run_lane),
        person: typeof raw.run_agent === 'string' ? raw.run_agent : 'none',
        effort,
        rating: raw.rating === 'good' || raw.rating === 'bad' ? raw.rating : null,
        failed: failed.get(id) ?? 0,
        changes: changes.get(id) ?? 0,
        redos: turns.get(id)?.redos ?? 0,
        stuck: stuck.get(id) ?? 0,
        interrupted: interrupted.get(id) ?? 0,
        ms: turns.get(id)?.ms ?? 0,
        checked:
          typeof raw.flow_entry === 'string' && raw.flow_entry !== ''
            ? null
            : end?.checked === 'passed' || end?.checked === 'failed'
              ? end.checked
              : 'none',
        noReport: written.has(String(raw.run_id)),
        missing: end?.missing ?? false,
        usage: usage.get(id) ?? [],
      };
    });
  }

  /** The entries of flows of steps (not scripts) answered since `since`, each with its task's runs. */
  async stepJobs(since: string): Promise<StepJob[]> {
    const entries = this.db
      .prepare(
        `SELECT e.id, e.run, e.step, e.from_entry, e.task, f.flow, a.answer, a.source, a.at, g.rating
         FROM flow_entries e
         JOIN flow_runs f ON f.id = e.run
         JOIN flow_answers a ON a.entry = e.id
         LEFT JOIN ratings g ON g.task = e.task
         WHERE f.driver <> 'script' AND a.at >= ?
         ORDER BY a.at, e.id`,
      )
      .all(since);
    const runs = this.db.prepare(
      `SELECT r.id, r.lane,
              EXISTS (SELECT 1 FROM reports p WHERE p.run = r.id AND p.status = 'failed') AS failed
       FROM runs r WHERE r.task = ? ORDER BY r.started_at, r.id`,
    );
    return entries.map((raw) => ({
      entry: String(raw.id),
      run: String(raw.run),
      flow: String(raw.flow),
      step: String(raw.step),
      fromEntry: String(raw.from_entry),
      answer: String(raw.answer),
      source: String(raw.source),
      at: String(raw.at),
      rating: raw.rating === 'good' || raw.rating === 'bad' ? raw.rating : null,
      runs: runs.all(String(raw.task)).map((run) => {
        const checked = this.runEndRow(String(run.id))?.['checked'];
        return {
          lane: String(run.lane),
          failedReport: Number(run.failed) === 1,
          checked: checked === 'passed' || checked === 'failed' ? checked : null,
        };
      }),
    }));
  }

  private goalTaskStates(goal: string): TaskState[] {
    return this.db
      .prepare('SELECT state FROM tasks WHERE goal = ?')
      .all(goal)
      .map((raw) => String(raw.state) as TaskState);
  }

  private goalInside(id: string): GoalRow | undefined {
    const raw = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
    return raw ? toGoal(raw, this.goalTaskStates(id)) : undefined;
  }

  /** The goal `id`, refused when it's closed. */
  private openGoal(id: string): GoalRow {
    const goal = this.goalInside(id);
    if (!goal) throw new AppError(`there's no goal ${id}`);
    if (goal.state === 'done' || goal.state === 'cancelled') {
      throw new RefusedError(`goal ${id} is ${goal.state} already`);
    }
    return goal;
  }

  /** A goal's planner is you or a current person (FR-09.22). Inside a write. */
  private checkPlannerInside(planner: string): void {
    if (planner === 'you') return;
    const ref = parseAgentRef(planner);
    const agent = ref ? this.agentInside(ref.name) : undefined;
    if (!agent || agent.kind !== 'person') {
      throw new RefusedError(
        `a goal's planner is you or a person; there's no person ${ref?.name ?? planner}`,
      );
    }
    if (agent.retiredAt !== null) {
      throw new RefusedError(`person ${agent.name} is retired; it can't plan a goal`);
    }
  }

  /** A task's owner is a current person or process, or a bare lane. Inside a write. */
  private checkOwnerInside(owner: TaskOwner): void {
    const ref = parseAgentRef(owner);
    if (!ref) return;
    const agent = this.agentInside(ref.name);
    if (!agent || agent.kind !== ref.kind) {
      throw new RefusedError(`there's no ${ref.kind} ${ref.name}`);
    }
    if (agent.retiredAt !== null) {
      throw new RefusedError(`${ref.kind} ${ref.name} is retired; it can't be given a task`);
    }
  }

  /** The caller as an assigner or planner: you, its agent, or undefined (the harness, a bare run). */
  callerRef(): CreatorRef | undefined {
    const caller = this.caller;
    if (caller.kind === 'local' || caller.kind === 'owner') return 'you';
    if (caller.kind === 'run' && caller.agent !== null) {
      const agent = parseAgentRef(caller.agent);
      if (agent) return agentRef(agent.kind, agent.name);
    }
    return undefined;
  }

  /** The caller's run, when the caller is one. */
  callerRun(): string | undefined {
    return this.caller.kind === 'run' ? this.caller.run : undefined;
  }

  /** The task the caller's run is working on, when the caller is a run on one. */
  callerTask(): string | undefined {
    const caller = this.caller;
    return caller.kind === 'run' && caller.task !== null ? caller.task : undefined;
  }

  /** Refuses a command to whoever isn't allowed it, recorded as `command.refused` (exit 3). */
  private refuseCommand(command: string, why: string): never {
    const caller = this.caller;
    const prepared = this.prepareEvent(
      {
        type: CALL_EVENTS.refused,
        body: {
          ...(caller.kind === 'run'
            ? { run: caller.run, ...(caller.task === null ? {} : { task: caller.task }) }
            : {}),
          by: actorOf(caller),
          command,
          why,
        },
      },
      false,
      coreCaller(),
    );
    this.db.write('record refused command', () => this.insertRow(prepared));
    throw new RefusedError(why);
  }

  async run(id: string): Promise<RunRow | undefined> {
    const raw = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    return raw ? toRun(raw) : undefined;
  }

  /** For each agent with runs: how many, and when the latest started. */
  async runsByAgent(): Promise<Map<string, { count: number; last: string }>> {
    const rows = this.db
      .prepare(
        'SELECT agent, count(*) AS count, max(started_at) AS last FROM runs WHERE agent IS NOT NULL GROUP BY agent',
      )
      .all();
    return new Map(
      rows.map((raw) => [String(raw.agent), { count: Number(raw.count), last: String(raw.last) }]),
    );
  }

  /** A task's runs, oldest first. */
  async runs(task: string): Promise<RunRow[]> {
    return this.db
      .prepare('SELECT * FROM runs WHERE task = ? ORDER BY started_at, id')
      .all(task)
      .map(toRun);
  }

  /** A run's report, with its outputs in the order given; undefined before it has one. */
  async report(run: string): Promise<StoredReport | undefined> {
    const raw = this.db.prepare('SELECT * FROM reports WHERE run = ?').get(run);
    if (!raw) return undefined;
    const outputs = this.db
      .prepare('SELECT type, value FROM report_outputs WHERE run = ? ORDER BY n')
      .all(run)
      .map((output) => ({ type: String(output.type), value: String(output.value) }));
    const text = (key: string): string | null => (raw[key] === null ? null : String(raw[key]));
    const files = await this.runFiles(run);
    const written = this.db
      .prepare(
        `SELECT json_extract(h.body, '$.by') AS by FROM reports r JOIN history h ON h.id = r.history_id WHERE r.run = ?`,
      )
      .get(run);
    return {
      run: String(raw.run),
      task: String(raw.task),
      status: text('status'),
      summary: text('summary'),
      outputs,
      unsure: text('unsure'),
      next: text('next'),
      via: text('via'),
      at: String(raw.at),
      ...(typeof raw.answer === 'string' ? { answer: raw.answer } : {}),
      ...(written?.by === COMMAND ? { by: COMMAND } : {}),
      ...(files ? { files } : {}),
    };
  }

  /**
   * Moves a task to `to`, checked against ADR-0022's table; a move it doesn't allow is refused
   * and recorded as refused (`transition.refused`).
   */
  async moveTask(task: string, to: TaskState, cause: string): Promise<HistoryRow> {
    this.guardRun('move a task');
    await this.flowReady();
    return this.writeOrRefuse(`move task ${task}`, () => this.moveInside('task', task, to, cause));
  }

  /**
   * Starts a run of a queued task on `lane`: `run.started`, the run's move to `running` and the
   * task's to `running`, in one transaction.
   */
  async startRun(input: NewRun): Promise<RunRow> {
    this.guardRun('start a run');
    if (this.caller.kind !== 'core') {
      throw new RefusedError(`only the harness starts runs, not ${actorOf(this.caller)}`);
    }
    checkNewRun(input);
    const id = uuidv7();
    const holder = checkHolder(input.holder ?? { pid: process.pid, startedAt: ownStartTime() });
    const body: Record<string, unknown> = { run: id };
    if (input.task !== undefined) body.task = input.task;
    if (input.agent !== undefined) body.agent = input.agent;
    Object.assign(body, {
      lane: input.lane,
      kind: input.kind,
      why: input.why,
      effort: input.effort,
      effort_used: input.effortUsed ?? null,
      holder: processBody(holder),
    });
    if (input.pipe !== undefined) body.pipe = input.pipe;
    if (input.probe !== undefined) body.probe = input.probe;
    if (input.runtime !== undefined) body.runtime = input.runtime;
    if (input.external === true) body.external = true;
    if (input.ask === true) body.ask = true;
    if (input.cwd !== undefined) body.cwd = input.cwd;
    if (input.space !== undefined) body.space = input.space;
    if (input.tools !== undefined) body.tools = input.tools;
    if (input.base !== undefined) body.base = input.base;
    if (input.honoured !== undefined) body.honoured = { ...input.honoured };
    if (input.credentials && input.credentials.length > 0)
      body.credentials = [...input.credentials];
    if (input.skipped && input.skipped.length > 0) {
      body.skipped = input.skipped.map((one) => ({ lane: one.lane, why: one.why }));
    }
    const started = this.prepareEvent({ type: WORK_EVENTS.runStarted, body }, false);
    const task = input.task;
    await this.writeOrRefuse(`start ${input.kind} run${task ? ` of ${task}` : ''}`, () => {
      // A probing pool lets one run through, taken with its start (FR-13.18, R02 B6).
      if (input.probe !== undefined) {
        const pool = this.db
          .prepare('SELECT state, probe_run FROM pool_states WHERE pool = ?')
          .get(input.probe);
        if (pool?.state === 'probing' && typeof pool.probe_run === 'string') {
          throw new RefusedError(
            `pool ${input.probe} is probing, and run ${pool.probe_run} is its one run`,
          );
        }
        if (pool?.state === 'probing') {
          this.db
            .prepare('UPDATE pool_states SET probe_run = ? WHERE pool = ?')
            .run(id, input.probe);
        }
      }
      if (task !== undefined) {
        // One owner per task (FR-09.08): only a run of its owner claims it.
        const owner = this.db.prepare('SELECT owner FROM tasks WHERE id = ?').get(task)?.owner;
        if (isTaskOwner(owner) && !ownsTask(owner, input.agent)) {
          return new Refusal(
            { entity: 'task', id: task, from: null, to: 'running', cause: 'run started' },
            `task ${task} is ${owner}'s; a run of ${input.agent ?? 'no agent'} can't claim it`,
          );
        }
        const taskMove = this.moveInside('task', task, 'running', 'run started');
        if (taskMove instanceof Refusal) return taskMove;
      }
      const row = this.insertRow(started);
      this.replayWork(row);
      return this.moveInside('run', id, 'running', 'started', true);
    });
    return (await this.run(id))!;
  }

  /**
   * Records a turn's agent process as it starts (ADR-0020): its pid and start time, so a run whose
   * command is gone can be stopped and ended (FR-11.12).
   */
  async recordProcess(
    run: string,
    turn: number,
    agent: ProcessId,
    launcher?: ProcessId,
  ): Promise<HistoryRow> {
    this.guardRun('record a process');
    const current = await this.run(run);
    if (!current) throw new AppError(`there's no run ${run}`);
    const prepared = this.prepareEvent(
      {
        type: WORK_EVENTS.runProcess,
        body: {
          run,
          ...taskOf(current),
          turn,
          ...processBody(checkHolder(agent)),
          ...(launcher ? { launcher: processBody(checkHolder(launcher)) } : {}),
        },
      },
      false,
    );
    return this.db.write('record run process', () => {
      const row = this.insertRow(prepared);
      this.replayWork(row);
      return row;
    });
  }

  /**
   * Records a run's terminal under a terminal manager once it started (ADR-0019, P07 point 0.3):
   * its address and name, on a `run.terminal` row and the run.
   */
  async recordTerminal(
    run: string,
    terminal: { runtime: string; address: string; name: string | null },
  ): Promise<HistoryRow> {
    this.guardRun('record a terminal');
    const current = await this.run(run);
    if (!current) throw new AppError(`there's no run ${run}`);
    const prepared = this.prepareEvent(
      {
        type: WORK_EVENTS.runTerminal,
        body: {
          run,
          ...taskOf(current),
          runtime: terminal.runtime,
          address: terminal.address,
          name: terminal.name,
        },
      },
      false,
    );
    return this.db.write('record run terminal', () => {
      const row = this.insertRow(prepared);
      this.replayWork(row);
      return row;
    });
  }

  /** The runs that are `running` now, oldest first. */
  /** Every run, oldest first (`ledger list runs`, FR-12.21). */
  async allRuns(): Promise<RunRow[]> {
    return this.db.prepare('SELECT * FROM runs ORDER BY started_at, id').all().map(toRun);
  }

  /**
   * The history rows about any of `ids` (`ledger show`, FR-12.21): whose body names one as its
   * task, goal, run, request, item or entity; oldest first, the latest `limit`.
   */
  async rowsAbout(ids: readonly string[], limit = 500): Promise<HistoryRow[]> {
    if (ids.length === 0) return [];
    const list = ids.map(() => '?').join(', ');
    const keys = ['task', 'goal', 'run', 'to_run', 'request', 'item', 'message', 'id'];
    const where = keys.map((key) => `json_extract(body, '$.${key}') IN (${list})`).join(' OR ');
    return this.db
      .prepare(
        `SELECT * FROM history WHERE ${where} ORDER BY at DESC, machine DESC, seq DESC LIMIT ?`,
      )
      .all(...keys.flatMap(() => ids), limit)
      .map(toRow)
      .reverse();
  }

  /** The ids of messages (their `message.sent` rows' `message`) that end with `end`. */
  async messageIdsEndingWith(end: string): Promise<string[]> {
    if (!/^[0-9a-f-]+$/.test(end)) return [];
    return this.db
      .prepare(
        `SELECT json_extract(body, '$.message') AS id FROM history
         WHERE type = ? AND substr(json_extract(body, '$.message'), -?) = ? ORDER BY id LIMIT 10`,
      )
      .all(INBOX_EVENTS.message, end.length, end)
      .map((raw) => String(raw.id));
  }

  /** The ids of history rows of `type` whose id ends with `end` (a plan version's row, by id). */
  async rowIdsEndingWith(type: string, end: string): Promise<string[]> {
    if (!/^[0-9a-f-]+$/.test(end)) return [];
    return this.db
      .prepare('SELECT id FROM history WHERE type = ? AND substr(id, -?) = ? ORDER BY id LIMIT 10')
      .all(type, end.length, end)
      .map((raw) => String(raw.id));
  }

  /**
   * Each task a process firing made, with the task whose run fired it (`from_task` of its
   * `process.fired` row, written when a run's `fire` command fired it).
   */
  async firedFrom(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const rows = this.db
      .prepare(
        `SELECT json_extract(body, '$.task') AS task, json_extract(body, '$.from_task') AS from_task
           FROM history WHERE type = ? AND json_extract(body, '$.from_task') IS NOT NULL
             AND json_extract(body, '$.task') IS NOT NULL`,
      )
      .all(PROCESS_EVENTS.fired);
    for (const row of rows) out.set(String(row.task), String(row.from_task));
    return out;
  }

  async runningRuns(): Promise<RunRow[]> {
    return this.db
      .prepare("SELECT * FROM runs WHERE state = 'running' ORDER BY started_at, id")
      .all()
      .map(toRun);
  }

  /** Records the tool's own session id of a run (ADR-0019), so a later turn resumes it. */
  async setRunSession(run: string, session: string): Promise<HistoryRow> {
    this.guardRun('set a session');
    const current = await this.run(run);
    if (!current) throw new AppError(`there's no run ${run}`);
    const prepared = this.prepareEvent(
      { type: WORK_EVENTS.runSession, body: { run, ...taskOf(current), session } },
      false,
    );
    return this.db.write('set run session', () => {
      const row = this.insertRow(prepared);
      this.db.prepare('UPDATE runs SET session = ? WHERE id = ?').run(session, run);
      return row;
    });
  }

  /**
   * Ends a running run with exactly one end reason (FR-09.10) and moves its task as `end.task`
   * says, all in one transaction; a second end, or a task move the table doesn't allow, is refused
   * and recorded.
   */
  async endRun(run: string, end: RunEnd): Promise<HistoryRow> {
    this.guardRun('end a run');
    const current = await this.run(run);
    if (!current) throw new AppError(`there's no run ${run}`);
    const ended = this.prepareEvent(
      {
        type: WORK_EVENTS.runEnded,
        body: { ...end.detail, run, ...taskOf(current), reason: end.reason },
      },
      false,
    );
    // A flow entry's end writes its answer and moves the run on, in this transaction (P26 point 5).
    if (current.task !== null && this.flowEntryOfTaskInside(current.task) !== undefined) {
      await this.flowReady();
    }
    return this.writeOrRefuse(`end run ${run}`, () => {
      const flowEntry =
        current.task === null ? undefined : this.flowEntryOfTaskInside(current.task);
      const runMove = this.moveInside('run', run, 'ended', end.reason);
      if (runMove instanceof Refusal) return runMove;
      // Messages that reached the run and weren't handed to it (P33 point 1): read before the
      // settling below, so items handed to it and put back on `interrupted` give no false notice.
      const unread = this.undeliveredForRunInside(run);
      this.settleDeliveredInside(run, end.reason);
      if (end.reason === 'report') this.settleHelperEndsInside(current);
      // A probe's end frees its pool's gate; what it means for the pool comes after (ADR-0030).
      this.db.prepare('UPDATE pool_states SET probe_run = NULL WHERE probe_run = ?').run(run);
      if (end.task !== undefined) {
        if (current.task === null) {
          return new Refusal(
            { entity: 'run', id: run, from: 'running', to: 'ended', cause: end.reason },
            `run ${run} has no task to move to ${end.task}`,
          );
        }
        const why = end.detail?.why;
        const taskMove = this.moveInside('task', current.task, end.task, end.reason, {
          ...(typeof why === 'string' ? { why } : {}),
          byFlow: flowEntry !== undefined,
        });
        if (taskMove instanceof Refusal) return taskMove;
        // A flow's blocked entry waits for nothing: it's dropped below, and the flow holds.
        const waits =
          end.task === 'blocked' && (flowEntry === undefined || end.waits !== undefined)
            ? (end.waits ?? this.reportWaitsInside(run))
            : undefined;
        if (waits) {
          this.replayWork(
            this.insertRow(
              this.prepareEvent(
                {
                  type: WORK_EVENTS.taskWaits,
                  body: { task: current.task, run, kind: waits.kind, value: waits.value },
                },
                false,
              ),
            ),
          );
        }
        if (flowEntry === undefined || end.task !== 'blocked') {
          this.settleAfterEndInside(current.task, end.task, waits);
        }
      }
      // Told where each went, from the task's state after its move above.
      this.passedOnInside(current, unread);
      const row = this.insertRow(ended);
      this.db
        .prepare('UPDATE runs SET end_reason = ?, ended_at = ? WHERE id = ?')
        .run(end.reason, row.at, run);
      this.commitOutputInside(row);
      // The harness's commit is an output of the report now, so the next step sees it (P26 point 5).
      // One that waits for its helpers isn't over: it goes on later, in the same entry (P57).
      const rests = end.waits?.kind === 'helpers';
      if (flowEntry !== undefined && current.task !== null && end.task !== undefined && !rests) {
        this.flowRunEndedInside(current, end, flowEntry);
      }
      return row;
    });
  }

  /**
   * A run that ends with its report had its helpers' reports and ends from `antctl wait`: those
   * that came before its end are handled. One about a task still waiting for a decision isn't: it
   * wakes the person after this. Inside a write.
   */
  private settleHelperEndsInside(run: RunRow): void {
    if (run.task === null || run.agent === null) return;
    const had = this.db
      .prepare(
        `SELECT i.id FROM inbox i
         JOIN tasks t ON t.id = i.task
         LEFT JOIN inbox_state s ON s.item = i.id
         WHERE coalesce(t.started_by, t.parent) = ? AND i.recipient = ? AND ${helperEndSql('i')}
           AND t.state IN (${FINAL_TASKS_SQL}) AND coalesce(s.state, 'pending') = 'pending'`,
      )
      .all(run.task, run.agent)
      .map((raw) => String(raw.id));
    if (had.length > 0) {
      this.settleItemsInside(`id IN (${had.map(() => '?').join(', ')})`, had);
    }
  }

  /** A run's still-undelivered items routed to it, with their senders. Inside a write. */
  private undeliveredForRunInside(run: string): Record<string, unknown>[] {
    return this.db
      .prepare(
        `SELECT i.id, i.recipient, i.sender, i.about, i.goal, i.task FROM inbox i
         LEFT JOIN inbox_state s ON s.item = i.id
         WHERE i.route = 'run' AND i.to_run = ? AND s.dismissed_at IS NULL
           AND coalesce(s.state, 'pending') = 'pending'
         ORDER BY i.created_at, i.id`,
      )
      .all(run);
  }

  /**
   * Tells the sender of each message that reached `run` after it ended where it goes now (P33
   * point 1, ADR-0024): an `inbox.passed_on` row and a notice about it, decided from the task's
   * state after the run's end moved it. A run's own agent isn't told of its own message. A sender
   * that isn't a recipient (a bare run's) is told in your inbox, as `failItem` does. Inside a write.
   */
  private passedOnInside(run: RunRow, items: readonly Record<string, unknown>[]): void {
    if (items.length === 0) return;
    const task =
      run.task === null
        ? undefined
        : this.db.prepare('SELECT id, state FROM tasks WHERE id = ?').get(run.task);
    const open = task !== undefined && !isFinalTask(String(task.state));
    for (const raw of items) {
      const sender = String(raw.sender);
      if (sender === run.agent) continue;
      const about = this.db.prepare('SELECT body FROM history WHERE id = ?').get(String(raw.about));
      const message = (JSON.parse(String(about?.body ?? '{}')) as { message?: unknown }).message;
      const where = open
        ? `task ${run.task!.slice(-8)}'s next run`
        : raw.recipient === 'you'
          ? 'your inbox'
          : `${String(raw.recipient)}'s inbox`;
      const text = `your message ${typeof message === 'string' ? message.slice(-8) : String(raw.about).slice(-8)} reached run ${run.id.slice(-8)} after it ended; it goes to ${where}`;
      const row = this.insertRow(
        this.prepareEvent(
          {
            type: INBOX_EVENTS.passedOn,
            body: {
              item: String(raw.id),
              ...(typeof message === 'string' ? { message } : {}),
              run: run.id,
              ...(open ? { task: run.task } : {}),
              to: open ? `task ${run.task}` : String(raw.recipient),
              text,
            },
          },
          false,
        ),
      );
      this.itemInside({
        to: (sender === 'you' || parseAgentRef(sender) ? sender : 'you') as Recipient,
        kind: 'notice',
        about: row,
        from: 'core',
        goal: typeof raw.goal === 'string' ? raw.goal : null,
        task: typeof raw.task === 'string' ? raw.task : null,
      });
    }
  }

  /**
   * The commit the harness made of the work a run left uncommitted (`commit_output` on its
   * `run.ended` row) as one more output of its report (FR-06.21). Inside a write.
   */
  private commitOutputInside(row: HistoryRow): void {
    const body = row.body as { run?: unknown; commit_output?: unknown };
    if (typeof body.run !== 'string' || typeof body.commit_output !== 'string') return;
    this.db
      .prepare(
        `INSERT INTO report_outputs (run, n, type, value)
         SELECT ?, coalesce(max(n), -1) + 1, 'commit', ? FROM report_outputs WHERE run = ?`,
      )
      .run(body.run, body.commit_output, body.run);
  }

  /** True when a run's report took a one-answer step's only answer, none being named (P27 point 4). */
  private reportImpliedInside(run: string): boolean {
    const raw = this.db
      .prepare('SELECT h.body FROM reports r JOIN history h ON h.id = r.history_id WHERE r.run = ?')
      .get(run);
    if (!raw) return false;
    return (JSON.parse(String(raw.body)) as { implied?: unknown }).implied === true;
  }

  /** What a run's `blocked` report waits for (`--waits-for`), if it named it. Inside a write. */
  private reportWaitsInside(run: string): BlockedOn | undefined {
    const raw = this.db
      .prepare('SELECT h.body FROM reports r JOIN history h ON h.id = r.history_id WHERE r.run = ?')
      .get(run);
    if (!raw) return undefined;
    const waits = (JSON.parse(String(raw.body)) as { waits_for?: Partial<BlockedOn> }).waits_for;
    return waits && typeof waits.kind === 'string' && typeof waits.value === 'string'
      ? { kind: waits.kind, value: waits.value }
      : undefined;
  }

  /**
   * A task that came to wait for something that's already there doesn't wait (P06 points 0.11,
   * 0.12): `waiting-decision` whose requests are all answered, `blocked` on a task already `done` or a request
   * already answered, is queued; `blocked` on a task that ended otherwise goes to its assigner.
   * Inside a write.
   */
  private settleAfterEndInside(task: string, state: TaskState, waits?: BlockedOn): void {
    const answered = this.db
      .prepare("SELECT 1 AS found FROM requests WHERE task = ? AND state = 'answered' LIMIT 1")
      .get(task);
    if (state === 'waiting-decision' && answered && !this.openRequestInside(task)) {
      this.moveInside('task', task, 'queued', 'request answered');
      return;
    }
    if (state !== 'blocked' || !waits) return;
    if (waits.kind === 'task') {
      const other = this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(waits.value)?.state;
      if (other === 'done') this.moveInside('task', task, 'queued', 'task arrived');
      else if (typeof other === 'string' && isFinalTask(other)) {
        this.moveInside('task', task, 'awaiting-assigner', `waits for task ${waits.value}`, {
          why: `task ${waits.value} it waits for ended ${other}`,
        });
      }
    } else if (waits.kind === 'request') {
      const request = this.db.prepare('SELECT state FROM requests WHERE id = ?').get(waits.value);
      if (request?.state === 'answered') this.moveInside('task', task, 'queued', 'request arrived');
    }
  }

  /** Records a run token's hash for a turn (ADR-0023); the token itself is never stored. */
  async issueToken(hash: string, identity: RunIdentity): Promise<HistoryRow> {
    this.guardRun('issue a token');
    const body: Record<string, unknown> = { hash, run: identity.run };
    if (identity.task !== null) body.task = identity.task;
    body.turn = identity.turn;
    if (identity.agent) body.agent = identity.agent;
    const prepared = this.prepareEvent({ type: WORK_EVENTS.tokenIssued, body }, false);
    return this.db.write('issue token', () => {
      const row = this.insertRow(prepared);
      this.db
        .prepare('INSERT INTO run_tokens (hash, run, task, turn, issued_at) VALUES (?, ?, ?, ?, ?)')
        .run(hash, identity.run, identity.task, identity.turn, row.at);
      return row;
    });
  }

  /** Revokes every live token of `run`; returns how many. */
  async revokeTokens(run: string, reason: string): Promise<number> {
    this.guardRun('revoke a token');
    const live = this.db
      .prepare('SELECT hash, run, task FROM run_tokens WHERE run = ? AND revoked_at IS NULL')
      .all(run);
    if (live.length === 0) return 0;
    const prepared = live.map((raw) => this.revokeEvent(raw, reason));
    this.db.write('revoke tokens', () => {
      for (const event of prepared) this.revokeInside(event);
    });
    return live.length;
  }

  /** A `token.revoked` event for a `run_tokens` cache row. */
  private revokeEvent(raw: Record<string, unknown>, reason: string): PreparedEvent {
    return this.prepareEvent(
      {
        type: WORK_EVENTS.tokenRevoked,
        body: {
          hash: String(raw.hash),
          run: String(raw.run),
          ...(typeof raw.task === 'string' ? { task: raw.task } : {}),
          reason,
        },
      },
      false,
    );
  }

  /** Writes a token's revocation and its cache. Inside a write. */
  private revokeInside(event: PreparedEvent): void {
    const row = this.insertRow(event);
    this.db
      .prepare('UPDATE run_tokens SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL')
      .run(row.at, (row.body as { hash: string }).hash);
  }

  /** The run a live token belongs to, if its run is still running; undefined otherwise. */
  async verifyToken(token: string): Promise<RunIdentity | undefined> {
    if (typeof token !== 'string' || token === '') return undefined;
    if (this.shared.schema.version < this.shared.schema.latest) return undefined;
    const raw = this.db
      .prepare(
        `SELECT t.run, t.task, t.turn, r.kind, r.agent, r.external FROM run_tokens t JOIN runs r ON r.id = t.run
         WHERE t.hash = ? AND t.revoked_at IS NULL AND r.state = 'running'`,
      )
      .get(tokenHash(token));
    if (!raw) return undefined;
    return {
      run: String(raw.run),
      task: typeof raw.task === 'string' ? raw.task : null,
      runKind: String(raw.kind) as RunKind,
      turn: Number(raw.turn),
      agent: isAgentRef(raw.agent) ? raw.agent : null,
      ...(raw.external === 1 ? { external: true } : {}),
    };
  }

  /** Rebuilds the task, run, token and report caches from history (ADR-0022 point 3). */
  async rebuildWork(): Promise<void> {
    this.guardRun('rebuild the ledger');
    this.db.write('rebuild tasks and runs', () => this.rebuildWorkInside());
  }

  private rebuildWorkInside(): void {
    this.db.sql.exec(
      'DELETE FROM goals; DELETE FROM tasks; DELETE FROM runs; DELETE FROM run_tokens; DELETE FROM reports; DELETE FROM report_outputs; DELETE FROM inbox; DELETE FROM requests; DELETE FROM sessions; DELETE FROM session_told;',
    );
    const types = [
      ...Object.values(GOAL_EVENTS),
      ...Object.values(INBOX_EVENTS),
      ...Object.values(SESSION_EVENTS),
      ...Object.values(WORK_EVENTS).filter((type) => type !== WORK_EVENTS.refusedTransition),
    ];
    const rows = this.db
      .prepare(
        `SELECT * FROM history WHERE type IN (${types.map(() => '?').join(', ')}) ${CHAIN_ORDER}`,
      )
      .all(...types)
      .map(toRow);
    for (const row of rows) this.replayWork(row);
  }

  /** Rebuilds the usage, pool-window and pool-state caches from history (ADR-0030). */
  async rebuildQuota(): Promise<void> {
    this.guardRun('rebuild the ledger');
    this.db.write('rebuild usage and pools', () => this.rebuildQuotaInside());
  }

  private rebuildQuotaInside(): void {
    // A flow run's cost is summed from the usage rows again; its `warned` flag stays (a flow row's).
    this.db.sql.exec(
      'DELETE FROM usage; DELETE FROM pool_windows; DELETE FROM pool_states; UPDATE flow_cost SET money = 0, tokens = 0, quota = 0;',
    );
    const types = Object.values(QUOTA_EVENTS);
    const rows = this.db
      .prepare(
        `SELECT * FROM history WHERE type IN (${types.map(() => '?').join(', ')}) ${CHAIN_ORDER}`,
      )
      .all(...types)
      .map(toRow);
    for (const row of rows) this.replayQuota(row);
    // A probe still running holds its pool's gate (FR-13.18).
    for (const raw of this.db
      .prepare(
        `SELECT r.id, json_extract(h.body, '$.probe') AS pool FROM runs r JOIN history h ON h.id = r.history_id
         WHERE r.state = 'running' AND json_extract(h.body, '$.probe') IS NOT NULL`,
      )
      .all()) {
      this.db
        .prepare("UPDATE pool_states SET probe_run = ? WHERE pool = ? AND state = 'probing'")
        .run(String(raw.id), String(raw.pool));
    }
  }

  /**
   * Records a new person or process (`person.created`, `process.created`) with its creator: the
   * calling run's agent, or you (FR-14.06, FR-14.07). A name used once, by a retired agent or the
   * other kind included, is refused (FR-14.12).
   */
  async addAgent(
    kind: AgentKind,
    name: string,
    /** Where its files came from: an example's `<name>@<version>` and their hash (FR-16.05). */
    copied?: { from: string; hash: string },
  ): Promise<AgentRow> {
    const [row] = await this.addAgents([{ kind, name, ...(copied ? { copied } : {}) }]);
    return row!;
  }

  /**
   * Records several new persons and processes in one write, each as `addAgent` does: all of them
   * or none, and a name used once, or twice in `items`, refuses the whole write (a fleet apply).
   */
  async addAgents(
    items: readonly {
      kind: AgentKind;
      name: string;
      copied?: { from: string; hash: string };
    }[],
  ): Promise<AgentRow[]> {
    const prepared = items.map((item) => {
      if (!(AGENT_KINDS as readonly string[]).includes(item.kind)) {
        throw new AppError(`bad agent kind ${JSON.stringify(item.kind)}`);
      }
      const bad = badName(item.name);
      if (bad) throw new UsageError(`can't name a ${item.kind} "${item.name}": ${bad}`);
      const creator = this.creatorRef(`create a ${item.kind}`);
      return this.prepareEvent(
        { type: CREATED[item.kind], body: { name: item.name, creator, ...(item.copied ?? {}) } },
        false,
      );
    });
    const label =
      items.length === 1 ? `add ${items[0]!.kind} ${items[0]!.name}` : `add ${items.length} agents`;
    this.db.write(label, () => {
      const names = new Set<string>();
      for (const item of items) {
        const used = this.agentInside(item.name);
        if (used) {
          throw new RefusedError(
            `the name "${item.name}" was used by the ${used.kind} created ${used.createdAt.slice(0, 10)}${used.retiredAt ? ', since retired' : ''}`,
            { fix: 'a name is never used twice; pick another' },
          );
        }
        if (names.has(item.name)) {
          throw new RefusedError(`the name "${item.name}" is given twice`, {
            fix: 'a name is never used twice; pick another',
          });
        }
        names.add(item.name);
      }
      for (const one of prepared) this.replayRegistry(this.insertRow(one));
    });
    return items.map((item) => this.agentInside(item.name)!);
  }

  /** Records that a person or process is retired (FR-14.12); its name stays used. */
  async retireAgent(name: string): Promise<AgentRow> {
    const current = this.agentInside(name);
    if (!current) throw new AppError(`there's no person or process named "${name}"`);
    if (current.retiredAt !== null) {
      throw new RefusedError(`${current.kind} ${name} is retired already`);
    }
    const prepared = this.prepareEvent({ type: RETIRED[current.kind], body: { name } }, false);
    this.db.write(`retire ${name}`, () => {
      if (this.agentInside(name)?.retiredAt !== null) {
        throw new RefusedError(`${current.kind} ${name} is retired already`);
      }
      this.replayRegistry(this.insertRow(prepared));
    });
    return this.agentInside(name)!;
  }

  /** Records a new project with its folder and who added it (FR-15.19). */
  async addProject(name: string, folder: string): Promise<ProjectRow> {
    const bad = badName(name);
    if (bad) throw new UsageError(`can't name a project "${name}": ${bad}`);
    const creator = this.creatorRef('add a project');
    const prepared = this.prepareEvent(
      { type: REGISTRY_EVENTS.projectAdded, body: { name, path: folder, creator }, project: name },
      false,
    );
    this.db.write(`add project ${name}`, () => {
      if (this.db.prepare('SELECT 1 AS found FROM projects WHERE name = ?').get(name)) {
        throw new RefusedError(`there's a project named "${name}" already`, {
          fix: `\`${COMMAND} project set ${name} --path <folder>\` changes its folder, \`${COMMAND} project remove ${name}\` removes it`,
        });
      }
      this.refuseFolderOfAnother(name, folder);
      this.replayRegistry(this.insertRow(prepared));
    });
    return (await this.project(name))!;
  }

  /**
   * Records a project's new folder (`project.changed`). Refused while one of its tasks isn't
   * finished: a queued task would start in the new folder, though assigned for the old one
   * (P19 point 13).
   */
  async changeProject(name: string, folder: string): Promise<ProjectRow> {
    this.creatorRef('change a project');
    const prepared = this.prepareEvent(
      { type: REGISTRY_EVENTS.projectChanged, body: { name, path: folder }, project: name },
      false,
    );
    this.db.write(`change project ${name}`, () => {
      this.projectInside(name);
      this.refuseOpenTasks(name);
      this.refuseFolderOfAnother(name, folder);
      this.replayRegistry(this.insertRow(prepared));
    });
    return (await this.project(name))!;
  }

  /**
   * Records that a project is removed (`project.removed`): its history, tasks and files stay, and
   * its name can be added again. Refused while one of its tasks isn't finished.
   */
  async removeProject(name: string): Promise<void> {
    this.creatorRef('remove a project');
    const prepared = this.prepareEvent(
      { type: REGISTRY_EVENTS.projectRemoved, body: { name }, project: name },
      false,
    );
    this.db.write(`remove project ${name}`, () => {
      this.projectInside(name);
      this.refuseOpenTasks(name);
      this.replayRegistry(this.insertRow(prepared));
    });
  }

  /** Refuses while a task of project `name` isn't finished, naming each. Inside a write. */
  private refuseOpenTasks(name: string): void {
    const finals = FINAL_TASK_STATES.map(() => '?').join(', ');
    const open = this.db
      .prepare(
        `SELECT id FROM tasks WHERE project = ? AND state NOT IN (${finals}) ORDER BY created_at, id`,
      )
      .all(name, ...FINAL_TASK_STATES)
      .map((raw) => String(raw.id));
    if (open.length > 0) {
      throw new RefusedError(
        `project ${name} has ${open.length === 1 ? 'a task' : `${open.length} tasks`} not finished: ${shortIds(open)}`,
        { fix: 'finish or stop them first' },
      );
    }
  }

  /** The project `name`, or a refusal naming the list. Inside a write. */
  private projectInside(name: string): ProjectRow {
    const raw = this.db.prepare('SELECT * FROM projects WHERE name = ?').get(name);
    if (!raw) {
      throw new RefusedError(`there's no project "${name}"`, {
        fix: `see the projects with \`${COMMAND} project list\``,
      });
    }
    return toProject(raw);
  }

  /** Refuses `folder` when a project other than `name` has exactly it. Inside a write. */
  private refuseFolderOfAnother(name: string, folder: string): void {
    const key = folderKey(folder);
    const other = this.db
      .prepare('SELECT name, path FROM projects WHERE name <> ?')
      .all(name)
      .find((raw) => typeof raw.path === 'string' && folderKey(raw.path) === key);
    if (other) {
      throw new RefusedError(`project ${String(other.name)} works in ${folder} already`, {
        fix: 'give another folder',
      });
    }
  }

  /**
   * Records a lesson written with `antctl lesson add` (FR-02.03, FR-02.04; P09 phase 1) as the
   * caller: a run (with its task, if any) or you. Its origin is the row's own, from the caller's
   * identity (ADR-0018); its project tag labels the row.
   */
  async addLesson(input: NewLesson): Promise<LessonRow> {
    const caller = this.caller;
    if (caller.kind !== 'run' && caller.kind !== 'local' && caller.kind !== 'owner') {
      throw new RefusedError(`the harness (${actorOf(caller)}) writes no lesson`);
    }
    const body: Record<string, unknown> = {
      id: input.id,
      path: input.path,
      person: input.person,
      title: input.title,
      status: input.status,
      ...(caller.kind === 'run'
        ? { run: caller.run, ...(caller.task === null ? {} : { task: caller.task }) }
        : {}),
      ...(input.project === undefined ? {} : { project: input.project }),
    };
    const prepared = this.prepareEvent(
      {
        type: LESSON_EVENTS.added,
        body,
        ...(input.project === undefined ? {} : { project: input.project }),
      },
      false,
    );
    this.db.write(`add lesson ${input.id}`, () => {
      if (this.db.prepare('SELECT 1 AS found FROM lessons WHERE id = ?').get(input.id)) {
        throw new AppError(`there's a lesson ${input.id} already`);
      }
      this.replayLesson(this.insertRow(prepared));
    });
    return (await this.lesson(input.id))!;
  }

  /** Records a refused `lesson` command (P09 phase 1), as `core`. */
  async recordLessonRefusal(body: Record<string, unknown>): Promise<HistoryRow> {
    return this.recordRefusal(LESSON_EVENTS.refused, body);
  }

  /**
   * Proposes a lesson for everyone (FR-02.07, ADR-0024 "Lesson proposals"; P09 point 0.6), as the
   * caller, in one transaction: a `lesson.proposed` row, then either its move into
   * `team/knowledge/` (`share`: its new file written by the caller already, a `lesson.shared` row)
   * or a request to `to`, raised by `core` on the proposer's behalf so the proposer's turn goes on.
   * Refused while a proposal of it is open.
   */
  async proposeLesson(input: {
    lesson: string;
    to?: 'you' | `person:${string}` | undefined;
    /** Why it goes where it goes, for the row. */
    route: string;
    question?: string;
    share?: LessonMove;
  }): Promise<{ request?: RequestRow }> {
    const caller = this.caller;
    if (caller.kind !== 'run' && caller.kind !== 'local' && caller.kind !== 'owner') {
      throw new RefusedError(`the harness (${actorOf(caller)}) proposes no lesson`);
    }
    if ((input.to === undefined) === (input.share === undefined)) {
      throw new AppError('a proposal either shares the lesson now or asks someone');
    }
    const lesson = await this.lesson(input.lesson);
    if (!lesson || lesson.goneAt !== null) {
      throw new AppError(`there's no lesson ${input.lesson} in your colony`);
    }
    const proposer = this.senderRef();
    let request: string | undefined;
    this.db.write(`propose lesson ${lesson.id}`, () => {
      const open = this.openProposalInside(lesson.id);
      if (open !== undefined) {
        throw new AppError(`lesson ${lesson.id} is proposed already: request ${open} is open`, {
          fix: 'wait for its answer',
        });
      }
      if (input.to !== undefined) {
        request = this.as(coreCaller()).raiseRequestInside({
          to: input.to,
          question: input.question ?? `lesson ${lesson.id} is proposed for everyone`,
          via: 'core',
          purpose: LESSON_PROPOSAL,
          lesson: {
            id: lesson.id,
            proposer,
            ...(caller.kind === 'run' ? { run: caller.run } : {}),
          },
        });
      }
      this.insertRow(
        this.prepareEvent(
          {
            type: LESSON_EVENTS.proposed,
            body: {
              id: lesson.id,
              path: lesson.path,
              person: lesson.person,
              route: input.route,
              ...(input.to === undefined ? {} : { to: input.to }),
              ...(request === undefined ? {} : { request }),
              ...this.runFields(),
            },
            project: lesson.project,
          },
          false,
        ),
      );
      if (input.share) {
        this.replayLesson(
          this.insertRow(
            this.prepareEvent(
              {
                type: LESSON_EVENTS.shared,
                body: {
                  id: lesson.id,
                  path: input.share.path,
                  moved_from: input.share.movedFrom,
                  shared_by: input.share.by,
                  ...this.runFields(),
                },
                project: lesson.project,
              },
              false,
            ),
          ),
        );
      }
    });
    return request === undefined ? {} : { request: (await this.request(request))! };
  }

  /** The open proposal of lesson `id`, if any: its request's id. */
  async openProposal(id: string): Promise<string | undefined> {
    return this.openProposalInside(id);
  }

  private openProposalInside(lesson: string): string | undefined {
    const raw = this.db
      .prepare(
        `SELECT r.id FROM requests r JOIN history h ON h.id = r.history_id
         WHERE r.state = 'open' AND json_extract(h.body, '$.purpose') = ?
           AND json_extract(h.body, '$.lesson') = ? LIMIT 1`,
      )
      .get(LESSON_PROPOSAL, lesson);
    return raw ? String(raw.id) : undefined;
  }

  /** Withdraws the open proposals of lesson `id` (FR-02.07): it was dropped, moved or reviewed first. Inside a write. */
  private withdrawProposalsInside(lesson: string, why: string): void {
    const open = this.openProposalInside(lesson);
    if (open !== undefined) this.withdrawRequestInside(open, why);
  }

  /**
   * Records what you did with a lesson or a knowledge file in `antctl review` (FR-02.10,
   * FR-03.23; P09 point 0.7): yours only. Keeping, editing or promoting sets it `reviewed`, a
   * promotion moves it (its new file written already), and any action withdraws its open proposal.
   * The file's own change is recorded by file history, as you.
   */
  async reviewLesson(input: {
    /** The lesson, when the file is one; a file with no valid header has none. */
    lesson?: string | undefined;
    path: string;
    action: ReviewAction;
    /** A promotion's new file and its layer (`knowledge`, `team` or `project:<p>`). */
    move?: LessonMove & { to: string };
    why?: string | undefined;
  }): Promise<HistoryRow> {
    this.onlyYou(`review ${input.action}`);
    const lesson = input.lesson === undefined ? undefined : await this.lesson(input.lesson);
    const prepared = this.prepareEvent(
      {
        type: LESSON_EVENTS.reviewed,
        body: {
          ...(lesson ? { id: lesson.id } : {}),
          path: input.path,
          action: input.action,
          by: 'you',
          ...(input.move
            ? { to: input.move.to, to_path: input.move.path, moved_from: input.move.movedFrom }
            : {}),
          ...(input.why === undefined ? {} : { why: input.why }),
        },
        project: lesson?.project ?? null,
      },
      false,
    );
    let row: HistoryRow | undefined;
    this.db.write(`review ${input.path}`, () => {
      row = this.insertRow(prepared);
      this.replayLesson(row);
      if (lesson) this.withdrawProposalsInside(lesson.id, `you chose ${input.action} in review`);
    });
    return row!;
  }

  /** The lesson with `id`, gone or not. */
  async lesson(id: string): Promise<LessonRow | undefined> {
    const raw = this.db.prepare('SELECT * FROM lessons WHERE id = ?').get(id);
    return raw ? toLesson(raw) : undefined;
  }

  /** The lesson whose file is `file` now (forward slashes, from your colony), if any. */
  async lessonAt(file: string): Promise<LessonRow | undefined> {
    const raw = this.db
      .prepare('SELECT * FROM lessons WHERE path = ? AND gone_at IS NULL ORDER BY added_at DESC')
      .get(file);
    return raw ? toLesson(raw) : undefined;
  }

  /** The lessons whose files are there, oldest first; one person's with `person`. */
  async lessons(filter: { person?: string } = {}): Promise<LessonRow[]> {
    const raws =
      filter.person === undefined
        ? this.db.prepare('SELECT * FROM lessons WHERE gone_at IS NULL ORDER BY added_at, id').all()
        : this.db
            .prepare(
              'SELECT * FROM lessons WHERE gone_at IS NULL AND person = ? ORDER BY added_at, id',
            )
            .all(filter.person);
    return raws.map(toLesson);
  }

  /**
   * The origin that counts for a lesson (ADR-0018 point 2, P09 point 0.4): `external` when the row
   * that recorded it was, or when any version of its file recorded since was written with origin
   * `external`, whatever its header says; otherwise its row's origin.
   */
  async lessonOrigin(lesson: LessonRow): Promise<Origin> {
    if (lesson.origin === 'external') return 'external';
    for (const file of await this.lessonPaths(lesson.id)) {
      if (await this.writtenExternal(file, lesson.addedAt)) return 'external';
    }
    return lesson.origin;
  }

  /** Every path lesson `id` has had (P09 phases 3, 4: a share or a promotion moves it), oldest first. */
  async lessonPaths(id: string): Promise<string[]> {
    const types = Object.values(LESSON_EVENTS);
    const paths: string[] = [];
    for (const raw of this.db
      .prepare(
        `SELECT body FROM history WHERE type IN (${types.map(() => '?').join(', ')})
           AND json_extract(body, '$.id') = ? ${CHAIN_ORDER}`,
      )
      .all(...types, id)) {
      const body = JSON.parse(String(raw.body)) as Record<string, unknown>;
      for (const key of ['moved_from', 'path', 'to_path']) {
        const file = body[key];
        if (typeof file === 'string' && !paths.includes(file)) paths.push(file);
      }
    }
    const now = (await this.lesson(id))?.path;
    if (now !== undefined && !paths.includes(now)) paths.push(now);
    return paths;
  }

  /**
   * True when a version of `file` recorded at or after `since` (all of them without it) was
   * written by a run that read outside content (ADR-0018, P09 point 0.4).
   */
  async writtenExternal(file: string, since?: string): Promise<boolean> {
    const found = this.db
      .prepare(
        `SELECT 1 AS found FROM history WHERE type = ? AND origin = 'external'
           AND json_extract(body, '$.path') = ? AND at >= ? LIMIT 1`,
      )
      .get(FILE_CHANGED, file, since ?? '');
    return found !== undefined;
  }

  /** Rebuilds the lessons cache from the lesson rows and file history (P09 phase 1). */
  async rebuildLessons(): Promise<void> {
    this.guardRun('rebuild the ledger');
    this.db.write('rebuild lessons', () => this.rebuildLessonsInside());
  }

  private rebuildLessonsInside(): void {
    this.db.sql.exec('DELETE FROM lessons;');
    const types = Object.values(LESSON_EVENTS);
    const rows = this.db
      .prepare(
        `SELECT * FROM history WHERE type IN (${types.map(() => '?').join(', ')}) ${CHAIN_ORDER}`,
      )
      .all(...types)
      .map(toRow);
    for (const row of rows) this.replayLesson(row);
    // A lesson whose file file history last saw deleted is gone.
    this.db.sql.exec(
      `UPDATE lessons SET gone_at = (SELECT updated_at FROM file_latest f WHERE f.path = lessons.path)
       WHERE EXISTS (SELECT 1 FROM file_latest f WHERE f.path = lessons.path AND f.hash IS NULL)`,
    );
  }

  /**
   * Keeps the lessons cache in step with file history (P09 phase 1): a lesson whose file is deleted
   * is gone; one whose file comes back (an undo) is there again, unless another lesson took the
   * path since. Inside a write.
   */
  private lessonFileChanged(file: string, kind: FileChangeKind, at: string): void {
    // A ledger opened with older migrations (a test's) has no lessons yet.
    if (!this.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE name = 'lessons'").get())
      return;
    if (kind === 'deleted') {
      // A lesson dropped before its proposal was answered: the proposal is withdrawn (FR-02.07).
      for (const raw of this.db
        .prepare('SELECT id FROM lessons WHERE path = ? AND gone_at IS NULL')
        .all(file)) {
        this.withdrawProposalsInside(String(raw.id), `its file ${file} was deleted`);
      }
      this.db
        .prepare('UPDATE lessons SET gone_at = ? WHERE path = ? AND gone_at IS NULL')
        .run(at, file);
      return;
    }
    if (kind !== 'created') return;
    if (
      this.db.prepare('SELECT 1 AS found FROM lessons WHERE path = ? AND gone_at IS NULL').get(file)
    )
      return;
    this.db
      .prepare(
        `UPDATE lessons SET gone_at = NULL WHERE id = (
           SELECT id FROM lessons WHERE path = ? ORDER BY added_at DESC LIMIT 1)`,
      )
      .run(file);
  }

  /** Applies one lesson row to the cache. Inside a write. */
  private replayLesson(row: HistoryRow): void {
    const body = row.body as Record<string, unknown>;
    const text = (key: string): string | null =>
      typeof body[key] === 'string' ? (body[key] as string) : null;
    // A share or a promotion moves it; keeping, editing or promoting reviews it (P09 phases 3, 4).
    if (row.type === LESSON_EVENTS.shared || row.type === LESSON_EVENTS.reviewed) {
      const id = text('id');
      if (id === null) return;
      const moved = row.type === LESSON_EVENTS.shared ? text('path') : text('to_path');
      if (moved !== null) {
        this.db.prepare('UPDATE lessons SET path = ? WHERE id = ?').run(moved, id);
      }
      if (row.type === LESSON_EVENTS.reviewed && text('action') !== 'drop') {
        this.db.prepare("UPDATE lessons SET status = 'reviewed' WHERE id = ?").run(id);
      }
      return;
    }
    if (row.type !== LESSON_EVENTS.added) return;
    const id = text('id');
    const file = text('path');
    const person = text('person');
    if (id === null || file === null || person === null) return;
    // A file holds one lesson: an earlier one at its path was deleted before.
    this.db
      .prepare('UPDATE lessons SET gone_at = ? WHERE path = ? AND gone_at IS NULL AND id != ?')
      .run(writtenAt(row), file, id);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO lessons (id, path, person, status, origin, project, task, run, title, added_at, gone_at, history_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        file,
        person,
        text('status') === 'reviewed' ? 'reviewed' : 'unreviewed',
        row.origin,
        text('project') ?? row.project,
        text('task'),
        text('run'),
        text('title') ?? '',
        writtenAt(row),
        row.id,
      );
  }

  /** The person or process named `name`, retired or not. */
  async agent(name: string): Promise<AgentRow | undefined> {
    return this.agentInside(name);
  }

  /** Every person and process ever created, oldest first. */
  async agents(): Promise<AgentRow[]> {
    return this.db.prepare('SELECT * FROM agents ORDER BY created_at, name').all().map(toAgent);
  }

  async project(name: string): Promise<ProjectRow | undefined> {
    const raw = this.db.prepare('SELECT * FROM projects WHERE name = ?').get(name);
    return raw ? toProject(raw) : undefined;
  }

  /** Every project added, oldest first. */
  async projects(): Promise<ProjectRow[]> {
    return this.db.prepare('SELECT * FROM projects ORDER BY added_at, name').all().map(toProject);
  }

  /** Who created the person or process `name`: an agent, or you; undefined when there's none. */
  async creator(name: string): Promise<CreatorRef | undefined> {
    return this.agentInside(name)?.creator;
  }

  /**
   * Everything below `name` in the creation tree (FR-03.15): what it created, directly or through
   * its creations, retired ones included, nearest first.
   */
  async creationTree(name: string): Promise<AgentRow[]> {
    const root = this.agentInside(name);
    if (!root) return [];
    const below: AgentRow[] = [];
    const queue = [root.ref];
    const seen = new Set<string>(queue);
    const children = this.db.prepare(
      'SELECT * FROM agents WHERE creator = ? ORDER BY created_at, name',
    );
    while (queue.length > 0) {
      for (const child of children.all(queue.shift()!).map(toAgent)) {
        if (seen.has(child.ref)) continue;
        seen.add(child.ref);
        below.push(child);
        queue.push(child.ref);
      }
    }
    return below;
  }

  /** True when a person or process ever had `name`, a retired one included (FR-14.12). */
  async nameUsed(name: string): Promise<boolean> {
    return this.agentInside(name) !== undefined;
  }

  /**
   * The limit rows about `targets` (`person:<name>`, `process:<name>`, `project:<name>`), in chain
   * order, each checked against its digest and its link to the row before it (FR-12.14, P05 point
   * 0.9): never from a cache. A row that fails stops the command, naming it.
   */
  async limitRows(targets: readonly string[]): Promise<HistoryRow[]> {
    return this.checkedRows(
      'limit',
      [LIMIT_EVENTS.set, LIMIT_EVENTS.removed, LIMIT_EVENTS.passed],
      'target',
      targets,
    );
  }

  /**
   * The grant rows about `agents` (`person:<name>`, `process:<name>`), in chain order, each
   * checked as a limit row is (FR-12.14, P05 point 0.9).
   */
  async grantRows(agents: readonly string[]): Promise<HistoryRow[]> {
    return this.checkedRows(
      'grant',
      [GRANT_EVENTS.given, GRANT_EVENTS.revoked, GRANT_EVENTS.passed],
      'agent',
      agents,
    );
  }

  /** The rows of `types` whose body's `field` is one of `values`, each checked on its own. */
  private checkedRows(
    what: string,
    types: readonly string[],
    field: string,
    values: readonly string[],
  ): HistoryRow[] {
    if (values.length === 0) return [];
    const raws = this.db
      .prepare(
        `SELECT * FROM history WHERE type IN (${types.map(() => '?').join(', ')})
         AND json_extract(body, '$.${field}') IN (SELECT value FROM json_each(?)) ${CHAIN_ORDER}`,
      )
      // One JSON value, so their number meets no limit on a statement's variables.
      .all(...types, JSON.stringify(values));
    const before = this.db.prepare('SELECT hash FROM history WHERE machine = ? AND seq = ?');
    for (const raw of raws) {
      const seq = Number(raw.seq);
      const machine = String(raw.machine);
      const previous =
        seq === 1 ? GENESIS_HASH : (before.get(machine, seq - 1)?.hash as string | undefined);
      const row: RawRow = [
        seq,
        String(raw.id),
        String(raw.type),
        String(raw.at),
        String(raw.actor),
        String(raw.origin),
        raw.project === null ? null : String(raw.project),
        String(raw.body),
        String(raw.digest),
        String(raw.hash),
      ];
      const problem =
        previous === undefined
          ? 'missing'
          : checkPage({ machine, rows: [row], expected: seq, previousHash: previous })[0]?.kind;
      if (problem !== undefined) {
        throw new AppError(
          `the ledger's ${what} row #${seq} (${row[1]}, ${row[2]}) ${ROW_PROBLEMS[problem]}, so the ${what}s it holds can't be trusted`,
          { fix: `run \`${COMMAND} ledger verify\` to see what changed` },
        );
      }
    }
    return raws.map(toRow);
  }

  /** The flags you set for `tool`; undefined when you never set them, or reset them. */
  async toolFlags(tool: string): Promise<string[] | undefined> {
    return this.toolFlagsOf([tool]).get(tool);
  }

  /** The flags you set, by tool; a tool that goes by its adapter's own isn't listed. */
  async allToolFlags(): Promise<Map<string, string[]>> {
    const types = [...TOOL_FLAG_TYPES];
    const tools = this.db
      .prepare(
        `SELECT DISTINCT json_extract(body, '$.tool') AS tool FROM history
         WHERE type IN (${types.map(() => '?').join(', ')})`,
      )
      .all(...types)
      .map((raw) => String(raw.tool));
    return this.toolFlagsOf(tools);
  }

  /** Worked out from the checked rows on every read, as limits are: never from a cache. */
  private toolFlagsOf(tools: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const row of this.checkedRows('tool flag', [...TOOL_FLAG_TYPES], 'tool', tools)) {
      const { tool, flags } = row.body as { tool: string; flags?: string[] };
      if (row.type === TOOL_FLAG_EVENTS.set && Array.isArray(flags)) out.set(tool, flags);
      else out.delete(tool);
    }
    return out;
  }

  /**
   * Sets the flags of `tool`, or with undefined goes back to its adapter's own. Only you, after
   * the typed confirmation: not `local`, not a run, not a session acting for you.
   */
  async setToolFlags(tool: string, flags: string[] | undefined): Promise<HistoryRow> {
    const caller = this.caller;
    if (!isIssuedCaller(caller) || caller.kind !== 'owner' || caller.through !== undefined) {
      throw new RefusedError("only you change an agent tool's flags, typing a code to confirm", {
        fix: `run \`${COMMAND} lane flags\` yourself, in your own terminal`,
      });
    }
    if (typeof tool !== 'string' || tool === '') {
      throw new AppError(`bad tool name ${JSON.stringify(tool)}`);
    }
    const bad = (flag: unknown) => typeof flag !== 'string' || flag === '' || /[\r\n]/.test(flag);
    if (flags !== undefined && (!Array.isArray(flags) || flags.some(bad))) {
      throw new AppError(`bad flags ${JSON.stringify(flags)}`);
    }
    const type = flags === undefined ? TOOL_FLAG_EVENTS.reset : TOOL_FLAG_EVENTS.set;
    const prepared = this.prepareEvent(
      { type, body: flags === undefined ? { tool } : { tool, flags: [...flags] } },
      false,
    );
    // A redacted flag would be stored, and passed to the tool, as something else.
    if (prepared.redactions.length > 0) {
      throw new RefusedError("a flag looks like a secret, which isn't stored", {
        fix: 'leave the secret out of the flags',
      });
    }
    return this.db.write(`record ${type} ${tool}`, () => this.insertRow(prepared));
  }

  /**
   * Writes a limit change and the rows that follow from it in one transaction, as the caller: the
   * first row, then `rest(firstId)` (a tightening's cascade, each with `via` the first row's id).
   */
  async writeLimits(
    first: HistoryEvent,
    rest: (firstId: string) => HistoryEvent[] = () => [],
  ): Promise<HistoryRow[]> {
    this.checkLimitEvent(first);
    const prepared = this.prepareEvent(first, false);
    return this.db.write(`write ${first.type}`, () => {
      const row = this.insertRow(prepared);
      const rows = [row];
      for (const event of rest(row.id)) {
        this.checkLimitEvent(event);
        rows.push(this.insertRow(this.prepareEvent(event, false)));
      }
      return rows;
    });
  }

  /** Records a refused limit change or creation (FR-03.05, FR-03.12, FR-03.14), as `core`. */
  async recordLimitRefusal(body: Record<string, unknown>): Promise<HistoryRow> {
    return this.recordRefusal(LIMIT_EVENTS.refused, body);
  }

  /** Records a refused grant, revoke or creation (FR-03.19, FR-07.05, FR-05.12), as `core`. */
  async recordGrantRefusal(body: Record<string, unknown>): Promise<HistoryRow> {
    return this.recordRefusal(GRANT_EVENTS.refused, body);
  }

  /**
   * Writes grants given or taken back in one transaction, as the caller: you, the `owner` after
   * your typed confirmation, or a run of an agent.
   */
  /**
   * Records that a credential's value was stored (FR-07.04, P08 point 0.6): you, from your own
   * terminal, are the only one who types one; the row holds its name, store and variable.
   */
  async recordCredentialSet(body: {
    name: string;
    store: string;
    env: string;
    encoding?: string | undefined;
  }): Promise<HistoryRow> {
    if (this.caller.kind !== 'local' && this.caller.kind !== 'owner') {
      throw new RefusedError(`only you store a credential's value, not ${actorOf(this.caller)}`);
    }
    const prepared = this.prepareEvent(
      {
        type: CREDENTIAL_EVENTS.set,
        body: {
          name: body.name,
          store: body.store,
          env: body.env,
          ...(body.encoding ? { encoding: body.encoding } : {}),
        },
      },
      false,
    );
    return this.db.write(`record credential ${body.name}`, () => this.insertRow(prepared));
  }

  async writeGrants(events: readonly HistoryEvent[]): Promise<HistoryRow[]> {
    const prepared = events.map((event) => {
      if (event.type !== GRANT_EVENTS.given && event.type !== GRANT_EVENTS.revoked) {
        throw new AppError(`${event.type} isn't a grant given or taken back`);
      }
      if (
        this.caller.kind !== 'local' &&
        this.caller.kind !== 'owner' &&
        this.caller.kind !== 'run'
      ) {
        throw new RefusedError(`the harness (${actorOf(this.caller)}) gives no grant on its own`);
      }
      return this.prepareEvent(event, false);
    });
    return this.db.write('write grants', () => prepared.map((one) => this.insertRow(one)));
  }

  /**
   * Writes what a retire hands over (P05 point 0.13), as `core` in one transaction: limits and
   * grants passing to a new setter or giver, and `as` grants that end with the person.
   */
  async writeHandOver(events: readonly HistoryEvent[]): Promise<HistoryRow[]> {
    const allowed: readonly string[] = [
      LIMIT_EVENTS.passed,
      GRANT_EVENTS.passed,
      GRANT_EVENTS.revoked,
    ];
    const prepared = events.map((event) => {
      if (!allowed.includes(event.type)) throw new AppError(`${event.type} isn't a hand-over`);
      return this.prepareEvent(event, false, coreCaller());
    });
    return this.db.write('hand over', () => prepared.map((one) => this.insertRow(one)));
  }

  private async recordRefusal(type: string, body: Record<string, unknown>): Promise<HistoryRow> {
    const caller = this.caller;
    const prepared = this.prepareEvent(
      {
        type,
        body: {
          by: actorOf(caller),
          ...(caller.kind === 'run'
            ? { run: caller.run, ...(caller.task === null ? {} : { task: caller.task }) }
            : {}),
          ...body,
        },
      },
      false,
      coreCaller(),
    );
    return this.db.write(`record ${type}`, () => this.insertRow(prepared));
  }

  /** Records a readable copy that differs from the ledger (FR-03.04), as `core`. */
  async recordMismatch(body: Record<string, unknown>): Promise<HistoryRow> {
    const prepared = this.prepareEvent({ type: LIMIT_EVENTS.mismatch, body }, false, coreCaller());
    return this.db.write('record mismatch', () => this.insertRow(prepared));
  }

  /**
   * Records a part that isn't loaded (FR-04.20, FR-04.21), as `core`, unless the same refusal of
   * the same version of it (`body.part`, `body.why`, `body.version`) is recorded already, so
   * loading it again doesn't repeat the row. Returns the row when it wrote one.
   */
  /**
   * Switches a part off (FR-04.16, ADR-0010 point 8), as the harness: a `mod.rolled-back` row and an
   * alert for its maker (an agent, woken by it, or you). Once per version of the part's files.
   */
  async recordRollback(
    body: Record<string, unknown>,
    to: Recipient,
  ): Promise<HistoryRow | undefined> {
    const prepared = this.prepareEvent({ type: MOD_EVENTS.rolledBack, body }, false, coreCaller());
    return this.db.write('record a part switched off', () => {
      const same = this.db
        .prepare(
          `SELECT id FROM history WHERE type = ? AND json_extract(body, '$.part') = ?
             AND json_extract(body, '$.version') = ? LIMIT 1`,
        )
        .get(MOD_EVENTS.rolledBack, String(body.part), String(body.version));
      if (same) return undefined;
      const row = this.insertRow(prepared);
      this.itemInside({ to, kind: 'alert', about: row, from: 'core', goal: null, task: null });
      return row;
    });
  }

  /**
   * Writes an `app.version` row (FR-04.10, FR-16.06, ADR-0010 point 10), as the harness, when the
   * latest one is still `previous` (none: undefined), so two commands opening the ledger at once
   * write one; with `notify`, one notice in your inbox about it, in the same write. Returns the row
   * when it wrote one.
   */
  async recordAppVersion(
    body: Record<string, unknown>,
    previous: string | undefined,
    notify: boolean,
  ): Promise<HistoryRow | undefined> {
    const core = this.as(coreCaller());
    const prepared = core.prepareEvent({ type: APP_EVENTS.version, body }, false);
    return this.db.write('record the app version', () => {
      const latest = this.db
        .prepare(
          'SELECT id FROM history WHERE type = ? ORDER BY at DESC, machine DESC, seq DESC LIMIT 1',
        )
        .get(APP_EVENTS.version);
      if ((latest === undefined ? undefined : String(latest.id)) !== previous) return undefined;
      const row = core.insertRow(prepared);
      if (notify) {
        core.itemInside({
          to: 'you',
          kind: 'notice',
          about: row,
          from: 'core',
          goal: null,
          task: null,
        });
      }
      return row;
    });
  }

  /** The latest `mod.rolled-back` row of the part at `part` (its folder from yours), if any. */
  async rolledBack(part: string): Promise<HistoryRow | undefined> {
    const raw = this.db
      .prepare(
        `SELECT * FROM history WHERE type = ? AND json_extract(body, '$.part') = ?
         ORDER BY at DESC, seq DESC LIMIT 1`,
      )
      .get(MOD_EVENTS.rolledBack, part);
    return raw ? toRow(raw) : undefined;
  }

  /** Every bookkeeping cursor whose name starts with `prefix`, by name. */
  async cursorsWithPrefix(prefix: string): Promise<Map<string, string>> {
    return new Map(
      this.db
        .prepare('SELECT name, position FROM cursors WHERE substr(name, 1, ?) = ? ORDER BY name')
        .all(prefix.length, prefix)
        .map((raw) => [String(raw.name), String(raw.position)]),
    );
  }

  async recordModRefusal(body: Record<string, unknown>): Promise<HistoryRow | undefined> {
    const prepared = this.prepareEvent({ type: MOD_EVENTS.refused, body }, false, coreCaller());
    return this.db.write('record mod refusal', () => {
      const same = this.db
        .prepare(
          `SELECT id FROM history WHERE type = ? AND json_extract(body, '$.part') = ?
             AND json_extract(body, '$.why') = ? AND json_extract(body, '$.version') = ? LIMIT 1`,
        )
        .get(MOD_EVENTS.refused, String(body.part), String(body.why), String(body.version));
      return same ? undefined : this.insertRow(prepared);
    });
  }

  private checkLimitEvent(event: HistoryEvent): void {
    if (event.type !== LIMIT_EVENTS.set && event.type !== LIMIT_EVENTS.removed) {
      throw new AppError(`${event.type} isn't a limit change`);
    }
    if (
      this.caller.kind !== 'local' &&
      this.caller.kind !== 'owner' &&
      this.caller.kind !== 'run'
    ) {
      throw new RefusedError(`the harness (${actorOf(this.caller)}) changes no limit on its own`);
    }
  }

  /** Rebuilds the agent and project caches from history. */
  async rebuildRegistry(): Promise<void> {
    this.guardRun('rebuild the ledger');
    this.db.write('rebuild agents and projects', () => this.rebuildRegistryInside());
  }

  private rebuildRegistryInside(): void {
    this.db.sql.exec('DELETE FROM agents; DELETE FROM projects;');
    const types = Object.values(REGISTRY_EVENTS);
    const rows = this.db
      .prepare(
        `SELECT * FROM history WHERE type IN (${types.map(() => '?').join(', ')}) ${CHAIN_ORDER}`,
      )
      .all(...types)
      .map(toRow);
    for (const row of rows) this.replayRegistry(row);
  }

  /** Applies one registry row to the agent and project caches. Inside a write. */
  private replayRegistry(row: HistoryRow): void {
    const body = row.body as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name : null;
    if (name === null) return;
    const creator = typeof body.creator === 'string' ? body.creator : 'you';
    // A restore's copy keeps the original's actor and time (P05 point 0.12).
    const original = restoredFrom(row);
    const actor = original?.actor ?? row.actor;
    const at = original?.at ?? row.at;
    switch (row.type) {
      case REGISTRY_EVENTS.personCreated:
      case REGISTRY_EVENTS.processCreated:
        this.db
          .prepare(
            `INSERT OR REPLACE INTO agents (name, kind, creator, actor, created_at, retired_at, retired_by, history_id)
             VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
          )
          .run(
            name,
            row.type === REGISTRY_EVENTS.personCreated ? 'person' : 'process',
            creator,
            actor,
            at,
            row.id,
          );
        break;
      case REGISTRY_EVENTS.personRetired:
      case REGISTRY_EVENTS.processRetired:
        this.db
          .prepare('UPDATE agents SET retired_at = ?, retired_by = ? WHERE name = ?')
          .run(at, actor, name);
        break;
      case REGISTRY_EVENTS.projectAdded:
        this.db
          .prepare(
            `INSERT OR REPLACE INTO projects (name, path, creator, actor, added_at, history_id)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(name, typeof body.path === 'string' ? body.path : null, creator, actor, at, row.id);
        break;
      case REGISTRY_EVENTS.projectChanged:
        if (typeof body.path === 'string') {
          this.db.prepare('UPDATE projects SET path = ? WHERE name = ?').run(body.path, name);
        }
        break;
      case REGISTRY_EVENTS.projectRemoved:
        this.db.prepare('DELETE FROM projects WHERE name = ?').run(name);
        break;
    }
  }

  private agentInside(name: string): AgentRow | undefined {
    const raw = this.db.prepare('SELECT * FROM agents WHERE name = ?').get(name);
    return raw ? toAgent(raw) : undefined;
  }

  /**
   * Who the caller creates as: you from outside every run (a `desk` included), or the calling
   * run's person or process. A run acting for neither (a test task, a bare lane) creates nothing.
   */
  private creatorRef(what: string): CreatorRef {
    const caller = this.caller;
    if (caller.kind === 'local') return 'you';
    if (caller.kind === 'run') {
      const agent = caller.agent === null ? undefined : parseAgentRef(caller.agent);
      if (agent) return agentRef(agent.kind, agent.name);
      this.refuseRun({ attempted: what }, `a ${caller.runKind} run acts for no person or process`);
    }
    throw new RefusedError(`the harness (${actorOf(caller)}) can't ${what}`);
  }

  // ---------------------------------------------------------------------------------------------
  // Flows (P26, core-design section 5). History rows are the truth: each cache row is written in
  // the same transaction as its `flow.*` row. A flow run is a goal in flow mode; an entry is a task
  // (kind `<flow>/<step>`, assigner `flow:<run>`), never reopened; a turn is a run.
  //
  // Where an entry's answer is written (always in the transaction of the task's move), by how its
  // run ended (`endRun` -> `flowRunEndedInside`, or `moveInside` -> `flowTaskMovedInside` for a move
  // outside a run's end):
  //
  //   report, done (also P20's recovery from a stored report)   the report's answer (`reports.answer`)
  //   report, done, an output waiting for an outcome            task `in-review`: no answer yet; the
  //                                                             answer is written when it leaves: to
  //                                                             `done`, the report's answer, else an error
  //   report, blocked                                           task running -> blocked -> dropped, the
  //                                                             answer `blocked` (source `reserved`);
  //                                                             the run holds unless `next.blocked`
  //   report, needs-decision; waiting                           no answer: the entry waits for `decide`
  //   a `command` run's exit                                    the step's `exit` map (source `exit`)
  //   failed or partial report; stuck, refused, finished        an error: `on_error` (retry = the same
  //                                                             task queued again; else the answer is
  //                                                             written and the task is `failed`)
  //   stopped by `antctl stop <task>`, running or waiting       no error, no retry: the answer
  //   to start                                                  `stopped` (source `move`), the task
  //                                                             `dropped`, the run holds
  //   interrupted, out-of-quota, adapter-failure, revoked;      not an answer: the task goes on under
  //   stopped by `stop --all`                                   the existing rules (queued again);
  //                                                             when they give it to its assigner
  //                                                             (`awaiting-assigner`), an error
  //   cancelled; a task moved from outside a run's end          source `move`: done -> the report's
  //                                                             answer; failed, dropped, awaiting-
  //                                                             assigner -> an error; cancelled -> the
  //                                                             run holds
  //   a timeout                                                 the live run was stopped first, then
  //                                                             `timeoutEntry` writes the answer
  //                                                             (source `timeout`) and moves on
  //
  // A later answer for an entry is recorded `late` and ignored. `advance` is `flowAnswerInside`: it
  // asks the pure engine for the move and applies it in the same transaction.
  // ---------------------------------------------------------------------------------------------

  /** The flow module (parser and checker), loaded for a start or while a flow run is live. */
  private async loadFlowModule(): Promise<typeof import('../flows/version.js')> {
    flowVersionModule ??= await import('../flows/version.js');
    return flowVersionModule;
  }

  /** Loads the flow module when a flow run is live, so a transaction may use it (ordinary commands skip it). */
  private async flowReady(): Promise<void> {
    if (flowVersionModule !== undefined) return;
    const live = this.db
      .prepare("SELECT 1 AS found FROM flow_runs WHERE state <> 'ended' LIMIT 1")
      .get();
    if (live) await this.loadFlowModule();
  }

  /** Who a flow command is for: you, the flow's starter, or the harness; anyone else is refused. */
  private checkFlowCaller(run: FlowRunRow, command: string): void {
    const by = this.callerRef();
    if (this.caller.kind === 'core' || by === 'you' || by === run.startedBy) return;
    this.refuseCommand(
      command,
      `only you or the flow's starter (${run.startedBy}) can ${command} on flow run ${run.id}`,
    );
  }

  /**
   * Records a flow's version (core-design section 5): the file's text under its hash, once per
   * (flow, hash). `recorded` is false when it was there already.
   */
  async recordFlowVersion(
    flow: string,
    hash: string,
    source: string,
    valid = true,
    /** Where the flow came from, e.g. `setups/<name>@<version>`; kept only when given. */
    from?: string,
  ): Promise<{ hash: string; recorded: boolean }> {
    const recorded = this.db.write(`record flow version ${flow}`, () =>
      this.flowVersionInside(flow, hash, source, valid, from),
    );
    return { hash, recorded };
  }

  /** Writes a `flow.version` row unless that (flow, hash) is recorded. Inside a write. */
  private flowVersionInside(
    flow: string,
    hash: string,
    source: string,
    valid: boolean,
    from?: string,
  ): boolean {
    const there = this.db
      .prepare('SELECT 1 AS found FROM flow_versions WHERE flow = ? AND hash = ?')
      .get(flow, hash);
    if (there) return false;
    const body = { flow, hash, source, valid, ...(from === undefined ? {} : { from }) };
    this.flowRowInside(FLOW_EVENTS.version, body, null, this.caller);
    return true;
  }

  /**
   * Starts a flow run (P26 point 3), in one transaction: the version (recorded if new, the run
   * pinned to it), the goal in flow mode, the flow run and its first entry with its task, from the
   * engine's first move. `project` is already resolved by the caller; it goes on the goal and every
   * entry task. A flow with no first step holds or ends at once.
   */
  async startFlow(input: {
    flow: string;
    source: string;
    input?: string | undefined;
    inputKind?: 'text' | 'file' | undefined;
    startedBy?: CreatorRef | undefined;
    project?: string | null | undefined;
    /** False when the checker found errors in the version being recorded (`flow start --force`). */
    valid?: boolean | undefined;
    /** The main session it is started from, when it comes from outside every run (P40 point 7). */
    session?: string | undefined;
    /** The folder as the run found it, for `changes` without a worktree (P42 point 7). */
    changesBase?: { commit: string; files: string[] } | undefined;
    /** Set for a script (P74): what its run was started with. */
    script?: ScriptOptions | undefined;
    /** The entry of another run this one is a part of: its end is that step's. */
    parentEntry?: string | undefined;
    fromTask?: string | undefined;
  }): Promise<{ run: FlowRunRow; entry: FlowEntryRow | undefined; task: TaskRow | undefined }> {
    const mod = await this.loadFlowModule();
    const hash = mod.flowVersionHash(input.source);
    const snapshot =
      input.script === undefined ? mod.snapshotOf(input.source, input.flow) : undefined;
    const startedBy: CreatorRef =
      this.caller.kind === 'core' ? (input.startedBy ?? 'you') : this.creatorRef('start a flow');
    const project = input.project ?? null;
    const text = input.input ?? '';
    const run = uuidv7();
    const goal = uuidv7();
    const first = snapshot === undefined ? undefined : firstMove(snapshot);
    // Where the run hangs (P40 point 7): under the task whose run starts it, else the main session.
    const fromTask =
      input.fromTask ??
      (this.caller.kind === 'run' && this.caller.task !== null ? this.caller.task : undefined);
    if (snapshot !== undefined) flowSnapshots.set(`${input.flow}\n${hash}`, snapshot);
    this.db.write(`start flow ${input.flow}`, () => {
      // Its step was dropped or its flow stopped just now: a part nobody waits for doesn't start.
      if (
        input.parentEntry !== undefined &&
        !this.db
          .prepare(
            `SELECT 1 AS found FROM flow_entries e JOIN flow_runs r ON r.id = e.run
             LEFT JOIN flow_answers a ON a.entry = e.id
             WHERE e.id = ? AND r.state <> 'ended' AND a.entry IS NULL`,
          )
          .get(input.parentEntry)
      ) {
        throw new RefusedError(`the step that flow ${input.flow} is a part for is over`);
      }
      if (
        project !== null &&
        !this.db.prepare('SELECT 1 AS found FROM projects WHERE name = ?').get(project)
      ) {
        throw new RefusedError(`there's no project "${project}"`, {
          fix: `add it with \`${COMMAND} project add ${project}\``,
        });
      }
      this.flowVersionInside(input.flow, hash, input.source, input.valid ?? true);
      const summary = text.trim().split('\n')[0]!.slice(0, 100);
      const goalRow = this.insertRow(
        this.prepareEvent(
          {
            type: GOAL_EVENTS.created,
            body: {
              goal,
              text: summary === '' ? `flow ${input.flow}` : `flow ${input.flow}: ${summary}`,
              project,
              priority: 'normal',
              planner: startedBy,
              creator: startedBy,
              flow: run,
            },
            project,
          },
          false,
        ),
      );
      this.replayWork(goalRow);
      this.flowRowInside(
        FLOW_EVENTS.started,
        {
          run,
          goal,
          flow: input.flow,
          version: hash,
          input: text,
          input_kind: input.inputKind ?? 'text',
          started_by: startedBy,
          state: 'running',
          ...(input.script === undefined ? {} : { driver: 'script', options: input.script }),
          ...(input.parentEntry === undefined ? {} : { parent_entry: input.parentEntry }),
          ...(input.changesBase === undefined ? {} : { changes_base: input.changesBase }),
          ...(fromTask === undefined
            ? input.session === undefined
              ? {}
              : { session: input.session }
            : { from_task: fromTask }),
        },
        project,
        this.caller,
      );
      // A script's first steps are its first calls: the background helper runs it (P74).
      if (snapshot === undefined || first === undefined) return;
      const started = this.flowRunInside(run)!;
      this.flowApplyMoveInside(started, snapshot, undefined, first, 'the flow has no first step');
    });
    const entry = (await this.flowEntries(run))[0];
    return {
      run: (await this.flowRun(run))!,
      entry,
      task: entry ? await this.task(entry.task) : undefined,
    };
  }

  /** A flow run by its id, or by the unique end of it (6 characters or more). */
  async flowRun(ref: string): Promise<FlowRunRow | undefined> {
    const exact = this.flowRunInside(ref);
    if (exact || ref.length < 6 || !/^[0-9a-f-]+$/.test(ref)) return exact;
    const ends = this.db
      .prepare('SELECT * FROM flow_runs WHERE substr(id, -?) = ? LIMIT 2')
      .all(ref.length, ref);
    return ends.length === 1 ? toFlowRun(ends[0]!) : undefined;
  }

  /** Flow runs, newest first, by state or flow. */
  async flowRuns(filter: { state?: FlowState; flow?: string } = {}): Promise<FlowRunRow[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.state !== undefined) {
      where.push('state = ?');
      params.push(filter.state);
    }
    if (filter.flow !== undefined) {
      where.push('flow = ?');
      params.push(filter.flow);
    }
    return this.db
      .prepare(
        `SELECT * FROM flow_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, id DESC`,
      )
      .all(...params)
      .map(toFlowRun);
  }

  private flowRunInside(id: string): FlowRunRow | undefined {
    const raw = this.db.prepare('SELECT * FROM flow_runs WHERE id = ?').get(id);
    return raw ? toFlowRun(raw) : undefined;
  }

  /** A flow run's entries, in the order they were made, each with its answer. */
  async flowEntries(run: string): Promise<FlowEntryRow[]> {
    return this.db
      .prepare(
        `SELECT e.*, a.answer, a.source, a.at AS answered_at, a.late,
                json_extract(h.body, '$.implied') AS implied FROM flow_entries e
         LEFT JOIN flow_answers a ON a.entry = e.id
         LEFT JOIN history h ON h.id = a.history_id WHERE e.run = ? ORDER BY e.seq`,
      )
      .all(run)
      .map(toFlowEntry);
  }

  /** The note you gave with the answer that led to this entry; none when a step for you didn't. */
  async flowNote(entry: FlowEntryRow, flow: FlowSnapshot): Promise<string | undefined> {
    const raw = this.db
      .prepare(
        `SELECT e.step, a.raw FROM flow_entries e JOIN flow_answers a ON a.entry = e.id
         WHERE e.id = ? AND a.source = 'report'`,
      )
      .get(entry.fromEntry);
    const from = flow.steps.find((one) => one.id === String(raw?.step));
    const note = String(raw?.raw ?? '');
    return from?.actor.kind === 'you' && note !== '' ? note : undefined;
  }

  /** One entry by its id. */
  async flowEntry(id: string): Promise<FlowEntryRow | undefined> {
    const raw = this.db
      .prepare(
        `SELECT e.*, a.answer, a.source, a.at AS answered_at, a.late,
                json_extract(h.body, '$.implied') AS implied FROM flow_entries e
         LEFT JOIN flow_answers a ON a.entry = e.id
         LEFT JOIN history h ON h.id = a.history_id WHERE e.id = ?`,
      )
      .get(id);
    return raw ? toFlowEntry(raw) : undefined;
  }

  /** The entry a task is the task of, if it is a flow's entry task. */
  async flowEntryOfTask(task: string): Promise<FlowEntryRow | undefined> {
    const raw = this.db
      .prepare("SELECT flow_entry FROM tasks WHERE id = ? AND flow_entry <> ''")
      .get(task);
    return raw ? this.flowEntry(String(raw.flow_entry)) : undefined;
  }

  /**
   * A flow run's outputs in the order written (by `seq`); `name` only that name's, `latest` only
   * the last of each name.
   */
  async flowOutputs(
    run: string,
    options: { name?: string; latest?: boolean } = {},
  ): Promise<FlowOutputRow[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM flow_outputs WHERE run = ? ${options.name === undefined ? '' : 'AND name = ?'} ORDER BY seq`,
      )
      .all(...(options.name === undefined ? [run] : [run, options.name]))
      .map(toFlowOutput);
    if (!options.latest) return rows;
    const latest = new Map<string, FlowOutputRow>();
    for (const row of rows) latest.set(row.name, row);
    return [...latest.values()];
  }

  /** A flow run's cost so far. */
  async flowCost(run: string): Promise<FlowCostRow> {
    await this.loadFlowModule();
    const raw = this.db.prepare('SELECT * FROM flow_cost WHERE run = ?').get(run);
    return raw
      ? {
          run,
          money: Number(raw.money),
          // Counted from the usage rows each time, with the flows that are parts of the run.
          tokens: this.flowTokensInside(run),
          quota: Number(raw.quota),
          warned: Number(raw.warned) === 1,
        }
      : { run, money: 0, tokens: 0, quota: 0, warned: false };
  }

  /** A flow's recorded version by its hash. */
  async flowVersion(flow: string, hash: string): Promise<FlowVersionRow | undefined> {
    const raw = this.db
      .prepare('SELECT * FROM flow_versions WHERE flow = ? AND hash = ?')
      .get(flow, hash);
    return raw ? toFlowVersion(raw) : undefined;
  }

  /** A flow's latest recorded version (by `seq`). */
  async latestFlowVersion(flow: string): Promise<FlowVersionRow | undefined> {
    const raw = this.db
      .prepare('SELECT * FROM flow_versions WHERE flow = ? ORDER BY seq DESC LIMIT 1')
      .get(flow);
    return raw ? toFlowVersion(raw) : undefined;
  }

  /** The snapshot a flow run is pinned to, for the runtime (the brief, the step's tools and answers). */
  async flowSnapshot(run: string): Promise<FlowSnapshot> {
    await this.loadFlowModule();
    const row = this.flowRunInside(run);
    if (!row) throw new AppError(`there's no flow run ${run}`);
    return this.flowSnapshotInside(row);
  }

  /**
   * The worktree a flow run's next entry task takes over (P26 point 3, one branch per flow run): the
   * latest entry's task that has a worktree that's still there, with the task that holds it now.
   * Undefined before the run's first folder step.
   */
  async flowWorktree(run: string): Promise<WorktreeRow | undefined> {
    const raw = this.flowWorktreeInside(run);
    return raw ? toWorktree(raw) : undefined;
  }

  private flowWorktreeInside(run: string): Record<string, unknown> | undefined {
    return this.db
      .prepare(
        `SELECT w.* FROM worktrees w JOIN flow_entries e ON e.task = w.task
         WHERE e.run = ? AND w.removed_at IS NULL ORDER BY e.seq DESC LIMIT 1`,
      )
      .get(run);
  }

  /** The snapshot of the version a run is pinned to. Inside a write (the module is loaded). */
  private flowSnapshotInside(run: FlowRunRow): FlowSnapshot {
    const key = `${run.flow}\n${run.version}`;
    const cached = run.driver === 'script' ? undefined : flowSnapshots.get(key);
    if (cached) return cached;
    if (flowVersionModule === undefined) {
      throw new AppError('the flow module is not loaded; a flow run needs it to move on');
    }
    // A script's steps are the calls it has made so far (P74).
    if (run.driver === 'script') {
      return flowVersionModule.scriptSnapshot(
        run.flow,
        run.version,
        this.scriptStepsInside(run.id),
      );
    }
    const raw = this.db
      .prepare('SELECT blob FROM flow_versions WHERE flow = ? AND hash = ?')
      .get(run.flow, run.version);
    if (!raw) throw new AppError(`flow ${run.flow} has no recorded version ${run.version}`);
    const snapshot = flowVersionModule.snapshotOf(String(raw.blob), run.flow);
    flowSnapshots.set(key, snapshot);
    return snapshot;
  }

  /** A flow's `flow.*` row, as the harness unless `caller` is given, and its cache. Inside a write. */
  private flowRowInside(
    type: string,
    body: Record<string, unknown>,
    project: string | null,
    caller: Caller = coreCaller(),
  ): HistoryRow {
    const row = this.insertRow(this.prepareEvent({ type, body, project }, false, caller));
    this.replayFlow(row);
    return row;
  }

  /** The entry a flow entry task belongs to (its `flow_entries` row), if it is one. Inside a write. */
  private flowEntryOfTaskInside(task: string): Record<string, unknown> | undefined {
    return this.db
      .prepare(
        `SELECT e.* FROM tasks t JOIN flow_entries e ON e.id = t.flow_entry
         WHERE t.id = ? AND t.flow_entry <> ''`,
      )
      .get(task);
  }

  /** A run's entries as the engine sees them: with their answers and their errors so far. */
  private flowViewsInside(run: string): EntryView[] {
    return this.db
      .prepare(
        `SELECT e.*, a.answer, a.source FROM flow_entries e
         LEFT JOIN flow_answers a ON a.entry = e.id WHERE e.run = ? ORDER BY e.seq`,
      )
      .all(run)
      .map((raw) => ({
        id: String(raw.id),
        step: String(raw.step),
        pass: Number(raw.pass),
        n: Number(raw.n),
        fromEntry: String(raw.from_entry),
        via: String(raw.via),
        ...(typeof raw.answer === 'string' ? { answer: raw.answer } : {}),
        ...(typeof raw.source === 'string' ? { source: raw.source as AnswerSource } : {}),
        errors: Number(raw.retry),
      }));
  }

  /**
   * Enters `move.step`: its entry and its task, in this transaction. A second insert for the same
   * (run, from entry, step, branch) does nothing (the UNIQUE key; the write lock makes it a race
   * the first one wins). Returns the new entry's id, or undefined when it was there already.
   */
  private flowEnterInside(
    run: FlowRunRow,
    flow: FlowSnapshot,
    from: Record<string, unknown> | undefined,
    move: { step: string; pass: number; via: string },
    errors = 0,
    /** The call of a script this step is (P74). */
    made?: { call: ScriptCall; epoch: number; carriedFrom?: string; worktree?: string },
  ): string | undefined {
    const step = flow.steps.find((one) => one.id === move.step);
    if (step === undefined) return undefined;
    const fromEntry = from === undefined ? '' : String(from.id);
    const there = this.db
      .prepare(
        'SELECT 1 AS found FROM flow_entries WHERE run = ? AND from_entry = ? AND step = ? AND branch = ?',
      )
      .get(run.id, fromEntry, step.id, made?.call.id ?? '');
    if (there) return undefined;
    const n = Number(
      this.db
        .prepare('SELECT coalesce(max(n), 0) + 1 AS n FROM flow_entries WHERE run = ? AND step = ?')
        .get(run.id, step.id)!.n,
    );
    const entry = uuidv7();
    const task = uuidv7();
    const kind = `${flow.name}/${made?.call.label ?? step.id}`;
    const bad = badKind(kind);
    if (bad) throw new RefusedError(`flow ${flow.name} step ${step.id}: ${bad}`);

    // Who the step is for: the owner and lane of its task. A `you` step waits for you; a step whose
    // actor can't take a task is an error of the step.
    const actor = step.actor;
    let owner: TaskOwner | null = null;
    let lane: string | null = null;
    let problem: string | undefined;
    switch (actor.kind) {
      case 'person':
      case 'process': {
        // A bare name in the file reads as a person; the registry says when it's a process.
        const kind = this.agentInside(actor.name)?.kind === 'process' ? 'process' : actor.kind;
        const named: `person:${string}` | `process:${string}` =
          kind === 'person' ? `person:${actor.name}` : `process:${actor.name}`;
        owner = named;
        lane = step.lane ?? flowLaneResolver?.(named) ?? null;
        try {
          this.checkOwnerInside(named);
        } catch (error) {
          if (!(error instanceof RefusedError)) throw error;
          problem = error.message;
          owner = null;
        }
        break;
      }
      case 'lane':
        owner = `bare:${actor.name}`;
        lane = actor.name;
        break;
      case 'cmd':
      case 'harness':
        owner = 'bare:cmd/local';
        lane = 'cmd/local';
        break;
      case 'you':
        break;
      case 'session':
        problem = `session:${actor.id} is a step for a driver, which this version doesn't have`;
        break;
    }

    // A script says for each call where it works; its steps share no branch (P74).
    const handedOver = made === undefined ? this.flowWorktreeInside(run.id) : undefined;
    const hang = this.flowHangInside(run.id);
    const body: Record<string, unknown> = {
      task,
      goal: run.goal,
      title: `${flow.name}: ${step.id}`,
      kind,
      ...(lane === null ? {} : { lane }),
      ...(owner === null ? {} : { owner }),
      assigner: `flow:${run.id}`,
      // The entry hangs where its run does (P40 point 7).
      ...(hang.session === undefined ? {} : { session: hang.session }),
      ...(hang.task === undefined ? {} : { started_by: hang.task }),
      chain: [],
      waits_for: [],
      flow_entry: entry,
      ...(step.effort === undefined ? {} : { effort: step.effort }),
      ...(step.paidUse === undefined ? {} : { paid_use: step.paidUse }),
      ...(step.ownSetup === undefined ? {} : { own_setup: step.ownSetup }),
      ...(step.fallback === undefined ? {} : { fallback: step.fallback }),
      ...(step.tools === undefined ? {} : { tools: step.tools }),
      ...(step.base === undefined ? {} : { base: step.base }),
      // One branch per flow run: the entry takes over the worktree the run's latest entry left.
      ...(handedOver === undefined ? {} : { worktree: `on:${String(handedOver.task)}` }),
      ...(made?.worktree === undefined ? {} : { worktree: made.worktree }),
    };
    this.replayWork(
      this.insertRow(
        this.prepareEvent(
          { type: WORK_EVENTS.taskCreated, body, project: run.project },
          false,
          coreCaller(),
        ),
      ),
    );
    this.flowRowInside(
      FLOW_EVENTS.entry,
      {
        run: run.id,
        entry,
        step: step.id,
        pass: move.pass,
        n,
        task,
        from_entry: fromEntry,
        via: move.via,
        branch: made?.call.id ?? '',
        fork: made === undefined || made.epoch === 0 ? '' : String(made.epoch),
        retry: errors,
        carried_from: made?.carriedFrom ?? '',
        ...(made === undefined ? {} : { call: made.call }),
        ...(step.timeout === undefined
          ? {}
          : { due_at: new Date(Date.now() + step.timeout.afterMs).toISOString() }),
      },
      run.project,
    );
    this.moveInside('task', task, 'queued', 'created', true);

    if (problem !== undefined) {
      this.moveInside('task', task, 'awaiting-assigner', 'flow step', {
        why: problem,
        byFlow: true,
      });
      this.flowAnswerInside(entry, 'error', 'error', { why: problem, raw: problem });
    } else if (actor.kind === 'you') {
      this.moveInside('task', task, 'waiting-decision', 'a step for you', { byFlow: true });
      // It climbs like any question (P40 point 6): to the live task that started the run, else to you.
      const up: { to: Recipient; toTask?: string; route?: ItemRoute } =
        hang.task === undefined ? { to: 'you' } : this.upFromInside(task);
      this.raiseRequestInside({
        to: up.to,
        ...(up.toTask === undefined ? {} : { toTask: up.toTask }),
        ...(up.route === undefined ? {} : { route: up.route }),
        question: this.flowYouQuestion(run, step),
        task,
        goal: run.goal,
        via: 'core',
        purpose: FLOW_YOU_PURPOSE,
      });
    }
    return entry;
  }

  /** Where a flow run hangs: the main session or the task that started it (its `flow.started` row). Inside a write. */
  private flowHangInside(run: string): { session?: string; task?: string } {
    const raw = this.db
      .prepare(
        `SELECT json_extract(h.body, '$.session') AS session, json_extract(h.body, '$.from_task') AS task
           FROM flow_runs r JOIN history h ON h.id = r.history_id WHERE r.id = ?`,
      )
      .get(run);
    return {
      ...(typeof raw?.session === 'string' ? { session: raw.session } : {}),
      ...(typeof raw?.task === 'string' ? { task: raw.task } : {}),
    };
  }

  /**
   * The folder's commit and the files already changed or untracked when the run started (P42 point
   * 7), from its `flow.started` row; undefined for a run that has none (older, or no git folder).
   */
  async flowChangesBase(run: string): Promise<{ commit: string; files: string[] } | undefined> {
    const raw = this.db
      .prepare(
        `SELECT json_extract(h.body, '$.changes_base') AS base
           FROM flow_runs r JOIN history h ON h.id = r.history_id WHERE r.id = ?`,
      )
      .get(run);
    if (typeof raw?.base !== 'string') return undefined;
    try {
      const base = JSON.parse(raw.base) as { commit?: unknown; files?: unknown };
      if (typeof base.commit !== 'string' || !Array.isArray(base.files)) return undefined;
      return {
        commit: base.commit,
        files: base.files.filter((one): one is string => typeof one === 'string'),
      };
    } catch {
      return undefined;
    }
  }

  /** Where each flow run hangs (P40 point 7), by run id; a run with no link is not in it. */
  async flowHangs(): Promise<Map<string, { session?: string; task?: string }>> {
    const out = new Map<string, { session?: string; task?: string }>();
    const rows = this.db
      .prepare(
        `SELECT r.id AS run, json_extract(h.body, '$.session') AS session, json_extract(h.body, '$.from_task') AS task
           FROM flow_runs r JOIN history h ON h.id = r.history_id
          WHERE json_extract(h.body, '$.session') IS NOT NULL OR json_extract(h.body, '$.from_task') IS NOT NULL`,
      )
      .all();
    for (const raw of rows) {
      out.set(String(raw.run), {
        ...(typeof raw.session === 'string' ? { session: raw.session } : {}),
        ...(typeof raw.task === 'string' ? { task: raw.task } : {}),
      });
    }
    return out;
  }

  /** The entries of several flow runs at once, in the order made (one read for a tree). */
  async flowEntriesOf(runs: readonly string[]): Promise<FlowEntryRow[]> {
    if (runs.length === 0) return [];
    return this.db
      .prepare(
        `SELECT e.*, a.answer, a.source, a.at AS answered_at, a.late,
                json_extract(h.body, '$.implied') AS implied FROM flow_entries e
         LEFT JOIN flow_answers a ON a.entry = e.id
         LEFT JOIN history h ON h.id = a.history_id
         WHERE e.run IN (${runs.map(() => '?').join(',')}) ORDER BY e.seq`,
      )
      .all(...runs)
      .map(toFlowEntry);
  }

  /**
   * The outputs of several flow runs at once, in the order written; `cut` keeps only the first
   * characters of a text (a file's value is its path, always whole), so a tree read never loads a
   * big output (P41).
   */
  async flowOutputsOf(runs: readonly string[], cut = 0): Promise<FlowOutputRow[]> {
    if (runs.length === 0) return [];
    const value =
      cut > 0
        ? `CASE WHEN kind = 'text' THEN substr(value, 1, ${Math.floor(cut)}) ELSE value END AS value`
        : 'value';
    return this.db
      .prepare(
        `SELECT run, seq, name, entry, kind, ${value}, bytes FROM flow_outputs WHERE run IN (${runs.map(() => '?').join(',')}) ORDER BY seq`,
      )
      .all(...runs)
      .map(toFlowOutput);
  }

  /** What a `you` step asks you, and how to answer it. */
  private flowYouQuestion(run: FlowRunRow, step: SnapStep): string {
    const does = step.does === undefined ? '' : `: ${step.does.trim()}`;
    if (step.call !== undefined) {
      const takes = step.answers.length === 0 ? '"<your words>"' : `<${step.answers.join('|')}>`;
      return `flow ${run.flow} asks${does}${/[.!?]$/.test(does) ? '' : '.'} Answer with \`${COMMAND} flow answer ${run.id} ${takes}\`.`;
    }
    return `flow ${run.flow} waits for you at ${step.id}${does}. Answer with \`${COMMAND} flow answer ${run.id} <${step.answers.join('|')}>\`.`;
  }

  /** Applies the engine's move after an entry's answer: enter, end or hold. Inside a write. */
  private flowApplyMoveInside(
    run: FlowRunRow,
    flow: FlowSnapshot,
    from: Record<string, unknown> | undefined,
    move: Move,
    why: string,
  ): void {
    switch (move.kind) {
      case 'enter':
        this.flowEnterInside(run, flow, from, move);
        return;
      case 'end':
        this.flowEndInside(run, 'done');
        return;
      case 'hold':
        this.flowHoldInside(run, from, move.why);
        return;
      case 'retry':
        // A retry is applied where the entry's error is handled; a first move can't be one.
        this.flowHoldInside(run, from, why);
        return;
    }
  }

  /** Ends a flow run and closes its goal `done`. Inside a write. */
  private flowEndInside(run: FlowRunRow, why: string): void {
    this.flowRowInside(FLOW_EVENTS.state, { run: run.id, state: 'ended', why }, run.project);
    const closed = this.moveInside('goal', run.goal, 'done', 'flow ended', {
      why: `flow ${run.flow} ended`,
    });
    if (!(closed instanceof Refusal))
      this.withdrawInside('goal', run.goal, `goal ${run.goal} is done`);
    this.flowPartEndedInside(run, why.startsWith('stopped') ? 'stopped' : 'done');
  }

  /** Holds a flow run with `why`, and asks you what to do. Inside a write. */
  private flowHoldInside(
    run: FlowRunRow,
    from: Record<string, unknown> | undefined,
    why: string,
  ): void {
    this.flowRowInside(FLOW_EVENTS.state, { run: run.id, state: 'held', why }, run.project);
    const at = from === undefined ? 'its start' : String(from.step);
    const id = shortRef(run.id);
    this.raiseRequestInside({
      to: 'you',
      question:
        run.driver === 'script'
          ? `flow ${run.flow} holds, with everything done so far kept: ${why}; \`${COMMAND} flow change ${id} -f <script>\` goes on with a repaired script, \`${COMMAND} flow answer ${id} go\` tries again as it is, \`${COMMAND} flow stop ${id}\` ends it`
          : `flow ${run.flow} holds at ${at}: ${why}; \`${COMMAND} flow answer ${run.id} <step>\` goes on there, \`${COMMAND} flow stop ${run.id}\` ends it`,
      goal: run.goal,
      via: 'core',
      purpose: FLOW_HOLD_PURPOSE,
    });
  }

  /**
   * The goals of the flow runs still going that are parts of a goal's flow, however deep, each after
   * the one it is a part of. Inside a write.
   */
  private flowPartGoalsInside(goal: string): string[] {
    const run = this.db.prepare('SELECT id FROM flow_runs WHERE goal = ?').get(goal);
    if (!run) return [];
    return this.db
      .prepare(
        `WITH RECURSIVE tree(id, goal, state, depth) AS (
           SELECT id, goal, state, 0 FROM flow_runs WHERE id = ?
           UNION SELECT r.id, r.goal, r.state, tree.depth + 1 FROM flow_runs r
             JOIN flow_entries e ON e.id = r.parent_entry JOIN tree ON e.run = tree.id)
         SELECT goal FROM tree WHERE state <> 'ended' AND goal <> ? ORDER BY depth, id`,
      )
      .all(String(run.id), goal)
      .map((raw) => String(raw.goal));
  }

  /** Ends the flow run of a goal closed from outside, so no cancelled task moves it on. Inside a write. */
  private flowEndOfGoalInside(goal: string, why: string): void {
    for (const raw of this.db
      .prepare("SELECT id FROM flow_runs WHERE goal = ? AND state <> 'ended'")
      .all(goal)) {
      const run = this.flowRunInside(String(raw.id))!;
      this.flowRowInside(FLOW_EVENTS.state, { run: run.id, state: 'ended', why }, run.project);
      this.flowPartEndedInside(run, 'stopped');
    }
  }

  /**
   * Writes an entry's answer and moves the run on: the `advance` of core-design section 5, in the
   * transaction of whoever writes the answer. The pure engine gives the move; an error with retries
   * left, or a `retry` from `then: another`, writes no answer but runs the entry's task again. A
   * second answer for an entry is recorded `late` and ignored; a run that isn't running takes none.
   */
  private flowAnswerInside(
    entryId: string,
    answer: string,
    source: AnswerSource,
    options: {
      raw?: string | undefined;
      why?: string | undefined;
      by?: string | undefined;
      implied?: boolean | undefined;
    } = {},
  ): void {
    const entry = this.db.prepare('SELECT * FROM flow_entries WHERE id = ?').get(entryId);
    if (!entry) return;
    const run = this.flowRunInside(String(entry.run));
    if (!run) return;
    const raw = options.raw === undefined ? undefined : options.raw.slice(-2000);
    if (this.db.prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?').get(entryId)) {
      this.flowRowInside(
        FLOW_EVENTS.answer,
        { run: run.id, entry: entryId, answer, source, late: true },
        run.project,
      );
      return;
    }
    if (run.driver === 'script') {
      this.scriptAnswerInside(run, entry, answer, source, { ...options, raw });
      return;
    }
    if (run.state !== 'running') return;
    const flow = this.flowSnapshotInside(run);
    const views = this.flowViewsInside(run.id);
    const from = views.find((view) => view.id === entryId);
    if (!from) return;
    const step = flow.steps.find((one) => one.id === from.step);
    const why = options.why ?? raw ?? answer;
    const isError =
      source === 'error' ||
      (source === 'exit' &&
        answer === 'error' &&
        step !== undefined &&
        !step.answers.includes('error'));
    const move =
      source === 'error'
        ? errorMove(flow, views, from, why)
        : source === 'timeout'
          ? timeoutMove(flow, views, from)
          : nextMove(flow, views, from, answer, source);
    if (move.kind === 'retry') {
      this.flowRetryInside(run, flow, entry, why, source === 'timeout' ? 0 : 1);
      return;
    }
    this.flowRowInside(
      FLOW_EVENTS.answer,
      {
        run: run.id,
        entry: entryId,
        answer,
        source,
        ...(raw === undefined || raw === '' ? {} : { raw }),
        ...(options.by === undefined ? {} : { by: options.by }),
        ...(options.implied === true ? { implied: true } : {}),
      },
      run.project,
    );
    this.flowSettleTaskInside(String(entry.task), source, isError);
    this.flowApplyMoveInside(run, flow, entry, move, why);
  }

  /**
   * An entry's error with a retry left (or a timeout's `another`): its task runs again when it can
   * (`awaiting-assigner` to `queued`); a task that is final or waits elsewhere is never reopened, so
   * the same step is entered again as a new entry of the same pass. Inside a write.
   */
  private flowRetryInside(
    run: FlowRunRow,
    flow: FlowSnapshot,
    entry: Record<string, unknown>,
    why: string,
    counts: 0 | 1,
  ): void {
    const errors = Number(entry.retry) + counts;
    const task = String(entry.task);
    const state = String(this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(task)?.state);
    const step = flow.steps.find((one) => one.id === String(entry.step));
    if (state === 'awaiting-assigner') {
      const moved = this.moveInside('task', task, 'queued', 'flow retry', { why, byFlow: true });
      if (!(moved instanceof Refusal)) {
        // The step's timeout starts again with the new run.
        this.flowRowInside(
          FLOW_EVENTS.entry,
          {
            run: run.id,
            entry: String(entry.id),
            retried: true,
            errors,
            ...(step?.timeout === undefined
              ? {}
              : { due_at: new Date(Date.now() + step.timeout.afterMs).toISOString() }),
          },
          run.project,
        );
        return;
      }
    }
    // The task can't run again: this entry ends with the answer `retry` (an error or a timeout, by
    // `counts`), its task is given up, and the step is entered again.
    const source: AnswerSource = counts === 0 ? 'timeout' : 'error';
    this.flowRowInside(
      FLOW_EVENTS.answer,
      { run: run.id, entry: String(entry.id), answer: 'retry', source, raw: why.slice(-2000) },
      run.project,
    );
    this.flowSettleTaskInside(task, source, counts === 1);
    if (step?.call !== undefined) {
      this.scriptEnterInside(run, step.call, { from: entry, errors });
      return;
    }
    this.flowEnterInside(
      run,
      flow,
      entry,
      { step: String(entry.step), pass: Number(entry.pass), via: 'retry' },
      errors,
    );
  }

  /**
   * Puts an entry's task in the final state its answer means, when it isn't final yet: `done` for an
   * answer, `failed` for an error, `dropped` for a timeout; the nearest move the table allows, else
   * cancelled. A move from outside a run's end (`move`) left it where it was moved. Inside a write.
   */
  private flowSettleTaskInside(
    task: string,
    source: AnswerSource,
    isError: boolean,
    scriptStep = false,
  ): void {
    const state = String(this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(task)?.state);
    if (isFinalTask(state) || source === 'move') return;
    const target: TaskState = source === 'timeout' ? 'dropped' : isError ? 'failed' : 'done';
    for (const to of [target, 'dropped'] as const) {
      if (!allowedMove('task', state, to, scriptStep)) continue;
      const moved = this.moveInside('task', task, to, 'flow answer', { byFlow: true, scriptStep });
      if (!(moved instanceof Refusal)) return;
    }
    this.moveInside('task', task, 'cancelled', 'flow answer', { byFlow: true });
  }

  /**
   * A flow entry's run ended (`endRun`, in its transaction, after the harness's commit became an
   * output): the answer by how it ended, per the table above. Inside a write.
   */
  private flowRunEndedInside(run: RunRow, end: RunEnd, entry: Record<string, unknown>): void {
    const task = run.task!;
    const entryId = String(entry.id);
    const flowRun = this.flowRunInside(String(entry.run));
    if (!flowRun) return;
    const answered = this.db
      .prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?')
      .get(entryId);
    // Dropped while it ran: nobody waits for its task any more, also when the flow has ended since.
    if (answered) this.flowSettleTaskInside(task, 'timeout', false);
    if (!flowTakesAnswers(flowRun)) return;
    // A run stopped for a timeout: `timeoutEntry` writes that answer, not an error of the stop.
    const overdue = typeof entry.due_at === 'string' && entry.due_at <= new Date().toISOString();
    if (
      overdue &&
      !answered &&
      ['stopped', 'interrupted', 'cancelled', 'revoked'].includes(end.reason)
    ) {
      return;
    }
    // A stop someone asked for is no error of the step. `stop --all` queued the task again.
    if (end.reason === 'stopped') {
      const by = this.stopAskedByInside(run.id);
      const now = this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(task)?.state;
      if (by !== undefined && now === 'awaiting-assigner') {
        this.flowStoppedInside(flowRun, entry, by);
        return;
      }
    }
    const detail = end.detail ?? {};
    const reasonText = `the run ended ${end.reason}${typeof detail.why === 'string' ? `: ${detail.why}` : ''}`;
    const flow = this.flowSnapshotInside(flowRun);
    const step = flow.steps.find((one) => one.id === String(entry.step));
    // A `command` run's exit is the answer, by the step's `exit` map.
    if (run.kind === 'command' && end.exit !== undefined) {
      const answer = step === undefined ? 'error' : exitAnswer(step, end.exit);
      // A script gets the exit code itself (P74), so it leads what is kept.
      const raw =
        step?.call === undefined
          ? (end.tail ?? `exit ${end.exit}`)
          : `exit ${end.exit}\n${(end.tail ?? '').slice(-1900)}`;
      this.flowAnswerInside(entryId, answer, 'exit', { raw });
      return;
    }
    const state = String(this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(task)?.state);
    switch (state) {
      case 'done': {
        const report = this.db
          .prepare('SELECT answer, summary FROM reports WHERE run = ?')
          .get(run.id);
        const answer = typeof report?.answer === 'string' ? report.answer.trim() : '';
        const summary = typeof report?.summary === 'string' ? report.summary : undefined;
        if (answer === '') {
          this.flowAnswerInside(entryId, 'error', 'error', {
            why: 'the report gave no answer',
            raw: summary,
          });
        } else if (step !== undefined && !step.answers.includes(answer)) {
          this.flowAnswerInside(entryId, 'error', 'error', {
            why: `the report's answer "${answer}" isn't one of ${step.answers.join(', ')}`,
            raw: summary,
          });
        } else {
          this.flowAnswerInside(entryId, answer, 'report', {
            raw: summary,
            implied: this.reportImpliedInside(run.id),
          });
        }
        return;
      }
      case 'blocked': {
        // running -> blocked -> dropped, both in this transaction (both moves exist).
        const dropped = this.moveInside('task', task, 'dropped', 'flow blocked', { byFlow: true });
        if (dropped instanceof Refusal) return;
        this.flowAnswerInside(entryId, 'blocked', 'reserved', {
          raw: typeof detail.why === 'string' ? detail.why : undefined,
        });
        return;
      }
      case 'cancelled':
        this.flowCancelledInside(flowRun, entry, reasonText);
        return;
      case 'awaiting-assigner':
      case 'failed':
        this.flowAnswerInside(entryId, 'error', 'error', { why: reasonText, raw: reasonText });
        return;
      default:
        // in-review (the answer comes when it leaves), waiting-decision (waits for `decide`),
        // queued and waiting-quota (not an answer: the task goes on under the existing rules).
        return;
    }
  }

  /** An entry's task was cancelled: the answer is recorded and the run holds. Inside a write. */
  private flowCancelledInside(run: FlowRunRow, entry: Record<string, unknown>, why: string): void {
    if (!flowTakesAnswers(run)) return;
    const entryId = String(entry.id);
    if (this.db.prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?').get(entryId)) return;
    this.flowRowInside(
      FLOW_EVENTS.answer,
      { run: run.id, entry: entryId, answer: 'cancelled', source: 'move' },
      run.project,
    );
    // A script goes on: the call it made gives it nothing (P74).
    if (run.driver !== 'script') this.flowHoldInside(run, entry, `its task was cancelled (${why})`);
  }

  /**
   * Who asked `antctl stop <task>` of `run`, from its `run.stop` row; undefined for none, and for
   * the harness's own stops (a timeout, a retired owner). Inside a write.
   */
  private stopAskedByInside(run: string): string | undefined {
    const raw = this.db
      .prepare(
        `SELECT json_extract(body, '$.by') AS by FROM history
         WHERE type = ? AND json_extract(body, '$.run') = ? AND json_extract(body, '$.stop') = 'task'
         ORDER BY seq LIMIT 1`,
      )
      .get(WORK_EVENTS.runStop, run);
    return typeof raw?.by === 'string' && raw.by !== 'core' ? raw.by : undefined;
  }

  /**
   * `by` stopped an entry's step: no error and no retry. The answer `stopped` is recorded, the task
   * is `dropped` and the run holds. What waited to wake a person about the step, or a task under
   * it, is settled. Inside a write.
   */
  private flowStoppedInside(run: FlowRunRow, entry: Record<string, unknown>, by: string): void {
    if (!flowTakesAnswers(run)) return;
    const entryId = String(entry.id);
    const task = String(entry.task);
    if (this.db.prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?').get(entryId)) return;
    this.flowRowInside(
      FLOW_EVENTS.answer,
      { run: run.id, entry: entryId, answer: 'stopped', source: 'move', by },
      run.project,
    );
    this.moveInside('task', task, 'dropped', 'flow step stopped', { byFlow: true });
    const waiting = this.db
      .prepare(
        `WITH RECURSIVE under(id) AS (
           SELECT ? UNION
           SELECT t.id FROM tasks t JOIN under u ON coalesce(t.started_by, t.parent) = u.id)
         SELECT i.id FROM inbox i LEFT JOIN inbox_state s ON s.item = i.id
         WHERE i.task IN (SELECT id FROM under) AND i.recipient <> 'you' AND s.dismissed_at IS NULL
           AND coalesce(s.state, 'pending') = 'pending'`,
      )
      .all(task)
      .map((raw) => String(raw.id));
    if (waiting.length > 0) {
      this.settleItemsInside(`id IN (${waiting.map(() => '?').join(', ')})`, waiting);
    }
    if (run.driver !== 'script') {
      this.flowHoldInside(run, entry, `${by} stopped step ${String(entry.step)}`);
    }
  }

  /** True when `task` is, or is under, a flow step someone stopped. Inside a write. */
  private underStoppedStepInside(task: string): boolean {
    return (
      this.db
        .prepare(
          `WITH RECURSIVE up(id) AS (
             SELECT ? UNION
             SELECT coalesce(t.started_by, t.parent) FROM tasks t JOIN up ON t.id = up.id)
           SELECT 1 AS found FROM up JOIN tasks t ON t.id = up.id
             JOIN flow_answers a ON a.entry = t.flow_entry
           WHERE t.state = 'dropped' AND a.answer = 'stopped' AND a.source = 'move' LIMIT 1`,
        )
        .get(task) !== undefined
    );
  }

  /**
   * A flow entry's task moved outside a run's end (`task move`, `decide`, an outcome, a stop of a
   * waiting task): the moved-to state's meaning, as an answer with `source = move` (P26 point 5).
   * Inside a write.
   */
  private flowTaskMovedInside(
    task: string,
    from: string | null,
    to: TaskState,
    cause: string,
  ): void {
    if (!['done', 'failed', 'dropped', 'cancelled', 'awaiting-assigner'].includes(to)) return;
    const entry = this.flowEntryOfTaskInside(task);
    if (!entry) return;
    const run = this.flowRunInside(String(entry.run));
    if (!run || !flowTakesAnswers(run)) return;
    const entryId = String(entry.id);
    switch (to) {
      case 'done': {
        const report = this.db
          .prepare(
            `SELECT answer FROM reports WHERE task = ? AND answer IS NOT NULL ORDER BY at DESC, rowid DESC LIMIT 1`,
          )
          .get(task);
        const answer = typeof report?.answer === 'string' ? report.answer : 'done';
        // An output that waited for an outcome (`in-review`) and got it: the report's answer.
        this.flowAnswerInside(entryId, answer, from === 'in-review' ? 'report' : 'move');
        return;
      }
      case 'cancelled':
        this.flowCancelledInside(run, entry, cause);
        return;
      default:
        // `antctl stop` of a step that waits to start, or on a question; the harness's own (a
        // timeout) stays an error.
        if (cause === 'stop' && this.caller.kind !== 'core') {
          this.flowStoppedInside(run, entry, this.callerRef() ?? actorOf(this.caller));
          return;
        }
        this.flowAnswerInside(entryId, 'error', 'error', {
          why: `its task moved to ${to} (${cause})`,
        });
    }
  }

  /** `flow answer` or `decide` for a `you` step: validates the answer, finishes the task, moves on. Inside a write. */
  private flowYouAnswerInside(
    task: string,
    value: string,
    by: string,
    note: string | undefined,
  ): void {
    const entry = this.flowEntryOfTaskInside(task);
    if (!entry) return;
    this.flowYouAnswerEntryInside(entry, value, by, note);
  }

  private flowYouAnswerEntryInside(
    entry: Record<string, unknown>,
    value: string,
    by: string,
    note: string | undefined,
  ): void {
    if (note !== undefined && note.length > FLOW_NOTE_CHARS) {
      throw new UsageError(`a note has at most ${FLOW_NOTE_CHARS} characters, not ${note.length}`, {
        fix: 'put the long text in a file and name the file in the note',
      });
    }
    const run = this.flowRunInside(String(entry.run))!;
    if (!flowTakesAnswers(run)) {
      throw new RefusedError(
        `flow run ${run.id} is ${run.state}; it takes no answer to a step now`,
      );
    }
    const flow = this.flowSnapshotInside(run);
    const step = flow.steps.find((one) => one.id === String(entry.step));
    if (!step || step.actor.kind !== 'you') {
      throw new RefusedError(
        `step ${String(entry.step)} of flow run ${run.id} isn't a step for you`,
      );
    }
    if (
      this.db.prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?').get(String(entry.id))
    ) {
      throw new RefusedError(`step ${step.id} of flow run ${run.id} is answered already`);
    }
    const wanted = value.trim().toLowerCase();
    // A script's question with no answers named takes any words (P74).
    const free = step.call !== undefined && step.answers.length === 0;
    const answer = free ? 'answered' : step.answers.find((one) => one.toLowerCase() === wanted);
    if (answer === undefined) {
      throw new RefusedError(
        `step ${step.id} takes ${step.answers.map((one) => `"${one}"`).join(', ')}, not "${value.trim()}"`,
        { fix: `answer with \`${COMMAND} flow answer ${run.id} <${step.answers.join('|')}>\`` },
      );
    }
    const moved = this.moveInside('task', String(entry.task), 'done', 'flow answer', {
      why: `answered by ${by}`,
      byFlow: true,
    });
    if (moved instanceof Refusal) throw new RefusedError(moved.message);
    if (step.call !== undefined) {
      const said = free ? value.trim() : answer;
      for (const [name, text] of [
        ['answer', said],
        ['note', note],
      ] as const) {
        if (text === undefined) continue;
        this.flowOutputInside(run, String(entry.id), { name, kind: 'text', value: text });
      }
    }
    this.flowAnswerInside(String(entry.id), answer, 'report', { by, raw: note, why: answer });
  }

  /**
   * `flow answer <run> <answer>`: answers the `you` step the run waits at, or, for a held run, goes
   * on at the step named (`end` ends it; see `resumeFlow`). By you or the flow's starter. The next
   * step gets `note`.
   */
  async answerFlowStep(
    runRef: string,
    value: string,
    by?: string,
    note?: string,
  ): Promise<{ run: FlowRunRow; entry: FlowEntryRow | undefined }> {
    const found = await this.flowRun(runRef);
    if (!found) throw new UsageError(`there's no flow run ${runRef}`);
    if (typeof value !== 'string' || value.trim() === '') throw new UsageError('say the answer');
    this.checkFlowCaller(found, 'answer');
    await this.loadFlowModule();
    const who = by ?? this.callerRef() ?? actorOf(this.caller);
    if (found.state === 'held' && found.driver === 'script' && value.trim() !== 'end') {
      if (value.trim() !== 'go') {
        throw new UsageError(`flow run ${found.id} is held`, {
          fix: `\`${COMMAND} flow answer ${shortRef(found.id)} go\` tries again as it is, \`end\` ends it, \`${COMMAND} flow change ${shortRef(found.id)} -f <script>\` goes on with a repaired script; a question of it is answered with \`${COMMAND} answer <id>\``,
        });
      }
      return { run: await this.scriptGoOn(found.id, `resumed by ${who}`, who), entry: undefined };
    }
    if (found.state === 'held') {
      if (note !== undefined) {
        throw new UsageError(`flow run ${found.id} is held, and going on takes no note`, {
          fix: `go on without one, then \`${COMMAND} message <agent> --task <id> "…"\` tells the step's agent`,
        });
      }
      return this.resumeFlow(found.id, value.trim(), who);
    }
    this.db.write(`answer flow ${found.id}`, () => {
      const run = this.flowRunInside(found.id)!;
      const open = this.db
        .prepare(
          `SELECT e.* FROM flow_entries e JOIN tasks t ON t.id = e.task
           LEFT JOIN flow_answers a ON a.entry = e.id
           WHERE e.run = ? AND a.entry IS NULL AND t.state = 'waiting-decision' ORDER BY e.seq`,
        )
        .all(run.id)
        .filter((raw) => {
          const step = this.flowSnapshotInside(run).steps.find(
            (one) => one.id === String(raw.step),
          );
          return step?.actor.kind === 'you';
        });
      if (open.length === 0) {
        throw new RefusedError(
          run.state === 'ended'
            ? `flow run ${run.id} has ended`
            : `flow run ${run.id} waits at no step for you`,
        );
      }
      this.flowYouAnswerEntryInside(open[0]!, value, who, note);
    });
    return { run: (await this.flowRun(found.id))!, entry: undefined };
  }

  /**
   * Goes on with a held flow run at `step` (or `end` to end it): the hold's request is withdrawn,
   * the run runs again, and `step` is entered as a new pass from the run's latest entry.
   */
  async resumeFlow(
    runRef: string,
    step: string,
    by?: string,
  ): Promise<{ run: FlowRunRow; entry: FlowEntryRow | undefined }> {
    const found = await this.flowRun(runRef);
    if (!found) throw new UsageError(`there's no flow run ${runRef}`);
    this.checkFlowCaller(found, 'resume');
    await this.loadFlowModule();
    const who = by ?? this.callerRef() ?? actorOf(this.caller);
    let entered: string | undefined;
    this.db.write(`resume flow ${found.id}`, () => {
      const run = this.flowRunInside(found.id)!;
      if (run.state !== 'held') {
        throw new RefusedError(`flow run ${run.id} is ${run.state}, not held`);
      }
      const flow = this.flowSnapshotInside(run);
      if (step !== 'end' && !flow.steps.some((one) => one.id === step)) {
        throw new UsageError(
          `flow ${flow.name} has no step "${step}"; its steps are ${flow.steps.map((one) => one.id).join(', ')}`,
        );
      }
      for (const raw of this.db
        .prepare(
          `SELECT r.id FROM requests r JOIN history h ON h.id = r.history_id
           WHERE r.goal = ? AND r.state = 'open' AND json_extract(h.body, '$.purpose') = ?`,
        )
        .all(run.goal, FLOW_HOLD_PURPOSE)) {
        this.withdrawRequestInside(String(raw.id), `flow run ${run.id} goes on`);
      }
      if (step === 'end') {
        this.flowEndInside(run, `ended by ${who}`);
        return;
      }
      this.flowRowInside(
        FLOW_EVENTS.state,
        { run: run.id, state: 'running', why: `resumed by ${who}`, by: who },
        run.project,
      );
      const latest = this.db
        .prepare('SELECT * FROM flow_entries WHERE run = ? ORDER BY seq DESC LIMIT 1')
        .get(run.id);
      const pass =
        Number(
          this.db
            .prepare(
              'SELECT coalesce(max(pass), 0) AS pass FROM flow_entries WHERE run = ? AND step = ?',
            )
            .get(run.id, step)!.pass,
        ) + 1;
      entered = this.flowEnterInside(this.flowRunInside(run.id)!, flow, latest, {
        step,
        pass,
        via: 'answer',
      });
    });
    return {
      run: (await this.flowRun(found.id))!,
      entry: entered === undefined ? undefined : await this.flowEntry(entered),
    };
  }

  /**
   * `flow stop <run>`: the run ends (`why = stopped`) so no sweep moves it on, then its goal is
   * cancelled: its open entry tasks are cancelled, and a live run gets a `run.stop` row for whoever
   * serves it (the daemon) to act on. The flows that are its parts are stopped with it. Returns the
   * tasks whose runs are being stopped, theirs too.
   */
  async stopFlow(
    runRef: string,
    by?: string,
  ): Promise<{ run: FlowRunRow; stopping: string[]; cancelled: string[] }> {
    const found = await this.flowRun(runRef);
    if (!found) throw new UsageError(`there's no flow run ${runRef}`);
    this.checkFlowCaller(found, 'stop');
    const who = by ?? this.callerRef() ?? actorOf(this.caller);
    if (found.state === 'ended') {
      throw new RefusedError(`flow run ${found.id} has ended already`);
    }
    this.db.write(`stop flow ${found.id}`, () => {
      this.flowRowInside(
        FLOW_EVENTS.state,
        { run: found.id, state: 'ended', why: 'stopped', by: who },
        found.project,
      );
      this.flowPartEndedInside(found, 'stopped');
    });
    const goal = await this.goal(found.goal);
    const closed =
      goal !== undefined && goal.state !== 'done' && goal.state !== 'cancelled'
        ? await this.closeGoal(found.goal, 'cancelled', `flow run ${found.id} was stopped`)
        : undefined;
    return {
      run: (await this.flowRun(found.id))!,
      stopping: closed?.stopping ?? [],
      cancelled: closed?.cancelled ?? [],
    };
  }

  /**
   * The entries whose `timeout` has run out, oldest deadline first (the daemon's cycle and fast poke
   * act on them): not answered, in a flow run that's running.
   */
  async dueEntries(now: string): Promise<DueEntry[]> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness acts on a timeout');
    return this.db
      .prepare(
        `SELECT e.id, e.run, e.task, e.step, e.due_at FROM flow_entries e
         JOIN flow_runs r ON r.id = e.run LEFT JOIN flow_answers a ON a.entry = e.id
         WHERE e.due_at IS NOT NULL AND e.due_at <= ? AND a.entry IS NULL
           AND (r.state = 'running' OR (r.state = 'held' AND r.driver = 'script'))
         ORDER BY e.due_at, e.seq`,
      )
      .all(now)
      .map((raw) => ({
        entry: String(raw.id),
        run: String(raw.run),
        task: String(raw.task),
        step: String(raw.step),
        dueAt: String(raw.due_at),
      }));
  }

  /**
   * An entry's timeout, after the caller stopped its live run (a live run is refused): its task is
   * given up (`dropped`), the timeout's answer is written (source `timeout`; the answer is the
   * timeout's `then`) and the run moves on, all in one transaction. False when the entry was
   * answered or its run isn't running (nothing written).
   */
  async timeoutEntry(entryId: string): Promise<boolean> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness acts on a timeout');
    await this.loadFlowModule();
    return this.db.write(`time out flow entry ${entryId}`, () => {
      const entry = this.db.prepare('SELECT * FROM flow_entries WHERE id = ?').get(entryId);
      if (!entry) return false;
      const run = this.flowRunInside(String(entry.run));
      if (!run || !flowTakesAnswers(run)) return false;
      if (this.db.prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?').get(entryId)) {
        return false;
      }
      const live = this.db
        .prepare("SELECT id FROM runs WHERE task = ? AND state = 'running' LIMIT 1")
        .get(String(entry.task));
      if (live) {
        throw new RefusedError(
          `run ${String(live.id)} of the entry is live; stop it before its timeout`,
        );
      }
      const flow = this.flowSnapshotInside(run);
      const step = flow.steps.find((one) => one.id === String(entry.step));
      const then = step?.timeout?.then ?? 'escalate';
      // A wait whose time is up is done, not timed out: its task ends `done`.
      if (step?.actor.kind === 'harness' && step.actor.what === 'wait') {
        const raw = `waited ${step.timeout!.after}`;
        this.flowAnswerInside(entryId, then, 'report', { raw, why: raw });
        return true;
      }
      this.flowAnswerInside(entryId, then, 'timeout', {
        raw: `timed out after ${step?.timeout?.after ?? 'its limit'}`,
        why: 'timeout',
      });
      return true;
    });
  }

  /**
   * Records what an entry's step gave (`gives`, read from its answer block by the runtime): one
   * `flow.output` row each, in order. Call it before `endRun`, so the next step's `gets` find them.
   */
  async recordFlowOutputs(
    entryId: string,
    outputs: readonly { name: string; kind: 'text' | 'file'; value: string; bytes?: number }[],
  ): Promise<FlowOutputRow[]> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness records outputs');
    const entry = this.db.prepare('SELECT run FROM flow_entries WHERE id = ?').get(entryId);
    if (!entry) throw new AppError(`there's no flow entry ${entryId}`);
    const run = String(entry.run);
    const project = this.flowRunInside(run)?.project ?? null;
    const rows: HistoryRow[] = [];
    this.db.write('record flow outputs', () => {
      for (const output of outputs) {
        rows.push(this.flowOutputInside({ id: run, project }, entryId, output));
      }
    });
    return this.db
      .prepare(
        `SELECT * FROM flow_outputs WHERE history_id IN (${rows.map(() => '?').join(', ') || "''"}) ORDER BY seq`,
      )
      .all(...rows.map((row) => row.id))
      .map(toFlowOutput);
  }

  /** One output of a step, or of the run itself (no entry). Inside a write. */
  private flowOutputInside(
    run: { id: string; project: string | null },
    entry: string,
    output: { name: string; kind: 'text' | 'file'; value: string; bytes?: number },
  ): HistoryRow {
    return this.flowRowInside(
      FLOW_EVENTS.output,
      {
        run: run.id,
        entry,
        name: output.name,
        kind: output.kind,
        value: output.value,
        bytes: output.bytes ?? Buffer.byteLength(output.value, 'utf8'),
      },
      run.project,
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Flows written as scripts (P74). A script's run has `driver = 'script'`; each call it makes is an
  // entry with its task, `branch` holding what the call is known by and `fork` how often the plan had
  // been changed. The script itself runs in the background helper (`flows/script/drive.ts`), which
  // reads `scriptState` and writes what came of a replay with `scriptAdvance`, in one transaction.
  // ---------------------------------------------------------------------------------------------

  /** The calls a script's run has made, in order, each once: its step and what it asks. */
  private scriptStepsInside(run: string): { step: string; call: ScriptCall }[] {
    const seen = new Set<string>();
    const out: { step: string; call: ScriptCall }[] = [];
    for (const raw of this.db
      .prepare(
        `SELECT e.step, json_extract(h.body, '$.call') AS call
           FROM flow_entries e JOIN history h ON h.id = e.history_id WHERE e.run = ? ORDER BY e.seq`,
      )
      .all(run)) {
      const step = String(raw.step);
      if (seen.has(step) || typeof raw.call !== 'string') continue;
      seen.add(step);
      out.push({ step, call: JSON.parse(raw.call) as ScriptCall });
    }
    return out;
  }

  /** Enters a call of a script: its step, entry and task. Inside a write. */
  private scriptEnterInside(
    run: FlowRunRow,
    call: ScriptCall,
    again?: { from: Record<string, unknown>; errors: number },
  ): string | undefined {
    const mod = flowVersionModule!;
    const steps = this.scriptStepsInside(run.id);
    const epoch = again === undefined ? run.epoch : Number(again.from.fork || 0);
    if (again === undefined) {
      // A wait dropped with a change of the script is asked again.
      const dropped =
        call.kind === 'wait'
          ? " AND NOT EXISTS (SELECT 1 FROM flow_answers a WHERE a.entry = flow_entries.id AND a.answer = 'dropped')"
          : '';
      const there = this.db
        .prepare(
          `SELECT 1 AS found FROM flow_entries WHERE run = ? AND fork = ? AND branch = ?${dropped}`,
        )
        .get(run.id, epoch === 0 ? '' : String(epoch), call.id);
      if (there) return undefined;
    }
    const id =
      again === undefined
        ? mod.stepName(mod.labelOf(call.label), new Set(steps.map((one) => one.step)))
        : String(again.from.step);
    const named = { ...call, label: mod.labelOf(call.label) };
    const step = mod.scriptStep(named, id, steps.length);
    // The turn of its conversation before this one, whichever plan it was made by.
    const before =
      call.talk === undefined
        ? undefined
        : this.db
            .prepare(
              `SELECT e.id, e.task FROM flow_entries e JOIN history h ON h.id = e.history_id
               WHERE e.run = ? AND json_extract(h.body, '$.call.talk') = ? AND e.id <> ?
               ORDER BY e.seq DESC LIMIT 1`,
            )
            .get(run.id, call.talk, again === undefined ? '' : String(again.from.id));
    const worktree = this.scriptCopyInside(run.id, call, before);
    return this.flowEnterInside(
      run,
      { ...mod.scriptSnapshot(run.flow, run.version, steps), steps: [step] },
      again?.from,
      {
        step: id,
        pass: again === undefined ? 1 : Number(again.from.pass),
        via: again ? 'retry' : 'call',
      },
      again?.errors ?? 0,
      {
        call: named,
        epoch,
        ...(before === undefined ? {} : { carriedFrom: String(before.id) }),
        ...(worktree === undefined ? {} : { worktree }),
      },
    );
  }

  /** The copy of the folder a call works in, as its task's worktree choice; none for the folder itself. */
  private scriptCopyInside(
    run: string,
    call: ScriptCall,
    before: Record<string, unknown> | undefined,
  ): string | undefined {
    if (call.in !== undefined) return `copy-of:${run}/${call.in}`;
    if (call.copy !== true) return undefined;
    if (before === undefined) return 'copy';
    const first = this.db
      .prepare(
        `SELECT e.step FROM flow_entries e JOIN history h ON h.id = e.history_id
         WHERE e.run = ? AND json_extract(h.body, '$.call.talk') = ? ORDER BY e.seq LIMIT 1`,
      )
      .get(run, call.talk!)?.step;
    return `copy-of:${run}/${String(first)}`;
  }

  /** The task that holds the copy a step of a script made: the one that worked in it last. */
  async scriptCopyHolder(run: string, step: string): Promise<string | undefined> {
    const task = this.db
      .prepare(
        `SELECT w.task FROM worktrees w JOIN flow_entries e ON e.task = w.task
           JOIN history h ON h.id = e.history_id
          WHERE e.run = ? AND w.removed_at IS NULL
            AND (e.step = ? OR json_extract(h.body, '$.call.in') = ?
              OR json_extract(h.body, '$.call.talk') = (
                SELECT json_extract(h2.body, '$.call.talk') FROM flow_entries e2
                  JOIN history h2 ON h2.id = e2.history_id WHERE e2.run = ? AND e2.step = ? LIMIT 1))
          ORDER BY e.seq DESC LIMIT 1`,
      )
      .get(run, step, step, run, step)?.task;
    return typeof task === 'string' ? task : undefined;
  }

  /** A script's step ended: another try after an error, else its answer; the script goes on from it. */
  private scriptAnswerInside(
    run: FlowRunRow,
    entry: Record<string, unknown>,
    answer: string,
    source: AnswerSource,
    options: {
      raw?: string | undefined;
      why?: string | undefined;
      by?: string | undefined;
      implied?: boolean | undefined;
    },
  ): void {
    if (!flowTakesAnswers(run)) return;
    const flow = this.flowSnapshotInside(run);
    const step = flow.steps.find((one) => one.id === String(entry.step));
    const why = options.why ?? options.raw ?? answer;
    if (source === 'error' && step !== undefined && Number(entry.retry) < step.onError.retries) {
      this.flowRetryInside(run, flow, entry, why, 1);
      return;
    }
    const raw = options.raw ?? (source === 'error' ? why.slice(-2000) : undefined);
    this.flowRowInside(
      FLOW_EVENTS.answer,
      {
        run: run.id,
        entry: String(entry.id),
        answer,
        source,
        ...(raw === undefined || raw === '' ? {} : { raw }),
        ...(options.by === undefined ? {} : { by: options.by }),
        ...(options.implied === true ? { implied: true } : {}),
      },
      run.project,
    );
    this.flowSettleTaskInside(String(entry.task), source, source === 'error', true);
  }

  /** The end of a run that is a part of another: its step's answer, with what the run gave. Inside a write. */
  private flowPartEndedInside(run: FlowRunRow, answer: 'done' | 'stopped'): void {
    if (run.parentEntry === null) return;
    const entry = this.db.prepare('SELECT * FROM flow_entries WHERE id = ?').get(run.parentEntry);
    if (!entry) return;
    if (this.db.prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?').get(run.parentEntry))
      return;
    const parent = this.flowRunInside(String(entry.run));
    if (!parent) return;
    const latest = new Map<string, FlowOutputRow>();
    for (const row of this.db
      .prepare('SELECT * FROM flow_outputs WHERE run = ? ORDER BY seq')
      .all(run.id)
      .map(toFlowOutput)) {
      if (row.name !== 'log') latest.set(row.name, row);
    }
    for (const row of latest.values()) this.flowOutputInside(parent, run.parentEntry, row);
    this.flowAnswerInside(run.parentEntry, answer, answer === 'done' ? 'report' : 'move');
  }

  /** Whether any script's run is at work or held: a pass with none looks no further. */
  async scriptsLive(): Promise<boolean> {
    return (
      this.db
        .prepare(
          "SELECT 1 AS found FROM flow_runs WHERE driver = 'script' AND state <> 'ended' LIMIT 1",
        )
        .get() !== undefined
    );
  }

  /** Who gave a task out, for the limits it counts against: a flow's step, whoever started the flow. */
  async assignedBy(task: { assigner: string }): Promise<CreatorRef> {
    const flow = flowOfAssigner(task.assigner);
    if (flow === undefined) return task.assigner as CreatorRef;
    const by = this.flowRunInside(flow)?.startedBy ?? 'you';
    return (parseAgentRef(by) === undefined ? 'you' : by) as CreatorRef;
  }

  /** Everything the script's driver needs of a run; undefined for a run that isn't a script's. */
  async scriptState(runId: string): Promise<ScriptState | undefined> {
    const run = this.flowRunInside(runId);
    if (!run || run.driver !== 'script') return undefined;
    const started = this.db
      .prepare(
        `SELECT json_extract(h.body, '$.options') AS options
           FROM flow_runs r JOIN history h ON h.id = r.history_id WHERE r.id = ?`,
      )
      .get(run.id);
    const latest = new Map<string, ScriptCallRow>();
    for (const raw of this.db
      .prepare(
        `SELECT e.*, json_extract(h.body, '$.call') AS call, a.answer, a.source, a.raw, a.seq AS answered_seq
           FROM flow_entries e JOIN history h ON h.id = e.history_id
           LEFT JOIN flow_answers a ON a.entry = e.id WHERE e.run = ? ORDER BY e.seq`,
      )
      .all(run.id)) {
      if (typeof raw.call !== 'string') continue;
      // Another try is another entry of the same step: the latest one counts.
      latest.set(String(raw.step), {
        entry: String(raw.id),
        task: String(raw.task),
        step: String(raw.step),
        call: JSON.parse(raw.call) as ScriptCall,
        epoch: Number(raw.fork || 0),
        seq: Number(raw.seq),
        answer: typeof raw.answer === 'string' ? raw.answer : null,
        source: typeof raw.source === 'string' ? raw.source : null,
        raw: String(raw.raw ?? ''),
        answeredSeq: typeof raw.answered_seq === 'number' ? raw.answered_seq : null,
      });
    }
    const edits = this.db
      .prepare('SELECT seq, patch, by, at FROM flow_edits WHERE run = ? ORDER BY seq')
      .all(run.id)
      .map((raw) => ({
        seq: Number(raw.seq),
        at: String(raw.at),
        by: String(raw.by),
        patch: (JSON.parse(String(raw.patch)) ?? {}) as Record<string, unknown>,
      }));
    return {
      run,
      source: String(
        this.db
          .prepare('SELECT blob FROM flow_versions WHERE flow = ? AND hash = ?')
          .get(run.flow, run.version)?.blob ?? '',
      ),
      options: {
        atOnce: 0,
        ...(typeof started?.options === 'string'
          ? (JSON.parse(started.options) as Partial<ScriptOptions>)
          : {}),
      },
      calls: [...latest.values()].sort((a, b) => a.seq - b.seq),
      outputs: await this.flowOutputs(run.id),
      edits,
    };
  }

  /**
   * What came of a replay, in one write: the new calls entered, the script's lines kept, and the
   * run ended or held. Nothing when the run moved on meanwhile (another script, stopped).
   */
  async scriptAdvance(
    runId: string,
    was: { version: string; epoch: number },
    move: {
      calls?: readonly ScriptCall[];
      logs?: readonly string[];
      /** `why` when it didn't get to its end: its lead stopped it. */
      end?: { value: string; why?: string };
      hold?: string;
    },
  ): Promise<{ entered: string[]; ended: boolean; held: boolean } | undefined> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness moves a script on');
    await this.loadFlowModule();
    return this.db.write(`move script run ${runId}`, () => {
      const run = this.flowRunInside(runId);
      if (!run || run.state !== 'running') return undefined;
      if (run.version !== was.version || run.epoch !== was.epoch) return undefined;
      const told = Number(
        this.db
          .prepare(
            "SELECT count(*) AS n FROM flow_outputs WHERE run = ? AND name = 'log' AND entry = ?",
          )
          .get(run.id, run.epoch === 0 ? '' : String(run.epoch))!.n,
      );
      for (const line of (move.logs ?? []).slice(told)) {
        this.flowOutputInside(run, run.epoch === 0 ? '' : String(run.epoch), {
          name: 'log',
          kind: 'text',
          value: line.slice(0, 4000),
        });
      }
      const entered: string[] = [];
      let made = Number(
        this.db.prepare('SELECT count(*) AS n FROM flow_entries WHERE run = ?').get(run.id)!.n,
      );
      const most = this.scriptStepLimitInside(run.id);
      for (const call of move.calls ?? []) {
        if (made >= most) {
          this.flowHoldInside(
            run,
            undefined,
            `it made ${made} calls; a script that never ends stops here (\`go\` gives it ${flowVersionModule!.MAX_SCRIPT_ENTRIES} more)`,
          );
          return { entered, ended: false, held: true };
        }
        const entry = this.scriptEnterInside(run, call);
        if (entry === undefined) continue;
        entered.push(entry);
        made += 1;
      }
      if (move.hold !== undefined) {
        this.flowHoldInside(run, undefined, move.hold);
        return { entered, ended: false, held: true };
      }
      if (move.end !== undefined) {
        this.flowOutputInside(run, '', { name: 'result', kind: 'text', value: move.end.value });
        this.flowEndInside(run, move.end.why ?? 'done');
        return { entered, ended: true, held: false };
      }
      return { entered, ended: false, held: false };
    });
  }

  /** Settles a step antctl did itself, with no run: what it gave and its answer (P74). */
  async scriptSettle(
    entryId: string,
    answer: string,
    outputs: readonly { name: string; kind: 'text' | 'file'; value: string }[] = [],
    why?: string,
  ): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness settles a step');
    await this.loadFlowModule();
    this.db.write(`settle flow entry ${entryId}`, () => {
      const entry = this.db.prepare('SELECT * FROM flow_entries WHERE id = ?').get(entryId);
      const run = entry ? this.flowRunInside(String(entry.run)) : undefined;
      if (!entry || !run || !flowTakesAnswers(run)) return;
      if (this.db.prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?').get(entryId))
        return;
      for (const output of outputs) this.flowOutputInside(run, entryId, output);
      this.flowAnswerInside(entryId, answer, answer === 'error' ? 'error' : 'report', { why });
    });
  }

  /**
   * A call its script no longer waits for: it is answered `dropped`, and its live run is stopped, or
   * the flow run that is this part (P74).
   */
  async scriptDrop(
    entryId: string,
    why: string,
    was?: { version: string; epoch: number },
  ): Promise<boolean> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness drops a call');
    await this.loadFlowModule();
    const task = this.db.write(`drop flow entry ${entryId}`, () => {
      const entry = this.db.prepare('SELECT * FROM flow_entries WHERE id = ?').get(entryId);
      const run = entry ? this.flowRunInside(String(entry.run)) : undefined;
      if (!entry || !run || run.state === 'ended') return undefined;
      // The script that wanted it gone was changed meanwhile: the new one says what it wants.
      if (was && (run.version !== was.version || run.epoch !== was.epoch)) return undefined;
      if (this.db.prepare('SELECT 1 AS found FROM flow_answers WHERE entry = ?').get(entryId)) {
        return undefined;
      }
      this.flowRowInside(
        FLOW_EVENTS.answer,
        { run: run.id, entry: entryId, answer: 'dropped', source: 'move', raw: why },
        run.project,
      );
      return String(entry.task);
    });
    if (task === undefined) return false;
    const part = this.db
      .prepare("SELECT goal FROM flow_runs WHERE parent_entry = ? AND state <> 'ended'")
      .get(entryId);
    if (part) await this.closeGoal(String(part.goal), 'cancelled', why);
    const now = await this.task(task);
    const live = (await this.runs(task)).some((one) => one.state === 'running');
    if (live) await this.stopTask(task, why);
    else if (now !== undefined && !isFinalTask(now.state)) {
      if (now.state === 'waiting-decision') {
        this.db.write(`withdraw what ${task} asked`, () => this.withdrawInside('task', task, why));
      }
      await this.moveTask(task, 'dropped', why);
    }
    return true;
  }

  /** A changed script drops the waits still open; it asks for them again where it wants them. */
  private scriptDropWaitsInside(run: FlowRunRow): void {
    const open = this.db
      .prepare(
        `SELECT e.id, e.task FROM flow_entries e JOIN history h ON h.id = e.history_id
         LEFT JOIN flow_answers a ON a.entry = e.id
         WHERE e.run = ? AND a.entry IS NULL AND json_extract(h.body, '$.call.kind') = 'wait'`,
      )
      .all(run.id);
    const why = 'the script of the flow was changed';
    for (const raw of open) {
      this.flowRowInside(
        FLOW_EVENTS.answer,
        { run: run.id, entry: String(raw.id), answer: 'dropped', source: 'move', raw: why },
        run.project,
      );
      this.moveInside('task', String(raw.task), 'dropped', 'flow answer', { byFlow: true, why });
    }
  }

  /** A held script's run goes on as it is: the hold's question is withdrawn and the script runs again. */
  async scriptGoOn(runId: string, why: string, by: string): Promise<FlowRunRow> {
    await this.loadFlowModule();
    this.db.write(`go on with ${runId}`, () => this.scriptGoOnInside(runId, why, by, true));
    return this.flowRunInside(runId)!;
  }

  /** `again` (your `go`) gives a used-up budget again; another script alone doesn't. */
  private scriptGoOnInside(runId: string, why: string, by: string, again = false): void {
    const run = this.flowRunInside(runId)!;
    if (run.state !== 'held') return;
    // One held at its most steps, or with its budget used up, gets as much again from here.
    const more: { stepsTo?: number; budgetTo?: number } = {};
    const made = Number(
      this.db.prepare('SELECT count(*) AS n FROM flow_entries WHERE run = ?').get(run.id)!.n,
    );
    if (made >= this.scriptStepLimitInside(run.id)) {
      more.stepsTo = made + flowVersionModule!.MAX_SCRIPT_ENTRIES;
    }
    const spent = again ? this.scriptBudgetInside(run.id) : undefined;
    if (spent !== undefined && spent.run === run.id && spent.used >= spent.limit) {
      more.budgetTo = spent.used + spent.budget;
    }
    for (const raw of this.db
      .prepare(
        `SELECT r.id FROM requests r JOIN history h ON h.id = r.history_id
         WHERE r.goal = ? AND r.state = 'open' AND json_extract(h.body, '$.purpose') = ?`,
      )
      .all(run.goal, FLOW_HOLD_PURPOSE)) {
      this.withdrawRequestInside(String(raw.id), `flow run ${run.id} goes on`);
    }
    this.flowRowInside(
      FLOW_EVENTS.state,
      { run: run.id, state: 'running', why: '', by },
      run.project,
    );
    // What it says of itself goes with the plan's edits, not with a state a person reads.
    this.flowRowInside(
      FLOW_EVENTS.edit,
      { run: run.id, by, patch: { goOn: why, ...more } },
      run.project,
    );
  }

  /** The latest limit a `go` set for a run (`stepsTo`, `budgetTo`); none before one did. */
  private scriptLimitInside(run: string, name: 'stepsTo' | 'budgetTo'): number | undefined {
    const set = this.db
      .prepare(
        `SELECT json_extract(patch, '$.${name}') AS value FROM flow_edits
         WHERE run = ? AND json_extract(patch, '$.${name}') IS NOT NULL ORDER BY seq DESC LIMIT 1`,
      )
      .get(run);
    return set === undefined ? undefined : Number(set.value);
  }

  /** How many steps a script's run may have before it is held. */
  private scriptStepLimitInside(run: string): number {
    return this.scriptLimitInside(run, 'stepsTo') ?? flowVersionModule!.MAX_SCRIPT_ENTRIES;
  }

  /** The tokens of a run and of the flows that are parts of it, cache reads left out. */
  private flowTokensInside(run: string): number {
    const rows = this.db
      .prepare(`${FLOW_TREE} SELECT u.unit, u.amounts FROM usage u JOIN tree ON u.goal = tree.goal`)
      .all(run)
      .map((raw) => ({
        unit: String(raw.unit) as UsageRow['unit'],
        amounts: JSON.parse(String(raw.amounts)) as Record<string, number>,
      }));
    return flowVersionModule!.usageTokens(rows);
  }

  /** The `--budget` that counts for a run: that of the run at the top; none without one. */
  private scriptBudgetInside(runId: string): ScriptBudget | undefined {
    let run = this.flowRunInside(runId);
    while (run?.parentEntry) {
      const above = this.db
        .prepare('SELECT run FROM flow_entries WHERE id = ?')
        .get(run.parentEntry);
      const parent = above ? this.flowRunInside(String(above.run)) : undefined;
      if (!parent) break;
      run = parent;
    }
    if (!run) return undefined;
    const budget = this.db
      .prepare(
        `SELECT json_extract(h.body, '$.options.budget') AS budget
           FROM flow_runs r JOIN history h ON h.id = r.history_id WHERE r.id = ?`,
      )
      .get(run.id)?.budget;
    if (typeof budget !== 'number') return undefined;
    return {
      run: run.id,
      budget,
      limit: this.scriptLimitInside(run.id, 'budgetTo') ?? budget,
      used: this.flowTokensInside(run.id),
    };
  }

  /** What a run's `--budget` is and how much of it is used; undefined without one. */
  async scriptBudget(runId: string): Promise<ScriptBudget | undefined> {
    await this.loadFlowModule();
    return this.scriptBudgetInside(runId);
  }

  /** Holds a run whose budget is used up, once no agent of it is at work any more. */
  async holdForBudget(runId: string): Promise<boolean> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness holds for a budget');
    await this.loadFlowModule();
    return this.db.write(`hold ${runId} for its budget`, () => {
      const run = this.flowRunInside(runId);
      const spent = this.scriptBudgetInside(runId);
      if (!run || run.state !== 'running' || !spent || spent.used < spent.limit) return false;
      // A wake run has no task: its goal is in its `run.context` row.
      const live = this.db
        .prepare(
          `${FLOW_TREE} SELECT 1 AS found FROM runs r LEFT JOIN tasks t ON t.id = r.task
           WHERE r.state = 'running' AND r.lane <> 'cmd/local'
             AND coalesce(t.goal, (SELECT json_extract(h.body, '$.goal') FROM history h
               WHERE h.type = ? AND json_extract(h.body, '$.run') = r.id
               ORDER BY h.seq DESC LIMIT 1)) IN (SELECT goal FROM tree) LIMIT 1`,
        )
        .get(run.id, WORK_EVENTS.runContext);
      if (live !== undefined) return false;
      this.flowHoldInside(
        run,
        undefined,
        `its budget is used up, ${flowVersionModule!.tokensText(spent.used)} tokens used; \`go\` gives ${flowVersionModule!.tokensText(spent.budget)} more`,
      );
      return true;
    });
  }

  /**
   * Another script for a run that is at work or held (P74). `repair`: it is run from the top, and
   * calls it makes unchanged keep their results. `goOn`: it starts from here, with what was done so
   * far as its `before`. Every change is kept, with who, why and the script before.
   */
  async changeScript(
    runRef: string,
    change: { source: string; how: 'repair' | 'goOn'; why?: string; lead?: string },
    by?: string,
  ): Promise<FlowRunRow> {
    const found = await this.flowRun(runRef);
    if (!found) throw new UsageError(`there's no flow run ${runRef}`);
    if (found.driver !== 'script') {
      throw new RefusedError(`flow run ${found.id} isn't a script's: its steps are its file's`, {
        fix: `change the flow's file for its next run, or \`${COMMAND} flow stop ${shortRef(found.id)}\``,
      });
    }
    this.checkFlowCaller(found, 'change');
    const mod = await this.loadFlowModule();
    const hash = mod.flowVersionHash(change.source);
    const who = by ?? this.callerRef() ?? actorOf(this.caller);
    this.db.write(`change the script of ${found.id}`, () => {
      const run = this.flowRunInside(found.id)!;
      if (run.state === 'ended') throw new RefusedError(`flow run ${run.id} has ended`);
      this.flowVersionInside(run.flow, hash, change.source, true);
      this.flowRowInside(
        FLOW_EVENTS.edit,
        {
          run: run.id,
          by: who,
          patch: {
            how: change.how,
            from: run.version,
            to: hash,
            ...(change.why === undefined ? {} : { why: change.why }),
            ...(change.lead === undefined ? {} : { lead: change.lead }),
            ...(change.lead !== undefined || this.caller.kind === 'run' ? { byAgent: true } : {}),
          },
        },
        run.project,
      );
      this.flowRowInside(
        FLOW_EVENTS.driver,
        {
          run: run.id,
          driver: 'script',
          version: hash,
          epoch: change.how === 'goOn' ? run.epoch + 1 : run.epoch,
        },
        run.project,
      );
      this.scriptDropWaitsInside(run);
      this.scriptGoOnInside(run.id, 'its script was changed', who);
    });
    return this.flowRunInside(found.id)!;
  }

  /** What the lead decided when it left the plan as it is, so the same doubt doesn't wake it again (P74). */
  async scriptDecided(runId: string, patch: Record<string, unknown>): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness records this');
    this.db.write(`record a decision on ${runId}`, () => {
      const run = this.flowRunInside(runId);
      if (run) this.flowRowInside(FLOW_EVENTS.edit, { run: runId, by: 'core', patch }, run.project);
    });
  }

  /** A cost warning told to you for a flow run (`flow.warn`); sets `flow_cost.warned`. */
  async warnFlow(run: string, what: string): Promise<void> {
    if (this.caller.kind !== 'core') throw new RefusedError('only the harness warns about a flow');
    this.db.write('warn about a flow', () => {
      this.flowRowInside(FLOW_EVENTS.warn, { run, what }, this.flowRunInside(run)?.project ?? null);
    });
  }

  /** Sums a flow run's cost from its goal's usage rows into `flow_cost`. Inside a write. */
  private flowCostInside(goal: string | null): void {
    if (goal === null) return;
    const run = this.db.prepare('SELECT id FROM flow_runs WHERE goal = ?').get(goal);
    if (!run) return;
    const sum = this.db
      .prepare(
        `SELECT coalesce(sum(coalesce(json_extract(amounts, '$.cost_usd'), 0)), 0) AS money,
           coalesce(sum(coalesce(json_extract(amounts, '$.input'), 0) + coalesce(json_extract(amounts, '$.output'), 0)
             + coalesce(json_extract(amounts, '$.cache_write'), 0)), 0) AS tokens,
           coalesce(sum(CASE unit WHEN 'tokens'
             THEN coalesce(json_extract(amounts, '$.input'), 0) + coalesce(json_extract(amounts, '$.output'), 0)
             ELSE coalesce(json_extract(amounts, '$.runs'), 1) END), 0) AS quota
         FROM usage WHERE goal = ?`,
      )
      .get(goal)!;
    this.db
      .prepare(
        `INSERT INTO flow_cost (run, money, tokens, quota) VALUES (?, ?, ?, ?)
         ON CONFLICT (run) DO UPDATE SET money = excluded.money, tokens = excluded.tokens, quota = excluded.quota`,
      )
      .run(String(run.id), Number(sum.money), Number(sum.tokens), Number(sum.quota));
  }

  /** Rebuilds the flow tables from history (not `flow_cost`, which is rebuilt with the usage caches). */
  async rebuildFlows(): Promise<void> {
    this.guardRun('rebuild the ledger');
    this.db.write('rebuild flows', () => this.rebuildFlowsInside());
  }

  private rebuildFlowsInside(): void {
    this.db.sql.exec(
      'DELETE FROM flow_runs; DELETE FROM flow_versions; DELETE FROM flow_edits; DELETE FROM flow_entries; DELETE FROM flow_answers; DELETE FROM flow_outputs;',
    );
    const types = Object.values(FLOW_EVENTS);
    const rows = this.db
      .prepare(
        `SELECT * FROM history WHERE type IN (${types.map(() => '?').join(', ')}) ${CHAIN_ORDER}`,
      )
      .all(...types)
      .map(toRow);
    for (const row of rows) this.replayFlow(row);
  }

  /** Applies one `flow.*` row to the flow tables (a rebuild, or the write itself). Inside a write. */
  private replayFlow(row: HistoryRow): void {
    const body = row.body as Record<string, unknown>;
    const text = (key: string): string | null =>
      typeof body[key] === 'string' ? (body[key] as string) : null;
    switch (row.type) {
      case FLOW_EVENTS.version:
        if (text('flow') === null || text('hash') === null) break;
        this.db
          .prepare(
            `INSERT OR IGNORE INTO flow_versions (flow, hash, blob, recorded_at, valid, seq, history_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            text('flow'),
            text('hash'),
            text('source') ?? '',
            row.at,
            body.valid === false ? 0 : 1,
            row.seq,
            row.id,
          );
        break;
      case FLOW_EVENTS.started:
        if (text('run') === null || text('goal') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO flow_runs (id, goal, flow, version, pin, input, input_kind, project, parent_entry,
               driver, epoch, state, why, started_by, started_at, ended_at, history_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '', ?, ?, NULL, ?)`,
          )
          .run(
            text('run'),
            text('goal'),
            text('flow') ?? '',
            text('version') ?? '',
            text('pin') ?? '',
            text('input') ?? '',
            body.input_kind === 'file' ? 'file' : 'text',
            row.project,
            text('parent_entry') ?? '',
            text('driver') ?? 'harness',
            (FLOW_STATES as readonly unknown[]).includes(body.state)
              ? (body.state as string)
              : 'running',
            text('started_by') ?? row.actor,
            row.at,
            row.id,
          );
        this.db.prepare('INSERT OR IGNORE INTO flow_cost (run) VALUES (?)').run(text('run'));
        break;
      case FLOW_EVENTS.entry:
        if (body.retried === true) {
          this.db
            .prepare('UPDATE flow_entries SET retry = ?, due_at = coalesce(?, due_at) WHERE id = ?')
            .run(Number(body.errors ?? 0), text('due_at'), text('entry'));
          break;
        }
        if (text('entry') === null || text('run') === null || text('step') === null) break;
        this.db
          .prepare(
            `INSERT OR IGNORE INTO flow_entries (id, run, step, pass, n, task, from_entry, via, branch, fork, retry,
               carried_from, due_at, created_at, seq, history_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            text('entry'),
            text('run'),
            text('step'),
            Number(body.pass ?? 1),
            Number(body.n ?? 1),
            text('task') ?? '',
            text('from_entry') ?? '',
            text('via') ?? '',
            text('branch') ?? '',
            text('fork') ?? '',
            Number(body.retry ?? 0),
            text('carried_from') ?? '',
            text('due_at'),
            row.at,
            row.seq,
            row.id,
          );
        break;
      case FLOW_EVENTS.answer:
        if (text('entry') === null) break;
        if (body.late === true) {
          this.db
            .prepare('UPDATE flow_answers SET late = late + 1 WHERE entry = ?')
            .run(text('entry'));
          break;
        }
        this.db
          .prepare(
            `INSERT OR IGNORE INTO flow_answers (entry, run, answer, source, raw, at, late, seq, history_id)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          )
          .run(
            text('entry'),
            text('run') ?? '',
            text('answer') ?? '',
            text('source') ?? 'report',
            text('raw') ?? '',
            row.at,
            row.seq,
            row.id,
          );
        break;
      case FLOW_EVENTS.output:
        if (text('run') === null || text('name') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO flow_outputs (run, seq, name, entry, kind, value, bytes, history_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            text('run'),
            row.seq,
            text('name'),
            text('entry') ?? '',
            body.kind === 'file' ? 'file' : 'text',
            text('value') ?? '',
            Number(body.bytes ?? 0),
            row.id,
          );
        break;
      case FLOW_EVENTS.edit:
        if (text('run') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO flow_edits (run, seq, patch, by, at, history_id) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            text('run'),
            row.seq,
            typeof body.patch === 'string' ? body.patch : JSON.stringify(body.patch ?? null),
            text('by') ?? row.actor,
            row.at,
            row.id,
          );
        break;
      case FLOW_EVENTS.state:
        if ((FLOW_STATES as readonly unknown[]).includes(body.state)) {
          this.db
            .prepare(
              `UPDATE flow_runs SET state = ?, why = ?, ended_at = CASE WHEN ? = 'ended' THEN ? ELSE ended_at END
               WHERE id = ?`,
            )
            .run(text('state'), text('why') ?? '', text('state'), row.at, text('run'));
        }
        break;
      case FLOW_EVENTS.warn:
        if (text('run') === null) break;
        this.db
          .prepare(
            `INSERT INTO flow_cost (run, warned) VALUES (?, 1) ON CONFLICT (run) DO UPDATE SET warned = 1`,
          )
          .run(text('run'));
        break;
      case FLOW_EVENTS.driver:
        if (text('run') === null) break;
        this.db
          .prepare(
            'UPDATE flow_runs SET driver = coalesce(?, driver), epoch = coalesce(?, epoch), version = coalesce(?, version) WHERE id = ?',
          )
          .run(
            text('driver'),
            typeof body.epoch === 'number' ? body.epoch : null,
            text('version'),
            text('run'),
          );
        break;
      default:
        // flow.side: defined for step 9, no cache yet.
        break;
    }
  }

  /**
   * Rebuilds every cache: lane states, tasks, runs, tokens, reports, usage, pools, agents,
   * projects, worktrees and lessons (`antctl ledger rebuild`).
   */
  async rebuild(): Promise<void> {
    await this.rebuildLaneStates();
    await this.rebuildWork();
    // The flow runs come before usage, whose rows the flow runs' cost is summed from.
    await this.rebuildFlows();
    await this.rebuildQuota();
    await this.rebuildRegistry();
    await this.rebuildWorktrees();
    await this.rebuildLessons();
    await this.rebuildRatings();
  }

  /** Rebuilds the caches a row of `type` feeds, if any. Inside a write. */
  private rebuildCachesOf(type: string): void {
    if (type === LANE_STATE) this.rebuildLaneStatesInside();
    if ((Object.values(WORK_EVENTS) as string[]).includes(type)) this.rebuildWorkInside();
    if ((Object.values(GOAL_EVENTS) as string[]).includes(type)) this.rebuildWorkInside();
    if ((Object.values(INBOX_EVENTS) as string[]).includes(type)) this.rebuildWorkInside();
    if ((Object.values(SESSION_EVENTS) as string[]).includes(type)) this.rebuildWorkInside();
    if ((Object.values(FLOW_EVENTS) as string[]).includes(type)) this.rebuildFlowsInside();
    if ((Object.values(QUOTA_EVENTS) as string[]).includes(type)) this.rebuildQuotaInside();
    if ((Object.values(REGISTRY_EVENTS) as string[]).includes(type)) this.rebuildRegistryInside();
    if ((Object.values(WORKTREE_EVENTS) as string[]).includes(type)) this.rebuildWorktreesInside();
    if ((Object.values(LESSON_EVENTS) as string[]).includes(type)) this.rebuildLessonsInside();
    if (type === SCORE_EVENTS.rated) this.rebuildRatingsInside();
  }

  /** The snapshots in `ledger/backups/`, oldest first, kept replaced databases included. */
  async snapshots(): Promise<string[]> {
    return snapshotFiles(this.shared.file);
  }

  /**
   * Takes today's snapshot with `VACUUM INTO`, then checkpoints the WAL (FR-12.24), and keeps the
   * last `keep`. Without `replace`, an existing snapshot of today is left as it is.
   */
  async snapshot(
    options: { replace?: boolean; keep?: number; now?: Date } = {},
  ): Promise<Snapshot> {
    const name = `${localDate(options.now ?? new Date())}.db`;
    const taken = await takeSnapshot(this.db.sql, this.shared.file, name, options.replace ?? true);
    const removed = taken ? pruneSnapshots(this.shared.file, options.keep ?? KEEP_SNAPSHOTS) : [];
    return { name, file: path.join(backupsDir(this.shared.file), name), taken, removed };
  }

  /**
   * Inside a restore, with the snapshot attached as `snap`: the limit, grant and registry rows of
   * this ledger the snapshot doesn't hold, in chain order. A row counts as held when the snapshot
   * has it, or a copy an earlier restore made of the same original.
   */
  private newerThanSnapshot(): HistoryRow[] {
    return this.db
      .prepare(
        `SELECT * FROM main.history h WHERE h.type IN (${KEPT_BY_RESTORE.map(() => '?').join(', ')})
         AND NOT EXISTS (
           SELECT 1 FROM snap.history s
           WHERE s.id = coalesce(json_extract(h.body, '$.restored.id'), h.id)
              OR json_extract(s.body, '$.restored.id') = coalesce(json_extract(h.body, '$.restored.id'), h.id)
         ) ORDER BY h.machine, h.seq`,
      )
      .all(...KEPT_BY_RESTORE)
      .map(toRow);
  }

  /**
   * Restores the snapshot `name` (FR-12.26): keeps the current database as
   * `ledger/backups/replaced-<time>.db`; then, in one transaction, refuses while any run is
   * running, copies the snapshot's history, blobs, file cache and cursors back (meta and leases
   * stay), writes a restored row, copies back the limit, grant and registry rows written after the
   * snapshot as `core` rows carrying each original's id, actor and time (FR-03.17, P05 point
   * 0.12), rebuilds every cache from the restored history (FR-12.27) and ends every run token
   * left live in it; then re-anchors. A token issued after the snapshot is gone with its rows.
   * Other connections stay valid: they see the restored rows on their next read. The caller holds
   * the restore and file-history leases.
   */
  async restore(name: string, options: { now?: Date } = {}): Promise<Restored> {
    this.onlyYou('ledger restore');
    const source = findSnapshot(this.shared.file, name);
    const version = await snapshotSchema(source);
    const latest = schemaVersion(this.db.sql);
    if (version > latest) {
      throw new RefusedError(
        `the snapshot ${path.basename(source)} has schema version ${version}, newer than this app's ${latest}`,
        { fix: `update \`${COMMAND}\` to a version that knows it` },
      );
    }
    let from = source;
    if (version < latest) {
      // An older snapshot is migrated in a copy first, so its tables match this ledger's.
      from = path.join(path.dirname(source), `.${path.basename(source)}.${process.pid}.migrating`);
      copyFileSync(source, from);
      await (await Ledger.open(from, { caller: this.caller, log: () => undefined })).close();
    }
    const replaced = `replaced-${localStamp(options.now ?? new Date())}.db`;
    const snapshot = path.basename(source);
    try {
      const { rows, row, kept } = await restoreTables(
        this.db,
        this.shared.file,
        from,
        replaced,
        (copy) => {
          // Checked in the same transaction as the copy, so no run starts in between.
          const running = this.db
            .prepare(
              "SELECT id, lane FROM runs WHERE state = 'running' ORDER BY started_at LIMIT 1",
            )
            .get();
          if (running) {
            throw new RefusedError(
              `run ${String(running.id)} on ${String(running.lane)} is running, so restoring now isn't safe`,
              {
                fix: `wait for it to end; a run whose command is gone is ended by \`${COMMAND} status\``,
              },
            );
          }
          // Limits, grants and the registry written since the snapshot stay (P05 point 0.12).
          const newer = this.newerThanSnapshot();
          const rows = copy();
          const row = this.insertRow(
            this.prepareEvent(
              {
                type: CHAIN_EVENTS.restored,
                body: { snapshot, replaced, rows, kept: newer.length },
              },
              true,
            ),
          );
          for (const old of newer) {
            this.insertRow(
              this.prepareEvent(
                {
                  type: old.type,
                  body: {
                    ...(old.body as Record<string, unknown>),
                    restored: restoredFrom(old) ?? { id: old.id, actor: old.actor, at: old.at },
                  },
                  ...(old.project === null ? {} : { project: old.project }),
                },
                false,
                coreCaller(),
              ),
            );
          }
          this.rebuildLaneStatesInside();
          this.rebuildWorkInside();
          this.rebuildFlowsInside();
          this.rebuildQuotaInside();
          this.rebuildRegistryInside();
          this.rebuildLessonsInside();
          // No run runs now, so no token from the restored history may work again.
          const why = `the ledger was restored from the snapshot ${snapshot}`;
          for (const raw of this.db
            .prepare('SELECT hash, run, task FROM run_tokens WHERE revoked_at IS NULL')
            .all()) {
            this.revokeInside(this.revokeEvent(raw, why));
          }
          return { rows, row, kept: newer.length };
        },
      );
      const reanchored = await this.reanchor(`restored the snapshot ${snapshot}`);
      return { snapshot, replaced, rows, row, kept, reanchored };
    } finally {
      if (from !== source) {
        for (const suffix of ['', '-wal', '-shm']) rmSync(`${from}${suffix}`, { force: true });
      }
    }
  }

  /**
   * Inside a write: moves `entity` to `to` when ADR-0022's table allows it from its current state
   * (`from` given for a row inserted in the same transaction), writing the `transition` row and
   * the cache; otherwise returns the refusal.
   */
  private moveInside(
    entity: Entity,
    id: string,
    to: string,
    cause: string,
    options:
      | boolean
      | {
          why?: string | undefined;
          cascade?: boolean;
          /** For `waiting-quota`: what the task waits for (FR-13.12, P10 point 0.9). */
          wait?: Record<string, unknown> | undefined;
          /**
           * The flow engine (or the end of a flow entry's run, which it handles itself) moves this
           * task: no answer is written for the move.
           */
          byFlow?: boolean;
          /** The answer of a script's step moves its own task, which may have had no run (P74). */
          scriptStep?: boolean;
        } = false,
  ): HistoryRow | Refusal {
    const isNew = options === true;
    const {
      why,
      cascade = true,
      wait,
      byFlow = false,
      scriptStep = false,
    } = typeof options === 'object' ? options : {};
    let from: string | null;
    if (entity === 'goal') {
      from = this.goalInside(id)?.state ?? null;
      if (from === null) {
        return new Refusal({ entity, id, from: null, to, cause }, `there's no goal ${id}`);
      }
    } else {
      const table = entity === 'task' ? 'tasks' : 'runs';
      const current = this.db.prepare(`SELECT state FROM ${table} WHERE id = ?`).get(id);
      if (!current && !isNew) {
        return new Refusal({ entity, id, from: null, to, cause }, `there's no ${entity} ${id}`);
      }
      from = isNew || !current ? null : String(current.state);
    }
    if (!allowedMove(entity, from, to, scriptStep)) {
      const what = from === null ? `a new ${entity} can't start as ${to}` : `${from} → ${to}`;
      return new Refusal(
        { entity, id, from, to, cause },
        `${entity} ${id} can't move ${what}${from !== null && entity === 'task' && isFinalTask(from) ? ': it is final' : ''}`,
      );
    }
    if (entity === 'task' && isFinalTask(to)) {
      // A task is never final while one of its runs is running (FR-09.10, ADR-0022).
      const live = this.db
        .prepare("SELECT id FROM runs WHERE task = ? AND state = 'running' LIMIT 1")
        .get(id);
      if (live) {
        return new Refusal(
          { entity, id, from, to, cause },
          `task ${id} can't be ${to} while its run ${String(live.id)} is running`,
        );
      }
    }
    const row = this.insertRow(
      this.prepareEvent(
        {
          type: WORK_EVENTS.transition,
          body: {
            entity,
            id,
            from,
            to,
            cause,
            ...(why === undefined ? {} : { why }),
            ...(wait === undefined ? {} : { wait }),
          },
        },
        false,
      ),
    );
    this.replayWork(row);
    // An urgent task's lane question goes once the task leaves waiting for quota (FR-13.13).
    if (entity === 'task' && from === 'waiting-quota' && to !== 'waiting-quota') {
      for (const raw of this.db
        .prepare(
          `SELECT r.id FROM requests r JOIN history h ON h.id = r.history_id
           WHERE r.task = ? AND r.state = 'open' AND json_extract(h.body, '$.purpose') = 'quota-lane'`,
        )
        .all(id)) {
        this.withdrawRequestInside(String(raw.id), `task ${id} is ${to}`);
      }
    }
    if (entity === 'task')
      this.afterTaskMoveForPeopleInside(id, to as TaskState, row, cause, cascade);
    if (entity === 'task' && cascade) this.afterTaskMoveInside(id, to as TaskState);
    // A move of a flow entry's task outside a run's end is an answer of its own (P26 point 5).
    if (entity === 'task' && !byFlow) this.flowTaskMovedInside(id, from, to as TaskState, cause);
    return row;
  }

  /**
   * What a task's move means for people (ADR-0024, ADR-0026; P06 point 0.10), in its transaction:
   * a final task's open requests are withdrawn; a task going to `awaiting-assigner` other than by
   * its report is a notice for its assigner; the goal's last task becoming final is a notice for
   * its planner. Inside a write.
   */
  private afterTaskMoveForPeopleInside(
    id: string,
    to: TaskState,
    row: HistoryRow,
    cause: string,
    cascade: boolean,
  ): void {
    if (isFinalTask(to)) this.withdrawInside('task', id, `task ${id} is ${to}`);
    const task = this.db.prepare('SELECT goal, assigner, owner FROM tasks WHERE id = ?').get(id);
    if (!task || typeof task.goal !== 'string') return;
    const goal = task.goal;
    if (to === 'awaiting-assigner' && cause !== 'report') {
      // A stop under a stopped flow step is told to no one: it would wake them.
      const quiet = (cause === 'stop' || cause === 'stopped') && this.underStoppedStepInside(id);
      const recipient = quiet ? undefined : this.assignerRecipient(String(task.assigner));
      if (recipient !== undefined) {
        this.itemInside({
          to: recipient,
          kind: 'notice',
          about: row,
          from: 'core',
          goal,
          task: id,
        });
      }
    }
    if (!isFinalTask(to) || !cascade) return;
    const open = this.db
      .prepare(
        'SELECT g.planner, g.closed, g.process, g.process_mode, g.flow_run FROM goals g WHERE g.id = ?',
      )
      .get(goal);
    if (!open || open.closed !== null) return;
    // A goal in flow mode skips the planner's notice and the one-off close: its flow run closes it
    // (P26 point 3, core-design section 11 point 1).
    if (open.flow_run !== '') return;
    if (this.goalTaskStates(goal).every((state) => isFinalTask(state))) {
      // A process's own goal (FR-11.19): a one-time process's closes `done` with its task; a
      // standing one stays open, and neither tells its planner (its reports reach it as they say).
      if (typeof open.process === 'string') {
        if (open.process_mode === 'once') {
          this.moveInside('goal', goal, 'done', 'process task final', {
            why: `the one firing of process ${open.process} is ${to}`,
          });
          this.withdrawInside('goal', goal, `goal ${goal} is done`);
        }
        return;
      }
      // A one-off goal (FR-09.30) is done with its task, with no planner run.
      if (this.oneOffGoalInside(goal)) {
        this.moveInside('goal', goal, 'done', 'one-off task final', {
          why: `its one task ${id} is ${to}`,
        });
        this.withdrawInside('goal', goal, `goal ${goal} is done`);
        return;
      }
      const planner = this.assignerRecipient(String(open.planner));
      if (planner === undefined) return;
      this.itemInside({
        to: planner,
        kind: 'notice',
        about: row,
        from: 'core',
        goal,
        task: id,
      });
    }
  }

  /** True when `goal` was created as a one-off goal (FR-09.30). Inside a write. */
  private oneOffGoalInside(goal: string): boolean {
    const raw = this.db
      .prepare(
        `SELECT body FROM history WHERE type = ? AND json_extract(body, '$.goal') = ? LIMIT 1`,
      )
      .get(GOAL_EVENTS.created, goal);
    return (
      raw !== undefined && (JSON.parse(String(raw.body)) as { one_off?: unknown }).one_off === true
    );
  }

  /**
   * What a task reaching a final state does to the tasks waiting for it (FR-09.04, FR-09.27; P06
   * point 0.8): a queued task waiting for it goes to `awaiting-assigner` unless it's `done`; a task
   * `blocked` on it is queued when it's `done`, else goes to `awaiting-assigner`. Inside a write.
   */
  private afterTaskMoveInside(id: string, to: TaskState): void {
    if (!isFinalTask(to)) return;
    if (to !== 'done') {
      const waiting = this.db
        .prepare(
          `SELECT DISTINCT t.id FROM tasks t, json_each(t.waits_for) w
           WHERE w.value = ? AND t.state = 'queued' ORDER BY t.id`,
        )
        .all(id);
      for (const raw of waiting) {
        this.moveInside('task', String(raw.id), 'awaiting-assigner', `waits for task ${id}`, {
          why: `task ${id} it waits for ended ${to}`,
        });
      }
    }
    const blocked = this.db
      .prepare(
        `SELECT id FROM tasks WHERE state = 'blocked'
         AND json_extract(blocked_on, '$.kind') = 'task' AND json_extract(blocked_on, '$.value') = ?
         ORDER BY id`,
      )
      .all(id);
    for (const raw of blocked) {
      this.moveInside(
        'task',
        String(raw.id),
        to === 'done' ? 'queued' : 'awaiting-assigner',
        `waits for task ${id}`,
        { why: `task ${id} it waits for ended ${to}` },
      );
    }
  }

  /**
   * Runs `fn` in one write; when it returns a refusal, everything it did is rolled back, the
   * refusal is recorded as a `transition.refused` row, and it's thrown as a RefusedError.
   */
  private async writeOrRefuse(label: string, fn: () => HistoryRow | Refusal): Promise<HistoryRow> {
    let refusal: Refusal | undefined;
    try {
      return this.db.write(label, () => {
        const result = fn();
        if (result instanceof Refusal) {
          refusal = result;
          throw result;
        }
        return result;
      });
    } catch (error) {
      if (!(error instanceof Refusal) || refusal === undefined) throw error;
      const prepared = this.prepareEvent(
        { type: WORK_EVENTS.refusedTransition, body: { ...refusal.body, why: refusal.message } },
        false,
      );
      this.db.write('record refused transition', () => this.insertRow(prepared));
      throw new RefusedError(refusal.message);
    }
  }

  /**
   * Refuses (and records) what a run may not do (ADR-0023 point 5); a command calls it before it
   * touches anything outside the ledger, such as a file it would write back.
   */
  guardRun(what: string): void {
    if (this.caller.kind !== 'run') return;
    this.refuseRun({ attempted: what }, `a ${this.caller.runKind} run can't ${what}`);
  }

  /**
   * Ownership (ADR-0023 point 6): a run writes rows about its own run and, when it has one, its
   * own task, and none of the harness's own rows.
   */
  private checkRunScope(event: HistoryEvent): void {
    const caller = this.caller;
    if (caller.kind !== 'run') return;
    const body = event.body as { run?: unknown; task?: unknown } | null;
    if (HARNESS_ONLY.has(event.type)) {
      this.refuseRun({ attempted: event.type }, `only the harness writes ${event.type} rows`);
    }
    const task = body?.task;
    // A run writes about a task only when it's its own, and its agent owns it (FR-09.08).
    const owner =
      typeof task === 'string'
        ? this.db.prepare('SELECT owner FROM tasks WHERE id = ?').get(task)?.owner
        : undefined;
    const ownTask =
      task === undefined ||
      (caller.task !== null &&
        task === caller.task &&
        (!isTaskOwner(owner) || ownsTask(owner, caller.agent)));
    if (body?.run !== caller.run || !ownTask) {
      this.refuseRun(
        { attempted: event.type, about: { run: body?.run ?? null, task: task ?? null } },
        caller.task === null
          ? `a run can write only about its own run (${caller.run})`
          : `a run can write only about its own run and task (${caller.task})`,
      );
    }
  }

  /** A run hands in one report (ADR-0025): a second is refused. Inside the write that stores it. */
  private checkOneReport(event: HistoryEvent): void {
    const run = (event.body as { run?: unknown }).run;
    if (typeof run !== 'string') return;
    if (this.db.prepare('SELECT 1 AS found FROM reports WHERE run = ?').get(run)) {
      throw new RefusedError(`run ${run} has its report already; a run hands in one`);
    }
  }

  private refuseRun(detail: Record<string, unknown>, message: string): never {
    const caller = this.caller as Extract<Caller, { kind: 'run' }>;
    const prepared = this.prepareEvent(
      {
        type: WORK_EVENTS.runRefused,
        body: {
          run: caller.run,
          ...(caller.task === null ? {} : { task: caller.task }),
          ...detail,
          why: message,
        },
      },
      false,
      coreCaller(),
    );
    this.db.write('record refused run write', () => this.insertRow(prepared));
    throw new RefusedError(message);
  }

  /** Applies one history row to the task, run and token caches (a rebuild). Inside a write. */
  private replayWork(row: HistoryRow): void {
    const body = row.body as Record<string, unknown>;
    const text = (key: string): string | null =>
      typeof body[key] === 'string' ? (body[key] as string) : null;
    const list = (key: string): string =>
      JSON.stringify(Array.isArray(body[key]) ? (body[key] as unknown[]) : []);
    switch (row.type) {
      case WORK_EVENTS.taskCreated:
        if (text('task') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO tasks (id, kind, lane, title, assigner, state, created_at, updated_at, history_id,
               goal, project, owner, parent, chain, effort, waits_for, quiet_minutes, plan_key, flow_entry,
               session, started_by)
             VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            text('task'),
            text('kind'),
            text('lane'),
            text('title') ?? '',
            text('assigner') ?? row.actor,
            row.at,
            row.at,
            row.id,
            text('goal'),
            row.project,
            text('owner'),
            text('parent'),
            list('chain'),
            text('effort'),
            list('waits_for'),
            typeof body.quiet_minutes === 'number' ? body.quiet_minutes : null,
            text('key'),
            text('flow_entry') ?? '',
            text('session'),
            text('started_by'),
          );
        break;
      case WORK_EVENTS.taskMoved:
        this.db
          .prepare(
            `UPDATE tasks SET owner = coalesce(?, owner), lane = coalesce(?, lane),
               effort = coalesce(?, effort), updated_at = ? WHERE id = ?`,
          )
          .run(text('owner'), text('lane'), text('effort'), row.at, text('task'));
        break;
      case WORK_EVENTS.taskWaits:
        this.db
          .prepare('UPDATE tasks SET blocked_on = ? WHERE id = ?')
          .run(JSON.stringify({ kind: text('kind'), value: text('value') }), text('task'));
        break;
      case GOAL_EVENTS.created:
        if (text('goal') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO goals (id, text, project, priority, planner, creator, closed, created_at, updated_at, history_id, process, process_mode, flow_run)
             VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            text('goal'),
            text('text') ?? '',
            text('project'),
            text('priority') ?? 'normal',
            text('planner') ?? 'you',
            text('creator') ?? 'you',
            row.at,
            row.at,
            row.id,
            text('process'),
            text('mode'),
            text('flow') ?? '',
          );
        break;
      case INBOX_EVENTS.item:
        if (text('item') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO inbox (id, recipient, goal, task, kind, priority, about, sender, by_run, route, to_run, request, created_at, history_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            text('item'),
            text('to') ?? 'you',
            text('goal'),
            text('task'),
            text('kind') ?? 'notice',
            text('priority') ?? 'normal',
            text('about') ?? '',
            text('from') ?? row.actor,
            text('run'),
            text('route'),
            text('to_run'),
            text('request'),
            row.at,
            row.id,
          );
        break;
      case INBOX_EVENTS.itemPassed:
        this.db
          .prepare('UPDATE inbox SET recipient = ? WHERE id = ?')
          .run(text('to'), text('item'));
        break;
      case INBOX_EVENTS.requestRaised:
        if (text('request') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO requests (id, asker, addressee, goal, task, run, priority, state, created_at, updated_at, history_id, to_task, chain)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
          )
          .run(
            text('request'),
            text('from') ?? row.actor,
            text('to') ?? 'you',
            text('goal'),
            text('task'),
            text('run'),
            text('priority') ?? 'normal',
            row.at,
            row.at,
            row.id,
            text('to_task'),
            list('chain'),
          );
        break;
      case INBOX_EVENTS.requestAnswered:
        this.db
          .prepare(
            `UPDATE requests SET state = 'answered', answered_by = ?, answer_row = ?, updated_at = ? WHERE id = ?`,
          )
          .run(text('by') ?? row.actor, row.id, row.at, text('request'));
        break;
      case INBOX_EVENTS.requestWithdrawn:
        this.db
          .prepare(`UPDATE requests SET state = 'withdrawn', updated_at = ? WHERE id = ?`)
          .run(row.at, text('request'));
        break;
      case INBOX_EVENTS.requestPassed:
        this.db
          .prepare('UPDATE requests SET addressee = ?, updated_at = ? WHERE id = ?')
          .run(text('to'), row.at, text('request'));
        break;
      case INBOX_EVENTS.requestUp:
        this.db
          .prepare(
            'UPDATE requests SET addressee = ?, to_task = ?, chain = ?, updated_at = ? WHERE id = ?',
          )
          .run(text('to') ?? 'you', text('to_task'), list('chain'), row.at, text('request'));
        break;
      case SESSION_EVENTS.started:
        if (text('session') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO sessions (id, key, folder, tool, pid, terminal, main, started_at, ended_at, history_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(
            text('session'),
            text('key') ?? '',
            text('folder') ?? '',
            text('tool') ?? 'shell',
            typeof body.pid === 'number' ? body.pid : null,
            text('terminal'),
            body.main === true ? 1 : 0,
            row.at,
            row.id,
          );
        break;
      case SESSION_EVENTS.main:
        this.db
          .prepare('UPDATE sessions SET main = 0 WHERE folder = ? AND main = 1')
          .run(text('folder') ?? '');
        this.db.prepare('UPDATE sessions SET main = 1 WHERE id = ?').run(text('session'));
        break;
      case SESSION_EVENTS.ended:
        this.db
          .prepare('UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL')
          .run(row.at, text('session'));
        break;
      case SESSION_EVENTS.terminal:
        this.db
          .prepare('UPDATE sessions SET terminal = ? WHERE id = ?')
          .run(text('terminal'), text('session'));
        break;
      case SESSION_EVENTS.active:
        this.db
          .prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?')
          .run(row.at, text('session'));
        break;
      case SESSION_EVENTS.name:
        this.db
          .prepare('UPDATE sessions SET name = ? WHERE id = ?')
          .run(text('name'), text('session'));
        break;
      case SESSION_EVENTS.left:
        this.db
          .prepare('UPDATE sessions SET left_at = ? WHERE id = ? AND left_at IS NULL')
          .run(row.at, text('session'));
        break;
      case SESSION_EVENTS.joined:
        this.db.prepare('UPDATE sessions SET left_at = NULL WHERE id = ?').run(text('session'));
        break;
      case SESSION_EVENTS.routed:
        this.db
          .prepare('UPDATE requests SET routed_to = ? WHERE id = ?')
          .run(text('session'), text('request'));
        break;
      case SESSION_EVENTS.told:
        for (const item of Array.isArray(body.items) ? body.items : []) {
          if (typeof item !== 'string') continue;
          this.db
            .prepare(
              'INSERT OR IGNORE INTO session_told (session, item, how, at) VALUES (?, ?, ?, ?)',
            )
            .run(text('session'), item, text('how') === 'seen' ? 'seen' : 'delivered', row.at);
        }
        break;
      case INBOX_EVENTS.assignerPassed:
        this.db
          .prepare('UPDATE tasks SET assigner = ?, updated_at = ? WHERE id = ?')
          .run(text('assigner'), row.at, text('task'));
        break;
      case GOAL_EVENTS.priority:
        this.db
          .prepare('UPDATE goals SET priority = ?, updated_at = ? WHERE id = ?')
          .run(text('priority'), row.at, text('goal'));
        break;
      case GOAL_EVENTS.planner:
        this.db
          .prepare('UPDATE goals SET planner = ?, updated_at = ? WHERE id = ?')
          .run(text('planner'), row.at, text('goal'));
        break;
      case WORK_EVENTS.transition:
        if (body.entity === 'task') {
          this.db
            .prepare(
              `UPDATE tasks SET state = ?, updated_at = ?, history_id = ?,
                 blocked_on = CASE WHEN ? = 'blocked' THEN blocked_on ELSE NULL END WHERE id = ?`,
            )
            .run(text('to'), row.at, row.id, text('to'), text('id'));
        } else if (body.entity === 'run') {
          this.db.prepare('UPDATE runs SET state = ? WHERE id = ?').run(text('to'), text('id'));
        } else if (body.entity === 'goal') {
          this.db
            .prepare('UPDATE goals SET closed = ?, updated_at = ? WHERE id = ?')
            .run(text('to'), row.at, text('id'));
        }
        break;
      case WORK_EVENTS.runStarted: {
        const holder = (body.holder ?? {}) as { pid?: unknown; started_at?: unknown };
        this.db
          .prepare(
            `INSERT OR REPLACE INTO runs (id, task, lane, kind, state, effort, effort_used, started_at, history_id, holder_pid, holder_started_at, agent, pipe, runtime, external, credentials, ask, space)
             VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            text('run'),
            text('task'),
            text('lane'),
            text('kind'),
            text('effort'),
            text('effort_used'),
            row.at,
            row.id,
            typeof holder.pid === 'number' ? holder.pid : null,
            typeof holder.started_at === 'string' ? holder.started_at : null,
            text('agent'),
            text('pipe'),
            text('runtime'),
            body.external === true ? 1 : 0,
            Array.isArray(body.credentials) ? JSON.stringify(body.credentials) : null,
            body.ask === true ? 1 : 0,
            text('space'),
          );
        break;
      }
      case WORK_EVENTS.runTerminal:
        this.db
          .prepare('UPDATE runs SET terminal = ?, terminal_name = ? WHERE id = ?')
          .run(text('address'), text('name'), text('run'));
        break;
      case WORK_EVENTS.runProcess: {
        if (typeof body.pid !== 'number' || text('started_at') === null) break;
        const launcher = (body.launcher ?? {}) as { pid?: unknown; started_at?: unknown };
        this.db
          .prepare(
            `UPDATE runs SET pid = ?, pid_started_at = ?, launcher_pid = coalesce(?, launcher_pid),
               launcher_started_at = coalesce(?, launcher_started_at) WHERE id = ?`,
          )
          .run(
            body.pid,
            text('started_at'),
            typeof launcher.pid === 'number' ? launcher.pid : null,
            typeof launcher.started_at === 'string' ? launcher.started_at : null,
            text('run'),
          );
        break;
      }
      case WORK_EVENTS.runRuntime:
        this.db
          .prepare('UPDATE runs SET runtime = ? WHERE id = ?')
          .run(text('runtime'), text('run'));
        break;
      case WORK_EVENTS.runSession:
        this.db
          .prepare('UPDATE runs SET session = ? WHERE id = ?')
          .run(text('session'), text('run'));
        break;
      case WORK_EVENTS.runEnded:
        this.db
          .prepare('UPDATE runs SET end_reason = ?, ended_at = ? WHERE id = ?')
          .run(text('reason'), row.at, text('run'));
        this.commitOutputInside(row);
        break;
      case WORK_EVENTS.tokenIssued:
        this.db
          .prepare(
            'INSERT OR REPLACE INTO run_tokens (hash, run, task, turn, issued_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(text('hash'), text('run'), text('task'), Number(body.turn ?? 0), row.at);
        break;
      case WORK_EVENTS.tokenRevoked:
        this.db
          .prepare('UPDATE run_tokens SET revoked_at = ? WHERE hash = ?')
          .run(row.at, text('hash'));
        break;
      case WORK_EVENTS.report: {
        const run = text('run');
        if (run === null || text('task') === null) break;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO reports (run, task, status, summary, unsure, next, via, at, history_id, answer)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            run,
            text('task'),
            text('status'),
            text('summary'),
            text('unsure'),
            text('next'),
            text('via'),
            row.at,
            row.id,
            text('answer'),
          );
        this.db.prepare('DELETE FROM report_outputs WHERE run = ?').run(run);
        const outputs = Array.isArray(body.outputs) ? (body.outputs as unknown[]) : [];
        const insert = this.db.prepare(
          'INSERT INTO report_outputs (run, n, type, value) VALUES (?, ?, ?, ?)',
        );
        outputs.forEach((output, n) => {
          const { type, value } = (output ?? {}) as { type?: unknown; value?: unknown };
          if (typeof type === 'string' && typeof value === 'string')
            insert.run(run, n, type, value);
        });
        break;
      }
    }
  }

  /**
   * Applies one usage or pool row to the usage, pool-window and pool-state caches. Inside a write;
   * the runs cache is current, so a usage row without its effort takes its run's.
   */
  private replayQuota(row: HistoryRow): void {
    const body = row.body as Record<string, unknown>;
    const text = (key: string): string | null =>
      typeof body[key] === 'string' ? (body[key] as string) : null;
    const pool = text('pool');
    if (pool === null) return;
    // A limit check of its own moves the pool's windows and nothing else (P32).
    if (row.type === QUOTA_EVENTS.report) {
      this.windowsInside(pool, row, body);
      return;
    }
    if (row.type === QUOTA_EVENTS.disowned) {
      const names = Array.isArray(body.windows) ? (body.windows as unknown[]) : [];
      for (const name of names) {
        if (typeof name !== 'string') continue;
        this.db.prepare('DELETE FROM pool_windows WHERE pool = ? AND name = ?').run(pool, name);
      }
      return;
    }
    if (row.type === QUOTA_EVENTS.usage) {
      const run = text('run');
      if (run === null || text('lane') === null) return;
      const effort =
        text('effort_used') ??
        this.db.prepare('SELECT effort_used FROM runs WHERE id = ?').get(run)?.effort_used;
      this.db
        .prepare(
          `INSERT OR REPLACE INTO usage (run, task, lane, pool, goal, effort_used, unit, source, amounts, at, history_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run,
          text('task'),
          text('lane'),
          pool,
          text('goal'),
          typeof effort === 'string' ? effort : null,
          text('unit') ?? 'runs',
          text('source') ?? 'estimated',
          JSON.stringify(body.amounts ?? {}),
          row.at,
          row.id,
        );
      this.flowCostInside(text('goal'));
    } else {
      const state = text('state');
      if (!(POOL_STATES as readonly (string | null)[]).includes(state)) return;
      // A new state frees the gate: no probe is going while a pool goes out or comes back. A pool
      // found probing again (two runs checked its reset at once) keeps its one run (FR-13.18).
      this.db
        .prepare(
          `INSERT INTO pool_states (pool, state, until, attempts, at, history_id, probe_run) VALUES (?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (pool) DO UPDATE SET state = excluded.state, until = excluded.until,
             attempts = excluded.attempts, at = excluded.at, history_id = excluded.history_id,
             probe_run = CASE WHEN pool_states.state = 'probing' AND excluded.state = 'probing'
               THEN pool_states.probe_run ELSE NULL END`,
        )
        .run(pool, state, text('until'), Number(body.attempts ?? 0), row.at, row.id);
    }
    this.windowsInside(pool, row, body);
  }

  /** Stores the window shares a row reports on `pool` (ADR-0030 point 4). */
  private windowsInside(pool: string, row: HistoryRow, body: Record<string, unknown>): void {
    const windows = Array.isArray(body.windows) ? (body.windows as unknown[]) : [];
    const upsert = this.db.prepare(
      `INSERT OR REPLACE INTO pool_windows (pool, name, period, minutes, used, resets_at, at, history_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const raw of windows) {
      const window = (raw ?? {}) as Record<string, unknown>;
      if (typeof window.name !== 'string' || typeof window.used !== 'number') continue;
      upsert.run(
        pool,
        window.name,
        typeof window.period === 'string' ? window.period : null,
        typeof window.minutes === 'number' ? window.minutes : null,
        window.used,
        typeof window.resetsAt === 'string' ? window.resetsAt : null,
        row.at,
        row.id,
      );
    }
  }

  /**
   * Sets one lane's state inside a write: a `lane.state` row and the cache, unless it's in that
   * state with that reset already, or `unless` or `only` leaves it alone. Returns the row written.
   */
  private laneStateInside(change: LaneStateChange): HistoryRow | undefined {
    const now = this.db.prepare('SELECT * FROM lane_states WHERE lane = ?').get(change.lane);
    const previous = now === undefined ? null : (String(now.state) as LaneState);
    if (previous !== null && previous !== change.state && change.unless?.includes(previous)) {
      return undefined;
    }
    if (change.only && (previous === null || !change.only.includes(previous))) return undefined;
    const before: LaneFacts =
      now === undefined
        ? { installed: null, quota: 'fine', until: null, pauses: [] }
        : cachedFacts(now);
    const facts = changedFacts(before, change);
    const same =
      now !== undefined &&
      facts.installed === before.installed &&
      facts.quota === before.quota &&
      facts.until === before.until &&
      (facts.capped === true) === (before.capped === true) &&
      facts.pauses.length === before.pauses.length &&
      facts.pauses.every((p) => before.pauses.includes(p));
    if (same) return undefined;
    const state = laneStateOf(facts);
    const body: Record<string, unknown> = { lane: change.lane, state, previous };
    if (change.reason !== undefined) body.reason = change.reason;
    body.installed = facts.installed;
    body.quota = facts.quota;
    if (facts.until !== null) body.until = facts.until;
    if (state === 'paused') body.pauses = facts.pauses;
    if (facts.capped === true) body.capped = true;
    if (facts.pauses.includes('adapter') && !before.pauses.includes('adapter')) {
      // Recorded as what it is, with its run, not recognised by the reason's words (ADR-0017).
      body.cause = 'adapter-failure';
      body.run = change.run ?? null;
    }
    const row = this.insertRow(this.prepareEvent({ type: LANE_STATE, body }, false));
    this.writeLaneState(row, change.lane, facts);
    return row;
  }

  /** Stamps, redacts and canonicalises an event, outside any transaction. */
  private prepareEvent(event: HistoryEvent, own: boolean, caller = this.caller): PreparedEvent {
    checkEvent(event, own);
    // Whatever method asks: a tool's flags are yours alone; a restore copies your rows as `core`.
    if (
      TOOL_FLAG_TYPES.has(event.type) &&
      !(caller.kind === 'owner' && caller.through === undefined) &&
      !(caller.kind === 'core' && 'restored' in event.body)
    ) {
      throw new RefusedError(`only you write ${event.type} rows`);
    }
    const { actor, origin } = stamp(caller);
    // A `desk` acts as you; its run goes beside the row, for its usage (ADR-0023 point 4).
    const body =
      caller.kind === 'local' && caller.desk !== undefined && !('desk' in event.body)
        ? { ...event.body, desk: caller.desk }
        : event.body;
    // A change the owner gave through a session records which one (P44 point 1).
    const through =
      caller.kind === 'owner' && caller.through !== undefined && !('through' in body)
        ? { ...body, through: caller.through }
        : body;
    const { value, redactions } = redactJson(through, this.patterns());
    return {
      type: event.type,
      actor,
      origin,
      project: event.project ?? null,
      bodyText: canonicalJson(value),
      redactions,
    };
  }

  /** Inserts a prepared event as the next row of this machine's chain. Inside a write transaction. */
  private insertRow(event: PreparedEvent): HistoryRow {
    const { machine } = this.shared;
    const last = this.db
      .prepare('SELECT seq, hash FROM history WHERE machine = ? ORDER BY seq DESC LIMIT 1')
      .get(machine);
    const seq = last ? Number(last.seq) + 1 : 1;
    const now = Date.now();
    const at = new Date(now).toISOString();
    const id = uuidv7(now);
    const { type, project, bodyText } = event;
    const { actor, origin } = this.stepWriting ?? event;
    const fields = { id, machine, seq, type, at, actor, origin, project };
    const digest = storedRowDigest(fields, bodyText);
    const hash = chainHash(last ? String(last.hash) : GENESIS_HASH, digest);
    this.db
      .prepare(
        `INSERT INTO history (id, machine, seq, type, at, actor, origin, project, body, digest, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, machine, seq, type, at, actor, origin, project, bodyText, digest, hash);
    return { ...fields, body: JSON.parse(bodyText) as unknown, digest, hash };
  }

  /** A conditional insert: the new lease, or undefined when someone holds it. */
  private insertLease(name: string, holder: ProcessId): Lease | undefined {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO leases (name, holder_pid, holder_started_at, taken_at, renewed_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING`,
      )
      .run(name, holder.pid, new Date(holder.startedAt).toISOString(), now, now);
    return result.changes > 0 ? { name, holder, takenAt: now, renewedAt: now } : undefined;
  }
}

/** Opens the ledger at `file` as `options.caller`, creating it only with `create` (ADR-0028). */
export function openLedger(file: string, options: LedgerOptions): Promise<Ledger> {
  return Ledger.open(file, options);
}

/**
 * Runs the pending migrations in one transaction, unless `apply` is false; refuses a ledger newer
 * than this app either way. Returns the schema version it leaves.
 */
function migrate(
  db: Db,
  load: () => Migration[],
  { owner, apply, known }: { owner: string; apply: boolean; known?: number },
): SchemaState {
  // A ledger already at the version this build knows needs no migration file read (P20 phase 2).
  const before = schemaVersion(db.sql);
  if (known !== undefined && before === known) return { version: before, latest: known };
  const migrations = load();
  const latest = migrations.length;
  const refuseNewer = (version: number): void => {
    if (version > latest) {
      throw new RefusedError(
        `this ledger has schema version ${version}, newer than this app's ${latest}`,
        { fix: `update \`${COMMAND}\` to a version that knows it` },
      );
    }
  };
  refuseNewer(before);
  if (before === latest || !apply) return { version: before, latest };
  db.write('migrate', () => {
    const current = schemaVersion(db.sql);
    refuseNewer(current);
    for (const migration of migrations.slice(current)) db.sql.exec(migration.sql);
    const set = db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    );
    const setIfMissing = db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING',
    );
    set.run('schema_version', String(latest));
    setIfMissing.run('machine_id', uuidv7());
    setIfMissing.run('hostname', hostname());
    setIfMissing.run('owner', owner);
    setIfMissing.run('created_at', new Date().toISOString());
  });
  return { version: latest, latest };
}

/** Appends a timestamped line to `ledger/logs/ledger.log` next to the ledger file (may change). */
function defaultLog(file: string): (line: string) => void {
  const logFile = path.join(path.dirname(file), 'logs', 'ledger.log');
  return (line) => {
    try {
      mkdirSync(path.dirname(logFile), { recursive: true });
      appendFileSync(logFile, `${new Date().toISOString()} pid ${process.pid} ${line}\n`);
    } catch {
      // A log that can't be written must never fail a write.
    }
  };
}
