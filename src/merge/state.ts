// Where a task's merge stands now (P30 point 2): its latest merge event decides. `merged` after a merge
// no later undo follows, while the commit merged is still the one handed in; `undone` after an undo no
// later merge follows; nothing before any. Read-only.
import { MERGE_EVENTS, type BlockedOn, type HistoryRow, type Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import type { TaskState } from '../ledger/states.js';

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

/** A task's merge state; `part` when a merge stands but the task handed in another commit since. */
interface Own {
  state: MergeState;
  part?: true;
}

async function ownFrom(
  ledger: Ledger,
  task: string,
  merged: HistoryRow | undefined,
  undone: HistoryRow | undefined,
): Promise<Own> {
  const state = stateFrom(merged, undone);
  if (state !== 'merged') return { state };
  const commit = (merged!.body as { commit?: unknown }).commit;
  if (typeof commit !== 'string') return { state };
  // Loaded only here: it pulls in the host calls, which the inbox's path otherwise never needs.
  const { handedIn } = await import('../host-api/handed-in.js');
  const handed = (await handedIn(ledger, task))?.sha;
  return handed === undefined || sameCommit(commit, handed)
    ? { state }
    : { state: null, part: true };
}

/** Whether two commit ids name one commit: a short one matches the start of a full one. */
export function sameCommit(one: string, other: string): boolean {
  const [a, b] = [one.toLowerCase(), other.toLowerCase()];
  return a.startsWith(b) || b.startsWith(a);
}

/** `merged`, `undone` or none for `task`, from its latest merge event and what it hands in now. */
export async function mergeStateOf(ledger: Ledger, task: string): Promise<MergeState> {
  const { merged, undone } = await latestOf(ledger, task);
  return (await ownFrom(ledger, task, merged, undone)).state;
}

/**
 * Whether a merge of `task` was made and not taken back, also when it handed in more since: what was
 * merged then is still in the main branch or the folder.
 */
export async function mergeStandsOf(ledger: Ledger, task: string): Promise<boolean> {
  const { merged, undone } = await latestOf(ledger, task);
  return stateFrom(merged, undone) === 'merged';
}

/** How a caller looks up a task's merge state. */
export type MergeLookup = (task: string) => Promise<MergeState>;

/** `mergeStateOf` for a list of tasks: the merge rows are read once, at the first task asked for. */
export function mergeLookup(ledger: Ledger): MergeLookup {
  const own = ownLookup(ledger);
  return async (task) => (await own(task)).state;
}

/** `mergeLookup` that also tells of a part; each task is worked out once. */
function ownLookup(ledger: Ledger): (task: string) => Promise<Own & { clash?: Clash }> {
  const known = new Map<string, Promise<Own & { clash?: Clash }>>();
  let read: Promise<Map<string, HistoryRow>[]> | undefined;
  const latestByTask = async (type: string): Promise<Map<string, HistoryRow>> =>
    new Map(
      (await ledger.history({ type })).map((row) => [
        String((row.body as { task?: string }).task),
        row,
      ]),
    );
  const look = async (task: string): Promise<Own & { clash?: Clash }> => {
    read ??= Promise.all(
      [MERGE_EVENTS.merged, MERGE_EVENTS.undone, MERGE_EVENTS.conflict].map(latestByTask),
    );
    const [merged, undone, conflicts] = (await read).map((rows) => rows.get(task));
    const own = await ownFrom(ledger, task, merged, undone);
    const clash = await clashFrom(ledger, task, conflicts, [merged, undone]);
    return clash === undefined ? own : { ...own, clash };
  };
  return (task) => {
    let one = known.get(task);
    if (!one) known.set(task, (one = look(task)));
    return one;
  };
}

/** The job that fixes another one, as it counts for it now (P92 phase 3). */
export interface FixedBy {
  task: string;
  /** It ended done; false while it is still open. */
  done: boolean;
  state: MergeState;
  /** An earlier commit of it is merged, and it handed in another since. */
  part?: true;
  /** It goes no further by itself: it stopped and waits for a decision, or it asks something. */
  needs?: 'decision' | 'answer';
  /** With `needs: 'decision'`: where it is, it takes no `drop`. */
  noDrop?: true;
}

/** The commands for a fix that goes no further by itself: `drop` only where it works. */
export function fixCommands(fix: Pick<FixedBy, 'task' | 'needs' | 'noDrop'>): {
  go: string;
  drop?: string;
} {
  const task = `${COMMAND} task ${fix.task.slice(-8)}`;
  if (fix.needs === 'answer') return { go: task };
  return { go: `${task} retry`, ...(fix.noDrop ? {} : { drop: `${task} drop` }) };
}

function needsOf(state: TaskState, blockedOn: BlockedOn | null): Pick<FixedBy, 'needs' | 'noDrop'> {
  if (state === 'awaiting-assigner') return { needs: 'decision' };
  if (state === 'in-review') return { needs: 'decision', noDrop: true };
  if (state === 'waiting-decision') return { needs: 'answer' };
  if (state !== 'blocked') return {};
  if (blockedOn === null) return { needs: 'decision' };
  return blockedOn.kind === 'request' ? { needs: 'answer' } : {};
}

/** A merge of what a task hands in now that stopped on a conflict: with what, and in which files. */
export interface Clash {
  main: string;
  files: string[];
}

/** `conflicted with main in price.js`; the files left out where the record has none. */
export function clashWords(clash: Clash): string {
  const [first, ...rest] = clash.files;
  const more = rest.length > 0 ? ` and ${rest.length} more` : '';
  return `conflicted with ${clash.main}${first === undefined ? '' : ` in ${first}${more}`}`;
}

export interface Standing {
  /** The task's own merge state. */
  state: MergeState;
  /** Its last try to merge what it hands in now stopped on a conflict, and nothing was merged since. */
  clash?: Clash;
  /** An earlier commit of it is merged, and it handed in another since; `state` is null then. */
  part?: true;
  /**
   * The newest job that fixes it, through all rounds; one that failed, was dropped or ended done
   * with nothing changed doesn't count.
   * A round is followed no further than a fix that was merged: what fixes that one starts from the
   * main branch, so it doesn't hold this task's change. None when this task's own merge was taken
   * back: then no fix brings it in, only merging it again.
   */
  fixedBy?: FixedBy;
  /** The newest fix of this task itself, when it ended done and changed nothing. */
  noChange?: string;
}

/** True when `task` handed in no commit or pull request and left every file as it was. */
async function changedNothing(ledger: Ledger, task: string): Promise<boolean> {
  // Loaded only here: they pull in the host calls, which the inbox's path otherwise never needs.
  const { handedIn } = await import('../host-api/handed-in.js');
  if (await handedIn(ledger, task)) return false;
  const { notSavedOf } = await import('../reports/saved.js');
  if (await notSavedOf(ledger, task)) return false;
  const { leftAsItWas } = await import('../outputs/change.js');
  const changes: HistoryRow[] = [];
  for (const run of await ledger.runs(task)) changes.push(...(await ledger.runFileChanges(run.id)));
  return leftAsItWas(changes);
}

/** How the last merge of what `task` hands in now ended, when that was in a conflict. */
async function clashFrom(
  ledger: Ledger,
  task: string,
  conflict: HistoryRow | undefined,
  later: readonly (HistoryRow | undefined)[],
): Promise<Clash | undefined> {
  if (!conflict || later.some((row) => row !== undefined && row.seq > conflict.seq)) return;
  const body = conflict.body as { commit?: unknown; main?: unknown; files?: unknown };
  // Loaded only here: it pulls in the host calls, which the inbox's path otherwise never needs.
  const { handedIn } = await import('../host-api/handed-in.js');
  const handed = (await handedIn(ledger, task))?.sha;
  if (handed === undefined || !sameCommit(String(body.commit), handed)) return;
  return {
    main: typeof body.main === 'string' ? body.main : 'main',
    files: Array.isArray(body.files) ? body.files.map(String) : [],
  };
}

export type StandingLookup = (task: string) => Promise<Standing>;

/** Where each task's change stands, its fixes too, for one task or a list: the rows are read once. */
export function mergeStandings(ledger: Ledger): StandingLookup {
  const ownOf = ownLookup(ledger);
  type Fix = Omit<FixedBy, 'state' | 'part'>;
  let read: Promise<Map<string, Fix[]>> | undefined;
  const fixes = async (): Promise<Map<string, Fix[]>> => {
    const of = new Map<string, Fix[]>();
    for (const one of await ledger.taskFixes()) {
      if (one.state === 'failed' || one.state === 'dropped') continue;
      const fix = {
        task: one.task,
        done: one.state === 'done',
        ...needsOf(one.state, one.blockedOn),
      };
      of.set(one.fixes, [fix, ...(of.get(one.fixes) ?? [])]);
    }
    return of;
  };
  const idle = new Map<string, Promise<boolean>>();
  const isIdle = (fix: Fix): Promise<boolean> => {
    let known = idle.get(fix.task);
    if (!known) {
      known = fix.done ? changedNothing(ledger, fix.task) : Promise.resolve(false);
      idle.set(fix.task, known);
    }
    return known;
  };
  /** The newest fix of `task` itself that counts. */
  const fixOf = async (task: string): Promise<Fix | undefined> => {
    for (const fix of (await (read ??= fixes())).get(task) ?? []) {
      if (!(await isIdle(fix))) return fix;
    }
    return undefined;
  };
  return async (task) => {
    const own = await ownOf(task);
    if (own.state === 'undone') return own;
    let fixedBy: FixedBy | undefined;
    const seen = new Set([task]);
    for (
      let next = await fixOf(task);
      next && !seen.has(next.task);
      next = await fixOf(next.task)
    ) {
      seen.add(next.task);
      const { state, part } = await ownOf(next.task);
      fixedBy = { ...next, state, ...(part ? { part } : {}) };
      if (fixedBy.state !== null) break;
    }
    if (fixedBy) return { ...own, fixedBy };
    // None counts, so the newest there is, if any, changed nothing.
    const noChange = (await (read ??= fixes())).get(task)?.[0]?.task;
    return { ...own, ...(noChange === undefined ? {} : { noChange }) };
  };
}

/** The jobs `task` fixes, through all rounds: the one it fixes first, then the one that fixed. */
export async function fixedJobs(ledger: Ledger, task: string): Promise<string[]> {
  const of = new Map((await ledger.taskFixes()).map((one) => [one.task, one.fixes]));
  const out: string[] = [];
  for (let at = of.get(task); at !== undefined && !out.includes(at); at = of.get(at)) out.push(at);
  return out;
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
