// What a flow step is forecast to cost (P24 point 6, P26 point 12): the step's own history per
// `<flow>/<step>` when its entries have run, else the lane's own per-run range from the usage
// rows `stats --cost` reads, worked out twice: in tokens, which people see, and in dollars, which
// `--json` keeps. A run that reported no such figure isn't a run of the range.
import { currencyOf } from '../scorecard/cost.js';
import { usageTokens } from '../scorecard/tokens.js';
import type { UsageRow } from '../ledger/ledger.js';
import type { CostRange } from './dry-run.js';
import type { ParsedStep } from './parse.js';

/** What one usage row counts for. */
type Measure = (row: UsageRow) => number;

const dollarsOf: Measure = (row) =>
  Object.entries(row.amounts).reduce(
    (sum, [name, value]) =>
      currencyOf(name) === 'USD' && Number.isFinite(value) ? sum + value : sum,
    0,
  );

/** The tokens of one usage row. */
export const tokensOf: Measure = (row) => usageTokens([row]);

/** A lane's cost per run, in dollars (or tokens). */
export interface LaneCost {
  low: number;
  high: number;
  runs: number;
}

/** Each lane's lowest and highest cost of one run, from `rows`. */
export function laneCosts(
  rows: readonly UsageRow[],
  measure: Measure = dollarsOf,
): Map<string, LaneCost> {
  const perRun = new Map<string, { lane: string; dollars: number }>();
  for (const row of rows) {
    const dollars = measure(row);
    if (dollars <= 0) continue;
    const seen = perRun.get(row.run);
    perRun.set(row.run, { lane: row.lane, dollars: (seen?.dollars ?? 0) + dollars });
  }
  const out = new Map<string, LaneCost>();
  for (const { lane, dollars } of perRun.values()) {
    const cost = out.get(lane);
    if (cost === undefined) out.set(lane, { low: dollars, high: dollars, runs: 1 });
    else {
      cost.low = Math.min(cost.low, dollars);
      cost.high = Math.max(cost.high, dollars);
      cost.runs += 1;
    }
  }
  return out;
}

/**
 * What each `<flow>/<step>` cost per entry, in dollars, from the usage rows of its entry tasks
 * (the task kind the usage rows carry, the scorecard's kind, P26 point 12). A
 * task's runs, a retry's included, add up to its cost; the range is the cheapest and dearest entry.
 */
export function stepCosts(
  rows: readonly (UsageRow & { taskKind: string | null })[],
  measure: Measure = dollarsOf,
): Map<string, LaneCost> {
  const kindOfTask = new Map<string, string>();
  const perTask = new Map<string, number>();
  for (const row of rows) {
    if (row.task === null || row.taskKind === null || !row.taskKind.includes('/')) continue;
    kindOfTask.set(row.task, row.taskKind);
    const dollars = measure(row);
    if (dollars > 0) perTask.set(row.task, (perTask.get(row.task) ?? 0) + dollars);
  }
  const out = new Map<string, LaneCost>();
  for (const [task, dollars] of perTask) {
    const kind = kindOfTask.get(task)!;
    const cost = out.get(kind);
    if (cost === undefined) out.set(kind, { low: dollars, high: dollars, runs: 1 });
    else {
      cost.low = Math.min(cost.low, dollars);
      cost.high = Math.max(cost.high, dollars);
      cost.runs += 1;
    }
  }
  return out;
}

/**
 * The lane a step runs on: its `lane` key, its `who` when that names a lane, or the own lane of the
 * person or process its `who` names (`agents`, by name; P19 point 13).
 */
function laneOf(
  step: ParsedStep,
  lanes: ReadonlySet<string>,
  agents: ReadonlyMap<string, string>,
): string | undefined {
  const own = step.raw['lane'];
  if (typeof own === 'string') return own;
  const who = step.raw['who'];
  if (typeof who !== 'string') return undefined;
  return lanes.has(who) ? who : agents.get(who);
}

/**
 * The dry run's cost reader: a step's range; no history on its lane when the lane has no runs;
 * undefined when its lane isn't known.
 */
export function costReader(
  costs: ReadonlyMap<string, LaneCost>,
  lanes: ReadonlySet<string>,
  steps?: { flow: string; costs: ReadonlyMap<string, LaneCost> },
  agents: ReadonlyMap<string, string> = new Map(),
): (step: ParsedStep) => CostRange | undefined {
  return (step) => {
    // The scorecard's own history of this `<flow>/<step>` comes first (P26 point 12).
    const own = steps?.costs.get(`${steps.flow}/${step.id}`);
    if (steps !== undefined && own !== undefined) {
      return { low: own.low, high: own.high, basis: 'flow-step', runs: own.runs };
    }
    const lane = laneOf(step, lanes, agents);
    if (lane === undefined) return undefined;
    const cost = costs.get(lane);
    if (cost === undefined) return { low: 0, high: 0, basis: 'none', lane };
    return { low: cost.low, high: cost.high, basis: 'lane', runs: cost.runs, lane };
  };
}
