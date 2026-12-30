// Goals and plans in `antctl status` (FR-12.17, FR-09.02, FR-09.12; P06 phase 2): a goals
// section (state, priority, planner, project, open tasks); `status <goal>` with its plan's current
// version (each key, owner, state, lane, effort, waits) and its runs, or an earlier version with
// `--version <n>`; and the goals' tasks picked by `--goal`, `--person`, `--project`, `--state` and
// `--since`, combined.
import { quotaWaitText } from '../quota/wait.js';
import { goalStateWord } from '../goals/ended.js';
import { UsageError } from '../errors.js';
import type { GoalRow, Ledger, PlanVersion, TaskRow } from '../ledger/ledger.js';
import { TASK_STATES, isFinalTask } from '../ledger/states.js';
import { diskWaits } from '../disk/budget.js';
import { reviewStatus, reviewText, type ReviewStatus } from '../lanes/review.js';
import { RESTRICTED_GOAL, type Visible } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import { shortId } from './ids.js';
import { fromText, parentTask, treeRows } from './task-tree.js';

/** A goal as `antctl status` shows it. */
export interface GoalStatus {
  id: string;
  text: string;
  state: string;
  priority: string;
  planner: string;
  creator: string;
  project: string | null;
  /** Its tasks that aren't final. */
  openTasks: number;
  tasks: number;
  /** Its plan's latest version, if it has one. */
  planVersion: number | null;
  /** When it was given (P30 point 3), so two goals with the same text show apart. */
  createdAt: string;
}

/**
 * The goals; for a run (a `desk` included), a goal whose project leaves its lane's vendor out shows
 * only as "a goal in a restricted project" (ADR-0018 point 3).
 */
export async function goalStatuses(ledger: Ledger, visible?: Visible): Promise<GoalStatus[]> {
  const out: GoalStatus[] = [];
  const goals = await ledger.goals();
  // Every goal's tasks and latest plan version, each in one read.
  const byGoal = new Map<string, TaskRow[]>();
  for (const task of goals.length > 0 ? await ledger.tasks() : []) {
    if (task.goal === null) continue;
    const of = byGoal.get(task.goal);
    if (of) of.push(task);
    else byGoal.set(task.goal, [task]);
  }
  const versions = await ledger.latestPlanVersions();
  for (const goal of goals) {
    const tasks = byGoal.get(goal.id) ?? [];
    out.push({
      id: goal.id,
      text: (await visible?.hides(goal.project)) ? RESTRICTED_GOAL : goal.text,
      // Asked only where it can differ: each ask reads the ledger again.
      state: tasks.every((task) => task.state === 'dropped' || task.state === 'cancelled')
        ? await goalStateWord(ledger, goal)
        : goal.state,
      priority: goal.priority,
      planner: goal.planner,
      creator: goal.creator,
      project: goal.project,
      openTasks: tasks.filter((task) => !isFinalTask(task.state)).length,
      tasks: tasks.length,
      planVersion: versions.get(goal.id) ?? null,
      createdAt: goal.createdAt,
    });
  }
  return out;
}

/** At most this many characters of a goal's text in a table. */
const TEXT_SHOWN = 48;

function clip(text: string): string {
  const line = text.split(/\r?\n/)[0]!;
  return line.length > TEXT_SHOWN ? `${line.slice(0, TEXT_SHOWN - 1)}…` : line;
}

/** Finished goals the everyday view lists, the latest first, before it counts the older ones. */
const FINISHED_SHOWN = 10;

/**
 * The goals section: open goals first, then closed ones, each group the newest first. Each shows its short id and when it was
 * given, so two of the same text show apart; the everyday view leaves out the priority and planner,
 * which `--lanes` (`detailed`) keeps (P30 point 3).
 */
export function goalLines(
  goals: readonly GoalStatus[],
  table: (rows: string[][]) => string[],
  detailed = false,
  time: (iso: string) => string = (iso) => iso,
): string[] {
  if (goals.length === 0) return [];
  const order = (goal: GoalStatus): number =>
    ['done', 'cancelled', 'dropped'].includes(goal.state) ? 1 : 0;
  const newest = [...goals].sort(
    (a, b) => order(a) - order(b) || b.createdAt.localeCompare(a.createdAt),
  );
  const open = newest.filter((goal) => order(goal) === 0).length;
  const sorted = detailed ? newest : newest.slice(0, open + FINISHED_SHOWN);
  const older = newest.length - sorted.length;
  const rows = [
    detailed
      ? ['goal', 'state', 'priority', 'planner', 'project', 'open tasks', 'given', 'what']
      : ['goal', 'state', 'project', 'open tasks', 'given', 'what'],
    ...sorted.map((goal) => [
      shortId(goal.id),
      goal.state,
      ...(detailed ? [goal.priority, goal.planner] : []),
      goal.project ?? '-',
      `${goal.openTasks} of ${goal.tasks}`,
      time(goal.createdAt),
      clip(goal.text),
    ]),
  ];
  return [
    '',
    ...table(rows),
    ...(older > 0
      ? [`and ${older} older finished (\`${COMMAND} status --lanes\` lists them)`]
      : []),
  ];
}

/** A task as the goal view and the filters show it. */
export interface GoalTaskStatus {
  id: string;
  key: string | null;
  goal: string | null;
  /** The task it's part of (`assign --part-of`), so a view can show it under that one. */
  parent: string | null;
  /** The task whose run started it, and the main session it came from (P38); none for older rows. */
  startedBy: string | null;
  session: string | null;
  title: string;
  owner: string | null;
  assigner: string;
  state: string;
  lane: string | null;
  effort: string | null;
  kind: string | null;
  project: string | null;
  /** The keys (or short ids) of the tasks it waits for, and `disk` while a disk budget keeps it. */
  waits: string[];
  runs: {
    id: string;
    lane: string;
    state: string;
    endReason: string | null;
    /** The effort it was started at. */
    effort: string | null;
    /** The credentials it was given, by name (FR-07.11). */
    credentials: string[];
  }[];
  /** The task it reviews and its verdicts, for a review (ADR-0015 points 4–5). */
  review?: ReviewStatus;
  /** Its last report's one-line summary, e.g. what the simple view's Done today shows (P16). */
  summary: string | null;
  updated: string;
}

async function taskStatus(
  ledger: Ledger,
  task: TaskRow,
  keys: ReadonlyMap<string, string>,
): Promise<GoalTaskStatus> {
  const runs = await ledger.runs(task.id);
  return {
    id: task.id,
    key: task.key,
    goal: task.goal,
    parent: task.parent,
    startedBy: task.startedBy,
    session: task.session,
    title: task.title,
    owner: task.owner,
    assigner: task.assigner,
    state: task.state,
    lane: task.lane,
    effort: task.effort,
    kind: task.kind,
    project: task.project,
    waits: [
      ...task.waitsFor.map((id) => keys.get(id) ?? shortId(id)),
      ...(task.state === 'queued' && (await diskWaits(ledger)).has(task.id) ? ['disk'] : []),
      ...(task.state === 'queued' &&
      (await (await import('../credentials/wait.js')).storeWaits(ledger)).has(task.id)
        ? ['password store']
        : []),
      // What a task waiting for quota waits for: its pool and reset, or a budget (FR-13.12).
      ...[await quotaWaitText(ledger, task)].filter((one) => one !== undefined),
    ],
    runs: runs.map((run) => ({
      id: run.id,
      lane: run.lane,
      state: run.state,
      endReason: run.endReason,
      effort: run.effort,
      credentials: run.credentials,
    })),
    ...(await reviewOf(ledger, task.id)),
    summary: await lastSummary(ledger, runs),
    updated: task.updatedAt,
  };
}

/** The summary of the last of `runs` that reported, as one line; null when none did. */
async function lastSummary(
  ledger: Ledger,
  runs: readonly { id: string }[],
): Promise<string | null> {
  for (const run of [...runs].reverse()) {
    const summary = (await ledger.report(run.id))?.summary;
    if (summary) return summary.replace(/\s+/g, ' ').trim();
  }
  return null;
}

async function reviewOf(ledger: Ledger, task: string): Promise<{ review?: ReviewStatus }> {
  const review = await reviewStatus(ledger, task);
  return review ? { review } : {};
}

/** The reviews among `tasks`, one line each (ADR-0015 point 5). */
function reviewLines(tasks: readonly GoalTaskStatus[]): string[] {
  const reviews = tasks.filter((task) => task.review);
  if (reviews.length === 0) return [];
  return [
    '',
    'reviews:',
    ...reviews.map((task) => `  task ${shortId(task.id)} ${reviewText(task.review!, shortId)}`),
  ];
}

function runsText(task: GoalTaskStatus): string {
  return (
    task.runs
      .map(
        (run) =>
          `${run.endReason ?? run.state}${run.credentials.length > 0 ? ` [${run.credentials.join(', ')}]` : ''}`,
      )
      .join(', ') || '-'
  );
}

function taskRows(
  tasks: readonly GoalTaskStatus[],
  withGoal: boolean,
  /** Per task id: the tree text before its id, and a note after it. */
  tree?: ReadonlyMap<string, { prefix: string; note: string }>,
): string[][] {
  return [
    [
      ...(withGoal ? ['goal'] : ['key']),
      'task',
      'owner',
      'state',
      'model',
      'effort',
      'waits for',
      'runs',
    ],
    ...tasks.map((task) => [
      ...(withGoal ? [task.goal ? shortId(task.goal) : '-'] : [task.key ?? '-']),
      `${tree?.get(task.id)?.prefix ?? ''}${shortId(task.id)}${tree?.get(task.id)?.note ?? ''}`,
      task.owner ?? '-',
      task.state,
      task.lane ?? '-',
      task.effort ?? '-',
      task.waits.join(', ') || '-',
      runsText(task),
    ]),
  ];
}

/** One goal in full (FR-12.17), as text and as data. */
export interface OneGoal {
  goal: GoalRow;
  /** The goal's state as people read it. */
  stateWord?: string;
  version: PlanVersion | null;
  versions: number;
  /** The version's tasks in its key order, then the goal's tasks outside the plan. */
  tasks: GoalTaskStatus[];
  others: GoalTaskStatus[];
}

export async function oneGoal(ledger: Ledger, goal: GoalRow, version?: number): Promise<OneGoal> {
  const versions = await ledger.planVersions(goal.id);
  const shown =
    version === undefined ? versions.at(-1) : versions.find((one) => one.version === version);
  if (version !== undefined && !shown) {
    throw new UsageError(
      `goal ${shortId(goal.id)} has no plan version ${version}`,
      versions.length > 0 ? { fix: `its versions are 1 to ${versions.length}` } : {},
    );
  }
  const keys = new Map(Object.entries(shown?.tasks ?? {}).map(([key, id]) => [id, key]));
  const all = await ledger.tasks({ goal: goal.id });
  const tasks: GoalTaskStatus[] = [];
  for (const id of Object.values(shown?.tasks ?? {})) {
    const task = all.find((one) => one.id === id) ?? (await ledger.task(id));
    if (task) tasks.push(await taskStatus(ledger, task, keys));
  }
  const inPlan = new Set(versions.flatMap((one) => Object.values(one.tasks)));
  const others: GoalTaskStatus[] = [];
  for (const task of all.reverse()) {
    if (!inPlan.has(task.id)) others.push(await taskStatus(ledger, task, keys));
  }
  // A task a run of this goal fired by a command (a process, in its own goal) hangs under the task
  // of that run, listed here with its own goal's tasks outside the plan.
  const mine = new Set([...tasks, ...others].map((one) => one.id));
  for (const [fired, from] of await ledger.firedFrom()) {
    if (!mine.has(from)) continue;
    const known = [...tasks, ...others].find((one) => one.id === fired);
    if (known) {
      if (known.parent === null) known.parent = from;
      continue;
    }
    const task = await ledger.task(fired);
    if (task) others.push({ ...(await taskStatus(ledger, task, keys)), parent: from });
  }
  return {
    goal,
    stateWord: await goalStateWord(ledger, goal),
    version: shown ?? null,
    versions: versions.length,
    tasks,
    others,
  };
}

/**
 * Tasks as a tree of who started what: under the task they're part of, or the task their assigner
 * is working on; one whose parent isn't listed stays at the top with "(from <assigner>)".
 */
function taskTree(tasks: readonly GoalTaskStatus[]): {
  order: GoalTaskStatus[];
  tree: Map<string, { prefix: string; note: string }>;
} {
  // The agents' working tasks: their running task, else their latest open one.
  const working = new Map<string, string>();
  for (const task of tasks) {
    if (task.owner !== null && task.state === 'running') working.set(task.owner, task.id);
  }
  const parents = new Map(tasks.map((task) => [task.id, parentTask(task, working)]));
  const rows = treeRows(
    tasks,
    (task) => task.id,
    (task) => parents.get(task.id) ?? null,
  );
  const tree = new Map<string, { prefix: string; note: string }>();
  for (const row of rows) {
    const parent = parents.get(row.item.id) ?? null;
    tree.set(row.item.id, {
      prefix: row.prefix,
      note: row.root ? fromText(row.item.assigner, parent !== null) : '',
    });
  }
  return { order: rows.map((row) => row.item), tree };
}

export function oneGoalLines(
  view: OneGoal,
  table: (rows: string[][]) => string[],
  minute: (iso: string) => string,
): string[] {
  const { goal, version } = view;
  const lines = [
    `goal ${shortId(goal.id)}: ${goal.text}`,
    `  state: ${view.stateWord ?? goal.state}, priority ${goal.priority}`,
    `  planner: ${goal.planner}; created by ${goal.creator} ${minute(goal.createdAt)}`,
  ];
  if (goal.project) lines.push(`  project: ${goal.project}`);
  if (!version) {
    lines.push(
      goal.state === 'done' || goal.state === 'cancelled'
        ? '  no plan: it was done without one'
        : '  no plan yet',
    );
  } else {
    const latest = version.version === view.versions ? ', the current one' : ` of ${view.versions}`;
    lines.push(
      `  plan version ${version.version}${latest}: by ${version.by} ${minute(version.at)}${version.why ? ` (${version.why})` : ''}`,
    );
    if (version.added.length > 0) lines.push(`    added ${version.added.join(', ')}`);
    if (version.dropped.length > 0) lines.push(`    dropped ${version.dropped.join(', ')}`);
    if (view.tasks.length > 0) lines.push('', ...table(taskRows(view.tasks, false)));
  }
  if (view.others.length > 0) {
    const { order, tree } = taskTree(view.others);
    lines.push('', 'tasks outside the plan:', ...table(taskRows(order, false, tree)));
  }
  lines.push(...reviewLines([...view.tasks, ...view.others]));
  return lines;
}

export { sinceTime } from './since.js';

export interface TaskFilters {
  goal?: string;
  person?: string;
  project?: string;
  states?: string[];
  since?: string;
}

/**
 * The goals' tasks matching every filter given, newest first; for a run, those of a project its
 * lane's vendor may not see are counted as hidden instead (ADR-0018 point 3).
 */
export async function filteredTasks(
  ledger: Ledger,
  filters: TaskFilters,
  visible?: Visible,
): Promise<GoalTaskStatus[]> {
  for (const state of filters.states ?? []) {
    if (!(TASK_STATES as readonly string[]).includes(state)) {
      throw new UsageError(`"${state}" isn't a task state`, {
        fix: `use one of ${TASK_STATES.join(', ')}`,
      });
    }
  }
  const out: GoalTaskStatus[] = [];
  for (const task of await ledger.tasks()) {
    if (task.goal === null) continue;
    if (filters.goal !== undefined && task.goal !== filters.goal) continue;
    if (filters.person !== undefined && task.owner !== `person:${filters.person}`) continue;
    if (filters.project !== undefined && task.project !== filters.project) continue;
    if (filters.states && !filters.states.includes(task.state)) continue;
    if (filters.since !== undefined && task.updatedAt < filters.since) continue;
    if (await visible?.hide(task.project)) continue;
    out.push(await taskStatus(ledger, task, new Map()));
  }
  return out;
}

export function filteredTaskLines(
  tasks: readonly GoalTaskStatus[],
  table: (rows: string[][]) => string[],
): string[] {
  if (tasks.length === 0) return ['no task matches'];
  return [...table(taskRows(tasks, true)), `${tasks.length} task(s)`, ...reviewLines(tasks)];
}
