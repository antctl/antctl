// What jobs like a new one used before, in tokens: finished jobs of the same project, done wholly
// on the same model at the same effort and tools level. A range, shown only with enough of them.
import { flowOfAssigner, WORK_EVENTS, type Ledger, type RunRow } from '../ledger/ledger.js';
import type { Effort } from '../lanes/effort.js';
import { tokensText, usageTokens } from './tokens.js';

/** The latest finished jobs of the project looked at. */
const LOOKED_AT = 200;
/** Fewer than this say nothing. */
const FEWEST = 5;
/** From this many on, the top and bottom tenth are left out. */
const TRIMMED_FROM = 10;
/** The latest run starts read for their tools levels, all at once. */
const STARTS_READ = 2000;

export async function similarJobsLine(
  ledger: Ledger,
  like: { project: string; lane: string; effort: Effort; tools: string },
): Promise<string | undefined> {
  const done = (await ledger.tasksIn(['done']))
    .filter(
      (task) =>
        task.project === like.project &&
        task.kind !== 'check' &&
        flowOfAssigner(task.assigner) === undefined,
    )
    .slice(-LOOKED_AT);
  const jobs: { since: string; runs: RunRow[] }[] = [];
  for (const task of done) {
    const runs = await ledger.runs(task.id);
    if (runs.length === 0) continue;
    if (runs.every((run) => run.lane === like.lane && run.effort === like.effort)) {
      jobs.push({ since: task.createdAt, runs });
    }
  }
  if (jobs.length < FEWEST) return undefined;
  const since = jobs.map((job) => job.since).sort()[0]!;
  const starts = await ledger.history({ type: WORK_EVENTS.runStarted, since, limit: STARTS_READ });
  const tools = new Map(
    starts.map((row) => {
      const body = (row.body ?? {}) as { run?: unknown; tools?: unknown };
      return [String(body.run), body.tools] as const;
    }),
  );
  const totals: number[] = [];
  for (const job of jobs) {
    if (!job.runs.every((run) => tools.get(run.id) === like.tools)) continue;
    let total = 0;
    for (const run of job.runs) {
      const usage = await ledger.usage(run.id);
      if (usage) total += usageTokens([usage]);
    }
    if (total > 0) totals.push(total);
  }
  if (totals.length < FEWEST) return undefined;
  totals.sort((a, b) => a - b);
  const cut = totals.length >= TRIMMED_FROM ? Math.floor(totals.length / 10) : 0;
  const low = tokensText(totals[cut]!);
  const high = tokensText(totals[totals.length - 1 - cut]!);
  const range = low === high ? `about ${low}` : `${low} to ${high}`;
  return `jobs like this used ${range} tokens here`;
}
