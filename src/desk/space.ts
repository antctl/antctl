// A main session's space (DESIGN A10, P12 point 0.4; ADR-0020): the folder `antctl desk`, `ask`
// or the console was run in. It's where the desk's tool works, what the desk's run records, and
// what the last desk session is kept by (with the lane) for `--continue`. One folder is one space
// however it was typed: the path is made absolute and, where the folder exists, its real path as
// the OS spells it (on Windows its case and backslashes, so `c:/dev/x` and `C:\Dev\X` are one).
import { realpathSync } from 'node:fs';
import path from 'node:path';

/** The space of `cwd`: its absolute, real path, spelled the same way each time. */
export function spaceOf(cwd: string, platform: NodeJS.Platform = process.platform): string {
  const absolute = platform === 'win32' ? path.win32.resolve(cwd) : path.posix.resolve(cwd);
  let real = absolute;
  try {
    real = realpathSync.native(absolute);
  } catch {
    // A folder that's gone keeps the path as given.
  }
  if (platform !== 'win32') return real;
  // Windows: backslashes, an upper-case drive letter, no trailing separator but the root's.
  const normal = path.win32.normalize(real).replace(/^[a-z]:/, (drive) => drive.toUpperCase());
  return normal.length > 3 ? normal.replace(/\\+$/, '') : normal;
}
