// Quota pools without the daemon (ADR-0030 points 5 and 6; FR-13.04, FR-13.05): a limit error puts
// every lane of the run's pool out of quota until its reset; no run starts on the pool before then.
// Once the reset has passed, the next run on the pool checks it first: the tool's own report where
// it gives one with no model call (the adapter's `quotaCheck`), else that run is the probe. A failed
// check keeps the pool out until the reset it found, or the next back-off step.
import { tmpdir } from 'node:os';
import {
  ToolStepsSchema,
  WindowSharesSchema,
  type CommandOutput,
  type Limit,
  type ReportedWindow,
} from '../adapters/contract.js';
import { AppError } from '../errors.js';
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import { readLanes, type LanesFile, type LimitWindow, type Period } from '../lanes/lanes-file.js';
import {
  QUOTA_EVENTS,
  type Ledger,
  type PoolStateRow,
  type PoolWindowRow,
} from '../ledger/ledger.js';
import type { EndReason } from '../ledger/states.js';
import type { LoadedPart } from '../mods/loader.js';
import { allowedEnvironment } from '../proc/env.js';
import { findNewestFiles, readSessionFiles } from '../runs/session-files.js';
import type { ResolvedProgram } from '../proc/resolve.js';
import { runProgram } from '../proc/run.js';
import type { Settings } from '../settings/settings.js';
import { learnFromLimit, learnFromReports } from './observe.js';
import { checkThresholds } from './windows.js';

const MINUTE = 60_000;
/** The most a limit check reads of one session file, from its end (P32). */
const QUOTA_READ = 2 * 1024 * 1024;
const DAY = 24 * 60 * MINUTE;

/** The longest a window of each period stays out: a rolling window's whole length. */
export const PERIOD_MS: Record<Period, number> = {
  '5h': 5 * 60 * MINUTE,
  daily: DAY,
  weekly: 7 * DAY,
  monthly: 30 * DAY,
};

/** A window the tool reports as used up. */
export function usedUp(window: { used: number }): boolean {
  return window.used >= 1;
}

/** The wait after `attempts` failed checks (ADR-0030 point 6): the next step, the last repeating. */
export function backOffMs(steps: readonly number[], attempts: number): number {
  const minutes = steps[Math.min(Math.max(attempts, 0), steps.length - 1)] ?? 60;
  return Math.round(minutes * MINUTE);
}

export interface ResetInput {
  /** The limit error, with the reset time it gives, if any. */
  limit?: Limit | undefined;
  /** The window shares the tool reported with it. */
  reported: readonly ReportedWindow[];
  /** The pool's windows in lanes.toml. */
  windows: readonly LimitWindow[];
  /** Failed checks so far, for the back-off step. */
  attempts: number;
  steps: readonly number[];
  now: number;
}

export interface Reset {
  until: string;
  /** Where it came from: the error, a used-up window, a window's period, or the back-off. */
  from: 'error' | 'window' | 'period' | 'back-off';
}

/**
 * When a used-up pool is expected back (ADR-0030 point 5): the time the error gives; else the latest
 * reset of a window the tool reports as used up; else the shortest of the pool's windows the tool
 * reports no share for, from now; else the next back-off step.
 */
export function resetTime(input: ResetInput): Reset {
  const { now } = input;
  const later = (iso: string | undefined): number | undefined => {
    const time = iso === undefined ? NaN : Date.parse(iso);
    return Number.isFinite(time) && time > now ? time : undefined;
  };
  const at = (time: number, from: Reset['from']): Reset => ({
    until: new Date(time).toISOString(),
    from,
  });
  const given = later(input.limit?.resetAt);
  if (given !== undefined) return at(given, 'error');
  const full = input.reported
    .filter(usedUp)
    .map((window) => later(window.resetsAt))
    .filter((time) => time !== undefined);
  if (full.length > 0) return at(Math.max(...full), 'window');
  const unreported = input.windows
    .map((window) => window.period)
    .filter((period) => period !== undefined)
    .filter((period) => !input.reported.some((window) => window.period === period))
    .map((period) => PERIOD_MS[period]);
  if (unreported.length > 0) return at(now + Math.min(...unreported), 'period');
  return at(now + backOffMs(input.steps, input.attempts), 'back-off');
}

/** What the pool checks need from the harness. */
export interface PoolDeps {
  home: string;
  /** Your environment; the tool's quota report gets the allow-listed part of it. */
  env: NodeJS.ProcessEnv;
  settings: Settings;
  /** Writes as the harness (`core`). */
  ledger: Ledger;
  host: ModHost;
  /** The time now, in ms; for tests. */
  clock?: () => number;
}

/** The lane a run is on, as far as its pool goes. */
export interface PoolLane {
  name: string;
  pool: string;
}

/** The pool's lanes and windows from lanes.toml, with `lane` among them even if it isn't there. */
async function poolOf(
  home: string,
  lane: PoolLane,
): Promise<{ lanes: string[]; windows: LimitWindow[]; file?: LanesFile }> {
  let lanes: string[] = [];
  let windows: LimitWindow[] = [];
  let found: LanesFile | undefined;
  try {
    const { file } = await readLanes(home);
    found = file;
    lanes = Object.entries(file.lanes)
      .filter(([, entry]) => entry.pool === lane.pool)
      .map(([name]) => name);
    windows = file.pools[lane.pool]?.windows ?? [];
  } catch (error) {
    // A broken lanes.toml still puts the run's own lane out.
    if (!(error instanceof AppError)) throw error;
  }
  if (lane.name !== '' && !lanes.includes(lane.name)) lanes.push(lane.name);
  return { lanes, windows, ...(found ? { file: found } : {}) };
}

/** Whether a run may start on its lane's pool, and whether it's the pool's probe. */
export type PoolGate = { open: true; probe: boolean } | { open: false; until: string; why: string };

/**
 * Checks `lane`'s pool before a run (ADR-0030 point 6): open when it isn't out; shut before its
 * reset time; after it, the tool's quota report decides, or the run goes ahead as the probe.
 */
export async function openPool(
  deps: PoolDeps,
  lane: PoolLane,
  part: LoadedPart,
  program: ResolvedProgram,
  /** The run may go on for money (`paid_use`). */
  paidUse = false,
): Promise<PoolGate> {
  const { ledger } = deps;
  // Without the daemon, the run's start works the pool's percentage out (ADR-0030 point 7).
  await checkThresholds(deps, [lane.pool]);
  const state = (await ledger.poolStates()).get(lane.pool);
  if (!state || state.state === 'ready') return { open: true, probe: false };
  // Its one run takes the gate with its start, or is refused there (FR-13.18).
  if (state.state === 'probing') return { open: true, probe: true };
  // Out only because the plan would go on for money, which this run may.
  if (
    paidUse &&
    (await (await import('./paid.js')).paidPools(ledger, new Map([[lane.pool, state]]))).size > 0
  ) {
    return { open: true, probe: false };
  }
  const now = deps.clock?.() ?? Date.now();
  const shut = (until: string): PoolGate => ({
    open: false,
    until,
    why: `pool ${lane.pool} is out of quota until ${until}`,
  });
  if (state.until !== null && Date.parse(state.until) > now) return shut(state.until);
  const checked = await checkReset(deps, lane, state, { part, program });
  return checked.state === 'probing' ? { open: true, probe: true } : shut(checked.until!);
}

/**
 * The check for an out pool's reset once its reset time has passed (ADR-0030 point 6, FR-13.18):
 * the tool's own report with no model call (the adapter's `quotaCheck`), when it has one; with
 * none, or a report with no window used up, the pool is `probing`; a window still used up keeps it
 * out until the reset the report gives, or the next back-off step. The daemon makes it when it's
 * due, and the next run on the pool otherwise; never every cycle.
 */
export async function checkReset(
  deps: PoolDeps,
  lane: PoolLane,
  state: PoolStateRow,
  tool: { part: LoadedPart; program: ResolvedProgram } | undefined,
): Promise<{ state: 'probing' | 'out'; until?: string }> {
  const { ledger } = deps;
  const now = deps.clock?.() ?? Date.now();
  const all = tool ? await quotaReport(deps, tool.part, tool.program) : [];
  const { lanes, windows, file } = await poolOf(deps.home, lane);
  const reported = file ? (await import('./own-windows.js')).ownWindows(file, lane.pool, all) : all;
  // Past the reset, or the tool says quota is back: the pool is `probing`, and its next run is
  // its one run (FR-13.18, R02 B6).
  if (reported.length === 0 || !reported.some(usedUp)) {
    await ledger.setPool({
      pool: lane.pool,
      event: QUOTA_EVENTS.probing,
      state: 'probing',
      lanes,
      attempts: state.attempts,
      detail:
        reported.length === 0
          ? { via: 'reset passed', until: state.until }
          : { via: 'report', windows: reported },
    });
    // A new report moves the pool's windows (ADR-0030 points 4 and 7).
    if (reported.length > 0) {
      await learnFromReports(deps, lane.pool);
      await checkThresholds(deps, [lane.pool]);
    }
    return { state: 'probing' };
  }
  const attempts = state.attempts + 1;
  const reset = resetTime({
    reported,
    windows,
    attempts,
    steps: deps.settings.quota.resetCheckMinutes,
    now,
  });
  await ledger.setPool({
    pool: lane.pool,
    event: QUOTA_EVENTS.check,
    state: 'out',
    lanes,
    until: reset.until,
    attempts,
    detail: { via: 'report', windows: reported, reset_from: reset.from },
  });
  return { state: 'out', until: reset.until };
}

/** How a run on the pool ended, as far as the pool goes. */
export interface PoolRunEnd {
  run: string;
  reason: EndReason;
  limit?: Limit | undefined;
  /** The window shares the tool reported during the run. */
  windows?: readonly ReportedWindow[] | undefined;
  /** The run was the pool's probe (`openPool`). */
  probe: boolean;
  /** The plan was used up and the run went, or would have gone, on for money. */
  paid?: { resetAt?: string | undefined } | undefined;
}

/**
 * Counts the pool as empty when its plan is used up and the company would go on for money. A run
 * that may spend still uses it (`paidPools`). Returns until when, and whether it was so already.
 */
export async function emptyForPaidUse(
  deps: PoolDeps,
  lane: PoolLane,
  paid: { resetAt?: string | undefined },
  run: string,
): Promise<{ until: string; again: boolean }> {
  const { ledger } = deps;
  const state = (await ledger.poolStates()).get(lane.pool);
  const { paidCursor, paidPools } = await import('./paid.js');
  const again = (await paidPools(ledger, new Map(state ? [[lane.pool, state]] : []))).size > 0;
  const { lanes, windows } = await poolOf(deps.home, lane);
  const reset = resetTime({
    limit: { limited: true, resetAt: paid.resetAt },
    reported: [],
    windows,
    attempts: 0,
    steps: deps.settings.quota.resetCheckMinutes,
    now: deps.clock?.() ?? Date.now(),
  });
  await ledger.setPool({
    pool: lane.pool,
    event: QUOTA_EVENTS.threshold,
    state: 'out',
    lanes,
    until: reset.until,
    attempts: 0,
    detail: {
      reached: 'limit',
      reason: 'paid',
      run,
      lane: lane.name,
      reset_from: reset.from,
    },
  });
  await ledger.setCursor(paidCursor(lane.pool), reset.until);
  return { until: reset.until, again };
}

/**
 * Records what a run's end means for its pool: a limit error puts every lane of the pool out until
 * its reset, with the pool's latest window shares (ADR-0030 point 5); a probe that worked without
 * hitting the limit (a report, or `stuck`) brings the pool back (point 6).
 */
export async function afterPoolRun(deps: PoolDeps, lane: PoolLane, end: PoolRunEnd): Promise<void> {
  const { ledger } = deps;
  if (end.paid) {
    await checkThresholds(deps, [lane.pool]);
    return;
  }
  if (end.reason === 'out-of-quota') {
    // A real limit holds for every run, those that may spend money too.
    const { paidCursor } = await import('./paid.js');
    await ledger.setCursor(paidCursor(lane.pool), '');
    const state = (await ledger.poolStates()).get(lane.pool);
    const attempts = state?.state === 'out' || state?.state === 'probing' ? state.attempts + 1 : 0;
    const { lanes, windows } = await poolOf(deps.home, lane);
    const reset = resetTime({
      limit: end.limit,
      reported: end.windows ?? [],
      windows,
      attempts,
      steps: deps.settings.quota.resetCheckMinutes,
      now: deps.clock?.() ?? Date.now(),
    });
    const shares = (await ledger.poolWindows()).get(lane.pool) ?? [];
    await ledger.setPool({
      pool: lane.pool,
      event: QUOTA_EVENTS.threshold,
      state: 'out',
      lanes,
      until: reset.until,
      attempts,
      detail: {
        reached: 'limit',
        reason: 'limit',
        run: end.run,
        lane: lane.name,
        reset_from: reset.from,
        ...(end.limit?.message === undefined ? {} : { message: end.limit.message }),
        shares: shares.map(share),
      },
    });
    // The limit is an observation of the window it ran out in (ADR-0030 point 4).
    await learnFromLimit(deps, lane.pool, {
      resetAt: end.limit?.resetAt,
      usedUp: (end.windows ?? []).some(usedUp),
    });
    return;
  }
  if (
    end.probe &&
    (end.reason === 'report' || end.reason === 'finished' || end.reason === 'stuck')
  ) {
    const { lanes } = await poolOf(deps.home, lane);
    await ledger.setPool({
      pool: lane.pool,
      event: QUOTA_EVENTS.reset,
      state: 'ready',
      lanes,
      detail: { via: 'run', run: end.run },
    });
  }
  // The tool's report of its windows is an observation once their shares moved (point 4).
  if ((end.windows ?? []).length > 0) await learnFromReports(deps, lane.pool);
  // The run's usage moved the pool's windows: past its spare threshold, or back below (point 7).
  await checkThresholds(deps, [lane.pool]);
}

/** A cached window as stored on a `quota.threshold` row: the pool's usage at that moment. */
function share(window: PoolWindowRow): Record<string, unknown> {
  return {
    name: window.name,
    used: window.used,
    ...(window.period === null ? {} : { period: window.period }),
    ...(window.resetsAt === null ? {} : { resetsAt: window.resetsAt }),
    at: window.at,
  };
}

/** What a tool's own check of its limits found (P32). */
export interface QuotaCheck {
  /** False when the adapter has no check with no model call (no steps): only a turn tells. */
  has: boolean;
  windows: ReportedWindow[];
  /** Why a check it has found nothing, when it threw. */
  failed?: string;
}

/**
 * The tool's own check of its window shares, with no model call (the adapter's `quotaCheck` and
 * `parseQuota`). Its steps are commands to run and the newest of the tool's own session files to
 * read, yours outside antctl included (P32); `parseQuota` gets the files newest first.
 */
export async function quotaCheck(
  deps: PoolDeps,
  part: LoadedPart,
  program: ResolvedProgram,
): Promise<QuotaCheck> {
  let steps;
  try {
    steps = await callChecked(deps.host, part, 'quotaCheck', [], ToolStepsSchema);
  } catch (error) {
    // An adapter without the check: the run is the probe.
    if (!(error instanceof HostCallError)) throw error;
    return { has: false, windows: [] };
  }
  if (!steps.commands?.length && !steps.files?.length) return { has: false, windows: [] };
  try {
    const base = allowedEnvironment(deps.settings.runs.baseEnvironment, deps.env);
    const outputs: Record<string, CommandOutput> = {};
    for (const command of steps.commands ?? []) {
      outputs[command.id] = await runProgram({
        program: program.program,
        args: [...program.prefix, ...command.args],
        env: { ...base, ...(command.env ?? {}) },
        cwd: tmpdir(),
        ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
        timeoutMs: Math.round((command.timeoutSeconds ?? 30) * 1000),
      });
    }
    const files = await readSessionFiles(findNewestFiles(steps.files ?? [], deps.env), QUOTA_READ);
    const windows = await callChecked(
      deps.host,
      part,
      'parseQuota',
      [{ outputs, files }],
      WindowSharesSchema,
    );
    return { has: true, windows };
  } catch (error) {
    // One that failed: the run is the probe.
    if (!(error instanceof HostCallError)) throw error;
    return { has: true, windows: [], failed: error.message };
  }
}

/** The windows of `quotaCheck`; none when the tool can't give them, or its report didn't come. */
async function quotaReport(
  deps: PoolDeps,
  part: LoadedPart,
  program: ResolvedProgram,
): Promise<ReportedWindow[]> {
  return (await quotaCheck(deps, part, program)).windows;
}
