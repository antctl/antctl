// Escalating after repeated failures, surfaced (FR-13.02, ADR-0030 point 10; P10 point 0.8): once
// a task's `failed` reports on one lane at one effort reach `[runs] failures_to_move_up`, its
// assigner's item says so, and a `task retry` on the same lane and effort says it again and goes
// ahead. The assigner chooses a higher effort or a stronger lane; the harness never raises one.
import type { Effort } from '../lanes/effort.js';
import type { Ledger } from '../ledger/ledger.js';
import { laneHints } from '../scorecard/scorecard.js';

/** The line for `count` failures on `lane` at `effort`. */
export function moveUpText(count: number, lane: string, effort: Effort | null): string {
  return `failed ${count} times on ${lane}${effort ? ` at ${effort}` : ''}: retry it at a higher effort or on a stronger model`;
}

/**
 * The move-up line for `task` on `lane` at `effort`, when its `failed` reports there reached
 * `after`; undefined otherwise.
 */
export async function moveUpLine(
  ledger: Ledger,
  task: string,
  lane: string,
  effort: Effort | null,
  after: number,
): Promise<string | undefined> {
  const found = (await ledger.failedReportsAt(task)).find(
    (one) => one.lane === lane && one.effort === effort,
  );
  return found && found.count >= after ? moveUpText(found.count, lane, effort) : undefined;
}

/** Every lane and effort `task` failed on `after` times or more, as move-up lines. */
export async function moveUpLines(ledger: Ledger, task: string, after: number): Promise<string[]> {
  return (await ledger.failedReportsAt(task))
    .filter((one) => one.count >= after)
    .map((one) => moveUpText(one.count, one.lane, one.effort));
}

/**
 * The scorecard's effort hints for `task`'s kind on every lane where one has kept passing (P10
 * points 0.8 and 0.11), shown beside the move-up line so its assigner can pick; none for a task
 * with no kind.
 */
export async function moveUpHints(ledger: Ledger, task: string, streak: number): Promise<string[]> {
  const row = await ledger.task(task);
  if (!row?.kind) return [];
  return laneHints(await ledger.scoreFacts(), row.kind, streak);
}
