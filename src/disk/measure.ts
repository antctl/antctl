// Measuring disk use (ADR-0013 §9, FR-06.08; P08 point 0.10): the folders a budget covers are walked
// with big-integer stats (NTFS file ids don't fit a JS number), a file with more than one hard link
// counted once per (device, file id) across the whole walk, and links (junctions included) never
// followed. The shared stores are walked first, so a worktree's hard links into a store count
// toward the store, which counts only toward the total. The totals per worktree and per browser
// copy are kept in bookkeeping and measured again at most hourly, or when the cleanup job freed
// room.
import { existsSync, type BigIntStats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Ledger } from '../ledger/ledger.js';
import { WORK_DIR, worktreeDir } from '../worktrees/worktrees.js';

/** Browser copies of tasks: `browser/_tmp/<task-id>/` (ADR-0016). */
export const BROWSER_COPIES = path.join('browser', '_tmp');

/** How often disk use is measured at most (ADR-0013 §9). */
export const MEASURE_EVERY_MS = 60 * 60_000;

/** The bookkeeping cursor the totals are kept in. */
const CURSOR = 'disk:measure';

/** Disk use as last measured, in bytes. */
export interface DiskUse {
  /** When it was measured (ms). */
  at: number;
  /** Each worktree's own bytes, by its path in your colony (`work/<project>/t/<id8>`). */
  worktrees: Record<string, number>;
  /** Each task's browser copy, by task id. */
  browser: Record<string, number>;
  /** The shared stores and folders (`work/<project>/_deps/`), counted only toward the total. */
  stores: number;
  /** Everything under `work/` and `browser/_tmp/`. */
  total: number;
}

/** Counts each file once: a hard-linked one by its (device, file id). */
class Walker {
  private readonly seen = new Set<string>();

  /** The bytes under `dir` not counted yet, skipping `skip` (absolute paths) and every link. */
  async walk(dir: string, skip: ReadonlySet<string> = new Set()): Promise<number> {
    let stats: BigIntStats;
    try {
      stats = await lstat(dir, { bigint: true });
    } catch {
      return 0;
    }
    return this.count(dir, stats, skip);
  }

  private async count(at: string, stats: BigIntStats, skip: ReadonlySet<string>): Promise<number> {
    if (stats.isSymbolicLink()) return 0;
    if (stats.isFile()) {
      if (stats.nlink > 1n) {
        const key = `${stats.dev}:${stats.ino}`;
        if (this.seen.has(key)) return 0;
        this.seen.add(key);
      }
      return Number(stats.size);
    }
    if (!stats.isDirectory()) return 0;
    let names: string[];
    try {
      names = await readdir(at);
    } catch {
      return 0;
    }
    let sum = 0;
    for (const name of names) {
      const child = path.join(at, name);
      if (skip.has(path.resolve(child).toLowerCase())) continue;
      let inner: BigIntStats;
      try {
        inner = await lstat(child, { bigint: true });
      } catch {
        continue;
      }
      sum += await this.count(child, inner, skip);
    }
    return sum;
  }
}

const key = (dir: string): string => path.resolve(dir).toLowerCase();

/** Each project's folder of shared stores under `work/`. */
async function storeDirs(home: string): Promise<string[]> {
  const work = path.join(home, WORK_DIR);
  if (!existsSync(work)) return [];
  const out: string[] = [];
  for (const entry of await readdir(work, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const deps = path.join(work, entry.name, '_deps');
    if (existsSync(deps)) out.push(deps);
  }
  return out;
}

/** Walks the folders now (ADR-0013 §9): stores first, then each worktree, then the rest. */
export async function measureNow(ledger: Ledger, home: string, now: number): Promise<DiskUse> {
  const walker = new Walker();
  const use: DiskUse = { at: now, worktrees: {}, browser: {}, stores: 0, total: 0 };
  const stores = await storeDirs(home);
  for (const dir of stores) use.stores += await walker.walk(dir);
  const done = new Set(stores.map(key));
  for (const row of await ledger.worktrees()) {
    const dir = worktreeDir(home, row.path);
    use.worktrees[row.path] = await walker.walk(dir);
    done.add(key(dir));
  }
  const copies = path.join(home, BROWSER_COPIES);
  if (existsSync(copies)) {
    for (const entry of await readdir(copies, { withFileTypes: true })) {
      if (entry.isDirectory())
        use.browser[entry.name] = await walker.walk(path.join(copies, entry.name));
    }
  }
  // Anything else under `work/` (a merge's temporary worktree, a folder git left) counts in total.
  const rest = await walker.walk(path.join(home, WORK_DIR), done);
  const sum = (table: Record<string, number>): number =>
    Object.values(table).reduce((a, b) => a + b, 0);
  use.total = use.stores + sum(use.worktrees) + sum(use.browser) + rest;
  return use;
}

/** The last measurement kept, if any. */
export async function keptUse(ledger: Ledger): Promise<DiskUse | undefined> {
  const saved = await ledger.cursor(CURSOR);
  if (saved === undefined) return undefined;
  try {
    const parsed = JSON.parse(saved) as Partial<DiskUse>;
    return typeof parsed.at === 'number' && typeof parsed.total === 'number'
      ? {
          at: parsed.at,
          worktrees: parsed.worktrees ?? {},
          browser: parsed.browser ?? {},
          stores: parsed.stores ?? 0,
          total: parsed.total,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Disk use: the kept measurement when it's under an hour old, else measured and kept now;
 * `fresh` measures now whatever its age.
 */
export async function diskUse(
  ledger: Ledger,
  home: string,
  options: { now?: number; fresh?: boolean } = {},
): Promise<DiskUse> {
  const now = options.now ?? Date.now();
  const kept = options.fresh ? undefined : await keptUse(ledger);
  if (kept && now - kept.at < MEASURE_EVERY_MS && now >= kept.at) {
    // A worktree or copy removed since (e.g. at its task's end) frees its room at once.
    const live = new Set((await ledger.worktrees()).map((row) => row.path));
    const gone = {
      worktrees: Object.keys(kept.worktrees).filter((rel) => !live.has(rel)),
      browser: Object.keys(kept.browser).filter(
        (task) => !existsSync(path.join(home, BROWSER_COPIES, task)),
      ),
      bytes: 0,
    };
    if (gone.worktrees.length + gone.browser.length === 0) return kept;
    await forgetRemoved(ledger, gone);
    return (await keptUse(ledger)) ?? kept;
  }
  const use = await measureNow(ledger, home, now);
  await ledger.setCursor(CURSOR, JSON.stringify(use));
  return use;
}

/** Takes what the cleanup job removed out of the kept measurement, so the room shows at once. */
export async function forgetRemoved(
  ledger: Ledger,
  removed: { worktrees: readonly string[]; browser: readonly string[]; bytes: number },
): Promise<void> {
  const kept = await keptUse(ledger);
  if (!kept) return;
  let freed = 0;
  for (const rel of removed.worktrees) {
    freed += kept.worktrees[rel] ?? 0;
    delete kept.worktrees[rel];
  }
  for (const task of removed.browser) {
    freed += kept.browser[task] ?? 0;
    delete kept.browser[task];
  }
  kept.total = Math.max(0, kept.total - freed - removed.bytes);
  await ledger.setCursor(CURSOR, JSON.stringify(kept));
}

/** A size in bytes for messages: `1.5 GB`, `20 MB`, `300 B`. */
export function sizeText(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
