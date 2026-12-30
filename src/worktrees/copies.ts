// Copies of a project's folder as it is now, and joining what was done in them (P74): a copy starts
// from a commit of the folder's present files, uncommitted and new ones included, made beside your
// index so nothing of yours is touched. Joining puts the changes of several copies into the folder,
// one after another, as if they had been made there: uncommitted. A file two of them changed is
// merged line by line; where that can't be done the copy is left out, with the conflict put into it
// for someone to solve. Only git commands every version has (no `merge-tree --write-tree`).
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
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
    await (await import('./save.js')).addAll(own, root, parent);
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

/** Whether a file (or a link) is there; a folder of that name isn't one. */
const fileAt = (root: string, name: string): boolean => {
  try {
    return lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isDirectory() === false;
  } catch (error) {
    // Linux and macOS say this of `a/b` while `a` is still a file.
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw error;
  }
};

/** The names that go, by their lower case: one that only changes its case isn't a file that is there. */
const goneNames = (
  changes: ReadonlyMap<string, { after: Blob | undefined }>,
): Map<string, string> =>
  new Map(
    [...changes]
      .filter(([, one]) => one.after === undefined)
      .map(([name]) => [name.toLowerCase(), name]),
  );

/**
 * Whether what is at `name` is only the file that goes, under another case: one and the same on the
 * disk. In a folder that tells case apart it is a file of its own.
 */
const renamedCase = (root: string, name: string, leaving: ReadonlyMap<string, string>): boolean => {
  const old = leaving.get(name.toLowerCase());
  if (old === undefined || !fileAt(root, old) || !fileAt(root, name)) return false;
  // Both are found: wherever their paths part, by one entry of that folder or by two.
  const [was, now] = [old.split('/'), name.split('/')];
  return was.every((one, i) => {
    if (one === now[i]) return true;
    const entries = readdirSync(path.join(root, ...was.slice(0, i))).map((at) =>
      at.normalize('NFC'),
    );
    return ![one, now[i]!].every((at) => entries.includes(at.normalize('NFC')));
  });
};

const same = (a: Blob | undefined, b: Blob | undefined): boolean =>
  a?.sha === b?.sha && a?.mode === b?.mode;

export interface JoinConflict {
  /** The files both sides changed in a way that can't be put together. */
  files: string[];
  /** For each of them, what is in the copy now and what is left to do, in words. */
  how: string[];
}

interface Joined {
  /** The commit with both; with a conflict, the copy's side with the conflict's marks in its files. */
  commit: string;
  files: string[];
  /** What of yours git ignores was in the way, so the copy's version was left out. */
  kept: string[];
  conflict?: JoinConflict;
}

/**
 * The changes from `base` to `theirs` put on `ours`. `marks`: the result goes into the copy's own
 * folder, so the words of a conflict say what is there; else they only name it.
 */
async function joinOne(
  deps: GitEnv,
  root: string,
  sides: { base: string; ours: string; theirs: string },
  marks = false,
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
    const how: string[] = [];
    const kept = new Set<string>();
    const leaving = goneNames(their);
    // One the folder dropped already goes nowhere: what is there under its name is another file.
    for (const [lower, name] of leaving) {
      if (mine.has(name) && mine.get(name)!.after === undefined) leaving.delete(lower);
    }
    const clash = (name: string, what: string, here = ''): void => {
      conflicts.push(name);
      how.push(`${name}: ${what}${marks ? here : ''}`);
    };
    for (const [name, change] of their) {
      const own = mine.get(name);
      if (own === undefined) {
        // One side has a file where the other has a folder: neither is dropped for the other.
        const other =
          change.before === undefined && change.after !== undefined
            ? [...mine].find(
                ([theirName, one]) =>
                  one.after !== undefined &&
                  (theirName.startsWith(`${name}/`) || name.startsWith(`${theirName}/`)) &&
                  !(their.has(theirName) && their.get(theirName)!.after === undefined),
              )?.[0]
            : undefined;
        if (other !== undefined) {
          clash(
            name,
            `this copy has a file or folder where the folder has ${other}`,
            '; it is here as the folder has it',
          );
          continue;
        }
        if (change.before === undefined && !renamedCase(root, name, leaving)) {
          // Git ignores what is there, so nobody would have it back: yours stays.
          const { ignoredInTheWay } = await import('./aside.js');
          const yours = await ignoredInTheWay(deps, root, name);
          if (yours !== undefined) {
            kept.add(yours.folder ? `${yours.at}/` : yours.at);
            continue;
          }
          if (fileAt(root, name)) {
            clash(name, 'new in this copy, but the folder has a file of that name it did not give');
          }
        }
        take.set(name, change.after);
        continue;
      }
      if (same(own.after, change.after)) continue;
      if (own.after === undefined || change.after === undefined) {
        if (own.after === undefined) {
          clash(
            name,
            'deleted in the folder, changed in this copy',
            '; it is here as this copy has it: delete it, or leave it to bring it back',
          );
        } else {
          clash(
            name,
            'deleted in this copy, changed in the folder',
            '; it is here as the folder has it: delete it, or leave it',
          );
        }
        take.set(name, change.after ?? own.after);
        continue;
      }
      const plain = (one: Blob | undefined): boolean =>
        one === undefined || one.mode === '100644' || one.mode === '100755';
      if (![own.after, change.after, change.before].every(plain)) {
        clash(name, 'a link both changed', '; it is here as this copy has it');
        take.set(name, change.after);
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
      if (merged.code === null || merged.code < 0 || merged.code >= 128) {
        clash(name, 'not a text file and both changed it', '; it is here as this copy has it');
        take.set(name, change.after);
        continue;
      }
      if (merged.code !== 0) {
        clash(name, 'both changed the same lines', '; both are marked in it');
      }
      const sha = await gitOut(loose, dir, ['hash-object', '-w', '--no-filters', '--', a]);
      const mode = change.after.mode === change.before?.mode ? own.after.mode : change.after.mode;
      take.set(name, { mode, sha });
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
      if (gone.length > 0) {
        await gitOut(own, root, ['update-index', '--force-remove', '--', ...gone]);
      }
      if (add.length > 0) await gitOut(own, root, ['update-index', '--add', '--replace', ...add]);
    }
    const tree = await gitOut(own, root, ['write-tree']);
    const commit = await commitOf(deps, root, tree, [ours, theirs], 'Joined copies');
    return {
      commit,
      files: names,
      kept: [...kept],
      ...(conflicts.length === 0 ? {} : { conflict: { files: conflicts, how } }),
    };
  });
}

/**
 * Puts the files of `to` that differ from `from` into the folder, when the folder is still as `from`:
 * looked at last, with everything ready to write. Your index stays as it is; undefined when a file was
 * saved meanwhile.
 */
async function writeOut(
  deps: GitEnv,
  root: string,
  from: string,
  to: string,
): Promise<string[] | undefined> {
  const changes = await changedFiles(deps, root, from, to);
  const kept = [...changes].filter(([, one]) => one.after !== undefined).map(([name]) => name);
  const gone = [...changes].filter(([, one]) => one.after === undefined).map(([name]) => name);
  const still = await inTemp(async (dir) => {
    const own = withIndex(deps, path.join(dir, 'index'));
    await gitOut(own, root, ['read-tree', to]);
    // The last look, only at the files to write: as they were, or not there when they are new.
    const leaving = goneNames(changes);
    const there = [...changes].filter(
      ([name, one]) =>
        fileAt(root, name) && !(one.before === undefined && renamedCase(root, name, leaving)),
    );
    if (there.some(([, one]) => one.before === undefined)) return false;
    if (there.length !== [...changes].filter(([, one]) => one.before !== undefined).length) {
      return false;
    }
    const files = there.filter(([, one]) => one.before!.mode.startsWith('100'));
    for (let at = 0; at < files.length; at += 50) {
      const some = files.slice(at, at + 50);
      const now = await gitOut(deps, root, ['hash-object', '--', ...some.map(([name]) => name)]);
      if (now.split(/\r?\n/).some((sha, i) => sha !== some[i]![1].before!.sha)) return false;
    }
    // Removals first: a name that only changed its case, or a file that became a folder, stays right.
    for (const name of gone) {
      rmSync(path.join(root, name), { force: true });
      for (let up = path.dirname(name); up !== '.'; up = path.dirname(up)) {
        try {
          rmdirSync(path.join(root, up));
        } catch {
          break;
        }
      }
    }
    for (let at = 0; at < kept.length; at += 50) {
      await gitOut(own, root, ['checkout-index', '--force', '--', ...kept.slice(at, at + 50)]);
    }
    return true;
  });
  if (!still) return undefined;
  return [...changes.keys()].sort();
}

/** The files of a copy that still have the marks of an earlier conflict. */
async function stillMarked(deps: GitEnv, root: string, copy: CopyToJoin): Promise<string[]> {
  const names = copy.marked ?? [];
  if (names.length === 0) return [];
  const found = await git(deps, root, ['grep', '-l', '-z', '^<<<<<<< the folder', copy.head]);
  if (found.code !== 0) return [];
  const marked = found.stdout.split('\0').map((one) => one.slice(copy.head.length + 1));
  return names.filter((name) => marked.includes(name));
}

/** One copy to join: its folder, and the commit it was made from. */
export interface CopyToJoin {
  id: string;
  /** Its folder, where a conflict is marked; without one a conflict is only told. */
  dir?: string;
  base: string;
  /** Its last commit. */
  head: string;
  /** The files an earlier conflict was marked in: with the marks still there it isn't joined. */
  marked?: readonly string[];
}

export interface JoinResult {
  joined: { id: string; files: string[] }[];
  /**
   * Left out: the folder's present files are in the copy now, the conflict's marks in these ones. With
   * no `base` the copy is as it was: it still has marks nobody solved.
   */
  conflicts: { id: string; files: string[]; how: string[]; base?: string; commit?: string }[];
  /** Every file the folder got. */
  files: string[];
  /** Ignored files and folders of yours that stayed, the joined copies' versions left out. */
  kept: string[];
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
    const conflicts: JoinResult['conflicts'] = [];
    const kept = new Set<string>();
    let left: CopyToJoin[] = [];
    for (const copy of copies) {
      const marked = await stillMarked(deps, root, copy);
      if (marked.length === 0) left.push(copy);
      else {
        conflicts.push({
          id: copy.id,
          files: marked,
          how: marked.map((name) => `${name}: the marks of the conflict are still in it`),
        });
      }
    }
    // One that didn't fit may do so after another: tried again as long as any gets in.
    for (let before = -1; left.length > 0 && left.length !== before;) {
      before = left.length;
      const again: CopyToJoin[] = [];
      for (const copy of left) {
        const one = await joinOne(deps, root, { base: copy.base, ours: at, theirs: copy.head });
        if (one.conflict !== undefined) {
          again.push(copy);
          continue;
        }
        at = one.commit;
        for (const name of one.kept) kept.add(name);
        joined.push({ id: copy.id, files: one.files });
      }
      left = again;
    }
    // Someone saved a file meanwhile: done again on what is there now.
    const files = at === now ? [] : await writeOut(deps, root, now, at);
    if (files === undefined) {
      if (tries < 5) continue;
      throw new AppError('the folder keeps changing while copies are joined into it', {
        fix: 'try again when nothing else writes there',
      });
    }
    for (const copy of left) {
      const sides = { base: copy.base, ours: at, theirs: copy.head };
      const one = await joinOne(deps, root, sides, copy.dir !== undefined);
      // The folder is written by now: a copy that can't be prepared must not hide that.
      const marked =
        copy.dir === undefined ||
        (await git(deps, copy.dir, ['reset', '--quiet', '--hard', one.commit])).code === 0;
      conflicts.push({
        id: copy.id,
        files: one.conflict?.files ?? [],
        how: [
          ...(one.conflict?.how ?? []),
          ...(marked
            ? []
            : ["the conflict couldn't be marked in the copy: a file there is in use"]),
        ],
        ...(marked ? { base: at, commit: one.commit } : {}),
      });
    }
    return { joined, conflicts, files, kept: [...kept].sort() };
  }
}
