// One history row as people read it, and local times (FR-12.06): shared by `ledger` and its views.
// A row's body reads as `key=value` pairs on its one line (R05 m6), long text cut short and nested
// values summed up; `--json` gives the rows whole.
import type { HistoryRow } from '../ledger/ledger.js';

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** How long a text value may be on a row's line before it's cut. */
const MAX_TEXT = 60;

/** Local time for people; the ledger keeps UTC (ADR-0006). */
export function localTime(iso: string): string {
  const d = new Date(iso);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** One value of a body, short: text on one line and cut, a list or an object summed up. */
function valueText(value: unknown): string {
  if (typeof value === 'string') {
    const line = value.replace(/\s*\r?\n\s*/g, ' ').trim();
    const cut = line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 1)}…` : line;
    return /[\s="]/.test(cut) || cut === '' ? JSON.stringify(cut) : cut;
  }
  if (value === null || typeof value !== 'object') return String(value);
  if (Array.isArray(value)) {
    if (value.every((one) => one === null || typeof one !== 'object')) {
      const text = value.map(valueText).join(',');
      return text.length > MAX_TEXT ? `[${value.length} items]` : `[${text}]`;
    }
    return `[${value.length} item${value.length === 1 ? '' : 's'}]`;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return '{}';
  const text = keys.join(',');
  return text.length > MAX_TEXT ? `{${keys.length} keys}` : `{${text}}`;
}

/** A row's body as `key=value` pairs. */
export function bodyText(body: unknown): string {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return valueText(body);
  return Object.entries(body as Record<string, unknown>)
    .map(([key, value]) => `${key}=${valueText(value)}`)
    .join(' ');
}

/** One row as a line: its number in this machine's chain, time, actor, type, project, body. */
export function formatRow(row: HistoryRow): string {
  const project = row.project === null ? '' : `  [${row.project}]`;
  const body = bodyText(row.body);
  return `#${row.seq}  ${localTime(row.at)}  ${row.actor}  ${row.type}${project}${body ? `  ${body}` : ''}`;
}
