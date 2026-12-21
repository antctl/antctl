// Keeping lanes in step with the agent tools found (FR-08.07, FR-15.09, FR-15.10): adds a lane for
// each new model of a ready tool and fills in unconfirmed lanes in lanes.toml (a recorded change,
// ADR-0029), and sets each lane `ready` or `disabled` in the ledger, never touching a paused or
// out-of-quota lane. Run by doctor, init and switching a tool on.
import type { ToolReport } from '../adapters/detect.js';
import { AppError } from '../errors.js';
import { writeTextFile } from '../files/write.js';
import { readVersion, recordHeld } from '../history/recorder.js';
import {
  LEASES,
  type HistoryRow,
  type Ledger,
  type LaneStateChange,
  type RecordedFile,
} from '../ledger/ledger.js';
import {
  laneAdditions,
  stateChanges,
  unconfirmedFills,
  withAdditions,
  withEdits,
} from './apply.js';
import { isCapped } from './caps.js';
import { LANES_FILE, lanesPath, readLanes, type LanesFile } from './lanes-file.js';

export interface LaneUpkeep {
  /** Lanes filled in from their adapter's model table. */
  filled: string[];
  /** Lanes added for models a ready tool offers that lanes.toml didn't have (FR-08.07). */
  added: { tool: string; label: string; name: string }[];
  /** Lane-state rows written now. */
  changed: HistoryRow[];
  /** Lanes in lanes.toml by their state now; `unchecked` has none yet. */
  counts: Record<string, number>;
  /** Files recorded while doing it: changes made outside first, then lanes.toml. */
  recorded: RecordedFile[];
  /** Why lanes.toml couldn't be read; nothing was done then. */
  error?: AppError;
  /** Another process held file history, so filling in and adding waited for the next run. */
  busy?: boolean;
}

/**
 * Writes `text` to your colony's lanes.toml and records it as the ledger's caller, under the
 * file-history lease, after recording any change made outside since the ledger last looked. The
 * caller holds the lease.
 */
export async function writeLanesHeld(
  ledger: Ledger,
  home: string,
  text: string,
): Promise<RecordedFile[]> {
  const recorded = await recordHeld(ledger, home);
  await writeTextFile(lanesPath(home), text);
  const version = await readVersion(lanesPath(home));
  if (version) recorded.push(...(await ledger.recordFiles([{ path: LANES_FILE, ...version }])));
  return recorded;
}

/**
 * Adds, fills in and sets states for your colony's lanes from `reports`, as the ledger's caller.
 * With `only` (the tools of `reports` when not every tool was checked), other tools' lanes keep
 * their states.
 */
export async function upkeepLanes(
  ledger: Ledger,
  home: string,
  reports: readonly ToolReport[],
  options: { only?: readonly string[] } = {},
): Promise<LaneUpkeep> {
  const result: LaneUpkeep = { filled: [], added: [], changed: [], counts: {}, recorded: [] };
  let read;
  try {
    read = await readLanes(home);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    result.error = error;
    return result;
  }
  let { file } = read;
  if (unconfirmedFills(file, reports).length > 0 || laneAdditions(file, reports).lanes.length > 0) {
    const lease = await ledger.takeLease(LEASES.fileHistory);
    if (lease.taken) {
      try {
        // Read again under the lease: the file may have changed since.
        const fresh = await readLanes(home);
        const again = unconfirmedFills(fresh.file, reports);
        const additions = laneAdditions(fresh.file, reports);
        if (again.length > 0 || additions.lanes.length > 0) {
          const text = withAdditions(withEdits(fresh.text, again), additions);
          result.recorded = await writeLanesHeld(ledger, home, text);
          result.filled = [...new Set(again.map((edit) => edit.lane))];
          result.added = additions.lanes.map(({ tool, label, name }) => ({ tool, label, name }));
          file = (await readLanes(home)).file;
        }
      } finally {
        await ledger.releaseLease(LEASES.fileHistory);
      }
    } else {
      result.busy = true;
    }
  }
  const changes = stateChanges(file, reports).filter(
    (change) => !options.only || options.only.includes(file.lanes[change.lane]?.tool ?? ''),
  );
  result.changed = await ledger.setLaneStates(await withToolPauses(ledger, file, changes));
  const states = await ledger.laneStates();
  for (const name of Object.keys(file.lanes)) {
    const state = states.get(name)?.state ?? 'unchecked';
    result.counts[state] = (result.counts[state] ?? 0) + 1;
  }
  return result;
}

/** `20 ready, 2 disabled, 1 paused`, in a fixed order. */
export function countsText(counts: Record<string, number>): string {
  const order = ['ready', 'disabled', 'paused', 'capped', 'out-of-quota', 'unchecked'];
  return order
    .filter((state) => (counts[state] ?? 0) > 0)
    .map((state) => `${counts[state]} ${state}`)
    .join(', ');
}

/**
 * A lane new to the ledger whose tool has other lanes, all paused by you, starts paused too: the
 * one switch per tool stays off when more of its lanes are added later. Each lane's `capped` fact
 * follows its tool's cap in lanes.toml (FR-08.27), so a lane added later is capped too.
 */
export async function withToolPauses(
  ledger: Ledger,
  file: LanesFile,
  changes: LaneStateChange[],
): Promise<LaneStateChange[]> {
  const states = await ledger.laneStates();
  const allPaused = new Map<string, boolean>();
  for (const [name, lane] of Object.entries(file.lanes)) {
    const row = states.get(name);
    if (!row) continue;
    allPaused.set(lane.tool, (allPaused.get(lane.tool) ?? true) && row.pauses.includes('you'));
  }
  return changes.map((one) => {
    const lane = file.lanes[one.lane];
    const change = lane ? { ...one, capped: isCapped(file, one.lane) } : one;
    if (!lane || states.has(change.lane) || allPaused.get(lane.tool) !== true) return change;
    return { ...change, pause: 'you' };
  });
}
