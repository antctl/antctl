// Goals', tasks', runs' and their transitions' rules (ADR-0022, FR-09.09–FR-09.12): the states, the
// end reasons, and every allowed move. The ledger checks each transition against these tables and
// refuses the rest.

/** A task's states (FR-09.11). */
export const TASK_STATES = [
  'queued',
  'running',
  'awaiting-assigner',
  'waiting-quota',
  'waiting-decision',
  'blocked',
  'in-review',
  'done',
  'failed',
  'dropped',
  'cancelled',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** A final task never gets a new run (ADR-0022). */
export const FINAL_TASK_STATES: readonly TaskState[] = ['done', 'failed', 'dropped', 'cancelled'];

/**
 * A task's `kind` is a free label its assigner picks (ADR-0022 point 8, P06 point 0.6); `check` is
 * kept for the test tasks of `antctl check` and `init`.
 */
export type TaskKind = string;
export const CHECK_KIND = 'check';
// A flow's entry task has the kind `<flow>/<step>` (P26 point 3), so a kind is long enough for both.
export const MAX_KIND_LENGTH = 128;

/** Why `kind` can't be a task's kind, or undefined when it can. */
export function badKind(kind: string): string | undefined {
  if (kind.trim() === '') return "a kind can't be empty";
  if (kind.length > MAX_KIND_LENGTH) return `a kind is at most ${MAX_KIND_LENGTH} characters`;
  if (kind === CHECK_KIND) return `"${CHECK_KIND}" is kept for test tasks`;
  return undefined;
}

/** Why a run ended: exactly one per run (FR-09.10). */
export const END_REASONS = [
  'report',
  'finished',
  'waiting',
  'stuck',
  'interrupted',
  'out-of-quota',
  'cancelled',
  'stopped',
  'revoked',
  'refused',
  'adapter-failure',
] as const;
export type EndReason = (typeof END_REASONS)[number];

export const RUN_STATES = ['running', 'ended'] as const;
export type RunState = (typeof RUN_STATES)[number];

/** A goal's priority (FR-09.14), which its tasks take. */
export const PRIORITIES = ['urgent', 'normal', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];

/**
 * A goal's states (FR-09.12): `done` and `cancelled` are stored; the others are worked out from its
 * tasks on read.
 */
export const GOAL_STATES = ['open', 'in-progress', 'waiting', 'done', 'cancelled'] as const;
export type GoalState = (typeof GOAL_STATES)[number];
export type ClosedGoal = Extract<GoalState, 'done' | 'cancelled'>;

/**
 * A goal's state in ADR-0022's order: closed as stored; `open` with no task yet; `in-progress`
 * while a task is queued or running; otherwise `waiting` (every open task waits, or none is open
 * and its planner decides).
 */
export function goalState(closed: ClosedGoal | null, tasks: readonly TaskState[]): GoalState {
  if (closed !== null) return closed;
  if (tasks.length === 0) return 'open';
  if (tasks.some((state) => state === 'queued' || state === 'running')) return 'in-progress';
  return 'waiting';
}

/** `''` is "not there yet". */
const TASK_MOVES: Record<TaskState | '', readonly TaskState[]> = {
  '': ['queued'],
  // A task left out of a new plan version before it had a run is dropped (ADR-0022 point 9).
  // `waiting-decision`: a flow's `you` step waits for `flow answer` from the start (P26 point 3).
  queued: ['running', 'awaiting-assigner', 'waiting-quota', 'dropped', 'waiting-decision'],
  running: [
    'done',
    'in-review',
    'awaiting-assigner',
    'queued',
    'waiting-quota',
    'waiting-decision',
    'blocked',
    // A flow's command step that errors ends its entry failed, with no stop at an assigner.
    'failed',
  ],
  'awaiting-assigner': ['queued', 'done', 'failed', 'dropped'],
  // `awaiting-assigner`: a stop, or its ability switched off while it waited.
  'waiting-quota': ['queued', 'waiting-decision', 'awaiting-assigner', 'dropped'],
  // `done`: a flow's `you` step answered; `dropped`: its timeout, or a held flow's entry given up;
  // `awaiting-assigner`: a stop, its question withdrawn.
  'waiting-decision': ['queued', 'waiting-quota', 'awaiting-assigner', 'done', 'dropped'],
  blocked: ['queued', 'dropped', 'awaiting-assigner'],
  'in-review': ['done', 'dropped', 'queued'],
  done: [],
  failed: [],
  dropped: [],
  cancelled: [],
};

/** A script's step antctl did itself, with no run (P74): its task ends from the queue. No other task may. */
const SCRIPT_STEP_MOVES: readonly TaskState[] = ['done', 'failed'];

const RUN_MOVES: Record<RunState | '', readonly RunState[]> = {
  '': ['running'],
  running: ['ended'],
  ended: [],
};

export type Entity = 'task' | 'run' | 'goal';

/**
 * True when `entity` may go from `from` (`null`: it's new) to `to` (ADR-0022's table).
 * `scriptStep`: the answer of a script's step moves its own task.
 */
export function allowedMove(
  entity: Entity,
  from: string | null,
  to: string,
  scriptStep = false,
): boolean {
  if (entity === 'task') {
    if (scriptStep && from === 'queued' && SCRIPT_STEP_MOVES.includes(to as TaskState)) return true;
    // Any non-final state can go to cancelled.
    if (to === 'cancelled') return from !== null && !isFinalTask(from);
    return (TASK_MOVES[(from ?? '') as TaskState | ''] ?? []).includes(to as TaskState);
  }
  if (entity === 'goal') {
    // Only a goal's closing is stored; it closes once.
    return (
      from !== null &&
      from !== 'done' &&
      from !== 'cancelled' &&
      (to === 'done' || to === 'cancelled')
    );
  }
  return (RUN_MOVES[(from ?? '') as RunState | ''] ?? []).includes(to as RunState);
}

export function isFinalTask(state: string): boolean {
  return (FINAL_TASK_STATES as readonly string[]).includes(state);
}

/**
 * A loop in waits between tasks (FR-09.04): the tasks around it, first one repeated last, or
 * undefined. `waits` maps a task to the tasks it waits for.
 */
export function findWaitLoop(waits: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const done = new Set<string>();
  const path: string[] = [];
  const onPath = new Set<string>();
  const visit = (task: string): string[] | undefined => {
    if (onPath.has(task)) return [...path.slice(path.indexOf(task)), task];
    if (done.has(task)) return undefined;
    onPath.add(task);
    path.push(task);
    for (const next of waits.get(task) ?? []) {
      const loop = visit(next);
      if (loop) return loop;
    }
    path.pop();
    onPath.delete(task);
    done.add(task);
    return undefined;
  };
  for (const task of waits.keys()) {
    const loop = visit(task);
    if (loop) return loop;
  }
  return undefined;
}
