// The environment the harness gives the processes it starts (ADR-0012, ADR-0020): only the
// allow-listed variables, read from yours. Names are matched without case on Windows, where
// variable names don't have one.
import path from 'node:path';

/**
 * Nobody watches what antctl starts, so git may not ask for a login or an account there: not in the
 * terminal, and not in a window of Git Credential Manager. A saved login works as before.
 */
export const NO_PROMPT_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: '0',
};

/** The value of `name` in `env`; case-insensitive on Windows. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (process.platform !== 'win32') return undefined;
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((k) => k.toLowerCase() === lower);
  return key === undefined ? undefined : env[key];
}

/** The allow-listed variables that are set in `env`, under the names the list gives them. */
export function allowedEnvironment(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = envValue(env, name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

// Windows' own programs by their full path. Windows looks for a bare name in the folder a command
// works in before it looks on the PATH, so a file of that name in a project would run in its place.
const IN_SYSTEM32: Record<string, readonly string[]> = {
  'powershell.exe': ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
  'taskkill.exe': ['taskkill.exe'],
  'clip.exe': ['clip.exe'],
  'cmd.exe': ['cmd.exe'],
  'reg.exe': ['reg.exe'],
};

/** `name`'s full path when it is one of Windows' own programs antctl uses; else `name` as it is. */
export function systemProgram(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const parts = process.platform === 'win32' ? IN_SYSTEM32[name] : undefined;
  if (parts === undefined) return name;
  // Only a full path: an empty or a relative one would lead back to the folder it works in.
  const root =
    [envValue(env, 'SystemRoot'), envValue(env, 'windir')].find((one) =>
      /^[a-z]:[\\/]/i.test(one ?? ''),
    ) ?? 'C:\\Windows';
  return path.join(root, 'System32', ...parts);
}
