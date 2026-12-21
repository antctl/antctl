// `--since` as a time, in a module of its own so a reading command needs nothing else for it
// (P20 phase 2).
import { UsageError } from '../errors.js';

/** `--since`: an ISO time, `<n>m`, `<n>h` or `<n>d` ago, or `today` (from local midnight). */
export function sinceTime(text: string, now = Date.now()): string {
  if (text.trim().toLowerCase() === 'today') {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    return midnight.toISOString();
  }
  const relative = /^(\d+(?:\.\d+)?)([mhd])$/.exec(text.trim());
  if (relative) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2] as 'm' | 'h' | 'd'];
    return new Date(now - Number(relative[1]) * unit).toISOString();
  }
  const time = Date.parse(text);
  if (!Number.isFinite(time)) {
    throw new UsageError(`"${text}" isn't a time`, {
      fix: 'give an ISO time (2026-12-10, 2026-12-10T09:00), a span ago (30m, 2h, 1d) or today',
    });
  }
  return new Date(time).toISOString();
}
