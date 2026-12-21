// Where an agent tool's history is, as its adapter's `historySource` names it (ADR-0017, FR-08.26):
// `${VAR}` folders expanded from your environment, a `*` level matched against what's there, and
// the files in them listed by name to a depth. Only reads: nothing here writes, and links are never
// followed. Folders are compared the way the OS does: ignoring case on Windows and macOS, with
// either slash on Windows.
import { lstatSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { expand } from '../proc/resolve.js';

/** True when the OS compares paths ignoring case. */
export function caseless(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

/**
 * A folder as one key to compare by: a `file://` URI or a Windows long-path prefix taken off,
 * slashes made the OS's, `.` and `..` resolved, no trailing slash, and lower case where the OS
 * ignores case.
 */
export function folderKey(folder: string, platform: NodeJS.Platform = process.platform): string {
  const win = platform === 'win32';
  let text = folder.trim();
  if (/^file:\/\//i.test(text)) {
    text = decodeURIComponent(text.replace(/^file:\/\/(?:localhost)?/i, ''));
    // `file:///C:/x` is `C:/x`.
    if (/^\/[A-Za-z]:/.test(text)) text = text.slice(1);
  }
  if (win) text = text.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  const lib = win ? path.win32 : path.posix;
  let out = lib.normalize(win ? text.replace(/\//g, '\\') : text);
  const root = lib.parse(out).root;
  while (out.length > root.length && /[\\/]$/.test(out)) out = out.slice(0, -1);
  return caseless(platform) ? out.toLowerCase() : out;
}

/** True when `a` and `b` name the same folder. */
export function sameFolder(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return folderKey(a, platform) === folderKey(b, platform);
}

const isDir = (file: string): boolean => {
  try {
    return lstatSync(file).isDirectory();
  } catch {
    return false;
  }
};

/** A `*` level as a regular expression over a whole name. */
function wildcard(level: string, platform: NodeJS.Platform): RegExp {
  const source = level
    .split('*')
    .map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, caseless(platform) ? 'i' : '');
}

/**
 * The folders `template` names that exist: `${VAR}` from `env` (an unset one names none), each
 * level with a `*` matched against the folders there. Absolute only.
 */
export function placeFolders(
  template: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const expanded = expand(template, env);
  if (expanded === undefined || !path.isAbsolute(expanded)) return [];
  const root = path.parse(expanded).root;
  const levels = expanded
    .slice(root.length)
    .split(/[\\/]+/)
    .filter(Boolean);
  let found = [root];
  for (const level of levels) {
    const next: string[] = [];
    for (const dir of found) {
      if (!level.includes('*')) {
        next.push(path.join(dir, level));
        continue;
      }
      const match = wildcard(level, platform);
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names.sort()) {
        if (match.test(name)) next.push(path.join(dir, name));
      }
    }
    found = next;
  }
  return found.filter(isDir);
}

/** Every folder the templates name that exists, each once (by its key). */
export function placesOf(
  templates: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const template of templates) {
    for (const dir of placeFolders(template, env, platform)) {
      const key = folderKey(dir, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(dir);
    }
  }
  return out;
}

/** The first file the templates name that exists, `${VAR}` expanded. */
export function firstFile(
  templates: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  for (const template of templates) {
    const dir = placeFolders(path.dirname(template), env, platform);
    for (const folder of dir) {
      const file = path.join(folder, path.basename(template));
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // Not there.
      }
    }
  }
  return undefined;
}

/** A file found in a place, with what its listing says. */
export interface PlaceFile {
  path: string;
  bytes: number;
  /** Its last change: a session file's end. */
  mtimeMs: number;
  /** When it was made, where the OS keeps that; else its last change. */
  birthtimeMs: number;
}

/**
 * The files whose names match `name` in `dirs`, `depth` levels down at most (1: only the folders
 * themselves), in path order; links skipped.
 */
export function listFiles(dirs: readonly string[], name: RegExp, depth = 1): PlaceFile[] {
  const out: PlaceFile[] = [];
  const walk = (dir: string, level: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (level < depth) walk(full, level + 1);
      } else if (entry.isFile() && name.test(entry.name)) {
        try {
          const stat = statSync(full);
          out.push({
            path: full,
            bytes: stat.size,
            mtimeMs: stat.mtimeMs,
            birthtimeMs: stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs,
          });
        } catch {
          // Gone in between.
        }
      }
    }
  };
  for (const dir of dirs) walk(dir, 1);
  return out;
}
