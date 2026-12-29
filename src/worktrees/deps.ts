// A worktree made ready by the recipe (ADR-0013 §5–7, ADR-0012 §5; FR-06.06, FR-06.07, FR-06.10,
// FR-07.09; P08 point 0.9), before and after a run, with no command the harness didn't fix itself:
// - shared stores: each `[[deps]]` with a store gets `work/<project>/_deps/<tool>/` and the
//   variable pointing the tool at it in the run's environment, so every worktree's install links
//   from one store;
// - shared folders: a tool that can't share a store gets its folder linked (a junction on Windows)
//   from `work/<project>/_deps/<tool>-<lockfile hash>/` when that exists for the current lockfile;
//   after a run that ended with its report and made the folder, with no shared copy yet for the
//   lockfile as it is then, the folder moves there and is linked back, so a changed lockfile makes a
//   new shared copy; a folder a local file is copied into is never shared, as the file would be too;
// - copied files: each `[[copy]]` whose `kind = "file"` credential the run was given is copied in;
//   a copy left in a worktree whose run wasn't given it is removed;
// - build servers: `[servers] env` goes into the run's environment, and `[servers] stop` runs in
//   the worktree when the run ends, with no shell.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { resolveProgram } from '../proc/resolve.js';
import { runProgram } from '../proc/run.js';
import { WORK_DIR } from './worktrees.js';
import type { Dep, Recipe } from './recipe.js';
import { commandLine, recipePath } from './recipe.js';
import { forgetCopied, noteCopied } from './copied.js';

/** The folder of shared stores and folders of a project: `work/<project>/_deps/`. */
export function depsDir(home: string, project: string): string {
  return path.join(home, WORK_DIR, project, '_deps');
}

export interface DepsInput {
  home: string;
  project: string;
  /** The project's own folder, which a copy's \`from\` and a relative source are read against. */
  repo: string;
  /** The worktree's folder. */
  worktree: string;
  recipe: Recipe;
  /** The tools' store variables (the \`dependency-stores\` ability's table). */
  table: ReadonlyMap<string, string>;
  /** The file credentials the run was given: name and source. */
  given: readonly { name: string; source: string }[];
  /** Every file credential's source, given or not, by name: a copy left behind is found by it. */
  sources: ReadonlyMap<string, string>;
}

/** A shared folder of the run, to settle after it. */
interface SharedFolder {
  tool: string;
  /** The folder in the worktree. */
  target: string;
  lockfile: string;
  /** Where the project's shared folders are. */
  deps: string;
}

export interface PreparedDeps {
  /** The run's store and build-server variables. */
  env: Record<string, string>;
  /** What the run is told: what's shared, copied, or couldn't be. */
  lines: string[];
  folders: SharedFolder[];
}

/** True when `file` is a link (a symbolic link or a junction). */
function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Links `target` to the folder `shared`: a junction on Windows, which needs no rights. */
function linkFolder(shared: string, target: string): void {
  mkdirSync(path.dirname(target), { recursive: true });
  symlinkSync(shared, target, process.platform === 'win32' ? 'junction' : 'dir');
}

const same = (a: string, b: string): boolean =>
  process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

/** A file credential's source as a path: a relative one is in the project's folder. */
export function sourcePath(repo: string, source: string): string {
  return path.resolve(repo, source);
}

/** The run's stores, shared folders and copies, set up before it starts. */
export function prepareDeps(input: DepsInput): PreparedDeps {
  const out: PreparedDeps = { env: {}, lines: [], folders: [] };
  const deps = depsDir(input.home, input.project);
  for (const dep of input.recipe.deps ?? []) {
    if (dep.folder !== undefined) {
      const folder = sharedFolder(input, dep, deps);
      if (typeof folder === 'string') out.lines.push(folder);
      else out.folders.push(folder);
      continue;
    }
    const variable = dep.store_env ?? input.table.get(dep.tool);
    if (variable === undefined) {
      out.lines.push(
        `${recipePath(input.project)} names ${dep.tool} with no store_env, and the dependency-stores table doesn't know it: add its store_env, or a folder with its lockfile`,
      );
      continue;
    }
    const store = path.join(deps, dep.tool);
    mkdirSync(store, { recursive: true });
    out.env[variable] = store;
    out.lines.push(`${dep.tool}'s shared store is ${store} (${variable}); install with it.`);
  }
  for (const [name, value] of Object.entries(input.recipe.servers?.env ?? {})) {
    out.env[name] = value;
  }
  out.lines.push(...copyFiles(input));
  return out;
}

/** The shared copy of a tool's folder for the lockfile as it is now. */
function sharedCopy(tool: string, lockfile: string, deps: string): string {
  const hash = createHash('sha256').update(readFileSync(lockfile)).digest('hex').slice(0, 12);
  return path.join(deps, `${tool}-${hash}`);
}

/** One shared folder before the run: linked when a copy exists for the lockfile, or why not. */
function sharedFolder(input: DepsInput, dep: Dep, deps: string): SharedFolder | string {
  const lockfile = path.join(input.worktree, dep.lockfile!);
  if (!existsSync(lockfile)) {
    return `${dep.folder} isn't shared: its lockfile ${dep.lockfile} isn't in the worktree`;
  }
  const shared = sharedCopy(dep.tool, lockfile, deps);
  const target = path.join(input.worktree, dep.folder!);
  // The next copies would get the file, also for an agent that wasn't given it.
  const holds = input.recipe.copy?.find(
    (copy) => path.relative(dep.folder!, copy.to).split(path.sep)[0] !== '..',
  );
  if (holds !== undefined) {
    if (isLink(target)) unlinkSync(target);
    return `${dep.folder} isn't shared: ${holds.to} is copied into it`;
  }
  // A link to the copy of another lockfile goes: the run installs afresh.
  if (isLink(target) && !same(path.resolve(path.dirname(target), readlinkSync(target)), shared)) {
    unlinkSync(target);
  }
  if (!existsSync(target) && existsSync(shared)) linkFolder(shared, target);
  return { tool: dep.tool, target, lockfile, deps };
}

/** The first part of the path `to` in `worktree` that is a link, from the worktree's top. */
function linkOnTheWay(worktree: string, to: string): string | undefined {
  const parts = path.normalize(to).split(path.sep);
  return parts
    .map((_, at) => path.join(...parts.slice(0, at + 1)))
    .find((part) => isLink(path.join(worktree, part)));
}

/** The recipe's copies: in for a run given the file, out when a copy of it was left behind. */
function copyFiles(input: DepsInput): string[] {
  const lines: string[] = [];
  for (const copy of input.recipe.copy ?? []) {
    const to = path.join(input.worktree, copy.to);
    const given = input.given.find((one) => one.name === copy.credential);
    const known = input.sources.get(copy.credential);
    const source = known === undefined ? undefined : sourcePath(input.repo, known);
    // A copy goes to the very file the recipe names, the one no commit takes: never through a link,
    // which could lead to a file that is committed, or out of the worktree.
    const link = linkOnTheWay(input.worktree, copy.to);
    if (link !== undefined) {
      if (given) {
        lines.push(
          `${copy.to} isn't copied: ${link.replaceAll('\\', '/')} is a link in this project, and a local file isn't copied through one. If you need the file, say so in your report.`,
        );
      }
      continue;
    }
    if (
      copy.from !== undefined &&
      source !== undefined &&
      !same(sourcePath(input.repo, copy.from), source)
    ) {
      lines.push(
        `${copy.to} isn't copied: its from (${copy.from}) isn't credential ${copy.credential}'s source in credentials.toml`,
      );
      continue;
    }
    if (given && source !== undefined) {
      if (!existsSync(source)) {
        lines.push(
          `${copy.to} isn't copied: credential ${copy.credential}'s file ${source} isn't there`,
        );
        continue;
      }
      mkdirSync(path.dirname(to), { recursive: true });
      // Noted before it is there: no commit antctl makes takes it.
      noteCopied(
        input.worktree,
        copy.to,
        existsSync(to) && readFileSync(to).equals(readFileSync(source)),
      );
      copyFileSync(source, to);
      lines.push(
        `${copy.to} is a copy of a local file you were given (${copy.credential}); never commit it.`,
      );
      continue;
    }
    // Not given: a copy an earlier run left here goes.
    if (source !== undefined && existsSync(to) && existsSync(source)) {
      if (readFileSync(to).equals(readFileSync(source))) {
        rmSync(to, { force: true });
        forgetCopied(input.worktree, copy.to);
      }
    }
  }
  return lines;
}

/**
 * After the run: a shared folder it made, with no shared copy yet for the lockfile it left, moves
 * there and is linked back. Not after a run that didn't end with its report (`reported`): it may
 * have been cut off in the middle of an install. Returns a line for each that couldn't.
 */
export function settleDeps(prepared: PreparedDeps, reported: boolean): string[] {
  const lines: string[] = [];
  if (!reported) return lines;
  for (const folder of prepared.folders) {
    if (isLink(folder.target) || !existsSync(folder.target) || !existsSync(folder.lockfile))
      continue;
    try {
      const shared = sharedCopy(folder.tool, folder.lockfile, folder.deps);
      if (existsSync(shared)) continue;
      mkdirSync(folder.deps, { recursive: true });
      renameSync(folder.target, shared);
      linkFolder(shared, folder.target);
    } catch (error) {
      lines.push(
        `${folder.tool}'s folder wasn't shared: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return lines;
}

/** What \`[servers] stop\` did. */
export interface ServersStopped {
  command: string;
  exit: number | null;
  why?: string;
}

/**
 * Runs \`[servers] stop\` in the worktree as the run ends (ADR-0013 §7): the recipe's argument
 * array, never through a shell, in the run's environment.
 */
export async function stopServers(
  stop: readonly string[],
  cwd: string,
  env: Record<string, string>,
): Promise<ServersStopped> {
  const command = commandLine(stop);
  // A name is found on the PATH; a full path is taken as it is.
  const first = stop[0]!;
  const program = resolveProgram(
    { command: first, ...(path.isAbsolute(first) ? { paths: [first] } : {}) },
    env,
  );
  if (!program) return { command, exit: null, why: `${stop[0]} isn't found on the PATH` };
  const result = await runProgram({
    program: program.program,
    args: [...program.prefix, ...stop.slice(1)],
    env,
    cwd,
    timeoutMs: 60_000,
  });
  return {
    command,
    exit: result.code,
    ...(result.code === 0
      ? {}
      : { why: (result.error ?? result.stderr.trim().split(/\r?\n/)[0]) || `exit ${result.code}` }),
  };
}

/**
 * Unlinks the links in a worktree's top levels (the shared folders' junctions), so removing it
 * never reaches into a shared copy.
 */
export function unlinkShared(dir: string, depth = 3): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === '.git') continue;
    const file = path.join(dir, name);
    if (isLink(file)) {
      unlinkSync(file);
      continue;
    }
    if (depth > 1) {
      try {
        if (lstatSync(file).isDirectory()) unlinkShared(file, depth - 1);
      } catch {
        // A file that went meanwhile is nothing to unlink.
      }
    }
  }
}
