// Live at once (FR-04.13, ADR-0010 point 3; P11 point 0.12): each daemon cycle compares the sizes
// and times of the files in the modification folders (your colony's and each project's `mods/`)
// with the last cycle's. On a change the daemon records the files, loads the parts again and starts
// a fresh modification host for new calls, while the old one finishes the calls it has in flight.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { KIND_FOLDERS } from './kinds.js';

/** Every file under `dir`, with its size and time, by its path. */
export function walk(dir: string, into: Map<string, string>): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(abs, into);
    } else if (entry.isFile()) {
      try {
        const stats = statSync(abs);
        into.set(abs, `${stats.size}:${stats.mtimeMs}`);
      } catch {
        // Gone between the listing and the look: the next cycle sees it.
      }
    }
  }
}

/** The modification folders' files as they are now: path → size and time. */
export function modFiles(home: string): Map<string, string> {
  const out = new Map<string, string>();
  const roots = Object.values(KIND_FOLDERS).map((folder) => path.join(home, folder));
  const projects = path.join(home, 'team', 'projects');
  try {
    for (const entry of readdirSync(projects, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(path.join(projects, entry.name, 'mods'));
    }
  } catch {
    // No projects yet.
  }
  for (const root of roots) walk(root, out);
  return out;
}

/** Remembers the modification folders from one look to the next. */
export class ModFolders {
  private last: Map<string, string> | undefined;

  constructor(private readonly home: string) {}

  /**
   * The files added, changed or removed since the last look (none at the first, which only
   * remembers them), as paths from your colony with forward slashes.
   */
  changed(): string[] {
    const now = modFiles(this.home);
    const before = this.last;
    this.last = now;
    if (!before) return [];
    const out = new Set<string>();
    for (const [file, stamp] of now) if (before.get(file) !== stamp) out.add(file);
    for (const file of before.keys()) if (!now.has(file)) out.add(file);
    return [...out].map((file) => path.relative(this.home, file).split(path.sep).join('/')).sort();
  }
}
