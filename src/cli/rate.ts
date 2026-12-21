// `antctl rate <task> good|bad [--why "…"]` (FR-13.15, FR-03.23; P10 point 0.13 and phase 4):
// your rating of a task, yours only: refused to a run (exit 3) and the refusal recorded. A later
// rating replaces an earlier one; a task not yet final is rated now and counted once it's final.
// Your rating outweighs everything in the scorecard: `bad` doesn't pass, `good` passes whatever
// the task's state. Each rating corrects the lanes' strengths from the scorecard at once
// (FR-13.16), as the harness.
import { UsageError } from '../errors.js';
import { isFinalTask } from '../ledger/states.js';
import { RATINGS, type Rating } from '../ledger/ledger.js';
import { changeLine, correctStrengths } from '../scorecard/strengths.js';
import { coreCaller } from './caller.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { withLedger } from './open.js';

async function run(
  ctx: Context,
  taskText: string,
  ratingText: string,
  options: { why?: string },
): Promise<void> {
  if (!(RATINGS as readonly string[]).includes(ratingText)) {
    throw new UsageError(`"${ratingText}" isn't a rating`, { fix: `use ${RATINGS.join(' or ')}` });
  }
  const rating = ratingText as Rating;
  const settings = await ctx.settings();
  const lines = await withLedger(
    ctx,
    async (ledger) => {
      ledger.onlyYou('rate');
      const id = await resolveId(ledger, 'task', taskText);
      const before = await ledger.rating(id);
      await ledger.rateTask({ task: id, rating, why: options.why });
      const task = (await ledger.task(id))!;
      const corrected = await correctStrengths({
        ledger: ledger.as(coreCaller()),
        home: ctx.home.dir,
        settings,
      });
      return [
        `task ${shortId(id)} rated ${rating}${before && before.rating !== rating ? ` (was ${before.rating})` : ''}`,
        ...(isFinalTask(task.state)
          ? []
          : [`it's ${task.state}: the scorecard counts it once it's final`]),
        ...corrected.changes.map(changeLine),
      ];
    },
    { record: true },
  );
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
}

export const rateCommand: CommandSpec = {
  name: 'rate',
  yours: true,
  summary: 'your rating of a task for the scorecard: good or bad (yours only)',
  needsHome: true,
  configure(command) {
    command
      .argument('<task>', "the task's id, or 6 or more of its last characters")
      .argument('<rating>', RATINGS.join(' | '))
      .option('--why <text>', 'why, recorded with the rating');
  },
  async run(ctx, args, options) {
    await run(ctx, String(args[0]), String(args[1]), options as { why?: string });
  },
};
