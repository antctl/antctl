// A person that stays on (P57): its kept conversation. On is no running program: between turns nothing
// runs and nothing is spent. What stays is the agent tool's session, its folder `runs/<kept id>/` and
// the ledger's rows. The next thing for the person, a message, an answer, an event or a task, resumes
// that session, in the folder that thing is about; one at a time. It starts fresh, with what it did so
// far, when its rules changed, its model did, or the session is gone.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RunSpec } from '../adapters/contract.js';
import { shortId } from '../cli/ids.js';
import type { InboxItem, KeptRow, Ledger, TaskRow } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { removeRunDir, runDirs } from './folder.js';

/** What cleaning a kept conversation needs, kept in its folder. */
interface KeptSession {
  lane: string;
  spec: RunSpec;
  toolEnv: Record<string, string>;
}

const noteOf = (home: string, kept: string): string =>
  path.join(runDirs(home, kept).dir, 'kept.json');

/** Notes the session a kept conversation goes on in, for its end. */
export function saveKept(home: string, kept: string, one: KeptSession): void {
  mkdirSync(runDirs(home, kept).dir, { recursive: true });
  const spec = { ...one.spec, prompt: '', contextText: '' };
  writeFileSync(noteOf(home, kept), JSON.stringify({ ...one, spec }), 'utf8');
}

/**
 * The kept conversation a task goes on in: that of its goal, or the one outside goals for a one-off
 * task; none for a flow's step, a task told to start fresh, and any agent but a person.
 */
export async function keptOfTask(ledger: Ledger, task: TaskRow): Promise<KeptRow | undefined> {
  if (task.flowEntry !== null || task.goal === null || !task.owner?.startsWith('person:')) {
    return undefined;
  }
  const mine = (await ledger.kept()).filter((one) => one.agent === task.owner);
  if (mine.length === 0) return undefined;
  const created = (await ledger.taskCreated(task.id))?.body as { fresh?: unknown } | undefined;
  if (created?.fresh === true) return undefined;
  const goal = (await ledger.oneOffGoal(task.goal)) ? null : task.goal;
  return mine.find((one) => one.goal === goal);
}

/** Why something for a kept conversation has to wait; undefined when it can go on now. */
export async function keptWait(ledger: Ledger, kept: KeptRow): Promise<string | undefined> {
  const name = kept.agent.slice(kept.agent.indexOf(':') + 1);
  if (kept.state === 'sleeping') return `${name} sleeps`;
  const live = (await ledger.runningRuns()).find((run) => kept.runs.includes(run.id));
  return live === undefined ? undefined : `${name} is on and busy with run ${shortId(live.id)}`;
}

/** Where a kept conversation goes on: its last session, or why it starts a new one. */
export async function keptSession(
  ledger: Ledger,
  home: string,
  kept: KeptRow,
  lane: string,
): Promise<{ run: string; session: string } | { fresh: string | undefined }> {
  const last = kept.runs.at(-1);
  if (last === undefined) return { fresh: undefined };
  const run = await ledger.run(last);
  if (!run?.session) return { fresh: 'its last run had no session' };
  if (run.lane !== lane) return { fresh: `it ran on ${run.lane} before` };
  if (!existsSync(runDirs(home, kept.id).dir)) return { fresh: 'its folder is gone' };
  return { run: run.id, session: run.session };
}

/** What waits in the inbox for a kept conversation, oldest first. */
export async function keptItems(ledger: Ledger, kept: KeptRow): Promise<InboxItem[]> {
  const out: InboxItem[] = [];
  for (const item of await ledger.pendingItems()) {
    if (item.recipient !== kept.agent || item.route !== null) continue;
    if (await ledger.itemWaitsForStarter(item.id)) continue;
    // Written by a run of its own: it's settled without anyone reading it.
    if (item.byRun !== null && (await ledger.run(item.byRun))?.agent === kept.agent) continue;
    const goal = item.goal !== null && (await ledger.oneOffGoal(item.goal)) ? null : item.goal;
    if ((await ledger.keptFor(kept.agent, goal))?.id === kept.id) out.push(item);
  }
  return out;
}

/** Who else is on where `kept` is, and how to talk to them, as prompt lines; empty when nobody. */
export async function othersOn(ledger: Ledger, kept: KeptRow): Promise<string[]> {
  const others = (await ledger.kept()).filter(
    (one) => one.agent !== kept.agent && one.goal === kept.goal && one.project === kept.project,
  );
  if (others.length === 0) return [];
  const about = kept.goal === null ? '' : ` --goal ${shortId(kept.goal)}`;
  const names = others.map((one) => {
    const name = one.agent.slice(one.agent.indexOf(':') + 1);
    return `- ${name}${one.state === 'sleeping' ? ' (sleeps: what you write waits)' : ''}`;
  });
  return [
    ...names,
    '',
    `Each keeps its conversation, so just go on where you were. Write with \`${COMMAND} message <name> "<text>"${about}\`. To wait for the answer, add \`--end-turn\` and end your turn: you go on here when it comes.`,
  ];
}

/** The most runs a new session is told of. */
const SO_FAR = 10;

/** What was done in a kept conversation, for a new session of it: from the ledger, no model call. */
export async function keptSoFar(ledger: Ledger, kept: KeptRow): Promise<string[]> {
  const lines: string[] = [];
  for (const id of kept.runs.slice(-SO_FAR)) {
    const run = await ledger.run(id);
    if (!run) continue;
    const task = run.task === null ? undefined : await ledger.task(run.task);
    const report = await ledger.report(id);
    const what = task ? `task "${task.title}"` : 'you were woken for items in your inbox';
    const said = report?.summary ? `: ${report.summary}` : '';
    lines.push(`- ${run.startedAt.slice(0, 16).replace('T', ' ')} ${what}${said}`);
  }
  return lines;
}

export interface KeptCleanupDeps {
  ledger: Ledger;
  home: string;
  /** Removes sessions from their tool, given the lane they ran on. */
  remove: (one: KeptSession) => Promise<void>;
}

/**
 * Ends what is over: a conversation kept until its goal ends once it did, one of a retired person,
 * and the session and folder of each that is off. Returns the persons turned off.
 */
export async function endKept(deps: KeptCleanupDeps): Promise<string[]> {
  const { ledger, home } = deps;
  const ended: string[] = [];
  for (const kept of await ledger.kept()) {
    const goal = kept.goal === null ? undefined : await ledger.goal(kept.goal);
    const agent = await ledger.agent(kept.agent.slice(kept.agent.indexOf(':') + 1));
    const over =
      agent === undefined || agent.retiredAt !== null
        ? 'the person is retired'
        : (goal?.state === 'done' || goal?.state === 'cancelled') && kept.until === 'goal'
          ? 'its goal ended'
          : undefined;
    if (over === undefined || (await keptWait(ledger, { ...kept, state: 'on' }))) continue;
    await ledger.turnOff(kept, over);
    ended.push(`${kept.agent}: ${over}`);
  }
  const live = new Set((await ledger.runningRuns()).map((run) => run.id));
  for (const { id, runs } of await ledger.keptOff()) {
    if (!existsSync(runDirs(home, id).dir) || runs.some((run) => live.has(run))) continue;
    try {
      await deps.remove(JSON.parse(readFileSync(noteOf(home, id), 'utf8')) as KeptSession);
    } catch {
      // No note, or one that can't be read: only its folder is left to remove.
    }
    await removeRunDir(home, id);
  }
  return ended;
}
