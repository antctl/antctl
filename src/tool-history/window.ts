// Which sessions a sync reads, and what they cost, with no model call (ADR-0034 points 2 and 3):
// the window starts at the folder's cursor for a source, or `--since`, or the first sync's
// `[sync] first_days` back; a session counts when it ended after the window's start. A session's
// tokens are estimated from its size.
import type { ToolSession } from './history.js';

const DAY_MS = 24 * 60 * 60_000;

/**
 * Bytes of a session's text per token in the estimate (ADR-0034 point 3, may change). Below what the
 * text alone takes, since `sync --show` marks each line and the mark is read too.
 */
export const BYTES_PER_TOKEN = 2;

/** A session's tokens, estimated from its size in bytes. */
export function estimateTokens(bytes: number): number {
  return Math.ceil(Math.max(0, bytes) / BYTES_PER_TOKEN);
}

export interface WindowOptions {
  /** The end of the newest session the folder's last sync read from this source (its cursor). */
  cursor?: Date | string | undefined;
  /** `--since`: reaches further back than the cursor, never moving it. */
  since?: Date | string | undefined;
  /** `[sync] first_days`: how far back a first sync reads. */
  firstDays: number;
  now?: number;
}

const time = (value: Date | string): number =>
  value instanceof Date ? value.getTime() : Date.parse(value);

/**
 * Where a sync's window for one source starts: `--since` when given, else the cursor, else
 * `first_days` back from now.
 */
export function windowStart(options: WindowOptions): Date {
  if (options.since !== undefined && !Number.isNaN(time(options.since))) {
    return new Date(time(options.since));
  }
  if (options.cursor !== undefined && !Number.isNaN(time(options.cursor))) {
    return new Date(time(options.cursor));
  }
  return new Date((options.now ?? Date.now()) - options.firstDays * DAY_MS);
}

/**
 * `--since`'s value as a time: a duration back from now (`14d`, `12h`, `2w`, `30m`) or a date
 * (`2026-11-01`, any ISO-8601). Undefined when it's neither.
 */
export function parseSince(text: string, now = Date.now()): Date | undefined {
  const duration = /^\s*(\d+(?:\.\d+)?)\s*([mhdw])\s*$/i.exec(text);
  if (duration) {
    const unit = { m: 60_000, h: 3_600_000, d: DAY_MS, w: 7 * DAY_MS }[
      duration[2]!.toLowerCase() as 'm' | 'h' | 'd' | 'w'
    ];
    return new Date(now - Number(duration[1]) * unit);
  }
  const at = Date.parse(text.trim());
  return Number.isNaN(at) ? undefined : new Date(at);
}

/** The sessions that ended after `from` (all of them with none), oldest first. */
export function sessionsSince<T extends Pick<ToolSession, 'start' | 'end'>>(
  sessions: readonly T[],
  from?: Date,
): T[] {
  const after = from?.getTime() ?? -Infinity;
  return sessions
    .filter((session) => Date.parse(session.end) > after)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** The sessions that ended within the last `days` days. */
export function sessionsWithinDays<T extends Pick<ToolSession, 'start' | 'end'>>(
  sessions: readonly T[],
  days: number,
  now = Date.now(),
): T[] {
  return sessionsSince(sessions, new Date(now - days * DAY_MS));
}

/** How many sessions, bytes and estimated tokens, in all and per vendor (unknown as `?`). */
export interface HistoryTotals {
  sessions: number;
  bytes: number;
  tokens: number;
  byVendor: Record<string, { sessions: number; tokens: number }>;
}

/** The totals of `sessions`, for the estimate a sync shows before it starts. */
export function historyTotals(
  sessions: readonly Pick<ToolSession, 'bytes' | 'tokens' | 'vendor'>[],
): HistoryTotals {
  const totals: HistoryTotals = { sessions: 0, bytes: 0, tokens: 0, byVendor: {} };
  for (const session of sessions) {
    totals.sessions += 1;
    totals.bytes += session.bytes;
    totals.tokens += session.tokens;
    const vendor = session.vendor ?? '?';
    const one = (totals.byVendor[vendor] ??= { sessions: 0, tokens: 0 });
    one.sessions += 1;
    one.tokens += session.tokens;
  }
  return totals;
}
