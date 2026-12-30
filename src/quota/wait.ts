// What a task in `waiting-quota` waits for (FR-13.12, FR-13.19; P10 point 0.9), as `status` and
// `task` show it: the pool and window it waits for and the pool's reset, or the `budget` that
// keeps it: "budget: <agent> at its share of <window>".
import { isCapped } from '../lanes/caps.js';
import {
  byItself,
  TIER_RANK,
  unusable,
  type Picked,
  type PickFacts,
  type PickRequest,
} from '../lanes/pick.js';
import { laneStateOf, type Ledger, type TaskRow } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { localMinute } from '../ui/ago.js';

/** A task no model can take because of a cap you set (P92 1.3). */
export interface CappedWait {
  /** `capped by you`, with what else stands in the way when something does. */
  why: string;
  /** The command that lifts the cap. */
  lift: string;
}

/** A task whose own model is capped and which has no model to take it now. */
export interface CapVerdict {
  /** Set when nothing comes back by itself, so only lifting the cap helps. */
  capped?: CappedWait;
  /** The other models that were tried and come back by themselves. */
  back: string[];
}

/**
 * Whether your cap is what keeps the task from a run: undefined when its own model isn't capped,
 * or some model can take it now.
 */
export function capVerdict(
  facts: PickFacts,
  request: PickRequest,
  picked: Picked,
): CapVerdict | undefined {
  const own = facts.lanes.lanes[request.lane];
  if (picked.lane !== null || !own || !isCapped(facts.lanes, request.lane)) return undefined;
  const back = picked.skipped
    .map((one) => one.lane)
    .filter((name) => name !== request.lane && comesBack(facts, request, name));
  if (back.length > 0) return { back };
  const lift = `${COMMAND} lane cap ${own.tool} all`;
  return { back, capped: { why: 'capped by you', lift } };
}

/** True when only quota is in the way of `name`: with that gone, it could take the run. */
function comesBack(facts: PickFacts, request: PickRequest, name: string): boolean {
  const states = new Map(facts.states);
  const row = states.get(name);
  if (row) {
    const freed = { ...row, quota: 'fine' as const, until: null };
    states.set(name, { ...freed, state: laneStateOf(freed) });
  }
  const open = { ...facts, states, pools: new Map() };
  const ranOn = facts.lanes.lanes[request.ranOn ?? request.lane];
  const tierCap = request.emptiest
    ? TIER_RANK.mid
    : request.low && ranOn
      ? TIER_RANK[ranOn.tier]
      : undefined;
  const cap = !request.emptiest && byItself(request) ? undefined : tierCap;
  const { review } = request;
  const reviews =
    review && !review.sameVendor && request.namedLane !== true
      ? [review, { ...review, sameVendor: true }]
      : [review];
  return reviews.some(
    (one) => !unusable(open, { ...request, low: false, needsRoom: false, review: one }, name, cap),
  );
}

/** What the wait's row keeps about the plan of `lane`: its pool, window and reset. */
export function planWait(facts: PickFacts, lane: string): Record<string, unknown> {
  const pool = facts.lanes.lanes[lane]?.pool;
  if (pool === undefined) return {};
  const state = facts.pools.get(pool);
  const windows = facts.windows.get(pool) ?? [];
  const window =
    windows.find((one) => one.used >= 1) ?? [...windows].sort((a, b) => b.used - a.used)[0];
  return {
    pool,
    ...(window ? { window: window.name } : {}),
    ...(state?.state === 'out' && state.until !== null ? { until: state.until } : {}),
  };
}

/** `pool chatgpt month is out until 14:00`: what keeps a model that comes back by itself. */
export function outText(
  wait: Record<string, unknown>,
  state: { state: string; until: string | null } | undefined,
  noSpare: boolean,
): string {
  const window = typeof wait.window === 'string' ? ` ${wait.window}` : '';
  const named = `pool ${String(wait.pool)}${window}`;
  if (state?.state === 'out') {
    const until = state.until === null ? '' : ` until ${localMinute(state.until)}`;
    return `${named} is out${until}`;
  }
  if (state?.state === 'probing') return `${named} is probing`;
  return noSpare ? `${named} has no spare quota` : `${named} is out of quota`;
}

/**
 * Set while `task` waits only because of your cap: nothing brings it back by itself. The wait's
 * row keeps it as `capped: { why, lift }`.
 */
export async function cappedWait(ledger: Ledger, task: TaskRow): Promise<CappedWait | undefined> {
  if (task.state !== 'waiting-quota' || task.lane === null) return undefined;
  const said = (await ledger.quotaWait(task.id))?.wait.capped as Partial<CappedWait> | undefined;
  if (typeof said?.why !== 'string' || typeof said.lift !== 'string') return undefined;
  if ((await ledger.laneStates()).get(task.lane)?.capped !== true) return undefined;
  return { why: said.why, lift: said.lift };
}

/** What `task` waits for while it's `waiting-quota`; undefined in any other state. */
export async function quotaWaitText(ledger: Ledger, task: TaskRow): Promise<string | undefined> {
  if (task.state !== 'waiting-quota') return undefined;
  const capped = await cappedWait(ledger, task);
  if (capped) return `${capped.why}; lift it: \`${capped.lift}\``;
  const found = await ledger.quotaWait(task.id);
  const wait = found?.wait ?? {};
  const text = (key: string): string | undefined =>
    typeof wait[key] === 'string' ? (wait[key] as string) : undefined;
  const pool = text('pool');
  const window = text('window');
  const budget = text('budget');
  if (budget !== undefined) {
    return `budget: ${budget} at its share of ${window ?? 'a window'}${pool ? ` of pool ${pool}` : ''}`;
  }
  if (pool === undefined) return found?.why ?? 'quota';
  const state = (await ledger.poolStates()).get(pool);
  const own = text('capped_own');
  if (own !== undefined && (await ledger.laneStates()).get(own)?.capped === true) {
    const noSpare = found?.why?.includes('no spare quota') === true;
    return `${own} is capped by you, and ${outText(wait, state, noSpare)}`;
  }
  const named = `pool ${pool}${window ? ` ${window}` : ''}`;
  if (state?.state === 'out') {
    return state.until === null ? `${named} out` : `${named} out until ${localMinute(state.until)}`;
  }
  if (state?.state === 'probing') return `${named} probing`;
  return found?.why?.includes('no spare quota') ? `${named}, no spare quota` : named;
}
