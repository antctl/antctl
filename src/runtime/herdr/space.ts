// The space a run's work belongs to (P35 decision 2), for its terminal's `space` label: the folder
// of the session its task's tree hangs under, as recorded (P38 point 2); for a task a sync asked
// for, that sync's folder; else its project's folder, the same rule the UI's scope uses. None for a
// run with none of these, such as a colony-wide process.
import type { Ledger, RunRow, TaskRow } from '../../ledger/ledger.js';
import { parentTask } from '../../cli/task-tree.js';

/** The folder of the main session a task's tree hangs under, as recorded; undefined for older rows. */
export async function sessionFolder(ledger: Ledger, task: TaskRow): Promise<string | undefined> {
  const seen = new Set<string>();
  for (let at: TaskRow | undefined = task; at && !seen.has(at.id);) {
    seen.add(at.id);
    if (at.session !== null) return (await ledger.session(at.session))?.folder;
    const up: string | null = at.startedBy ?? at.parent;
    at = up === null ? undefined : await ledger.task(up);
  }
  return undefined;
}

/** The space of `run`'s work, as the ledger has it; never throws. */
export async function spaceOfRun(
  ledger: Ledger,
  run: RunRow,
  goalId: string | null,
): Promise<string | null> {
  try {
    // A check or a limit check turn belongs to no folder.
    if (run.kind === 'desk' || run.kind === 'check') return null;
    const task = run.task === null ? undefined : await ledger.task(run.task);
    const goal =
      (task?.goal ?? goalId) === null ? undefined : await ledger.goal((task?.goal ?? goalId)!);
    // The main session its tree hangs under, as recorded (P38).
    if (task) {
      const folder = await sessionFolder(ledger, task);
      if (folder !== undefined) return folder;
    }
    // A task asked for by a sync of a folder is that folder's.
    if (task) {
      // Loaded here: the sync's module is heavy, and most callers of this file never reach it.
      const { SYNC_EVENTS } = await import('../../sync/sources.js');
      for (const row of await ledger.history({ type: SYNC_EVENTS.requested })) {
        const body = row.body as Record<string, unknown>;
        if (body.task === task.id && typeof body.folder === 'string') return body.folder;
      }
    }
    const project = task?.project ?? goal?.project ?? null;
    return project === null ? null : ((await ledger.project(project))?.path ?? null);
  } catch {
    return null;
  }
}

/**
 * The task that started `run`'s task, for its terminal's `parent` label (Herdr's sidebar tree): its
 * explicit parent, else the task its assigner's live run is on (`cli/task-tree.ts`); never throws.
 */
export async function parentOfRun(ledger: Ledger, run: RunRow): Promise<string | null> {
  try {
    if (run.task === null) return null;
    const task = await ledger.task(run.task);
    if (!task) return null;
    const working = new Map<string, string>();
    for (const live of await ledger.runningRuns()) {
      if (
        live.id !== run.id &&
        live.task !== null &&
        live.agent !== null &&
        !working.has(live.agent)
      ) {
        working.set(live.agent, live.task);
      }
    }
    return parentTask(task, working, await ledger.firedFrom());
  } catch {
    return null;
  }
}

/**
 * The session at the top of `run`'s task chain, for its terminal's `session` label (Herdr's
 * sidebar groups runs by it): the one P46 routes its questions to first (its task's chain, else the
 * session its goal's flow run hangs under or its goal's first task came from); never throws.
 */
export async function sessionOfRun(
  ledger: Ledger,
  run: RunRow,
  goalId: string | null,
): Promise<string | null> {
  try {
    const task = run.task === null ? undefined : await ledger.task(run.task);
    const chain = async (from: TaskRow | undefined): Promise<string | undefined> => {
      const seen = new Set<string>();
      for (let at = from; at && !seen.has(at.id);) {
        seen.add(at.id);
        if (at.session !== null) return at.session;
        const up: string | null = at.startedBy ?? at.parent;
        at = up === null ? undefined : await ledger.task(up);
      }
      return undefined;
    };
    const own = await chain(task);
    if (own !== undefined) return own;
    const goal = task?.goal ?? goalId;
    if (goal === null) return null;
    const flow = (await ledger.flowRuns()).find((one) => one.goal === goal);
    const hang = flow ? (await ledger.flowHangs()).get(flow.id) : undefined;
    if (hang?.session) return hang.session;
    if (hang?.task) return (await chain(await ledger.task(hang.task))) ?? null;
    for (const one of (await ledger.tasks()).filter((t) => t.goal === goal).reverse()) {
      const found = await chain(one);
      if (found !== undefined) return found;
    }
    return null;
  } catch {
    return null;
  }
}
