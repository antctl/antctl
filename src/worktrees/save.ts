// Saving work as git sees it: every file added, an inner repository's files too, and the commit of
// what a job left in its copy. Nothing in an inner repository is touched: its folder is read with
// the outer repository as if it were a work tree of its own, into an index of its own, and that
// tree is put where the pointer to it would be.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppError } from '../errors.js';
import { COMMAND } from '../name.js';
import { heldBack } from './copied.js';
import { git, gitOut, gitWhy, type GitEnv } from './git.js';

/** How long reading an inner repository's files may take: it can be large. */
const INNER_TIMEOUT_MS = 10 * 60_000;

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

/** The folders a `git add --all` of `root` could not take: a repository with no commit stops it. */
async function addAllBut(deps: GitEnv, root: string, timeoutMs?: number): Promise<string[]> {
  const without: string[] = [];
  for (;;) {
    const added = await git(
      deps,
      root,
      ['add', '--all', '--', '.', ...without.map((name) => `:(exclude,literal)${name}`)],
      timeoutMs === undefined ? {} : { timeoutMs },
    );
    if (added.code === 0) return without;
    const empty = /'(.+?)\/?' does not have a commit checked out/.exec(added.stderr)?.[1];
    if (empty === undefined || without.includes(empty)) {
      throw new AppError(`git add failed in ${root}: ${gitWhy(added)}`);
    }
    without.push(empty);
  }
}

/** The repository a save reads inner folders into: its git folder, and the one all its copies share. */
interface Into {
  gitDir: string;
  common: string;
}

/** The tree of the files in the folder `dir`, an inner repository of its own, inner ones included. */
async function treeOf(deps: GitEnv, into: Into, dir: string): Promise<string> {
  const temp = mkdtempSync(path.join(tmpdir(), `${COMMAND}-inner-`));
  try {
    const own: GitEnv = {
      ...deps,
      env: {
        ...deps.env,
        GIT_DIR: into.gitDir,
        GIT_WORK_TREE: dir,
        GIT_INDEX_FILE: path.join(temp, 'index'),
      },
    };
    const empty = await addAllBut(own, dir, INNER_TIMEOUT_MS);
    const pointers = (await gitOut(own, dir, ['ls-files', '-s', '-z']))
      .split('\0')
      .filter((line) => line.startsWith('160000 '))
      .map((line) => line.slice(line.indexOf('\t') + 1));
    for (const name of [...pointers, ...empty]) {
      if (ownRepository(dir, into.common, name)) {
        await putTree(own, into, dir, name);
      }
    }
    return await gitOut(own, dir, ['write-tree']);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Puts the files of the inner repository `name` into the index, where its pointer would be. */
async function putTree(deps: GitEnv, into: Into, root: string, name: string): Promise<void> {
  // Read first: when it can't be, the index stays as it was.
  const tree = await treeOf(deps, into, path.join(root, name));
  await gitOut(deps, root, ['update-index', '--force-remove', '--', name]);
  await gitOut(deps, root, ['read-tree', `--prefix=${name}/`, tree]);
}

export interface Added {
  /** The inner repositories whose files were saved as normal files. */
  inner: string[];
  /** Those that couldn't be: a pointer is all that is saved of them. */
  unsaved: string[];
  /** The changed files antctl copied in itself, left out. */
  left: string[];
}

/** Takes out of the index again what antctl copied in itself; those that would have gone in. */
async function leaveCopied(deps: GitEnv, root: string): Promise<string[]> {
  const left: string[] = [];
  for (const name of await heldBack(deps, root)) {
    const one = ['--', name];
    const staged = await git(deps, root, [
      '--literal-pathspecs',
      'diff',
      '--cached',
      '--quiet',
      ...one,
    ]);
    if (staged.code === 0) continue;
    // The index gets back what the last commit has there; the file itself is not touched.
    const last = await git(deps, root, ['--literal-pathspecs', 'ls-tree', 'HEAD', ...one]);
    const [mode, , sha] = last.stdout.split(/\s+/);
    await gitOut(
      deps,
      root,
      last.code === 0 && sha
        ? ['update-index', '--add', '--cacheinfo', `${mode},${sha},${name}`]
        : ['update-index', '--force-remove', ...one],
    );
    left.push(name);
  }
  return left;
}

/**
 * `git add --all` that saves an inner repository's files as normal files rather than a pointer to
 * it. One that can't be read (too large, a file held open) stays a pointer; the rest is saved.
 * The files antctl copied in itself are left out.
 */
export async function addAll(deps: GitEnv, root: string, base: string | undefined): Promise<Added> {
  const added = await addEvery(deps, root, base);
  return { ...added, left: await leaveCopied(deps, root) };
}

async function addEvery(
  deps: GitEnv,
  root: string,
  base: string | undefined,
): Promise<Omit<Added, 'left'>> {
  const into: Into = {
    gitDir: await gitOut(deps, root, ['rev-parse', '--absolute-git-dir']),
    common: path.resolve(root, await gitOut(deps, root, ['rev-parse', '--git-common-dir'])),
  };
  const empty = await addAllBut(deps, root);
  const out: Omit<Added, 'left'> = { inner: [], unsaved: [] };
  for (const name of [...(await newPointers(deps, root, base)), ...empty]) {
    if (!ownRepository(root, into.common, name)) continue;
    try {
      await putTree(deps, into, root, name);
      out.inner.push(name);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      out.unsaved.push(name);
    }
  }
  if (out.inner.length === 0) return out;
  // The folders' files were read without the rules above them: what those ignore goes out again.
  const ignored = (
    await gitOut(deps, root, [
      '--literal-pathspecs',
      'ls-files',
      '-z',
      '-c',
      '-i',
      '--exclude-standard',
      '--',
      ...out.inner,
    ])
  )
    .split('\0')
    .filter(Boolean);
  for (let at = 0; at < ignored.length; at += 50) {
    const some = ignored.slice(at, at + 50);
    await gitOut(deps, root, ['update-index', '--force-remove', '--', ...some]);
  }
  // Once more, so those files are stored as the outer repository's rules have them.
  await addAllBut(deps, root, INNER_TIMEOUT_MS);
  return out;
}

/** How long before a save that failed is tried again. */
const AGAIN_MS = 1000;

export interface Saved extends Added {
  /** The commit made; none when there was nothing to commit. */
  sha?: string;
  /** The files that were uncommitted. */
  files: number;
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
    const status = await gitOut(deps, dir, ['status', '--porcelain']);
    const files = status === '' ? 0 : status.split(/\r?\n/).length;
    const base = options.base ?? undefined;
    if (files === 0 && (await newPointers(deps, dir, base)).length === 0) {
      return { files, inner: [], unsaved: [], left: [] };
    }
    const added = await addAll(deps, dir, base);
    if ((await git(deps, dir, ['diff', '--cached', '--quiet'])).code === 0) {
      return { files, ...added };
    }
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
    return { sha, ...added, files: Math.max(files - added.left.length, added.inner.length) };
  };
  try {
    return await attempt();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
    return attempt();
  }
}
