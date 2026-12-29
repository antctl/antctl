// The harness's own git calls (ADR-0013 §4): git found on the PATH runs, never through a shell,
// with `-c core.longpaths=true` so a deep worktree works on Windows without changing your repo's
// config, its hooks turned off (the harness runs no command it didn't fix itself, ADR-0013 §6), and
// no prompt for a login, in the terminal or in a window.
import path from 'node:path';
import { AppError } from '../errors.js';
import { NO_PROMPT_ENV, allowedEnvironment } from '../proc/env.js';
import { resolveProgram } from '../proc/resolve.js';
import { runProgram, type RunResult } from '../proc/run.js';
import type { Settings } from '../settings/settings.js';

/** How long one of the harness's git calls may take; a fetch may take longer. */
export const GIT_TIMEOUT_MS = 60_000;

/** What a git call needs: the environment it runs in (the allow-listed part of yours). */
export interface GitEnv {
  env: Record<string, string>;
  /** A folder that holds no hooks, so the repo's own don't run for the harness's calls. */
  noHooks: string;
}

/** The variables that set `core.longpaths` for an agent's own git calls (ADR-0013 §4). */
export const LONG_PATHS_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.longpaths',
  GIT_CONFIG_VALUE_0: 'true',
};

/** Where git was found, by PATH: one process makes many git calls (P19 point 9). */
const found = new Map<string, ReturnType<typeof resolveProgram>>();
function gitProgram(env: Record<string, string>): ReturnType<typeof resolveProgram> {
  const key = env.PATH ?? env.Path ?? '';
  const kept = found.get(key);
  if (kept) return kept;
  const now = resolveProgram({ command: 'git' }, env);
  if (now) found.set(key, now);
  return now;
}

/** Runs `git <args>` in `cwd`; the result as it came, a non-zero exit included. */
export async function git(
  deps: GitEnv,
  cwd: string,
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal | undefined } = {},
): Promise<RunResult> {
  const program = gitProgram(deps.env);
  if (!program) {
    throw new AppError("git isn't found on the PATH", {
      fix: "install git, or put it on the PATH of your settings file's base_environment",
    });
  }
  return runProgram({
    program: program.program,
    args: [
      ...program.prefix,
      '-c',
      'core.longpaths=true',
      '-c',
      `core.hooksPath=${deps.noHooks}`,
      ...args,
    ],
    env: { ...deps.env, ...NO_PROMPT_ENV },
    cwd,
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

/**
 * `git fetch <args>`, once more when another fetch of the same repository got in its way: the
 * daemon polls it beside the runs it starts there.
 */
export async function gitFetch(
  deps: GitEnv,
  cwd: string,
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal | undefined } = {},
): Promise<RunResult> {
  const fetched = await git(deps, cwd, ['fetch', ...args], options);
  const held = /cannot lock ref|unable to update local ref|\.lock'|FETCH_HEAD/i;
  if (fetched.code === 0 || !held.test(fetched.stderr)) return fetched;
  return git(deps, cwd, ['fetch', ...args], options);
}

/** The first line git said about a failed call. */
export function gitWhy(result: RunResult): string {
  const text = (result.stderr.trim() || result.stdout.trim() || result.error) ?? '';
  return text.split(/\r?\n/)[0] || `git exited ${result.code ?? result.signal ?? '?'}`;
}

/** True when git failed because it had to ask for a login or an account, which it may not here. */
export function gitNeedsLogin(result: RunResult): boolean {
  return /interactivity has been disabled|prompts (have been )?disabled|could not read (Username|Password)/i.test(
    result.stderr,
  );
}

/** Runs `git <args>` and returns its trimmed stdout; a failure throws with what git said. */
export async function gitOut(
  deps: GitEnv,
  cwd: string,
  args: readonly string[],
  options: { timeoutMs?: number } = {},
): Promise<string> {
  const result = await git(deps, cwd, args, options);
  if (result.code !== 0) {
    throw new AppError(`git ${args.join(' ')} failed in ${cwd}: ${gitWhy(result)}`);
  }
  return result.stdout.trim();
}

/** True when `dir` is inside a git working tree. */
export async function isGitRepo(deps: GitEnv, dir: string): Promise<boolean> {
  try {
    return (await git(deps, dir, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() === 'true';
  } catch (error) {
    if (error instanceof AppError) return false;
    throw error;
  }
}

/** How the harness's own git calls run: in the allow-listed part of your environment. */
export function gitEnvOf(deps: {
  home: string;
  env: NodeJS.ProcessEnv;
  settings: Settings;
}): GitEnv {
  return {
    env: allowedEnvironment(deps.settings.runs.baseEnvironment, deps.env),
    noHooks: noHooksDir(deps.home),
  };
}

/** A folder with no hooks in it, under `home`: it's never made, so git finds none. */
export function noHooksDir(home: string): string {
  return path.join(home, 'work', '_no-hooks');
}
