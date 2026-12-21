import { retire } from '../agents/retire.js';
import type { AgentKind } from '../agents/names.js';
import { UsageError } from '../errors.js';
import { gitEnvOf } from '../worktrees/git.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { redactionNotices, withLedger } from './open.js';

async function run(ctx: Context, kind: AgentKind, name: string): Promise<void> {
  const retired = await withLedger(
    ctx,
    async (ledger) =>
      retire(
        {
          ledger,
          home: ctx.home.dir,
          git: gitEnvOf({ home: ctx.home.dir, env: ctx.io.env, settings: await ctx.settings() }),
        },
        kind,
        name,
      ),
    { record: true, poke: true },
  );
  const lines = [
    `retired ${kind} ${name}${retired.dir ? `; its folder is now ${retired.dir}` : ''}`,
    `what it was responsible for passes to ${retired.heir}:`,
    ...(retired.lines.length > 0
      ? retired.lines.map((line) => `  ${line}`)
      : ['  nothing to hand over']),
  ];
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  for (const line of redactionNotices(retired.recorded)) ctx.io.stderr(`${line}\n`);
}

const kindCommand = (kind: AgentKind): CommandSpec => ({
  name: kind,
  summary: `archive a ${kind} to ${kind === 'person' ? 'persons' : 'processes'}/_retired/ and hand over what it was responsible for`,
  hardToUndo: true,
  needsHome: true,
  configure(command) {
    command.argument('<name>', `the ${kind}'s name`);
  },
  async run(ctx, args) {
    await run(ctx, kind, String(args[0]));
  },
});

// `antctl retire person|process <name>` (P05 phase 6; FR-14.10, FR-14.12, FR-03.05): open to
// anyone (FR-03.23). Nothing is deleted, and the name is never used again.
export const retireCommand: CommandSpec = {
  name: 'retire',
  summary: 'retire a person or a process',
  needsHome: true,
  subcommands: [kindCommand('person'), kindCommand('process')],
  run() {
    throw new UsageError('say what to retire', {
      fix: `use \`${COMMAND} retire person <name>\` or \`${COMMAND} retire process <name>\``,
    });
  },
};
