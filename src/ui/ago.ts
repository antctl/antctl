import type { Hold } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { shortDuration } from '../units.js';

/** How long ago `iso` was: `<1m ago`, `5m ago`, `2h ago`, `3d ago`. Kept apart from the UI's model so a plain command can show it without loading the UI's tree. */
export function agoText(iso: string | null, now: string): string {
  if (iso === null) return '';
  const ms = Date.parse(now) - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return ms < 60_000 ? '<1m ago' : `${shortDuration(ms)} ago`;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** `localTime` to the minute, `2030-01-01 05:00`; a text that is no time stays as it is. */
export function localMinute(iso: string): string {
  return Number.isFinite(Date.parse(iso)) ? localTime(iso).slice(0, -3) : iso;
}

/** Local time for people; the ledger keeps UTC (ADR-0006). */
export function localTime(iso: string): string {
  const d = new Date(iso);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** That a `stop --all` is in force, by whom and since when, and what lifts it. */
export function stoppedText(hold: Hold): string {
  return `everything is stopped (by ${hold.by}, ${localTime(hold.at).slice(0, 16)}); nothing starts until: \`${COMMAND} resume\``;
}
