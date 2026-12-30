// What a review job said, in one place for `wait`, `task` and their exit codes (P92 1.5).
import type { Ledger } from '../ledger/ledger.js';
import { reviewVerdict, type Finding } from '../reports/types.js';

export interface ReviewVerdict {
  /** Null when no verdict can be read. */
  verdict: 'approve' | 'changes-requested' | null;
  findings: Finding[];
}

/**
 * The verdict of `task`'s last run, when the task reviews another (`--reviews`) or is a built-in
 * review; undefined for any other task. One commit with changes requested decides for all.
 */
export async function verdictOf(ledger: Ledger, task: string): Promise<ReviewVerdict | undefined> {
  const created = ((await ledger.taskCreated(task))?.body ?? {}) as Record<string, unknown>;
  if (typeof created.reviews !== 'string' && created.review !== 'built-in') return undefined;
  const last = (await ledger.runs(task)).at(-1);
  const report = last === undefined ? undefined : await ledger.report(last.id);
  const said = (report?.outputs ?? []).flatMap((one) => {
    const read = one.type === 'review' ? reviewVerdict(one.value) : undefined;
    return read ? [read.verdict] : [];
  });
  return {
    verdict: said.includes('changes-requested')
      ? 'changes-requested'
      : said.length > 0
        ? 'approve'
        : null,
    findings: report?.findings ?? [],
  };
}
