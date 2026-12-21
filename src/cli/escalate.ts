// `antctl escalate "<text>"` (FR-09.21; ADR-0026): an agent that is stuck hands the problem to its
// task's assigner, or to you when there's none above it; an `escalation` item in that inbox. From
// outside every run it's refused.
import { UsageError } from '../errors.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { withLedger } from './open.js';

async function run(ctx: Context, text: string): Promise<void> {
  if (text.trim() === '') throw new UsageError('say what the problem is');
  const item = await withLedger(ctx, (ledger) => ledger.escalate(text), { poke: true });
  const to = item.recipient === 'you' ? 'you' : item.recipient;
  ctx.io.stdout(`escalated to ${to} (item ${shortId(item.id)})\n`);
}

export const escalateCommand: CommandSpec = {
  name: 'escalate',
  summary: "agent: hand a problem to your task's assigner (or to you, with none above)",
  needsHome: true,
  configure(command) {
    command.argument('<text>', 'the problem, and what you need');
  },
  async run(ctx, args) {
    await run(ctx, String(args[0]));
  },
};
