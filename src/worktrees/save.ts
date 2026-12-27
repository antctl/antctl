// Saving work as git sees it: every file added, an inner repository's files too, and the commit of
// what a job left in its copy.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors.js';
import { openAside, restoreAside } from './aside.js';
import { git, gitOut, gitWhy, type GitEnv } from './git.js';

/** The repository pointers in the index that `base` hasn't and `.gitmodules` doesn't name. */
export async function newPointers(
  deps: GitEnv,
  root: string,
  base: string | undefined,
): Promise<string[]> {
  let found: string[];
  if (base === undefined) {
    found = (await gitOut(deps, root, ['ls-files', '-s', '-z']))
      .split('\0')
      .filter((line) => line.startsWith('160000 '))
      .map((line) => line.slice(line.indexOf('\t') + 1));
  } else {
    const parts = (
      await gitOut(deps, root, [
        'diff',
        '--cached',
        '--raw',
        '-z',
        '--no-renames',
        '--ignore-submodules=none',
        base,
      ])
    ).split('\0');
    found = [];
    for (let n = 0; n + 1 < parts.length; n += 2) {
      const [was, is] = parts[n]!.slice(1).split(' ');
      if (is === '160000' && was !== '160000') found.push(parts[n + 1]!);
    }
  }
  if (found.length === 0) return [];
  const modules = await git(deps, root, [
    'config',
    '-f',
    '.gitmodules',
    '-z',
    '--get-regexp',
    '\\.path$',
  ]);
  const named = new Set(
    modules.stdout.split('\0').map((entry) => entry.slice(entry.indexOf('\n') + 1)),
  );
  return found.filter((name) => !named.has(name));
}

/**
 * True when the folder `name` has a repository of its own. A worktree of this same repository is
 * not one: it stays the pointer git makes of it.
 */
function ownRepository(root: string, common: string, name: string): boolean {
  const dot = path.join(root, name, '.git');
  if (!existsSync(dot)) return false;
  if (statSync(dot).isDirectory()) return true;
  const link = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'))?.[1];
  if (link === undefined) return false;
  const rel = path.relative(common, path.resolve(root, name, link));
  return rel.startsWith('..') || path.isAbsolute(rel);
}

/**
 * `git add --all` that saves an inner repository's files as normal files rather than a pointer to
 * it: its `.git` is put aside for that moment. The names of those folders are returned. With
 * `orPointer`, one that can't be done stays a pointer instead of failing.
 */
export async function addAll(
  deps: GitEnv,
  root: string,
  base: string | undefined,
  orPointer = false,
): Promise<string[]> {
  await restoreAside(deps, root);
  const common = path.resolve(root, await gitOut(deps, root, ['rev-parse', '--git-common-dir']));
  const aside = await openAside(deps, root, root);
  const inner: string[] = [];
  const move = (name: string): boolean => {
    if (!ownRepository(root, common, name)) return false;
    try {
      aside.take(path.join(root, name, '.git'));
    } catch (error) {
      if (orPointer) return false;
      throw new AppError(
        `the files of ${name}/ couldn't be saved: its .git is in use (${(error as Error).message})`,
      );
    }
    inner.push(name);
    return true;
  };
  try {
    // One inside another is only seen once the outer one is aside.
    for (;;) {
      const added = await git(deps, root, ['add', '--all', '--', '.']);
      if (added.code !== 0) {
        // A repository with no commit yet stops the whole add.
        const empty = /'(.+?)\/?' does not have a commit checked out/.exec(added.stderr)?.[1];
        if (empty !== undefined && move(empty)) continue;
        throw new AppError(`git add failed in ${root}: ${gitWhy(added)}`);
      }
      const moved = (await newPointers(deps, root, base)).filter(move);
      if (moved.length === 0) return inner;
      await gitOut(deps, root, ['update-index', '--force-remove', '--', ...moved]);
    }
  } finally {
    await aside.back();
  }
}

/** How long before a save that failed is tried again. */
const AGAIN_MS = 1000;

export interface Saved {
  /** The commit made; none when there was nothing to commit. */
  sha?: string;
  /** The files that were uncommitted. */
  files: number;
  /** The folders with a repository of their own whose files were saved as normal files. */
  inner: string[];
}

/**
 * Commits what is uncommitted in the copy `dir`, made from `base`, with `message`; a failure is
 * tried once more. `identity` holds the `-c` settings for the commit's author.
 */
export async function saveWork(
  deps: GitEnv,
  dir: string,
  options: { message: string; base: string | null; identity: () => Promise<readonly string[]> },
): Promise<Saved> {
  const attempt = async (): Promise<Saved> => {
    await restoreAside(deps, dir);
    const status = await gitOut(deps, dir, ['status', '--porcelain']);
    const files = status === '' ? 0 : status.split(/\r?\n/).length;
    const base = options.base ?? undefined;
    if (files === 0 && (await newPointers(deps, dir, base)).length === 0) {
      return { files, inner: [] };
    }
    const inner = await addAll(deps, dir, base);
    if ((await git(deps, dir, ['diff', '--cached', '--quiet'])).code === 0) return { files, inner };
    await gitOut(deps, dir, [
      ...(await options.identity()),
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--no-verify',
      '-m',
      options.message,
    ]);
    const sha = await gitOut(deps, dir, ['rev-parse', 'HEAD']);
    return { sha, files: Math.max(files, inner.length), inner };
  };
  try {
    return await attempt();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
    return attempt();
  }
}
