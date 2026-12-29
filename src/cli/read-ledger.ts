import { ledgerFile } from '../home/home.js';
import { openLedger, type Ledger } from '../ledger/ledger.js';
import type { Context } from './context.js';

/**
 * What `withLedger` throws when the daemon runs a command with its own ledger (`ctx.ledger`) and
 * the command asks for a write, a snapshot, an update check or a record: the command isn't the
 * read it was marked as. The daemon answers `fallback`, so the command runs itself.
 */
export class InjectedLedgerError extends Error {
  constructor(what: string) {
    super(
      `internal error: a command run by the background helper asked to ${what}, which a read never does`,
    );
    this.name = 'InjectedLedgerError';
  }
}

/**
 * Opens your colony's ledger for a read command, runs `fn`, and closes it again (P20 phase 2). It
 * imports only the home and the ledger, and does none of what `withLedger` (`open.ts`) does around
 * the call: no known-value hiding, no daily snapshot, no update check, no recording of your folder
 * and no poke. Those belong to the daemon's cycle and to commands that change things.
 *
 * The ledger opens with `inspect: true` (an older schema is migrated by opening it again without).
 * A tokenless call from inside a live non-desk run's process tree is still seen as that run
 * (FR-03.21, ADR-0018, ADR-0023), but no `call.attributed` row is written. With a token, or with
 * no such run live, nothing walks.
 */
export async function withReadLedger<T>(
  ctx: Context,
  fn: (ledger: Ledger) => Promise<T>,
): Promise<T> {
  // The daemon's own open ledger: nothing to open, close or attribute (P25).
  if (ctx.ledger) return fn(ctx.ledger);
  const settings = await ctx.settings();
  const options = {
    caller: ctx.caller(),
    busyTimeoutMs: settings.ledger.busyTimeoutMs,
    processChain: ctx.io.processChain,
  };
  const file = ledgerFile(ctx.home.dir);
  let ledger = await openLedger(file, { ...options, inspect: true });
  if (ledger.schema.version < ledger.schema.latest) {
    // An older ledger is migrated by the first command that opens it, as `withLedger` does.
    await ledger.close();
    ledger = await openLedger(file, options);
  }
  const attribution = ledger.attribution;
  if (ctx.debug && attribution?.walked) {
    const whose = attribution.run ? `run ${attribution.run}'s` : "no run's";
    ctx.io.stderr(
      `debug: read the process tree in ${attribution.ms} ms: ${whose} agent process is among the parents\n`,
    );
  }
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}
