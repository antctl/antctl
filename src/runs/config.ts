// Fresh agent-tool config every turn (ADR-0020, FR-08.15): the adapter's config files are written
// into the task's folder, hashed, and checked again right before the start; a file changed in
// between refuses the turn. Paths are relative to the task's folder and can't leave it.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../errors.js';

/** A config file an adapter asks for. */
export interface ConfigFile {
  /** Relative to `runs/<task-id>/`, forward slashes. */
  path: string;
  content: string;
}

/** The files written for a turn, by absolute path, with the hash of what was written. */
export type WrittenConfig = Map<string, string>;

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** The absolute path of `relative` inside `dir`; refuses one that would leave it. */
export function insideDir(dir: string, relative: string): string {
  if (relative === '' || path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) {
    throw new AppError(`the config path ${JSON.stringify(relative)} must be relative`);
  }
  const abs = path.resolve(dir, relative);
  const rel = path.relative(dir, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new AppError(`the config path ${JSON.stringify(relative)} leaves the task's folder`);
  }
  return abs;
}

/** Writes `files` into `dir` and returns what was written, hashed. */
export async function writeConfig(
  dir: string,
  files: readonly ConfigFile[],
): Promise<WrittenConfig> {
  const written: WrittenConfig = new Map();
  for (const file of files) {
    const abs = insideDir(dir, file.path);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, file.content, 'utf8');
    written.set(abs, sha256(file.content));
  }
  return written;
}

/** The files whose content isn't what was written any more (gone counts as changed). */
export async function changedConfig(written: WrittenConfig): Promise<string[]> {
  const changed: string[] = [];
  for (const [file, hash] of written) {
    const now = await readFile(file).then(sha256, () => undefined);
    if (now !== hash) changed.push(file);
  }
  return changed;
}
