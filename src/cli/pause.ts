// `antctl pause <agent>` and `antctl resume <agent>` (FR-11.32, FR-03.23; P12 point 0.7): a
// paused person or process gets no new runs (no task run, wake run or firing) until it's resumed,
// and the run it has going ends normally. Anyone may pause, you or any agent; resuming one you
// paused is yours only, an agent's pause anyone may lift. Each is a ledger row with who did it,
// and pokes the daemon.
import { AppError } from '../errors.js';
import type { AgentRow, Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { withLedger } from './open.js';

/** The person or process `name`, not retired. */
export async function pausable(ledger: Ledger, name: string): Promise<AgentRow> {
  const agent = await ledger.agent(name);
  if (!agent) {
    throw new AppError(`there's no person or process "${name}"`, {
      fix: `see them with \`${COMMAND} status\``,
    });
  }
  if (agent.retiredAt !== null) throw new AppError(`${agent.ref} is retired: it gets no runs`);
  return agent;
}

async function pause(ctx: Context, name: string, why: string | undefined): Promise<void> {
  const line = await withLedger(
    ctx,
    async (ledger) => {
      const agent = await pausable(ledger, name);
      const done = await ledger.pauseAgent(agent.ref, why);
      if (done.already) {
        return `${agent.ref} is paused already (by ${done.pause.by}); \`${COMMAND} resume ${name}\` lets it run again`;
      }
      const running = (await ledger.runningRuns()).filter((run) => run.agent === agent.ref).length;
      return `paused ${agent.ref}: it gets no new runs until \`${COMMAND} resume ${name}\`${running > 0 ? `; its running run ends normally` : ''} (row #${done.row!.seq})`;
    },
    { poke: true },
  );
  ctx.io.stdout(`${line}\n`);
}

/** `antctl resume <agent>`, run by `resume` when it's given an agent. */
export async function resumeAgent(
  ctx: Context,
  name: string,
  why: string | undefined,
): Promise<void> {
  const line = await withLedger(
    ctx,
    async (ledger) => {
      const agent = await pausable(ledger, name);
      const done = await ledger.resumeAgent(agent.ref, why);
      return done
        ? `resumed ${agent.ref}: it gets runs again (the pause by ${done.pause.by} is lifted, row #${done.row.seq})`
        : `${agent.ref} isn't paused: nothing to resume`;
    },
    { poke: true },
  );
  ctx.io.stdout(`${line}\n`);
}

export const pauseCommand: CommandSpec = {
  name: 'pause',
  summary: 'pause a person or process: no new runs until resume; its running run ends normally',
  needsHome: true,
  configure(command) {
    command
      .argument('<agent>', 'the person or process, e.g. coder')
      .option('--why <text>', 'why, recorded with the pause')
      .addHelpText(
        'after',
        `\nExample:\n  ${COMMAND} pause coder --why "its lane keeps failing"\n  ${COMMAND} resume coder`,
      );
  },
  async run(ctx, args, options) {
    await pause(ctx, String(args[0]), typeof options.why === 'string' ? options.why : undefined);
  },
};
