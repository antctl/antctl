// A lane's tier, set by you (FR-08.06): kept in lanes.toml as a recorded change, with the lane's
// `capped` fact moved to match its tool's cap. And what tiers keep from getting work: the ready
// lanes with no confirmed tier, and the plans work with no lane named never reaches (FR-13.21).
import { modelHint } from '../adapters/facts.js';
import { AppError, RefusedError } from '../errors.js';
import { editTomlFile } from '../files/toml-edit.js';
import { writeRecorded } from '../history/recorder.js';
import type { LaneStateRow, Ledger, RecordedFile } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { capAllows, capOf } from './caps.js';
import {
  LANES_FILE,
  TIERS,
  lanesPath,
  readLanes,
  type LanesFile,
  type Tier,
} from './lanes-file.js';

/** The tiers a person may give a lane. */
export type SetTier = Exclude<Tier, 'unconfirmed'>;
export const SET_TIERS = TIERS.filter((tier): tier is SetTier => tier !== 'unconfirmed');

export function isSetTier(text: string): text is SetTier {
  return (SET_TIERS as readonly string[]).includes(text);
}

export interface TierChange {
  lane: string;
  tier: SetTier;
  previous: Tier;
  /** True when its tool's cap keeps it from work now. */
  capped: boolean;
  recorded: RecordedFile[];
}

/** Sets `lane`'s tier (its full name). A run can't: which models get work is yours to say. */
export async function setLaneTier(
  ledger: Ledger,
  home: string,
  lane: string,
  tier: SetTier,
): Promise<TierChange> {
  if (ledger.verifiedCaller.kind === 'run') {
    throw new RefusedError("a run can't change a model's tier", {
      fix: `ask the owner to run \`${COMMAND} lane tier ${lane} ${tier}\``,
    });
  }
  const { file } = await readLanes(home);
  const entry = file.lanes[lane];
  if (!entry) {
    const hint = await modelHint(lane, Object.keys(file.lanes));
    throw new AppError(`there's no model named "${lane}" in ${LANES_FILE}`, {
      fix: `see the models with \`${COMMAND} status --lanes\`${hint}`,
    });
  }
  const recorded =
    entry.tier === tier
      ? []
      : await writeRecorded(ledger, home, async () => {
          await editTomlFile(lanesPath(home), [{ path: ['lanes', lane, 'tier'], value: tier }]);
          return [LANES_FILE];
        });
  const capped = !capAllows(capOf(file, entry.tool), tier);
  await ledger.setLaneStates([{ lane, capped, reason: `${COMMAND} lane tier ${lane} ${tier}` }]);
  return { lane, tier, previous: entry.tier, capped, recorded };
}

/** The ready lanes with no confirmed tier: they get work only when someone names them. */
export function lanesWithoutTier(
  lanes: LanesFile,
  states: ReadonlyMap<string, LaneStateRow>,
): string[] {
  return Object.entries(lanes.lanes)
    .filter(([name, lane]) => lane.tier === 'unconfirmed' && states.get(name)?.state === 'ready')
    .map(([name]) => name);
}

/** The plans with ready lanes, none of them cheap or mid: work with no lane named never uses them. */
export function unreachedPlans(
  lanes: LanesFile,
  states: ReadonlyMap<string, LaneStateRow>,
): { pool: string; lanes: string[] }[] {
  const byPool = new Map<string, string[]>();
  for (const [name, lane] of Object.entries(lanes.lanes)) {
    if (states.get(name)?.state !== 'ready') continue;
    byPool.set(lane.pool, [...(byPool.get(lane.pool) ?? []), name]);
  }
  return [...byPool]
    .filter(([, names]) =>
      names.every((name) => ['strong', 'unconfirmed'].includes(lanes.lanes[name]!.tier)),
    )
    .map(([pool, names]) => ({ pool, lanes: names }));
}
