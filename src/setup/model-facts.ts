// Who uses which model, by the plan that pays for it (P56, screen 8): the plans' usage as `status`
// works it out, and who names each model. Pure: the facts are given.
import type { LaneStateRow } from '../ledger/ledger.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { WindowState } from '../quota/windows.js';
import type { Piece, SetupModels, SetupPlan } from '../ui/setup/types.js';
import { atText, weekdayText } from './starts.js';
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
function planName(pool: string, lanes: LanesFile): string {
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

const PERIODS: readonly [string, string][] = [
  ['5h', '5 hours'],
  ['daily', 'day'],
  ['weekly', 'week'],
  ['monthly', 'month'],
];

/** How much of a plan is used: one share per length of window, the fullest one of each. */
function usageWords(windows: readonly WindowState[], now: Date): { state: string; resets: string } {
  const known = windows.filter((window) => window.known);
  const parts: string[] = [];
  let resets = '';
  for (const [period, word] of PERIODS) {
    const same = known.filter((window) => window.period === period);
    if (same.length === 0) continue;
    parts.push(`${word} ${Math.round(Math.max(...same.map((window) => window.used)) * 100)}%`);
    const at = Math.max(...same.map((window) => window.resetsAt ?? 0));
    if (at > now.getTime()) {
      const iso = new Date(at).toISOString();
      resets = `resets ${period === '5h' ? atText(iso, now) : weekdayText(new Date(at))}`;
    }
  }
  return { state: parts.join(' · ') || 'how much is used isn’t known yet', resets };
}

export interface ModelFacts {
  lanes: LanesFile;
  states: ReadonlyMap<string, LaneStateRow>;
  /** The windows of each plan. */
  windows: ReadonlyMap<string, readonly WindowState[]>;
  /** The plans that are used up, with when they are expected back. */
  out: ReadonlyMap<string, string | undefined>;
  uses: readonly ModelUse[];
  now: Date;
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
  const { lanes, states, now } = facts;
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
    const rows = own.map((model) => states.get(model));
    const every = (test: (row: LaneStateRow) => boolean): boolean =>
      rows.length > 0 && rows.every((row) => row !== undefined && test(row));
    let { state, resets } = usageWords(facts.windows.get(pool) ?? [], now);
    let bad = true;
    if (every((row) => row.pauses.length > 0)) [state, resets] = ['off (paused)', ''];
    else if (every((row) => row.installed === false)) {
      [state, resets] = ['not ready: its tool isn’t installed or logged in', ''];
    } else if (facts.out.has(pool)) {
      const until = facts.out.get(pool);
      state = `used up${until === undefined ? '' : ` until ${atText(until, now)}`}`;
      resets = '';
    } else bad = false;
    return { name, state, resets, bad, models, users: models.length };
  });
  // The plans in use first, in the file's order.
  plans.sort((a, b) => Number(b.users > 0) - Number(a.users > 0));
  return { plans: plans.map(({ users: _users, ...plan }) => plan), unused };
}
