// The models an agent, a job or a flow's step uses and falls back to when its own can't be used,
// each with how much of its plan is used (P56): the ones it names, in their order, else the ones
// antctl takes by itself, worked out by the picker's own rule. Pure: the facts are given.
import type { LanesFile } from '../lanes/lanes-file.js';
import { fallbackOrder } from '../lanes/pick.js';
import type { LaneStateRow } from '../ledger/ledger.js';
import { checkLane, type HeldLimit } from '../limits/check.js';
import { COMMAND } from '../name.js';
import { planShort, type PlanState } from '../quota/plan-words.js';
import type { SetupFact } from '../ui/setup/types.js';
import { modelWords } from './words.js';

export interface FallbackFacts {
  lanes: LanesFile;
  states: ReadonlyMap<string, LaneStateRow>;
  plans: ReadonlyMap<string, PlanState>;
  /** The model it runs on. */
  model: string;
  /** The ones it names itself. */
  named: readonly string[];
  /** It may move to another vendor's models. */
  anyVendor: boolean;
  /** The limits that hold for it. */
  limits: readonly HeldLimit[];
}

/** One line for `Uses`, and one for each fallback under `Fallback`. */
export function modelLines(facts: FallbackFacts): SetupFact[] {
  const { lanes, model, named } = facts;
  const own = lanes.lanes[model];
  // That antctl picks them itself is said once, on the first.
  const line = (label: string, one: string, picked = false): SetupFact => {
    const lane = lanes.lanes[one];
    if (!lane) return { label, value: `${one} (not found)`, bad: true };
    const side = [
      one !== model && lane.pool === own?.pool
        ? 'same plan'
        : planShort(facts.plans.get(lane.pool)),
      picked ? `picked by ${COMMAND}` : '',
    ];
    return {
      label,
      value: modelWords(one, lanes),
      side: side.filter((part) => part !== '').join(' · '),
    };
  };
  const uses = line('Uses', model);
  if (!own) return [uses];
  const label = (at: number): string => (at === 0 ? 'Fallback' : '');
  if (named.length > 0) return [uses, ...named.map((one, at) => line(label(at), one))];
  const usable = fallbackOrder(
    { lanes },
    { lane: model, fallbacks: named, anyVendor: facts.anyVendor },
  ).filter((one) => {
    const { vendor } = lanes.lanes[one]!;
    return (
      modelWords(one, lanes) !== modelWords(model, lanes) &&
      facts.states.get(one)?.installed === true &&
      facts.states.get(one)?.pauses.length === 0 &&
      checkLane({ lane: one, vendor, assignee: facts.limits }).allowed
    );
  });
  // The first of each plan: once a plan is used up, none of its models helps.
  const first = new Map(usable.toReversed().map((one) => [lanes.lanes[one]!.pool, one]));
  const picks = usable.filter((one) => first.get(lanes.lanes[one]!.pool) === one);
  if (picks.length === 0) return [uses, { label: 'Fallback', value: 'no other model: it waits' }];
  return [uses, ...picks.map((one, at) => line(label(at), one, at === 0))];
}
