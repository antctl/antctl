// Learning a pool's window sizes, lane weights and window periods (ADR-0030 point 4; FR-13.06,
// FR-13.08; P10 points 0.3 and 0.4): pure functions over observations, with no ledger. An
// observation says a window's share moved by Δ while antctl's runs used t₁…tₙ tokens on lanes
// 1…n, so Δ·size = Σ weightᵢ·tᵢ. Per pool the unknowns are each window's size and each lane's weight
// relative to the pool's first lane (weight 1), solved by least squares once there are more
// observations than unknowns; an observation whose Δ is more than 3 times what the current values
// predict is left out. A value is written once the last few solutions agree.
import type { Period } from '../lanes/lanes-file.js';
import { PERIOD_MS } from './pools.js';

/** One observation: a window's share moved by `delta` while the lanes used `tokens`. */
export interface Observation {
  window: string;
  /** The share moved, 0 to 1 (a limit error: 1, from the window's start). */
  delta: number;
  /** Tokens per lane between the two reports, unweighted. */
  tokens: Readonly<Record<string, number>>;
}

/** What a solve found: each window's size and each lane's weight it could tell. */
export interface Solution {
  sizes: Record<string, number>;
  weights: Record<string, number>;
}

/** The values in use now, for predicting an observation and for what isn't solved. */
export interface Current {
  sizes: Readonly<Record<string, number | undefined>>;
  weights: Readonly<Record<string, number>>;
}

/** A Δ smaller than this is added to the next one (P10 point 0.3). */
export const MIN_DELTA = 0.02;
/** An observation whose Δ is more than this many times the prediction is left out. */
export const OUTLIER_TIMES = 3;
/** How many of a pool's latest observations a solve uses. */
export const SOLVE_OVER = 20;

/** The Δ the current values predict for an observation, or undefined without a size. */
export function predicted(observation: Observation, current: Current): number | undefined {
  const size = current.sizes[observation.window];
  if (size === undefined || size <= 0) return undefined;
  let used = 0;
  for (const [lane, tokens] of Object.entries(observation.tokens)) {
    used += tokens * (current.weights[lane] ?? 1);
  }
  return used / size;
}

/**
 * True when an observation is spoilt: its Δ is more than `OUTLIER_TIMES` what the current values
 * predict (you probably used the tool yourself meanwhile, so its share moved without our tokens).
 */
export function isOutlier(observation: Observation, current: Current): boolean {
  const expected = predicted(observation, current);
  return expected !== undefined && expected > 0 && observation.delta > OUTLIER_TIMES * expected;
}

/** Solves A·x = b in the least-squares sense (normal equations, columns scaled); null if singular. */
export function leastSquares(rows: readonly number[][], b: readonly number[]): number[] | null {
  const n = rows[0]?.length ?? 0;
  if (n === 0) return null;
  const scale = Array.from({ length: n }, (_, j) =>
    Math.sqrt(rows.reduce((sum, row) => sum + row[j]! ** 2, 0)),
  );
  if (scale.some((s) => s === 0 || !Number.isFinite(s))) return null;
  // Normal equations on the scaled columns, as an augmented matrix.
  const m: number[][] = Array.from({ length: n }, (_, i) => {
    const line = Array.from({ length: n }, (_, j) =>
      rows.reduce((sum, row) => sum + (row[i]! / scale[i]!) * (row[j]! / scale[j]!), 0),
    );
    line.push(rows.reduce((sum, row, k) => sum + (row[i]! / scale[i]!) * b[k]!, 0));
    return line;
  });
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++)
      if (Math.abs(m[r]![col]!) > Math.abs(m[pivot]![col]!)) pivot = r;
    if (Math.abs(m[pivot]![col]!) < 1e-12) return null;
    [m[col], m[pivot]] = [m[pivot]!, m[col]!];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = m[r]![col]! / m[col]![col]!;
      for (let c = col; c <= n; c++) m[r]![c]! -= factor * m[col]![c]!;
    }
  }
  return m.map((line, i) => line[n]! / line[i]! / scale[i]!);
}

/**
 * Solves the pool's window sizes and lane weights from its observations (outliers already out):
 * `base` is the pool's first lane, weight 1. Lanes with no tokens keep their weight; when the base
 * lane has none either, every weight stays as it is and only sizes are solved. Null until there
 * are more observations than unknowns, or when they can't tell the values apart (or give one ≤ 0).
 */
export function solve(
  observations: readonly Observation[],
  base: string,
  current: Current,
): Solution | null {
  const windows = [...new Set(observations.map((one) => one.window))];
  const seen = new Set(
    observations.flatMap((one) => Object.keys(one.tokens).filter((lane) => one.tokens[lane]! > 0)),
  );
  const lanes = seen.has(base) ? [...seen].filter((lane) => lane !== base).sort() : [];
  const unknowns = lanes.length + windows.length;
  if (observations.length <= unknowns) return null;
  // Σ weightᵢ·tᵢ − Δ·size = 0, the base lane's tokens (and every fixed weight's) on the right.
  const rows: number[][] = [];
  const b: number[] = [];
  for (const one of observations) {
    const row = lanes.map((lane) => one.tokens[lane] ?? 0);
    for (const window of windows) row.push(window === one.window ? -one.delta : 0);
    let fixed = 0;
    for (const [lane, tokens] of Object.entries(one.tokens)) {
      if (!lanes.includes(lane)) fixed += tokens * (current.weights[lane] ?? 1);
    }
    rows.push(row);
    b.push(-fixed);
  }
  const x = leastSquares(rows, b);
  if (!x || x.some((value) => !Number.isFinite(value) || value <= 0)) return null;
  const solution: Solution = { sizes: {}, weights: {} };
  lanes.forEach((lane, i) => (solution.weights[lane] = round(x[i]!, 2)));
  windows.forEach((window, i) => (solution.sizes[window] = Math.round(x[lanes.length + i]!)));
  return solution;
}

/** `value` to `places` decimals. */
export function round(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

/** True when every value is within `tolerance` of every other (relative to the larger). */
export function agree(values: readonly number[], tolerance: number): boolean {
  if (values.length === 0) return false;
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low > 0 && (high - low) / high <= tolerance;
}

/** True when `value` differs from `now` by more than `tolerance` (or there's none now). */
export function differs(value: number, now: number | undefined, tolerance: number): boolean {
  if (now === undefined || now <= 0) return true;
  return Math.abs(value - now) / Math.max(value, now) > tolerance;
}

/**
 * The value to write for one key from the latest solutions, newest last (P10 point 0.4): the
 * newest, once the last `after` solutions that have the key agree within `tolerance` and it
 * differs from the value in lanes.toml by more than that; otherwise undefined.
 */
export function settled(
  solutions: readonly (number | undefined)[],
  now: number | undefined,
  after: number,
  tolerance: number,
): number | undefined {
  const last = solutions.filter((value) => value !== undefined).slice(-after);
  if (last.length < after || !agree(last, tolerance)) return undefined;
  const value = last.at(-1)!;
  return differs(value, now, tolerance) ? value : undefined;
}

/** The period a length is, within 10%, if any. */
export function periodOf(ms: number): Period | undefined {
  return (Object.entries(PERIOD_MS) as [Period, number][]).find(
    ([, length]) => Math.abs(ms - length) <= length * 0.1,
  )?.[0];
}

/**
 * A window's period from the reset times the tool reported for it (P10 point 0.1): two resets a
 * period apart, so a reported window without a period gets one after its window has reset once.
 */
export function periodFromResets(resets: readonly number[]): Period | undefined {
  const distinct = [...new Set(resets)].sort((a, b) => a - b);
  for (let i = 1; i < distinct.length; i++) {
    const period = periodOf(distinct[i]! - distinct[i - 1]!);
    if (period) return period;
  }
  return undefined;
}

/** The shortest period at least `ms` long: a limit error's wait until its reset (point 0.7). */
export function periodCovering(ms: number): Period {
  const fits = (Object.entries(PERIOD_MS) as [Period, number][])
    .sort((a, b) => a[1] - b[1])
    .find(([, length]) => length >= ms);
  return fits?.[0] ?? 'monthly';
}
