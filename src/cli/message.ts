// `antctl message <person|process|you> "<text>" [--goal <id>] [--task <id>]` (FR-10.15, FR-10.16;
// ADR-0024): written to the recipient's inbox first, with its sender, caller class, front door
// (`cli`) and priority; one naming a task its recipient owns goes with that task's live or next
// run. The sender never starts an agent: the daemon delivers it, or wakes the recipient.
// `antctl message --run <id>[,<id>…] "<text>"` and `--all [--goal] [--person] [--project] "<text>"`
// (FR-10.27, P33): one copy for each run, each its own inbox item with its own delivery state.
import { AppError, UsageError } from '../errors.js';
import type { Ledger, Recipient } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { daemonAlive } from '../daemon/alive.js';
import type { CommandSpec, Context } from './context.js';
import { startHelperFor } from './helper.js';
import { resolveId, shortId } from './ids.js';
import { collect } from './create.js';
import { withLedger } from './open.js';
import { keptOfTask } from '../runs/kept.js';

/** A recipient by name: you, or a person or process (`person:<name>` and `process:<name>` too). */
export async function recipientOf(ledger: Ledger, name: string): Promise<Recipient> {
  const text = name.trim();
  if (text === 'you') return 'you';
  const bare = text.replace(/^(person|process):/, '');
  const agent = await ledger.agent(bare);
  if (!agent || (text !== bare && !text.startsWith(`${agent.kind}:`))) {
    throw new AppError(`there's no person or process named "${bare}"`, {
      fix: `\`${COMMAND} status\` lists them`,
    });
  }
  return `${agent.kind}:${agent.name}`;
}

async function run(
  ctx: Context,
  to: string,
  text: string,
  options: { goal?: string; task?: string; endTurn?: boolean },
): Promise<void> {
  if (text.trim() === '') throw new UsageError('a message needs its text');
  const line = await withLedger(
    ctx,
    async (ledger) => {
      if (options.endTurn === true) await mayRest(ledger);
      const sent = await ledger.sendMessage({
        to: await recipientOf(ledger, to),
        text,
        ...(options.goal === undefined
          ? {}
          : { goal: await resolveId(ledger, 'goal', options.goal) }),
        ...(options.task === undefined
          ? {}
          : { task: await resolveId(ledger, 'task', options.task) }),
      });
      if (options.endTurn === true) await ledger.rest([`from:${sent.item.recipient}`]);
      // A person that is on takes it as its conversation's next turn (P57).
      const about = sent.item.goal;
      const kept =
        sent.item.route === null ? await ledger.keptFor(sent.item.recipient, about) : undefined;
      const name = sent.item.recipient.slice(sent.item.recipient.indexOf(':') + 1);
      const taken = !kept
        ? undefined
        : kept.state === 'on'
          ? `${name} is on and takes it next`
          : `${name} sleeps: it waits until \`${COMMAND} on ${name}\``;
      const where =
        sent.item.route === 'task'
          ? `with task ${shortId(sent.item.task!)}'s run`
          : `in ${sent.item.recipient === 'you' ? 'your' : `${sent.item.recipient}'s`} inbox`;
      return {
        daemon: {
          running: (await daemonAlive(ctx.home.dir, ledger)).alive,
          work: sent.item.recipient !== 'you' && kept?.state !== 'sleeping',
        },
        text: `${
          taken
            ? `message ${shortId(sent.message)}: ${taken} (item ${shortId(sent.item.id)})`
            : `message ${shortId(sent.message)} to ${sent.item.recipient} waits ${where} (item ${shortId(sent.item.id)})`
        }${options.endTurn === true ? '\nend your turn now, with no report: you go on in this conversation when the answer comes' : ''}`,
        json: {
          message: sent.message,
          to: sent.item.recipient,
          item: sent.item.id,
          route: sent.item.route,
          task: sent.item.task,
          goal: sent.item.goal,
        },
      };
    },
    { poke: true },
  );
  // `--json`: what it did (FR-15.27).
  ctx.io.stdout(ctx.json ? `${JSON.stringify(line.json)}\n` : `${line.text}\n`);
  await startHelperFor(ctx, line.daemon);
}

/** Refuses `--end-turn` where no answer could start the agent again. */
async function mayRest(ledger: Ledger): Promise<void> {
  const id = ledger.callerTask();
  const task = id ? await ledger.task(id) : undefined;
  if (task && (await keptOfTask(ledger, task))?.state === 'on') return;
  throw new UsageError('--end-turn is for an agent that is on and works on a task', {
    fix: 'leave it out: a message to an agent that is on starts it by itself',
  });
}

interface MessageOptions {
  endTurn?: boolean;
  goal?: string;
  task?: string;
  run?: string[];
  all?: boolean;
  person?: string;
  project?: string;
}

/** Messages to runs (FR-10.27): `--run` ids or `--all` live runs, one copy each. */
async function toRuns(ctx: Context, text: string, options: MessageOptions): Promise<void> {
  if (text.trim() === '') throw new UsageError('a message needs its text');
  const ids = (options.run ?? []).flatMap((one) => one.split(',')).map((one) => one.trim());
  if (options.run !== undefined && (ids.length === 0 || ids.includes(''))) {
    throw new UsageError('--run needs run ids, separated by commas');
  }
  if (options.run !== undefined) {
    const clash = options.all ? '--all' : options.task ? '--task' : options.goal ? '--goal' : '';
    if (clash !== '') throw new UsageError(`--run can't be used with ${clash}`);
  }
  if (options.all !== true && (options.person !== undefined || options.project !== undefined)) {
    throw new UsageError('--person and --project narrow --all; they go with nothing else');
  }
  if (options.all === true && options.task !== undefined) {
    throw new UsageError("--all can't be used with --task");
  }
  const sent = await withLedger(
    ctx,
    async (ledger) =>
      ledger.sendToRuns({
        text,
        ...(options.run === undefined
          ? {
              all: {
                ...(options.goal === undefined
                  ? {}
                  : { goal: await resolveId(ledger, 'goal', options.goal) }),
                ...(options.person === undefined ? {} : { person: options.person }),
                ...(options.project === undefined ? {} : { project: options.project }),
              },
            }
          : { runs: ids }),
      }),
    { poke: true },
  );
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify({ message: sent.message, copies: sent.items })}\n`);
    return;
  }
  const lines: string[] = [];
  for (const run of sent.skipped) {
    lines.push(`skipped run ${shortId(run)}: a run doesn't message itself`);
  }
  if (sent.message === null) {
    lines.push(
      sent.skipped.length > 0
        ? 'no other run to send to; nothing was written'
        : 'no live run matches; nothing was written',
    );
  }
  for (const copy of sent.items) {
    const who = [
      copy.agent === null || copy.agent === 'bare' ? '-' : copy.agent.replace(/^[a-z]+:/, ''),
      ...(copy.task === null ? [] : [`task ${shortId(copy.task)}`]),
    ];
    const whose = copy.to === 'you' ? 'your' : `${copy.to}'s`;
    const live = copy.route === 'run';
    const desk = copy.agent === null && !live && !copy.passedOn;
    const where = live
      ? 'with the run'
      : copy.route === 'task'
        ? `goes to task ${shortId(copy.task!)}'s next run`
        : `goes to ${whose} inbox`;
    lines.push(
      copy.passedOn
        ? `message ${shortId(sent.message!)} to run ${shortId(copy.run)} ended: ${where}`
        : `message ${shortId(sent.message!)} to run ${shortId(copy.run)} (${desk ? 'your session' : who.join(', ')}): ${desk ? 'in your inbox' : where}`,
    );
  }
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
}

export const messageCommand: CommandSpec = {
  name: 'message',
  summary: 'send a message to a person, a process or you, through its inbox',
  needsHome: true,
  configure(command) {
    command
      .argument('<to-or-text>', 'a person, a process or you; with --run or --all, the message')
      .argument('[text]', 'the message')
      .option('--goal <id>', "the goal it is about (with --all: only that goal's runs)")
      .option('--task <id>', "the task it is about: it goes with the task's run")
      .option('--run <ids>', 'send to these runs, separated by commas (repeatable)', collect)
      .option(
        '--end-turn',
        'for an agent that is on: end your turn now and go on when the answer comes',
      )
      .option('--all', 'send to every live task, wake and process run')
      .option('--person <name>', 'with --all: only runs of this person or process')
      .option('--project <name>', 'with --all: only runs in this project');
  },
  async run(ctx, args, rawOptions) {
    const options = rawOptions as MessageOptions;
    if (options.run !== undefined || options.all === true) {
      if (args[1] !== undefined) {
        throw new UsageError('with --run or --all, give only the message (no recipient)');
      }
      return toRuns(ctx, String(args[0]), options);
    }
    if (options.person !== undefined || options.project !== undefined) {
      throw new UsageError('--person and --project narrow --all; they go with nothing else');
    }
    if (args[1] === undefined) {
      throw new UsageError('a message needs a recipient and its text', {
        fix: 'name a person, a process or you, then the text; or use --run or --all',
      });
    }
    await run(ctx, String(args[0]), String(args[1]), options);
  },
};
