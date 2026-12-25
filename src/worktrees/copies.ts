// Copies of a project's folder as it is now, and joining what was done in them (P74): a copy starts
// from a commit of the folder's present files, uncommitted and new ones included, made beside your
// index so nothing of yours is touched. Joining puts the changes of several copies into the folder,
// one after another, as if they had been made there: uncommitted. A file two of them changed is
// merged line by line; where that can't be done the copy is left out, with the conflict put into it
// for someone to solve. Only git commands every version has (no `merge-tree --write-tree`).
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppError } from '../errors.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { git, gitOut, gitWhy, type GitEnv } from './git.js';

/** A git environment whose index is a file of its own. */
const withIndex = (deps: GitEnv, index: string): GitEnv => ({
  ...deps,
  env: { ...deps.env, GIT_INDEX_FILE: index },
});

const IDENTITY = {
  GIT_AUTHOR_NAME: PRODUCT_NAME,
  GIT_AUTHOR_EMAIL: `${COMMAND}@localhost`,
  GIT_COMMITTER_NAME: PRODUCT_NAME,
  GIT_COMMITTER_EMAIL: `${COMMAND}@localhost`,
};

async function inTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), `${COMMAND}-copy-`));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** A commit of `tree`, always the same one for the same tree and parents. */
async function commitOf(
  deps: GitEnv,
  root: string,
  tree: string,
  parents: readonly string[],
  message: string,
): Promise<string> {
  const date =
    parents[0] === undefined
      ? '2000-01-01T00:00:00Z'
      : await gitOut(deps, root, ['show', '-s', '--format=%cI', parents[0]]);
  return gitOut(
    {
      ...deps,
      env: { ...deps.env, ...IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    },
    root,
    ['commit-tree', tree, ...parents.flatMap((one) => ['-p', one]), '-m', message],
  );
}

/**
 * The commit of the folder as it is now: its last commit when nothing is changed, else one made on
 * it with the uncommitted and new files (not the ignored ones). Your index and files stay as they are.
 */
export async function commitOfNow(deps: GitEnv, folder: string): Promise<string> {
  const root = await gitOut(deps, folder, ['rev-parse', '--show-toplevel']);
  const head = await git(deps, root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const parent = head.code === 0 ? head.stdout.trim() : undefined;
  return inTemp(async (dir) => {
    const index = path.join(dir, 'index');
    // Starting from your index makes git look only at what changed.
    const yours = path.resolve(
      root,
      await gitOut(deps, root, ['rev-parse', '--git-path', 'index']),
    );
    if (existsSync(yours)) copyFileSync(yours, index);
    const own = withIndex(deps, index);
    await gitOut(own, root, ['add', '--all', '--', '.']);
    const tree = await gitOut(own, root, ['write-tree']);
    if (
      parent !== undefined &&
      tree === (await gitOut(deps, root, ['rev-parse', `${parent}^{tree}`]))
    ) {
      return parent;
    }
    return commitOf(
      deps,
      root,
      tree,
      parent === undefined ? [] : [parent],
      'The folder as it is now',
    );
  });
}

interface Blob {
  mode: string;
  sha: string;
}

/** The files that differ from `from` to `to`, with what each is in `to` (none: gone). */
async function changedFiles(
  deps: GitEnv,
  root: string,
  from: string,
  to: string,
): Promise<Map<string, { before: Blob | undefined; after: Blob | undefined }>> {
  const text = await git(deps, root, ['diff-tree', '-r', '-z', '--no-renames', '--raw', from, to]);
  if (text.code !== 0) throw new AppError(`git diff-tree failed: ${gitWhy(text)}`);
  const parts = text.stdout.split('\0');
  const out = new Map<string, { before: Blob | undefined; after: Blob | undefined }>();
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const match = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) /.exec(parts[at]!);
    if (match === null) break;
    const [, was, is, old, now] = match as unknown as string[];
    out.set(parts[at + 1]!, {
      before: was === '000000' ? undefined : { mode: was!, sha: old! },
      after: is === '000000' ? undefined : { mode: is!, sha: now! },
    });
  }
  return out;
}

const same = (a: Blob | undefined, b: Blob | undefined): boolean =>
  a?.sha === b?.sha && a?.mode === b?.mode;

export interface JoinConflict {
  /** The files both sides changed in the same place. */
  files: string[];
}

interface Joined {
  /** The commit with both; with a conflict, the copy's side with the conflict's marks in its files. */
  commit: string;
  files: string[];
  conflict?: JoinConflict;
}

/** The changes from `base` to `theirs` put on `ours`. */
async function joinOne(
  deps: GitEnv,
  root: string,
  sides: { base: string; ours: string; theirs: string },
): Promise<Joined> {
  const { base, ours, theirs } = sides;
  const mine = await changedFiles(deps, root, base, ours);
  const their = await changedFiles(deps, root, base, theirs);
  const gitDir = path.resolve(root, await gitOut(deps, root, ['rev-parse', '--git-dir']));
  return inTemp(async (dir) => {
    const loose: GitEnv = { ...deps, env: { ...deps.env, GIT_DIR: gitDir } };
    let empties = 0;
    const file = async (blob: Blob | undefined): Promise<string> => {
      if (blob !== undefined) return gitOut(loose, dir, ['unpack-file', blob.sha]);
      const empty = path.join(dir, `empty-${(empties += 1)}`);
      writeFileSync(empty, '');
      return empty;
    };
    const take = new Map<string, Blob | undefined>();
    const conflicts: string[] = [];
    for (const [name, change] of their) {
      const own = mine.get(name);
      if (own === undefined) {
        take.set(name, change.after);
        continue;
      }
      if (same(own.after, change.after)) continue;
      const text = own.after !== undefined && change.after !== undefined;
      const links = [own.after, change.after].some((one) => one?.mode.startsWith('1') === false);
      if (!text || links) {
        // One side deleted it, or it is a link: nobody can merge that by lines.
        conflicts.push(name);
        take.set(name, change.after ?? own.after);
        continue;
      }
      const [a, o, b] = [
        await file(own.after),
        await file(change.before),
        await file(change.after),
      ];
      const merged = await git(loose, dir, [
        'merge-file',
        '-q',
        '-L',
        'the folder',
        '-L',
        'before',
        '-L',
        'this copy',
        a,
        o,
        b,
      ]);
      // The exit is the number of conflicts; a file that isn't text can't be merged at all.
      if (merged.code !== 0) conflicts.push(name);
      if (merged.code === null || merged.code < 0 || merged.code >= 128) {
        take.set(name, change.after);
        continue;
      }
      const sha = await gitOut(loose, dir, ['hash-object', '-w', '--no-filters', '--', a]);
      take.set(name, { mode: change.after!.mode, sha });
    }
    const own = withIndex(deps, path.join(dir, 'index'));
    await gitOut(own, root, ['read-tree', ours]);
    const names = [...take.keys()];
    for (let at = 0; at < names.length; at += 50) {
      const some = names.slice(at, at + 50);
      const add = some.flatMap((name) => {
        const blob = take.get(name);
        return blob === undefined ? [] : ['--cacheinfo', `${blob.mode},${blob.sha},${name}`];
      });
      const gone = some.filter((name) => take.get(name) === undefined);
      if (add.length > 0) await gitOut(own, root, ['update-index', '--add', ...add]);
      if (gone.length > 0)
        await gitOut(own, root, ['update-index', '--force-remove', '--', ...gone]);
    }
    const tree = await gitOut(own, root, ['write-tree']);
    const commit = await commitOf(deps, root, tree, [ours, theirs], 'Joined copies');
    return {
      commit,
      files: names,
      ...(conflicts.length === 0 ? {} : { conflict: { files: conflicts } }),
    };
  });
}

/** Puts the files of `to` that differ from `from` into the folder; your index stays as it is. */
async function writeOut(deps: GitEnv, root: string, from: string, to: string): Promise<string[]> {
  const changes = await changedFiles(deps, root, from, to);
  const kept = [...changes].filter(([, one]) => one.after !== undefined).map(([name]) => name);
  await inTemp(async (dir) => {
    const own = withIndex(deps, path.join(dir, 'index'));
    await gitOut(own, root, ['read-tree', to]);
    for (let at = 0; at < kept.length; at += 50) {
      await gitOut(own, root, ['checkout-index', '--force', '--', ...kept.slice(at, at + 50)]);
    }
  });
  for (const [name, one] of changes) {
    if (one.after === undefined) rmSync(path.join(root, name), { force: true });
  }
  return [...changes.keys()].sort();
}

/** One copy to join: its folder, and the commit it was made from. */
export interface CopyToJoin {
  id: string;
  dir: string;
  base: string;
  /** Its last commit. */
  head: string;
}

export interface JoinResult {
  joined: { id: string; files: string[] }[];
  /** Left out: the folder's present files are in the copy now, the conflict's marks in these ones. */
  conflicts: { id: string; files: string[]; base: string }[];
  /** Every file the folder got. */
  files: string[];
}

/**
 * Joins copies into the folder, in the order given. Each is put on what the ones before it made; one
 * that conflicts is left out, and its own folder is brought up to date with the conflict marked in it,
 * so whoever solves it there can join it again. Nothing is written into the folder until all are done.
 */
export async function joinCopies(
  deps: GitEnv,
  folder: string,
  copies: readonly CopyToJoin[],
): Promise<JoinResult> {
  const root = await gitOut(deps, folder, ['rev-parse', '--show-toplevel']);
  for (let tries = 1; ; tries++) {
    const now = await commitOfNow(deps, folder);
    let at = now;
    const joined: JoinResult['joined'] = [];
    const left: { copy: CopyToJoin; files: string[] }[] = [];
    for (const copy of copies) {
      const one = await joinOne(deps, root, { base: copy.base, ours: at, theirs: copy.head });
      if (one.conflict !== undefined) {
        left.push({ copy, files: one.conflict.files });
        continue;
      }
      at = one.commit;
      joined.push({ id: copy.id, files: one.files });
    }
    // Someone saved a file meanwhile: done again on what is there now.
    if ((await commitOfNow(deps, folder)) !== now) {
      if (tries < 5) continue;
      throw new AppError('the folder keeps changing while copies are joined into it', {
        fix: 'try again when nothing else writes there',
      });
    }
    const files = await writeOut(deps, root, now, at);
    const conflicts: JoinResult['conflicts'] = [];
    for (const { copy } of left) {
      const one = await joinOne(deps, root, { base: copy.base, ours: at, theirs: copy.head });
      await gitOut(deps, copy.dir, ['reset', '--quiet', '--hard', one.commit]);
      conflicts.push({ id: copy.id, files: one.conflict?.files ?? [], base: at });
    }
    return { joined, conflicts, files };
  }
}

/** Whether a copy holds anything its base doesn't. */
export async function copyChanged(deps: GitEnv, dir: string, base: string): Promise<boolean> {
  const status = await git(deps, dir, ['status', '--porcelain']);
  if (status.stdout.trim() !== '') return true;
  return (await git(deps, dir, ['diff', '--quiet', base, 'HEAD'])).code !== 0;
}
