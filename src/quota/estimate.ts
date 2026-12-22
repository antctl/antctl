// A window's size before one is learned (FR-13.06, FR-13.19; ADR-0030 point 4), worked out when it's
// needed and never stored: while a window's reported share moved by Δ, antctl used N weighted tokens,
// so its size is at least N ÷ Δ. Your own use of the tool moves the share without antctl's tokens, so
// the figure can only be too small, and a budget held to it stops early, never late. Only budgets use
// it. Here too: which plans can't hold a budget because nothing tells how big they are, and the
// largest single run of a pool, below which no size is believed.
import { cacheReadWeight, type LanesFile } from '../lanes/lanes-file.js';
import { QUOTA_EVENTS, type Ledger } from '../ledger/ledger.js';
import { weightedAmount } from '../limits/check.js';
import { budgetShare, type LimitValue } from '../limits/keys.js';
import { limitsOf } from '../limits/limits.js';
import { pairWindows } from './windows.js';

/** How many of a pool's latest observations an estimate looks at. */
const ESTIMATE_OVER = 100;
/** Tools round a share to a whole percent, so a move may really be this much larger. */
const ROUNDING = 0.01;

/** The most one run ever used on `pool`, in weighted units: a window holds at least that. */
export async function largestRun(ledger: Ledger, lanes: LanesFile, pool: string): Promise<number> {
  const cached = cacheReadWeight(lanes, pool);
  let most = 0;
  for (const row of await ledger.usageIn(pool, '')) {
    if (row.unit !== 'tokens') continue;
    most = Math.max(most, weightedAmount(row, lanes.lanes[row.lane]?.weight ?? 1, cached));
  }
  return most;
}

/**
 * The least size each of `pool`'s windows can have, by window name, from its reports so far; a
 * window with no usable observation has none. A run counts only when it began after the first of the
 * two reports: a longer one spent part of its tokens before the share began to move.
 */
export async function sizeEstimates(
  ledger: Ledger,
  lanes: LanesFile,
  pool: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const spans: { window: string; from: number; to: number; delta: number }[] = [];
  const rows = await ledger.poolRows(pool, [QUOTA_EVENTS.observation], { limit: ESTIMATE_OVER });
  for (const row of rows) {
    const body = row.body as Record<string, unknown>;
    const at = (end: unknown): number => Date.parse(String((end as { at?: unknown } | null)?.at));
    const from = at(body.from);
    const to = at(body.to);
    if (body.kind !== 'report' || typeof body.window !== 'string') continue;
    if (typeof body.delta !== 'number' || !Number.isFinite(from) || !Number.isFinite(to)) continue;
    spans.push({ window: body.window, from, to, delta: body.delta });
  }
  if (spans.length === 0) return out;
  const cached = cacheReadWeight(lanes, pool);
  const since = new Date(Math.min(...spans.map((span) => span.from))).toISOString();
  const usage = (await ledger.usageIn(pool, since))
    .filter((row) => row.unit === 'tokens')
    .map((row) => ({
      at: Date.parse(row.at),
      began: row.startedAt === null ? NaN : Date.parse(row.startedAt),
      amount: weightedAmount(row, lanes.lanes[row.lane]?.weight ?? 1, cached),
    }));
  for (const span of spans) {
    const used = usage
      .filter((one) => one.began >= span.from && one.at <= span.to)
      .reduce((sum, one) => sum + one.amount, 0);
    const size = Math.floor(used / (span.delta + ROUNDING));
    if (size > (out.get(span.window) ?? 0)) out.set(span.window, size);
  }
  // One that a single run already went past says only that you used the tool yourself meanwhile.
  const least = await largestRun(ledger, lanes, pool);
  for (const [window, size] of out) if (size < least) out.delete(window);
  return out;
}

/** What a budget can do on one plan. */
export interface BudgetHold {
  pool: string;
  /** The windows with a size, the ones held to an estimate, and the ones nothing is known of. */
  sized: string[];
  estimated: string[];
  unknown: string[];
}

/** What a budget can do on each plan with a lane that may get work, or on `pools` only. */
export async function budgetHolds(
  ledger: Ledger,
  lanes: LanesFile,
  pools?: readonly string[],
): Promise<BudgetHold[]> {
  const states = await ledger.laneStates();
  const names =
    pools ??
    new Set(
      Object.entries(lanes.lanes)
        .filter(([name]) => ['ready', 'out-of-quota'].includes(states.get(name)?.state ?? ''))
        .map(([, lane]) => lane.pool),
    );
  const reported = await ledger.poolWindows();
  const out: BudgetHold[] = [];
  for (const pool of names) {
    const hold: BudgetHold = { pool, sized: [], estimated: [], unknown: [] };
    const estimates = await sizeEstimates(ledger, lanes, pool);
    for (const pair of pairWindows(lanes.pools[pool]?.windows ?? [], reported.get(pool) ?? [])) {
      const size = pair.config?.quota_estimate;
      if (size !== undefined && size > 0) hold.sized.push(pair.name);
      else if (estimates.has(pair.name)) hold.estimated.push(pair.name);
      else hold.unknown.push(pair.name);
    }
    out.push(hold);
  }
  return out;
}

/** True when a budget holds on some window of the plan. */
export function canHold(hold: BudgetHold): boolean {
  return hold.sized.length + hold.estimated.length > 0;
}

/** Every `budget` set on a person, process or project now. */
export async function budgetsSet(ledger: Ledger): Promise<{ on: string; value: LimitValue }[]> {
  const targets = [
    ...(await ledger.agents()).filter((one) => one.retiredAt === null).map((one) => one.ref),
    ...(await ledger.projects()).map((one) => `project:${one.name}`),
  ];
  const limits = await limitsOf(ledger, targets);
  return targets.flatMap((on) => {
    const entry = limits.get(on)?.get('budget');
    return entry ? [{ on, value: entry.value }] : [];
  });
}

/**
 * What to say about a budget's plans (FR-13.19): the ones it isn't enforced on, and, with
 * `details`, the ones held to an estimate; empty when it holds everywhere.
 */
export function budgetNotes(
  value: LimitValue,
  holds: readonly BudgetHold[],
  details = true,
): string[] {
  const mine = holds.filter((hold) => Number.isFinite(budgetShare(value, hold.pool)));
  const none = mine.filter((hold) => !canHold(hold)).map((hold) => hold.pool);
  const lines: string[] = [];
  if (none.length > 0) {
    lines.push(
      `this budget isn't enforced on ${none.join(', ')} yet: ${none.length === 1 ? "its size isn't" : "their sizes aren't"} known`,
    );
  }
  if (!details) return lines;
  const guessed = mine
    .filter((hold) => hold.estimated.length > 0)
    .map((hold) => `${hold.pool} (${hold.estimated.join(', ')})`);
  if (guessed.length > 0) {
    lines.push(
      `on ${guessed.join(', ')} it uses an estimated size, which can only be too small: work may stop early, never late`,
    );
  }
  const partly = mine
    .filter((hold) => canHold(hold) && hold.unknown.length > 0)
    .map((hold) => `${hold.pool}'s ${hold.unknown.join(', ')}`);
  if (partly.length > 0) lines.push(`not held yet, with no size known: ${partly.join('; ')}`);
  return lines;
}
