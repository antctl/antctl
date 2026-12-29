// What the runner says to a run that has to go on, and the sums it keeps of a run's usage: pure
// helpers of `runner.ts`.
import { statSync } from 'node:fs';
import type { ReportedWindow, ToolLevel, Usage } from '../adapters/contract.js';
import { HostCallError } from '../host/client.js';
import { REPORT_USAGE } from '../reports/report.js';

/** How much of a check's output its agent and its assigner see: the end of it. */
export const CHECK_TAIL_CHARS = 3000;

/** How a report is handed in again, at `level`. */
const reportAgain = (level: ToolLevel): string =>
  level === 'full' || level === 'shell'
    ? `Then hand in your whole report again with \`${REPORT_USAGE}\`.`
    : 'Then end your reply with your whole report block again.';

/** Sent back once: a report says done and names files that aren't there (P71 point 1). */
export function missingPrompt(missing: readonly string[], level: ToolLevel = 'full'): string {
  return [
    `Your report says done, but ${missing.length === 1 ? 'this file' : 'these files'} it names under OUTPUTS ${missing.length === 1 ? "doesn't" : "don't"} exist: ${missing.join(', ')}.`,
    'Make what is missing, or correct the path, or leave it out and say in the summary why, e.g. that you deleted it.',
    reportAgain(level),
  ].join('\n');
}

/** Sent back once: the job's check failed (P71 point 3). */
export function checkPrompt(
  command: string,
  code: number,
  tail: string,
  level: ToolLevel = 'full',
  failedLine?: string,
): string {
  return [
    `Your report says done, but this job's check failed: \`${command}\` ended with exit code ${code}.${failedLine === undefined ? '' : ` Its ${failedLine}.`} The end of its output:`,
    '',
    tail.trim() === '' ? '(it printed nothing)' : tail.trim(),
    '',
    "Fix the cause, not the check. If it fails for a reason that isn't yours, say so in the summary.",
    reportAgain(level),
  ].join('\n');
}

/**
 * A failure that points at the adapter (FR-08.18): its own call failed. A call cut off with the
 * modification host isn't one, nor one its adapter says lacks something outside it (ADR-0010).
 */
export function adapterFault(error: unknown): error is HostCallError {
  return error instanceof HostCallError && error.code !== 'cut-off' && error.code !== 'unavailable';
}

/** The size of a file in bytes, 0 when it isn't there (a flow step's file output). */
export function fileSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** The most of a reply kept with a run's end. */
export const REPLY_CHARS = 60_000;

/** Adds `usage` to the run's total so far. */
export function addUsage(
  total: NonNullable<Usage> | undefined,
  turn: NonNullable<Usage>,
): NonNullable<Usage> {
  if (!total) return { ...turn, amounts: { ...turn.amounts } };
  const amounts = { ...total.amounts };
  for (const [key, value] of Object.entries(turn.amounts))
    amounts[key] = (amounts[key] ?? 0) + value;
  const merged: NonNullable<Usage> = {
    unit: total.unit === 'tokens' || turn.unit === 'tokens' ? 'tokens' : 'runs',
    source: total.source === 'reported' && turn.source === 'reported' ? 'reported' : 'estimated',
    amounts,
  };
  const totals = turn.totals ?? total.totals;
  if (totals) merged.totals = totals;
  const windows: ReportedWindow[] | undefined = turn.windows ?? total.windows;
  if (windows) merged.windows = windows;
  if (turn.context !== undefined) merged.context = turn.context;
  return merged;
}

/** A session's running totals moved on by a turn's `amounts`. */
export function moveTotals(
  totals: Record<string, number> | null,
  amounts: Record<string, number>,
): Record<string, number> {
  const moved = { ...totals };
  for (const [key, value] of Object.entries(amounts)) moved[key] = (moved[key] ?? 0) + value;
  return moved;
}

/** The expression of an adapter's `paid_marker`; none when it says none or a broken one. */
export function markerOf(source: string | undefined): RegExp | undefined {
  if (source === undefined) return undefined;
  try {
    return new RegExp(source);
  } catch {
    return undefined;
  }
}

/** What a run on paid use cost, as far as its tool says. */
export function paidCost(usage: NonNullable<Usage> | undefined): string {
  const cost = usage?.source === 'reported' ? usage.amounts.cost_usd : undefined;
  return cost === undefined
    ? "the tool didn't say what it cost"
    : `the tool puts the whole run at $${cost.toFixed(2)}, and not which part of it was paid`;
}
