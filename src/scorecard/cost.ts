// Cost in one place (FR-13.17, FR-13.03, FR-13.07; ADR-0030 points 1, 2, 4 and 11; P10 point 0.14):
// usage per lane, person, goal and pool from the run's usage rows. Tokens the agent tool reported
// and tokens antctl estimated are kept apart, a run with no token count is counted as a run, and
// each is weighted as its pool counts it (tokens times its lane's weight). A money figure the tool
// reports (e.g. `cost_usd`) is summed per tool and labelled as that tool's figure, never mixed with
// another's. A wake run counts toward the goal of the events it handled; a desk run under "desk".
import type { AgentRef } from '../agents/names.js';
import type { RunKind } from '../cli/caller.js';
import { cacheReadWeight, type LanesFile } from '../lanes/lanes-file.js';
import type { UsageRow } from '../ledger/ledger.js';
import { weightedAmount } from '../limits/check.js';
import { NONE } from './scorecard.js';
import { isCacheRead, tokenCount, tokensText } from './tokens.js';

/** One run's usage as the cost view reads it. */
export type CostEntry = UsageRow & {
  agent: AgentRef | null;
  runKind: RunKind | null;
  taskKind: string | null;
  project: string | null;
};

/** What the cost view can be grouped by. */
export const COST_GROUPINGS = ['lane', 'person', 'goal', 'pool'] as const;
export type CostGrouping = (typeof COST_GROUPINGS)[number];

/** A money figure one agent tool reported, in its own currency. */
export interface Money {
  tool: string;
  currency: string;
  amount: number;
}

/** One group of the cost view. */
export interface CostGroup {
  key: string;
  runs: number;
  /** Its runs' tokens as people read them (FR-13.22): `reported` and `estimated` together. */
  count: number;
  /** Tokens the agent tool reported, counted the same way. */
  reported: number;
  /** Tokens antctl estimated: shown as estimates. */
  estimated: number;
  /** Runs with no token count, each counted as one run. */
  counted: number;
  /** Usage as its pool counts it, cache reads at a fraction, times the lane's weight. */
  weighted: number;
  /**
   * The tokens split (P22), where the usage amounts name them: input and cache writes, cache reads,
   * and output with thinking. `reported` and `estimated` stay as they are.
   */
  input: number;
  cached: number;
  output: number;
  money: Money[];
}

/** Which part of the split a usage amount's name belongs to, if any (P22). */
export function splitOf(name: string): 'input' | 'cached' | 'output' | undefined {
  const lower = name.toLowerCase();
  if (lower.includes('cost')) return undefined;
  if (lower.includes('cache')) return isCacheRead(name) ? 'cached' : 'input';
  if (/output|think|reason/.test(lower)) return 'output';
  if (lower.includes('input')) return 'input';
  return undefined;
}

/** A run's person: its agent, or a desk or test run's kind. */
export function personOf(entry: CostEntry): string {
  return entry.agent ?? entry.runKind ?? NONE;
}

/** A run's goal: its own (a wake run's is its events'), else "desk" for a desk run, a test's "check". */
export function goalOf(entry: CostEntry): string {
  if (entry.goal !== null) return entry.goal;
  if (entry.runKind === 'desk' || entry.runKind === 'check') return entry.runKind;
  return NONE;
}

function keyOf(entry: CostEntry, by: CostGrouping): string {
  switch (by) {
    case 'lane':
      return entry.lane;
    case 'person':
      return personOf(entry);
    case 'goal':
      return goalOf(entry);
    case 'pool':
      return entry.pool;
  }
}

/** A money amount's currency from its name: `cost_usd` is USD; a bare `cost` is the tool's. */
export function currencyOf(name: string): string | undefined {
  if (!name.includes('cost')) return undefined;
  const suffix = /cost_([a-z]{3})$/i.exec(name)?.[1];
  return suffix ? suffix.toUpperCase() : 'units';
}

/** The usage of `entries` grouped by `by`, sorted by key. */
export function costGroups(
  entries: readonly CostEntry[],
  by: CostGrouping,
  lanes: LanesFile,
): CostGroup[] {
  const groups = new Map<string, CostGroup>();
  for (const entry of entries) {
    const key = keyOf(entry, by);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        runs: 0,
        count: 0,
        reported: 0,
        estimated: 0,
        counted: 0,
        weighted: 0,
        input: 0,
        cached: 0,
        output: 0,
        money: [],
      };
      groups.set(key, group);
    }
    const lane = lanes.lanes[entry.lane];
    group.runs++;
    if (entry.unit === 'runs') group.counted += entry.amounts.runs ?? 1;
    else {
      const tokens = tokenCount(entry.amounts);
      group.count += tokens;
      if (entry.source === 'reported') group.reported += tokens;
      else group.estimated += tokens;
    }
    group.weighted += weightedAmount(entry, lane?.weight ?? 1, cacheReadWeight(lanes, entry.pool));
    if (entry.unit !== 'runs') {
      for (const [name, value] of Object.entries(entry.amounts)) {
        const part = splitOf(name);
        if (part !== undefined && Number.isFinite(value)) group[part] += value;
      }
    }
    for (const [name, value] of Object.entries(entry.amounts)) {
      const currency = currencyOf(name);
      if (currency === undefined || !Number.isFinite(value)) continue;
      const tool = lane?.tool ?? entry.lane.split('/')[0]!;
      const money = group.money.find((one) => one.tool === tool && one.currency === currency);
      if (money) money.amount += value;
      else group.money.push({ tool, currency, amount: value });
    }
  }
  // Round amounts >= 1 cent to cents (stripping float tails like `1.9643323599999996`), while
  // keeping sub-cent totals exact so `<$0.01 + <$0.01 = $0.01` never contradicts (FR-13.22, R06 M1).
  for (const group of groups.values()) {
    for (const money of group.money) {
      money.amount =
        money.amount >= 0.01
          ? Math.round(money.amount * 100) / 100
          : Math.round(money.amount * 1_000_000) / 1_000_000;
    }
  }
  return [...groups.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * A money figure in plain form, one figure in dollars (P30 point 5): `$1.96`, `$0.42`, and under
 * 1.5 cents in words: `about 1 cent`, or `less than 1 cent` for a smaller one. Another currency
 * reads `1.96 EUR`.
 */
export function moneyText(money: Pick<Money, 'currency' | 'amount'>): string {
  const rounded = Math.round(money.amount * 100) / 100;
  if (money.currency !== 'USD') {
    const figure = money.amount > 0 && money.amount < 0.01 ? '<0.01' : rounded.toFixed(2);
    return `${figure} ${money.currency}`;
  }
  if (money.amount > 0 && money.amount < 0.005) return 'less than 1 cent';
  if (money.amount >= 0.005 && money.amount < 0.015) return 'about 1 cent';
  return `$${rounded.toFixed(2)}`;
}

/** A plan pool's name as a person says it: `claude-plan` is "Claude". */
function planName(pool: string): string {
  const name = pool.replace(/[-_ ]?plan$/i, '').replace(/[-_]+/g, ' ');
  return name === '' ? 'plan' : name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The plan's share, labelled as the plan's and never as the task's cost (P30 point 5):
 * `your Claude plan this week: 56% used`. A line of its own, apart from any money figure.
 */
export function planShareLine(weekly: { pool: string; used: number }): string {
  const percent = Math.round(weekly.used * 100);
  return `your ${planName(weekly.pool)} plan this week: ${percent}% used`;
}

/** The lane's model, from its lane name: `claude-code/haiku` is `haiku`. */
function modelOf(lane: string): string {
  return lane.split('/').slice(1).join('/') || lane;
}

/**
 * Money per model (P30 point 5): the compact `stats --cost` view. Each lane's money in dollars (a
 * lane with no money figure shows `-`), summed over the lanes of one model.
 */
export function moneyPerModel(groups: readonly CostGroup[]): string[][] {
  const rows = new Map<string, { runs: number; money: Money[] }>();
  for (const group of groups) {
    const model = modelOf(group.key);
    const row = rows.get(model) ?? { runs: 0, money: [] };
    row.runs += group.runs;
    for (const one of group.money) {
      const same = row.money.find((m) => m.currency === one.currency);
      if (same) same.amount += one.amount;
      else row.money.push({ ...one });
    }
    rows.set(model, row);
  }
  return [...rows].map(([model, row]) => [
    model,
    String(row.runs),
    row.money.length > 0 ? row.money.map(moneyText).join(' + ') : '-',
  ]);
}

/**
 * Tokens per model (P38 point 9): the compact `stats --tokens` view. Each model's tokens as people
 * read them (input, output and cache writes), summed over the lanes of one model.
 */
export function tokensPerModel(groups: readonly CostGroup[]): string[][] {
  const rows = new Map<string, { runs: number; tokens: number }>();
  for (const group of groups) {
    const model = modelOf(group.key);
    const row = rows.get(model) ?? { runs: 0, tokens: 0 };
    row.runs += group.runs;
    row.tokens += group.count;
    rows.set(model, row);
  }
  return [...rows].map(([model, row]) => [
    model,
    String(row.runs),
    row.tokens > 0 ? tokensText(row.tokens) : '-',
  ]);
}

/** A number of tokens or units, rounded, with thousands marked: `12,345`. */
export function amount(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

/**
 * A group as one line's cells, tokens first (P38 point 9): runs, the tokens as people read them
 * (`41k`), then the detail (reported, estimated, new, cached, output), runs counted and weighted.
 */
export function costCells(group: CostGroup): string[] {
  const split = (tokens: number): string => (tokens > 0 ? amount(tokens) : '-');
  return [
    group.key,
    String(group.runs),
    group.count > 0 ? tokensText(group.count) : '-',
    group.reported > 0 ? amount(group.reported) : '-',
    group.estimated > 0 ? `~${amount(group.estimated)} (estimate)` : '-',
    split(group.input),
    split(group.cached),
    split(group.output),
    group.counted > 0 ? String(group.counted) : '-',
    amount(group.weighted),
  ];
}

/** The header of `costCells`. */
export const COST_HEADER = [
  'runs',
  'tokens',
  'reported tokens',
  'estimated tokens',
  'new (input)',
  'cached',
  'output',
  'runs only',
  'weighted',
];
