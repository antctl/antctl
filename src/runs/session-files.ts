// A run's files in an agent tool's own folder (ADR-0020, ADR-0030): found by the session id in
// their names, in folders the adapter names, a few levels deep at most. The harness reads them
// after a turn (Codex's session file) and deletes them when the task is final; it never touches a
// file whose name doesn't hold the session id, and removes a folder only when nothing but empty
// folders is left in it.
import { readdirSync, rmSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expand } from '../proc/resolve.js';
import { folderKey, sameFolder } from '../files/folders.js';

export interface SessionFilesSpec {
  dir: string;
  depth?: number | undefined;
  removeEmpty?: boolean | undefined;
  /** For a limit check (P32): read the newest this many files, whatever their names. */
  newest?: number | undefined;
}

/** A session id safe to match file names with: long enough, and only name characters. */
export function matchableSession(session: string | undefined): session is string {
  return session !== undefined && /^[A-Za-z0-9_.-]{8,}$/.test(session);
}

interface Found {
  /** The file or folder named after the session. */
  file: string;
  /** The folder the adapter named, which itself is never removed. */
  root: string;
  removeEmpty: boolean;
}

/** Each named folder expanded once (`${VAR}` from `env`); unset variables drop the folder. */
function roots(specs: readonly SessionFilesSpec[], env: NodeJS.ProcessEnv): SessionFilesSpec[] {
  const seen = new Set<string>();
  const out: SessionFilesSpec[] = [];
  for (const spec of specs) {
    const dir = expand(spec.dir, env);
    if (dir === undefined || !path.isAbsolute(dir)) continue;
    const key = folderKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...spec, dir });
  }
  return out;
}

/** Files and folders whose names hold `session`, under the named folders. */
export function findSessionFiles(
  specs: readonly SessionFilesSpec[],
  session: string | undefined,
  env: NodeJS.ProcessEnv,
): Found[] {
  if (!matchableSession(session)) return [];
  const found: Found[] = [];
  for (const spec of roots(specs, env)) {
    const walk = (dir: string, level: number): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.name.includes(session)) {
          found.push({ file: full, root: spec.dir, removeEmpty: spec.removeEmpty === true });
        } else if (entry.isDirectory() && level < (spec.depth ?? 1)) {
          walk(full, level + 1);
        }
      }
    };
    walk(spec.dir, 1);
  }
  return found;
}

/** How many files a limit check looks at before it picks the newest by time. */
const NEWEST_CANDIDATES = 24;

/**
 * The newest files under the folders that name `newest` (P32): a limit check reads the tool's own
 * session records, yours too, whatever the session. Folders and file names sort by date in the
 * tools that write them, so the walk goes from the last name down and stops once it has enough
 * files to pick from; the picked files are the latest by modification time, newest first.
 */
export function findNewestFiles(
  specs: readonly SessionFilesSpec[],
  env: NodeJS.ProcessEnv,
): Found[] {
  const found: Found[] = [];
  for (const spec of roots(specs, env)) {
    if (spec.newest === undefined) continue;
    const candidates: { file: string; time: number }[] = [];
    const walk = (dir: string, level: number): void => {
      if (candidates.length >= NEWEST_CANDIDATES) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (level < (spec.depth ?? 1)) walk(full, level + 1);
        } else if (entry.isFile()) {
          try {
            candidates.push({ file: full, time: statSync(full).mtimeMs });
          } catch {
            // Gone in between.
          }
        }
      }
    };
    walk(spec.dir, 1);
    candidates.sort((a, b) => b.time - a.time);
    for (const one of candidates.slice(0, spec.newest)) {
      found.push({ file: one.file, root: spec.dir, removeEmpty: false });
    }
  }
  return found;
}

/** The text of each session file found (folders skipped), up to `max` bytes each. */
export async function readSessionFiles(
  found: readonly Found[],
  max = 8 * 1024 * 1024,
): Promise<{ path: string; content: string }[]> {
  const out: { path: string; content: string }[] = [];
  for (const { file } of found) {
    try {
      if (!statSync(file).isFile()) continue;
      const content = await readFile(file, 'utf8');
      out.push({ path: file, content: content.length > max ? content.slice(-max) : content });
    } catch {
      // Gone in between.
    }
  }
  return out;
}

/** True when `dir` holds nothing but (nested) empty folders. */
function onlyEmptyFolders(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).every(
      (entry) => entry.isDirectory() && onlyEmptyFolders(path.join(dir, entry.name)),
    );
  } catch {
    return false;
  }
}

/** Deletes what was found; returns the paths removed. */
export function removeSessionFiles(found: readonly Found[]): string[] {
  const removed: string[] = [];
  for (const { file, root, removeEmpty } of found) {
    rmSync(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    removed.push(file);
    const parent = path.dirname(file);
    if (removeEmpty && !sameFolder(parent, root) && onlyEmptyFolders(parent)) {
      rmSync(parent, { recursive: true, force: true });
      removed.push(parent);
    }
  }
  return removed;
}
