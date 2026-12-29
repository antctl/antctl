// The ledger's event names, states and row shapes, and the few functions over them that need no SQL.
// `ledger.ts` exports all of it again, so the rest of the app imports it from there.
import type { AgentKind, AgentRef } from '../agents/names.js';
import type { AnswerSource, FlowSnapshot } from '../flows/engine.js';
import type { ScriptCall } from '../flows/script/calls.js';
import type { Effort } from '../lanes/effort.js';
import type { ProcessId } from '../proc/start-time.js';
import type { Priority, TaskState } from './states.js';
import type { HistoryRow, Origin } from './ledger.js';

/** The event type of a recorded file change (ADR-0029). */
export const FILE_CHANGED = 'file.changed';

/** The cursor holding when file history last looked at your whole folder (ADR-0029 point 3). */
export const FILE_SCAN_CURSOR = 'file-history.scan';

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

/** A run's `--budget`: what was given, where it stands after any `go`, and the tokens used. */
export interface ScriptBudget {
  /** The run at the top, which the budget belongs to. */
  run: string;
  budget: number;
  limit: number;
  used: number;
}
export const flowSnapshots = new Map<string, FlowSnapshot>();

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
export interface ItemRoute {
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

/** The cursors of limit checks that said nothing new: `limits:<pool>:<via>` (ADR-0030 point 13). */
export const LIMITS_CURSOR = 'limits:';

/** Two reset times this close are one: a tool works it out from now, so it moves by a little. */
const SAME_RESET_MS = 2 * 60_000;

/**
 * True when a reported window says what is stored: the same share, period and reset. While nothing
 * of a window is used its reset is only "a period from now", which says nothing new.
 */
export function sameWindowReport(now: PoolWindowRow, window: Record<string, unknown>): boolean {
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

export const TOOL_FLAG_TYPES: ReadonlySet<string> = new Set(Object.values(TOOL_FLAG_EVENTS));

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
