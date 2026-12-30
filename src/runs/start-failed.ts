// Why a job that should have started didn't (P93), when starting it failed for a reason nothing else
// says: it stays queued and is tried again, and its card, `status` and the UI say what went wrong.
import type { Ledger, TaskRow } from '../ledger/ledger.js';

const START_FAILED_EVENT = 'task.start_failed';

async function lastFor(
  ledger: Ledger,
  task: string,
): Promise<{ why: string; at: string } | undefined> {
  const row = (await ledger.history({ type: START_FAILED_EVENT })).findLast(
    (one) => (one.body as { task?: unknown }).task === task,
  );
  const why = (row?.body as { why?: unknown } | undefined)?.why;
  return row === undefined || typeof why !== 'string' ? undefined : { why, at: row.at };
}

/** Records it, once for each reason: the start is tried again every few seconds. */
export async function noteStartFailed(ledger: Ledger, task: string, why: string): Promise<void> {
  const line = why.split(/\r?\n/)[0]!.trim();
  if (line === '' || (await lastFor(ledger, task))?.why === line) return;
  await ledger.recordHarness(START_FAILED_EVENT, { task, why: line });
}

/** Why `task` couldn't start at its last try; undefined when it isn't queued or none failed. */
export async function startFailed(ledger: Ledger, task: TaskRow): Promise<string | undefined> {
  if (task.state !== 'queued') return undefined;
  const last = await lastFor(ledger, task.id);
  if (last === undefined) return undefined;
  const started = (await ledger.runs(task.id)).at(-1)?.startedAt;
  return started !== undefined && started > last.at ? undefined : last.why;
}
