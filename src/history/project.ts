// A run in a project's own folder (DESIGN A3 "A folder without version control", A6; P16 phase 2, P36).
// A task's run without a worktree works in its project's folder itself; other tasks and sessions may
// change it at the same time, so there's no lease and no waiting. When the folder has no version
// control, every file the run changes goes into file history with its earlier content: at the
// run's start the folder's files are copied into the colony's store (`history/blobs/`, each content
// once), leaving out dependency and build output folders (the project's setup recipe's, else
// `[history] skip_folders` by name) and files over `[history] max_file_mb`, which are listed but not
// copied; at its end the files changed, added and removed are recorded as the run's, and listed on
// its end for its report. In a version-controlled folder the run's changes are recorded by looks
// (`desk/history.ts`), as a main session's are. A folder whose copy would go over the disk budget is
// recorded without the copy (a notice says so): listed, not undoable.
import { readFile, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { outsideCaller } from '../cli/caller.js';
import type { FileChange, Ledger, RunFile, RunRow } from '../ledger/ledger.js';
import type { Settings } from '../settings/settings.js';
import { readRecipe } from '../worktrees/recipe.js';
import { redactText } from '../redact/redact.js';
import { asText } from './recorder.js';
import { repoRoot } from '../runs/guard.js';
import {
  hasBlob,
  hashFile,
  keepSeen,
  parseProjectPath,
  projectFilePath,
  putBlob,
  readSeen,
  sha256,
  storeBytes,
  type SeenFile,
  wantBlob,
} from './store.js';
import { foldCase, folderKey } from '../files/folders.js';
import { sizeText } from '../units.js';
import { whoseChange, writesOfRuns } from '../outputs/outputs.js';

/** Records at most this many changes per transaction (may change). */
export const BATCH = 200;

/** The lease name a run once held on a project's folder; runs share the folder now, so none is taken. */
export function folderLease(project: string): string {
  return `folder:${project}`;
}

/**
 * The folder a task's run works in when it has no worktree: its project's own folder, when the
 * project has one that's there; undefined otherwise (the run works in its task's folder).
 */
export async function projectFolder(
  ledger: Ledger,
  project: string | null,
): Promise<string | undefined> {
  if (project === null) return undefined;
  const row = await ledger.project(project);
  if (!row?.path) return undefined;
  try {
    return (await lstat(row.path)).isDirectory() ? row.path : undefined;
  } catch {
    return undefined;
  }
}

/** True when `folder` is in a git repository (version control as antctl knows it). */
export function hasVersionControl(folder: string): boolean {
  return repoRoot(folder) !== undefined;
}

/**
 * The live run holding `project`'s folder, if any: the lease's holder, alive, and the running run
 * of a task of the project without a worktree, when one is found.
 */
export async function folderHolder(
  ledger: Ledger,
  project: string,
): Promise<{ run: string; task: string | null } | undefined> {
  const lease = await ledger.lease(folderLease(project));
  if (!lease || !(await ledger.holderAlive(lease.holder))) return undefined;
  const running: RunRow[] = await ledger.runningRuns();
  for (const run of running) {
    if (run.task === null || run.launcher === null) continue;
    if (run.launcher.pid !== lease.holder.pid) continue;
    return { run: run.id, task: run.task };
  }
  return { run: '', task: null };
}

/** What file history leaves out of a project's folder. */
export interface LeftOut {
  /** Folder names, at any depth. */
  names: readonly string[];
  /** Folders by their path in the project's folder (forward slashes). */
  paths: readonly string[];
}

/** The setup recipe's dependency and build output folders, else the settings' names. */
export async function projectLeftOut(
  home: string,
  project: string,
  settings: Pick<Settings, 'history'>,
): Promise<LeftOut> {
  const recipe = await readRecipe(home, project);
  if (recipe && 'recipe' in recipe) {
    const named = [
      ...(recipe.recipe.deps ?? []).flatMap((dep) => (dep.folder ? [dep.folder] : [])),
      ...(recipe.recipe.build_output ?? []),
    ].map((one) =>
      one
        .replace(/\\/g, '/')
        .replace(/^(\.\/)+/, '')
        .replace(/\/+$/, ''),
    );
    if (named.length > 0) return { names: [], paths: named };
  }
  return { names: settings.history.skipFolders, paths: [] };
}

export interface Found {
  abs: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

/** True for a file the last start found as it is now, its content still in the store. */
export function isAsSeen(home: string, was: SeenFile | undefined, now: Found): was is SeenFile {
  return (
    was !== undefined &&
    was.size === now.size &&
    was.mtimeMs === now.mtimeMs &&
    was.ctimeMs === now.ctimeMs &&
    hasBlob(home, was.hash)
  );
}

/** Git's own folder (a file in a worktree): a repository inside the folder keeps its own history. */
const GIT_OWN = '.git';

/** True for a path in a folder that is git's own. */
export function isGitOwn(rel: string): boolean {
  return rel.split('/').some((part) => foldCase(part) === GIT_OWN);
}

/**
 * Every regular file of `folder` outside the left-out folders, `skip` and git's own files; links
 * aren't followed.
 */
export async function walkFolder(
  folder: string,
  leftOut: LeftOut,
  skip: readonly string[],
): Promise<Map<string, Found>> {
  const names = new Set(leftOut.names.map(foldCase));
  const paths = new Set(leftOut.paths.map(foldCase));
  const skipped = new Set(skip.map((one) => folderKey(one)));
  const found = new Map<string, Found>();
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink() || foldCase(entry.name) === GIT_OWN) continue;
      if (entry.isDirectory()) {
        if (names.has(foldCase(entry.name)) || paths.has(foldCase(rel))) continue;
        if (skipped.has(folderKey(abs))) continue;
        await walk(abs, rel);
      } else if (entry.isFile()) {
        const stat = await lstat(abs).catch(() => undefined);
        if (stat?.isFile()) {
          const { size, mtimeMs, ctimeMs } = stat;
          found.set(rel, { abs, size, mtimeMs, ctimeMs });
        }
      }
    }
  };
  await walk(folder, '');
  return found;
}

/** A file as the run's start found it: its hash when it was read (not over the cap). */
interface Seen {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  hash?: string;
}

/** The folder as a run's start found it, to compare with at its end. */
export interface FolderStart {
  project: string;
  folder: string;
  leftOut: LeftOut;
  /** Folders never looked into: your colony, when it's inside the project's folder. */
  skip: string[];
  capBytes: number;
  files: Map<string, Seen>;
  /** False when the copy would have gone over the disk budget: changes are listed, not undoable. */
  copied: boolean;
}

export interface StartInput {
  project: string;
  folder: string;
  leftOut: LeftOut;
  capBytes: number;
  /** The total disk budget (`[disk] disk_budget_gb`), if one is set. */
  budgetBytes: number | null;
  /** The disk the budget counts now (worktrees, stores, browser copies). */
  used: () => Promise<number>;
}

/**
 * Looks at the folder as a run starts and copies its files into the store (P16 phase 2), unless a
 * set disk budget would go over: then nothing new is copied and a notice says so. Reads only the
 * files that changed since the last start.
 */
export async function startFolder(
  home: string,
  input: StartInput,
): Promise<{ start: FolderStart; notice?: string }> {
  const skip = [home];
  const since = Date.now();
  const known = await readSeen(home, input.folder);
  const found = await walkFolder(input.folder, input.leftOut, skip);
  const files = new Map<string, Seen>();
  const budgeted = input.budgetBytes !== null;
  const pending: { rel: string; abs: string; hash: string; size: number }[] = [];
  for (const rel of [...found.keys()].sort()) {
    const file = found.get(rel)!;
    if (file.size > input.capBytes) {
      files.set(rel, { size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs });
      continue;
    }
    const was = known.get(rel);
    if (isAsSeen(home, was, file)) {
      files.set(rel, was);
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(file.abs);
    } catch {
      continue; // gone, or locked: left out, as if it weren't there
    }
    const hash = sha256(bytes);
    files.set(rel, { size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, hash });
    if (hasBlob(home, hash)) {
      await wantBlob(home, hash);
      continue;
    }
    if (hasSecret(bytes)) continue;
    if (budgeted) pending.push({ rel, abs: file.abs, hash, size: bytes.length });
    else await putBlob(home, bytes);
  }
  let copied = true;
  let notice: string | undefined;
  if (budgeted && pending.length > 0) {
    const adding = [...new Map(pending.map((one) => [one.hash, one.size])).values()].reduce(
      (a, b) => a + b,
      0,
    );
    const used = (await input.used()) + (await storeBytes(home));
    if (used + adding > input.budgetBytes!) {
      copied = false;
      notice = `project ${input.project}'s folder needs ${sizeText(adding)} more in file history's store, over the disk budget (${sizeText(input.budgetBytes!)}, ${sizeText(used)} used): the run's changes there are listed in file history but not copied, so they can't be undone`;
    } else {
      for (const one of pending) {
        try {
          const hash = await putBlob(home, await readFile(one.abs));
          // Changed since it was read: the start is what was copied.
          if (hash !== one.hash) files.set(one.rel, { ...files.get(one.rel)!, hash });
        } catch {
          files.delete(one.rel);
        }
      }
    }
  }
  await keepSeen(home, input.folder, files, since);
  return {
    start: {
      project: input.project,
      folder: input.folder,
      leftOut: input.leftOut,
      skip,
      capBytes: input.capBytes,
      files,
      copied,
    },
    ...(notice ? { notice } : {}),
  };
}

/**
 * True for a version with a secret in it (e.g. a `.env` file, ADR-0029 point 11): it isn't copied,
 * since a redacted copy would break the file it was restored to, and the store never holds a
 * secret. Its change is listed, not undoable.
 */
export function hasSecret(bytes: Buffer): boolean {
  const text = asText(bytes);
  return text !== null && redactText(text).redactions.length > 0;
}

/** A version's place in the store: its hash when the store has it, else false (not copied). */
function stored(home: string, seen: Seen | undefined): string | null | false {
  if (seen === undefined) return null;
  return seen.hash !== undefined && hasBlob(home, seen.hash) ? seen.hash : false;
}

/**
 * Records what the run changed in the folder since `start` (P16 phase 2): each file changed, added
 * or removed, as the run's, with its versions in the store; the list. What only another run in the
 * folder shows it wrote is left to that one.
 */
export async function endFolder(
  ledger: Ledger,
  home: string,
  start: FolderStart,
  by: { run: string; turn: number },
): Promise<RunFile[]> {
  const found = await walkFolder(start.folder, start.leftOut, start.skip);
  const changes: FileChange[] = [];
  const files: RunFile[] = [];
  const runs = [{ run: by.run, turn: Math.max(1, by.turn) }];
  for (const rel of [...found.keys()].sort()) {
    const file = found.get(rel)!;
    const old = start.files.get(rel);
    if (old?.size === file.size && old.mtimeMs === file.mtimeMs && old.ctimeMs === file.ctimeMs) {
      continue;
    }
    let hash: string;
    let after: string | false;
    try {
      if (file.size <= start.capBytes) {
        const bytes = await readFile(file.abs);
        hash = sha256(bytes);
        if (old?.hash === hash) continue;
        after = start.copied && !hasSecret(bytes) ? await putBlob(home, bytes) : false;
      } else {
        hash = await hashFile(file.abs);
        after = false;
      }
    } catch {
      continue; // gone since it was listed
    }
    const before = stored(home, old);
    const change = old ? 'changed' : 'created';
    changes.push({
      path: projectFilePath(start.project, rel),
      hash,
      text: null,
      stat: { size: file.size, mtimeMs: file.mtimeMs },
      kind: change,
      store: { before, after },
      runs,
      project: start.project,
    });
    files.push({ path: rel, change, undoable: before !== false });
  }
  for (const [rel, old] of [...start.files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (found.has(rel)) continue;
    const before = stored(home, old);
    changes.push({
      path: projectFilePath(start.project, rel),
      hash: null,
      text: null,
      stat: null,
      kind: 'deleted',
      store: { before, after: null },
      runs,
      project: start.project,
    });
    files.push({ path: rel, change: 'deleted', undoable: before !== false });
  }
  const self = await ledger.run(by.run);
  const mine = self && changes.length > 0 ? await writesOfRuns(ledger, [self]) : undefined;
  const others = new Set<string>();
  const own: FileChange[] = [];
  for (const change of changes) {
    const { rel } = parseProjectPath(change.path)!;
    const latest = (await ledger.fileChanges(change.path)).at(-1);
    const same = latest && ((latest.body as { hash?: unknown }).hash ?? null) === change.hash;
    const whose = self && mine ? await whoseChange(ledger, self, mine, rel, latest) : undefined;
    if (whose === 'theirs' && same) others.add(rel);
    else own.push(typeof whose === 'object' ? { ...change, claims: whose.mine } : change);
  }
  const writer = ledger.as(outsideCaller());
  for (let i = 0; i < own.length; i += BATCH) {
    await writer.recordFiles(own.slice(i, i + BATCH));
  }
  return files
    .filter((file) => !others.has(file.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The files a run changed, as one line for a report or a prompt (at most `max` named). */
export function filesLine(files: readonly RunFile[], max = 20): string {
  const named = files
    .slice(0, max)
    .map((file) => `${file.path} (${file.change}${file.undoable ? '' : ', not undoable'})`);
  const more = files.length > max ? `, and ${files.length - max} more` : '';
  return files.length === 0 ? 'none' : `${named.join(', ')}${more}`;
}
