// The environment of an agent process (ADR-0012 point 4, ADR-0020, FR-07.06): built from scratch
// every time. The base allow-list from your settings file (read from your environment), exactly the
// credentials the run was given (FR-07.06), the run's token, the harness's own variables, and the
// adapter's setting variables, which may never replace the harness's or carry a credential's
// variable. A credential's variable that's on the base list reaches the run only when the run was
// given that credential. On Windows, Node adds the
// variables libuv needs from its own environment to a child that lacks them, so each one that isn't
// allowed is set to an empty value and nothing slips in.
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors.js';
import { ENV_PREFIX, COLONY_ENV, OUTPUTS_ENV, PIPE_ENV, RUN_TOKEN_ENV, TASK_ENV } from '../name.js';
import { NO_PROMPT_ENV, allowedEnvironment } from '../proc/env.js';

/** What Node (libuv) copies into a Windows child's environment when it's missing there. */
export const WINDOWS_ADDED: readonly string[] = [
  'HOMEDRIVE',
  'HOMEPATH',
  'LOGONSERVER',
  'PATH',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
];

/** Where PowerShell keeps what it found out about its modules. */
const POWERSHELL_CACHE = 'PSModuleAnalysisCachePath';

export interface RunEnvironmentInput {
  /** The allow-list (`[runs] base_environment`). */
  base: readonly string[];
  /** Your environment, which the allowed variables are read from. */
  env: NodeJS.ProcessEnv;
  /** The turn's run token. */
  token: string;
  /** Your colony. */
  home: string;
  /** The local pipe serving the run's `antctl` calls. */
  pipe: string;
  /** A task's outputs folder (P11 point 0.8); none for a run without a task. */
  outputs?: string | undefined;
  /** The run's task id; none for a run without a task. */
  task?: string | undefined;
  /** The folder with the `antctl` launcher, put first on PATH. */
  bin: string;
  /** The adapter's own setting variables, plain values only. */
  adapter?: Record<string, string> | undefined;
  /** Programs the tool can't use as Microsoft Store apps (`TurnCommand.notFromStore`). */
  notFromStore?: readonly string[] | undefined;
  /**
   * Variables the harness sets for this run (P08 points 0.8–0.9): long paths for git in a worktree,
   * the shared dependency stores, the variables that turn background build servers off.
   */
  harness?: Record<string, string> | undefined;
  /** The credentials the run was given, by variable (P08 point 0.7). */
  credentials?: Record<string, string> | undefined;
  /** Every known credential's variable, given or not (ADR-0012 §4). */
  credentialNames?: readonly string[] | undefined;
  platform?: NodeJS.Platform;
}

/** The variable names only the harness sets. */
function reserved(name: string, windows: boolean): boolean {
  const upper = windows ? name.toUpperCase() : name;
  const prefix = windows ? ENV_PREFIX.toUpperCase() : ENV_PREFIX;
  return upper === 'PATH' || upper.startsWith(prefix);
}

/** Finds `name`'s key in `env`, without case on Windows. */
function keyOf(env: Record<string, string>, name: string, windows: boolean): string | undefined {
  if (name in env) return name;
  if (!windows) return undefined;
  const lower = name.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === lower);
}

/** `value` (a Windows PATH) without the Microsoft Store's folders that hold one of `programs`. */
function withoutStore(value: string, programs: readonly string[]): string {
  const holds = (dir: string, program: string): boolean => {
    try {
      // The Store's aliases can't be followed, so `existsSync` says they aren't there.
      lstatSync(path.join(dir, `${program}.exe`));
      return true;
    } catch {
      return false;
    }
  };
  return value
    .split(path.delimiter)
    .filter((entry) => {
      const dir = entry.replaceAll('"', '');
      const store = dir.split(/[\\/]/).some((part) => part.toLowerCase() === 'windowsapps');
      return !store || !programs.some((program) => holds(dir, program));
    })
    .join(path.delimiter);
}

/** The whole environment of an agent process; it gets nothing else. */
export function buildRunEnvironment(input: RunEnvironmentInput): Record<string, string> {
  const windows = (input.platform ?? process.platform) === 'win32';
  // Yours win: a variable you put on the list reaches the run as you set it.
  const out = { ...NO_PROMPT_ENV, ...allowedEnvironment(input.base, input.env) };
  const credentialName = (name: string): boolean =>
    (input.credentialNames ?? []).some((one) =>
      windows ? one.toUpperCase() === name.toUpperCase() : one === name,
    );
  for (const name of Object.keys(out)) {
    if (reserved(name, windows) && name.toUpperCase() !== 'PATH') delete out[name];
    else if (credentialName(name)) delete out[name];
  }
  for (const [name, value] of Object.entries(input.adapter ?? {})) {
    if (reserved(name, windows)) {
      throw new AppError(`the adapter tried to set ${name}, which only the harness sets`);
    }
    if (credentialName(name) || keyOf(input.credentials ?? {}, name, windows) !== undefined) {
      throw new AppError(`the adapter tried to set ${name}, a credential's variable`);
    }
    if (typeof value !== 'string') throw new AppError(`the adapter's ${name} isn't plain text`);
    const existing = keyOf(out, name, windows);
    if (existing !== undefined && existing !== name) delete out[existing];
    out[name] = value;
  }
  for (const [name, value] of Object.entries(input.harness ?? {})) {
    if (reserved(name, windows)) throw new AppError(`a run can't be given ${name}`);
    const existing = keyOf(out, name, windows);
    if (existing !== undefined) delete out[existing];
    out[name] = value;
  }
  for (const [name, value] of Object.entries(input.credentials ?? {})) {
    if (reserved(name, windows)) throw new AppError(`a credential can't be passed as ${name}`);
    const existing = keyOf(out, name, windows);
    if (existing !== undefined) delete out[existing];
    out[name] = value;
  }
  const pathKey = keyOf(out, 'PATH', windows) ?? 'PATH';
  const whole = out[pathKey];
  const rest =
    windows && whole && input.notFromStore ? withoutStore(whole, input.notFromStore) : whole;
  delete out[pathKey];
  out.PATH = rest ? `${input.bin}${path.delimiter}${rest}` : input.bin;
  out[RUN_TOKEN_ENV] = input.token;
  out[COLONY_ENV] = input.home;
  out[PIPE_ENV] = input.pipe;
  if (input.outputs !== undefined) out[OUTPUTS_ENV] = input.outputs;
  if (input.task) out[TASK_ENV] = input.task;
  if (windows) {
    for (const name of WINDOWS_ADDED) {
      if (keyOf(out, name, windows) === undefined) out[name] = '';
    }
    // Windows finds a user's local folder through USERPROFILE, not LOCALAPPDATA. In a home of the
    // tool's own it isn't there, and PowerShell then writes its cache into the project.
    const own = [input.adapter, input.harness].some(
      (one) => keyOf(one ?? {}, 'USERPROFILE', windows) !== undefined,
    );
    const home = own ? out[keyOf(out, 'USERPROFILE', windows)!]! : '';
    const cache = keyOf(out, POWERSHELL_CACHE, windows);
    // An empty one counts as none for PowerShell, and a path without its drive leads to the project.
    if (/^([a-z]:[\\/]|\\\\)/i.test(home) && (cache === undefined || out[cache] === '')) {
      if (cache !== undefined) delete out[cache];
      out[POWERSHELL_CACHE] = path.win32.join(
        home,
        ...['AppData', 'Local', 'Microsoft', 'Windows', 'PowerShell', 'ModuleAnalysisCache'],
      );
    }
  }
  return out;
}
