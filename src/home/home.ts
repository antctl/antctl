import { statSync } from 'node:fs';
import path from 'node:path';
import {
  COLONIES_FOLDER,
  COLONY_ENV,
  DEFAULT_COLONY,
  LEDGER_FILE,
  NEST_ENV,
  NEST_FOLDER,
  SETTINGS_FILE,
} from '../name.js';
import { envValue } from '../proc/env.js';
import { sameFolder } from '../files/folders.js';

export interface Home {
  /** Absolute path of the colony: one fleet with its own folder, ledger and daemon. */
  dir: string;
  /** Where the colony came from. */
  source: 'flag' | 'env' | 'default';
  /** The colony as it was named (`--colony` or the environment), a name or a path; none by default. */
  given?: string;
}

/** `~` or `~/…` as a path under your home folder; anything else as it is. */
function expandTilde(text: string, homedir: string): string {
  return text === '~' || /^~[\\/]/.test(text) ? path.join(homedir, text.slice(1)) : text;
}

/**
 * The nest: your per-user antctl folder, `~/.antctl` unless the nest variable names another
 * (ADR-0004). It holds the list of colonies you've opened and the colonies made by name.
 */
export function nestDir(
  env: NodeJS.ProcessEnv,
  homedir: string,
  cwd: string = process.cwd(),
): string {
  const given = envValue(env, NEST_ENV);
  if (given) return path.resolve(cwd, expandTilde(given, homedir));
  return path.join(homedir, NEST_FOLDER);
}

/**
 * True when `text` names a colony in the nest rather than a path: no path separator, not starting
 * with `.` or `~`, and not absolute.
 */
export function isColonyName(text: string): boolean {
  return (
    text !== '' &&
    !/[\\/]/.test(text) &&
    !text.startsWith('.') &&
    !text.startsWith('~') &&
    !path.isAbsolute(text) &&
    !path.win32.isAbsolute(text)
  );
}

/** The folder of the colony named `name` in the nest: `<nest>/colonies/<name>/`. */
export function namedColonyDir(nest: string, name: string): string {
  return path.join(nest, COLONIES_FOLDER, name);
}

/** A colony as you name it, a name in the nest or a path, as an absolute folder. */
export function colonyDir(
  text: string,
  options: { env: NodeJS.ProcessEnv; cwd: string; homedir: string },
): string {
  const trimmed = text.trim();
  if (isColonyName(trimmed)) {
    return namedColonyDir(nestDir(options.env, options.homedir, options.cwd), trimmed);
  }
  return path.resolve(options.cwd, expandTilde(trimmed, options.homedir));
}

/**
 * Finds the colony (ADR-0004, FR-15.02): `--colony`, then the colony variable, each a name in the
 * nest or a path, then the nest's `main` colony.
 */
export function resolveHome(options: {
  flag?: string | undefined;
  env: NodeJS.ProcessEnv;
  cwd: string;
  homedir: string;
}): Home {
  if (options.flag) {
    return { dir: colonyDir(options.flag, options), source: 'flag', given: options.flag };
  }
  const fromEnv = envValue(options.env, COLONY_ENV);
  if (fromEnv) return { dir: colonyDir(fromEnv, options), source: 'env', given: fromEnv };
  const nest = nestDir(options.env, options.homedir, options.cwd);
  return { dir: namedColonyDir(nest, DEFAULT_COLONY), source: 'default' };
}

/** The name of the colony in `dir` when it's one in the nest (`<nest>/colonies/<name>/`); else none. */
export function colonyName(dir: string, nest: string): string | undefined {
  const relative = path.relative(path.join(nest, COLONIES_FOLDER), dir);
  return relative !== '' && isColonyName(relative) ? relative : undefined;
}

/** A folder counts as set up once it has the global settings file that `init` creates (may change). */
export function homeIsSetUp(dir: string): boolean {
  return statSync(path.join(dir, SETTINGS_FILE), { throwIfNoEntry: false })?.isFile() ?? false;
}

/** The folder holding the ledger, its WAL files, backups and logs (ADR-0028, ADR-0029). */
export const LEDGER_DIR = 'ledger';

/** The ledger file of the folder `dir`. */
export function ledgerFile(dir: string): string {
  return path.join(dir, LEDGER_DIR, LEDGER_FILE);
}

/** True when `dir` is the nest's `main` colony, the one used when none is named. */
export function isMainColony(
  dir: string,
  io: { env: NodeJS.ProcessEnv; cwd: string; homedir: string },
): boolean {
  const main = namedColonyDir(nestDir(io.env, io.homedir, io.cwd), DEFAULT_COLONY);
  return sameFolder(main, dir);
}
