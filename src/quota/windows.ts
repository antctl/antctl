// A pool's windows as they stand now (ADR-0030 points 2, 3, 7; FR-13.06, FR-13.07, FR-13.09; P10
// points 0.1, 0.2 and 0.6): each window's name, span, size and share used, from lanes.toml, the
// tool's latest report of each window and antctl's own usage rows; the pool's percentage (its
// highest window's) and whether it has spare quota. A reported window's share is the tool's latest
// share plus antctl's weighted usage since that report over the window's size, so it moves
// between reports; a default window's is antctl's weighted usage in its span over its size. A
// window with no size yet counts as 0% and shows `unknown`. Crossing the spare threshold, and
// dropping back below it, are `quota.threshold` and `quota.freed` rows.
import { weightedAmount } from '../limits/check.js';
import {
  DEFAULT_EXPIRING_HOURS,
  DEFAULT_EXPIRING_THRESHOLD,
  DEFAULT_SPARE_THRESHOLD,
  PERIODS,
  cacheReadWeight,
  readLanes,
  type LanesFile,
  type LimitWindow,
  type Period,
  type Pool,
} from '../lanes/lanes-file.js';
import { QUOTA_EVENTS, type Ledger, type PoolWindowRow } from '../ledger/ledger.js';
import { AppError } from '../errors.js';
import { PERIOD_MS } from './pools.js';

const MINUTE = 60_000;

function isPeriod(value: unknown): value is Period {
  return (PERIODS as readonly unknown[]).includes(value);
}

/** One run's usage on a pool, weighted by its lane (FR-13.07). */
export interface PoolUsage {
  lane: string;
  agent: string | null;
  /** The run's task; none for a run without one. */
  task?: string | null;
  /** The project of the run's task (FR-03.24); none for a run without a task. */
  project?: string | null;
  /** When it was recorded, in ms. */
  at: number;
  /** Tokens times the lane's weight. */
  amount: number;
}

/** A window of a pool now. */
export interface WindowState {
  name: string;
  source: 'reported' | 'default';
  period: Period | null;
  /** Its length in ms; null when neither lanes.toml nor the tool says it. */
  length: number | null;
  /** Where its current span starts, in ms; null without a length. */
  start: number | null;
  /** When it resets (a fixed window, moved on to the current one); null for a rolling one. */
  resetsAt: number | null;
  /** What counts as 100% of it, in weighted units: `quota_estimate`; none until it's known. */
  size: number | undefined;
  /** Share used now (0 to 1, or more); 0 while `known` is false. */
  used: number;
  /** False while nothing tells its share: no current report and no size. */
  known: boolean;
  /** The tool's latest report for it, when it's in the current span. */
  reported: { used: number; at: number } | null;
  /** antctl's weighted usage in its span (or since its report, when its span is unknown). */
  counted: number;
  /** Its index among the pool's windows in lanes.toml, when it's there. */
  index: number | null;
}

/** A pool now: its windows, its percentage and whether it has spare quota (FR-13.09). */
export interface PoolView {
  pool: string;
  /** Its spare threshold, in percent. */
  threshold: number;
  windows: WindowState[];
  /** The highest window's share used, in percent (0 when none is known). */
  percent: number;
  /** The window with that share, if any. */
  highest: string | null;
  /** Every window below its threshold: a weekly or monthly one's is higher in its last hours. */
  spare: boolean;
  /** When a weekly or monthly window in its last hours resets, with room left in it (ms). */
  expiring: number | null;
}

/** A window lanes.toml sets, paired with the tool's latest report of it, if any. */
interface Paired {
  name: string;
  config: LimitWindow | null;
  index: number | null;
  report: PoolWindowRow | null;
}

/**
 * Pairs lanes.toml's windows with the tool's reports: by name, else by period, else a window with
 * neither takes the first report left; each report left over is a window of its own.
 */
export function pairWindows(
  configured: readonly LimitWindow[],
  reports: readonly PoolWindowRow[],
): Paired[] {
  const left = [...reports];
  const take = (match: (row: PoolWindowRow) => boolean): PoolWindowRow | null => {
    const at = left.findIndex(match);
    return at < 0 ? null : left.splice(at, 1)[0]!;
  };
  const pairs: Paired[] = configured.map((config, index) => ({
    name: config.name ?? '',
    config,
    index,
    report: null,
  }));
  for (const pair of pairs) {
    if (pair.config?.name !== undefined)
      pair.report = take((row) => row.name === pair.config!.name);
  }
  for (const pair of pairs) {
    const period = pair.config?.period;
    if (pair.report || pair.config?.name !== undefined || period === undefined) continue;
    pair.report = take((row) => row.period === period);
  }
  for (const pair of pairs) {
    if (pair.report || pair.config?.name !== undefined || pair.config?.period !== undefined) {
      continue;
    }
    pair.report = take(() => true);
  }
  for (const pair of pairs) {
    // A window without a name takes its report's, else its period.
    if (pair.name === '') pair.name = pair.report?.name ?? pair.config?.period ?? 'window';
  }
  return [
    ...pairs,
    ...left.map((report) => ({ name: report.name, config: null, index: null, report })),
  ];
}

/** A window's span at `now`: its length, start, and its current reset for a fixed one. */
function spanOf(
  pair: Paired,
  now: number,
): { period: Period | null; length: number | null; start: number | null; resetsAt: number | null } {
  const { config, report } = pair;
  const period =
    config?.period ?? (isPeriod(report?.period) ? (report!.period as Period) : null) ?? null;
  const length =
    report?.minutes != null && report.minutes > 0
      ? report.minutes * MINUTE
      : period !== null
        ? PERIOD_MS[period]
        : null;
  if (length === null) return { period, length, start: null, resetsAt: null };
  const reported = report?.resetsAt == null ? NaN : Date.parse(report.resetsAt);
  if (!Number.isFinite(reported)) return { period, length, start: now - length, resetsAt: null };
  // A fixed window: moved on to the current one when it has reset since.
  const resetsAt =
    reported > now ? reported : reported + (Math.floor((now - reported) / length) + 1) * length;
  return { period, length, start: resetsAt - length, resetsAt };
}

/** The most of `window` low work may use at `now`, in percent, and whether that is its last hours' rule. */
export function lowLimit(
  config: Pool | undefined,
  window: Pick<WindowState, 'period' | 'resetsAt'>,
  now: number,
): { percent: number; expiring: boolean } {
  const threshold = config?.spare_threshold ?? DEFAULT_SPARE_THRESHOLD;
  const late = config?.expiring_threshold ?? DEFAULT_EXPIRING_THRESHOLD;
  const hours = config?.expiring_hours ?? DEFAULT_EXPIRING_HOURS;
  const long = window.period === 'weekly' || window.period === 'monthly';
  const expiring =
    long &&
    late > threshold &&
    window.resetsAt !== null &&
    window.resetsAt - now <= hours * 3_600_000;
  return { percent: expiring ? late : threshold, expiring };
}

/** The pool's windows, percentage and spare quota at `now` (ADR-0030 point 2). */
export function poolView(input: {
  pool: string;
  config: Pool | undefined;
  reports: readonly PoolWindowRow[];
  usage: readonly PoolUsage[];
  now: number;
}): PoolView {
  const { now } = input;
  const threshold = input.config?.spare_threshold ?? DEFAULT_SPARE_THRESHOLD;
  const windows: WindowState[] = [];
  for (const pair of pairWindows(input.config?.windows ?? [], input.reports)) {
    const span = spanOf(pair, now);
    const estimate = pair.config?.quota_estimate;
    const size = estimate !== undefined && estimate > 0 ? estimate : undefined;
    const at = pair.report ? Date.parse(pair.report.at) : NaN;
    // A report counts until the reset it gave: a fixed window that reset since drops it.
    const reportedReset = pair.report?.resetsAt == null ? NaN : Date.parse(pair.report.resetsAt);
    const current =
      pair.report !== null &&
      Number.isFinite(at) &&
      (!Number.isFinite(reportedReset) || reportedReset > now);
    const sum = (from: number): number =>
      input.usage
        .filter((one) => one.at > from && one.at <= now)
        .reduce((n, one) => n + one.amount, 0);
    let used = 0;
    let known = false;
    let counted = 0;
    if (current) {
      counted = sum(span.start ?? at);
      used = pair.report!.used + (size === undefined ? 0 : sum(at) / size);
      known = true;
    } else if (span.start !== null) {
      counted = sum(span.start);
      if (size !== undefined) {
        used = counted / size;
        known = true;
      }
    }
    windows.push({
      name: pair.name,
      source: pair.config?.source ?? 'reported',
      period: span.period,
      length: span.length,
      start: span.start,
      resetsAt: span.resetsAt,
      size,
      used,
      known,
      reported: current ? { used: pair.report!.used, at } : null,
      counted,
      index: pair.index,
    });
  }
  let percent = 0;
  let highest: string | null = null;
  for (const window of windows) {
    if (window.known && window.used * 100 >= percent) {
      percent = window.used * 100;
      highest = window.name;
    }
  }
  return {
    pool: input.pool,
    threshold,
    windows,
    percent,
    highest,
    spare: windows.every(
      (window) => window.used * 100 < lowLimit(input.config, window, now).percent,
    ),
    expiring: windows
      .filter((window) => {
        const limit = lowLimit(input.config, window, now);
        return window.known && limit.expiring && window.used * 100 < limit.percent;
      })
      .reduce<number | null>((at, one) => Math.min(at ?? Infinity, one.resetsAt!), null),
  };
}

/** The earliest time a pool's view reads usage from: its spans' and its reports' oldest. */
function usageSince(
  config: Pool | undefined,
  reports: readonly PoolWindowRow[],
  now: number,
): number {
  let since = now;
  for (const pair of pairWindows(config?.windows ?? [], reports)) {
    const span = spanOf(pair, now);
    if (span.start !== null) since = Math.min(since, span.start);
    const at = pair.report ? Date.parse(pair.report.at) : NaN;
    if (Number.isFinite(at)) since = Math.min(since, at);
  }
  return since;
}

/** Every pool lanes.toml or the ledger knows, its lanes' first. */
export function poolNames(lanes: LanesFile, reported: Iterable<string> = []): string[] {
  return [
    ...new Set([
      ...Object.values(lanes.lanes).map((lane) => lane.pool),
      ...Object.keys(lanes.pools),
      ...reported,
    ]),
  ];
}

/** The pools' views now (all of them, or `only`), from lanes.toml and the ledger. */
export async function readPoolViews(
  ledger: Ledger,
  lanes: LanesFile,
  now: number,
  only?: readonly string[],
): Promise<Map<string, PoolView & { usage: PoolUsage[] }>> {
  const reported = await ledger.poolWindows();
  const out = new Map<string, PoolView & { usage: PoolUsage[] }>();
  for (const pool of only ?? poolNames(lanes, reported.keys())) {
    const config = lanes.pools[pool];
    const reports = reported.get(pool) ?? [];
    const since = usageSince(config, reports, now);
    const cached = cacheReadWeight(lanes, pool);
    const usage = (await ledger.usageIn(pool, new Date(since).toISOString())).map(
      (row): PoolUsage => ({
        lane: row.lane,
        agent: row.agent,
        task: row.task,
        project: row.project,
        at: Date.parse(row.at),
        amount: weightedAmount(row, lanes.lanes[row.lane]?.weight ?? 1, cached),
      }),
    );
    out.set(pool, { ...poolView({ pool, config, reports, usage, now }), usage });
  }
  return out;
}

/** A window as a short phrase: `five_hour 25% (resets …)`, or `seven_day unknown`. */
export function windowPhrase(window: WindowState): string {
  if (!window.known) return `${window.name} unknown`;
  const resets =
    window.resetsAt === null
      ? ''
      : ` (resets ${new Date(window.resetsAt).toISOString().slice(0, 16).replace('T', ' ')}Z)`;
  return `${window.name} ${Math.round(window.used * 100)}%${resets}`;
}

/** What `checkThresholds` wrote: each pool that crossed its threshold, and which way. */
export type Crossing = { pool: string; to: 'above' | 'below'; percent: number };

/**
 * Works out each pool's percentage again and records a crossing of its spare threshold (ADR-0030
 * point 7, P10 point 0.6): upward a `quota.threshold` row with `reason = "spare"`, back below a
 * `quota.freed` row, which the dispatcher acts on. A pool never recorded as above starts below.
 * Called after usage or a report is recorded, at a run's start, and every daemon cycle.
 */
export async function checkThresholds(
  deps: { ledger: Ledger; home: string; clock?: (() => number) | undefined },
  only?: readonly string[],
): Promise<Crossing[]> {
  let lanes: LanesFile;
  try {
    lanes = (await readLanes(deps.home)).file;
  } catch (error) {
    // A broken lanes.toml has no thresholds to check; the command reading it says so.
    if (error instanceof AppError) return [];
    throw error;
  }
  const now = deps.clock?.() ?? Date.now();
  const views = await readPoolViews(deps.ledger, lanes, now, only);
  const crossed: Crossing[] = [];
  for (const view of views.values()) {
    const above = !view.spare;
    const was = (await deps.ledger.lastCrossing(view.pool)) === 'above';
    if (above === was) continue;
    const shares = view.windows
      .filter((window) => window.known)
      .map((window) => ({ name: window.name, used: Math.round(window.used * 10_000) / 10_000 }));
    await deps.ledger.append({
      type: above ? QUOTA_EVENTS.threshold : QUOTA_EVENTS.freed,
      body: {
        pool: view.pool,
        ...(above ? { reason: 'spare', window: view.highest } : {}),
        percent: Math.round(view.percent * 100) / 100,
        threshold: view.threshold,
        shares,
      },
    });
    crossed.push({ pool: view.pool, to: above ? 'above' : 'below', percent: view.percent });
  }
  return crossed;
}
