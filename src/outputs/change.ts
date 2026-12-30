// The change one task made, in one place, so `diff`, a review and the result card never differ (P92): all the
// commits of its copy of the folder since the commit it started from, also after that copy was removed; with no
// start known, its handed-in commit alone; for work in the folder itself, the recorded file history of its runs.
// It never takes what else lies unsaved in the folder.
import { statSync } from 'node:fs';
import { AppError } from '../errors.js';
import { foldCase } from '../files/folders.js';
import { diffLines, toLines, unifiedDiff } from '../history/diff.js';
import { asText } from '../history/recorder.js';
import { parseProjectPath, readBlob } from '../history/store.js';
import { fullCommit, handedIn, type HandedIn } from '../host-api/handed-in.js';
import { projectRepo } from '../host-api/requests.js';
import { WORKTREE_EVENTS, type HistoryRow, type Ledger, type TaskRow } from '../ledger/ledger.js';
import type { Visible } from '../ledger/visible.js';
import { copyBase } from '../merge/join.js';
import { fixedJobs } from '../merge/state.js';
import { git, gitWhy, type GitEnv } from '../worktrees/git.js';
import { ownWrote, writesOfRuns } from './outputs.js';

export interface ChangeDeps {
  ledger: Ledger;
  home: string;
  git: GitEnv;
  /** What the caller may see; everything when left out. */
  visible?: Visible;
}

/** One file of a change. */
export interface ChangeFile {
  path: string;
  added: number;
  removed: number;
  change?: 'created' | 'changed' | 'deleted';
  /** The name file history has for it, when `path` is shorter. */
  recorded?: string;
}

export interface TaskChange {
  /** `git`: from commits; `files`: from file history; `none`: nothing was found. */
  kind: 'git' | 'files' | 'none';
  files: ChangeFile[];
  /** The unified diff; empty when there is none. */
  diff: string;
  /** With `git`: the full handed-in commit, and the one it counts from (none: that commit alone). */
  commit?: string;
  base?: string;
  branch?: string;
  /** With `git`, when asked for: the summary of lines changed per file. */
  stat?: string;
}

/** The change `task` made. `stat` also asks for the summary of a `git` change. */
export async function taskChange(
  deps: ChangeDeps,
  task: TaskRow,
  options: { stat?: boolean } = {},
): Promise<TaskChange> {
  const handed = await handedIn(deps.ledger, task.id);
  if (task.project && handed?.sha) {
    const committed = await committedChange(deps, task.id, task.project, handed, options);
    if (committed) return committed;
  }
  // What file history recorded for its runs, which worked in the folder itself.
  const changes: HistoryRow[] = [];
  for (const run of await deps.ledger.runs(task.id)) {
    const rows = await deps.ledger.runFileChanges(run.id);
    changes.push(...(deps.visible ? await seenChanges(deps.visible, rows) : rows));
  }
  if (changes.length === 0) return { kind: 'none', files: [], diff: '' };
  const { files, diff } = await recordedDiff(deps.ledger, deps.home, changes);
  return {
    kind: 'files',
    files: files.map((file) => {
      const named = parseProjectPath(file.path);
      return named && named.project === task.project
        ? { ...file, path: named.rel, recorded: file.path }
        : file;
    }),
    diff,
  };
}

/** Parses git's `--numstat` output into file stats. */
export function parseNumstat(stdout: string): ChangeFile[] {
  const out: ChangeFile[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!match) continue;
    out.push({
      added: match[1] === '-' ? 0 : Number(match[1]),
      removed: match[2] === '-' ? 0 : Number(match[2]),
      path: match[3]!,
    });
  }
  return out;
}

/** The change of a handed-in commit; undefined when the project has no git repository. */
async function committedChange(
  deps: ChangeDeps,
  task: string,
  project: string,
  handed: HandedIn & { sha?: string },
  options: { stat?: boolean },
): Promise<TaskChange | undefined> {
  // The project's repository has the commits also after the copy was removed.
  const repo = await projectRepo(deps, project);
  if (!repo) return undefined;
  const sha = await fullCommit(deps.git, repo.path, handed.sha!);
  if (!sha) throw new AppError(`commit ${handed.sha} isn't a single commit of ${repo.path}`);
  const { base, branch } = await startOf(deps, task, repo.path, sha, handed);
  const read = async (what: '--numstat' | '--patch' | '--stat'): Promise<string> => {
    const how = ['--no-color', '--no-ext-diff', '--no-renames', what];
    const args = [
      '-c',
      'core.quotePath=false',
      ...(base
        ? ['diff', ...how, `${base}..${sha}`]
        : ['show', '-m', '--first-parent', '--format=', ...how, sha]),
    ];
    const ran = await git(deps.git, repo.path, args);
    if (ran.code !== 0) throw new AppError(`git diff failed in ${repo.path}: ${gitWhy(ran)}`);
    return ran.stdout.trimEnd();
  };
  return {
    kind: 'git',
    files: parseNumstat(await read('--numstat')),
    diff: await read('--patch'),
    commit: sha,
    ...(base ? { base } : {}),
    ...(branch ? { branch } : {}),
    ...(options.stat ? { stat: await read('--stat') } : {}),
  };
}

/** A copy of the folder as a task held it. */
interface HeldCopy {
  base?: string;
  branch?: string;
  /** The tasks that held it before. */
  earlier: string[];
}

/** The copies `task` worked in, removed ones too, oldest first, as history recorded them. */
export async function heldCopies(ledger: Ledger, task: string): Promise<HeldCopy[]> {
  const rows = await ledger.history({
    types: [WORKTREE_EVENTS.created, WORKTREE_EVENTS.handover],
  });
  const now = new Map<string, HeldCopy & { task?: string }>();
  const out: HeldCopy[] = [];
  for (const row of rows) {
    const body = row.body as Record<string, unknown>;
    const text = (key: string): string | undefined =>
      typeof body[key] === 'string' ? body[key] : undefined;
    const path = text('path');
    if (path === undefined) continue;
    const created = row.type === WORKTREE_EVENTS.created;
    const before = created ? undefined : now.get(path);
    const holder = text(created ? 'task' : 'to');
    const earlier = [...(before?.earlier ?? [])];
    if (before?.task !== undefined && before.task !== holder) earlier.push(before.task);
    const base = text('base') ?? before?.base;
    const branch = text('branch') ?? before?.branch;
    const held = {
      ...(base === undefined ? {} : { base }),
      ...(branch === undefined ? {} : { branch }),
      earlier,
    };
    now.set(path, { ...held, ...(holder === undefined ? {} : { task: holder }) });
    if (holder === task) out.push(held);
  }
  return out;
}

/** The commit a handed-in commit counts from; none when no start is known. */
async function startOf(
  deps: ChangeDeps,
  task: string,
  repo: string,
  sha: string,
  handed: HandedIn,
): Promise<{ base?: string; branch?: string }> {
  const held = await heldCopies(deps.ledger, task);
  const named = handed.type === 'commit' ? handed.branch : undefined;
  const onBranch = held.filter((one) => one.branch === named);
  const rows = (onBranch.length > 0 ? onBranch : held).reverse();
  const branch = named ?? rows[0]?.branch;
  const ancestor = async (one: string, of: string): Promise<boolean> =>
    (await git(deps.git, repo, ['merge-base', '--is-ancestor', one, of])).code === 0;

  // A job in a copy of the folder as it was counts as its merge does.
  const copied = await copyBase(deps.ledger, task, { git: deps.git, repo, commit: sha });
  const fromCopy = copied ? await fullCommit(deps.git, repo, copied) : undefined;
  if (fromCopy && fromCopy !== sha) return { base: fromCopy, ...(branch ? { branch } : {}) };

  // A fix holds the change of the jobs it fixes, so that isn't left out.
  const fixed = new Set(await fixedJobs(deps.ledger, task));
  for (const row of rows) {
    let base = row.base ? await fullCommit(deps.git, repo, row.base) : undefined;
    if (!base || base === sha || !(await ancestor(base, sha))) continue;
    // A copy taken over: what an earlier task handed in there isn't this task's change. An earlier
    // fix may have had a copy of its own, made from the job it fixed: that one is left out too.
    const others = new Set(row.earlier);
    for (const one of row.earlier) {
      for (const before of await fixedJobs(deps.ledger, one)) others.add(before);
    }
    for (const other of others) {
      if (fixed.has(other) || other === task) continue;
      const theirs = (await handedIn(deps.ledger, other))?.sha;
      const full = theirs ? await fullCommit(deps.git, repo, theirs) : undefined;
      if (full && full !== sha && (await ancestor(base, full)) && (await ancestor(full, sha))) {
        base = full;
      }
    }
    return { base, ...(branch ? { branch } : {}) };
  }
  return branch ? { branch } : {};
}

/** The changes the caller may see: a file of a hidden project is left out. */
export async function seenChanges(visible: Visible, changes: HistoryRow[]): Promise<HistoryRow[]> {
  return visible.filter(
    changes,
    (row) => parseProjectPath((row.body as { path?: string }).path ?? '')?.project,
  );
}

/** What a recorded change's version holds: its text, null for no file, or why it can't be shown. */
async function versionText(
  ledger: Ledger,
  home: string,
  body: ChangeBody,
  side: 'before' | 'after',
): Promise<string | null | { why: string }> {
  if (body.store) {
    const hash = body.store[side];
    if (hash === null) return null;
    if (hash === false) return { why: `its ${side} version wasn't copied` };
    const bytes = await readBlob(home, hash);
    if (bytes === undefined) return { why: `its ${side} version is missing from the store` };
    return asText(bytes) ?? { why: 'not text' };
  }
  if (side === 'after' && body.change === 'deleted') return null;
  if (side === 'before' && body.change === 'created') return null;
  const hash = side === 'after' ? body.content : body.previous;
  if (hash === null) return { why: 'not text' };
  const text = await ledger.getBlob(hash);
  return typeof text === 'string' ? text : { why: `its ${side} version was scrubbed` };
}

/** A file of the recorded changes of a run, or of a task's runs, net over them. */
export interface RunDiffFile extends ChangeFile {
  change: 'created' | 'changed' | 'deleted';
}

/** The slice of a file.changed row `diff` reads. */
interface ChangeBody {
  path: string;
  change: 'created' | 'changed' | 'deleted';
  content: string | null;
  previous: string | null;
  store?: { before: string | null | false; after: string | null | false };
}

/** True when the recorded changes, oldest first, leave every file as it was before them. */
export function leftAsItWas(changes: readonly HistoryRow[]): boolean {
  const version = (body: ChangeBody, side: 'before' | 'after'): string | null | false => {
    if (body.change === (side === 'before' ? 'created' : 'deleted')) return null;
    if (body.store) return body.store[side];
    // With no hash nobody can tell whether it is the same.
    return (side === 'before' ? body.previous : body.content) ?? false;
  };
  const net = new Map<string, { was: string | null | false; now: string | null | false }>();
  for (const row of changes) {
    const body = row.body as ChangeBody;
    const seen = net.get(body.path);
    net.set(body.path, {
      was: seen ? seen.was : version(body, 'before'),
      now: version(body, 'after'),
    });
  }
  return [...net.values()].every((one) => one.was !== false && one.was === one.now);
}

/**
 * The unified diff of the file changes recorded for a run, or for a task's runs in their order, from
 * the store: each file from the version before the first change to it to the version after the last.
 */
export async function recordedDiff(
  ledger: Ledger,
  home: string,
  changes: readonly HistoryRow[],
): Promise<{ files: RunDiffFile[]; diff: string }> {
  const bodies = new Map<string, ChangeBody[]>();
  for (const row of changes) {
    const body = row.body as ChangeBody;
    bodies.set(body.path, [...(bodies.get(body.path) ?? []), body]);
  }
  const projects = new Set([...bodies.keys()].map((file) => parseProjectPath(file)?.project));
  const files: RunDiffFile[] = [];
  const parts: string[] = [];
  for (const file of [...bodies.keys()].sort()) {
    const list = bodies.get(file)!;
    const was = await versionText(ledger, home, list[0]!, 'before');
    const now = await versionText(ledger, home, list.at(-1)!, 'after');
    const shown = projects.size > 1 ? file : (parseProjectPath(file)?.rel ?? file);
    if (typeof was === 'object' && was !== null) {
      files.push({ path: file, change: list.at(-1)!.change, added: 0, removed: 0 });
      parts.push(`${shown}: ${was.why}, so no diff`);
      continue;
    }
    if (typeof now === 'object' && now !== null) {
      files.push({ path: file, change: list.at(-1)!.change, added: 0, removed: 0 });
      parts.push(`${shown}: ${now.why}, so no diff`);
      continue;
    }
    if (was === now) continue;
    const hunks = unifiedDiff(was ?? '', now ?? '');
    let added = 0;
    let removed = 0;
    for (const line of diffLines(toLines(was ?? ''), toLines(now ?? ''))) {
      if (line.op === '+') added++;
      else if (line.op === '-') removed++;
    }
    files.push({
      path: file,
      change: was === null ? 'created' : now === null ? 'deleted' : 'changed',
      added,
      removed,
    });
    parts.push(
      [
        `--- ${was === null ? '/dev/null' : `a/${shown}`}`,
        `+++ ${now === null ? '/dev/null' : `b/${shown}`}`,
        ...hunks,
      ].join('\n'),
    );
  }
  return { files, diff: parts.join('\n') };
}

/** A file on the result card: `maybe` when nothing shows that this task wrote it. */
export interface CardFile {
  path: string;
  maybe?: true;
}

export interface CardFiles {
  /** The files the task changed in its project, relative to it, once each. */
  changed: CardFile[];
  /** The files its recorded actions wrote outside the project, as full paths. */
  outside: string[];
}

/** The files of the result card (P92 1.1). */
export async function cardFiles(deps: ChangeDeps, task: TaskRow): Promise<CardFiles> {
  if (deps.visible && (await deps.visible.hides(task.project))) {
    return { changed: [], outside: [] };
  }
  const runs = await deps.ledger.runs(task.id);
  const written = await writesOfRuns(deps.ledger, runs);
  const outside = new Map<string, string>();
  for (const file of written.outside) {
    if (!gone(file) && !outside.has(foldCase(file))) outside.set(foldCase(file), file);
  }
  return { changed: await changedFiles(deps, task, runs, written), outside: [...outside.values()] };
}

/** True only when there is surely no file there: it is gone, or is a folder. */
function gone(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

const FULL_SHA = /^[0-9a-f]{40,64}$/;

/**
 * The files of the plain case, a commit on a copy only this task held, in one round of git calls;
 * undefined for any other, which `committedChange` works out.
 */
async function plainFiles(
  deps: ChangeDeps,
  task: string,
  project: string,
  sha: string,
): Promise<string[] | undefined> {
  const [held, ...more] = await heldCopies(deps.ledger, task);
  const folder = (await deps.ledger.project(project))?.path;
  const base = held?.base;
  if (!held || more.length > 0 || held.earlier.length > 0 || !folder || base === sha) return;
  if (!base || !FULL_SHA.test(base) || !FULL_SHA.test(sha)) return;
  const how = ['--no-ext-diff', '--no-renames', '--name-only', '-z', `${base}..${sha}`];
  try {
    const [grew, names] = await Promise.all([
      git(deps.git, folder, ['merge-base', '--is-ancestor', base, sha]),
      git(deps.git, folder, ['diff', ...how]),
    ]);
    if (grew.code !== 0 || names.code !== 0) return;
    return names.stdout.split('\0').filter((one) => one !== '');
  } catch {
    return undefined;
  }
}

async function changedFiles(
  deps: ChangeDeps,
  task: TaskRow,
  runs: readonly { id: string }[],
  written: Awaited<ReturnType<typeof writesOfRuns>>,
): Promise<CardFile[]> {
  const handed = await handedIn(deps.ledger, task.id);
  if (task.project && handed?.sha) {
    try {
      const plain = await plainFiles(deps, task.id, task.project, handed.sha);
      if (plain) return plain.map((path) => ({ path }));
      const committed = await committedChange(deps, task.id, task.project, handed, {});
      if (committed) return committed.files.map((file) => ({ path: file.path }));
    } catch (error) {
      // A commit the repository hasn't: what the runs recorded is still known.
      if (!(error instanceof AppError)) throw error;
    }
  }
  const copy = (await heldCopies(deps.ledger, task.id)).length > 0;
  if (copy && !handed?.sha) return [];
  const net = new Map<string, { first: string; last: string }>();
  for (const run of runs) {
    for (const file of (await deps.ledger.runFiles(run.id)) ?? []) {
      const seen = net.get(file.path);
      if (seen) seen.last = file.change;
      else net.set(file.path, { first: file.change, last: file.change });
    }
  }
  return [...net]
    .filter(([, one]) => one.first !== 'created' || one.last !== 'deleted')
    .map(([path]) => (copy || ownWrote(written, path) ? { path } : { path, maybe: true as const }));
}
