// Learning in the ledger and lanes.toml (ADR-0030 point 4; FR-13.06–FR-13.08; P10 points 0.3–0.5
// and 0.7): `quota.observation` rows at each window report and limit error, the pool's solve after
// each, and the values written once solutions agree. Each time a tool reports a window's share, it's
// paired with the window's report at the end of its last observation (or its first one): once the
// share has moved by 2 points, the pair is an observation with the tokens each lane used between the
// two. A limit error on a window the tool doesn't report is one too: the window reached 100% with
// the usage in its span. One limit error never sets a size, and a size below the pool's largest
// single run is never believed, nor a weight that makes a cheaper model heavier than a stronger one.
// Nothing is learned from a time a session of yours on the same tool was open. A write edits only its own line of lanes.toml, under the file-history
// lease, as the harness, with a `quota.learned` row; a value you set by hand is never overwritten.
import { factsOf } from '../adapters/facts.js';
import { AppError } from '../errors.js';
import { removeTomlValue, setTomlValue } from '../files/toml-edit.js';
import { weightedAmount } from '../limits/check.js';
import {
  appendBlocks,
  cacheReadWeight,
  readLanes,
  type LanesFile,
  type LimitWindow,
  type Period,
} from '../lanes/lanes-file.js';
import { writeLanesHeld } from '../lanes/upkeep.js';
import { LEASES, QUOTA_EVENTS, type HistoryRow, type Ledger } from '../ledger/ledger.js';
import type { Settings } from '../settings/settings.js';
import {
  MIN_DELTA,
  SOLVE_OVER,
  agree,
  isOutlier,
  periodCovering,
  periodFromResets,
  periodOf,
  round,
  settled,
  solve,
  type Current,
  type Observation,
  type Solution,
} from './learn.js';
import { PERIOD_MS } from './pools.js';
import { pairWindows } from './windows.js';

export interface LearnDeps {
  ledger: Ledger;
  home: string;
  settings: Settings;
  clock?: (() => number) | undefined;
}

/** A window report as a usage or reset-check row carried it. */
interface Report {
  at: number;
  used: number;
  resetsAt: number | null;
  period: Period | null;
  minutes: number | null;
}

/** A learned value's key: `weight:<lane>`, `size:<window>`, `period:<window>`. */
type Key = `weight:${string}` | `size:${string}` | `period:${string}`;

/** What a pool's learning wrote, and what it learned that you've set otherwise. */
export interface Learned {
  written: { key: Key; value: number | string; previous: number | string | null }[];
  /** Values you set by hand that learning disagrees with: never written. */
  yours: { key: Key; learned: number; yours: number }[];
}

function reportsOf(row: HistoryRow, window: string): Report | undefined {
  const windows = (row.body as { windows?: unknown }).windows;
  if (!Array.isArray(windows)) return undefined;
  for (const raw of windows as Record<string, unknown>[]) {
    if (raw?.name !== window || typeof raw.used !== 'number') continue;
    const resets = typeof raw.resetsAt === 'string' ? Date.parse(raw.resetsAt) : NaN;
    return {
      at: Date.parse(row.at),
      used: raw.used,
      resetsAt: Number.isFinite(resets) ? resets : null,
      period: typeof raw.period === 'string' ? (raw.period as Period) : null,
      minutes: typeof raw.minutes === 'number' ? raw.minutes : null,
    };
  }
  return undefined;
}

/** The pool's largest single run; loaded only where a size is set or checked, since `status` loads this. */
async function largestRun(ledger: Ledger, lanes: LanesFile, pool: string): Promise<number> {
  return (await import('./estimate.js')).largestRun(ledger, lanes, pool);
}

/**
 * Tokens per lane recorded on `pool` after `from` up to `to` (ms), before the lanes' weights, the
 * ones read from a cache times `cached`.
 */
async function tokensBetween(
  ledger: Ledger,
  pool: string,
  from: number,
  to: number,
  cached: number,
): Promise<Record<string, number>> {
  const tokens: Record<string, number> = {};
  for (const row of await ledger.usageIn(pool, new Date(from).toISOString())) {
    const at = Date.parse(row.at);
    if (at <= from || at > to) continue;
    tokens[row.lane] = (tokens[row.lane] ?? 0) + weightedAmount(row, 1, cached);
  }
  return tokens;
}

/** The pool's first lane in lanes.toml: weight 1 by definition. */
function baseLane(lanes: LanesFile, pool: string): string {
  return Object.entries(lanes.lanes).find(([, lane]) => lane.pool === pool)?.[0] ?? '';
}

/** The pool's values in use now: lanes.toml's sizes and weights. */
function currentOf(lanes: LanesFile, pool: string): Current {
  const sizes: Record<string, number | undefined> = {};
  for (const pair of pairWindows(lanes.pools[pool]?.windows ?? [], [])) {
    sizes[pair.name] = pair.config?.quota_estimate;
  }
  const weights: Record<string, number> = {};
  for (const [name, lane] of Object.entries(lanes.lanes)) {
    if (lane.pool === pool) weights[name] = lane.weight;
  }
  return { sizes, weights };
}

/** True when a row's tokens were counted as they are now: others can't be solved together with it. */
function countedAs(row: HistoryRow, cached: number): boolean {
  return (row.body as { cache_read_weight?: unknown }).cache_read_weight === cached;
}

/** The observation rows of `pool`, its latest `SOLVE_OVER`, oldest first. */
function asObservation(row: HistoryRow): Observation & { id: string } {
  const body = row.body as { window: string; delta: number; tokens: Record<string, number> };
  return { id: row.id, window: body.window, delta: body.delta, tokens: body.tokens };
}

/** Whether somebody may have used `pool`'s tool themselves between two times (ms). */
type OutsideUse = (from: number, to: number) => boolean;

/**
 * Tells the times when a session of yours on one of the pool's tools was open: it moves the same
 * share as antctl's runs, and nobody counts its tokens, so nothing is learned from them.
 */
async function outsideUse(ledger: Ledger, lanes: LanesFile, pool: string): Promise<OutsideUse> {
  const tools = Object.values(lanes.lanes)
    .filter((lane) => lane.pool === pool)
    .map((lane) => lane.tool);
  const open = (await ledger.sessions())
    // A session's tool is the name its adapter gives sessions, e.g. `claude` for `claude-code`;
    // with none said, the tool's name or its first part.
    .filter((one) =>
      tools.some((tool) => {
        const name = factsOf(tool)?.session?.name;
        if (name !== undefined) return name === one.tool;
        return tool === one.tool || tool.startsWith(`${one.tool}-`);
      }),
    )
    .map((one) => ({
      from: Date.parse(one.startedAt),
      to: one.endedAt === null ? Infinity : Date.parse(one.endedAt),
    }));
  return (from, to) => open.some((one) => one.from <= to && one.to >= from);
}

/** True when an observation row spans a time of outside use; one with no start counts as such. */
function spoilt(row: HistoryRow, outside: OutsideUse): boolean {
  const { from, to } = row.body as { from?: { at?: string }; to?: { at?: string } };
  const [start, end] = [Date.parse(from?.at ?? ''), Date.parse(to?.at ?? row.at)];
  return !Number.isFinite(start) || outside(start, end);
}

/** Writes one observation, with the pool's solve over its latest ones after it. */
async function observe(
  deps: LearnDeps,
  lanes: LanesFile,
  pool: string,
  observation: Observation & {
    kind: 'report' | 'limit';
    from: { at: string; used?: number };
    to: { at: string; used?: number };
  },
): Promise<void> {
  const outside = await outsideUse(deps.ledger, lanes, pool);
  const spoiltNow = outside(Date.parse(observation.from.at), Date.parse(observation.to.at));
  const current = currentOf(lanes, pool);
  const cached = cacheReadWeight(lanes, pool);
  const earlier = (
    await deps.ledger.poolRows(pool, [QUOTA_EVENTS.observation], { limit: SOLVE_OVER - 1 })
  )
    .filter((row) => countedAs(row, cached) && !spoilt(row, outside))
    .map(asObservation);
  const all = [...earlier, ...(spoiltNow ? [] : [{ id: 'new', ...observation }])];
  const outliers = all.filter((one) => isOutlier(one, current)).map((one) => one.id);
  const solution = spoiltNow
    ? null
    : solve(
        all.filter((one) => !outliers.includes(one.id)),
        baseLane(lanes, pool),
        current,
      );
  await deps.ledger.append({
    type: QUOTA_EVENTS.observation,
    body: {
      pool,
      window: observation.window,
      kind: observation.kind,
      from: observation.from,
      to: observation.to,
      delta: round(observation.delta, 4),
      tokens: observation.tokens,
      cache_read_weight: cached,
      ...(solution ? { solution } : {}),
      // Left out of the solve: spoilt by outside use (P10 point 0.3).
      ...(spoiltNow || outliers.includes('new') ? { left_out: true } : {}),
      ...(spoiltNow ? { outside: true } : {}),
      ...(outliers.some((id) => id !== 'new')
        ? { outliers: outliers.filter((id) => id !== 'new') }
        : {}),
    },
  });
}

/**
 * New observations from the reports of `pool`'s windows since each window's last observation
 * (P10 point 0.3): a report whose window reset since the anchor, or whose share went down, starts
 * over from it; a move under 2 points waits for the next report.
 */
async function observeReports(deps: LearnDeps, lanes: LanesFile, pool: string): Promise<number> {
  const { ledger } = deps;
  const latest = (await ledger.poolWindows()).get(pool) ?? [];
  const past = await ledger.poolRows(pool, [QUOTA_EVENTS.observation]);
  let made = 0;
  for (const window of latest) {
    const last = past.findLast(
      (row) =>
        (row.body as { window?: string; kind?: string }).window === window.name &&
        (row.body as { kind?: string }).kind === 'report',
    );
    const since = (last?.body as { to?: { at?: string } } | undefined)?.to?.at;
    const rows = await ledger.poolRows(
      pool,
      [QUOTA_EVENTS.usage, QUOTA_EVENTS.check, QUOTA_EVENTS.probing],
      since === undefined ? {} : { since },
    );
    let anchor: Report | undefined;
    for (const row of rows) {
      const report = reportsOf(row, window.name);
      if (!report) continue;
      if (!anchor) {
        anchor = report;
        continue;
      }
      const reset = anchor.resetsAt !== null && anchor.resetsAt <= report.at;
      const delta = report.used - anchor.used;
      if (reset || delta < 0) {
        anchor = report;
        continue;
      }
      if (delta < MIN_DELTA) continue;
      const cached = cacheReadWeight(lanes, pool);
      const tokens = await tokensBetween(ledger, pool, anchor.at, report.at, cached);
      await observe(deps, lanes, pool, {
        kind: 'report',
        window: window.name,
        delta,
        tokens,
        from: { used: anchor.used, at: new Date(anchor.at).toISOString() },
        to: { used: report.used, at: new Date(report.at).toISOString() },
      });
      made++;
      anchor = report;
    }
  }
  return made;
}

/** The last value antctl wrote for `key` (its `quota.learned` row), else `init`'s. */
async function lastWritten(
  ledger: Ledger,
  pool: string,
  key: Key,
): Promise<number | string | undefined> {
  const rows = await ledger.poolRows(pool, [QUOTA_EVENTS.learned]);
  const row = rows.findLast((one) => (one.body as { key?: string }).key === key);
  // (`null`: one it wrote and took back, `dropWrongSizes`.)
  if (row) return (row.body as { value: number | string | null }).value ?? undefined;
  return key.startsWith('weight:') ? 1 : undefined;
}

/** An edit to make: a key's line, or a window to add. */
interface Edit {
  key: Key | `window:${string}`;
  value: number | string;
  previous: number | string | null;
  path?: (string | number)[];
  block?: string;
  lane?: string;
  window?: string;
}

/**
 * What the latest solutions settle, the windows and periods the reports fill in, and a window's
 * first size once its last limit errors agree on it (P10 points 0.4, 0.5 and 0.7). Values you set by
 * hand are left out, and listed.
 */
async function edits(
  deps: LearnDeps,
  lanes: LanesFile,
  pool: string,
): Promise<{ edits: Edit[]; yours: Learned['yours'] }> {
  const { ledger, settings } = deps;
  const out: Edit[] = [];
  const yours: Learned['yours'] = [];
  const config = lanes.pools[pool]?.windows ?? [];
  const reports = (await ledger.poolWindows()).get(pool) ?? [];
  const pairs = pairWindows(config, reports);
  const windowPath = (index: number, key: string) => ['pools', pool, 'windows', index, key];
  // Reported windows lanes.toml doesn't have yet: the pool's first run fills them in (FR-13.06).
  for (const pair of pairs) {
    if (pair.index !== null || !pair.report) continue;
    const period =
      (pair.report.period as Period | null) ??
      (pair.report.minutes ? periodOf(pair.report.minutes * 60_000) : undefined) ??
      null;
    const lines = [
      `[[pools.${/^[A-Za-z0-9_-]+$/.test(pool) ? pool : JSON.stringify(pool)}.windows]]`,
    ];
    lines.push(`name = ${JSON.stringify(pair.name)}`);
    if (period) lines.push(`period = ${JSON.stringify(period)}`);
    lines.push('source = "reported"');
    out.push({
      key: `window:${pair.name}`,
      value: pair.name,
      previous: null,
      block: lines.join('\n'),
      window: pair.name,
    });
  }
  // A window without a period takes its report's, or one from two of its resets (point 0.1).
  for (const pair of pairs) {
    if (pair.index === null || !pair.config) continue;
    if (pair.config.period !== undefined) continue;
    let period =
      (pair.report?.period as Period | null | undefined) ??
      (pair.report?.minutes ? periodOf(pair.report.minutes * 60_000) : undefined);
    if (!period) {
      const resets: number[] = [];
      for (const row of await ledger.poolRows(pool, [
        QUOTA_EVENTS.usage,
        QUOTA_EVENTS.check,
        QUOTA_EVENTS.probing,
      ])) {
        const report = reportsOf(row, pair.name);
        if (report?.resetsAt != null) resets.push(report.resetsAt);
      }
      period = periodFromResets(resets);
    }
    if (period) {
      out.push({
        key: `period:${pair.name}`,
        value: period,
        previous: null,
        path: windowPath(pair.index, 'period'),
        window: pair.name,
      });
    }
  }
  // Sizes and weights the last solutions agree on.
  const cached = cacheReadWeight(lanes, pool);
  const outside = await outsideUse(ledger, lanes, pool);
  const observed = (await ledger.poolRows(pool, [QUOTA_EVENTS.observation])).filter(
    (row) => countedAs(row, cached) && !spoilt(row, outside),
  );
  const solutions = observed
    .slice(-settings.quota.learnAfter)
    .map((row) => (row.body as { solution?: Solution }).solution);
  const tolerance = settings.quota.learnTolerance;
  const weights = currentOf(lanes, pool).weights;
  /** The size `window`'s last limit errors agree on: each filled it with the usage in its span. */
  const fromLimits = (window: string): number | undefined => {
    const sizes = observed
      .filter((row) => {
        const body = row.body as { kind?: string; window?: string };
        return body.kind === 'limit' && body.window === window;
      })
      .slice(-settings.quota.learnAfter)
      .map((row) =>
        Object.entries(asObservation(row).tokens).reduce(
          (sum, [lane, tokens]) => sum + tokens * (weights[lane] ?? 1),
          0,
        ),
      );
    if (sizes.length < Math.max(2, settings.quota.learnAfter)) return undefined;
    return agree(sizes, tolerance) ? Math.round(sizes.at(-1)!) : undefined;
  };
  // A window holds at least the pool's largest run: a smaller size is a wrong one.
  let largest: number | undefined;
  const consider = async (
    key: Key,
    now: number | undefined,
    value: number | undefined,
    path: (string | number)[],
    extra: Partial<Edit>,
  ) => {
    if (value === undefined) return;
    const written = await lastWritten(ledger, pool, key);
    // A value that isn't the last one antctl wrote is yours (P10 point 0.5).
    if (now !== written) {
      if (now !== undefined && value !== now) yours.push({ key, learned: value, yours: now });
      return;
    }
    out.push({ key, value, previous: now ?? null, path, ...extra });
  };
  for (const pair of pairs) {
    if (pair.index === null || !pair.config) continue;
    const key: Key = `size:${pair.name}`;
    const now = pair.config.quota_estimate;
    const value =
      (now === undefined ? fromLimits(pair.name) : undefined) ??
      settled(
        solutions.map((one) => one?.sizes[pair.name]),
        now,
        settings.quota.learnAfter,
        tolerance,
      );
    if (value !== undefined && value < (largest ??= await largestRun(ledger, lanes, pool))) {
      continue;
    }
    await consider(key, now, value, windowPath(pair.index, 'quota_estimate'), {
      window: pair.name,
    });
  }
  for (const [name, lane] of Object.entries(lanes.lanes)) {
    if (lane.pool !== pool) continue;
    const value = settled(
      solutions.map((one) => one?.weights[name]),
      lane.weight,
      settings.quota.learnAfter,
      tolerance,
    );
    if (value !== undefined && !believable(lanes, name, value)) continue;
    await consider(`weight:${name}`, lane.weight, value, ['lanes', name, 'weight'], { lane: name });
  }
  return { edits: out, yours };
}

/** The tiers a weight is held against, cheapest first. */
const BY_COST: readonly string[] = ['cheap', 'mid', 'strong'];

/**
 * False for a weight that would make a model of a cheaper tier heavier than one of a stronger tier in
 * the same pool, or a stronger one lighter than a cheaper one: use nobody counted explains it better.
 */
function believable(lanes: LanesFile, name: string, weight: number): boolean {
  const lane = lanes.lanes[name]!;
  const rank = BY_COST.indexOf(lane.tier);
  if (rank < 0) return true;
  return Object.entries(lanes.lanes).every(([other, one]) => {
    const theirs = BY_COST.indexOf(one.tier);
    if (other === name || one.pool !== lane.pool || theirs < 0) return true;
    return theirs > rank ? weight <= one.weight : theirs < rank ? weight >= one.weight : true;
  });
}

/** Makes the edits in lanes.toml as one recorded change, each with its `quota.learned` row. */
async function write(
  deps: LearnDeps,
  pool: string,
  made: readonly Edit[],
  text: string,
): Promise<Learned['written']> {
  if (made.length === 0) return [];
  let next = appendBlocks(
    text,
    made.filter((edit) => edit.block).map((edit) => edit.block!),
  );
  for (const edit of made) {
    if (edit.path) next = setTomlValue(next, edit.path, edit.value, 'lanes.toml');
  }
  await writeLanesHeld(deps.ledger, deps.home, next);
  const observations = (
    await deps.ledger.poolRows(pool, [QUOTA_EVENTS.observation], {
      limit: deps.settings.quota.learnAfter,
    })
  ).map((row) => row.id);
  for (const edit of made) {
    await deps.ledger.append({
      type: QUOTA_EVENTS.learned,
      body: {
        pool,
        ...(edit.lane ? { lane: edit.lane } : {}),
        ...(edit.window ? { window: edit.window } : {}),
        key: edit.key,
        value: edit.value,
        previous: edit.previous,
        observations,
      },
    });
  }
  return made.map((edit) => ({
    key: edit.key as Key,
    value: edit.value,
    previous: edit.previous,
  }));
}

/** Runs `fn` with lanes.toml read under the file-history lease; skipped while another holds it. */
async function underLease<T>(
  deps: LearnDeps,
  fn: (lanes: LanesFile, text: string) => Promise<T>,
): Promise<T | undefined> {
  const lease = await deps.ledger.takeLease(LEASES.fileHistory);
  // Another process is recording files: the next report picks up where this one stopped.
  if (!lease.taken) return undefined;
  try {
    let read;
    try {
      read = await readLanes(deps.home);
    } catch (error) {
      if (error instanceof AppError) return undefined;
      throw error;
    }
    return await fn(read.file, read.text);
  } finally {
    await deps.ledger.releaseLease(LEASES.fileHistory);
  }
}

/**
 * Learns from `pool`'s window reports (after a run's usage or a reset check's report): new
 * observations, the solve after each, and the values the solutions settle written into lanes.toml.
 */
export async function learnFromReports(deps: LearnDeps, pool: string): Promise<Learned> {
  const result = await underLease(deps, async (lanes, text) => {
    await observeReports(deps, lanes, pool);
    const found = await edits(deps, lanes, pool);
    return { written: await write(deps, pool, found.edits, text), yours: found.yours };
  });
  return result ?? { written: [], yours: [] };
}

/**
 * Learns from a limit error on `pool` (ADR-0030 point 4, P10 point 0.7): when the tool reports no
 * window used up, its reset places it in the pool's windows the tool doesn't report (the shortest
 * at least as long as the wait), or, with none at all, adds a default window of the period the
 * wait implies. The window reached 100% with the usage in its span: an observation, and, once the
 * last ones agree, the window's first size.
 */
export async function learnFromLimit(
  deps: LearnDeps,
  pool: string,
  limit: { resetAt?: string | undefined; usedUp: boolean },
): Promise<Learned> {
  const now = deps.clock?.() ?? Date.now();
  const result = await underLease(deps, async (lanes, text) => {
    await observeReports(deps, lanes, pool);
    if (limit.usedUp) {
      const found = await edits(deps, lanes, pool);
      return { written: await write(deps, pool, found.edits, text), yours: found.yours };
    }
    const reset = limit.resetAt === undefined ? NaN : Date.parse(limit.resetAt);
    const wait = Number.isFinite(reset) && reset > now ? reset - now : undefined;
    const config = lanes.pools[pool]?.windows ?? [];
    const reported = (await deps.ledger.poolWindows()).get(pool) ?? [];
    const unreported = pairWindows(config, reported).filter(
      (pair) => pair.index !== null && !pair.report && pair.config?.period !== undefined,
    );
    let window: { name: string; period: Period } | undefined;
    let added: string | undefined;
    if (unreported.length > 0) {
      const byLength = unreported
        .map((pair) => ({ name: pair.name, period: pair.config!.period! }))
        .sort((a, b) => PERIOD_MS[a.period] - PERIOD_MS[b.period]);
      window =
        (wait === undefined
          ? byLength[0]
          : byLength.find((one) => PERIOD_MS[one.period] >= wait)) ?? byLength.at(-1);
    } else if (config.length === 0 && reported.length === 0 && wait !== undefined) {
      const period = periodCovering(wait);
      window = { name: period, period };
      const key = /^[A-Za-z0-9_-]+$/.test(pool) ? pool : JSON.stringify(pool);
      added = `[[pools.${key}.windows]]\nname = "${period}"\nperiod = "${period}"\nsource = "default"`;
    }
    if (!window) return { written: [], yours: [] };
    const length = PERIOD_MS[window.period];
    const start = wait === undefined ? now - length : reset - length;
    const tokens = await tokensBetween(deps.ledger, pool, start, now, cacheReadWeight(lanes, pool));
    await observe(deps, lanes, pool, {
      kind: 'limit',
      window: window.name,
      delta: 1,
      tokens,
      from: { at: new Date(start).toISOString() },
      to: { used: 1, at: new Date(now).toISOString() },
    });
    let usedText = text;
    let usedLanes = lanes;
    const first: Edit[] = [];
    if (added) {
      usedText = appendBlocks(text, [added]);
      usedLanes = {
        ...lanes,
        pools: {
          ...lanes.pools,
          [pool]: {
            spare_threshold: lanes.pools[pool]?.spare_threshold ?? 70,
            windows: [
              { name: window.name, period: window.period, source: 'default' } satisfies LimitWindow,
            ],
          },
        },
      };
      first.push({
        key: `window:${window.name}`,
        value: window.name,
        previous: null,
        window: window.name,
      });
    }
    const found = await edits(deps, usedLanes, pool);
    return {
      written: await write(deps, pool, [...first, ...found.edits], usedText),
      yours: found.yours,
    };
  });
  return result ?? { written: [], yours: [] };
}

/**
 * Takes back each window size antctl wrote that is smaller than its pool's largest single run, which
 * a window can't be (ADR-0030 point 4), with a `quota.learned` row that says so. A size you set by
 * hand stays. Returns what it removed.
 */
export async function dropWrongSizes(
  deps: LearnDeps,
): Promise<{ pool: string; window: string; size: number; largest: number }[]> {
  const result = await underLease(deps, async (lanes, text) => {
    const dropped: { pool: string; window: string; size: number; largest: number }[] = [];
    let next = text;
    for (const [pool, config] of Object.entries(lanes.pools)) {
      for (const pair of pairWindows(config.windows, [])) {
        const size = pair.config?.quota_estimate;
        if (size === undefined || pair.index === null) continue;
        if ((await lastWritten(deps.ledger, pool, `size:${pair.name}`)) !== size) continue;
        const largest = await largestRun(deps.ledger, lanes, pool);
        if (size >= largest) continue;
        const path = ['pools', pool, 'windows', pair.index, 'quota_estimate'];
        next = removeTomlValue(next, path, 'lanes.toml');
        dropped.push({ pool, window: pair.name, size, largest: Math.round(largest) });
      }
    }
    if (dropped.length === 0) return dropped;
    await writeLanesHeld(deps.ledger, deps.home, next);
    for (const one of dropped) {
      await deps.ledger.append({
        type: QUOTA_EVENTS.learned,
        body: {
          pool: one.pool,
          window: one.window,
          key: `size:${one.window}`,
          value: null,
          previous: one.size,
          observations: [],
          why: `one run alone used ${one.largest}, more than that`,
        },
      });
    }
    return dropped;
  });
  return result ?? [];
}

/**
 * Sets each weight antctl learned that can't be true (`believable`) back to 1, with a
 * `quota.learned` row that says so. A weight you set by hand stays. Returns what it set back.
 */
export async function dropWrongWeights(
  deps: LearnDeps,
): Promise<{ lane: string; weight: number }[]> {
  const result = await underLease(deps, async (lanes, text) => {
    const dropped: { lane: string; pool: string; weight: number }[] = [];
    let next = text;
    // The heaviest first, held against what is left: one wrong weight doesn't drag others with it.
    const order = Object.entries(lanes.lanes).sort(([, a], [, b]) => b.weight - a.weight);
    for (const [name, lane] of order) {
      const { weight, pool } = lane;
      if (weight <= 1 || believable(lanes, name, weight)) continue;
      if ((await lastWritten(deps.ledger, pool, `weight:${name}`)) !== weight) continue;
      next = setTomlValue(next, ['lanes', name, 'weight'], 1, 'lanes.toml');
      lane.weight = 1;
      dropped.push({ lane: name, pool, weight });
    }
    if (dropped.length === 0) return dropped;
    await writeLanesHeld(deps.ledger, deps.home, next);
    for (const one of dropped) {
      await deps.ledger.append({
        type: QUOTA_EVENTS.learned,
        body: {
          pool: one.pool,
          lane: one.lane,
          key: `weight:${one.lane}`,
          value: 1,
          previous: one.weight,
          observations: [],
          why: 'a cheaper model never weighs more than a stronger one of its pool',
        },
      });
    }
    return dropped;
  });
  return result ?? [];
}

/** What learning disagrees with in lanes.toml: values you set that it would set otherwise. */
export async function yoursAgainstLearned(
  deps: LearnDeps,
  pool: string,
): Promise<Learned['yours']> {
  let lanes: LanesFile;
  try {
    lanes = (await readLanes(deps.home)).file;
  } catch (error) {
    if (error instanceof AppError) return [];
    throw error;
  }
  return (await edits(deps, lanes, pool)).yours;
}
