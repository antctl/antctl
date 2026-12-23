// `antctl on|sleep|off <person>` (P57): a person that is on keeps one conversation, waits when there
// is nothing to do, and goes on in it when a message, a task, an answer or an event comes. `sleep`
// keeps the conversation and lets everything wait; `off` ends it. The person, its memory and its
// rules stay in every case.
import { daemonAlive } from '../daemon/alive.js';
import { AppError, UsageError } from '../errors.js';
import type { KeptRow, Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { keptWait } from '../runs/kept.js';
import type { CommandSpec, Context } from './context.js';
import { startHelperFor } from './helper.js';
import { resolveId, shortId } from './ids.js';
import { withLedger } from './open.js';

const nameOf = (kept: KeptRow): string => kept.agent.slice(kept.agent.indexOf(':') + 1);

/** Where a kept conversation is: `in goal ab12cd34`, `in project shop`, or empty. */
export function keptPlace(kept: KeptRow): string {
  if (kept.goal !== null) return ` in goal ${shortId(kept.goal)}`;
  return kept.project === null ? '' : ` in project ${kept.project}`;
}

/** A person's ref, refused for a process, a retired one and one that isn't there. */
async function personRef(ledger: Ledger, name: string): Promise<`person:${string}`> {
  const agent = await ledger.agent(name.replace(/^person:/, ''));
  if (!agent) {
    throw new AppError(`there's no person "${name}"`, {
      fix: `see them with \`${COMMAND} status\``,
    });
  }
  if (agent.kind !== 'person') {
    throw new AppError(`${agent.name} is a process: it starts by itself, so it isn't kept on`, {
      fix: `\`${COMMAND} process set ${agent.name}\` changes when it starts`,
    });
  }
  if (agent.retiredAt !== null) throw new AppError(`${agent.name} is retired: it gets no runs`);
  return `person:${agent.name}`;
}

/** The one kept conversation of `name` meant: of `--goal`, or the only one. */
async function pickKept(ledger: Ledger, name: string, goal?: string): Promise<KeptRow> {
  const ref = await personRef(ledger, name);
  const mine = (await ledger.kept()).filter((one) => one.agent === ref);
  if (mine.length === 0) {
    throw new AppError(`${name} isn't on`, { fix: `\`${COMMAND} on ${name}\` turns it on` });
  }
  const wanted = goal === undefined ? undefined : await resolveId(ledger, 'goal', goal);
  const found = wanted === undefined ? mine : mine.filter((one) => one.goal === wanted);
  if (found.length === 1) return found[0]!;
  throw new UsageError(
    found.length === 0
      ? `${name} isn't on in goal ${goal}`
      : `${name} is on in ${mine.length} places:${mine.map((one) => keptPlace(one) || ' outside goals').join(',')}`,
    { fix: 'name the goal with --goal' },
  );
}

async function turnOn(
  ctx: Context,
  name: string,
  options: { goal?: string; project?: string },
): Promise<void> {
  if (options.goal !== undefined && options.project !== undefined) {
    throw new UsageError("--goal can't be used with --project: a goal has its own project");
  }
  const out = await withLedger(
    ctx,
    async (ledger) => {
      const agent = await personRef(ledger, name);
      const goal =
        options.goal === undefined ? null : await resolveId(ledger, 'goal', options.goal);
      const row = goal === null ? undefined : await ledger.goal(goal);
      if (row && (row.state === 'done' || row.state === 'cancelled')) {
        throw new AppError(`goal ${shortId(row.id)} is ${row.state}`);
      }
      if (options.project !== undefined && !(await ledger.project(options.project))) {
        throw new AppError(`there's no project "${options.project}"`, {
          fix: `see them with \`${COMMAND} project list\``,
        });
      }
      const project = row?.project ?? options.project ?? null;
      const { kept, was } = await ledger.turnOn({
        agent,
        goal,
        project,
        // What an agent turns on for a goal ends with it, so it leaves nothing behind.
        until: goal !== null && ledger.callerRun() !== undefined ? 'goal' : 'off',
      });
      return { kept, was, running: (await daemonAlive(ctx.home.dir, ledger)).alive };
    },
    { poke: true },
  );
  const { kept, was } = out;
  const who = `${nameOf(kept)}${keptPlace(kept)}`;
  const line =
    was === 'on'
      ? `${who} is on already`
      : was === 'sleeping'
        ? `${who} is on again; it goes on with what waited for it`
        : `${who} is on: it keeps one conversation until ${kept.until === 'goal' ? 'its goal ends' : `\`${COMMAND} off ${nameOf(kept)}\``}. Tell it something with \`${COMMAND} message ${nameOf(kept)} "<text>"\``;
  ctx.io.stdout(ctx.json ? `${JSON.stringify({ ...kept, was })}\n` : `${line}\n`);
  await startHelperFor(ctx, { running: out.running, work: true });
}

/** `sleep` and `off`: `change` ends or rests the one meant. */
async function rest(
  ctx: Context,
  name: string,
  goal: string | undefined,
  change: (ledger: Ledger, kept: KeptRow) => Promise<string>,
): Promise<void> {
  const out = await withLedger(
    ctx,
    async (ledger) => {
      const kept = await pickKept(ledger, name, goal);
      const busy = await keptWait(ledger, { ...kept, state: 'on' });
      const said = await change(ledger, kept);
      return { kept, line: `${said}${busy ? '; what it does now goes on to its end' : ''}` };
    },
    { poke: true },
  );
  ctx.io.stdout(ctx.json ? `${JSON.stringify({ id: out.kept.id })}\n` : `${out.line}\n`);
}

const goalOption = (options: Record<string, unknown>): string | undefined =>
  typeof options.goal === 'string' ? options.goal : undefined;

export const onCommand: CommandSpec = {
  name: 'on',
  summary: 'keep a person on: one conversation that goes on with each message and task',
  needsHome: true,
  configure(command) {
    command
      .argument('<person>', 'the person, e.g. coder')
      .option('--goal <id>', 'only for this goal: its tasks, messages and answers')
      .option('--project <name>', 'the project it works in, when it is for no goal')
      .addHelpText(
        'after',
        `\nNothing runs and nothing is spent while it waits.\n\nExample:\n  ${COMMAND} on coder --project shop\n  ${COMMAND} message coder "how does the login work?"\n  ${COMMAND} sleep coder    it keeps the conversation, and what comes waits\n  ${COMMAND} off coder      the conversation ends`,
      );
  },
  async run(ctx, args, options) {
    await turnOn(ctx, String(args[0]), options as { goal?: string; project?: string });
  },
};

export const sleepCommand: CommandSpec = {
  name: 'sleep',
  summary: 'let a person that is on sleep: its conversation stays, what comes waits until `on`',
  needsHome: true,
  configure(command) {
    command
      .argument('<person>', 'the person, e.g. coder')
      .option('--goal <id>', 'the goal it is on in, when it is on in several');
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    await rest(ctx, name, goalOption(options), async (ledger, kept) => {
      if (kept.state === 'sleeping') return `${name} sleeps already`;
      await ledger.sleepKept(kept);
      return `${name} sleeps${keptPlace(kept)}: what comes for it waits until \`${COMMAND} on ${name}${kept.goal === null ? '' : ` --goal ${shortId(kept.goal)}`}\``;
    });
  },
};

export const offCommand: CommandSpec = {
  name: 'off',
  summary: 'turn off a person that is on: its conversation ends, the person stays',
  needsHome: true,
  configure(command) {
    command
      .argument('<person>', 'the person, e.g. coder')
      .option('--goal <id>', 'the goal it is on in, when it is on in several');
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    await rest(ctx, name, goalOption(options), async (ledger, kept) => {
      await ledger.turnOff(kept, 'asked for');
      return `${name} is off${keptPlace(kept)}: its conversation is over; its memory and rules stay`;
    });
  },
};
