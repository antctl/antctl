// How to take a task's change back, as commands that work for this task (P92 1.1).
import { shortId } from '../cli/ids.js';
import { handedIn } from '../host-api/handed-in.js';
import {
  MERGE_EVENTS,
  type HistoryRow,
  type Ledger,
  type RunRow,
  type TaskRow,
} from '../ledger/ledger.js';
import { fixedJobs, mergeStandings } from '../merge/state.js';
import { parseProjectPath } from '../history/store.js';
import { COMMAND } from '../name.js';
import { heldCopies } from './change.js';
import { ownWrote, writesOfRuns, writesUnknown } from './outputs.js';

/** One command of an undo: a merge to take back, by its task, or a run's changes in the folder. */
export type UndoStep = { merge: string } | { run: string };

export interface TaskUndo {
  /** The commands, in the order to run them; empty when nothing of yours changed or nothing can undo it. */
  commands: string[];
  /** The same as steps. */
  steps: UndoStep[];
  /** Why there is no command though your folder was changed; left out otherwise. */
  none?: string;
  /** Work in your folder itself that was taken back already. */
  undone?: true;
}

/** The recorded change a file has the content of now: undone ones, and their undos, don't count. */
export function standingChange(rows: readonly HistoryRow[]): HistoryRow | undefined {
  let at = rows.length - 1;
  while (at >= 0) {
    const of = (rows[at]!.body as { undo_of?: unknown }).undo_of;
    if (typeof of !== 'number') return rows[at];
    const undone = rows.findIndex((row) => row.seq === of);
    if (undone < 0) return rows[at];
    at = undone - 1;
  }
  return undefined;
}

/**
 * A run's file changes, apart: `own` it surely made, and `unsure`, files in the project's folder that changed
 * while it ran and that neither its actions nor its report name. Those may be yours or another job's.
 */
export async function sureChanges(
  ledger: Ledger,
  run: RunRow,
  changes: readonly HistoryRow[],
): Promise<{ own: HistoryRow[]; unsure: HistoryRow[] }> {
  if (changes.length === 0 || writesUnknown(run)) return { own: [...changes], unsure: [] };
  const writes = await writesOfRuns(ledger, [run]);
  const own: HistoryRow[] = [];
  const unsure: HistoryRow[] = [];
  for (const row of changes) {
    const named = parseProjectPath(String((row.body as { path?: unknown }).path));
    (named && !ownWrote(writes, named.rel) ? unsure : own).push(row);
  }
  return { own, unsure };
}

/** Whether every file of a run's `changes` is back to what it was before the run. */
async function takenBack(ledger: Ledger, changes: readonly HistoryRow[]): Promise<boolean> {
  const first = new Map<string, number>();
  for (const row of changes) {
    const file = (row.body as { path?: unknown }).path;
    if (typeof file === 'string' && !first.has(file)) first.set(file, row.seq);
  }
  for (const [file, seq] of first) {
    if ((standingChange(await ledger.fileChanges(file))?.seq ?? -1) >= seq) return false;
  }
  return true;
}

/**
 * How to take back a task whose merge stands: first the fixes merged after it, newest first, since
 * they may hold the same lines, then its own.
 */
async function mergeUndos(ledger: Ledger, task: string): Promise<TaskUndo> {
  const own = await mergeUndo(ledger, task);
  if (own.none !== undefined) return own;
  const { fixedBy } = await mergeStandings(ledger)(task);
  if (fixedBy?.state !== 'merged' && !fixedBy?.part) return own;
  const after = await mergeUndos(ledger, fixedBy.task);
  if (after.none !== undefined) return after;
  return {
    commands: [...after.commands, ...own.commands],
    steps: [...after.steps, ...own.steps],
  };
}

/** How to take back one merge, by the way it was made. */
async function mergeUndo(ledger: Ledger, task: string): Promise<TaskUndo> {
  const merged = (await ledger.history({ type: MERGE_EVENTS.merged }))
    .filter((row) => (row.body as { task?: string }).task === task)
    .at(-1);
  const route = (merged?.body as { route?: string } | undefined)?.route;
  if (route === 'folder') return { commands: [], steps: [], none: 'a joined copy has no undo' };
  if (route === 'host') {
    return { commands: [], steps: [], none: 'merged on the host: undo it there' };
  }
  return { commands: [`${COMMAND} merge ${shortId(task)} --undo`], steps: [{ merge: task }] };
}

export async function undoOf(ledger: Ledger, task: TaskRow): Promise<TaskUndo> {
  const { state, part, fixedBy } = await mergeStandings(ledger)(task.id);
  if (state === 'merged') return mergeUndos(ledger, task.id);
  // Merged with its fix: the fix's merge is the one to take back.
  if (fixedBy?.state === 'merged') return mergeUndos(ledger, fixedBy.task);
  // Only a part is merged: that part can be taken back.
  if (part) return mergeUndos(ledger, task.id);
  if (fixedBy?.part) return mergeUndos(ledger, fixedBy.task);
  if (state === 'undone') return { commands: [], steps: [] };
  // Work that was handed in or sits in a copy hasn't touched your folder.
  if ((await handedIn(ledger, task.id)) || (await heldCopies(ledger, task.id)).length > 0) {
    return { commands: [], steps: [] };
  }
  const commands: string[] = [];
  const steps: UndoStep[] = [];
  let undone = false;
  let look: string | undefined;
  // A fix that worked in your folder too goes back first: it may have changed the same lines.
  const later = fixedBy?.done ? [fixedBy.task, ...(await fixedJobs(ledger, fixedBy.task))] : [];
  const runs = [];
  for (const one of [...later.slice(0, Math.max(0, later.indexOf(task.id))), task.id]) {
    runs.push(...[...(await ledger.runs(one))].reverse());
  }
  for (const run of runs) {
    const changes = await ledger.runFileChanges(run.id);
    if (changes.length === 0) continue;
    const { own, unsure } = await sureChanges(ledger, run, changes);
    if (await takenBack(ledger, own.length > 0 ? own : unsure)) {
      undone = true;
      continue;
    }
    // Nothing is surely its own: no command that could take back an edit of yours.
    if (own.length > 0) {
      commands.push(`${COMMAND} history --run ${shortId(run.id)} --undo`);
      steps.push({ run: run.id });
    } else look = `${COMMAND} history --run ${shortId(run.id)}`;
  }
  if (commands.length === 0 && look !== undefined) {
    return { commands, steps, none: `nothing shows this job wrote it; to look: ${look}` };
  }
  return { commands, steps, ...(undone && commands.length === 0 ? { undone: true as const } : {}) };
}
