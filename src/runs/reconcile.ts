// Bringing the ledger in line with what runs (FR-11.12, P07 point 0.7, P20 phase 2): the runs a
// gone command left `running` end, and this folder's terminals under a terminal manager are
// cleared and recorded on a `terminals.cleared` row. It writes, so no read command calls it: the
// daemon's cycle does, and so do the commands that change things (`check`, `init`).
import { WORK_EVENTS, type Ledger, type RunRow } from '../ledger/ledger.js';
import type { ProcessId } from '../proc/start-time.js';
import type { TerminalCleared } from '../runtime/herdr/runtime.js';
import { Runtimes } from '../runtime/select.js';
import type { Settings } from '../settings/settings.js';
import { endLeftoverRuns } from './leftovers.js';

export interface ReconcileColonyDeps {
  /** Writes as the harness (`core`). */
  ledger: Ledger;
  home: string;
  /** The serving process's environment, where a terminal manager is found. */
  env: NodeJS.ProcessEnv;
  /** Who is reconciling, as the `terminals.cleared` row records it: `daemon`, `check`, `init`. */
  by: string;
  /** `[runs] interruptions_in_a_row`; the default when absent. */
  interruptionsInARow?: number;
  /** For the git calls that hand in what a run left; the defaults when absent. */
  settings?: Settings;
  /** How a process's liveness is judged (ADR-0028); the daemon gives its cheaper one. */
  isAlive?: (process: ProcessId) => Promise<boolean>;
  /** Runs left alone: the daemon's own, which it serves itself. */
  except?: (run: RunRow) => boolean;
  /** Told of each process ended with its tree. */
  killed?: (run: RunRow, what: 'launcher' | 'agent', process: ProcessId) => void;
  /**
   * Brings this folder's terminals in line, given the runs just ended; the daemon gives its own
   * runtimes' (it keeps one client). By default a terminal manager is looked for, used and closed.
   */
  terminals?: (ended: ReadonlySet<string>) => Promise<TerminalCleared[]>;
  /** Whether to look at the terminals now (the daemon does so now and then); default always. */
  lookAtTerminals?: (ended: readonly RunRow[]) => boolean;
}

/** What reconciling found and did. */
export interface ColonyReconciled {
  /** Runs ended: `interrupted`, or `report` when a stored report was found. */
  ended: RunRow[];
  /** Terminals ended or removed (P07 point 0.7). */
  cleared: TerminalCleared[];
  /** Why the terminals couldn't be looked at, when they couldn't. */
  terminalsError?: string;
}

/** Ends the leftover runs, then clears the terminals, and records the terminals it cleared. */
export async function reconcileColony(deps: ReconcileColonyDeps): Promise<ColonyReconciled> {
  const { ledger } = deps;
  const ended = await endLeftoverRuns({
    ledger,
    home: deps.home,
    env: deps.env,
    ...(deps.settings ? { settings: deps.settings } : {}),
    ...(deps.interruptionsInARow === undefined
      ? {}
      : { interruptionsInARow: deps.interruptionsInARow }),
    ...(deps.isAlive ? { isAlive: deps.isAlive } : {}),
    ...(deps.except ? { except: deps.except } : {}),
    ...(deps.killed ? { killed: deps.killed } : {}),
  });
  if (deps.lookAtTerminals && !deps.lookAtTerminals(ended)) return { ended, cleared: [] };
  const own = deps.terminals ? undefined : new Runtimes({ env: deps.env });
  try {
    const gone = new Set(ended.map((run) => run.id));
    const cleared = await (deps.terminals
      ? deps.terminals(gone)
      : own!.reconcileTerminals(ledger, deps.home, gone));
    if (cleared.length > 0) {
      await ledger.append({
        type: WORK_EVENTS.terminalsCleared,
        body: { terminals: cleared, by: deps.by },
      });
    }
    return { ended, cleared };
  } catch (error) {
    // The terminal manager failing doesn't stop the rest: the next look tries again.
    return {
      ended,
      cleared: [],
      terminalsError: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await own?.close();
  }
}
