// A person that stays on (P57): its kept conversation. On is no running program: between turns nothing
// runs and nothing is spent. What stays is the agent tool's session, its folder `runs/<kept id>/` and
// the ledger's rows. The next thing for the person, a message, an answer, an event or a task, resumes
// that session, in the folder that thing is about; one at a time. It starts fresh, with what it did so
// far, when its rules changed, its model did, or the session is gone.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RunSpec } from '../adapters/contract.js';
import { AGENT_FOLDERS } from '../agents/files.js';
import { shortId } from '../cli/ids.js';
import {
  KEPT_EVENTS,
  type InboxItem,
  type KeptRow,
  type Ledger,
  type TaskRow,
} from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { removeRunDir, runDirs } from './folder.js';

/** What cleaning a kept conversation needs, kept in its folder. */
interface KeptSession {
  lane: string;
  spec: RunSpec;
  toolEnv: Record<string, string>;
  /** Its sessions before the last renewals. */
  past?: KeptSession[];
}

const noteOf = (home: string, kept: string): string =>
  path.join(runDirs(home, kept).dir, 'kept.json');

/** Notes the session a kept conversation goes on in, for its end. */
export function saveKept(home: string, kept: string, one: KeptSession): void {
  mkdirSync(runDirs(home, kept).dir, { recursive: true });
  const spec = { ...one.spec, prompt: '', contextText: '' };
  const { past = [], ...before } = readNote(home, kept) ?? {};
  if (before.spec && before.spec.session !== spec.session) past.push(before as KeptSession);
  writeFileSync(noteOf(home, kept), JSON.stringify({ ...one, spec, past }), 'utf8');
}

function readNote(home: string, kept: string): Partial<KeptSession> | undefined {
  try {
    return JSON.parse(readFileSync(noteOf(home, kept), 'utf8')) as Partial<KeptSession>;
  } catch {
    return undefined;
  }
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
  if (kept.renewed?.run === last) return { fresh: kept.renewed.why };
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

/** The rules an agent works by, by path: a session that started with others isn't gone on in. */
export function rulesFiles(person: string | undefined, project: string | undefined): string[] {
  const files = ['team/rules.md'];
  if (project !== undefined) files.push(`team/projects/${project}/rules.md`);
  if (person !== undefined) {
    const root = `${AGENT_FOLDERS.person}/${person}`;
    files.push(`${root}/person.md`, `${root}/rules.md`);
    if (project !== undefined) files.push(`${root}/projects/${project}/rules.md`);
  }
  return files;
}

/** True when a rule the kept conversation was given reads differently now, or is gone. */
async function rulesChanged(ledger: Ledger, home: string, run: string): Promise<boolean> {
  const files = (await ledger.runContext(run))?.files;
  if (!Array.isArray(files)) return false;
  for (const file of files as { path?: unknown; from?: unknown; hash?: unknown; listed?: true }[]) {
    if (file.from !== 'folder' || file.listed || typeof file.path !== 'string') continue;
    if (!/(^|\/)(rules|person)\.md$/.test(file.path)) continue;
    let text: string;
    try {
      text = readFileSync(path.join(home, file.path), 'utf8');
    } catch {
      return true;
    }
    if (createHash('sha256').update(text).digest('hex') !== file.hash) return true;
  }
  return false;
}

/**
 * Why a kept conversation has to start anew before it goes on, so its last session writes a note
 * first; undefined when it needn't, or can't. Without `next` only its size counts; with it, the lane
 * it goes on on and its rules do too.
 */
export async function renewalDue(
  ledger: Ledger,
  home: string,
  kept: KeptRow,
  renewTokens: number,
  next?: { lane: string },
): Promise<{ lane: string; why: string } | undefined> {
  const last = kept.runs.at(-1);
  if (last === undefined || kept.state !== 'on' || kept.renewed?.run === last) return undefined;
  const run = await ledger.run(last);
  if (!run?.session || run.state !== 'ended' || !existsSync(runDirs(home, kept.id).dir)) {
    return undefined;
  }
  const size = renewTokens > 0 ? ((await ledger.contextOf(last)) ?? 0) : 0;
  const why =
    size > renewTokens
      ? 'its conversation got long'
      : next && next.lane !== run.lane
        ? `it goes on on ${next.lane}`
        : next && (await rulesChanged(ledger, home, last))
          ? 'its rules changed'
          : undefined;
  return why === undefined ? undefined : { lane: run.lane, why };
}

/** What a kept conversation's session is asked before a new one goes on. */
export const HANDOVER_PROMPT = `Your conversation goes on in a new session that knows nothing of this one but what you write now. Do no work and change nothing. Reply with only a note to yourself, in at most 600 words:

1. What you are on, and what was agreed, with whom.
2. What is open: what you said you would do, and whose answer you wait for.
3. The files, commands and ids that matter, and what you found out about them that takes long to find again.
`;

/** Records that a kept conversation starts anew after `run`, from `note`, as the harness. */
export async function noteRenewal(
  ledger: Ledger,
  kept: KeptRow,
  run: string,
  why: string,
  note: string,
): Promise<void> {
  await ledger.recordHarness(
    KEPT_EVENTS.renewed,
    { kept: kept.id, agent: kept.agent, run, why, note: /^none\.?$/i.test(note) ? '' : note },
    { project: kept.project },
  );
}

/** The most messages a new session is told of. */
const LAST_MESSAGES = 10;

/** The most runs a new session is told of. */
const SO_FAR = 10;

/** What was done in a kept conversation, for a new session of it: from the ledger, no model call. */
export async function keptSoFar(ledger: Ledger, kept: KeptRow): Promise<string[]> {
  const lines: string[] = [];
  const { renewed } = kept;
  if (renewed && renewed.note !== '') lines.push('Your own note:', '', renewed.note, '');
  // With a note, only what came after it.
  const from = renewed && renewed.note !== '' ? kept.runs.indexOf(renewed.run) + 1 : 0;
  for (const id of kept.runs.slice(from).slice(-SO_FAR)) {
    const run = await ledger.run(id);
    if (!run) continue;
    const task = run.task === null ? undefined : await ledger.task(run.task);
    const report = await ledger.report(id);
    const what = task ? `task "${task.title}"` : 'you were woken for items in your inbox';
    const said = report?.summary ? `: ${report.summary}` : '';
    lines.push(`- ${run.startedAt.slice(0, 16).replace('T', ' ')} ${what}${said}`);
  }
  const since = from > 0 ? renewed!.at : kept.since;
  const messages = await ledger.messagesOf(kept.agent, kept.goal, since, LAST_MESSAGES);
  if (messages.length > 0) lines.push('', 'The last messages:');
  for (const one of messages) {
    const who = one.from === kept.agent ? `you to ${one.to}` : `${one.from} to you`;
    lines.push(`- ${who}: ${one.text}`);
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
    const { past = [], ...note } = readNote(home, id) ?? {};
    for (const one of note.spec ? [...past, note as KeptSession] : past) {
      // One its tool doesn't remove stays there; its folder goes all the same.
      await deps.remove(one).catch(() => undefined);
    }
    await removeRunDir(home, id);
  }
  return ended;
}
