// `antctl undo <job>` (P93): takes back what one job changed in your folder, however it got there: by a
// merge, or because it worked in the folder itself. It runs `merge --undo` and `history --run … --undo`
// for you, in the order that works, so you need only the job's id.
import { AppError } from '../errors.js';
import { shortId, resolveId } from './ids.js';
import { undoOf } from '../outputs/undo.js';
import type { CommandSpec } from './context.js';
import { historyCommand } from './history.js';
import { mergeCommand } from './merge.js';
import { withLedger } from './open.js';

export const undoCommand: CommandSpec = {
  name: 'undo',
  summary: "take back what a job changed in your folder; edits that aren't the job's stay",
  needsHome: true,
  configure(command) {
    command.argument('<job>', "the job's id, or 6 or more of its last characters");
  },
  async run(ctx, args) {
    const found = await withLedger(ctx, async (ledger) => {
      ledger.onlyYou('undo');
      const id = await resolveId(ledger, 'task', String(args[0]));
      return { id, ...(await undoOf(ledger, (await ledger.task(id))!)) };
    });
    const named = `job ${shortId(found.id)}`;
    if (found.undone) throw new AppError(`${named} was taken back already`);
    if (found.none !== undefined && found.steps.length === 0) {
      throw new AppError(`${named} can't be taken back: ${found.none}`);
    }
    if (found.steps.length === 0) {
      throw new AppError(`${named} changed nothing in your folder, so there is nothing to undo`);
    }
    // Each stops the rest when it fails: the ones after it hold older lines.
    for (const step of found.steps) {
      if ('merge' in step) await mergeCommand.run!(ctx, [step.merge], { undo: true });
      else await historyCommand.run!(ctx, [], { run: step.run, undo: true });
    }
  },
};
