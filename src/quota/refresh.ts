// A tool's limits checked again on their own (P32, ADR-0030 point 13, FR-13.24): the window shares move
// after one of antctl's own runs on the tool, but usage from your sessions outside antctl, and the
// passing of time, show only if the tool is asked. While the fleet is on, the daemon asks each
// ready tool whose latest report is older than `[quota] refresh_minutes`, with no model call where
// the tool allows it (the adapter's `quotaCheck`: its own usage report, or its own session records);
// `status` does the same with no daemon, at most once per interval. A tool that tells only in a
// turn gets one one-word turn on its cheapest lane when its report is older than
// `[quota] turn_check_minutes`, only through `turn`, which only the daemon gives. Each check that
// says something new is a `quota.report` row, found or not, and one that doesn't moves the time of
// the last, so the next waits its interval; a failed one is told in the results, never raised, and
// the shown age keeps growing.
import { TestModelSchema, type ReportedWindow } from '../adapters/contract.js';
import { HostCallError, callChecked } from '../host/client.js';
import { readLanes, type Lane, type LimitWindow } from '../lanes/lanes-file.js';
import { QUOTA_EVENTS } from '../ledger/ledger.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';
import type { ResolvedProgram } from '../proc/resolve.js';
import { quotaCheck, type PoolDeps } from './pools.js';
import { repairWindows } from './own-windows.js';
import { checkThresholds } from './windows.js';

const MINUTE = 60_000;

/** What the limit checks need: the pool checks' own, and the adapters. */
export interface RefreshDeps extends PoolDeps {
  loader: PartsLoader;
}

/** The lane a check turn runs on, with its tool. */
export interface TurnPick {
  name: string;
  lane: Lane;
  part: LoadedPart;
  program: ResolvedProgram;
}

/** How a check turn ended; `reason` is its run's end. */
export interface TurnEnd {
  reason: string;
  why?: string | undefined;
}

export interface RefreshOptions {
  /**
   * Runs the check turn (the daemon's, while the fleet is on); none, and a tool that tells only in
   * a turn is left alone (no daemon, or the fleet is off).
   */
  turn?: ((pick: TurnPick) => Promise<TurnEnd>) | undefined;
  /** Check these tools only. */
  tools?: readonly string[] | undefined;
  /** Only say which tools are due, with no check made: what `status` asks before it opens more. */
  dueOnly?: boolean | undefined;
}

/** One tool's check, as the daemon logs it. */
export interface Refreshed {
  tool: string;
  via: 'report' | 'turn';
  pools: string[];
  /** How many windows the check reported. */
  windows: number;
  /** Why it found none, when it didn't. */
  failed?: string;
}

/**
 * Whether a check is due: the latest of the tool's last report (`reportedAt`) and its last try
 * (`triedAt`, found or not) is `everyMs` old or more; a tool never reported or tried is due.
 */
export function checkDue(input: {
  now: number;
  reportedAt?: number | undefined;
  triedAt?: number | undefined;
  everyMs: number;
}): boolean {
  const last = Math.max(input.reportedAt ?? -Infinity, input.triedAt ?? -Infinity);
  return input.now - last >= input.everyMs;
}

/**
 * Splits a tool's reported windows over its pools, each window to one: the pool its adapter gives
 * it, when that pool is in use (one not asked about now takes none); else the first pool whose
 * windows lanes.toml names it; the rest go to the pools that name none (so one tool with two pools,
 * each naming its own windows, gets each its own, as after a run).
 */
export function windowsByPool(
  windows: readonly ReportedWindow[],
  pools: ReadonlyMap<string, readonly LimitWindow[]>,
  /** The pools lanes use; those of `pools` when not given. */
  used: ReadonlySet<string> = new Set(pools.keys()),
): Map<string, ReportedWindow[]> {
  const out = new Map<string, ReportedWindow[]>();
  const claimed = new Set<ReportedWindow>();
  const owned = (window: ReportedWindow): boolean =>
    window.pool !== undefined && used.has(window.pool);
  for (const window of windows) if (owned(window)) claimed.add(window);
  const unnamed: string[] = [];
  for (const [pool, configured] of pools) {
    const names = new Set(configured.map((one) => one.name).filter((name) => name !== undefined));
    const given = windows.filter((window) => owned(window) && window.pool === pool);
    if (names.size === 0) {
      unnamed.push(pool);
      out.set(pool, given);
      continue;
    }
    const own = windows.filter((window) => names.has(window.name) && !claimed.has(window));
    own.forEach((window) => claimed.add(window));
    out.set(pool, [...given, ...own]);
  }
  for (const pool of unnamed)
    out.set(pool, [...out.get(pool)!, ...windows.filter((window) => !claimed.has(window))]);
  return out;
}

/** The time of an ISO text, in ms; undefined when it isn't one. */
function timeOf(iso: string | undefined): number | undefined {
  const time = iso === undefined ? NaN : Date.parse(iso);
  return Number.isFinite(time) ? time : undefined;
}

/**
 * Checks the limits of each ready tool whose latest report is old (P32). Returns what each check
 * did; nothing for a tool whose report is fresh, which costs no program, no file read and no model.
 */
export async function refreshLimits(
  deps: RefreshDeps,
  options: RefreshOptions = {},
): Promise<Refreshed[]> {
  const { ledger, settings } = deps;
  const now = deps.clock?.() ?? Date.now();
  const refreshMs = settings.quota.refreshMinutes * MINUTE;
  const turnMs = settings.quota.turnCheckMinutes * MINUTE;
  const { file } = await readLanes(deps.home);
  const states = await ledger.laneStates();
  const poolStates = await ledger.poolStates();
  const reported = await ledger.poolWindows();

  // Each tool's ready lanes, and the pools of those that aren't out of quota.
  const byTool = new Map<string, [string, Lane][]>();
  for (const [name, lane] of Object.entries(file.lanes)) {
    if (options.tools !== undefined && !options.tools.includes(lane.tool)) continue;
    if (states.get(name)?.state !== 'ready') continue;
    const state = poolStates.get(lane.pool)?.state;
    if (state === 'out' || state === 'probing') continue;
    byTool.set(lane.tool, [...(byTool.get(lane.tool) ?? []), [name, lane]]);
  }
  const done: Refreshed[] = [];
  for (const tool of [...byTool.keys()].sort()) {
    const lanes = byTool.get(tool)!;
    const pools = [...new Set(lanes.map(([, lane]) => lane.pool))];
    // The latest report of any of its pools, and the latest try (found or not).
    let reportedAt: number | undefined;
    let triedAt: number | undefined;
    let turnTriedAt: number | undefined;
    let silent = true;
    let told: boolean | undefined;
    for (const pool of pools) {
      for (const window of reported.get(pool) ?? []) {
        reportedAt = Math.max(reportedAt ?? -Infinity, timeOf(window.at) ?? -Infinity);
      }
      for (const row of await ledger.poolRows(pool, [QUOTA_EVENTS.report], { limit: 12 })) {
        const body = row.body as { via?: unknown; told?: unknown };
        const at = timeOf(row.at) ?? -Infinity;
        triedAt = Math.max(triedAt ?? -Infinity, at);
        if (body.via === 'turn') turnTriedAt = Math.max(turnTriedAt ?? -Infinity, at);
        if (body.told === false) told = false;
      }
      for (const via of ['report', 'turn'] as const) {
        const at = timeOf(await ledger.limitCheckRepeatedAt(pool, via));
        if (at === undefined) continue;
        triedAt = Math.max(triedAt ?? -Infinity, at);
        if (via === 'turn') turnTriedAt = Math.max(turnTriedAt ?? -Infinity, at);
      }
      if ((reported.get(pool) ?? []).length > 0) silent = false;
    }
    if (reportedAt === -Infinity) reportedAt = undefined;
    // A turn check found that the tool tells no windows in a turn, and none ever came: no more.
    const mute = told === false && silent;
    // A tool with several pools is asked once whatever its last report's age, so a window on the
    // wrong pool is put right at the update.
    const ownedCursor = `windows-owned:${tool}`;
    const several =
      new Set(
        Object.values(file.lanes)
          .filter((lane) => lane.tool === tool)
          .map((lane) => lane.pool),
      ).size > 1;
    const unasked = several && (await ledger.cursor(ownedCursor)) === undefined;
    if (options.dueOnly) {
      if (unasked || checkDue({ now, reportedAt, triedAt, everyMs: refreshMs })) {
        done.push({ tool, via: 'report', pools, windows: 0 });
      }
      continue;
    }
    const { toolOf } = await import('../runs/start.js');
    const found = await toolOf({ ...deps }, lanes[0]![1]);
    if (typeof found === 'string') continue;
    const every = {
      now,
      reportedAt: unasked ? undefined : reportedAt,
      triedAt: unasked ? undefined : triedAt,
    };
    const turnEvery = { now, reportedAt, triedAt: turnTriedAt };
    const poolWindows = new Map<string, readonly LimitWindow[]>(
      pools.map((pool) => [pool, file.pools[pool]?.windows ?? []]),
    );
    const record = async (
      via: 'report' | 'turn',
      windows: readonly ReportedWindow[],
      failed?: string,
      told?: boolean,
    ): Promise<void> => {
      await repairWindows(deps, tool, windows);
      const lanesNow = (await readLanes(deps.home)).file;
      const split = windowsByPool(
        windows,
        new Map(pools.map((pool) => [pool, lanesNow.pools[pool]?.windows ?? []])),
        new Set(Object.values(lanesNow.lanes).map((lane) => lane.pool)),
      );
      // A tool with several pools has been asked whose each window is.
      if (several) await ledger.setCursor(ownedCursor, 'yes');
      for (const pool of pools) {
        await ledger.reportWindows({
          pool,
          tool,
          via,
          windows: split.get(pool) ?? [],
          ...(failed === undefined ? {} : { failed }),
          ...(told === undefined ? {} : { told }),
        });
      }
    };

    // Its latest report is fresh, or it was tried a moment ago: nothing to ask (P32).
    if (!checkDue({ ...every, everyMs: refreshMs })) continue;
    let check;
    try {
      check = await quotaCheck(deps, found.part, found.program);
    } catch (error) {
      check = {
        has: true,
        windows: [] as ReportedWindow[],
        failed: error instanceof Error ? error.message : String(error),
      };
    }
    if (check.has) {
      const why =
        check.failed ?? (check.windows.length === 0 ? 'no windows in its report' : undefined);
      await record('report', check.windows, why);
      await checkThresholds(deps, pools);
      done.push({
        tool,
        via: 'report',
        pools,
        windows: check.windows.length,
        ...(why === undefined ? {} : { failed: why }),
      });
      continue;
    }

    // A tool that tells only in a turn: one check turn on its cheapest lane (P32). Without the
    // daemon its try is noted, so `status` doesn't ask again before the interval is up.
    if (!options.turn) {
      await record('report', [], 'the tool tells its limits only in a turn');
      continue;
    }
    if (mute || !checkDue({ ...turnEvery, everyMs: turnMs })) continue;
    let model: string | null = null;
    try {
      model = await callChecked(
        deps.host,
        found.part,
        'testModel',
        [lanes.map(([, lane]) => lane.model)],
        TestModelSchema,
      );
    } catch (error) {
      if (!(error instanceof HostCallError)) throw error;
    }
    const [name, lane] = lanes.find(([, one]) => one.model === model) ?? lanes[0]!;
    // The try is recorded first, so it isn't made again while it runs or if it fails.
    await record('turn', []);
    // The ledger stamps rows with its own time, so the turn's windows are told by that.
    const started = Date.now();
    let end: TurnEnd;
    try {
      end = await options.turn({ name, lane, ...found });
    } catch (error) {
      end = { reason: 'failed', why: error instanceof Error ? error.message : String(error) };
    }
    const after = await ledger.poolWindows();
    const count = pools.reduce((sum, pool) => sum + (after.get(pool) ?? []).length, 0);
    const fresh = pools.some((pool) =>
      (after.get(pool) ?? []).some((window) => (timeOf(window.at) ?? 0) >= started),
    );
    if (!fresh && end.reason === 'finished') {
      // The turn ran fine and told no window: the tool tells none in a turn either.
      await record('turn', [], 'its turn reported no windows', false);
    }
    done.push({
      tool,
      via: 'turn',
      pools,
      windows: count,
      ...(fresh ? {} : { failed: end.why ?? `the check turn ended ${end.reason}` }),
    });
    await checkThresholds(deps, pools);
  }
  return done;
}

/**
 * The tools whose limits are due a check now, with nothing run: what `status` asks before it opens
 * a host. It reads the ledger and lanes.toml only.
 */
export async function limitsDue(
  deps: Pick<RefreshDeps, 'ledger' | 'home' | 'settings' | 'clock' | 'env'>,
): Promise<string[]> {
  const needs = { host: undefined as never, loader: undefined as never };
  const due = await refreshLimits({ ...deps, ...needs }, { dueOnly: true });
  return due.map((one) => one.tool);
}
