// Startup reconciliation (FR-11.12, ADR-0026, ADR-0028): before the daemon starts anything new, it
// brings the ledger in line with what's actually running, and records each case on one
// `daemon.reconciled` row. Runs left `running` by a serving process that's gone end `interrupted`,
// their tokens with them, and their launchers and agents still alive are ended with their trees;
// so is every launcher and agent recorded for the last daemon's runs that outlived it (each
// launcher ends its agent when its pipe closes; this is the second guard). Under a terminal
// manager, this folder's terminals are brought in line too: live ones no running run accounts for
// are ended and removed, and finished ones whose run just ended or whose task is final are removed
// (P07 point 0.7); one taken over by hand is left alone. Dead holders' leases are freed. Each
// project's repository forgets the worktrees a crash left half made (`git worktree prune`, ADR-0013).
// The full checksum chain is checked, and a break is an alert for you. A missed daily snapshot is
// taken. Pending deliveries wait for the cycle, which hands them out (P06 phase 10).
import type { DaemonInfo, Ledger, RunRow } from '../ledger/ledger.js';
import { DAEMON_EVENTS, LEASES } from '../ledger/ledger.js';
import { killTree } from '../proc/kill.js';
import { isAlive as realIsAlive, ownStartTime, type ProcessId } from '../proc/start-time.js';
import { endLeftoverRuns } from '../runs/leftovers.js';
import type { GitEnv } from '../worktrees/git.js';
import { pruneWorktrees } from '../worktrees/worktrees.js';
import type { TerminalCleared } from '../runtime/herdr/runtime.js';
import type { Settings } from '../settings/settings.js';

export interface ReconcileDeps {
  /** The ledger as the harness. */
  ledger: Ledger;
  home: string;
  settings: Settings;
  /** How a process's liveness is judged (ADR-0028); for tests. */
  isAlive?: (process: ProcessId) => Promise<boolean>;
  /**
   * Reconciles this folder's terminals under a terminal manager (P07 point 0.7), given the runs just
   * ended `interrupted`; none without one.
   */
  terminals?: (ended: ReadonlySet<string>) => Promise<TerminalCleared[]>;
  /** The environment git runs in to hand in what a run left; this process's when absent. */
  env?: NodeJS.ProcessEnv;
  /** How the harness's git calls run, to prune the projects' worktree entries; none skips it. */
  git?: GitEnv;
}

/** What startup reconciliation found and did, as its row records it. */
export interface Reconciled {
  /** Runs ended `interrupted`: their serving process is gone. */
  runs: string[];
  /** Launchers and agents ended with their trees. */
  processes: { run: string; what: 'launcher' | 'agent'; pid: number }[];
  /** Terminals ended or removed (P07 point 0.7). */
  terminals: TerminalCleared[];
  /** Why the terminals couldn't be looked at, when they couldn't. */
  terminalsError?: string;
  /** Leases freed from dead holders. */
  leases: string[];
  /** Projects whose repository's worktree entries were pruned (ADR-0013). */
  pruned?: string[];
  /** Inbox items still to be handed out. */
  pending: number;
  chain: 'ok' | 'broken';
  /** The snapshot taken, when today's was missing. */
  snapshot: string | null;
  /** The daemon before this one, when one ran here. */
  previous: { pid: number; at: string } | null;
}

/** Brings the ledger in line with what's running (FR-11.12), and records it. */
export async function reconcile(
  deps: ReconcileDeps,
  previous: { pid: number; pipe: string | null; at: string } | undefined,
): Promise<Reconciled> {
  const { ledger } = deps;
  const alive = deps.isAlive ?? realIsAlive;
  const processes: Reconciled['processes'] = [];
  const ended = await endLeftoverRuns({
    ledger,
    home: deps.home,
    ...(deps.env ? { env: deps.env } : {}),
    settings: deps.settings,
    interruptionsInARow: deps.settings.runs.interruptionsInARow,
    ...(deps.isAlive ? { isAlive: deps.isAlive } : {}),
    killed: (run, what, process) => processes.push({ run: run.id, what, pid: process.pid }),
  });
  // The last daemon's runs that ended, with a launcher or agent that outlived it.
  // (Those ended just now had theirs stopped above; a stopped one can look alive a moment longer.)
  if (previous?.pipe) {
    const justEnded = new Set(ended.map((run) => run.id));
    for (const run of await ledger.runsServedBy(previous.pipe)) {
      if (run.state !== 'ended' || justEnded.has(run.id)) continue;
      await endOutlived(run, alive, processes);
    }
  }
  let terminals: TerminalCleared[] = [];
  let terminalsError: string | undefined;
  try {
    terminals = (await deps.terminals?.(new Set(ended.map((run) => run.id)))) ?? [];
  } catch (error) {
    // The terminal manager failing doesn't stop the daemon: its next start looks again.
    terminalsError = error instanceof Error ? error.message : String(error);
  }
  const leases = await freeDeadLeases(ledger, alive);
  const pruned = deps.git
    ? await pruneWorktrees({ ledger, home: deps.home, git: deps.git }).catch(() => [])
    : [];
  const verified = await ledger.verify({ full: true });
  const snapshot = await ledger.snapshot({ replace: false, keep: deps.settings.ledger.snapshots });
  const pending = (await ledger.pendingItems()).length;
  const result: Reconciled = {
    runs: ended.map((run) => run.id),
    processes,
    terminals,
    ...(terminalsError === undefined ? {} : { terminalsError }),
    leases,
    ...(pruned.length > 0 ? { pruned } : {}),
    pending,
    chain: verified.ok ? 'ok' : 'broken',
    snapshot: snapshot.taken ? snapshot.name : null,
    previous: previous ? { pid: previous.pid, at: previous.at } : null,
  };
  const { terminalsError: terminalsWhy, ...recorded } = result;
  await ledger.recordDaemon(
    DAEMON_EVENTS.reconciled,
    {
      ...recorded,
      ...(terminalsWhy === undefined ? {} : { terminals_error: terminalsWhy }),
      ...(verified.ok
        ? {}
        : {
            why: `the ledger's checksum chain is broken (row #${verified.firstBad?.seq ?? '?'}: ${verified.firstBad?.kind ?? 'changed'}); \`ledger verify\` shows where`,
          }),
    },
    verified.ok ? undefined : 'alert',
  );
  return result;
}

/** Ends a run's launcher and agent when they outlived it. */
async function endOutlived(
  run: RunRow,
  alive: (process: ProcessId) => Promise<boolean>,
  processes: Reconciled['processes'],
): Promise<void> {
  if (run.launcher && (await alive(run.launcher))) {
    await killTree(run.launcher.pid);
    processes.push({ run: run.id, what: 'launcher', pid: run.launcher.pid });
  }
  if (run.process && (await alive(run.process))) {
    await killTree(run.process.pid, { group: process.platform !== 'win32' });
    processes.push({ run: run.id, what: 'agent', pid: run.process.pid });
  }
}

/**
 * Frees the leases of dead holders (ADR-0028), except the daemon's own and those `skip` names as
 * known alive (the launchers the daemon is connected to); returns their names.
 */
export async function freeDeadLeases(
  ledger: Ledger,
  alive: (process: ProcessId) => Promise<boolean>,
  skip: (holder: ProcessId) => boolean = () => false,
): Promise<string[]> {
  const freed: string[] = [];
  const own: ProcessId = { pid: process.pid, startedAt: ownStartTime() };
  for (const lease of await ledger.leases()) {
    if (lease.name === LEASES.daemon && lease.holder.pid === own.pid) continue;
    if (skip(lease.holder) || (await alive(lease.holder))) continue;
    if (await ledger.freeLease(lease.name, lease.holder)) freed.push(lease.name);
  }
  return freed;
}

/** How a daemon is named in a line: its pid and since when. */
export function daemonLine(daemon: DaemonInfo): string {
  return `pid ${daemon.holder.pid}, since ${daemon.since}`;
}
