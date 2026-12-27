// The files antctl itself copied into a copy of the project (the setup recipe's, P78 R9): noted in
// that copy's own git folder, so no commit antctl makes there takes them, and they aren't counted as
// work that would be lost with it.
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { COMMAND } from '../name.js';
import { git, type GitEnv } from './git.js';

export interface Copied {
  /** Where it went, from the copy's top, with `/`. */
  path: string;
  /** What was copied there was already there: a file the project tracks stays the project's. */
  same: boolean;
}

/** The note's file, in the git folder of the copy `dir`; none where there's no git folder. */
function noteFile(dir: string): string | undefined {
  const dot = path.join(dir, '.git');
  try {
    if (statSync(dot).isDirectory()) return path.join(dot, `${COMMAND}-copied.json`);
    const link = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'))?.[1];
    return link === undefined ? undefined : path.resolve(dir, link, `${COMMAND}-copied.json`);
  } catch {
    return undefined;
  }
}

const slashed = (to: string): string => path.posix.normalize(to.replaceAll('\\', '/'));

export function copiedIn(dir: string): Copied[] {
  const file = noteFile(dir);
  if (file === undefined) return [];
  try {
    const found: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(found) ? (found as Copied[]) : [];
  } catch {
    return [];
  }
}

function write(dir: string, list: readonly Copied[]): void {
  const file = noteFile(dir);
  if (file !== undefined) writeFileSync(file, JSON.stringify(list), 'utf8');
}

/** Notes that `to` in the copy `dir` is being copied in. An earlier note of it stands. */
export function noteCopied(dir: string, to: string, same: boolean): void {
  const list = copiedIn(dir);
  const name = slashed(to);
  if (!list.some((one) => one.path === name)) write(dir, [...list, { path: name, same }]);
}

/** The copy at `to` was taken away again. */
export function forgetCopied(dir: string, to: string): void {
  const list = copiedIn(dir);
  const name = slashed(to);
  if (list.some((one) => one.path === name))
    write(
      dir,
      list.filter((one) => one.path !== name),
    );
}

/** Those of the noted files that no commit takes: all but the project's own, copied onto itself. */
export async function heldBack(deps: GitEnv, dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const one of copiedIn(dir)) {
    const tracked = async (): Promise<boolean> =>
      (await git(deps, dir, ['cat-file', '-e', `HEAD:${one.path}`])).code === 0;
    if (!(one.same && (await tracked()))) out.push(one.path);
  }
  return out;
}
