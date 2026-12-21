// Doctor's git section (FR-15.12, ADR-0013 §4; P08 point 0.8): whether git is found, which the
// `worktrees` ability needs; on Windows, whether `LongPathsEnabled` is on, and whether git's own
// `core.longpaths` is set for your calls (the harness sets it for its own calls and its runs, so
// your checkout's config is never changed). It changes nothing.
import { allowedEnvironment } from '../proc/env.js';
import { resolveProgram } from '../proc/resolve.js';
import { runProgram } from '../proc/run.js';
import { PRODUCT_NAME } from '../name.js';
import type { Finding } from './doctor.js';

export interface GitCheckDeps {
  platform?: NodeJS.Platform;
  /** `git --version`, or undefined when git isn't found. */
  version: () => Promise<string | undefined>;
  /** Windows' `LongPathsEnabled`; undefined when it can't be read. */
  longPaths?: () => Promise<boolean | undefined>;
  /** Your git's global `core.longpaths`, if set. */
  gitLongPaths?: () => Promise<string | undefined>;
}

const LONG_PATHS_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem';

/** The real checks, in the allow-listed part of `env` (the PATH runs get). */
export function realGitDeps(env: NodeJS.ProcessEnv, base: readonly string[]): GitCheckDeps {
  const allowed = allowedEnvironment(base, env);
  const run = async (command: string, args: string[]) => {
    const program = resolveProgram({ command }, allowed);
    if (!program) return undefined;
    const result = await runProgram({
      program: program.program,
      args: [...program.prefix, ...args],
      env: allowed,
      cwd: process.cwd(),
      timeoutMs: 15_000,
    });
    return result.code === 0 ? result.stdout.trim() : undefined;
  };
  return {
    version: () => run('git', ['--version']),
    longPaths: async () => {
      const out = await run('reg', ['query', LONG_PATHS_KEY, '/v', 'LongPathsEnabled']);
      const value =
        out === undefined
          ? undefined
          : /LongPathsEnabled\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out)?.[1];
      return value === undefined ? undefined : Number.parseInt(value, 16) !== 0;
    },
    gitLongPaths: () => run('git', ['config', '--global', '--get', 'core.longpaths']),
  };
}

export async function checkGit(deps: GitCheckDeps): Promise<Finding[]> {
  const findings: Finding[] = [];
  const add = (level: Finding['level'], message: string, fix?: string): void => {
    findings.push({ check: 'git', level, message, ...(fix ? { fix } : {}) });
  };
  const version = await deps.version();
  if (version === undefined) {
    add(
      'warning',
      "git isn't found on the PATH: tasks of persons with the worktrees ability can't start in a git project",
      'install git, or add its folder to the PATH',
    );
    return findings;
  }
  add('ok', `git: ${version}`);
  if ((deps.platform ?? process.platform) !== 'win32') return findings;
  if ((await deps.longPaths?.()) === false) {
    add(
      'warning',
      `Windows' LongPathsEnabled is off: a tool other than git may fail on a deep path in a worktree`,
      `turn it on as an administrator: Set-ItemProperty ${LONG_PATHS_KEY.replace('HKLM', 'HKLM:')} LongPathsEnabled 1`,
    );
  }
  if ((await deps.gitLongPaths?.()) !== 'true') {
    add(
      'warning',
      `git's core.longpaths isn't set: ${PRODUCT_NAME} sets it for its own git calls and its runs, but yours in a worktree may fail on a deep path`,
      'git config --global core.longpaths true',
    );
  }
  return findings;
}
