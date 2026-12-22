// What one task's runs cost, in the words people use (R05 decision 5; FR-13.17, ADR-0030 point
// 11): the money figure the agent tool reported, summed per tool and currency; without one, the
// share of the plan's limit the runs took (their weighted usage against the pool's window, the
// shortest window whose size is known); without that, the tokens. Tokens always ride along for
// the details. Read from the run's usage rows, so a run that hasn't ended yet costs nothing yet.
import { cacheReadWeight, type LanesFile } from '../lanes/lanes-file.js';
import type { Ledger, UsageRow } from '../ledger/ledger.js';
import { weightedAmount } from '../limits/check.js';
import { readPoolViews, type WindowState } from '../quota/windows.js';
import { amount, currencyOf, planShareLine, splitOf, type Money } from './cost.js';
import { tokenCount, tokensPhrase, usageTokens } from './tokens.js';

/** A share of one pool window's limit. */
export interface PlanShare {
  pool: string;
  window: string;
  /** 0 to 1 (or more). */
  share: number;
}

/**
 * The plan's weekly limit, when the tool reports one (P19 point 10): how much of it is used now,
 * and, where the window's size is known, the share these runs took of it.
 */
export interface WeeklyLimit {
  pool: string;
  /** Share of the weekly limit used now, 0 to 1 (or more). */
  used: number;
  /** The share these runs took of it; none when the window's size isn't known. */
  own?: number;
}

/** Tokens split as the details show them (P19 point 10): new (input), cached and output. */
export interface TokenSplit {
  input: number;
  cached: number;
  output: number;
}

/** What some runs cost. */
export interface Cost {
  /**
   * The tokens as people read them (P38 point 9): input, output and cache writes, in `usage`'s
   * runs; never cache reads. `text` says it. The money below stays for limits and the ledger.
   */
  count: number;
  /** The tools' own money figures, rounded to cents. */
  money: Money[];
  /** Tokens the tools reported, counted as `count` is. */
  tokens: number;
  /** Tokens antctl estimated where the tool reported none. */
  estimated: number;
  /** Runs with no token count at all. */
  runsOnly: number;
  /** The share of each pool's limit the runs took, where the window's size is known. */
  share: PlanShare[];
  /** The runs counted (those with a usage row). */
  runs: number;
  /** New, cached and output tokens, where the usage names them: the details behind the money. */
  split: TokenSplit;
  /** The plan's weekly limit next to the money figure, when the tool reports one. */
  weekly?: WeeklyLimit;
  /** In one phrase: `about 1 cent`, `2% of claude-plan's five_hour limit`, `1,234 tokens`. */
  text: string;
}

/** Nothing spent. */
export const NO_COST: Cost = {
  count: 0,
  money: [],
  tokens: 0,
  estimated: 0,
  runsOnly: 0,
  share: [],
  runs: 0,
  split: { input: 0, cached: 0, output: 0 },
  text: 'nothing recorded yet',
};

/** The weekly limit as a phrase: `1% of the weekly limit (12% used)`, or `weekly limit 12% used`. */
export function weeklyText(weekly: WeeklyLimit): string {
  return weekly.own !== undefined
    ? `${shareText(weekly.own)} of the weekly limit, ${shareText(weekly.used)} used`
    : `weekly limit ${shareText(weekly.used)} used`;
}

/**
 * The tokens behind a cost: `420 tokens: 120 new, 300 output; 4,000 more read again from a cache`;
 * empty when none are named.
 */
export function tokenDetail(cost: Pick<Cost, 'tokens' | 'estimated' | 'split'>): string {
  const total = cost.tokens + cost.estimated;
  if (total <= 0) return '';
  const named = cost.split.input + cost.split.cached + cost.split.output;
  if (named <= 0) return `${amount(total)} tokens`;
  const parts = [
    ...(cost.split.input > 0 ? [`${amount(cost.split.input)} new`] : []),
    ...(cost.split.output > 0 ? [`${amount(cost.split.output)} output`] : []),
  ];
  const again =
    cost.split.cached > 0 ? `; ${amount(cost.split.cached)} more read again from a cache` : '';
  return `${amount(total)} tokens: ${parts.join(', ')}${cost.tokens === 0 ? ' (estimated)' : ''}${again}`;
}

/** A share as a percentage: `2%`, `<1%`. */
export function shareText(share: number): string {
  const percent = share * 100;
  if (percent > 0 && percent < 1) return '<1%';
  return `${Math.round(percent)}%`;
}

/**
 * The plan's share as its own line, labelled as the plan's: `your Claude plan this week: 56% used`
 * (P30 point 5). Print it apart from the task's cost, never beside it; empty when none is known.
 */
export function planShare(cost: Pick<Cost, 'weekly'>): string {
  return cost.weekly ? planShareLine(cost.weekly) : '';
}

/**
 * The phrase for a cost, in tokens (P38 point 9): `41k tokens`; with none counted, the estimate,
 * else the runs. Money and the plan's share stay in the data for limits, never in this phrase.
 */
export function costPhrase(cost: Omit<Cost, 'text'>): string {
  if (cost.count > 0) return tokensPhrase(cost.count);
  if (cost.estimated > 0) return `about ${tokensPhrase(cost.estimated)} (estimated)`;
  if (cost.runsOnly > 0) return `${cost.runsOnly} run${cost.runsOnly === 1 ? '' : 's'}, no count`;
  return NO_COST.text;
}

/** The window a share is measured against: the shortest one with a known size. */
function measureWindow(windows: readonly WindowState[]): WindowState | undefined {
  const sized = windows.filter((one) => one.size !== undefined && one.size > 0);
  return sized.sort((a, b) => (a.length ?? Infinity) - (b.length ?? Infinity))[0];
}

/** The cost of `rows` (one usage row per run). */
export async function costOf(
  ledger: Ledger,
  lanes: LanesFile,
  rows: readonly UsageRow[],
): Promise<Cost> {
  if (rows.length === 0) return NO_COST;
  const money: Money[] = [];
  let tokens = 0;
  let estimated = 0;
  let runsOnly = 0;
  const split: TokenSplit = { input: 0, cached: 0, output: 0 };
  const weighted = new Map<string, number>();
  for (const row of rows) {
    const lane = lanes.lanes[row.lane];
    if (row.unit === 'runs') runsOnly += row.amounts.runs ?? 1;
    else if (row.source === 'reported') tokens += tokenCount(row.amounts);
    else estimated += tokenCount(row.amounts);
    if (row.unit !== 'runs') {
      for (const [name, value] of Object.entries(row.amounts)) {
        const part = splitOf(name);
        if (part !== undefined && Number.isFinite(value)) split[part] += value;
      }
    }
    weighted.set(
      row.pool,
      (weighted.get(row.pool) ?? 0) +
        weightedAmount(row, lane?.weight ?? 1, cacheReadWeight(lanes, row.pool)),
    );
    for (const [name, value] of Object.entries(row.amounts)) {
      const currency = currencyOf(name);
      if (currency === undefined || !Number.isFinite(value)) continue;
      const tool = lane?.tool ?? row.lane.split('/')[0]!;
      const one = money.find((m) => m.tool === tool && m.currency === currency);
      if (one) one.amount += value;
      else money.push({ tool, currency, amount: value });
    }
  }
  for (const one of money) one.amount = Math.round(one.amount * 10_000) / 10_000;
  const share: PlanShare[] = [];
  let weekly: WeeklyLimit | undefined;
  const views = await readPoolViews(ledger, lanes, Date.now(), [...weighted.keys()]);
  if (money.length === 0) {
    for (const [pool, used] of weighted) {
      const window = measureWindow(views.get(pool)?.windows ?? []);
      if (window?.size) share.push({ pool, window: window.name, share: used / window.size });
    }
  } else {
    // The plan's weekly limit next to the money, when a tool reports one (P19 point 10).
    for (const [pool, used] of weighted) {
      const window = (views.get(pool)?.windows ?? []).find(
        (one) => one.reported !== null && (one.period === 'weekly' || one.name === 'seven_day'),
      );
      if (!window) continue;
      weekly = {
        pool,
        used: window.used,
        ...(window.size ? { own: used / window.size } : {}),
      };
      break;
    }
  }
  const cost = {
    count: usageTokens(rows),
    money,
    tokens,
    estimated,
    runsOnly,
    share,
    runs: rows.length,
    split,
    ...(weekly ? { weekly } : {}),
  };
  return { ...cost, text: costPhrase(cost) };
}

/** The cost of each of `runs`, by run id; a run with no usage row yet is left out. */
export async function runCosts(
  ledger: Ledger,
  lanes: LanesFile,
  runs: readonly string[],
): Promise<Map<string, Cost>> {
  const out = new Map<string, Cost>();
  for (const run of runs) {
    const usage = await ledger.usage(run);
    if (usage) out.set(run, await costOf(ledger, lanes, [usage]));
  }
  return out;
}

/** The cost of every run of `tasks`, together. */
export async function tasksCost(
  ledger: Ledger,
  lanes: LanesFile,
  tasks: readonly string[],
): Promise<Cost> {
  const rows: UsageRow[] = [];
  for (const task of tasks) {
    for (const run of await ledger.runs(task)) {
      const usage = await ledger.usage(run.id);
      if (usage) rows.push(usage);
    }
  }
  return costOf(ledger, lanes, rows);
}
