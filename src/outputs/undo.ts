// How to take a task's change back, as commands that work for this task (P92 1.1).
import { shortId } from '../cli/ids.js';
import { handedIn } from '../host-api/handed-in.js';
import { MERGE_EVENTS, type HistoryRow, type Ledger, type TaskRow } from '../ledger/ledger.js';
import { mergeStandings } from '../merge/state.js';
import { COMMAND } from '../name.js';
import { heldCopies } from './change.js';

export interface TaskUndo {
  /** The commands, in the order to run them; empty when nothing of yours changed or nothing can undo it. */
  commands: string[];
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

/** How to take back a task that is merged now, by the way it was merged. */
async function mergeUndo(ledger: Ledger, task: string): Promise<TaskUndo> {
  const merged = (await ledger.history({ type: MERGE_EVENTS.merged }))
    .filter((row) => (row.body as { task?: string }).task === task)
    .at(-1);
  const route = (merged?.body as { route?: string } | undefined)?.route;
  if (route === 'folder') return { commands: [], none: 'a joined copy has no undo' };
  if (route === 'host') return { commands: [], none: 'merged on the host: undo it there' };
  return { commands: [`${COMMAND} merge ${shortId(task)} --undo`] };
}

export async function undoOf(ledger: Ledger, task: TaskRow): Promise<TaskUndo> {
  const { state, part, fixedBy } = await mergeStandings(ledger)(task.id);
  if (state === 'merged') return mergeUndo(ledger, task.id);
  // Merged with its fix: the fix's merge is the one to take back.
  if (fixedBy?.state === 'merged') return mergeUndo(ledger, fixedBy.task);
  // Only a part is merged: that part can be taken back.
  if (part) return mergeUndo(ledger, task.id);
  if (fixedBy?.part) return mergeUndo(ledger, fixedBy.task);
  if (state === 'undone') return { commands: [] };
  // Work that was handed in or sits in a copy hasn't touched your folder.
  if ((await handedIn(ledger, task.id)) || (await heldCopies(ledger, task.id)).length > 0) {
    return { commands: [] };
  }
  const commands: string[] = [];
  let undone = false;
  for (const run of [...(await ledger.runs(task.id))].reverse()) {
    const changes = await ledger.runFileChanges(run.id);
    if (changes.length === 0) continue;
    if (await takenBack(ledger, changes)) {
      undone = true;
      continue;
    }
    commands.push(`${COMMAND} history --run ${shortId(run.id)} --undo`);
  }
  return { commands, ...(undone && commands.length === 0 ? { undone: true as const } : {}) };
}
