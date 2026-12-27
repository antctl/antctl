// `antctl worktree` (the copies antctl keeps because they hold unsaved work) and `antctl worktree
// remove <copy>`: a copy with work that isn't committed is never removed by itself; this removes
// one when you say so.
import path from 'node:path';
import { AppError, UsageError } from '../errors.js';
import { COMMAND } from '../name.js';
import { gitEnvOf } from '../worktrees/git.js';
import { keptCopies, removeWorktree, worktreeDir } from '../worktrees/worktrees.js';
import { coreCaller } from './caller.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { withLedger } from './open.js';

async function list(ctx: Context): Promise<void> {
  const kept = await withLedger(ctx, (ledger) => keptCopies(ledger, ctx.home.dir));
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(kept, null, 2)}\n`);
    return;
  }
  ctx.io.stdout(
    kept.length === 0
      ? 'no copy is kept for unsaved work\n'
      : `${kept.map((one) => `${one.dir}: ${one.why}`).join('\n')}\nremove one with \`${COMMAND} worktree remove <folder>\`: what isn't committed in it is lost\n`,
  );
}

async function remove(ctx: Context, which: string): Promise<void> {
  const settings = await ctx.settings();
  const said = await withLedger(
    ctx,
    async (ledger) => {
      ledger.onlyYou('worktree remove');
      const at = path.resolve(ctx.io.cwd, which);
      const found = (await ledger.worktrees()).filter(
        (row) =>
          row.removedAt === null &&
          (worktreeDir(ctx.home.dir, row.path) === at ||
            row.path === which ||
            (which.length >= 6 && row.task !== null && row.task.endsWith(which.toLowerCase()))),
      );
      if (found.length !== 1) {
        throw new AppError(
          found.length === 0 ? `there's no copy ${which}` : `${which} names more than one copy`,
          { fix: `\`${COMMAND} worktree\` lists the ones kept, by their folder` },
        );
      }
      const row = found[0]!;
      const running = (await ledger.runningRuns()).find((run) => run.task === row.task);
      if (row.task !== null && running) {
        throw new AppError(`task ${shortId(row.task)}'s run works in it now`);
      }
      const removal = await removeWorktree(
        {
          ledger: ledger.as(coreCaller()),
          home: ctx.home.dir,
          git: gitEnvOf({ home: ctx.home.dir, env: ctx.io.env, settings }),
        },
        row,
        { tries: settings.disk.removeTries, why: 'you removed it', evenIfUnsaved: true },
      );
      const dir = worktreeDir(ctx.home.dir, row.path);
      if (!removal.removed) throw new AppError(`${dir} wasn't removed: ${removal.why ?? '?'}`);
      return `removed ${dir}; its branch ${row.branch} stays`;
    },
    { poke: true },
  );
  ctx.io.stdout(`${said}\n`);
}

export const worktreeCommand: CommandSpec = {
  name: 'worktree',
  summary: 'the copies kept for unsaved work; `worktree remove <folder>` removes one',
  needsHome: true,
  subcommands: [
    {
      name: 'remove',
      summary: 'remove a copy, unsaved work and all (yours only)',
      needsHome: true,
      yours: true,
      hardToUndo: true,
      configure(command) {
        command.argument('<copy>', "its folder, as listed, or its task's id");
      },
      async run(ctx, args) {
        if (args[0] === undefined) throw new UsageError('say which copy');
        await remove(ctx, String(args[0]));
      },
    },
  ],
  async run(ctx) {
    await list(ctx);
  },
};
