// Whether your cap is what keeps a task from a run (P92 1.3). It needs the whole choice of a model, so it is
// apart from `wait.ts`, which `status`, `task` and `wait` read.
import { isCapped } from '../lanes/caps.js';
import {
  byItself,
  TIER_RANK,
  unusable,
  type Picked,
  type PickFacts,
  type PickRequest,
} from '../lanes/pick.js';
import { laneStateOf } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import type { CappedWait } from './wait.js';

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
