// `--since` as a time, in a module of its own so a reading command needs nothing else for it
// (P20 phase 2).
import { UsageError } from '../errors.js';

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/**
 * `--since` of every command: a year, a date or time with its year, `<n>m`, `<n>h`, `<n>d` or `<n>w` ago, or
 * `today` (from local midnight).
 */
export function sinceTime(text: string, now = Date.now()): string {
  if (text.trim().toLowerCase() === 'today') {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    return midnight.toISOString();
  }
  const relative = /^(\d+(?:\.\d+)?)\s*([mhdw])$/i.exec(text.trim());
  if (relative) {
    const unit = UNIT_MS[relative[2]!.toLowerCase() as keyof typeof UNIT_MS];
    const at = new Date(now - Number(relative[1]) * unit);
    // A span of more days than a date can go back is no time either.
    if (Number.isFinite(at.getTime())) return at.toISOString();
  }
  // `Date.parse` reads a bare `5` as a month of 2001, and `1234` as a year.
  const bare = /^\d+$/.test(text.trim());
  const dated = bare ? /^20\d\d$/.test(text.trim()) : /\d{4}/.test(text);
  const time = dated ? Date.parse(text) : Number.NaN;
  if (!Number.isFinite(time)) {
    throw new UsageError(`bad --since value "${text}"`, {
      fix: 'give a date or time (2026-12-10, 2026-12-10T09:00), a span ago (30m, 2h, 7d, 2w) or today',
    });
  }
  return new Date(time).toISOString();
}
