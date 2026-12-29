// Windows' own programs by their full path. Windows looks for a bare name in the folder a command
// works in before it looks on the PATH, so a file of that name in a project would run in its place.
import path from 'node:path';
import { envValue } from './env.js';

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
  const root = envValue(env, 'SystemRoot') ?? envValue(env, 'windir') ?? 'C:\\Windows';
  return path.join(root, 'System32', ...parts);
}
