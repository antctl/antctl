// `antctl handoff <person> --lane <lane> [--tasks all|none]` (FR-09.19, NFR-08; P11 point 0.7
// and phase 4): moves a person to another lane, by you, its creator or itself.
import { loadAgents } from '../agents/load.js';
import { HANDOFF_TASKS, handOff, type HandoffTasks } from '../agents/handoff.js';
import { UsageError } from '../errors.js';
import { COMMAND } from '../name.js';
import { loadEnv } from './agents-status.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { redactionNotices, withLedger } from './open.js';

async function run(
  ctx: Context,
  person: string,
  options: { lane: string; tasks: string },
): Promise<void> {
  if (!(HANDOFF_TASKS as readonly string[]).includes(options.tasks)) {
    throw new UsageError(`"${options.tasks}" isn't a --tasks value`, {
      fix: `use ${HANDOFF_TASKS.join(' or ')}`,
    });
  }
  const settings = await ctx.settings();
  const result = await withLedger(
    ctx,
    async (ledger) => {
      const env = await loadEnv(ctx, ledger);
      return handOff(
        {
          ledger,
          home: ctx.home.dir,
          lanes: env.lanes,
          agents: await loadAgents(env),
          loader: env.loader,
          effort: settings.runs.effort,
        },
        { person, lane: options.lane, tasks: options.tasks as HandoffTasks },
      );
    },
    { record: true, poke: true },
  );
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({
        person: result.person,
        from: result.from,
        to: result.to,
        moved: result.moved.map((task) => task.id),
        running: result.running.map((task) => task.id),
        kept: result.kept.map(({ task, why }) => ({ task: task.id, lane: task.lane, why })),
      })}\n`,
    );
  } else {
    const lines =
      result.from === result.to
        ? [`${result.person} is on ${result.to} already`]
        : [`${result.person} now works on ${result.to} (was ${result.from})`];
    const running = new Set(result.running.map((task) => task.id));
    if (result.moved.length > 0) {
      lines.push(`moved ${result.moved.length} task${result.moved.length === 1 ? '' : 's'}:`);
      for (const task of result.moved) {
        lines.push(
          `  task ${shortId(task.id)}: ${task.title}${running.has(task.id) ? ` (running: this run finishes on ${result.from}; the next starts fresh on ${result.to})` : ''}`,
        );
      }
    }
    if (result.kept.length > 0) {
      lines.push('kept their lane:');
      for (const { task, why } of result.kept) {
        lines.push(`  task ${shortId(task.id)} on ${task.lane ?? '?'}: ${why}`);
      }
    }
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  }
  for (const line of redactionNotices(result.recorded)) ctx.io.stderr(`${line}\n`);
}

export const handoffCommand: CommandSpec = {
  name: 'handoff',
  summary: 'move a person to another model: its usual model, open tasks and wake-ups',
  needsHome: true,
  configure(command) {
    command
      .argument('<person>', "the person's name")
      .requiredOption('--lane <lane>', 'the lane it moves to')
      .option(
        '--tasks <which>',
        `all: its open tasks on its old lane move too; none: only its default lane`,
        'all',
      );
  },
  async run(ctx, args, options) {
    if (typeof options.lane !== 'string') {
      throw new UsageError('say which lane', {
        fix: `\`${COMMAND} handoff <person> --lane <lane>\``,
      });
    }
    await run(ctx, String(args[0]), {
      lane: options.lane,
      tasks: String(options.tasks ?? 'all'),
    });
  },
};
