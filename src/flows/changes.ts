// `changes` for a flow run with no worktree (P42 point 7, FR-18.48): in a git folder, `flow start`
// records the commit the folder was at (HEAD, or git's empty tree when it has no commit yet) and
// the files already changed or untracked then; `changes` is the diff since that commit for the
// tracked files plus the files new since the start as added-file diffs, leaving out what was
// already changed or untracked at the start, what `.gitignore` leaves out, binary files and files
// over the input size limit, with secrets redacted as in every output. A folder without git has
// no record, so `changes` stays `no changes`.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { redactText } from '../redact/redact.js';
import { git as gitRun, isGitRepo, type GitEnv } from '../worktrees/git.js';
import { INLINE_MAX_BYTES } from './schema.js';

/** Git's empty tree: what a folder with no commit yet is diffed against. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** A folder as a run found it at its start (kept in the `flow.started` row). */
export interface ChangesBase {
  /** The commit, or the empty tree. */
  commit: string;
  /** The files already changed or untracked then, as paths from the repository's root. */
  files: string[];
}

/** At most this many files go into one `changes`; the rest are left out. */
export const MAX_FILES = 200;

/** The repository's root for `folder`, or undefined when it isn't in one. */
async function rootOf(git: GitEnv, folder: string): Promise<string | undefined> {
  if (!(await isGitRepo(git, folder))) return undefined;
  const out = await gitRun(git, folder, ['rev-parse', '--show-toplevel']);
  return out.code === 0 && out.stdout.trim() !== '' ? path.resolve(out.stdout.trim()) : undefined;
}

/** The NUL-separated names `git <args>` prints. */
async function names(git: GitEnv, root: string, args: readonly string[]): Promise<string[]> {
  const out = await gitRun(git, root, args);
  if (out.code !== 0) return [];
  return out.stdout.split('\0').filter((one) => one !== '');
}

/** The files tracked and changed since `commit`, and the files untracked and not ignored. */
async function dirty(
  git: GitEnv,
  root: string,
  commit: string,
): Promise<{ changed: string[]; added: string[] }> {
  return {
    changed: await names(git, root, ['diff', '--name-only', '--no-renames', '-z', commit]),
    added: await names(git, root, ['ls-files', '--others', '--exclude-standard', '-z']),
  };
}

/**
 * What `flow start` records of the folder: its commit and what is changed or untracked already.
 * Undefined for a folder that isn't in a git repository, or when git fails.
 */
export async function changesBaseOf(git: GitEnv, folder: string): Promise<ChangesBase | undefined> {
  try {
    const root = await rootOf(git, folder);
    if (root === undefined) return undefined;
    const head = await gitRun(git, root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const commit = head.code === 0 && head.stdout.trim() !== '' ? head.stdout.trim() : EMPTY_TREE;
    const { changed, added } = await dirty(git, root, commit);
    return { commit, files: [...new Set([...changed, ...added])] };
  } catch {
    return undefined;
  }
}

/** True when `bytes` look binary: a NUL among the first 8000. */
function binary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8000).includes(0);
}

/** The diff of a file new since the start, as git writes an added file. */
function addedDiff(file: string, text: string): string {
  const lines = text.split('\n');
  const endsNewline = text.endsWith('\n');
  if (endsNewline) lines.pop();
  const out = [
    `diff --git a/${file} b/${file}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${file}`,
  ];
  if (lines.length > 0) {
    out.push(`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`));
    if (!endsNewline) out.push('\\ No newline at end of file');
  }
  return out.join('\n');
}

/** The size of `file` in `root`, or 0 when it can't be read (a deleted file has none to be big). */
async function sizeOf(root: string, file: string): Promise<number> {
  try {
    return (await stat(path.join(root, file))).size;
  } catch {
    return 0;
  }
}

/** A file `changes` leaves out, as a path from the repository's root, and why. */
export interface LeftOut {
  file: string;
  why: 'binary' | 'size' | 'limit' | 'unreadable';
}

/** One reading of a folder against the start of a run. */
export interface FolderReading {
  /** The repository's root. */
  root: string;
  /** The diff of the tracked files, as git printed it; empty when there is none. */
  tracked: string;
  /** The diffs of the files new since the start, one each. */
  added: string[];
  /** The files in `tracked` and `added`, with their lines added and removed. */
  files: { path: string; added: number; removed: number }[];
  /** The changes since the start that aren't in the diff; files changed before it aren't among them. */
  left: LeftOut[];
}

/**
 * Reads `folder` against `base`: the diff that `changes` is made of and what it leaves out.
 * Undefined when the folder isn't in a git repository; throws when git can't be run.
 */
export async function readChanges(
  git: GitEnv,
  folder: string,
  base: ChangesBase,
  limit: number = INLINE_MAX_BYTES,
): Promise<FolderReading | undefined> {
  const root = await rootOf(git, folder);
  if (root === undefined) return undefined;
  const before = new Set(base.files);
  const left: LeftOut[] = [];
  const files: FolderReading['files'] = [];
  // Tracked files: changed since the commit, not changed already at the start, not binary
  // (`--numstat` marks one `-`), not over the limit.
  const stats = await names(git, root, ['diff', '--numstat', '--no-renames', '-z', base.commit]);
  const tracked: FolderReading['files'] = [];
  for (const record of stats) {
    const [added, removed, file] = record.split('\t');
    if (file === undefined || before.has(file)) continue;
    if (added === '-') left.push({ file, why: 'binary' });
    else if ((await sizeOf(root, file)) > limit) left.push({ file, why: 'size' });
    else {
      tracked.push({ path: file, added: Number(added), removed: Number(removed) });
    }
  }
  left.push(...tracked.slice(MAX_FILES).map(({ path: file }) => ({ file, why: 'limit' as const })));
  let patch = '';
  if (tracked.length > 0) {
    const shown = tracked.slice(0, MAX_FILES);
    const diff = await gitRun(git, root, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-renames',
      base.commit,
      '--',
      ...shown.map((one) => `:(literal)${one.path}`),
    ]);
    if (diff.code === 0 && diff.stdout.trim() !== '') {
      patch = diff.stdout;
      files.push(...shown);
    } else if (diff.code !== 0) {
      left.push(...shown.map(({ path: file }) => ({ file, why: 'unreadable' as const })));
    }
  }
  // Files new since the start, as added files.
  const { added } = await dirty(git, root, base.commit);
  const parts: string[] = [];
  for (const [at, file] of added.entries()) {
    if (before.has(file)) continue;
    if (at >= MAX_FILES) {
      left.push({ file, why: 'limit' });
      continue;
    }
    if ((await sizeOf(root, file)) > limit) {
      left.push({ file, why: 'size' });
      continue;
    }
    const bytes = await readFile(path.join(root, file)).catch(() => undefined);
    if (!bytes || binary(bytes)) {
      left.push({ file, why: bytes ? 'binary' : 'unreadable' });
      continue;
    }
    const text = bytes.toString('utf8');
    parts.push(addedDiff(file, text));
    const lines = text.split('\n').length - (text === '' || text.endsWith('\n') ? 1 : 0);
    files.push({ path: file, added: lines, removed: 0 });
  }
  return { root, tracked: patch, added: parts, files, left };
}

/**
 * The changes in `folder` since `base`, as `changes` gives them; undefined when there are none or
 * git can't tell. Secrets are hidden as in every output.
 */
export async function changesSince(
  git: GitEnv,
  folder: string,
  base: ChangesBase,
  limit: number = INLINE_MAX_BYTES,
): Promise<string | undefined> {
  try {
    const read = await readChanges(git, folder, base, limit);
    if (read === undefined) return undefined;
    const parts = [...(read.tracked === '' ? [] : [read.tracked.trim()]), ...read.added];
    if (parts.length === 0) return undefined;
    return redactText(parts.join('\n')).value;
  } catch {
    return undefined;
  }
}
