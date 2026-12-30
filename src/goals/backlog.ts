// The backlog (P55): the jobs `antctl later` left for when there is quota to spare. Each is a one-off
// task of a `low` goal whose `task.created` row says `backlog`. This is its order, why each waits, and
// what it did lately, all from the ledger.
import type { Ledger, RunRow, TaskRow } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { cappedWait, quotaWaitText } from '../quota/wait.js';
import { tokensText, usageTokens } from '../scorecard/tokens.js';

/** The backlog's open jobs in the order they start, what runs first. */
export async function openBacklog(ledger: Ledger): Promise<TaskRow[]> {
  const { tasks, first } = await ledger.backlog();
  return tasks
    .filter((task) => !isFinalTask(task.state))
    .sort(
      (a, b) =>
        Number(b.state === 'running') - Number(a.state === 'running') ||
        (first.get(b.id) ?? 0) - (first.get(a.id) ?? 0) ||
        a.createdAt.localeCompare(b.createdAt),
    );
}

/** Why a job of the backlog waits, or what it does, in a few words. */
export async function backlogWhy(ledger: Ledger, task: TaskRow): Promise<string> {
  switch (task.state) {
    case 'queued':
      return 'starts as soon as a plan has room';
    case 'waiting-quota': {
      const capped = await cappedWait(ledger, task);
      if (capped) return `waits: ${capped.why} (${capped.lift})`;
      const why = (await ledger.quotaWait(task.id))?.why ?? '';
      return why.includes('no spare quota') && why.includes(';')
        ? 'no plan has quota to spare now'
        : ((await quotaWaitText(ledger, task)) ?? 'waits for quota');
    }
    case 'awaiting-assigner':
      return 'stopped short: accept it, retry it or drop it';
    case 'blocked':
      return task.blockedOn === null ? 'says it is blocked: retry it or drop it' : 'waits';
    case 'waiting-decision':
      return 'asks a question';
    case 'in-review':
      return 'waits for a review or a merge';
    default:
      return task.state;
  }
}

const DAY_MS = 86_400_000;

/** What the backlog did in the last day, in a line; undefined with no backlog. */
export async function backlogLine(ledger: Ledger, now = Date.now()): Promise<string | undefined> {
  const since = new Date(now - DAY_MS).toISOString();
  const { tasks } = await ledger.backlog();
  const lately = tasks.filter((task) => !isFinalTask(task.state) || task.updatedAt >= since);
  if (lately.length === 0) return undefined;
  const count = (what: (task: TaskRow) => boolean): number => lately.filter(what).length;
  const decide = (task: TaskRow): boolean =>
    ['awaiting-assigner', 'waiting-decision', 'in-review'].includes(task.state) ||
    (task.state === 'blocked' && task.blockedOn === null);
  const parts = [
    [count((task) => task.state === 'done'), 'done'],
    [count((task) => isFinalTask(task.state) && task.state !== 'done'), 'dropped or failed'],
    [count(decide), 'to decide'],
    [count((task) => !isFinalTask(task.state) && !decide(task)), 'left'],
  ] as const;
  const used = new Map<string, number>();
  for (const task of lately) {
    for (const run of await ledger.runs(task.id)) {
      if (run.startedAt < since) continue;
      const usage = await ledger.usage(run.id);
      const tokens = usage ? usageTokens([usage]) : 0;
      if (tokens > 0) used.set(toolOf(run), (used.get(toolOf(run)) ?? 0) + tokens);
    }
  }
  const spent = [...used].map(([tool, tokens]) => `${tokensText(tokens)} tokens on ${tool}`);
  const said = parts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
  return `backlog, last 24 hours: ${said.join(', ')}${spent.length > 0 ? `; used ${spent.join(', ')}` : ''}`;
}

const toolOf = (run: RunRow): string => run.lane.split('/')[0]!;
