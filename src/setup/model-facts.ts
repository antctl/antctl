// Who uses which model, by the plan that pays for it (P56, screen 8): the plans' usage as `status`
// works it out, and who names each model. Pure: the facts are given.
import type { LanesFile } from '../lanes/lanes-file.js';
import type { PlanState } from '../quota/plan-words.js';
import type { Piece, SetupModels, SetupPlan } from '../ui/setup/types.js';
import { modelWords, ownTool, toolName } from './words.js';

/** Who names a model: as its first choice, or to fall back to. */
export interface ModelUse {
  model: string;
  who: Piece;
  first: boolean;
}

const VENDORS: Readonly<Record<string, string>> = {
  anthropic: 'Claude',
  openai: 'ChatGPT',
  google: 'Gemini',
};

/** A plan as people call it: `Claude`; `Claude, by Antigravity` when another tool gives it. */
export function planName(pool: string, lanes: LanesFile): string {
  const own = Object.values(lanes.lanes).filter((lane) => lane.pool === pool);
  const tools = [...new Set(own.map((lane) => lane.tool))];
  if (tools.length !== 1) return pool;
  const vendors = [...new Set(own.map((lane) => lane.vendor))];
  const names = vendors.map((vendor) => VENDORS[vendor]);
  if (names.some((name) => name === undefined)) return toolName(tools[0]!);
  const said = names.join(' and ');
  return vendors.every((vendor) => ownTool(vendor) === tools[0])
    ? said
    : `${said}, by ${toolName(tools[0]!)}`;
}

export interface ModelFacts {
  lanes: LanesFile;
  plans: ReadonlyMap<string, PlanState>;
  uses: readonly ModelUse[];
}

/** `helper, manager; coder falls back to it`, each name a link. */
function usersOf(uses: readonly ModelUse[]): Piece[] {
  const said = (list: readonly ModelUse[]): Piece[] =>
    list.flatMap((use, i) => [...(i > 0 ? [{ t: ', ' }] : []), use.who]);
  const first = uses.filter((use) => use.first);
  const seen = new Set(first.map((use) => use.who.to ?? use.who.t));
  const others = uses.filter((use) => !use.first && !seen.has(use.who.to ?? use.who.t));
  const one = others.length === 1;
  return [
    ...(first.length > 0 ? said(first) : [{ t: 'nobody first' }]),
    ...(others.length > 0
      ? [{ t: '; ' }, ...said(others), { t: ` ${one ? 'falls' : 'fall'} back to it` }]
      : []),
  ];
}

/** Every plan with its used models, and the models nobody uses. */
export function modelFacts(facts: ModelFacts): SetupModels {
  const { lanes } = facts;
  const pools = [...new Set(Object.values(lanes.lanes).map((lane) => lane.pool))];
  const unused: SetupModels['unused'] = [];
  const plans = pools.map((pool): SetupPlan & { users: number } => {
    const name = planName(pool, lanes);
    const own = Object.keys(lanes.lanes).filter((model) => lanes.lanes[model]!.pool === pool);
    const models: SetupPlan['models'] = [];
    for (const model of own) {
      const uses = facts.uses.filter((use) => use.model === model);
      // Under `Claude` a model is `Opus`, not `Claude Opus` once more.
      const words = modelWords(model, lanes).replace(/ by [A-Z].*$/, '');
      const short = words.replace(
        new RegExp(`^${VENDORS[lanes.lanes[model]!.vendor] ?? '\\0'} `),
        '',
      );
      if (uses.length > 0) models.push({ name: short, users: usersOf(uses) });
      else unused.push({ name: words, plan: name });
    }
    const { state, resets, bad } = facts.plans.get(pool)!;
    return { name, state, resets, bad, models, users: models.length };
  });
  // The plans in use first, in the file's order.
  plans.sort((a, b) => Number(b.users > 0) - Number(a.users > 0));
  return { plans: plans.map(({ users: _users, ...plan }) => plan), unused };
}
