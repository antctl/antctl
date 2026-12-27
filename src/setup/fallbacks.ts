// The model an agent or a job runs on, and what takes over when its plan is empty (P56), in the
// same words as everywhere. Pure: the facts are given.
import { askedOf, type Said } from '../lanes/fallback.js';
import { takersText } from '../lanes/fallback-words.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { LaneStateRow } from '../ledger/ledger.js';
import type { HeldLimit } from '../limits/check.js';
import { planShort, type PlanState } from '../quota/plan-words.js';
import type { SetupFact } from '../ui/setup/types.js';
import { modelWords } from './words.js';

export interface FallbackFacts {
  lanes: LanesFile;
  states: ReadonlyMap<string, LaneStateRow>;
  plans: ReadonlyMap<string, PlanState>;
  /** The model it runs on. */
  model: string;
  /** What is named to take over from it. */
  said?: Said | undefined;
  /** The groups of equal models you wrote. */
  similar?: Readonly<Record<string, readonly string[]>> | undefined;
  /** Another company's equal models may take over. */
  anyVendor: boolean;
  /** The limits that hold for it. */
  limits: readonly HeldLimit[];
}

/** One line for `Uses`, and one saying what takes over. */
export function modelLines(facts: FallbackFacts): SetupFact[] {
  const { lanes, model } = facts;
  const own = lanes.lanes[model];
  if (!own) return [{ label: 'Uses', value: `${model} (not found)`, bad: true }];
  const uses: SetupFact = {
    label: 'Uses',
    value: modelWords(model, lanes),
    side: planShort(facts.plans.get(own.pool)),
  };
  const asked = { lane: model, ...askedOf(facts.said, lanes), anyVendor: facts.anyVendor };
  const picks = {
    lanes,
    similar: facts.similar,
    states: facts.states,
    pools: new Map(),
    windows: new Map(),
  };
  const missing = asked.fallbacks.some((one) => lanes.lanes[one] === undefined);
  return [
    uses,
    {
      label: 'When its plan is empty',
      value: takersText(picks, asked, facts.limits),
      ...(missing ? { bad: true } : {}),
    },
  ];
}
