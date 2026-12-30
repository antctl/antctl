// The tree of one folder's work (P38 point 1, `antctl tree --json`): the sessions, the agents
// under each as the ledger recorded who started whom, each one's state, the questions climbing the
// tree, what waits for a decision, and what happened, oldest first. The new UI reads exactly this.
//
// A folder's work is everything of its project (P40 point 1): every task and flow run whose
// project is the folder's, whoever started it. The starter decides only where a row hangs: one
// root each (P40 point 2, P46 point 4): the sessions, the open ones first. A flow run is one row with its step entries
// under it in the order entered (P40 point 3); `flows` lists the runs for the Flows section.
//
// A task's state maps onto six: `working` (running, or a job blocked on its parts), `asking` (its
// run waits on a question it asked), `queued` (not started, waiting for a lane, quota, a task or a
// time), `done` (done, or finished with its output waiting for a review), `failed` (it ended
// short of its goal: failed, stopped short and waiting for its assigner, or blocked with nothing named that
// would start it again), `stopped` (stopped by
// you or an agent, dropped or cancelled).
import path from 'node:path';
import { factsOf, sessionNameOf } from '../adapters/facts.js';
import { parseAgentRef } from '../agents/names.js';
import { shortId } from '../cli/ids.js';
import { parentTask } from '../cli/task-tree.js';
import {
  FLOW_EVENTS,
  FLOW_YOU_PURPOSE,
  CHOICES_IN,
  choicesNow,
  type HistoryRow,
  type TaskChoice,
  type Ledger,
  type RequestRow,
  type RunRow,
  type SessionRow,
  type TaskRow,
  WORK_EVENTS,
} from '../ledger/ledger.js';
import { AppError } from '../errors.js';
import { readLanes } from '../lanes/lanes-file.js';
import { planShort, readPlanStates } from '../quota/plan-words.js';
import { cappedWait, type CappedWait } from '../quota/wait.js';
import { startFailed } from '../runs/start-failed.js';
import { beforeOf } from '../runs/check-before.js';
import { familyName, ownTool, toolName } from '../setup/words.js';
import { mergeStandings, type Standing } from '../merge/state.js';
import { worktreeDir } from '../worktrees/worktrees.js';
import { isFinalTask } from '../ledger/states.js';
import { COMMAND } from '../name.js';
import { usageTokens } from '../scorecard/tokens.js';
import { checkedOf, checkedWords } from '../reports/checked.js';
import { notSavedIn, notSavedWords } from '../reports/saved.js';
import { sessionName } from '../sessions/names.js';
import { sessionAlive, sessionOpen } from '../sessions/outside.js';
import { visibleFor, type Visible } from '../ledger/visible.js';
import { projectOfFolder } from '../sync/proposals.js';
import { routedQuestions } from '../sessions/route.js';
import { keptNodes, type TreeKept } from './kept-rows.js';
import {
  readFlowFacts,
  runState,
  runWaiting,
  stepActor,
  stepInfo,
  stepLabel,
  summaryOf,
  type FlowFacts,
} from './flow-rows.js';
import { waitsUntil } from '../flows/script/calls.js';
import { TREE_EVENTS } from './events.js';
import { folderWithin } from '../files/folders.js';

export const NODE_STATES = [
  'working',
  'asking',
  'queued',
  'done',
  'failed',
  'stopped',
  // A person that is on and waits, or sleeps (P57).
  'on',
  'sleeping',
] as const;
export type NodeState = (typeof NODE_STATES)[number];

export interface TreeSession {
  id: string;
  tool: string;
  pid: number | null;
  /** What it reads as (P46 point 4): its terminal's title, else `<tool> session HH:MM`. */
  name: string;
  started: string;
  ended: string | null;
  /** When it last called antctl (P46 point 1). */
  lastActive: string;
  /** Open (P48 point 6): not ended, not left antctl and its process alive. */
  alive: boolean;
  /** When it left antctl without closing (P48); none while it counts. */
  left: string | null;
}

/**
 * What a row is (P40 point 3): an agent's task, a flow run, one step entry of a flow run, or the one
 * conversation of a person that is on (P57).
 */
export type NodeKind = 'task' | 'flow-run' | 'flow-step' | 'kept';

/** A label and a value: the short summary of a flow run or a `you` step (P40 point 5). */
export interface TreeSummary {
  label: string;
  value: string;
}

/**
 * What a flow run row or flow step row carries beyond a task's fields. On a step, `step` to
 * `question` describe that entry; on a run row they describe the run (its latest step, what it
 * waits for). Selecting a model step shows its terminal or log through the node's `run` as for any
 * agent; a `cmd` step shows `command` and `output` (or reads `outputFile`); a `you` step and the
 * run row show `summary` instead of a terminal (P40 point 5).
 */
export interface TreeFlowInfo {
  /** The flow run's id (a run row's own id). */
  run: string;
  /** The flow's name. */
  name: string;
  /** The step's id (a step row), or the run's latest step entered (a run row). */
  step: string | null;
  /** The step's pass, and its entry's number among the run's entries of that step; steps only. */
  pass: number | null;
  n: number | null;
  /** A step's place in the order entered, from 1 (P41). */
  seq: number | null;
  /** Who does the step in plain words: a person's or process's name, the model, `command`, `you`. */
  actor: string | null;
  /** The answer the step gave; none while it is open. */
  answer: string | null;
  /** A `cmd` step's command, and what it printed (text, its first 512 characters here; the step's view reads it whole) or the file it is in. */
  command: string | null;
  output: string | null;
  outputFile: string | null;
  /** The branch the run works on, when it has a worktree. */
  branch: string | null;
  /** What it waits for in words (`you, at approve: go or stop`); none when it waits for nothing. */
  waitingFor: string | null;
  /** The answers a `you` step takes. */
  answers: string[] | null;
  /** The id of the open question (request) a waiting `you` step, or a held run, asks; `antctl answer <id>` answers it. */
  question: string | null;
  /** Steps so far, outputs by name with their first line, branch, what it waits for; run rows and `you` steps. */
  summary: TreeSummary[] | null;
  /** A run row: the first line of its input. */
  input: string | null;
  /** A step: the entry it followed with that entry's answer, and how it was entered (P42 point 1). */
  after?: { step: string; answer: string | null } | null;
  via?: string | null;
  /** A run row: the steps entered so far, of the steps the flow has (P42 point 1). */
  reached?: number | null;
  of?: number | null;
  /** A step of a flow script that waits for a time: when it ends. */
  until?: string;
  /** When the session it went to was told about what this waits for; none until it was (P42 point 4). */
  told?: string | null;
  /** A step of a flow script: the first line of what it was asked, and the heading it is under (P74). */
  asks?: string | null;
  group?: string | null;
  /** A step: what it gave, each output by name with its first line (P43); shown at the end of its second line. */
  preview?: string | null;
}

/** A flow run in the Flows section (P40 point 4). */
export interface TreeFlow {
  /** The run's row in the tree: selecting the run selects it. */
  node: string;
  run: string;
  name: string;
  input: string;
  state: NodeState;
  /** The step it is at or what it waits for; how it ended once over. */
  at: string | null;
  branch: string | null;
  tokens: number;
  started: string;
  ended: string | null;
}

/** Who started a row (P40 point 2, P46 point 1): a session, a process or no one. */
export interface TreeRoot {
  /** `session:<id>`, `process:<name>`, `none` or `earlier`. */
  id: string;
  kind: 'session' | 'process' | 'none' | 'earlier';
  /**
   * The session's name, `process <name>`, `started without a session`, or `earlier sessions` (work
   * from before sessions were recorded).
   */
  label: string;
  session: TreeSession | null;
  /** The session the UI was opened from (P46 point 4): `(this session)`. */
  current: boolean;
  process: string | null;
  folder: string | null;
  /** When its newest row began; roots go by it after the open sessions. */
  latest: string;
  /** A session with no name of its own: its first job, in words, to tell it from the others. */
  about?: string;
}

export interface TreeNode {
  id: string;
  parent: string | null;
  agent: string;
  title: string;
  model: string;
  tool: string;
  state: NodeState;
  asks: { question: string; to: string; session: string | null } | null;
  after: string | null;
  started: string | null;
  ended: string | null;
  tokens: number;
  run: string | null;
  path: string;
  result: string | null;
  /** What was checked of work that says it's done (P71): `check passed: npm test`; none when nothing was. */
  check?: { state: 'passed' | 'failed'; words: string } | null;
  /** Why a queued agent waits, when it isn't simply its turn: `held · antctl resume`. */
  why: string | null;
  /** What is wrong while it works: its check can't run. */
  warns?: string;
  /** Why a failed agent or step failed, one line; null on every other row. */
  failure?: string | null;
  /** An agent that ended with its last report saying it was blocked. */
  blocked?: true;
  /** A task, a flow run, or a step of one (P40 point 3). A step's `parent` is its run's id. */
  kind: NodeKind;
  /** How much of its model's plan is used, while it runs. */
  plan?: string;
  /** It runs, or ran, on a fallback: which one, the model it was given, and why not that one. */
  insteadOf?: { ran: string; model: string; why: string };
  /** The root it hangs under (a `TreeRoot` id), from the top of its parent chain. */
  root: string;
  /** For a flow run or step; none for a task. */
  flow: TreeFlowInfo | null;
  /** For a person that is on (P57). */
  kept?: TreeKept;
  /** An agent run or a command is in progress now; waiting on parts or on a question is not (P41). */
  running: boolean;
  /** It waits on you now: a question to you, a `you` step, a held run (P41). Never an agent's question. */
  waitsForYou: boolean;
  /** Ended work that waits for you to accept, retry or drop it; not a live wait (P41). */
  toDecide: boolean;
  /** Ended work that is yours to decide (you or your session gave it, and you didn't stop it). */
  yours?: true;
  /** Where a done job's handed-in work is: `not in your folder yet`, `merged`, `fixed by …`. */
  standing?: string;
  /** That work can be merged, and nobody did. */
  toMerge?: true;
  /** The job whose merge brings that work in: this one, or the newest one that fixes it. */
  merge?: string;
  /** The decisions `antctl task` takes on it now; none for a flow's step, which is its run's. */
  takes?: readonly TaskChoice[];
  /** The command that takes its merge back. */
  undo?: string;
  /** The commands to go on with it, each ready to copy. */
  commands?: string[];
  /** The root was not recorded: it is the session that was open when this work started (P40). */
  guessed?: true;
}

/** A question's `to` when it is for you: it went to a session (`session`), not to an agent. */
export const TO_YOU = 'you';

export interface TreeQuestion {
  id: string;
  from: string;
  /** `TO_YOU`, or the task it asks. */
  to: string;
  /** The session a question for you went to now (P46 point 2); none while no session is open. */
  session: string | null;
  text: string;
  chain: string[];
  options: string[] | null;
  asked: string;
}

export interface TreeDecide {
  id: string;
  task: string;
  text: string;
}

export interface TreeHistory {
  at: string;
  task: string | null;
  kind: 'start' | 'done' | 'fail' | 'ask' | 'answer' | 'stop' | 'session';
  text: string;
}

export interface TreeData {
  folder: string;
  /** The name of the project that holds the folder (the deepest one); null when none does (P50 point 10), left out by an older tree. */
  project?: string | null;
  now: string;
  /** The session the UI was opened from, when it is one of the folder's (P46 point 4). */
  session: TreeSession | null;
  /** The starters: the UI's own session first, open sessions by last activity, then the rest newest first. */
  roots: TreeRoot[];
  /** Tasks, flow runs and flow steps; a step comes after its run, in the order entered. */
  nodes: TreeNode[];
  /** Every flow run of the folder, running first, then newest first. */
  flows: TreeFlow[];
  /** What the header counts: running flow runs; open questions (a waiting `you` step included). */
  counts: { flowRuns: number; questions: number };
  questions: TreeQuestion[];
  toDecide: TreeDecide[];
  history: TreeHistory[];
  /** What was left out for the calling run: "N items hidden for project X"; only when something was. */
  hidden?: string[];
}

/** The state groups under a root (P41 point 2), in the order shown. */
export type GroupState = 'waits' | 'working' | 'on' | 'done';
export const GROUP_STATES: readonly GroupState[] = ['waits', 'working', 'on', 'done'];
export const GROUP_LABEL: Record<GroupState, string> = {
  waits: 'waits for you',
  working: 'working now',
  on: 'on, nothing to do',
  done: 'done',
};

/**
 * Which state group a top row belongs to (P41 point 1): the first that holds anywhere in its
 * subtree, `waits for you` before `working now` before `done`. Only a live wait on you counts as
 * waiting; an agent's question to an agent, a queued row and a running one are all `working now`.
 */
export function groupOfBranch(top: TreeNode, kids: Map<string | null, TreeNode[]>): GroupState {
  let live = false;
  let on = false;
  const seen = new Set<string>();
  const visit = (node: TreeNode): boolean => {
    if (seen.has(node.id)) return false;
    seen.add(node.id);
    if (node.waitsForYou || node.yours === true) return true;
    if (node.state === 'on' || node.state === 'sleeping') on = true;
    else if (!['done', 'failed', 'stopped'].includes(node.state)) live = true;
    return (kids.get(node.id) ?? []).some(visit);
  };
  if (visit(top)) return 'waits';
  return live ? 'working' : on ? 'on' : 'done';
}

/** How many history lines a tree keeps. */
export const HISTORY_LINES = 500;

/** The two folders are one, or one holds the other (the console's rule for a folder's work). */
function related(a: string, b: string): boolean {
  return folderWithin(a, b) || folderWithin(b, a);
}

const first = (text: string): string => text.trim().split(/\r?\n/)[0]!.trim();

/**
 * A lane (`<tool>/<model>`) as a person reads it, short (P40): `Claude Opus`, `GPT-6 Luna`,
 * `Gemini 4 Neon`. A lane that isn't known (a task not placed yet) has no model.
 */
export function modelName(lane: string | null): { model: string; tool: string } {
  if (lane === null) return { model: '', tool: '' };
  const at = lane.indexOf('/');
  const full = at < 0 ? lane : lane.slice(0, at);
  const tool = sessionNameOf(full);
  // `opencode/opencode/big-pickle`: the model is the last part.
  const id = at < 0 ? '' : lane.slice(lane.lastIndexOf('/') + 1);
  const cap = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
  const family = /(opus|sonnet|haiku|fable)/i.exec(id)?.[1];
  if (family) return { model: `Claude ${cap(family.toLowerCase())}`, tool };
  if (factsOf(full)?.runsModels === 'anthropic') {
    return {
      model: `Claude ${cap(id.replace(/^claude-/, '').split(/[-s]/)[0] ?? '')}`.trim(),
      tool,
    };
  }
  const words = id.split('-').filter((word) => word !== '' && word !== 'free');
  if (words.length === 0) return { model: cap(tool), tool };
  // `gpt-6-luna` is `GPT-6 Luna`: the generation sticks to the family's name.
  const gpt = words[0]!.toLowerCase() === 'gpt' && words.length > 1;
  const rest = (gpt ? words.slice(2) : words).map(cap);
  return { model: [...(gpt ? [`GPT-${words[1]}`] : []), ...rest].join(' '), tool };
}

/**
 * The model a row shows after its name (P40): the model that worked on it; nothing for a flow
 * run, a `command` or a `you` step, nor when the name already says it.
 */
export function modelOf(node: TreeNode): string {
  if (node.kind === 'flow-run' || node.model === '') return '';
  const model = node.model.toLowerCase();
  const name = node.agent.toLowerCase();
  return model.includes(name) || name.includes(model) ? '' : node.model;
}

/** Why a model was passed over, as a person reads it. */
function skippedWords(why: string): string {
  if (/is out of quota$|^it is out-of-quota$/.test(why)) return 'its plan is used up';
  return why.replace(/^it is unchecked$/, 'it wasn’t checked').replace(/^it is /, 'it was ');
}

/**
 * A model by its family, and its tool when that isn't the vendor's own. Only a Claude model's
 * name says its vendor, and a tool that runs each provider's models is never told.
 */
function fullName(lane: string): string {
  const name = familyName(lane);
  const tool = lane.split('/')[0]!;
  const runs = factsOf(tool)?.runsModels;
  const other = runs !== undefined && runs !== '{provider}' && tool !== ownTool('anthropic');
  return other && name.startsWith('Claude') ? `${name} by ${toolName(tool)}` : name;
}

/** Tells how much of the plan of each of `lanes` is used; reads nothing when there are none. */
async function plansOf(
  ledger: Ledger,
  home: string,
  lanes: readonly string[],
): Promise<(lane: string) => string> {
  if (lanes.length === 0) return () => '';
  try {
    const { file } = await readLanes(home);
    const pools = [...new Set(lanes.flatMap((lane) => file.lanes[lane]?.pool ?? []))];
    const plans = await readPlanStates(ledger, file, pools);
    return (lane) => planShort(plans.get(file.lanes[lane]?.pool ?? ''));
  } catch (error) {
    if (error instanceof AppError) return () => '';
    throw error;
  }
}

/** The name a person or process, or a bare run, goes by. */
export function agentName(task: TaskRow, run: RunRow | undefined): string {
  const ref = task.owner === null ? undefined : parseAgentRef(task.owner);
  if (ref) return ref.name;
  // A flow's step with no agent (yours, or a command): the step's name.
  if (
    task.owner === null &&
    task.assigner.startsWith('flow:') &&
    (run?.lane ?? task.lane) === null
  ) {
    return task.kind?.split('/').pop() || 'step';
  }
  const lane = run?.lane ?? task.lane ?? (task.owner ?? '').replace(/^bare:/, '');
  return lane.split('/').pop() || 'agent';
}

/**
 * A task blocked on its parts shows as working while one of them still runs. Once none does (they
 * were stopped, or failed), it waits for nothing that will come: it shows as queued, stuck.
 */
export function markStuck(nodes: TreeNode[], blocked: ReadonlySet<string>): void {
  const kids = new Map<string, TreeNode[]>();
  for (const node of nodes) {
    if (node.parent !== null) kids.set(node.parent, [...(kids.get(node.parent) ?? []), node]);
  }
  const runs = (node: TreeNode): boolean =>
    (kids.get(node.id) ?? []).some(
      (kid) =>
        kid.state === 'working' || kid.state === 'asking' || kid.state === 'queued' || runs(kid),
    );
  for (const node of nodes) {
    if (node.state !== 'working' || !blocked.has(node.id) || runs(node)) continue;
    node.state = 'queued';
    node.why = 'stuck · nothing runs';
  }
}

/** Why a queued task waits: the `stop --all` hold, a quota, or nothing special. */
export function waitReason(
  task: TaskRow,
  held: string | undefined,
  capped?: CappedWait,
): string | null {
  if (held !== undefined) return `held · ${COMMAND} resume`;
  if (capped) return `waits: ${capped.why} (${capped.lift})`;
  if (task.state === 'waiting-quota') return 'waits for quota';
  const on = task.state === 'blocked' ? task.blockedOn : null;
  if (on?.kind === 'task') return `blocked · waits for task ${shortId(on.value)}`;
  if (on?.kind === 'message') return `blocked · waits for a message from ${on.value}`;
  if (on?.kind === 'time') return `blocked · waits until ${on.value}`;
  return null;
}

/** Why starting it failed, when it did. */
async function cantStart(ledger: Ledger, task: TaskRow): Promise<string | null> {
  const why = await startFailed(ledger, task);
  return why === undefined ? null : `can't start: ${why}`;
}

/** A task's state as the tree shows it. */
export function nodeState(
  task: TaskRow,
  run: RunRow | undefined,
  facts: { open: boolean; parts: boolean; stopped: boolean; stranded?: boolean },
): NodeState {
  switch (task.state) {
    case 'running':
      return 'working';
    case 'waiting-decision':
      return 'asking';
    case 'blocked':
      if (task.blockedOn?.kind === 'helpers') return 'working';
      if (task.blockedOn?.kind === 'request' || facts.open) return 'asking';
      if (facts.stranded === true) return 'failed';
      return facts.parts ? 'working' : 'queued';
    case 'queued':
    case 'waiting-quota':
      return 'queued';
    case 'in-review':
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    case 'dropped':
    case 'cancelled':
      return 'stopped';
    case 'awaiting-assigner':
      return facts.stopped || run?.endReason === 'stopped' || run?.endReason === 'cancelled'
        ? 'stopped'
        : 'failed';
  }
}

/**
 * Every task of the folder's tree (P40 point 1): any task whose project is the folder's (the
 * folder, or one holding it or inside it, worktrees of that project included), whoever started it;
 * the steps of the folder's flow runs; and any task under one of those, or under a session of the
 * folder. Where a row hangs is decided elsewhere; a session never decides whether it shows.
 */
function folderTasks(
  all: readonly TaskRow[],
  names: ReadonlySet<string>,
  mine: ReadonlySet<string>,
  entryTasks: ReadonlySet<string>,
): TaskRow[] {
  const byId = new Map(all.map((task) => [task.id, task]));
  const own = (task: TaskRow): boolean =>
    entryTasks.has(task.id) || (task.project !== null && names.has(task.project));
  return all.filter((task) => {
    if (task.kind === 'check') return false;
    const seen = new Set<string>();
    let at = task;
    for (;;) {
      if (own(at)) return true;
      seen.add(at.id);
      const up = at.startedBy ?? at.parent;
      const next = up === null ? undefined : byId.get(up);
      if (!next || seen.has(next.id)) return at.session !== null && mine.has(at.session);
      at = next;
    }
  });
}

/** The top of a task's `startedBy`/`parent` chain (the task itself when it has none). */
function chainTop(task: TaskRow, byId: ReadonlyMap<string, TaskRow>): TaskRow {
  const seen = new Set<string>();
  let at = task;
  for (;;) {
    seen.add(at.id);
    const up = at.startedBy ?? at.parent;
    const next = up === null ? undefined : byId.get(up);
    if (!next || seen.has(next.id)) return at;
    at = next;
  }
}

const sessionInfo = (one: SessionRow, now: Date): TreeSession => ({
  id: one.id,
  tool: one.tool,
  pid: one.pid,
  name: sessionName(one, now),
  started: one.startedAt,
  ended: one.endedAt,
  lastActive: one.lastActiveAt,
  alive: sessionOpen(one),
  left: one.leftAt,
});

/** The states of work still going on: what the header counts as a running flow run. */
const GOING = new Set<NodeState>(['working', 'asking', 'queued']);

/** The tree of the work of `folder` now; `viewer` is the session the UI was opened from, if any. */
export async function buildTree(
  ledger: Ledger,
  deps: {
    home: string;
    folder: string;
    now?: Date;
    viewer?: string | undefined;
    /** The `TREE_EVENTS` rows from a moment on, when the caller keeps them between reads. */
    events?: (since: string) => Promise<HistoryRow[]>;
    /** Called between the parts of the read, so a screen can take a click in the middle of it. */
    pause?: () => Promise<void>;
  },
): Promise<TreeData> {
  const pause = deps.pause ?? (async () => undefined);
  const folder = path.resolve(deps.folder);
  const now = deps.now ?? new Date();
  const allSessions = await ledger.sessions();
  const sessionById = new Map(allSessions.map((one) => [one.id, one]));
  const projects = await ledger.projects();
  // A run of another company's model sees nothing of a project it may not see; a session's
  // title says what it works on, so it goes too.
  const visible = await visibleFor(ledger, deps.home);
  const sessions = await visible.filter(
    allSessions.filter((one) => related(one.folder, folder)),
    (one) => projectOfFolder(projects, one.folder),
  );
  const mine = new Set(sessions.map((one) => one.id));
  // The session the UI was opened from (P46 point 4); none for a UI opened by hand from a plain shell.
  const shown =
    deps.viewer === undefined ? undefined : sessions.find((one) => one.id === deps.viewer);
  const routes = new Map(
    (await routedQuestions(ledger, { pin: false })).map(
      (one) => [one.request.id, one.to?.id ?? null] as const,
    ),
  );
  const names = new Set(
    projects.filter((one) => one.path !== null && related(one.path, folder)).map((one) => one.name),
  );
  for (const name of names) if (await visible.hides(name)) names.delete(name);
  const projectPath = new Map(projects.map((one) => [one.name, one.path] as const));
  await pause();
  const facts = await visibleFacts(visible, await readFlowFacts(ledger, names, mine));
  await pause();
  const runById = new Map(facts.runs.map((one) => [one.id, one]));
  const allTasks = await ledger.tasks();
  const byTask = new Map(allTasks.map((task) => [task.id, task]));
  const found = folderTasks(allTasks, names, mine, new Set(facts.entryOfTask.keys())).reverse();
  const tasks = await visible.filter(found, (task) => task.project);
  const ids = new Set(tasks.map((task) => task.id));
  const firedFrom = await ledger.firedFrom();
  const sessionPath = shown?.folder ?? folder;
  // What happened since the tree began: the history lines, and which tasks were stopped on purpose.
  const since = [
    ...tasks.map((task) => task.createdAt),
    ...facts.runs.map((run) => run.startedAt),
    ...sessions.map((one) => one.startedAt),
  ].sort()[0];
  const events = deps.events ?? ((from) => ledger.history({ since: from, types: TREE_EVENTS }));
  await pause();
  const rows = since === undefined ? [] : await events(since);
  await pause();
  const stoppedOnPurpose = new Set<string>();
  /** The first model skipped for each run on a fallback, with why. */
  const skippedFor = new Map<string, { lane: string; why: string }>();
  /** How each run ended, and what each flow step's error answer said. */
  const runEnds = new Map<string, Record<string, unknown>>();
  const answerWhy = new Map<string, unknown>();
  for (const row of rows) {
    const b = (row.body ?? {}) as Record<string, unknown>;
    if (row.type === WORK_EVENTS.runStarted && typeof b.run === 'string') {
      const first = Array.isArray(b.skipped) ? (b.skipped[0] as unknown) : undefined;
      const { lane, why } = (first ?? {}) as { lane?: unknown; why?: unknown };
      if (typeof lane === 'string' && lane !== b.lane) {
        skippedFor.set(b.run, { lane, why: skippedWords(String(why ?? '')) });
      }
    }
    if (row.type === WORK_EVENTS.runEnded && typeof b.run === 'string') {
      runEnds.set(b.run, b);
    }
    // An error answer keeps why it is one as its `raw`.
    if (row.type === FLOW_EVENTS.answer && typeof b.entry === 'string' && b.late !== true) {
      answerWhy.set(b.entry, b.why ?? (b.source === 'error' ? b.raw : undefined));
    }
    if (row.type !== 'transition' || b.entity !== 'task' || typeof b.id !== 'string') continue;
    if (b.to !== 'awaiting-assigner') continue;
    if (b.cause === 'stop') stoppedOnPurpose.add(b.id);
    else stoppedOnPurpose.delete(b.id);
  }

  const nodes: TreeNode[] = [];
  const questions: TreeQuestion[] = [];
  const toDecide: TreeDecide[] = [];
  const opens = new Map<string, RequestRow[]>();
  // A held flow run asks you what to do: its request is of the run's goal, not of a task.
  const holds = new Map<string, RequestRow>();
  const heldGoals = new Set(facts.runs.filter((run) => run.state === 'held').map((r) => r.goal));
  for (const request of await ledger.requests({ state: 'open' })) {
    if (request.task === null) {
      if (request.goal !== null && heldGoals.has(request.goal)) holds.set(request.goal, request);
      continue;
    }
    if (!ids.has(request.task)) continue;
    opens.set(request.task, [...(opens.get(request.task) ?? []), request]);
  }
  const runsOf = new Map<string, RunRow[]>();
  for (const task of tasks) {
    runsOf.set(task.id, await ledger.runs(task.id));
    await pause();
  }
  // An older task's guessed parent is what its assigner's run worked on when the task was made,
  // never what that assigner works on now: yesterday's work doesn't hang under today's.
  const made = new Map(tasks.map((task) => [task.id, task.createdAt]));
  const nowIso = now.toISOString();
  const workingOn = (agent: string, at: string, not?: string): string | undefined => {
    for (const runs of runsOf.values()) {
      for (const run of runs) {
        if (run.agent !== agent || run.task === null || run.task === not) continue;
        if (run.startedAt <= at && (run.endedAt ?? nowIso) >= at) return run.task;
      }
    }
    return undefined;
  };
  const workingThen = (assigner: string, id: string): string | undefined => {
    const at = made.get(id);
    return at === undefined ? undefined : workingOn(assigner, at, id);
  };
  const parents = new Map(tasks.map((task) => [task.id, parentTask(task, workingThen, firedFrom)]));
  const withParts = new Set([...parents.values()].filter((one) => one !== null));
  const held = await ledger.holdActive();
  const live = [...runsOf.values()].flat().filter((run) => run.state === 'running');
  const planOf = await plansOf(
    ledger,
    deps.home,
    live.map((run) => run.lane),
  );
  /** When each row began, for ordering and for each root's newest work. */
  const stamp = new Map<string, string>();
  const standingOf = mergeStandings(ledger);
  /** A flow run's folder and branch: those of its latest step that had a worktree. */
  const runWorks = new Map<string, { path: string; branch: string; seq: number }>();
  for (const task of tasks) {
    await pause();
    const runs = runsOf.get(task.id) ?? [];
    const run = runs.at(-1);
    const live = runs.find((one) => one.state === 'running');
    const asked = (opens.get(task.id) ?? []).at(-1);
    const report = run ? await ledger.report(run.id) : undefined;
    // It reported blocked and named nothing that would start it again: only a decision does (FR-09.27).
    const stranded =
      task.state === 'blocked' &&
      task.blockedOn === null &&
      asked === undefined &&
      report?.status === 'blocked';
    const state = nodeState(task, run, {
      open: asked !== undefined,
      parts: withParts.has(task.id),
      stopped: stoppedOnPurpose.has(task.id),
      stranded,
    });
    const up = parents.get(task.id) ?? null;
    const usage = [];
    for (const one of runs) {
      const row = await ledger.usage(one.id);
      if (row) usage.push(row);
    }
    const worktree = await ledger.worktreeOf(task.id);
    const { model, tool } = modelName(run?.lane ?? task.lane);
    const over =
      isFinalTask(task.state) ||
      task.state === 'awaiting-assigner' ||
      task.state === 'in-review' ||
      stranded;
    const name = agentName(task, run);
    const where =
      worktree !== undefined
        ? worktreeDir(deps.home, worktree.path)
        : ((task.project === null ? undefined : projectPath.get(task.project)) ?? sessionPath);
    const node: TreeNode = {
      id: task.id,
      parent: up !== null && ids.has(up) && up !== task.id ? up : null,
      agent: name,
      title: task.assigner.startsWith('flow:')
        ? `${first(task.title)} (run ${shortId(task.assigner.slice('flow:'.length))})`
        : first(task.title),
      model,
      tool,
      state,
      asks: asked
        ? { question: asked.id, to: asked.toTask ?? TO_YOU, session: routes.get(asked.id) ?? null }
        : null,
      after: task.waitsFor.find((one) => ids.has(one)) ?? null,
      started: runs[0]?.startedAt ?? null,
      ended: over ? (run?.endedAt ?? task.updatedAt) : null,
      tokens: usageTokens(usage),
      run: (live ?? run)?.id ?? null,
      path: where,
      result: report?.summary ? first(report.summary) : null,
      why:
        state !== 'queued'
          ? null
          : (waitReason(task, held, await cappedWait(ledger, task)) ??
            (await cantStart(ledger, task))),
      failure: null,
      running: live !== undefined,
      waitsForYou: asked !== undefined && asked.toTask === null,
      toDecide: task.state === 'awaiting-assigner' || task.state === 'in-review' || stranded,
      kind: 'task',
      root: 'none',
      flow: null,
    };
    const checked = checkedOf(run === undefined ? undefined : runEnds.get(run.id), undefined);
    const lost = notSavedIn(run === undefined ? undefined : runEnds.get(run.id));
    if (over && (checked.state !== 'none' || lost)) {
      node.check = {
        state: lost === undefined && checked.state === 'passed' ? 'passed' : 'failed',
        words: lost ? notSavedWords(lost) : checkedWords(checked),
      };
    }
    if (live !== undefined && task.state === 'running') {
      const before = await beforeOf(ledger, task.id);
      if (before?.state === 'cant-run') node.warns = `its check can't run: ${before.why}`;
    }
    const plan = live === undefined ? '' : planOf(live.lane);
    if (plan !== '') node.plan = plan;
    const skipped = run === undefined ? undefined : skippedFor.get(run.id);
    if (skipped !== undefined) {
      const ran = fullName(run!.lane);
      node.insteadOf = { ran, model: fullName(skipped.lane), why: skipped.why };
    }
    stamp.set(task.id, task.createdAt);
    const entry = facts.entryOfTask.get(task.id);
    const flowRun = entry === undefined ? undefined : runById.get(entry.run);
    if (entry !== undefined && flowRun !== undefined) {
      // A flow step (P40 point 3): a row under its run, named by the step and who does it.
      const step = facts.snapshots.get(flowRun.id)?.steps.find((one) => one.id === entry.step);
      node.kind = 'flow-step';
      node.parent = flowRun.id;
      if (step?.actor.kind === 'cmd' || step?.actor.kind === 'you') {
        node.model = '';
        node.tool = '';
      }
      node.agent = stepActor(step, model);
      node.title = stepLabel(entry);
      // A wait is nobody's work: it says until when.
      if (step?.actor.kind === 'harness' && step.actor.what === 'wait') {
        node.model = '';
        node.tool = '';
        if (entry.answer === null && entry.dueAt !== null) node.why = waitsUntil(entry.dueAt);
      }
      // A command or `you` step has no run: its entry says when it began and when it was answered.
      node.started ??= entry.createdAt;
      node.ended ??= entry.answeredAt;
      if (entry.answer !== null) node.result = `answered ${entry.answer}`;
      const given = facts.outputs.get(flowRun.id) ?? [];
      node.flow = stepInfo(flowRun, entry, step, given, node.agent, asked, {
        steps: facts.entries.get(flowRun.id) ?? [],
        allOutputs: given,
      });
      const latest = runWorks.get(flowRun.id);
      if (worktree !== undefined && (latest === undefined || entry.seq > latest.seq)) {
        runWorks.set(flowRun.id, { path: where, branch: worktree.branch, seq: entry.seq });
      }
    }
    const dropped = task.state === 'dropped';
    if (dropped && entry === undefined) node.result = 'dropped';
    if (!dropped && report?.status === 'blocked' && ['done', 'failed', 'stopped'].includes(state)) {
      node.blocked = true;
    }
    if (state === 'failed' || node.flow?.answer === 'error') {
      const end = run === undefined ? undefined : runEnds.get(run.id);
      const said = [end?.why, entry === undefined ? undefined : answerWhy.get(entry.id)].find(
        (one): one is string => typeof one === 'string' && one.trim() !== '',
      );
      // With neither, what the agent reported; how the run ended only when it said nothing.
      const reason =
        typeof end?.reason === 'string' && end.reason !== 'report'
          ? `the run ended ${end.reason}`
          : null;
      const own = said ?? report?.summary;
      node.failure = own ? first(own) : reason;
    }
    // Only work handed in from a copy is somewhere else than your folder. A step of a flow script
    // says nothing while its run may still join it, or when it does.
    if (task.state === 'done' && !(flowRun !== undefined && joinsItself(flowRun, facts))) {
      let handed = report !== undefined && handsIn(report.outputs);
      for (let i = runs.length - 2; !handed && i >= 0; i--) {
        const earlier = await ledger.report(runs[i]!.id);
        handed = earlier !== undefined && handsIn(earlier.outputs);
      }
      if (handed) {
        const where = whereChange(task.id, await standingOf(task.id));
        node.standing = where.words;
        if (where.merge !== undefined && where.words !== 'undone') node.toMerge = true;
        if (where.words === 'merged') node.undo = `${COMMAND} undo ${shortId(task.id)}`;
        if (where.merge !== undefined) {
          node.merge = where.merge;
          node.commands = [`${COMMAND} merge ${shortId(where.merge)}`];
        }
      }
    }
    const takes = choicesNow(task.state);
    if (node.kind !== 'flow-step' && takes.length > 0 && (node.toDecide || takes[0] === 'drop')) {
      node.takes = takes;
    }
    // A step is its run's to go on with.
    if (node.kind !== 'flow-step' && node.toDecide) {
      const choices = CHOICES_IN[task.state] ?? [];
      node.commands = choices.map((choice) => `${COMMAND} task ${shortId(task.id)} ${choice}`);
      if (state !== 'stopped' && givenByYou(task.assigner)) node.yours = true;
    }
    nodes.push(node);
    if (node.kind === 'flow-step') {
      // A step the run itself moves on or holds is no decision of yours: the run's row says so.
    } else if (task.state === 'awaiting-assigner') {
      // Why its last run ended, when it was recorded and nobody stopped it (P70 point 3).
      const ended = run === undefined ? undefined : runEnds.get(run.id)?.why;
      const why =
        node.check?.state === 'failed'
          ? ` (${node.check.words})`
          : state !== 'stopped' && report === undefined && typeof ended === 'string' && ended.trim()
            ? ` (${first(ended)})`
            : '';
      toDecide.push({
        id: task.id,
        task: task.id,
        text: `${name} ${state === 'stopped' ? 'was stopped' : `stopped short${why}`}: accept it, retry it or drop it`,
      });
    } else if (task.state === 'in-review') {
      toDecide.push({
        id: task.id,
        task: task.id,
        text: `${name}'s output waits for a review or a merge`,
      });
    } else if (stranded) {
      toDecide.push({
        id: task.id,
        task: task.id,
        text: `${name} is blocked${node.failure == null ? '' : ` (${node.failure})`}: retry it or drop it`,
      });
    }
    for (const request of opens.get(task.id) ?? []) {
      questions.push({
        id: request.id,
        from: task.id,
        to: request.toTask ?? TO_YOU,
        session: routes.get(request.id) ?? null,
        text: request.question,
        chain: request.chain,
        options: null,
        asked: request.createdAt,
      });
    }
  }
  markStuck(
    nodes,
    new Set(tasks.filter((task) => task.state === 'blocked').map((task) => task.id)),
  );

  // The flow runs (P40 point 3): one row each, its steps under it in the order entered.
  const stepsOf = new Map<string, TreeNode[]>();
  for (const node of nodes) {
    if (node.kind !== 'flow-step' || node.parent === null) continue;
    stepsOf.set(node.parent, [...(stepsOf.get(node.parent) ?? []), node]);
  }
  const seqOf = (node: TreeNode): number => facts.entryOfTask.get(node.id)?.seq ?? 0;
  const runNodes: TreeNode[] = [];
  const flows: TreeFlow[] = [];
  // A run's number among the folder's runs of its flow, oldest first, so runs with the same input read apart.
  const runNumber = new Map<string, number>();
  const perFlow = new Map<string, number>();
  for (const run of [...facts.runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
    const n = (perFlow.get(run.flow) ?? 0) + 1;
    perFlow.set(run.flow, n);
    runNumber.set(run.id, n);
  }
  for (const run of facts.runs) {
    const steps = (stepsOf.get(run.id) ?? []).sort((a, b) => seqOf(a) - seqOf(b));
    const works = runWorks.get(run.id);
    const branch = works?.branch ?? null;
    const state = runState(run, steps);
    const hold = holds.get(run.goal);
    const waiting = runWaiting(run, steps, hold);
    for (const step of steps) {
      if (!step.flow) continue;
      step.flow.branch = branch;
      if (step.flow.summary !== null) {
        step.flow.summary = summaryOf(
          run,
          facts.entries.get(run.id) ?? [],
          facts.outputs.get(run.id) ?? [],
          branch,
          waiting,
        );
      }
    }
    const you = steps.find((one) => one.flow?.question != null);
    const hang = facts.hangs.get(run.id) ?? {};
    const tokens = steps.reduce((sum, one) => sum + one.tokens, 0);
    const input = first(run.input);
    const asks = you?.flow?.question
      ? {
          question: you.flow.question,
          to: you.asks?.to ?? TO_YOU,
          session: routes.get(you.flow.question) ?? null,
        }
      : hold
        ? { question: hold.id, to: TO_YOU, session: routes.get(hold.id) ?? null }
        : null;
    runNodes.push({
      id: run.id,
      parent: hang.task !== undefined && ids.has(hang.task) ? hang.task : null,
      agent: `flow ${run.flow}`,
      title: input,
      model: '',
      tool: '',
      state,
      asks,
      after: null,
      started: run.startedAt,
      ended: run.endedAt,
      tokens,
      run: null,
      path:
        works?.path ??
        (run.project === null ? undefined : projectPath.get(run.project)) ??
        sessionPath,
      result: run.state === 'ended' && run.why !== '' ? run.why : null,
      why: waiting,
      failure: null,
      running: false,
      waitsForYou: asks !== null && asks.to === TO_YOU,
      toDecide: false,
      kind: 'flow-run',
      root: 'none',
      flow: {
        run: run.id,
        name: run.flow,
        step: steps.at(-1)?.flow?.step ?? null,
        pass: null,
        n: runNumber.get(run.id) ?? null,
        seq: null,
        actor: null,
        answer: null,
        command: null,
        output: null,
        outputFile: null,
        branch,
        waitingFor: waiting,
        answers: null,
        question: asks?.question ?? null,
        summary: summaryOf(
          run,
          facts.entries.get(run.id) ?? [],
          facts.outputs.get(run.id) ?? [],
          branch,
          waiting,
        ),
        input,
        reached: new Set((facts.entries.get(run.id) ?? []).map((one) => one.step)).size,
        // A script's steps are only known as it asks for them.
        of: run.driver === 'script' ? null : (facts.snapshots.get(run.id)?.steps.length ?? null),
        // P42 point 4: set from the delivery record once the tree is built
        told: null,
      },
    });
    stamp.set(run.id, run.startedAt);
    if (hold) {
      questions.push({
        id: hold.id,
        from: run.id,
        to: TO_YOU,
        session: routes.get(hold.id) ?? null,
        text: hold.question,
        chain: hold.chain,
        options: null,
        asked: hold.createdAt,
      });
    }
    flows.push({
      node: run.id,
      run: run.id,
      name: run.flow,
      input,
      state,
      at: waiting ?? (run.state === 'ended' ? run.why : null),
      branch,
      tokens,
      started: run.startedAt,
      ended: run.endedAt,
    });
  }
  // Running ones first, then newest first.
  flows.sort(
    (a, b) =>
      Number(GOING.has(b.state)) - Number(GOING.has(a.state)) || b.started.localeCompare(a.started),
  );

  // Where each top row hangs (P40 point 2): a session, a process, or none.
  const roots = new Map<string, TreeRoot>();
  // Sessions were recorded from this moment on, in any folder.
  const recordedFrom = allSessions.map((one) => one.startedAt).sort()[0];
  /**
   * The session of the folder open when work was made, for work with no recorded session (P40): the
   * latest started. A session whose end wasn't recorded counts while it lives.
   */
  const openThen = (at: string): SessionRow | undefined =>
    sessions
      .filter(
        (one) =>
          one.startedAt <= at && (one.endedAt === null ? sessionAlive(one) : one.endedAt >= at),
      )
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  const rootFor = (
    session: string | null,
    assigner: string | null,
    at: string | null = null,
  ): { id: string; guessed: boolean } => {
    let guessed = false;
    let one = session === null ? undefined : sessionById.get(session);
    const fired = assigner !== null && assigner.startsWith('process:');
    if (one === undefined && session === null && !fired && at !== null) {
      one = openThen(at);
      guessed = one !== undefined;
      if (one === undefined && (recordedFrom === undefined || at < recordedFrom)) {
        if (!roots.has('earlier')) {
          roots.set('earlier', {
            id: 'earlier',
            kind: 'earlier',
            label: 'earlier sessions',
            session: null,
            current: false,
            process: null,
            folder: null,
            latest: '',
          });
        }
        return { id: 'earlier', guessed: true };
      }
    }
    if (one !== undefined) {
      const id = `session:${one.id}`;
      if (!roots.has(id)) {
        roots.set(id, {
          id,
          kind: 'session',
          label: sessionName(one, now),
          session: sessionInfo(one, now),
          current: one.id === shown?.id,
          process: null,
          folder: one.folder,
          latest: one.startedAt,
        });
      }
      return { id, guessed };
    }
    if (assigner !== null && fired) {
      if (!roots.has(assigner)) {
        roots.set(assigner, {
          id: assigner,
          kind: 'process',
          label: `process ${assigner.slice('process:'.length)}`,
          session: null,
          current: false,
          process: assigner.slice('process:'.length),
          folder: null,
          latest: '',
        });
      }
      return { id: assigner, guessed: false };
    }
    if (!roots.has('none')) {
      roots.set('none', {
        id: 'none',
        kind: 'none',
        label: 'started without a session',
        session: null,
        current: false,
        process: null,
        folder: null,
        latest: '',
      });
    }
    return { id: 'none', guessed: false };
  };
  // Other sessions of the folder show even with no work yet, open or ended.
  for (const one of sessions) rootFor(one.id, null);
  // The persons that are on (P57).
  const keptRows = await keptNodes(ledger, {
    names,
    ids,
    now,
    home: deps.home,
    pathOf: (project) => (project === null ? undefined : projectPath.get(project)) ?? sessionPath,
    modelOf: modelName,
    workingAt: workingOn,
  });
  for (const node of keptRows) stamp.set(node.id, node.started ?? '');
  await pause();
  const everyNode = [...nodes, ...runNodes, ...keptRows];
  const nodeById = new Map(everyNode.map((node) => [node.id, node]));
  const rootOfTop = (node: TreeNode): { id: string; guessed: boolean } => {
    if (node.kind === 'flow-run') {
      const run = runById.get(node.id)!;
      const hang = facts.hangs.get(run.id);
      const starter = hang?.task === undefined ? undefined : byTask.get(hang.task);
      const top = starter === undefined ? undefined : chainTop(starter, byTask);
      return rootFor(
        hang?.session ?? top?.session ?? null,
        top?.assigner ?? run.startedBy,
        top?.createdAt ?? run.startedAt,
      );
    }
    if (node.kind === 'kept') return rootFor(null, null, node.started);
    const task = byTask.get(node.id)!;
    const top = chainTop(task, byTask);
    return rootFor(task.session ?? top.session, top.assigner, top.createdAt);
  };
  const rootOf = (node: TreeNode): { id: string; guessed: boolean } => {
    const seen = new Set<string>();
    let at = node;
    while (at.parent !== null && !seen.has(at.id)) {
      seen.add(at.id);
      const up = nodeById.get(at.parent);
      if (!up) break;
      at = up;
    }
    return rootOfTop(at);
  };
  for (const node of everyNode) {
    const placed = rootOf(node);
    node.root = placed.id;
    if (placed.guessed) node.guessed = true;
    const root = roots.get(node.root)!;
    const at = stamp.get(node.id) ?? '';
    if (at > root.latest) root.latest = at;
  }
  const firstOf = new Map<string, string>();
  for (const node of everyNode) {
    const root = roots.get(node.root)!;
    const session = root.session === null ? undefined : sessionById.get(root.session.id);
    if (node.parent !== null || session === undefined || session.name !== null) continue;
    const at = stamp.get(node.id) ?? '';
    if (node.title === '' || at >= (firstOf.get(root.id) ?? '~')) continue;
    firstOf.set(root.id, at);
    root.about = first(node.title);
  }
  // The UI's own session first, then the open sessions by last activity, then the rest newest first.
  const rank = (root: TreeRoot): number =>
    root.current ? 0 : root.session?.alive === true ? 1 : 2;
  const rootList = [...roots.values()].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (rank(a) === 1
        ? (b.session?.lastActive ?? '').localeCompare(a.session?.lastActive ?? '')
        : 0) ||
      b.latest.localeCompare(a.latest),
  );
  // Newest first, as before; a run's steps come after, in the order entered, under their run.
  const ordered = [
    ...everyNode
      .filter((node) => node.kind !== 'flow-step')
      .sort((a, b) => (stamp.get(b.id) ?? '').localeCompare(stamp.get(a.id) ?? '')),
    ...nodes.filter((node) => node.kind === 'flow-step').sort((a, b) => seqOf(a) - seqOf(b)),
  ];
  // When each waiting question was typed into its session (P42 point 4), in one read.
  const asked = ordered.flatMap((node) => (node.flow?.question ? [node.flow.question] : []));
  if (asked.length > 0) {
    const told = await ledger.toldAt(asked);
    for (const node of ordered) {
      if (node.flow?.question) node.flow.told = told.get(node.flow.question) ?? null;
    }
  }
  const holding = projects
    .filter((one) => one.path !== null && folderWithin(folder, one.path))
    .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))
    .at(0);
  return {
    folder,
    project: holding?.name ?? null,
    now: now.toISOString(),
    session: shown ? sessionInfo(shown, now) : null,
    roots: rootList,
    nodes: ordered,
    flows,
    counts: {
      flowRuns: flows.filter((one) => GOING.has(one.state)).length,
      questions: questions.length,
    },
    questions,
    toDecide,
    history: historyOf(rows, tasks, ordered, sessions, facts),
    ...(visible.hidden.size > 0 ? { hidden: visible.lines() } : {}),
  };
}

const handsIn = (outputs: readonly { type: string }[]): boolean =>
  outputs.some((one) => one.type === 'commit' || one.type === 'pr');

/** Where a done job's change is, in words, with the job to merge when it isn't in your folder. */
export function whereChange(task: string, at: Standing): { words: string; merge?: string } {
  const fix = at.fixedBy;
  if (at.state === 'merged') return { words: 'merged' };
  if (fix?.state === 'merged') return { words: `merged with ${shortId(fix.task)}` };
  if (fix?.state === 'undone') return { words: 'undone', merge: fix.task };
  if (fix !== undefined) {
    if (fix.done) return { words: `fixed by ${shortId(fix.task)}`, merge: fix.task };
    if (fix.needs) {
      const what = fix.needs === 'answer' ? 'waits for an answer' : 'stopped short';
      return { words: `its fix ${shortId(fix.task)} ${what}` };
    }
    return { words: `being fixed by ${shortId(fix.task)}` };
  }
  if (at.clash) return { words: `conflicted with ${at.clash.main}`, merge: task };
  if (at.part) return { words: 'only a part merged', merge: task };
  return { words: at.state === 'undone' ? 'undone' : 'not in your folder yet', merge: task };
}

/** Whether a flow run puts its steps' work into the folder itself, or may still do so. */
function joinsItself(run: FlowFacts['runs'][number], facts: FlowFacts): boolean {
  if (run.driver !== 'script') return false;
  if (run.state !== 'ended') return true;
  return (
    facts.snapshots
      .get(run.id)
      ?.steps.some((step) => step.actor.kind === 'harness' && step.actor.what === 'merge') === true
  );
}

/** Given by you or your session: not by an agent or a flow. */
const givenByYou = (assigner: string): boolean =>
  !assigner.startsWith('flow:') && parseAgentRef(assigner) === undefined;

/** The flow runs the caller may see, with their steps. */
async function visibleFacts(visible: Visible, facts: FlowFacts): Promise<FlowFacts> {
  if (visible.all) return facts;
  const runs = await visible.filter(facts.runs, (run) => run.project);
  const ids = new Set(runs.map((run) => run.id));
  return {
    ...facts,
    runs,
    entries: new Map([...facts.entries].filter(([run]) => ids.has(run))),
    entryOfTask: new Map([...facts.entryOfTask].filter(([, entry]) => ids.has(entry.run))),
    outputs: new Map([...facts.outputs].filter(([run]) => ids.has(run))),
  };
}

/** What happened in the tree, oldest first, the last `HISTORY_LINES`. */
function historyOf(
  rows: readonly HistoryRow[],
  tasks: readonly TaskRow[],
  nodes: readonly TreeNode[],
  sessions: readonly SessionRow[],
  facts: FlowFacts,
): TreeHistory[] {
  const out: TreeHistory[] = [];
  // A flow step's own events are the run's (P40 point 8): not also a task starting and ending.
  const ids = new Set(
    tasks.filter((task) => !facts.entryOfTask.has(task.id)).map((task) => task.id),
  );
  const runs = new Map(facts.runs.map((run) => [run.id, run]));
  const entryById = new Map([...facts.entryOfTask.values()].map((entry) => [entry.id, entry]));
  const agents = new Map(nodes.map((node) => [node.id, node.agent]));
  const who = (task: string): string => agents.get(task) ?? 'an agent';
  const add = (
    row: HistoryRow,
    task: string | null,
    kind: TreeHistory['kind'],
    text: string,
  ): void => {
    out.push({ at: row.at, task, kind, text });
  };
  const asker = new Map<string, string>();
  const mine = new Set(sessions.map((one) => one.id));
  for (const row of rows) {
    const b = (row.body ?? {}) as Record<string, unknown>;
    const task = typeof b.task === 'string' ? b.task : typeof b.id === 'string' ? b.id : null;
    switch (row.type) {
      case 'task.created':
        if (task !== null && ids.has(task)) {
          add(row, task, 'start', `${who(task)} started: ${first(String(b.title ?? ''))}`);
        }
        break;
      case 'transition':
        if (b.entity !== 'task' || task === null || !ids.has(task)) break;
        if (b.to === 'done') add(row, task, 'done', `${who(task)} is done`);
        else if (b.to === 'failed') add(row, task, 'fail', `${who(task)} failed`);
        else if (b.to === 'dropped' || b.to === 'cancelled') {
          add(row, task, 'stop', `${who(task)} was stopped`);
        } else if (b.to === 'awaiting-assigner' && b.cause === 'stop') {
          add(row, task, 'stop', `${who(task)} was stopped`);
        } else if (b.to === 'awaiting-assigner')
          add(row, task, 'fail', `${who(task)} stopped short`);
        break;
      case FLOW_EVENTS.started: {
        const run = typeof b.run === 'string' ? runs.get(b.run) : undefined;
        if (run) {
          const input = first(run.input);
          add(row, run.id, 'start', `flow ${run.flow} started${input === '' ? '' : `: ${input}`}`);
        }
        break;
      }
      case FLOW_EVENTS.entry: {
        const entry = typeof b.entry === 'string' ? entryById.get(b.entry) : undefined;
        if (entry && b.retried !== true) {
          add(row, entry.task, 'start', `${who(entry.task)} started ${stepLabel(entry)}`);
        }
        break;
      }
      case FLOW_EVENTS.answer: {
        const entry = typeof b.entry === 'string' ? entryById.get(b.entry) : undefined;
        if (entry && b.late !== true && b.late !== 1) {
          const by = typeof b.by === 'string' && b.by !== '' ? ` (by ${b.by})` : '';
          add(
            row,
            entry.task,
            'answer',
            `${stepLabel(entry)} answered ${String(b.answer ?? '')}${by}`,
          );
        }
        break;
      }
      case FLOW_EVENTS.state: {
        const run = typeof b.run === 'string' ? runs.get(b.run) : undefined;
        if (!run) break;
        const why = typeof b.why === 'string' && b.why !== '' ? `: ${b.why}` : '';
        if (b.state === 'held') add(row, run.id, 'ask', `flow ${run.flow} is held${why}`);
        else if (b.state === 'running' && why !== '') {
          add(row, run.id, 'answer', `flow ${run.flow} goes on${why}`);
        } else if (b.state === 'ended') {
          const stopped = b.why === 'stopped' || b.why === 'goal cancelled';
          const ok =
            b.why === 'done' || String(b.why).startsWith('ended by ') || b.why === 'goal done';
          add(row, run.id, stopped ? 'stop' : ok ? 'done' : 'fail', `flow ${run.flow} ended${why}`);
        }
        break;
      }
      case 'request.raised':
        // A `you` step waiting for you is its own line (P40 point 8); its answer is the step's.
        if (
          task !== null &&
          b.purpose === FLOW_YOU_PURPOSE &&
          facts.entryOfTask.has(task) &&
          typeof b.request === 'string'
        ) {
          const entry = facts.entryOfTask.get(task)!;
          add(row, task, 'ask', `waiting for you at ${stepLabel(entry)}`);
          break;
        }
        if (task !== null && ids.has(task) && typeof b.request === 'string') {
          asker.set(b.request, task);
          add(row, task, 'ask', first(String(b.question ?? '')));
        }
        break;
      case 'request.up': {
        const from = typeof b.request === 'string' ? asker.get(b.request) : undefined;
        if (from !== undefined) add(row, from, 'ask', 'the question went up a level');
        break;
      }
      case 'request.answered': {
        const from = typeof b.request === 'string' ? asker.get(b.request) : undefined;
        if (from !== undefined) add(row, from, 'answer', first(String(b.answer ?? '')));
        break;
      }
      case 'session.started':
        if (typeof b.session === 'string' && mine.has(b.session)) {
          add(row, null, 'session', `a ${String(b.tool ?? 'shell')} session opened`);
        }
        break;
      case 'session.ended':
        if (typeof b.session === 'string' && mine.has(b.session)) {
          add(row, null, 'session', 'a session closed');
        }
        break;
      case 'session.routed':
        if (typeof b.session === 'string' && mine.has(b.session)) {
          add(row, null, 'session', 'questions of a closed session went to an open one');
        }
        break;
    }
  }
  return out.slice(-HISTORY_LINES);
}
