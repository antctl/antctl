// What a whole flow run changed, for `diff` (P92). In a git folder it is the folder now against the commit at the
// run's start, read as `changes` reads it for the run's agents; a file changed before the start shows the part
// file history recorded for the run's jobs. Without git, or with no record of the start, it is that history
// alone. Work left in a copy of the folder is never joined in: its job is named instead.
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors.js';
import { foldCase } from '../files/folders.js';
import { EMPTY_TREE, MAX_FILES, readChanges, type ChangesBase } from '../flows/changes.js';
import { INLINE_MAX_BYTES } from '../flows/schema.js';
import { parseProjectPath } from '../history/store.js';
import { handedIn } from '../host-api/handed-in.js';
import {
  MERGE_EVENTS,
  WORKTREE_EVENTS,
  type FlowRunRow,
  type HistoryRow,
  type TaskRow,
} from '../ledger/ledger.js';
import { sameCommit } from '../merge/state.js';
import { mustSee, type Visible } from '../ledger/visible.js';
import { redactText } from '../redact/redact.js';
import { git } from '../worktrees/git.js';
import {
  heldCopies,
  recordedDiff,
  seenChanges,
  taskChange,
  type ChangeDeps,
  type ChangeFile,
} from './change.js';

export interface RunChange {
  project: string | null;
  /** `git`: the folder against the start; `files`: the file history of the run's jobs alone. */
  from: 'git' | 'files';
  files: ChangeFile[];
  diff: string;
  notShown: { path: string; why: string }[];
  /**
   * Files changed before the start that the run isn't on record as touching, named only when a
   * command of it left no record and so may have changed them.
   */
  before: string[];
  /** The jobs whose work is in a copy and not in the folder. */
  notJoined: { step: string; task: string }[];
  ended: boolean;
  /** A command of the run has no file change on record. */
  unrecorded: boolean;
}

type Deps = ChangeDeps & { visible: Visible };

/** A job of the run, with the step it works for. */
interface Job {
  task: TaskRow;
  step: string;
}

const WHY = {
  binary: 'binary',
  size: `over ${INLINE_MAX_BYTES / 1024} KB`,
  limit: `past the first ${MAX_FILES} files`,
  unreadable: "couldn't be read",
  before: 'changed already before the flow started',
  part: 'changed already before the flow started: only what is on record for its agents is shown',
} as const;

/** The jobs of `run` and of the flows that are parts of it, in the projects the caller may see. */
async function jobsOf(deps: Deps, run: FlowRunRow): Promise<Job[]> {
  const { ledger, visible } = deps;
  const all = await ledger.flowRuns();
  const tree = [run];
  const steps = new Map<string, string>();
  for (let at = 0; at < tree.length; at++) {
    const entries = await ledger.flowEntries(tree[at]!.id);
    for (const entry of entries) steps.set(entry.task, entry.step);
    const ids = new Set(entries.map((entry) => entry.id));
    tree.push(...all.filter((one) => one.parentEntry !== null && ids.has(one.parentEntry)));
  }
  // Each run has a goal of its own, which also holds the tasks its agents gave out.
  const tasks = new Map<string, TaskRow>();
  for (const one of tree) {
    for (const task of await ledger.tasks({ goal: one.goal })) tasks.set(task.id, task);
  }
  const stepOf = (task: TaskRow): string => {
    let at: TaskRow | undefined = task;
    while (at && !steps.has(at.id)) at = at.parent === null ? undefined : tasks.get(at.parent);
    return steps.get(at?.id ?? '') ?? run.flow;
  };
  const seen = await visible.filter([...tasks.values()], (task) => task.project);
  return seen
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((task) => ({ task, step: stepOf(task) }));
}

/** The file changes recorded for the runs of `jobs`, oldest first, and whether a command left none. */
async function rowsOf(
  deps: Deps,
  jobs: readonly Job[],
): Promise<{ rows: HistoryRow[]; unrecorded: boolean }> {
  const rows = new Map<string, HistoryRow>();
  let unrecorded = false;
  for (const { task } of jobs) {
    for (const run of await deps.ledger.runs(task.id)) {
      const made = await deps.ledger.runFileChanges(run.id);
      if (run.kind === 'command' && made.length === 0) unrecorded = true;
      for (const row of made) rows.set(row.id, row);
    }
  }
  const sorted = [...rows.values()].sort(
    (a, b) => a.at.localeCompare(b.at) || a.machine.localeCompare(b.machine) || a.seq - b.seq,
  );
  return { rows: await seenChanges(deps.visible, sorted), unrecorded };
}

const pathOf = (row: HistoryRow): string => (row.body as { path: string }).path;

/**
 * One file's recorded change, under the name `shown` in its diff; `why` when its text can't be
 * shown; undefined when it ended as it began.
 */
async function recordedFile(
  deps: Deps,
  rows: readonly HistoryRow[],
  shown: string,
): Promise<{ file: ChangeFile; diff: string } | { why: string } | undefined> {
  const { files, diff } = await recordedDiff(deps.ledger, deps.home, rows);
  const file = files[0];
  if (!file) return undefined;
  if (!diff.startsWith('--- ')) {
    return { why: diff.replace(/^.*?: /, '').replace(/, so no diff$/, '') };
  }
  // The two header lines carry the name; the rest is the file's own text.
  const [from, to, ...hunks] = diff.split('\n');
  const named = (line: string): string =>
    line.endsWith('/dev/null') ? line : `${line.slice(0, 6)}${shown}`;
  return { file, diff: [named(from!), named(to!), ...hunks].join('\n') };
}

/** The change as file history alone has it. */
async function fromHistory(
  deps: Deps,
  rows: readonly HistoryRow[],
): Promise<Pick<RunChange, 'files' | 'diff' | 'notShown' | 'before'>> {
  const byPath = Map.groupBy(rows, pathOf);
  const projects = new Set([...byPath.keys()].map((file) => parseProjectPath(file)?.project));
  const out = { files: [] as ChangeFile[], notShown: [] as RunChange['notShown'] };
  const parts: string[] = [];
  for (const name of [...byPath.keys()].sort()) {
    const shown = projects.size > 1 ? name : (parseProjectPath(name)?.rel ?? name);
    const one = await recordedFile(deps, byPath.get(name)!, shown);
    if (!one) continue;
    if ('why' in one) out.notShown.push({ path: shown, why: one.why });
    else {
      out.files.push(one.file);
      parts.push(one.diff);
    }
  }
  return { ...out, diff: parts.join('\n'), before: [] };
}

/** A path as one string to compare by, its links followed where it exists. */
function plain(file: string): string {
  let real = path.resolve(file);
  try {
    real = realpathSync.native(real);
  } catch {
    // Gone by now: its name is all there is.
  }
  return foldCase(real);
}

/** The recorded changes by the file's path from the repository's root. */
async function rowsByFile(
  deps: Deps,
  root: string,
  rows: readonly HistoryRow[],
): Promise<Map<string, HistoryRow[]>> {
  const folders = new Map<string, string | undefined>();
  const out = new Map<string, HistoryRow[]>();
  const top = plain(root);
  for (const row of rows) {
    const named = parseProjectPath(pathOf(row));
    if (!named) continue;
    if (!folders.has(named.project)) {
      const folder = (await deps.ledger.project(named.project))?.path;
      folders.set(named.project, folder ? plain(folder) : undefined);
    }
    const folder = folders.get(named.project);
    if (folder === undefined) continue;
    const key = foldCase(path.relative(top, path.join(folder, named.rel)).replaceAll('\\', '/'));
    out.set(key, [...(out.get(key) ?? []), row]);
  }
  return out;
}

/** The change as git has it; undefined when git can't compare the folder with the start. */
async function fromGit(
  deps: Deps,
  folder: string,
  base: ChangesBase,
  rows: readonly HistoryRow[],
): Promise<Pick<RunChange, 'files' | 'diff' | 'notShown' | 'before'> | undefined> {
  // A start that was rewritten away would read as a folder with nothing changed.
  if (base.commit !== EMPTY_TREE) {
    const there = await git(deps.git, folder, ['cat-file', '-e', `${base.commit}^{commit}`]);
    if (there.code !== 0) return undefined;
  }
  const read = await readChanges(deps.git, folder, base);
  if (!read) return undefined;
  const status = await git(deps.git, read.root, [
    'diff',
    '--name-status',
    '--no-renames',
    '-z',
    base.commit,
  ]);
  const fields = status.stdout.split('\0');
  const kinds = new Map<string, string>();
  for (let at = 0; at + 1 < fields.length; at += 2) kinds.set(fields[at + 1]!, fields[at]!);

  const files: ChangeFile[] = read.files.map((file) => {
    const kind = kinds.get(file.path);
    return {
      ...file,
      change: kind === 'D' ? 'deleted' : kind === 'M' || kind === 'T' ? 'changed' : 'created',
    };
  });
  const notShown: RunChange['notShown'] = read.left.map((one) => ({
    path: one.file,
    why: WHY[one.why],
  }));
  const parts = [read.tracked.replace(/\n+$/, ''), ...read.added].filter((one) => one !== '');

  const recorded = await rowsByFile(deps, read.root, rows);
  const before: string[] = [];
  for (const file of base.files) {
    const own = recorded.get(foldCase(file));
    if (!own) {
      before.push(file);
      continue;
    }
    const one = await recordedFile(deps, own, file);
    if (!one) notShown.push({ path: file, why: WHY.before });
    else if ('why' in one) notShown.push({ path: file, why: one.why });
    else {
      files.push({ ...one.file, path: file });
      parts.push(one.diff);
      // Commands leave no record, so more of it may have changed than the part that is shown.
      notShown.push({ path: file, why: WHY.part });
    }
  }
  return { files, diff: parts.join('\n'), notShown, before };
}

/** True when `commit` is part of what `folder` has checked out. */
async function inFolder(deps: Deps, folder: string, commit: string): Promise<boolean> {
  return (await git(deps.git, folder, ['merge-base', '--is-ancestor', commit, 'HEAD'])).code === 0;
}

/** The jobs that worked in a copy of the folder and whose work isn't in the folder. */
async function notJoinedOf(deps: Deps, jobs: readonly Job[]): Promise<RunChange['notJoined']> {
  const { ledger } = deps;
  const held = await ledger.history({
    types: [WORKTREE_EVENTS.created, WORKTREE_EVENTS.handover],
  });
  const merges = await ledger.history({ types: [MERGE_EVENTS.merged, MERGE_EVENTS.undone] });
  const bodyOf = (row: HistoryRow) =>
    row.body as {
      path?: string;
      task?: string | null;
      to?: string | null;
      route?: string;
      commit?: string;
      merged_as?: string;
    };
  /** The task's latest merge that still holds. */
  const merged = (task: string): HistoryRow | undefined => {
    const last = merges.filter((row) => bodyOf(row).task === task).at(-1);
    return last?.type === MERGE_EVENTS.merged ? last : undefined;
  };
  const out: RunChange['notJoined'] = [];
  for (const { task, step } of jobs) {
    if ((await heldCopies(ledger, task.id)).length === 0) continue;
    const folder = task.project ? (await ledger.project(task.project))?.path : undefined;
    // A copy handed on is joined with whoever held it last, so their merge counts for this job too.
    const mine = held.filter((row) => (bodyOf(row).task ?? bodyOf(row).to) === task.id);
    const paths = new Set(mine.map((row) => bodyOf(row).path));
    const since = mine[0]?.seq ?? 0;
    const holders = new Set(
      held
        .filter((row) => paths.has(bodyOf(row).path) && row.seq >= since)
        .flatMap((row) => bodyOf(row).to ?? bodyOf(row).task ?? []),
    );
    let joined = false;
    for (const holder of holders) {
      const row = merged(holder);
      if (!row || row.seq < since) continue;
      const { route, commit, merged_as: made } = bodyOf(row);
      const sha = made ?? commit;
      // What it handed in after that merge isn't in the folder by it.
      const newest = (await handedIn(ledger, holder))?.sha;
      if (commit && newest && !sameCommit(commit, newest)) continue;
      // A join into the folder leaves no commit there; any other merge has to have reached it.
      if (route === 'folder' || (folder && sha && (await inFolder(deps, folder, sha)))) {
        joined = true;
        break;
      }
    }
    if (joined) continue;
    const handed = await handedIn(ledger, task.id);
    if (handed?.sha) {
      if (folder && (await inFolder(deps, folder, handed.sha))) continue;
      // One that only looked has nothing to show.
      const change = await taskChange(deps, task).catch((error: unknown) => {
        if (error instanceof AppError) return undefined;
        throw error;
      });
      if (change?.kind === 'git' && change.files.length === 0) continue;
    }
    out.push({ step, task: task.id });
  }
  return out;
}

/** What the flow run `run` changed. */
export async function runChange(deps: Deps, run: FlowRunRow): Promise<RunChange> {
  await mustSee(deps.visible, run.project);
  const jobs = await jobsOf(deps, run);
  const { rows, unrecorded } = await rowsOf(deps, jobs);
  const base = await deps.ledger.flowChangesBase(run.id);
  const folder = run.project ? (await deps.ledger.project(run.project))?.path : undefined;
  const read =
    base && folder && existsSync(folder) ? await fromGit(deps, folder, base, rows) : undefined;
  const change = read ?? (await fromHistory(deps, rows));
  return {
    project: run.project,
    from: read ? 'git' : 'files',
    ...change,
    before: unrecorded ? change.before : [],
    diff: change.diff === '' ? '' : redactText(change.diff).value,
    notJoined: await notJoinedOf(deps, jobs),
    ended: run.state === 'ended',
    unrecorded,
  };
}
