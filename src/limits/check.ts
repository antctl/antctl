// The limit checks for assigning a task and starting a run (ADR-0009 §6, §10; FR-03.08–FR-03.11,
// FR-03.13, FR-03.15, FR-03.16, FR-08.24, FR-09.17, FR-09.18; P05 phase 7), as pure functions over
// what the ledger says (`check-data.ts` reads it). Each returns "allowed" or the refusal: the
// limit, where it's set and who set it, and what it means for the task. `assign` and the
// dispatcher call them; the readers gather their input.
import {
  effortAtMost,
  effortUsed,
  effortsFrom,
  levelsUnder,
  type Effort,
} from '../lanes/effort.js';
import type { UsageRow } from '../ledger/ledger.js';
import { isCacheRead } from '../scorecard/tokens.js';
import { allowCommand, outsiders } from './companies.js';
import { budgetShare, laneCovers, limitText, type LimitValue } from './keys.js';
import { setterText, type Setter } from './rules.js';

/** A limit that holds for an agent, with where it's set: on the agent, a creator above, a project. */
export interface HeldLimit {
  key: string;
  value: LimitValue;
  /** The target it's set on: `person:<name>`, `process:<name>` or `project:<name>`. */
  on: string;
  setter: Setter;
}

/**
 * What a refusal means for the task (ADR-0009 §10): `refused` ends the run before it starts (end
 * reason `refused`) and the task goes to `awaiting-assigner` with the reason, or an `assign` is
 * refused; `queued` keeps the task waiting for a free slot; `waiting-quota` waits for the window
 * to have room again.
 */
export type Meaning = 'refused' | 'queued' | 'waiting-quota';

export interface Refusal {
  allowed: false;
  key: string;
  value: LimitValue;
  on: string;
  setter: Setter;
  /** One line for the assigner: what was refused, and the limit. */
  why: string;
  means: Meaning;
  /** The assigner is told (a refusal, and a budget); a task kept `queued` tells nobody. */
  tellAssigner: boolean;
  /** For a `budget`: the pool window whose share is used up (FR-13.19). */
  window?: string;
}

export type Verdict<T extends object = object> = ({ allowed: true } & T) | Refusal;

const ALLOWED = { allowed: true } as const;

function refuse(limit: HeldLimit, means: Meaning, what: string): Refusal {
  return {
    allowed: false,
    key: limit.key,
    value: limit.value,
    on: limit.on,
    setter: limit.setter,
    why: `${what}: ${limit.key} = ${limitText(limit.key, limit.value)} on ${limit.on}, set by ${setterText(limit.setter)}`,
    means,
    tellAssigner: means !== 'queued',
  };
}

function ofKey(limits: readonly HeldLimit[], key: string): HeldLimit[] {
  return limits.filter((limit) => limit.key === key);
}

export interface LaneCheck {
  lane: string;
  /** The lane's vendor, from lanes.toml: who made the model. */
  vendor: string;
  /** Who runs the model, when that is known (the lane's `run_by`). */
  runBy?: string | undefined;
  /** The assignee's limits; for a process running as a person, both agents' (ADR-0009 §4). */
  assignee: readonly HeldLimit[];
  /** The assigner's, when an agent assigned the task; none when you did. */
  assigner?: readonly HeldLimit[];
  /**
   * False when the assignee has its own lane and the assigner didn't pick one: then the assignee's
   * `allowed_lanes` and the project's `allowed_vendors` decide (P44 point 4). Default true.
   */
  assignerPicked?: boolean;
  /** The task's project's. */
  project?: readonly HeldLimit[];
}

/**
 * The lane is within the assignee's and the assigner's `allowed_lanes` and the project's
 * `allowed_vendors` (FR-03.08, FR-03.16, FR-09.17, FR-09.18), so a lane limit can't be dodged by
 * giving the work to a less limited agent. Fallbacks call it per lane and skip the refused ones.
 */
export function checkLane(input: LaneCheck): Verdict {
  const sides: [string, readonly HeldLimit[]][] = [
    ['the assignee', input.assignee],
    ['its assigner', input.assignerPicked === false ? [] : (input.assigner ?? [])],
  ];
  for (const [whose, limits] of sides) {
    for (const limit of ofKey(limits, 'allowed_lanes')) {
      if (!(limit.value as string[]).some((lane) => laneCovers(lane, input.lane))) {
        return refuse(limit, 'refused', `lane ${input.lane} isn't one ${whose} may use`);
      }
    }
  }
  for (const limit of ofKey(input.project ?? [], 'allowed_vendors')) {
    const allowed = limit.value as string[];
    const out = outsiders(allowed, { vendor: input.vendor, run_by: input.runBy });
    if (out.length === 0) continue;
    const who = out.includes(input.vendor.toLowerCase())
      ? `is vendor ${input.vendor}'s`
      : `is run by ${out[0]}`;
    const refusal = refuse(
      limit,
      'refused',
      `lane ${input.lane} ${who}, which may not see the project`,
    );
    const command = allowCommand(limit.on.slice('project:'.length), allowed, out);
    refusal.why += `; to allow ${out.join(' and ')}, run \`${command}\` yourself`;
    return refusal;
  }
  return ALLOWED;
}

export interface EffortCheck {
  lane: string;
  /** The level asked for. */
  asked: Effort;
  /** The levels the lane offers (`efforts` in lanes.toml). */
  offered: readonly Effort[] | undefined;
  /** The agent's limits. */
  limits: readonly HeldLimit[];
}

/**
 * The effort is within `max_effort` (FR-03.13, FR-08.24): a run asked for more is refused, and the
 * level used is the nearest the lane offers at or below the cap, never above it. A lane offering no
 * level at or below the cap can't run it; a lane listing no levels ignores the effort.
 */
export function checkEffort(input: EffortCheck): Verdict<{ used: Effort | null }> {
  let cap: HeldLimit | undefined;
  for (const limit of ofKey(input.limits, 'max_effort')) {
    if (cap === undefined || effortAtMost(limit.value as Effort, cap.value as Effort)) cap = limit;
  }
  const most = cap?.value as Effort | undefined;
  if (cap && most && !effortAtMost(input.asked, most)) {
    return refuse(cap, 'refused', `a run asked for effort ${input.asked} is above it`);
  }
  const listed = effortsFrom(input.offered ?? []);
  if (listed.length === 0) return { allowed: true, used: null };
  const under = levelsUnder(listed, most);
  if (cap && under.length === 0) {
    return refuse(
      cap,
      'refused',
      `lane ${input.lane} offers no effort at or below it (${listed.join(', ')})`,
    );
  }
  return { allowed: true, used: effortUsed(input.asked, under) };
}

/** The assigner may give work to `assignee`, a person's name (FR-03.08). */
export function checkCanAssign(input: {
  assigner: readonly HeldLimit[];
  assignee: string;
}): Verdict {
  for (const limit of ofKey(input.assigner, 'can_assign')) {
    if (!(limit.value as string[]).includes(input.assignee)) {
      return refuse(
        limit,
        'refused',
        `${input.assignee} isn't a person its assigner may give work to`,
      );
    }
  }
  return ALLOWED;
}

/** One assigner in a chain of assignments, with its limits. */
export interface ChainLink {
  agent: string;
  limits: readonly HeldLimit[];
}

/**
 * A chain of assignments stays within each assigner's `max_depth` (FR-03.10). `chain` is the
 * assigners from the first agent down, each having assigned to the next; the last makes the new
 * assignment, which is hop `chain.length - i` counted from `chain[i]`. You start no chain.
 */
export function checkDepth(chain: readonly ChainLink[]): Verdict {
  for (const [at, link] of chain.entries()) {
    const hops = chain.length - at;
    for (const limit of ofKey(link.limits, 'max_depth')) {
      if (hops > (limit.value as number)) {
        return refuse(
          limit,
          'refused',
          `this assignment would be hop ${hops} of a chain starting from ${link.agent}`,
        );
      }
    }
  }
  return ALLOWED;
}

/** What the tree-counted checks share: whose run it is and the trees its limits are set on. */
export interface TreeInput {
  /** The agent the run is for, and for a process running as a person, that person. */
  subjects: readonly string[];
  /** The limits holding for the subjects: their own, and the tree-counted ones set above them. */
  limits: readonly HeldLimit[];
  /** Each agent a tree-counted limit is set on, with itself and everything it created. */
  trees: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Who a tree-counted limit counts: the tree it's set on, and the run's own agents. */
function counted(input: TreeInput, limit: HeldLimit): Set<string> {
  return new Set([...(input.trees.get(limit.on) ?? [limit.on]), ...input.subjects]);
}

export interface ParallelCheck extends TreeInput {
  /** The task about to start: a run of it already going isn't another task. */
  task?: string;
  /**
   * Tasks that aren't counted: the ones that handed this task on, so a limit on their agent
   * doesn't hold the work they wait for (P44 point 4).
   */
  except?: readonly string[];
  /**
   * The running runs, with their tasks and agents, and the agents that assigned each task and the
   * ones above it (P44 point 4): work handed on counts against whoever handed it.
   */
  running: readonly { task: string | null; agent: string | null; links?: readonly string[] }[];
}

/** True when a run of `agent`, on a task assigned through `links`, is one `agents` count. */
function countsFor(
  agents: ReadonlySet<string>,
  agent: string | null,
  links: readonly string[] | undefined,
): boolean {
  return (agent !== null && agents.has(agent)) || (links ?? []).some((link) => agents.has(link));
}

/**
 * A slot is free under each `max_parallel` (FR-03.11, FR-03.15): the tasks the limit's whole
 * creation tree runs at once are fewer than it. Otherwise the task stays `queued`.
 */
export function checkParallel(input: ParallelCheck): Verdict {
  for (const limit of ofKey(input.limits, 'max_parallel')) {
    const agents = counted(input, limit);
    const tasks = new Set(
      input.running
        .filter((run) => run.task !== null && run.task !== input.task)
        .filter((run) => !(input.except ?? []).includes(run.task!))
        .filter((run) => countsFor(agents, run.agent, run.links))
        .map((run) => run.task),
    );
    if (tasks.size >= (limit.value as number)) {
      return refuse(limit, 'queued', `${tasks.size} tasks of its creation tree are running`);
    }
  }
  return ALLOWED;
}

/** A window of the lane's pool (ADR-0030 points 2 and 4). */
export interface BudgetWindow {
  /** e.g. `five_hour` or `weekly`. */
  name: string;
  /** When its current span started, in ms. */
  start: number;
  /** What counts as 100% of it, in weighted units; a window without one isn't checked. */
  size?: number | undefined;
  /** The size is only an estimate, never more than the real one (ADR-0030 point 4). */
  estimated?: boolean | undefined;
}

/** One run's usage on the pool, weighted by its lane (ADR-0030 point 3). */
export interface CountedUsage {
  agent: string | null;
  /** The project of the run's task, for a project's `budget` (FR-03.24). */
  project?: string | null;
  /** The agents that assigned the run's task and the ones above it (P44 point 4). */
  links?: readonly string[];
  at: number;
  amount: number;
}

/**
 * A run's usage in weighted units (ADR-0030 point 3), for quota only: its tokens (every amount but a
 * cost, the ones read from a cache times `cacheRead`) times its lane's weight; a run counted in runs
 * is one run, times the weight. What a person reads is `tokenCount` instead.
 */
export function weightedAmount(
  usage: Pick<UsageRow, 'unit' | 'amounts'>,
  weight: number,
  cacheRead: number,
): number {
  if (usage.unit === 'runs') return (usage.amounts.runs ?? 1) * weight;
  let tokens = 0;
  for (const [name, value] of Object.entries(usage.amounts)) {
    if (name.includes('cost') || !Number.isFinite(value)) continue;
    tokens += isCacheRead(name) ? value * cacheRead : value;
  }
  return tokens * weight;
}

/** Says so when a window's size is an estimate. */
function estimatedText(window: BudgetWindow): string {
  return window.estimated === true ? ' (by an estimated size)' : '';
}

export interface BudgetCheck extends TreeInput {
  /** The lane's pool. */
  pool: string;
  windows: readonly BudgetWindow[];
  /** All usage recorded on the pool in its windows, any agent's. */
  usage: readonly CountedUsage[];
  /** The task's project and the limits set on it: its `budget` counts the runs of its tasks (FR-03.24). */
  project?: { name: string; limits: readonly HeldLimit[] };
}

/**
 * Each `budget` has room in every window of the pool (FR-03.09, FR-03.15, FR-13.19, ADR-0030 point
 * 9): the limit's whole creation tree, wake runs included, has used less than its share of the
 * window's size in its span; so has the task's project's `budget` (FR-03.24, P19 point 10), over
 * the runs of its tasks. A window with no size and no estimate isn't checked. Your own use of the tool
 * outside antctl is in no usage row, so it never counts. Otherwise the task waits in
 * `waiting-quota` and its assigner is told.
 */
export function checkBudget(input: BudgetCheck): Verdict {
  for (const limit of ofKey(input.limits, 'budget')) {
    const share = budgetShare(limit.value, input.pool);
    if (!Number.isFinite(share)) continue;
    const agents = counted(input, limit);
    for (const window of input.windows) {
      const size = window.size;
      if (size === undefined || size <= 0) continue;
      const used = input.usage
        .filter((one) => one.at >= window.start && countsFor(agents, one.agent, one.links))
        .reduce((sum, one) => sum + one.amount, 0);
      const percent = (100 * used) / size;
      if (percent >= share) {
        return {
          ...refuse(
            limit,
            'waiting-quota',
            `its creation tree has used ${Math.round(percent)}% of pool ${input.pool}'s ${window.name} window${estimatedText(window)}`,
          ),
          window: window.name,
        };
      }
    }
  }
  // The task's project's `budget`: every run of its tasks, whoever does them (FR-03.24).
  for (const limit of ofKey(input.project?.limits ?? [], 'budget')) {
    const share = budgetShare(limit.value, input.pool);
    if (!Number.isFinite(share)) continue;
    for (const window of input.windows) {
      const size = window.size;
      if (size === undefined || size <= 0) continue;
      const used = input.usage
        .filter((one) => one.at >= window.start && one.project === input.project!.name)
        .reduce((sum, one) => sum + one.amount, 0);
      const percent = (100 * used) / size;
      if (percent >= share) {
        return {
          ...refuse(
            limit,
            'waiting-quota',
            `the runs of project ${input.project!.name}'s tasks have used ${Math.round(percent)}% of pool ${input.pool}'s ${window.name} window${estimatedText(window)}`,
          ),
          window: window.name,
        };
      }
    }
  }
  return ALLOWED;
}
