// The lane picker: the lane a task's run uses now. First the task's own lane, then what takes over:
// the models or the group named for it, or, with nothing named, the equal models of `similar.ts`
// (`fallback.ts` says which holds). A lane the task can't use is skipped, never refused: one above
// its tool's cap (even the task's own), one that isn't `ready`, whose pool is out or is
// `probing` with its one run going, outside the agent's or the assigner's `allowed_lanes` or the
// project's `allowed_vendors`, lacking an ability the agent needs, unable to run the effort
// within `max_effort`, or, for `low` work, without spare quota. It doesn't choose for anyone:
// every lane it may return is one the task's agent and assigner may use.
import { effortOfTask } from '../agents/effort.js';
import { abilityProblem } from '../agents/load.js';
import { parseAgentRef } from '../agents/names.js';
import { parsePersonToml, settingsPath } from '../agents/files.js';
import { readTextFile } from '../files/text.js';
import {
  flowOfAssigner,
  type LaneStateRow,
  type Ledger,
  type PoolStateRow,
  type PoolWindowRow,
  type TaskRow,
} from '../ledger/ledger.js';
import type { EndReason } from '../ledger/states.js';
import { checkEffort, checkLane, type HeldLimit } from '../limits/check.js';
import { heldLimits } from '../limits/check-data.js';
import type { PartsLoader, Resolution } from '../mods/loader.js';
import { readPoolViews, type PoolView } from '../quota/windows.js';
import type { Effort } from './effort.js';
import { COMMAND } from '../name.js';
import { capAllows, capOf, capWhy } from './caps.js';
import {
  agentFallback,
  ANY_VENDOR_HINT,
  anyVendorOf,
  askedOf,
  fallbackSaid,
  type FallbackValue,
} from './fallback.js';
import { groupOrder, groupsOf, similarGroups } from './similar.js';
import { loadSettings } from '../settings/settings.js';
import {
  DEFAULT_SPARE_THRESHOLD,
  readLanes,
  type Lane,
  type LanesFile,
  type Tier,
} from './lanes-file.js';
import { existsSync } from 'node:fs';
import path from 'node:path';

/** What the picker reads: lanes.toml, each lane's state, and each pool's state and windows. */
export interface PickFacts {
  lanes: LanesFile;
  states: ReadonlyMap<string, LaneStateRow>;
  pools: ReadonlyMap<string, PoolStateRow>;
  windows: ReadonlyMap<string, readonly PoolWindowRow[]>;
  /** Each adapter's kinds of need, by tool (FR-08.16, P08 point 0.4); none checks no kinds. */
  supports?: ReadonlyMap<string, readonly string[]> | undefined;
  /**
   * Each pool's percentage now, its windows' shares moved on by antctl's usage since their
   * reports (P10 point 0.2); without it, the shares last reported.
   */
  percents?: ReadonlyMap<string, number> | undefined;
  /** Whether each pool has spare quota now, and when what is left of it expires (P55). */
  spare?: ReadonlyMap<string, Pick<PoolView, 'spare' | 'expiring'>> | undefined;
  /** The pools that are out only for runs that may not spend money. */
  paidPools?: ReadonlySet<string> | undefined;
  /** Why each lane whose tool is logged out gets no work. */
  loggedOut?: ReadonlyMap<string, string> | undefined;
  /** The groups of equal models you wrote (`[similar]` in antctl.toml). */
  similar?: Readonly<Record<string, readonly string[]>> | undefined;
}

export async function readPickFacts(
  ledger: Ledger,
  home: string,
  supports?: ReadonlyMap<string, readonly string[]>,
  now = Date.now(),
): Promise<PickFacts> {
  const lanes = (await readLanes(home)).file;
  const views = await readPoolViews(ledger, lanes, now);
  return {
    supports,
    lanes,
    states: await ledger.laneStates(),
    pools: await ledger.poolStates(),
    windows: await ledger.poolWindows(),
    percents: new Map([...views].map(([pool, view]) => [pool, view.percent])),
    spare: views,
    loggedOut: await (await import('./logged-out.js')).loggedOutLanes(ledger),
    paidPools: await (
      await import('../quota/paid.js')
    ).paidPools(ledger, await ledger.poolStates()),
    similar: (await loadSettings(home)).settings.similar,
  };
}

export interface PickRequest {
  /** The task's own lane, tried first. */
  lane: string;
  /** The lane its last run ran on, for `low` work's tier; the task's lane when none ran. */
  ranOn?: string | undefined;
  effort: Effort;
  /** It may go on for money once a plan is used up (`paid_use`). */
  paidUse?: boolean | undefined;
  /** It never starts on a used-up plan, its own model's neither: it waits (`needs_room`). */
  needsRoom?: boolean | undefined;
  /** `low` work (the goal's priority): spare quota only, never a higher tier (FR-09.16). */
  low: boolean;
  /** A backlog job with no model named (P55): any cheap or mid lane, the emptiest plan first. */
  emptiest?: boolean | undefined;
  /** The models named to take over, in order; empty when none are. */
  fallbacks: readonly string[];
  /** The group named to take over. */
  group?: string | undefined;
  /** `fallback = "none"`: it waits for its own plan. */
  none?: boolean | undefined;
  /** The job's or agent's tier, which says the group when its model is in several. */
  level?: string | undefined;
  /** Another company's equal models may take over; true when not given. */
  anyVendor?: boolean | undefined;
  /** A review's model was named when it was given out, so its company is never replaced. */
  namedLane?: boolean | undefined;
  assignee: readonly HeldLimit[];
  assigner: readonly HeldLimit[];
  project: readonly HeldLimit[];
  abilities: readonly string[];
  abilityParts: ReadonlyMap<string, Resolution>;
  /** Lanes not to try (e.g. the pool or tool a run just failed on). */
  skip?: readonly string[] | undefined;
  /** A review's author (ADR-0015, P08 point 0.14): lanes it may not move to. */
  review?: ReviewAuthor | undefined;
}

/**
 * Who wrote the work a review task reviews (ADR-0015 point 2): the vendors and models of every run
 * of the reviewed task. A review by another vendor never moves to an author's vendor; one recorded
 * `same_vendor` never moves to an author's own model.
 */
export interface ReviewAuthor {
  task: string;
  vendors: readonly string[];
  models: readonly string[];
  sameVendor: boolean;
}

export type Picked =
  | {
      lane: string;
      why: string;
      probe: boolean;
      /** The lanes tried before it, each with why it was skipped (FR-13.10). */
      skipped: { lane: string; why: string }[];
      /** A look that was to come from another company goes to the writer's. */
      sameCompany?: boolean;
    }
  | {
      lane: null;
      why: string;
      /** A lane would do once its pool's probe run ends: the task waits `queued`. */
      busy: boolean;
      skipped: { lane: string; why: string }[];
    };

export const TIER_RANK: Readonly<Record<Tier, number>> = {
  cheap: 0,
  mid: 1,
  strong: 2,
  unconfirmed: -1,
};

/** Named lanes, the cheapest tier first and one without a tier last; else in the order given. */
export function cheapestFirst(lanes: readonly [string, Lane][]): [string, Lane][] {
  const rank = ({ tier }: Lane): number => (tier === 'unconfirmed' ? Infinity : TIER_RANK[tier]);
  return [...lanes].sort(([, a], [, b]) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
}

/** True while every window of the pool is below its threshold (FR-13.09). */
export function hasSpare(facts: PickFacts, pool: string): boolean {
  const view = facts.spare?.get(pool);
  if (view) return view.spare;
  const threshold = facts.lanes.pools[pool]?.spare_threshold ?? DEFAULT_SPARE_THRESHOLD;
  const percent = facts.percents?.get(pool);
  if (percent !== undefined) return percent < threshold;
  return (facts.windows.get(pool) ?? []).every((window) => window.used * 100 < threshold);
}

/** The plan's tool says a window of it is used up and hasn't started again, though no run hit it yet. */
export function saidFull(facts: PickFacts, pool: string, now = Date.now()): boolean {
  return (facts.windows.get(pool) ?? []).some(
    (window) => window.used >= 1 && window.resetsAt !== null && Date.parse(window.resetsAt) > now,
  );
}

/** Whether the plan of `lane` is used up for a job, as a run hit it or its tool says (P92). */
export function planFull(facts: PickFacts, lane: string, paidUse = false): boolean {
  const pool = facts.lanes.lanes[lane]?.pool;
  if (pool === undefined) return false;
  if (paidUse && facts.paidPools?.has(pool) === true) return false;
  return facts.pools.get(pool)?.state === 'out' || (!paidUse && saidFull(facts, pool));
}

/** How much of the plan of `lane` is used, in words. */
export function planUse(facts: PickFacts, lane: string): string {
  const pool = facts.lanes.lanes[lane]?.pool;
  const known = pool !== undefined && (facts.windows.get(pool) ?? []).length > 0;
  if (!known) return "how full its plan is isn't known";
  return `${Math.round(facts.percents?.get(pool) ?? 0)}% of its plan is used`;
}

/**
 * The order the lanes are tried in, after the task's own: the ones named for it; none with
 * `"none"`; a named group's; else the equal models of its group, of its own company only where
 * `fallback_any_vendor = false` holds.
 */
export function fallbackOrder(
  facts: Pick<PickFacts, 'lanes' | 'similar' | 'percents'>,
  request: Pick<PickRequest, 'lane' | 'fallbacks' | 'anyVendor' | 'group' | 'none' | 'level'>,
): string[] {
  if (request.none === true) return [];
  if (request.fallbacks.length > 0) return [...request.fallbacks];
  const own = facts.lanes.lanes[request.lane];
  if (!own) return [];
  const groups = similarGroups(facts.lanes, facts.similar);
  const names =
    request.group !== undefined
      ? [request.group]
      : groupsOf(facts.lanes, groups, request.lane, request.level);
  const order = names.flatMap((name) => {
    const group = groups.get(name);
    return group ? groupOrder(facts.lanes, group, request.lane, facts.percents) : [];
  });
  const anyCompany = request.group !== undefined || request.anyVendor !== false;
  return [...new Set(order)].filter(
    (name) => anyCompany || facts.lanes.lanes[name]!.vendor === own.vendor,
  );
}

/** Nothing was named for it, so equal models take over. */
export const byItself = (request: Pick<PickRequest, 'fallbacks' | 'group' | 'none'>): boolean =>
  request.fallbacks.length === 0 && request.group === undefined && request.none !== true;

/**
 * The lanes of a backlog job with no model named (P55): every `cheap` or `mid` one, those first whose
 * plan's quota expires soonest, then the plan with the most room; on one plan `mid` before `cheap`,
 * since what is left would go unused.
 */
export function emptiestOrder(facts: Pick<PickFacts, 'lanes' | 'percents' | 'spare'>): string[] {
  const expires = (pool: string): number => facts.spare?.get(pool)?.expiring ?? Infinity;
  const used = (pool: string): number => facts.percents?.get(pool) ?? 0;
  return Object.entries(facts.lanes.lanes)
    .filter(([, lane]) => lane.tier === 'cheap' || lane.tier === 'mid')
    .map(([name, lane], at) => ({ name, lane, at }))
    .sort((a, b) => {
      const [x, y] = [expires(a.lane.pool), expires(b.lane.pool)];
      return (
        (x === y ? 0 : x - y) ||
        used(a.lane.pool) - used(b.lane.pool) ||
        TIER_RANK[b.lane.tier] - TIER_RANK[a.lane.tier] ||
        a.at - b.at
      );
    })
    .map((one) => one.name);
}

/**
 * Why a backlog job goes to `lane`: how much of its plan is used, and when the rest expires. In UTC:
 * it is recorded with the run (ADR-0006).
 */
function emptiestWhy(facts: PickFacts, lane: string): string {
  const { pool } = facts.lanes.lanes[lane]!;
  const expiring = facts.spare?.get(pool)?.expiring ?? null;
  const used = `${Math.round(facts.percents?.get(pool) ?? 0)}% of its plan is used`;
  return expiring === null
    ? `the plan with the most room: ${used}`
    : `${used}, and the rest expires ${new Date(expiring).toISOString().slice(0, 16).replace('T', ' ')}Z`;
}

/** Why `lane` can't review `author`'s work (ADR-0015 points 2–4), or null. */
export function reviewProblem(
  lane: { vendor: string; model: string },
  author: ReviewAuthor,
): string | null {
  if (!author.sameVendor && author.vendors.includes(lane.vendor)) {
    return `its vendor ${lane.vendor} wrote the work under review`;
  }
  if (author.models.includes(lane.model)) {
    return `its model ${lane.model} wrote the work under review`;
  }
  return null;
}

/** Why `name` can't take the task's run now, or null; `busy` for a probing pool's gate. */
export function unusable(
  facts: PickFacts,
  request: PickRequest,
  name: string,
  tierCap: number | undefined,
): { why: string; busy?: boolean } | null {
  const lane = facts.lanes.lanes[name];
  if (!lane) return { why: "it isn't in lanes.toml" };
  const cap = capOf(facts.lanes, lane.tool);
  if (!capAllows(cap, lane.tier)) return { why: capWhy(lane.tool, cap, lane.tier) };
  if (tierCap !== undefined && TIER_RANK[lane.tier] > tierCap) {
    return { why: `low work never moves to a higher tier (${lane.tier})` };
  }
  const state = facts.states.get(name)?.state;
  const login = state === 'disabled' ? facts.loggedOut?.get(name) : undefined;
  if (login !== undefined) return { why: login };
  // Only a model that is otherwise fine is left out for its plan: else its own reason is the one.
  const fine = state === 'ready' || state === 'out-of-quota';
  if (request.needsRoom === true && fine && planFull(facts, name, request.paidUse === true)) {
    return { why: 'its plan is used up' };
  }
  const paid = request.paidUse === true && facts.paidPools?.has(lane.pool) === true;
  if (state !== 'ready' && !(paid && state === 'out-of-quota')) {
    return { why: `it is ${state ?? 'unchecked'}` };
  }
  const pool = facts.pools.get(lane.pool);
  if (pool?.state === 'out' && !paid) return { why: `pool ${lane.pool} is out of quota` };
  if (pool?.state === 'probing' && pool.probeRun !== null) {
    return { why: `pool ${lane.pool} is probing and its one run is going`, busy: true };
  }
  const allowed = checkLane({
    lane: name,
    vendor: lane.vendor,
    runBy: lane.run_by,
    assignee: request.assignee,
    assigner: request.assigner,
    project: request.project,
  });
  if (!allowed.allowed) return { why: allowed.why };
  const review = request.review ? reviewProblem(lane, request.review) : null;
  if (review) return { why: review };
  for (const ability of request.abilities) {
    const problem = abilityProblem(
      request.abilityParts,
      ability,
      facts.lanes,
      name,
      facts.supports,
    );
    if (problem) return { why: problem };
  }
  const effort = checkEffort({
    lane: name,
    asked: request.effort,
    offered: lane.efforts,
    limits: request.assignee,
  });
  if (!effort.allowed) return { why: effort.why };
  if (request.low && !hasSpare(facts, lane.pool)) {
    return { why: `pool ${lane.pool} has no spare quota for low work` };
  }
  return null;
}

/** Why a fallback runs: what kept the first one tried. */
function fallbackWhy(skipped: readonly { lane: string; why: string }[]): string {
  const first = skipped[0];
  return `a fallback: ${first ? `${first.lane} ${first.why}` : 'the task lane was skipped'}`;
}

/** The lane the task's run uses now, with why; or why none (FR-13.10–FR-13.12). */
export function pickLane(facts: PickFacts, request: PickRequest): Picked {
  const skip = new Set(request.skip ?? []);
  const ranOn = facts.lanes.lanes[request.ranOn ?? request.lane];
  const { emptiest } = request;
  const tierCap = emptiest
    ? TIER_RANK.mid
    : request.low && ranOn
      ? TIER_RANK[ranOn.tier]
      : undefined;
  const skipped: { lane: string; why: string }[] = [];
  let busy = false;
  /** The first that could take over but for a plan said to be used up: only when no other can. */
  let last: string | undefined;
  const tried = new Set<string>();
  const order = emptiest ? emptiestOrder(facts) : [request.lane, ...fallbackOrder(facts, request)];
  for (const name of order) {
    if (tried.has(name)) continue;
    tried.add(name);
    if (skip.has(name)) {
      skipped.push({ lane: name, why: 'its run just failed there' });
      continue;
    }
    // An equal model is of the same level whatever its tier says, e.g. Gemini Helium in `mid`.
    const equal = !emptiest && name !== request.lane && byItself(request);
    const why = unusable(facts, request, name, equal ? undefined : tierCap);
    if (why) {
      if (why.busy) busy = true;
      skipped.push({ lane: name, why: why.why });
      continue;
    }
    const pool = facts.pools.get(facts.lanes.lanes[name]!.pool);
    const probe = pool?.state === 'probing';
    if (emptiest) return { lane: name, why: emptiestWhy(facts, name), probe, skipped };
    if (name === request.lane) {
      return { lane: name, why: "the task's lane, as its assigner chose it", probe, skipped };
    }
    if (request.paidUse !== true && saidFull(facts, facts.lanes.lanes[name]!.pool)) {
      last ??= name;
      skipped.push({ lane: name, why: 'its plan is used up' });
      continue;
    }
    return { lane: name, why: fallbackWhy(skipped), probe, skipped };
  }
  if (last !== undefined) {
    const probe = facts.pools.get(facts.lanes.lanes[last]!.pool)?.state === 'probing';
    const others = skipped.filter((one) => one.lane !== last);
    return { lane: last, why: fallbackWhy(others), probe, skipped: others };
  }
  // No other company has room for a look: a fresh agent of the writer's takes it.
  const { review } = request;
  if (review && !review.sameVendor && request.namedLane !== true && !busy && !emptiest) {
    const own = pickLane(facts, { ...request, review: { ...review, sameVendor: true } });
    if (own.lane !== null) {
      return {
        ...own,
        sameCompany: true,
        why: `${own.why}; no other company has room, so it is the writer's company`,
      };
    }
  }
  let why =
    skipped.length === 0
      ? 'no lane to try'
      : `no lane it can use now: ${skipped.map((one) => `${one.lane} (${one.why})`).join('; ')}`;
  if (request.none === true) why += '; its fallback is "none", so it waits for its own plan';
  const { group } = request;
  if (group !== undefined && !similarGroups(facts.lanes, facts.similar).has(group)) {
    why += `; there's no group "${group}" (\`${COMMAND} lane similar\`)`;
  }
  if (
    request.anyVendor === false &&
    byItself(request) &&
    !emptiest &&
    pickLane(facts, { ...request, anyVendor: true }).lane !== null
  ) {
    why += `; ${ANY_VENDOR_HINT}`;
  }
  return { lane: null, why, busy, skipped };
}

/**
 * What the picker needs about a task, from the ledger and your colony. `deps.anyVendor` and
 * `deps.fallback` are the settings' `[runs] fallback_any_vendor` and `fallback`, under what the
 * task, its agent and its project say.
 */
export async function pickRequestFor(
  deps: {
    ledger: Ledger;
    home: string;
    loader: PartsLoader;
    anyVendor?: boolean | undefined;
    /** `[runs] fallback` of antctl.toml. */
    fallback?: FallbackValue | undefined;
    /** `[runs] paid_use` of antctl.toml. */
    paidUse?: boolean | undefined;
  },
  task: TaskRow,
  options: { effort: Effort; low: boolean; skip?: readonly string[] },
): Promise<PickRequest> {
  const { ledger } = deps;
  const owner = task.owner ?? '';
  const ref = parseAgentRef(owner);
  const bare = owner.startsWith('bare:');
  const own = await agentFallback(deps.home, owner);
  let abilities = ref?.kind === 'person' ? await personAbilities(deps.home, ref.name) : [];
  const created = ((await ledger.taskCreated(task.id))?.body ?? {}) as Record<string, unknown>;
  if (bare) {
    const named =
      created.abilities ?? (created.brief as Record<string, unknown> | undefined)?.abilities;
    abilities = Array.isArray(named) ? named.filter((one) => typeof one === 'string') : [];
  }
  const anyVendor = anyVendorOf(
    created.fallback_any_vendor === true ? true : undefined,
    own.anyVendor,
    deps.anyVendor,
  );
  const said = await fallbackSaid(deps, {
    task: task.id,
    agent: owner,
    project: task.project,
    everywhere: deps.fallback,
  });
  const runs = await ledger.runs(task.id);
  const review =
    (await reviewAuthorOf(ledger, deps.home, task)) ??
    (await flowLookAuthor(ledger, deps.home, task, own.tools));
  return {
    ...(review ? { review } : {}),
    ...(created.lane_named === true ? { namedLane: true } : {}),
    ...(own.tier === undefined ? {} : { level: own.tier }),
    lane: task.lane ?? '',
    ...(runs.length > 0 ? { ranOn: runs.at(-1)!.lane } : {}),
    effort: options.effort,
    low: options.low,
    paidUse: await (
      await import('../quota/paid.js')
    ).paidUseOf(deps, {
      task: task.id,
      agent: owner,
      project: task.project,
      everywhere: deps.paidUse === true,
    }),
    ...(created.backlog === 'any' ? { emptiest: true } : {}),
    ...(created.needs_room === true ? { needsRoom: true } : {}),
    ...askedOf(said, (await readLanes(deps.home)).file),
    anyVendor,
    assignee: await heldLimits(ledger, bare ? 'bare' : owner),
    // The assigner's `allowed_lanes` hold only for a lane it picked (P44 point 4); the task says.
    assigner:
      task.assigner === 'you' ||
      flowOfAssigner(task.assigner) !== undefined ||
      (!bare && !(await ledger.taskLanePicked(task.id)))
        ? []
        : await heldLimits(ledger, task.assigner),
    project: task.project ? await heldLimits(ledger, `project:${task.project}`) : [],
    abilities,
    abilityParts:
      abilities.length > 0
        ? await deps.loader.effective('ability', task.project ?? undefined)
        : new Map(),
    ...(options.skip ? { skip: options.skip } : {}),
  };
}

/** A person's abilities from its `person.toml`; none when it can't be read. */
async function personAbilities(home: string, name: string): Promise<string[]> {
  const file = path.join(home, ...settingsPath('person', name).split('/'));
  if (!existsSync(file)) return [];
  try {
    return parsePersonToml(await readTextFile(file), file).abilities;
  } catch {
    return [];
  }
}

/** The tool levels that change nothing. */
const LOOKS: readonly string[] = ['none', 'read'];

/**
 * A flow step that only looks, on a model of another company than all who wrote before it in the
 * flow run, is a look by another company: when it falls back, it goes to a third one first.
 * `tools` are its agent's.
 */
async function flowLookAuthor(
  ledger: Ledger,
  home: string,
  task: TaskRow,
  tools: string | undefined,
): Promise<ReviewAuthor | undefined> {
  const run = flowOfAssigner(task.assigner);
  if (run === undefined) return undefined;
  const toolsOf = async (id: string): Promise<unknown> =>
    ((await ledger.taskCreated(id))?.body as { tools?: unknown } | undefined)?.tools;
  if (!LOOKS.includes(String((await toolsOf(task.id)) ?? tools))) return undefined;
  const lanes = (await readLanes(home)).file;
  const vendors = new Set<string>();
  for (const entry of await ledger.flowEntries(run)) {
    if (entry.task === task.id) break;
    if (entry.task === null) continue;
    const before = await ledger.task(entry.task);
    if (!before || before.lane === null || lanes.lanes[before.lane] === undefined) continue;
    const level =
      (await toolsOf(before.id)) ?? (await agentFallback(home, before.owner)).tools ?? 'full';
    if (LOOKS.includes(String(level))) continue;
    for (const one of (await authorOf(ledger, lanes, before)).vendors) vendors.add(one);
  }
  const mine = lanes.lanes[task.lane ?? '']?.vendor;
  if (vendors.size === 0 || mine === undefined || vendors.has(mine)) return undefined;
  return { task: '', vendors: [...vendors], models: [], sameVendor: false };
}

/**
 * The author of the work `task` reviews (ADR-0015 point 2), when its assignment named one with
 * `--reviews`: the vendors and models of every run of the reviewed task, or of its lane while it
 * has none. The dispatcher reads them again at every pick, so a later run of the author counts.
 */
export async function reviewAuthorOf(
  ledger: Ledger,
  home: string,
  task: TaskRow,
): Promise<ReviewAuthor | undefined> {
  const created = ((await ledger.taskCreated(task.id))?.body ?? {}) as Record<string, unknown>;
  if (typeof created.reviews !== 'string') return undefined;
  const lanes = (await readLanes(home)).file;
  return {
    task: created.reviews,
    ...(await authorOf(ledger, lanes, await ledger.task(created.reviews))),
    sameVendor: created.same_vendor === true,
  };
}

/** The vendors and models `task`'s runs ran on, or its own lane's while it has none. */
export async function authorOf(
  ledger: Ledger,
  lanes: LanesFile,
  task: TaskRow | undefined,
): Promise<{ vendors: string[]; models: string[] }> {
  const vendors: string[] = [];
  const models: string[] = [];
  if (!task) return { vendors, models };
  const names = (await ledger.runs(task.id)).map((run) => run.lane);
  if (names.length === 0 && task.lane) names.push(task.lane);
  for (const name of names) {
    const lane = lanes.lanes[name];
    if (!lane) continue;
    if (!vendors.includes(lane.vendor)) vendors.push(lane.vendor);
    if (!models.includes(lane.model)) models.push(lane.model);
  }
  return { vendors, models };
}

/**
 * The lanes to skip after a run ended `reason` on `lane` (FR-13.10, FR-08.19): out of quota, every
 * lane of its pool; an adapter failure, every lane of its tool.
 */
export function failedLanes(lanes: LanesFile, lane: string, reason: EndReason): string[] {
  const failed = lanes.lanes[lane];
  if (!failed) return [lane];
  return Object.entries(lanes.lanes)
    .filter(
      ([name, one]) =>
        name === lane ||
        (reason === 'out-of-quota' && one.pool === failed.pool) ||
        (reason === 'adapter-failure' && one.tool === failed.tool),
    )
    .map(([name]) => name);
}

/**
 * The lane picker a run's end asks after `out-of-quota` or `adapter-failure` (FR-13.10, FR-08.19,
 * P06 point 0.8): whether the task has a lane it can use now, its pool or tool left out.
 */
export function taskLanePicker(deps: {
  ledger: Ledger;
  home: string;
  loader: PartsLoader;
  effort: Effort;
  anyVendor?: boolean | undefined;
  fallback?: FallbackValue | undefined;
  paidUse?: boolean | undefined;
}): (task: TaskRow, run: { lane: string }, reason: EndReason) => Promise<string | undefined> {
  return async (task, run, reason) => {
    const facts = await readPickFacts(deps.ledger, deps.home);
    const goal = task.goal === null ? undefined : await deps.ledger.goal(task.goal);
    const request = await pickRequestFor(deps, task, {
      effort: await effortOfTask(deps.home, task, deps.effort),
      low: goal?.priority === 'low',
      skip: failedLanes(facts.lanes, run.lane, reason),
    });
    const picked = pickLane(facts, request);
    return picked.lane ?? undefined;
  };
}
