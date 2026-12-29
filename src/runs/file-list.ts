// The project's files for a run whose tool can only open files it's told of (P55): Antigravity's
// `read` level has no way to list a folder or search it, so without this it reads nothing.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { git, type GitEnv } from '../worktrees/git.js';

/** The most files listed; the rest is counted. */
const MOST = 400;
/** Folders nobody wrote, in a folder without git. */
const LEFT_OUT = new Set(['node_modules', '.git', 'dist', 'build', '.venv', '__pycache__']);

/** Every file under `dir`, relative to it, up to a little more than `MOST`. */
function walk(dir: string): string[] {
  const out: string[] = [];
  const queue = [''];
  while (queue.length > 0 && out.length <= MOST) {
    const at = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(path.join(dir, at), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const one = at === '' ? entry.name : `${at}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!LEFT_OUT.has(entry.name)) queue.push(one);
      } else if (entry.isFile()) out.push(one);
    }
  }
  return out;
}

/** A line for each folder with its files, so a folder's name is said once; the top one first. */
function byFolder(files: readonly string[]): string[] {
  const folders = new Map<string, string[]>();
  for (const file of files) {
    const at = file.lastIndexOf('/') + 1;
    const folder = file.slice(0, at);
    folders.set(folder, [...(folders.get(folder) ?? []), file.slice(at)]);
  }
  return [...folders]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([folder, names]) => `- ${folder === '' ? '(top)' : folder}: ${names.join(', ')}`);
}

/** The files of `dir` as prompt lines: git's list where there is one, else the folder's. */
export async function fileListLines(env: GitEnv, dir: string): Promise<string[]> {
  const listed = await git(env, dir, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
  ]).catch(() => undefined);
  const files =
    listed?.code === 0 ? listed.stdout.split(/\r?\n/).filter((one) => one !== '') : walk(dir);
  if (files.length === 0) return [];
  return [
    'You can open files and not list or search a folder, so these are the files there, a line for each folder:',
    '',
    ...byFolder(files.slice(0, MOST)),
    ...(files.length > MOST ? [`- and ${files.length - MOST} more`] : []),
  ];
}
