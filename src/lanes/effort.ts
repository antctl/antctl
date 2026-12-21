// Effort per run (ADR-0017, FR-08.23, FR-08.24): one scale for every agent tool, and the level a
// run uses on its lane. The effort isn't part of a lane: whoever starts a run names a level (or the
// settings file's default is used), and the harness, not the adapter, picks the level used from the
// lane's `efforts`. The adapter gets only the level used, and turns it into the tool's setting.

/** The scale, lowest first. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

/** The level a test task asks for (ADR-0017): its tool's cheapest work. */
export const CHECK_EFFORT: Effort = 'low';

export function isEffort(value: unknown): value is Effort {
  return typeof value === 'string' && (EFFORTS as readonly string[]).includes(value);
}

/** The levels in `levels` that are on the scale, once each, lowest first; others are dropped. */
export function effortsFrom(levels: readonly unknown[]): Effort[] {
  return EFFORTS.filter((effort) => levels.includes(effort));
}

/**
 * The level a run asked for `asked` uses on a lane offering `offered`: the asked level if listed,
 * else the nearest listed, the lower one on a tie (so `max` is always the highest listed); none
 * when the lane lists no levels.
 */
export function effortUsed(asked: Effort, offered: readonly Effort[] | undefined): Effort | null {
  const listed = effortsFrom(offered ?? []);
  if (listed.length === 0) return null;
  const at = EFFORTS.indexOf(asked);
  let best = listed[0]!;
  for (const level of listed) {
    // Lowest first, so a later level replaces the best only when it's strictly nearer.
    if (Math.abs(EFFORTS.indexOf(level) - at) < Math.abs(EFFORTS.indexOf(best) - at)) best = level;
  }
  return best;
}

/** True when `a` is at or below `b` on the scale. */
export function effortAtMost(a: Effort, b: Effort): boolean {
  return EFFORTS.indexOf(a) <= EFFORTS.indexOf(b);
}

/**
 * The levels of `offered` a run may use under `cap` (FR-03.13, FR-08.24): those at or below it,
 * lowest first; all of them with no cap.
 */
export function levelsUnder(offered: readonly unknown[], cap: Effort | undefined): Effort[] {
  const listed = effortsFrom(offered);
  return cap === undefined ? listed : listed.filter((level) => effortAtMost(level, cap));
}
