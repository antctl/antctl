// Your ignored files that a merge would write over are put aside for the moment git runs. What is put
// aside is noted in the repository's git folder before it moves, so a process that dies in the middle
// has it put back by the next one: at the helper's start, or at the next merge. What can't go back
// without writing over something stays where it was put, and that is said.
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isAlive, ownStartTime, type ProcessId } from '../proc/start-time.js';
import { COMMAND } from '../name.js';
import { git, gitOut, type GitEnv } from './git.js';

/** The folder in a repository's git folder where things are put aside. */
const ASIDE = `${COMMAND}-aside`;
const NOTE = 'note.json';

interface Item {
  /** Where it belongs. */
  at: string;
  /** Where it was put. */
  to: string;
  /**
   * The files git was to write where it was, by path inside `root`, as their blob ids: only these
   * may be removed to make room again.
   */
  wrote: Record<string, string>;
}

interface Note {
  holder: ProcessId | null;
  root: string;
  items: Item[];
}

const there = (file: string): boolean => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** Moves `from` to `to`; across disks, copied and then removed. */
function move(from: string, to: string): void {
  mkdirSync(path.dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    rmSync(from, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** True when everything at `file` is what git wrote there, so removing it loses nothing. */
async function onlyWritten(deps: GitEnv, root: string, file: string, wrote: Item['wrote']) {
  const stat = lstatSync(file);
  if (stat.isDirectory()) {
    for (const name of readdirSync(file)) {
      if (!(await onlyWritten(deps, root, path.join(file, name), wrote))) return false;
    }
    return true;
  }
  const name = path.relative(root, file).split(path.sep).join('/');
  const sha = wrote[name];
  if (sha === undefined) return false;
  if (stat.isSymbolicLink()) return true;
  return (await git(deps, root, ['hash-object', '--', name])).stdout.trim() === sha;
}

/** Puts one thing back; false when it has to stay where it was put. */
async function back(deps: GitEnv, root: string, item: Item): Promise<boolean> {
  if (!there(item.to)) return true;
  try {
    if (there(item.at)) {
      if (!(await onlyWritten(deps, root, item.at, item.wrote))) return false;
      rmSync(item.at, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    move(item.to, item.at);
    return true;
  } catch {
    return false;
  }
}

/** Puts a note's things back; says which stay aside, and keeps the note for those. */
async function putBack(deps: GitEnv, dir: string, note: Note): Promise<string[]> {
  const left: Item[] = [];
  for (const item of [...note.items].reverse()) {
    if (!(await back(deps, note.root, item))) left.push(item);
  }
  if (left.length === 0) {
    rmSync(path.join(dir, NOTE), { force: true });
    // Only empty folders go.
    for (const folder of [
      ...note.items.map((item) => path.dirname(item.to)),
      dir,
      path.dirname(dir),
    ]) {
      try {
        rmdirSync(folder);
      } catch {
        // Something else is still put aside.
      }
    }
    return [];
  }
  // No holder: the next look tries again.
  writeFileSync(path.join(dir, NOTE), JSON.stringify({ ...note, holder: null, items: left }));
  return left.map(
    (item) =>
      `${path.relative(note.root, item.at).split(path.sep).join('/')} couldn't be put back; it is kept at ${item.to}`,
  );
}

async function asideRoot(deps: GitEnv, folder: string): Promise<string> {
  const common = await gitOut(deps, folder, ['rev-parse', '--git-common-dir']);
  return path.join(path.resolve(folder, common), ASIDE);
}

/** Puts back what a process that is gone left aside in the repository of `folder`. */
export async function restoreAside(deps: GitEnv, folder: string): Promise<string[]> {
  const root = await asideRoot(deps, folder);
  if (!existsSync(root)) return [];
  const said: string[] = [];
  for (const name of readdirSync(root)) {
    const dir = path.join(root, name);
    let note: Note;
    try {
      note = JSON.parse(readFileSync(path.join(dir, NOTE), 'utf8')) as Note;
    } catch {
      continue;
    }
    if (note.holder !== null && (await isAlive(note.holder))) continue;
    said.push(...(await putBack(deps, dir, note)));
  }
  return said;
}

/** Things put aside for one git call. */
export interface Aside {
  /** Notes the thing, then moves it away. Throws when it can't be moved (a file held open). */
  take(at: string, wrote: Record<string, string>): void;
  /** Puts everything back; says what stays aside. */
  back(): Promise<string[]>;
}

/** A place to put things aside in the repository of `folder`, whose top is `root`. */
export async function openAside(deps: GitEnv, folder: string, root: string): Promise<Aside> {
  const dir = path.join(await asideRoot(deps, folder), randomBytes(6).toString('hex'));
  const note: Note = {
    holder: { pid: process.pid, startedAt: ownStartTime() },
    root,
    items: [],
  };
  return {
    take(at, wrote) {
      const item: Item = {
        at,
        to: path.join(dir, String(note.items.length), path.basename(at)),
        wrote,
      };
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, NOTE),
        JSON.stringify({ ...note, items: [...note.items, item] }),
      );
      try {
        move(item.at, item.to);
      } catch (error) {
        try {
          rmdirSync(path.dirname(item.to));
        } catch {
          // It holds part of a copy across disks: kept.
        }
        throw error;
      }
      note.items.push(item);
    },
    back: () => (existsSync(dir) ? putBack(deps, dir, note) : Promise.resolve([])),
  };
}

/** Something of yours that git ignores, where a file is to be written. */
export interface InTheWay {
  /** It, inside the folder: the file itself, or a file or folder on its way. */
  at: string;
  folder: boolean;
  /** The ignored files and folders there. */
  ignored: string[];
}

/**
 * What git ignores and would delete or write over to make the file `name` in `root`: the file
 * itself, a folder of that name, or a file where one of its folders has to be.
 */
export async function ignoredInTheWay(
  deps: GitEnv,
  root: string,
  name: string,
): Promise<InTheWay | undefined> {
  const parts = name.split('/');
  for (let n = 1; n <= parts.length; n++) {
    const at = parts.slice(0, n).join('/');
    const stat = lstatSync(path.join(root, at), { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (n < parts.length && stat.isDirectory()) continue;
    const found = await gitOut(deps, root, [
      '--literal-pathspecs',
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '--',
      at,
    ]);
    const ignored = found.split('\0').filter(Boolean);
    return ignored.length === 0 ? undefined : { at, folder: stat.isDirectory(), ignored };
  }
  return undefined;
}

/** `your own .env stays as it is, the job's version of it was left out`, for one or more. */
export function keptWords(names: readonly string[]): string {
  const list =
    names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
  return names.length === 1
    ? `your own ${list} stays as it is, the job's version of it was left out`
    : `your own ${list} stay as they are, the job's versions of them were left out`;
}

/**
 * A fast-forward of the checkout in `root` from `old` to `made` that writes over nothing git
 * ignores: what is in the way is put aside, and put back over the new version. It fails when `main`
 * isn't checked out there any more, since git would move the branch that is, or isn't at `old`.
 */
export async function fastForward(
  deps: GitEnv,
  root: string,
  main: string,
  old: string,
  made: string,
): Promise<{ ff: Awaited<ReturnType<typeof git>>; kept: string[]; said: string[] }> {
  const said = await restoreAside(deps, root);
  const raw = await gitOut(deps, root, [
    'diff-tree',
    '-r',
    '-z',
    '--no-renames',
    '--raw',
    old,
    made,
  ]);
  const parts = raw.split('\0');
  const written = new Map<string, string>();
  const added: string[] = [];
  for (let n = 0; n + 1 < parts.length; n += 2) {
    const [was, is, , sha] = parts[n]!.slice(1).split(' ');
    if (is === '000000') continue;
    written.set(parts[n + 1]!, sha!);
    // A new file, or one that was a link or a repository before.
    if (was === '000000' || was!.slice(0, 2) !== is!.slice(0, 2)) added.push(parts[n + 1]!);
  }
  const wrote = Object.fromEntries(written);
  const found = new Map<string, InTheWay>();
  for (const name of added) {
    const one = await ignoredInTheWay(deps, root, name);
    if (one !== undefined) found.set(one.at, one);
  }
  const kept: string[] = [];
  const aside = await openAside(deps, root, root);
  let ff: Awaited<ReturnType<typeof git>>;
  try {
    for (const one of found.values()) {
      // A folder that also holds files of the project can't be moved as a whole.
      const tracked =
        one.folder &&
        (await gitOut(deps, root, ['--literal-pathspecs', 'ls-files', '--', one.at])) !== '';
      try {
        for (const at of tracked ? one.ignored.map((name) => name.replace(/\/$/, '')) : [one.at]) {
          aside.take(path.join(root, at), wrote);
        }
        if (!tracked) kept.push(one.folder ? `${one.at}/` : one.at);
      } catch {
        // It can't be moved (a file held open): git below refuses rather than write over it.
      }
    }
    const [head, tip] = [
      await git(deps, root, ['symbolic-ref', '--quiet', 'HEAD']),
      await git(deps, root, ['rev-parse', 'HEAD']),
    ];
    const moved =
      head.stdout.trim() !== `refs/heads/${main}`
        ? `it isn't on ${main} any more`
        : tip.stdout.trim() !== old
          ? `${main} moved meanwhile`
          : undefined;
    ff =
      moved === undefined
        ? await git(deps, root, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', made])
        : { ...head, code: 1, stderr: moved };
  } finally {
    said.push(...(await aside.back()));
  }
  return { ff, kept: ff.code === 0 ? kept.sort() : [], said };
}
