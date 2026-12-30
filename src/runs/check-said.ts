// What came of a job's check when it was tried as the job started (P93), as the ledger keeps it. Apart from
// `check-before.ts`, which tries it, so a command that only reads doesn't load what runs one.
import type { Ledger } from '../ledger/ledger.js';

export const CHECK_BEFORE_EVENT = 'check.before';

export interface CheckBefore {
  /** `cant-run`: its command isn't there; `skipped`: it wasn't tried. */
  state: 'passed' | 'failed' | 'cant-run' | 'skipped';
  /** What it said, or why it wasn't tried; one line. */
  why: string | null;
}

/** What the look found for `task`, when there was one. */
export async function beforeOf(ledger: Ledger, task: string): Promise<CheckBefore | undefined> {
  const row = (await ledger.history({ type: CHECK_BEFORE_EVENT })).findLast(
    (one) => (one.body as { task?: unknown }).task === task,
  );
  if (row === undefined) return undefined;
  const { state, said } = row.body as { state: CheckBefore['state']; said?: unknown };
  return { state, why: typeof said === 'string' ? said : null };
}
