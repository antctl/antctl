// Which files a turn wrote (ADR-0029 point 3, P05 point 0.14): the paths its actions show, as the
// tool gave them, turned into paths in your colony, and whether a write covers a changed file.
import path from 'node:path';

/** Paths on Windows compare without case. */
const FOLD = process.platform === 'win32';

/**
 * `writes` (absolute, or relative to the turn's working folder `cwd`) as paths relative to your
 * folder `home`, with forward slashes, once each; a write outside your colony is left out, since
 * file history doesn't cover it.
 */
export function folderWrites(writes: readonly string[], cwd: string, home: string): string[] {
  const out = new Set<string>();
  for (const raw of writes) {
    let text = raw.trim().replace(/\\{2,}/g, '\\');
    if (text === '') continue;
    // A Git Bash path (`/c/Users/…`) on Windows.
    const drive = FOLD ? /^\/([a-zA-Z])(\/.*)?$/.exec(text) : null;
    if (drive) text = `${drive[1]}:${drive[2] ?? '/'}`;
    const relative = path.relative(home, path.resolve(cwd, text));
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    out.add(relative.split(path.sep).join('/'));
  }
  return [...out];
}

/** True when a write of `write` (a file, or a folder above it) covers `file`. */
export function coversFile(write: string, file: string): boolean {
  const a = FOLD ? write.toLowerCase() : write;
  const b = FOLD ? file.toLowerCase() : file;
  return a === b || b.startsWith(`${a.replace(/\/+$/, '')}/`);
}
