// A parent that ends its turn while its helpers work (P57): `antctl wait <id> --end-turn` from a run
// records what it waits for, the run ends `waiting` when its turn does, and its task is `blocked` on
// its helpers. Nothing runs and nothing is spent then. The daemon queues the task again, in the same
// session, as soon as one of them reports, asks, fails or looks odd, or a message for the task comes.
import { shortId } from '../cli/ids.js';
import type { KeptRow, Ledger, TaskRow } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { COMMAND } from '../name.js';
import { keptItems, keptOfTask } from './kept.js';

/** Something a parent waits for, by full id. */
export type HelperRef =
  | `task:${string}`
  | `goal:${string}`
  | `flow:${string}`
  /** An answer from someone it wrote to: `from:person:coder`. */
  | `from:${string}`;

/** What is new about a helper for the task `me` that waits for it; undefined while it just works. */
export async function newsOf(ledger: Ledger, ref: string, me: string): Promise<string | undefined> {
  const id = ref.slice(ref.indexOf(':') + 1);
  // What someone writes comes with the messages.
  if (ref.startsWith('from:')) return undefined;
  if (ref.startsWith('goal:')) {
    const goal = await ledger.goal(id);
    if (!goal || goal.state === 'open' || goal.state === 'in-progress') return undefined;
    return `goal ${shortId(id)} is ${goal.state}: \`${COMMAND} status ${shortId(id)}\``;
  }
  if (ref.startsWith('flow:')) {
    const run = await ledger.flowRun(id);
    if (!run || run.state === 'starting' || run.state === 'running' || run.state === 'draining') {
      return undefined;
    }
    return `flow run ${shortId(id)} is ${run.state}: \`${COMMAND} flow show ${shortId(id)}\``;
  }
  const task = await ledger.task(id);
  if (!task) return `task ${shortId(id)} is gone`;
  const name = `task ${shortId(id)} "${task.title}"`;
  if (task.state === 'waiting-decision') {
    const asked = (await ledger.requests({ task: id, state: 'open' })).find(
      (one) => one.toTask === me,
    );
    return asked
      ? `${name} asks: ${asked.question}\n  Answer with \`${COMMAND} answer ${shortId(asked.id)} "<answer>"\`, or pass it up with \`--up\`.`
      : undefined;
  }
  if (isFinalTask(task.state) || task.state === 'awaiting-assigner' || task.state === 'in-review') {
    const run = (await ledger.runs(id)).at(-1);
    const report = run ? await ledger.report(run.id) : undefined;
    const said = report?.summary ? `: ${report.summary}` : '';
    const next =
      task.state === 'awaiting-assigner'
        ? `it needs your decision, \`${COMMAND} task ${shortId(id)}\``
        : `\`${COMMAND} outputs ${shortId(id)}\` shows what it made`;
    return `${name} is ${task.state}${said}\n  ${next}`;
  }
  const odd = (await ledger.openTaps({ to: `task:${me}` })).find(
    (tap) => tap.task === id && !tap.left.some((one) => one.by === `task:${me}`),
  );
  return odd
    ? `${name} looks odd: ${odd.why}\n  Leave it by waiting again, tell it something with \`${COMMAND} message --run ${shortId(odd.run)} "<text>"\`, or stop it with \`${COMMAND} stop ${shortId(id)}\`.`
    : undefined;
}

/** The news of everything `refs` names, one entry each. */
export async function newsLines(
  ledger: Ledger,
  refs: readonly string[],
  me: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const ref of refs) {
    const news = await newsOf(ledger, ref, me);
    if (news !== undefined) out.push(`- ${news}`);
  }
  return out;
}

/** A kept conversation's task that waits for news with its turn over, or is about to go on with it. */
export async function restingTask(ledger: Ledger, kept: KeptRow): Promise<string | undefined> {
  for (const task of await ledger.tasksIn(['blocked', 'queued'])) {
    if (task.owner !== kept.agent || (await keptOfTask(ledger, task))?.id !== kept.id) continue;
    if (task.blockedOn?.kind === 'helpers') return task.id;
    const last = task.state === 'queued' ? (await ledger.runs(task.id)).at(-1) : undefined;
    if (last && (await ledger.restsOf(last.id)).length > 0) return task.id;
  }
  return undefined;
}

/** Queues each task whose helpers have news, or that has a message; the tasks queued. */
export async function wakeRested(ledger: Ledger): Promise<string[]> {
  const woken: string[] = [];
  const resting = (await ledger.tasksIn(['blocked'])).filter(
    (task: TaskRow) => task.blockedOn?.kind === 'helpers',
  );
  for (const task of resting) {
    const refs = task.blockedOn!.value.split(',');
    const kept = await keptOfTask(ledger, task);
    const messages = [
      ...(await ledger.itemsForTask(task.id)),
      ...(kept?.state === 'on' ? await keptItems(ledger, kept) : []),
    ];
    if (messages.length === 0 && (await newsLines(ledger, refs, task.id)).length === 0) continue;
    await ledger.moveTask(task.id, 'queued', 'news of its helpers');
    woken.push(task.id);
  }
  return woken;
}

/** Notes that the task `me` was told how each of its helpers looks odd; waiting again lets them be. */
export async function seeOdd(ledger: Ledger, refs: readonly string[], me: string): Promise<void> {
  if (refs.length === 0) return;
  const by = `task:${me}` as const;
  const taps = (await ledger.openTaps({ to: by })).filter((tap) =>
    refs.includes(`task:${tap.task}`),
  );
  await ledger.recordOddSeen(
    taps.filter((tap) => !tap.seen.some((one) => one.by === by)).map((tap) => tap.id),
    by,
  );
}
