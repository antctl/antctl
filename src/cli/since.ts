// `--since` as a time, in a module of its own so a reading command needs nothing else for it
// (P20 phase 2).
import { UsageError } from '../errors.js';
import { readSpan } from '../units.js';

/**
 * `--since` of every command: a year, a date or time with its year, a span (`30m`, `2h`, `7d`) ago, or
 * `today` (from local midnight).
 */
export function sinceTime(text: string, now = Date.now()): string {
  if (text.trim().toLowerCase() === 'today') {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    return midnight.toISOString();
  }
  // A bare number is no span here: `2026` is a year.
  const span = /[a-z]\s*$/i.test(text) ? readSpan(text) : undefined;
  if (span !== undefined) {
    const at = new Date(now - span);
    // A span of more days than a date can go back is no time either.
    if (Number.isFinite(at.getTime())) return at.toISOString();
  }
  // `Date.parse` reads a bare `5` as a month of 2001, and `1234` as a year.
  const bare = /^\d+$/.test(text.trim());
  const dated = bare ? /^20\d\d$/.test(text.trim()) : /\d{4}/.test(text);
  const time = dated ? Date.parse(text) : Number.NaN;
  if (!Number.isFinite(time)) {
    throw new UsageError(`bad --since value "${text}"`, {
      fix: 'give a date or time (2026-12-10, 2026-12-10T09:00), a span ago (500ms, 90s, 30m, 2h, 7d, 2w) or today',
    });
  }
  return new Date(time).toISOString();
}
