import type { Ledger } from '../ledger/ledger.js';
import { reconcileColony } from '../runs/reconcile.js';
import { coreCaller } from './caller.js';
import type { Context } from './context.js';

/**
 * Ends the runs a command that's gone left `running` (FR-11.12), as the harness, and says so on
 * stderr: at the start of `check` and `init`, the commands that change things; the daemon's
 * cycle does it for the rest, and no read command does (P20 phase 2). Under a terminal manager,
 * this folder's terminals are brought in line too (P07 point 0.7), recorded on a
 * `terminals.cleared` row (`runs/reconcile.ts`).
 */
export async function endLeftovers(ctx: Context, ledger: Ledger, by: string): Promise<void> {
  const done = await reconcileColony({
    ledger: ledger.as(coreCaller()),
    home: ctx.home.dir,
    env: ctx.io.env,
    settings: await ctx.settings(),
    by,
  });
  for (const run of done.ended) {
    ctx.io.stderr(
      run.endReason === 'report'
        ? `note: ended run ${run.id.slice(-8)} on ${run.lane} with the report it had stored: the command running it is gone\n`
        : `note: ended run ${run.id.slice(-8)} on ${run.lane} as interrupted: the command running it is gone\n`,
    );
  }
  for (const one of done.cleared) {
    ctx.io.stderr(
      `note: ${one.what === 'killed' ? 'ended and removed' : 'removed'} terminal ${one.address}${one.name ? ` (${one.name})` : ''}: ${one.why}\n`,
    );
  }
  if (done.terminalsError !== undefined) {
    ctx.io.stderr(`note: this colony's terminals weren't looked at: ${done.terminalsError}\n`);
  }
}
