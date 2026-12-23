// What a person that is on used, and when it does something by itself next (P57).
import type { KeptRow, Ledger, UsageRow } from '../ledger/ledger.js';
import { usageTokens } from '../scorecard/tokens.js';
import type { Settings } from '../settings/settings.js';

/** The start of the day `now` is in, on this computer's clock. */
export function dayStart(now: number): Date {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day;
}

/** The tokens a kept conversation used, all of it or since `since`. */
export async function keptTokens(ledger: Ledger, kept: KeptRow, since?: string): Promise<number> {
  const rows: UsageRow[] = [];
  for (const run of kept.runs) {
    const usage = await ledger.usage(run);
    if (usage && (since === undefined || usage.at >= since)) rows.push(usage);
  }
  return usageTokens(rows);
}

/** When it does something by itself next, and what; undefined when it only waits. */
export async function nextOwn(
  ledger: Ledger,
  kept: KeptRow,
  settings: Pick<Settings, 'on'>,
  now: number,
): Promise<{ at: number; kind: 'check' | 'work' } | undefined> {
  const { check, checked } = kept;
  if (!check || kept.state !== 'on') return undefined;
  const last = checked ? Date.parse(checked.at) : undefined;
  let next: { at: number; kind: 'check' | 'work' } | undefined;
  if (check.every !== undefined) {
    next = { at: (last ?? Date.parse(kept.since)) + check.every, kind: 'check' };
  }
  if (check.findWork) {
    const used = await keptTokens(ledger, kept, dayStart(now).toISOString());
    const tomorrow = new Date(dayStart(now));
    tomorrow.setDate(tomorrow.getDate() + 1);
    const at =
      used >= (check.budget ?? 0)
        ? tomorrow.getTime()
        : checked?.kind !== 'work' || (await ledger.didSince(kept.agent, checked.at))
          ? now
          : last! + settings.on.lookAgainMs;
    if (!next || at < next.at) next = { at, kind: 'work' };
  }
  return next;
}
