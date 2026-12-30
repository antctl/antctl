// Where a task's merge stands now (P30 point 2): its latest merge event decides. `merged` after a merge
// no later undo follows, `undone` after an undo no later merge follows, nothing before any. Read-only.
import { MERGE_EVENTS, type HistoryRow, type Ledger } from '../ledger/ledger.js';

export type MergeState = 'merged' | 'undone' | null;

/** A task's latest merge row and its latest undo row. */
async function latestOf(
  ledger: Ledger,
  task: string,
): Promise<{ merged: HistoryRow | undefined; undone: HistoryRow | undefined }> {
  const ofTask = async (type: string): Promise<HistoryRow | undefined> =>
    (await ledger.history({ type }))
      .filter((row) => (row.body as { task?: string }).task === task)
      .at(-1);
  return { merged: await ofTask(MERGE_EVENTS.merged), undone: await ofTask(MERGE_EVENTS.undone) };
}

/** `merged`, `undone` or none for `task`, from its latest merge event. */
export async function mergeStateOf(ledger: Ledger, task: string): Promise<MergeState> {
  const { merged, undone } = await latestOf(ledger, task);
  return stateFrom(merged, undone);
}

/** How a caller looks up a task's merge state. */
export type MergeLookup = (task: string) => Promise<MergeState>;

/** `mergeStateOf` for a list of tasks: the merge rows are read once, at the first task asked for. */
export function mergeLookup(ledger: Ledger): MergeLookup {
  let read: Promise<Map<string, HistoryRow>[]> | undefined;
  const latestByTask = async (type: string): Promise<Map<string, HistoryRow>> =>
    new Map(
      (await ledger.history({ type })).map((row) => [
        String((row.body as { task?: string }).task),
        row,
      ]),
    );
  return async (task) => {
    read ??= Promise.all([latestByTask(MERGE_EVENTS.merged), latestByTask(MERGE_EVENTS.undone)]);
    const [merged, undone] = await read;
    return stateFrom(merged!.get(task), undone!.get(task));
  };
}

function stateFrom(merged: HistoryRow | undefined, undone: HistoryRow | undefined): MergeState {
  if (merged && (!undone || undone.seq < merged.seq)) return 'merged';
  return undone && (!merged || merged.seq < undone.seq) ? 'undone' : null;
}

/**
 * The commit that undid `task`'s merge when that undo is its latest merge event (P30 point 2): a new
 * merge applies it again by reverting that commit, since the merged commit is still in the main
 * branch's history. Undefined when the latest event isn't an undo.
 */
export async function undoToReapply(
  ledger: Ledger,
  task: string,
): Promise<{ revertedAs: string; commit: string } | undefined> {
  const { merged, undone } = await latestOf(ledger, task);
  if (!undone || (merged && merged.seq > undone.seq)) return undefined;
  const body = undone.body as { reverted_as?: unknown; commit?: unknown };
  return typeof body.reverted_as === 'string'
    ? { revertedAs: body.reverted_as, commit: typeof body.commit === 'string' ? body.commit : '' }
    : undefined;
}

/** True when `task` is done, handed in a commit or pull request, and that isn't merged now. */
export async function hasUnmergedWork(ledger: Ledger, task: string): Promise<boolean> {
  const row = await ledger.task(task);
  if (row?.state !== 'done') return false;
  if ((await mergeStateOf(ledger, task)) === 'merged') return false;
  // Loaded only here: it pulls in the host calls, which the inbox's path otherwise never needs.
  const { handedIn } = await import('../host-api/handed-in.js');
  return (await handedIn(ledger, task)) !== undefined;
}

/** A task's latest merge event of any kind: merged, undone, handed to you or a conflict. */
export async function lastMergeEvent(
  ledger: Ledger,
  task: string,
): Promise<HistoryRow | undefined> {
  const types = [
    MERGE_EVENTS.merged,
    MERGE_EVENTS.undone,
    MERGE_EVENTS.handed,
    MERGE_EVENTS.conflict,
  ];
  const rows = await Promise.all(types.map((type) => ledger.history({ type })));
  return rows
    .flat()
    .filter((row) => (row.body as { task?: string }).task === task)
    .sort((one, two) => one.seq - two.seq)
    .at(-1);
}

/**
 * True when that event is a conflict of `commit` with the same main tip (`tip`) or folder: its
 * assigner was told already.
 */
export async function toldOfConflict(
  ledger: Ledger,
  task: string,
  commit: string,
  against: { tip: string } | { folder: string },
): Promise<boolean> {
  const last = await lastMergeEvent(ledger, task);
  if (last?.type !== MERGE_EVENTS.conflict) return false;
  const body = last.body as { commit?: unknown; tip?: unknown; folder?: unknown };
  if (body.commit !== commit) return false;
  return 'tip' in against ? body.tip === against.tip : body.folder === against.folder;
}
