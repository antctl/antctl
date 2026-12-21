// Pruning full logs (FR-12.08; P11 point 0.11): a run's full log (`full.jsonl` in
// `ledger/logs/<goal>/<run>/`) is kept `[logs] full_log_days` (30 by default); its action list
// (`actions.jsonl`) is always kept. Once a day the daemon deletes the full logs older than that,
// by when they were last written; with the daemon off, `doctor` says how much is due and `init`
// deletes them.
import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { LEDGER_DIR } from '../home/home.js';
import type { Ledger } from '../ledger/ledger.js';

const DAY_MS = 86_400_000;

/** The cursor holding when the daemon last pruned full logs (bookkeeping). */
export const PRUNE_CURSOR = 'logs.pruned';

/** Full logs older than the setting: their paths and their size in bytes. */
export interface DueLogs {
  files: string[];
  bytes: number;
}

/** Each run's `full.jsonl` under `ledger/logs/`, a goal's folder and its run folders deep. */
function fullLogs(home: string): string[] {
  const root = path.join(home, LEDGER_DIR, 'logs');
  const out: string[] = [];
  const dirs = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(dir, entry.name));
    } catch {
      return [];
    }
  };
  for (const goal of dirs(root)) {
    for (const run of dirs(goal)) out.push(path.join(run, 'full.jsonl'));
  }
  return out;
}

/** The full logs last written more than `days` days before `now` (ms). */
export function dueFullLogs(home: string, days: number, now: number = Date.now()): DueLogs {
  const before = now - days * DAY_MS;
  const due: DueLogs = { files: [], bytes: 0 };
  for (const file of fullLogs(home)) {
    let stats;
    try {
      stats = statSync(file);
    } catch {
      continue;
    }
    if (stats.mtimeMs >= before) continue;
    due.files.push(file);
    due.bytes += stats.size;
  }
  return due;
}

/** Deletes the full logs `dueFullLogs` finds; what it deleted. One it can't delete is left. */
export function pruneFullLogs(home: string, days: number, now: number = Date.now()): DueLogs {
  const due = dueFullLogs(home, days, now);
  const removed: DueLogs = { files: [], bytes: 0 };
  for (const file of due.files) {
    try {
      const size = statSync(file).size;
      rmSync(file, { force: true, maxRetries: 3, retryDelay: 100 });
      removed.files.push(file);
      removed.bytes += size;
    } catch {
      // Held by another program: the next day's pass tries again.
    }
  }
  return removed;
}

/**
 * The daemon's daily pass (FR-12.08): prunes once `DAY_MS` has passed since the last, remembered
 * in bookkeeping. Undefined when it isn't due.
 */
export async function dailyPrune(deps: {
  ledger: Ledger;
  home: string;
  days: number;
  clock?: () => number;
}): Promise<DueLogs | undefined> {
  const now = deps.clock?.() ?? Date.now();
  const last = Date.parse((await deps.ledger.cursor(PRUNE_CURSOR)) ?? '');
  if (Number.isFinite(last) && now - last < DAY_MS) return undefined;
  const removed = pruneFullLogs(deps.home, deps.days, now);
  await deps.ledger.setCursor(PRUNE_CURSOR, new Date(now).toISOString());
  return removed;
}

/** Bytes as people read them: `1.2 MB`. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
