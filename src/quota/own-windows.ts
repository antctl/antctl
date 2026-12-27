// A quota window belongs to one pool. A tool with several pools reports all their windows at once,
// and its adapter says on each whose it is (`pool`): a window of another pool is never counted on
// this one. An earlier lanes.toml and ledger may hold such a window (learned while the tool had one
// pool only), which is taken out once a report tells, and you're told.
import { AppError } from '../errors.js';
import type { ReportedWindow } from '../adapters/contract.js';
import { readLanes, lanesPath, type LanesFile } from '../lanes/lanes-file.js';
import { writeLanesHeld } from '../lanes/upkeep.js';
import { scanTomlLines, pathKey } from '../files/toml-lines.js';
import { DAEMON_EVENTS, LEASES, type Ledger } from '../ledger/ledger.js';

/** The pools lanes bill to. */
function poolsUsed(lanes: LanesFile): Set<string> {
  return new Set(Object.values(lanes.lanes).map((lane) => lane.pool));
}

/**
 * The windows of `windows` that may count on `pool`: not one its adapter gives another pool that
 * lanes use (a pool you renamed or merged in lanes.toml is told by its windows' names, as before).
 */
export function ownWindows(
  lanes: LanesFile,
  pool: string,
  windows: readonly ReportedWindow[],
): ReportedWindow[] {
  const used = poolsUsed(lanes);
  return windows.filter(
    (window) => window.pool === undefined || window.pool === pool || !used.has(window.pool),
  );
}

/** `text` without the pool's window tables at `indexes`, each with the empty line before it. */
function withoutWindows(text: string, pool: string, indexes: readonly number[]): string {
  const { tables } = scanTomlLines(text);
  const lines = text.split('\n');
  for (const index of [...indexes].sort((a, b) => b - a)) {
    const table = tables.get(pathKey(['pools', pool, 'windows', String(index)]));
    if (!table) continue;
    let from = table.headerLine - 1;
    if (from > 0 && lines[from - 1]!.trim() === '') from--;
    lines.splice(from, table.lastLine - from);
  }
  return lines.join('\n');
}

/** What was taken out of a pool: windows that are another's. */
export interface Disowned {
  pool: string;
  windows: string[];
}

/**
 * Takes out of `tool`'s pools, in lanes.toml and in the ledger's numbers, each window `windows` (a
 * report of that tool, or its adapter's pools) gives to another of them, and says so once. As the
 * harness.
 */
export async function repairWindows(
  deps: { ledger: Ledger; home: string },
  tool: string,
  windows: readonly { name?: string | undefined; pool?: string | undefined }[],
): Promise<Disowned[]> {
  const { ledger, home } = deps;
  if (!windows.some((window) => window.pool !== undefined)) return [];
  const wrong = async (): Promise<
    { lanes: LanesFile; text: string; found: (Disowned & { indexes: number[] })[] } | undefined
  > => {
    let read;
    try {
      read = await readLanes(home);
    } catch (error) {
      if (error instanceof AppError) return undefined;
      throw error;
    }
    const used = poolsUsed(read.file);
    const owners = new Map<string, Set<string>>();
    for (const window of windows) {
      if (window.name === undefined || window.pool === undefined || !used.has(window.pool))
        continue;
      owners.set(window.name, (owners.get(window.name) ?? new Set()).add(window.pool));
    }
    const pools = new Set(
      Object.values(read.file.lanes)
        .filter((lane) => lane.tool === tool)
        .map((lane) => lane.pool),
    );
    const stored = await ledger.poolWindows();
    const found: (Disowned & { indexes: number[] })[] = [];
    for (const pool of pools) {
      const foreign = (name: string | undefined): boolean =>
        name !== undefined && owners.has(name) && !owners.get(name)!.has(pool);
      const indexes: number[] = [];
      const names = new Set<string>();
      for (const [index, window] of (read.file.pools[pool]?.windows ?? []).entries()) {
        if (!foreign(window.name)) continue;
        indexes.push(index);
        names.add(window.name!);
      }
      for (const window of stored.get(pool) ?? []) {
        if (foreign(window.name)) names.add(window.name);
      }
      if (names.size > 0) found.push({ pool, windows: [...names].sort(), indexes });
    }
    return { lanes: read.file, text: read.text, found };
  };
  if (!(await wrong())?.found.length) return [];
  const lease = await ledger.takeLease(LEASES.fileHistory);
  // Another process is recording files: the next report tries again.
  if (!lease.taken) return [];
  try {
    const again = await wrong();
    if (!again?.found.length) return [];
    let text = again.text;
    for (const one of again.found) text = withoutWindows(text, one.pool, one.indexes);
    if (text !== again.text) await writeLanesHeld(ledger, home, text);
    for (const one of again.found) await ledger.disownWindows(one.pool, one.windows);
    const what = again.found
      .map((one) => `${one.windows.join(', ')} from pool ${one.pool}`)
      .join('; ');
    await ledger.recordDaemon(
      DAEMON_EVENTS.alert,
      {
        why: `took limit windows that belong to another plan out of ${lanesPath(home)} and the counts: ${what}; they counted against the wrong plan`,
      },
      'alert',
    );
    return again.found.map(({ pool, windows: names }) => ({ pool, windows: names }));
  } finally {
    await ledger.releaseLease(LEASES.fileHistory);
  }
}
