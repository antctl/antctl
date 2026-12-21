// Healing after an agent tool update (ADR-0017, FR-08.08, FR-08.18, FR-08.19; R02 B5): a run that
// ends with an adapter failure pauses every lane of its tool, since they share its adapter; a
// passing test task on any lane of the tool clears that pause on all of them, which are then what
// their other facts say (`ready`, or `out-of-quota` while the pool is out). A pause set with `lane
// pause` is a separate fact and stays until `lane resume`.
import { AppError } from '../errors.js';
import {
  LANE_STATE,
  lanePauses,
  type LaneStateChange,
  type LaneStateRow,
  type Ledger,
} from '../ledger/ledger.js';
import { readLanes } from './lanes-file.js';

/** The longest reason kept on a pause row; a tool's error output can be long. */
const MAX_WHY = 300;

/** The lanes of `lane`'s tool in lanes.toml, `lane` first; just it when lanes.toml can't be read. */
async function toolLanes(home: string, lane: string): Promise<string[]> {
  try {
    const { file } = await readLanes(home);
    const tool = file.lanes[lane]?.tool;
    if (tool === undefined) return [lane];
    return [
      lane,
      ...Object.entries(file.lanes)
        .filter(([name, one]) => name !== lane && one.tool === tool)
        .map(([name]) => name),
    ];
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return [lane];
  }
}

/**
 * Pauses every lane of `lane`'s tool after its run `run` ended with an adapter failure, recorded
 * as that, with the run (ADR-0017, FR-08.19); returns the lanes paused now.
 */
export async function pauseForAdapter(
  ledger: Ledger,
  home: string,
  lane: string,
  run: string,
  why: string,
): Promise<string[]> {
  const short = why.length > MAX_WHY ? `${why.slice(0, MAX_WHY)}…` : why;
  const rows = await ledger.setLaneStates(
    (await toolLanes(home, lane)).map((name) => ({
      lane: name,
      pause: 'adapter' as const,
      run,
      reason: `adapter failure in run ${run} on ${lane}: ${short}`,
    })),
  );
  return rows.map((row) => (row.body as { lane: string }).lane);
}

/**
 * True when `state` is paused only after an adapter failure: a pause a passing test task clears,
 * so the check may test the lane (FR-08.19). A lane you paused isn't, whatever else paused it.
 */
export async function pausedByAdapter(ledger: Ledger, state: LaneStateRow): Promise<boolean> {
  if (state.state !== 'paused') return false;
  const row = await ledger.row(state.historyId);
  const pauses = row?.type === LANE_STATE ? lanePauses(row) : state.pauses;
  return pauses.length === 1 && pauses[0] === 'adapter';
}

/**
 * Clears the adapter-failure pause of every lane of `tool`, after a test task on `tested` passed
 * (FR-08.19); returns the lanes turned back on. A lane you paused too stays paused.
 */
export async function clearAdapterPauses(
  ledger: Ledger,
  home: string,
  tool: string,
  tested: string,
): Promise<string[]> {
  let lanes: Record<string, { tool: string; pool: string }> = {};
  try {
    lanes = (await readLanes(home)).file.lanes;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
  }
  const states = await ledger.laneStates();
  const reason = `a test task passed on ${tested}`;
  const changes: LaneStateChange[] = [];
  for (const [name, lane] of Object.entries(lanes)) {
    if (lane.tool !== tool || !states.get(name)?.pauses.includes('adapter')) continue;
    changes.push({ lane: name, reason, clears: ['adapter'] });
  }
  const rows = await ledger.setLaneStates(changes);
  return rows
    .map((row) => row.body as { lane: string; state: string })
    .filter((body) => body.state !== 'paused')
    .map((body) => body.lane);
}
