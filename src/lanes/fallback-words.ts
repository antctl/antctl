// What takes over from a model, said the same way everywhere: `person show`, `flow explain`, the
// start of a flow, the Setup screen, and the line when it happens.
import type { Ledger } from '../ledger/ledger.js';
import { checkLane, type HeldLimit } from '../limits/check.js';
import { heldLimits } from '../limits/check-data.js';
import { readPlanStates } from '../quota/plan-words.js';
import type { Settings } from '../settings/settings.js';
import { planName } from '../setup/model-facts.js';
import { atText } from '../setup/starts.js';
import { bareName } from '../setup/words.js';
import { capAllows, capOf } from './caps.js';
import { agentFallback, anyVendorOf, askedOf, fallbackSaid, saidOf } from './fallback.js';
import type { LanesFile } from './lanes-file.js';
import { fallbackOrder, hasSpare, pickLane, readPickFacts, type PickFacts } from './pick.js';
import type { PickRequest } from './pick.js';

/** A model in short: `Opus`, `Opus 5.5`, `Gemini 4 Neon`. */
export const shortName = (model: string): string => bareName(model).replace(/^Claude /, '');

/** A plan in short: `Claude plan`, or the tool that gives another company's models. */
function planLabel(pool: string, lanes: LanesFile): string {
  const name = planName(pool, lanes);
  const by = name.split(', by ')[1];
  return by ?? `${name} plan`;
}

export type Asked = Pick<
  PickRequest,
  'lane' | 'fallbacks' | 'group' | 'none' | 'anyVendor' | 'level'
>;

/**
 * The models that take over from `asked.lane` once its plan is empty, in order: the named ones,
 * else the first equal one of each other plan; only those that could get work at all.
 */
export function takers(facts: PickFacts, asked: Asked, limits: readonly HeldLimit[]): string[] {
  const own = facts.lanes.lanes[asked.lane];
  const named = asked.fallbacks.length > 0;
  const plans = new Set<string>(own ? [own.pool] : []);
  const out: string[] = [];
  for (const name of fallbackOrder(facts, asked)) {
    const lane = facts.lanes.lanes[name];
    if (!lane || name === asked.lane) continue;
    // A model on the same plan is empty when it is.
    if (named && lane.pool === own?.pool) continue;
    if (!named) {
      const row = facts.states.get(name);
      if (plans.has(lane.pool) || row?.installed === false || (row?.pauses.length ?? 0) > 0) {
        continue;
      }
      if (!capAllows(capOf(facts.lanes, lane.tool), lane.tier)) continue;
      const allowed = checkLane({
        lane: name,
        vendor: lane.vendor,
        runBy: lane.run_by,
        assignee: limits,
        project: limits,
      });
      if (!allowed.allowed) continue;
      plans.add(lane.pool);
    }
    out.push(name);
  }
  return out;
}

/** `its limit allowed_lanes leaves out Gemini 4 Hydrogen, GPT-6 Luna`, when a limit is why nothing can take over. */
function limitWhy(
  facts: PickFacts,
  asked: Asked,
  limits: readonly HeldLimit[],
): string | undefined {
  const out = takers(facts, asked, []);
  if (out.length === 0) return undefined;
  const models = `leaves out ${out.map(shortName).join(', ')}`;
  const by = (key: string): boolean =>
    takers(
      facts,
      asked,
      limits.filter((one) => one.key === key),
    ).length === 0;
  if (by('allowed_lanes')) return `its limit allowed_lanes ${models}`;
  if (by('allowed_vendors')) return `its project's limit allowed_vendors ${models}`;
  return `its limits leave out ${out.map(shortName).join(', ')}`;
}

/** What follows `when its plan is empty: `. */
export function takersText(facts: PickFacts, asked: Asked, limits: readonly HeldLimit[]): string {
  if (asked.none === true) return 'it waits (fallback is "none")';
  const list = takers(facts, asked, limits).map((name) => {
    const lane = facts.lanes.lanes[name];
    return lane
      ? `${shortName(name)} (${planLabel(lane.pool, facts.lanes)})`
      : `${name} (not found)`;
  });
  if (list.length > 0) return list.join(', then ');
  if (asked.group !== undefined)
    return `it waits (no model of the group "${asked.group}" can take over)`;
  const samePlan = asked.fallbacks.every(
    (name) => facts.lanes.lanes[name]?.pool === facts.lanes.lanes[asked.lane]?.pool,
  );
  if (asked.fallbacks.length > 0 && samePlan) {
    return 'it waits (the models named for it are all on its own plan)';
  }
  if (asked.fallbacks.length > 0) return 'it waits (none of the named models can take over)';
  const limited = limitWhy(facts, asked, limits);
  return limited !== undefined
    ? `it waits (${limited})`
    : asked.anyVendor === false
      ? 'it waits (other companies are off, and its own has no equal model on another plan)'
      : 'it waits (no equal model on another plan)';
}

/** `Gemini 4 Neon; when its plan is empty: Opus (Claude plan), then Opus 5.5 (Antigravity)`. */
export function fallbackLine(facts: PickFacts, asked: Asked, limits: readonly HeldLimit[]): string {
  return `${shortName(asked.lane)}; when its plan is empty: ${takersText(facts, asked, limits)}`;
}

/** Who is asked about: an agent (`person:ana`), or a model used directly. */
export interface About {
  agent?: string | undefined;
  lane: string;
  project?: string | null | undefined;
  /** What the job or the step says itself (`fallback`). */
  said?: unknown;
}

/** What the picker would be asked for it, from its files and settings, with its limits. */
export async function askedFor(
  deps: { ledger: Ledger; home: string; settings: Settings },
  facts: PickFacts,
  about: About,
): Promise<{ asked: Asked; limits: HeldLimit[] }> {
  const own = await agentFallback(deps.home, about.agent);
  const said =
    saidOf(about.said) ??
    (await fallbackSaid(deps, {
      agent: about.agent,
      project: about.project,
      everywhere: deps.settings.runs.fallback,
    }));
  const limits = [
    ...(await heldLimits(deps.ledger, about.agent ?? 'bare')),
    ...(about.project ? await heldLimits(deps.ledger, `project:${about.project}`) : []),
  ];
  return {
    asked: {
      lane: about.lane,
      ...askedOf(said, facts.lanes),
      anyVendor: anyVendorOf(undefined, own.anyVendor, deps.settings.runs.fallbackAnyVendor),
      ...(own.tier === undefined ? {} : { level: own.tier }),
    },
    limits,
  };
}

/**
 * For the start of a flow: what each takes over, and a warning only for one that would really
 * wait, its plan being used up or nearly.
 */
export async function startLines(
  deps: { ledger: Ledger; home: string; settings: Settings },
  who: readonly (About & { name: string })[],
): Promise<{ lines: string[]; warnings: string[] }> {
  const facts = await readPickFacts(deps.ledger, deps.home);
  const plans = await readPlanStates(deps.ledger, facts.lanes);
  const lines: string[] = [];
  const warnings: string[] = [];
  for (const one of who) {
    const lane = facts.lanes.lanes[one.lane];
    if (!lane) continue;
    const { asked, limits } = await askedFor(deps, facts, one);
    lines.push(`${one.name}: ${fallbackLine(facts, asked, limits)}`);
    const out = facts.pools.get(lane.pool)?.state === 'out';
    if (!out && hasSpare(facts, lane.pool)) continue;
    const onOwnPlan = Object.keys(facts.lanes.lanes).filter(
      (name) => facts.lanes.lanes[name]!.pool === lane.pool,
    );
    const picked = pickLane(facts, {
      ...asked,
      effort: 'medium',
      low: false,
      assignee: limits,
      assigner: [],
      project: limits,
      abilities: [],
      abilityParts: new Map(),
      skip: onOwnPlan,
    });
    if (picked.lane !== null) continue;
    const why =
      asked.none === true
        ? 'its fallback is "none"'
        : asked.fallbacks.length > 0 || asked.group !== undefined
          ? 'none of the models named for it can take over'
          : 'no equal model is free';
    const plan = planName(lane.pool, facts.lanes);
    const used = Math.round(facts.percents?.get(lane.pool) ?? 0);
    const state = out ? (plans.get(lane.pool)?.state ?? 'used up') : `at ${used}%`;
    warnings.push(`${one.name} would wait: ${why} and ${plan} is ${state}`);
  }
  return { lines, warnings };
}

/** The one line when a job goes on with another model than its own. */
export function goesOnLine(
  facts: PickFacts,
  input: {
    who: string;
    own: string;
    lane: string;
    why: string;
    sameCompany?: boolean | undefined;
    /** It keeps a conversation, which starts fresh on another model. */
    conversation?: boolean | undefined;
  },
  now = new Date(),
): string {
  const own = facts.lanes.lanes[input.own];
  const pool = own === undefined ? undefined : facts.pools.get(own.pool);
  const reason =
    own !== undefined && pool?.state === 'out'
      ? `${planName(own.pool, facts.lanes)}'s plan is empty${pool.until ? ` until ${atText(pool.until, now)}` : ''}`
      : `${shortName(input.own)} can't be used (${input.why})`;
  const same = input.sameCompany === true ? ' (same company as the writer)' : '';
  const fresh = input.conversation
    ? '; its conversation starts fresh there, with what was done so far'
    : '';
  return `${input.who} goes on with ${shortName(input.lane)}${same}: ${reason}${fresh}`;
}
