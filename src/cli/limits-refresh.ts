// The limit checks for `antctl status` when no daemon runs (P32, ADR-0030 point 13): the same
// no-model checks the daemon makes, when a ready tool's latest report is older than
// `[quota] refresh_minutes`, and so at most once per interval whoever asks (the console reads
// `status --json --full`). Never a check turn; that needs the fleet on. It costs nothing when every
// report is fresh: one read of the ledger, no program started.
import { daemonAlive } from '../daemon/alive.js';
import { limitsDue, refreshLimits } from '../quota/refresh.js';
import { coreCaller } from './caller.js';
import type { Context } from './context.js';
import { withHost } from './host.js';
import { guardedLoader, withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';

/** Checks the stale limits now, if you ask and no daemon (or the daemon's own run) does it. */
export async function refreshForStatus(ctx: Context): Promise<void> {
  // The daemon's cycle makes the checks, and it serves reads with its own ledger.
  if (ctx.ledger || (await daemonAlive(ctx.home.dir)).alive) return;
  const settings = await ctx.settings();
  const deps = { home: ctx.home.dir, env: ctx.io.env, settings };
  const due = await withReadLedger(ctx, async (ledger) => {
    if (ledger.callerRef() !== 'you') return false;
    return (await limitsDue({ ...deps, ledger })).length > 0;
  });
  if (!due) return;
  await withLedger(
    ctx,
    (ledger) =>
      withHost(
        ctx,
        async (host) => {
          const core = ledger.as(coreCaller());
          const loader = guardedLoader(ctx, ledger);
          const done = await refreshLimits({ ...deps, ledger: core, host, loader });
          for (const one of done) {
            if (one.failed !== undefined) {
              ctx.io.stderr(`note: the ${one.tool} limits weren't checked: ${one.failed}\n`);
            }
          }
        },
        settings,
      ),
    { snapshot: false },
  );
}
